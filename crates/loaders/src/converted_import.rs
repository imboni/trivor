//! Static offline imports. Only Rust chooses the cache path and creates glTF JSON.
use crate::asset_uri::parse_error;
use crate::model_assets::io_error;
use crate::{cache, LoadError};
use std::collections::hash_map::DefaultHasher;
use std::fs::{self, File};
use std::hash::{Hash, Hasher};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

const MIB: u64 = 1024 * 1024;
const VERTEX_BYTES: usize = 28;
const MAX_VERTICES: usize = 1_500_000;
const MAX_MESHES: usize = 2_048;

fn invalid(path: &Path) -> LoadError {
    parse_error(path, "STATIC_IMPORT_INVALID")
}
fn limit(path: &Path) -> LoadError {
    parse_error(path, "STATIC_IMPORT_LIMIT")
}

#[derive(Debug, PartialEq)]
pub struct StaticImport {
    source: PathBuf,
    cache_path: PathBuf,
    input_limit: u64,
}

impl StaticImport {
    fn inspect(path: &Path) -> Result<Self, LoadError> {
        let source = path.canonicalize().map_err(|e| io_error(path, e))?;
        let ext = source
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let input_limit = match ext.as_str() {
            "ply" => 32 * MIB,
            "fbx" => 16 * MIB,
            "dae" => 8 * MIB,
            _ => return Err(LoadError::UnsupportedFormat(ext)),
        };
        let meta = fs::metadata(&source).map_err(|e| io_error(&source, e))?;
        if !meta.is_file() || meta.len() == 0 {
            return Err(invalid(&source));
        }
        if meta.len() > input_limit {
            return Err(limit(&source));
        }
        let mut hasher = DefaultHasher::new();
        source.hash(&mut hasher);
        meta.len().hash(&mut hasher);
        meta.modified()
            .map_err(|e| io_error(&source, e))?
            .hash(&mut hasher);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()).hash(&mut hasher);
        }
        let cache_path = crate::viewer_cache_dir()
            .join(format!("imported-{ext}-v2-{:016x}.glb", hasher.finish()));
        Ok(Self {
            source,
            cache_path,
            input_limit,
        })
    }
    fn verify(&self) -> Result<(), LoadError> {
        if *self != Self::inspect(&self.source)? {
            return Err(parse_error(&self.source, "STATIC_IMPORT_CHANGED"));
        }
        Ok(())
    }
    fn is_cached(&self) -> bool {
        let path = &self.cache_path;
        fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() <= 48 * MIB)
            && cache::valid_glb(path)
            && crate::gltf_inspect::read_gltf_json_bytes(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                .is_some_and(|doc| {
                    doc["asset"]["generator"] == "Trivor static mesh importer"
                        && doc["buffers"]
                            .as_array()
                            .is_some_and(|b| b.len() == 1 && b[0].get("uri").is_none())
                        && doc.get("images").is_none()
                        && doc.get("extensionsUsed").is_none()
                })
    }
}

pub(crate) fn cached_glb(source: &Path) -> Result<PathBuf, LoadError> {
    let ticket = StaticImport::inspect(source)?;
    if ticket.is_cached() {
        Ok(ticket.cache_path)
    } else {
        Err(parse_error(source, "STATIC_IMPORT_CHANGED"))
    }
}

/// A cache hit needs no webview conversion. The caller retains the ticket while
/// the parser runs and never accepts a cache destination from the webview.
pub fn begin_static_import(
    source: &Path,
    cancelled: &AtomicBool,
) -> Result<Option<(StaticImport, Vec<u8>)>, LoadError> {
    crate::gltf_optimize::check_cancelled(source, cancelled)?;
    let ticket = StaticImport::inspect(source)?;
    if ticket.is_cached() {
        return Ok(None);
    }
    let file = File::open(&ticket.source).map_err(|e| io_error(source, e))?;
    let mut bytes = Vec::new();
    file.take(ticket.input_limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_error(source, e))?;
    if bytes.len() as u64 > ticket.input_limit {
        return Err(limit(source));
    }
    crate::gltf_optimize::check_cancelled(source, cancelled)?;
    ticket.verify()?;
    Ok(Some((ticket, bytes)))
}

pub fn finish_static_import(
    ticket: StaticImport,
    bytes: &[u8],
    cancelled: &AtomicBool,
) -> Result<(), LoadError> {
    let source = &ticket.source;
    crate::gltf_optimize::check_cancelled(source, cancelled)?;
    ticket.verify()?;
    let glb = build_glb(source, bytes, cancelled)?;
    cache::write_atomic(&ticket.cache_path, |temp| {
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .open(temp)
            .map_err(|e| io_error(temp, e))?;
        file.write_all(&glb).map_err(|e| io_error(temp, e))?;
        drop(file);
        ticket.verify()?;
        crate::gltf_optimize::check_cancelled(source, cancelled)
    })
}

// Wire format: little-endian mesh count, then for each mesh a vertex count
// followed by non-indexed triangles (f32 position, f32 normal, u8 linear RGBA).
// There is intentionally no field for a filename, URI or custom glTF JSON.
fn build_glb(source: &Path, bytes: &[u8], cancelled: &AtomicBool) -> Result<Vec<u8>, LoadError> {
    use serde_json::json;
    let mut rest = bytes;
    let count = |input: &mut &[u8]| -> Result<usize, LoadError> {
        if input.len() < 4 {
            return Err(invalid(source));
        }
        let (head, tail) = input.split_at(4);
        *input = tail;
        Ok(u32::from_le_bytes(head.try_into().unwrap()) as usize)
    };
    let mesh_count = count(&mut rest)?;
    if mesh_count == 0 {
        return Err(invalid(source));
    }
    if mesh_count > MAX_MESHES || bytes.len() > MAX_VERTICES * VERTEX_BYTES + 4 * (MAX_MESHES + 1) {
        return Err(limit(source));
    }
    let mut views = Vec::with_capacity(mesh_count);
    let mut accessors = Vec::with_capacity(mesh_count * 3);
    let mut meshes = Vec::with_capacity(mesh_count);
    let mut nodes = Vec::with_capacity(mesh_count);
    let mut materials = Vec::new();
    let mut bin = Vec::with_capacity(bytes.len());
    let mut vertices = 0usize;
    for mesh in 0..mesh_count {
        let n = count(&mut rest)?;
        if n == 0 || n % 3 != 0 {
            return Err(invalid(source));
        }
        vertices = vertices
            .checked_add(n)
            .filter(|v| *v <= MAX_VERTICES)
            .ok_or_else(|| limit(source))?;
        if rest.len() < n * VERTEX_BYTES {
            return Err(invalid(source));
        }
        let (data, tail) = rest.split_at(n * VERTEX_BYTES);
        rest = tail;
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        let mut translucent = false;
        for (index, v) in data.chunks_exact(VERTEX_BYTES).enumerate() {
            if index % 8192 == 0 {
                crate::gltf_optimize::check_cancelled(source, cancelled)?;
            }
            let mut normal_squared = 0.0;
            for axis in 0..3 {
                let at = axis * 4;
                let component =
                    |offset: usize| f32::from_le_bytes(v[offset..offset + 4].try_into().unwrap());
                let p = component(at);
                if !p.is_finite() {
                    return Err(invalid(source));
                }
                min[axis] = min[axis].min(p);
                max[axis] = max[axis].max(p);
                normal_squared += component(at + 12).powi(2);
            }
            if !(0.99..=1.01).contains(&normal_squared) {
                return Err(invalid(source));
            }
            translucent |= v[27] != 255;
        }
        views.push(json!({"buffer":0,"byteOffset":bin.len(),"byteLength":data.len(),"byteStride":VERTEX_BYTES,"target":34962}));
        bin.extend_from_slice(data);
        let pos = accessors.len();
        accessors.push(json!({"bufferView":mesh,"componentType":5126,"count":n,"type":"VEC3","min":min,"max":max}));
        accessors.push(
            json!({"bufferView":mesh,"byteOffset":12,"componentType":5126,"count":n,"type":"VEC3"}),
        );
        accessors.push(json!({"bufferView":mesh,"byteOffset":24,"componentType":5121,"normalized":true,"count":n,"type":"VEC4"}));
        let material = json!({"doubleSided":true,"alphaMode":if translucent {"BLEND"} else {"OPAQUE"},"pbrMetallicRoughness":{"metallicFactor":0.0,"roughnessFactor":0.8}});
        let material_index = match materials.iter().position(|m| m == &material) {
            Some(i) => i,
            None => {
                materials.push(material);
                materials.len() - 1
            }
        };
        meshes.push(json!({"primitives":[{"attributes":{"POSITION":pos,"NORMAL":pos+1,"COLOR_0":pos+2},"material":material_index}]}));
        nodes.push(json!({"mesh":mesh}));
    }
    if !rest.is_empty() {
        return Err(invalid(source));
    }
    let doc = json!({
        "asset":{"version":"2.0","generator":"Trivor static mesh importer"},
        "scene":0,"scenes":[{"nodes":(0..mesh_count).collect::<Vec<_>>()}],
        "nodes":nodes,"meshes":meshes,"materials":materials,"accessors":accessors,
        "buffers":[{"byteLength":bin.len()}],"bufferViews":views
    });
    let json = serde_json::to_vec(&doc).map_err(|_| invalid(source))?;
    let glb = gltf::binary::Glb {
        header: gltf::binary::Header {
            magic: *b"glTF",
            version: 2,
            length: 0,
        },
        json: json.into(),
        bin: Some(bin.into()),
    };
    glb.to_vec().map_err(|_| invalid(source))
}

#[cfg(test)]
#[path = "converted_import_tests.rs"]
mod tests;
