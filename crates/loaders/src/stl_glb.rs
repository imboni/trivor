//! Streaming STL reader shared by preview conversion and static mesh export.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek};
use std::path::Path;

use gltf::binary::{Glb, Header};
use serde_json::json;

use crate::{asset_uri::parse_error, model_assets::io_error, LoadError};

const LINE_LIMIT: usize = 1024 * 1024;
pub(crate) const TRIANGLE_LIMIT: usize = 5_000_000;

fn invalid(source: &Path) -> LoadError {
    parse_error(source, "invalid or truncated STL")
}
fn limit(source: &Path) -> LoadError {
    parse_error(source, "MODEL_PREPARATION_LARGE_FORMAT_UNSUPPORTED")
}

pub(crate) fn for_each_triangle(
    source: &Path,
    mut consume: impl FnMut([[f32; 3]; 3]) -> Result<(), LoadError>,
) -> Result<(), LoadError> {
    let mut file = File::open(source).map_err(|e| io_error(source, e))?;
    let length = file.metadata().map_err(|e| io_error(source, e))?.len();
    if length > 512 * 1024 * 1024 {
        return Err(limit(source));
    }
    // A binary header can begin with "solid " and may contain a newline.
    // Test the exact binary record count first, without probing an entire line.
    if length >= 84 {
        let mut header = [0u8; 84];
        file.read_exact(&mut header)
            .map_err(|e| io_error(source, e))?;
        let count = u32::from_le_bytes(header[80..84].try_into().unwrap());
        if length == 84 + u64::from(count) * 50 {
            if count as usize > TRIANGLE_LIMIT {
                return Err(limit(source));
            }
            let mut reader = BufReader::new(file);
            let mut record = [0u8; 50];
            for _ in 0..count {
                reader
                    .read_exact(&mut record)
                    .map_err(|e| io_error(source, e))?;
                let mut vertices = [[0.; 3]; 3];
                for (component, bytes) in vertices
                    .iter_mut()
                    .flatten()
                    .zip(record[12..48].chunks_exact(4))
                {
                    *component = f32::from_le_bytes(bytes.try_into().unwrap());
                    if !component.is_finite() {
                        return Err(invalid(source));
                    }
                }
                consume(vertices)?;
            }
            return Ok(());
        }
        file.rewind().map_err(|e| io_error(source, e))?;
    }
    // Reuse one bounded line buffer, accepting multiple complete solids. A
    // malformed second solid must not silently produce a partial first mesh.
    enum Step {
        Solid,
        Facet,
        Outer,
        Vertex(usize),
        EndLoop,
        EndFacet,
    }
    let mut step = Step::Solid;
    let mut seen_solid = false;
    let mut reader = BufReader::new(file.take(length));
    let mut line = String::new();
    let mut vertices = [[0.; 3]; 3];
    let mut triangles = 0usize;
    loop {
        line.clear();
        let bytes = reader
            .by_ref()
            .take(LINE_LIMIT as u64 + 1)
            .read_line(&mut line)
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::InvalidData {
                    invalid(source)
                } else {
                    io_error(source, err)
                }
            })?;
        if bytes == 0 {
            break;
        }
        if bytes > LINE_LIMIT {
            return Err(limit(source));
        }
        let mut fields = line.trim_start_matches('\u{feff}').split_whitespace();
        let Some(keyword) = fields.next() else {
            continue;
        };
        let vector = |mut fields: std::str::SplitWhitespace<'_>| -> Result<[f32; 3], LoadError> {
            let mut coords = [0.; 3];
            for v in &mut coords {
                *v = fields
                    .next()
                    .and_then(|s| s.parse::<f32>().ok())
                    .filter(|v| v.is_finite())
                    .ok_or_else(|| invalid(source))?;
            }
            if fields.next().is_some() {
                return Err(invalid(source));
            }
            Ok(coords)
        };
        step = match (step, keyword) {
            (Step::Solid, "solid") => {
                seen_solid = true;
                Step::Facet
            }
            (Step::Facet, "endsolid") => Step::Solid,
            (Step::Facet, "facet") if fields.next() == Some("normal") => {
                vector(fields)?;
                Step::Outer
            }
            (Step::Outer, "outer") if fields.next() == Some("loop") && fields.next().is_none() => {
                Step::Vertex(0)
            }
            (Step::Vertex(i), "vertex") => {
                vertices[i] = vector(fields)?;
                if i == 2 {
                    Step::EndLoop
                } else {
                    Step::Vertex(i + 1)
                }
            }
            (Step::EndLoop, "endloop") if fields.next().is_none() => Step::EndFacet,
            (Step::EndFacet, "endfacet") if fields.next().is_none() => {
                triangles += 1;
                if triangles > TRIANGLE_LIMIT {
                    return Err(limit(source));
                }
                consume(vertices)?;
                Step::Facet
            }
            _ => return Err(invalid(source)),
        };
    }
    if !seen_solid || !matches!(step, Step::Solid) {
        return Err(invalid(source));
    }
    Ok(())
}

pub fn write_stl_as_glb(
    source: &Path,
    dest: &Path,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<(), LoadError> {
    // STL vertices already arrive in triangle order. No indexed mesh, lookup
    // table, redundant sequential index stream or second GLB buffer is needed.
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    let mut bin = Vec::new();
    for_each_triangle(source, |vertices| {
        crate::gltf_optimize::check_cancelled(source, cancelled)?;
        if bin.capacity() - bin.len() < 36 {
            let target = (bin.capacity() * 2)
                .max(bin.len() + 36)
                .min(TRIANGLE_LIMIT * 36);
            bin.try_reserve_exact(target - bin.len())
                .map_err(|_| limit(source))?;
        }
        for vertex in vertices {
            for (axis, value) in vertex.into_iter().enumerate() {
                min[axis] = min[axis].min(value);
                max[axis] = max[axis].max(value);
                bin.extend_from_slice(&value.to_le_bytes());
            }
        }
        Ok(())
    })?;
    if bin.is_empty() {
        return Err(parse_error(source, "STL mesh is empty"));
    }
    let doc = json!({
        "asset": { "version": "2.0", "generator": "Trivor" },
        "scene": 0,
        "scenes": [{ "nodes": [0] }],
        "nodes": [{ "mesh": 0 }],
        "meshes": [{ "primitives": [{ "attributes": { "POSITION": 0 } }] }],
        "accessors": [{
            "bufferView": 0, "componentType": 5126, "count": bin.len() / 12,
            "type": "VEC3", "min": min, "max": max
        }],
        "bufferViews": [{ "buffer": 0, "byteLength": bin.len() }],
        "buffers": [{ "byteLength": bin.len() }]
    });
    let json = serde_json::to_vec(&doc).map_err(|e| parse_error(source, e.to_string()))?;
    let glb = Glb {
        header: Header {
            magic: *b"glTF",
            version: 2,
            length: 0,
        },
        json: json.into(),
        bin: Some(bin.into()),
    };
    let file = File::create(dest).map_err(|e| io_error(dest, e))?;
    glb.to_writer(file).map_err(|e| match e {
        gltf::Error::Io(err) => io_error(dest, err),
        err => parse_error(source, err.to_string()),
    })
}
