//! Prepare self-contained assets for model-viewer without transcoding image data.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use crate::cache;
use crate::gltf_inspect::{inspect_gltf_file, needs_preview_optimize, GltfQuickStats};
use crate::gltf_optimize::{check_cancelled, maybe_optimize_preview};
use crate::model_assets::io_error;
use crate::{LoadError, ProgressFn};

fn report_progress(progress: Option<&ProgressFn<'_>>, pct: u8) {
    if let Some(f) = progress {
        f(pct.min(100));
    }
}

/// Tauri's encoded URL cannot resolve relative resources, even when the source
/// is a GLB. The viewer supports WebP, meshopt, Draco and KTX2 directly. Reuse
/// the export packer to preserve those payloads, animation names and extras.
pub(crate) fn prepare_original_gltf(
    source: &Path,
    stats: &GltfQuickStats,
    cancelled: &AtomicBool,
    progress: Option<&ProgressFn<'_>>,
) -> Result<PathBuf, LoadError> {
    check_cancelled(source, cancelled)?;
    if source
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("glb"))
        && stats.external_paths.is_empty()
    {
        report_progress(progress, 100);
        return Ok(source.to_path_buf());
    }
    let key = stats.cache_key(source, "packed-v3")?;
    let dest = crate::viewer_cache_dir().join(format!("{key}.glb"));
    if !cache::valid_glb(&dest) {
        report_progress(progress, 5);
        check_cancelled(source, cancelled)?;
        let glb = crate::gltf_export::packed_document(source)?;
        report_progress(progress, 90);
        check_cancelled(source, cancelled)?;
        cache::write_atomic(&dest, |temp| {
            let file = std::fs::File::create(temp).map_err(|e| io_error(temp, e))?;
            glb.to_writer(file).map_err(|e| match e {
                gltf::Error::Io(err) => io_error(temp, err),
                err => crate::asset_uri::parse_error(source, err.to_string()),
            })?;
            check_cancelled(source, cancelled)
        })?;
    }
    report_progress(progress, 100);
    Ok(dest)
}

/// Path suitable for `convertFileSrc` + model-viewer (packed GLB when needed).
pub fn resolve_viewer_model(
    source: &Path,
    progress: Option<&ProgressFn<'_>>,
) -> Result<PathBuf, LoadError> {
    let source = source.canonicalize().map_err(|e| LoadError::Io {
        path: source.to_path_buf(),
        message: e.to_string(),
    })?;

    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();

    // The static conversion already reported its read and build stages.
    // Avoid restarting its progress bar at zero during cache lookup.
    if matches!(ext.as_str(), "ply" | "fbx" | "dae") {
        let cached = crate::converted_import::cached_glb(&source)?;
        report_progress(progress, 100);
        return Ok(cached);
    }
    report_progress(progress, 0);
    match ext.as_str() {
        "gltf" | "glb" => {
            let stats = inspect_gltf_file(&source)?;
            if needs_preview_optimize(&stats) {
                return maybe_optimize_preview(&source, &stats, progress);
            }
            prepare_original_gltf(&source, &stats, &AtomicBool::new(false), progress)
        }
        "obj" | "stl" => {
            crate::gltf_import::legacy_viewer_cache(&source, &AtomicBool::new(false), progress)
        }
        _ => Err(LoadError::UnsupportedFormat(ext)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::tests::TempDir;
    use base64::Engine;
    use gltf::binary::Glb;
    use serde_json::json;

    #[test]
    fn overflowing_embedded_image_range_returns_an_error() {
        let dir = TempDir::new();
        let source = dir.0.join("bad.gltf");
        let doc = json!({
            "asset":{"version":"2.0"},
            "buffers":[{"uri":"data:application/octet-stream;base64,AQIDBA==","byteLength":4}],
            "bufferViews":[{"buffer":0,"byteOffset":u64::MAX,"byteLength":2}],
            "images":[{"bufferView":0,"mimeType":"image/png"}]
        });
        std::fs::write(&source, serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(crate::gltf_export::packed_document(&source).is_err());
    }

    #[test]
    fn viewer_embeds_glb_sidecars_and_keeps_standalone_glbs_direct() {
        let dir = TempDir::new();
        let source = dir.0.join("hybrid.glb");
        let payload = [1, 2, 3, 4];
        let texture = dir.0.join("颜色 map.png");
        image::RgbaImage::from_pixel(2, 2, image::Rgba([255, 180, 120, 255]))
            .save(&texture)
            .unwrap();
        let doc = json!({
            "asset":{"version":"2.0"},
            "buffers":[{"byteLength":4},{"byteLength":4,"uri":"other.bin"}],
            "bufferViews":[{"buffer":0,"byteLength":4},{"buffer":1,"byteLength":4}],
            "images":[{"uri":"颜色%20map.png"}]
        });
        let glb = Glb {
            header: gltf::binary::Header {
                magic: *b"glTF",
                version: 2,
                length: 0,
            },
            json: serde_json::to_vec(&doc).unwrap().into(),
            bin: Some(payload.as_slice().into()),
        }
        .to_vec()
        .unwrap();
        std::fs::write(&source, &glb).unwrap();
        std::fs::write(dir.0.join("other.bin"), [5, 6, 7, 8]).unwrap();
        let cached = crate::prepare_viewer_model(
            &source,
            None,
            &std::sync::atomic::AtomicBool::new(false),
            None,
        )
        .unwrap()
        .path;
        assert_ne!(cached, source.canonicalize().unwrap());
        assert_eq!(std::fs::read(&source).unwrap(), glb);
        drop(dir);
        assert_eq!(
            resolve_viewer_model(&cached, None).unwrap(),
            cached.canonicalize().unwrap()
        );
        let (_, buffers, images) = gltf::import(&cached).unwrap();
        assert_eq!(&buffers[0][..8], &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(&images[0].pixels[..4], &[255, 180, 120, 255]);
        std::fs::remove_file(cached).unwrap();
    }

    #[test]
    fn viewer_preserves_texture_bytes_scene_metadata_and_animation_names() {
        let dir = TempDir::new();
        let source = dir.0.join("scene.gltf");
        let texture = dir.0.join("color.jpg");
        image::RgbImage::from_pixel(8, 8, image::Rgb([30, 90, 100]))
            .save(&texture)
            .unwrap();
        let original = std::fs::read(&texture).unwrap();
        let doc = json!({
            "asset":{"version":"2.0"},
            "images":[{"uri":"color.jpg","extras":{"author":"test"}}],
            "nodes":[{"name":"moving node","extras":{"object_id":55}}],
            "buffers":[{"byteLength":32,"uri":"animation.bin"}],
            "bufferViews":[{"buffer":0,"byteLength":8},{"buffer":0,"byteOffset":8,"byteLength":24}],
            "accessors":[{"bufferView":0,"count":2,"type":"SCALAR","componentType":5126,"min":[0],"max":[1]},{"bufferView":1,"count":2,"type":"VEC3","componentType":5126}],
            "animations":[{"name":"滚动","samplers":[{"input":0,"output":1}],"channels":[{"sampler":0,"target":{"node":0,"path":"translation"}}],"extras":{"id":1}}]
        });
        let bin = [0.0_f32, 1., 0., 0., 0., 1., 2., 3.]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect::<Vec<_>>();
        std::fs::write(dir.0.join("animation.bin"), bin).unwrap();
        std::fs::write(&source, serde_json::to_vec(&doc).unwrap()).unwrap();
        let cached = resolve_viewer_model(&source, None).unwrap();
        let bytes = std::fs::read(&cached).unwrap();
        let packed = Glb::from_slice(&bytes).unwrap();
        let out: serde_json::Value = serde_json::from_slice(&packed.json).unwrap();
        assert_eq!(out["images"][0]["mimeType"], "image/jpeg");
        assert_eq!(out["images"][0]["extras"], doc["images"][0]["extras"]);
        assert_eq!(out["animations"], doc["animations"]);
        assert_eq!(out["nodes"], doc["nodes"]);
        assert_eq!(
            &packed.bin.unwrap()[32..32 + original.len()],
            original.as_slice()
        );
        std::fs::remove_file(cached).unwrap();
    }

    #[test]
    fn compressed_gltf_cache_is_independent_and_preserves_meshopt_payloads() {
        let input = TempDir::new();
        let isolated = TempDir::new();
        let source = input.0.join("compressed.gltf");
        // Actual gltfpack 1.1 meshopt payload from the native 8-vertex/12-face box.
        let binary = base64::engine::general_purpose::STANDARD.decode(
            "oAAAAAEz8wAA//////8AAAABPwwAAP////8AAAABAMAAAP8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAgL+amRm/zczMvgDh8CAwEQAVIBYgFyUXAHaHVmd4qYZliWiYAWkAAAAAAA=="
        ).unwrap();
        std::fs::write(input.0.join("compressed.bin"), &binary).unwrap();
        let doc = json!({
            "asset":{"version":"2.0","generator":"gltfpack 1.1"},
            "extensionsUsed":["EXT_meshopt_compression"],
            "extensionsRequired":["EXT_meshopt_compression"],
            "buffers":[
                {"uri":"compressed.bin","byteLength":100},
                {"byteLength":168,"extensions":{"EXT_meshopt_compression":{"fallback":true}}}
            ],
            "bufferViews":[
                {"buffer":1,"byteOffset":0,"byteLength":96,"byteStride":12,"target":34962,"extensions":{"EXT_meshopt_compression":{"buffer":0,"byteOffset":0,"byteLength":67,"byteStride":12,"mode":"ATTRIBUTES","count":8}}},
                {"buffer":1,"byteOffset":96,"byteLength":72,"target":34963,"extensions":{"EXT_meshopt_compression":{"buffer":0,"byteOffset":68,"byteLength":29,"byteStride":2,"mode":"TRIANGLES","count":36}}}
            ],
            "accessors":[
                {"bufferView":0,"byteOffset":0,"componentType":5126,"count":8,"type":"VEC3","min":[-1,-0.600000024,-0.400000006],"max":[1,0.600000024,0.400000006]},
                {"bufferView":1,"byteOffset":0,"componentType":5123,"count":36,"type":"SCALAR"}
            ],
            "materials":[{"pbrMetallicRoughness":{"baseColorFactor":[0.7,0.2,0.1,1],"metallicFactor":0,"roughnessFactor":0.7}}],
            "meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1,"material":0}]}],
            "nodes":[{"mesh":0}],"scenes":[{"nodes":[0]}],"scene":0
        });
        std::fs::write(&source, serde_json::to_vec(&doc).unwrap()).unwrap();
        let cached = resolve_viewer_model(&source, None).unwrap();
        assert_ne!(cached, source);
        assert_eq!(cached.extension().unwrap(), "glb");
        assert_eq!(resolve_viewer_model(&source, None).unwrap(), cached);
        let copied = isolated.0.join("standalone.glb");
        std::fs::copy(&cached, &copied).unwrap();
        std::fs::remove_file(cached).unwrap();
        drop(input);

        let bytes = std::fs::read(&copied).unwrap();
        let glb = Glb::from_slice(&bytes).unwrap();
        let packed: serde_json::Value = serde_json::from_slice(&glb.json).unwrap();
        assert!(packed["buffers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|buffer| buffer.get("uri").is_none()));
        assert!(packed.get("images").is_none());
        for field in [
            "extensionsUsed",
            "extensionsRequired",
            "bufferViews",
            "accessors",
            "materials",
            "meshes",
            "nodes",
        ] {
            assert_eq!(packed[field], doc[field], "must preserve {field}");
        }
        assert_eq!(packed["buffers"][1], doc["buffers"][1]);
        assert_eq!(glb.bin.unwrap().as_ref(), binary.as_slice());
        let summary = crate::load_scene_summary(&copied, None).unwrap();
        assert_eq!(
            (
                summary.vertex_count,
                summary.triangle_count,
                summary.mesh_count,
                summary.material_count
            ),
            (8, 12, 1, 1)
        );
        assert!((summary.bounds_w - 2.0).abs() < 0.00001);
        assert!((summary.bounds_h - 1.2).abs() < 0.00001);
        assert!((summary.bounds_d - 0.8).abs() < 0.00001);
        // Already self-contained compressed GLBs must keep their original direct path/bytes.
        assert_eq!(
            resolve_viewer_model(&copied, None).unwrap(),
            copied.canonicalize().unwrap()
        );
        assert_eq!(std::fs::read(&copied).unwrap(), bytes);
    }
}
