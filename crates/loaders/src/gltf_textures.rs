//! Bound WebP textures that gltfpack copied verbatim into its temporary GLB.
use std::collections::BTreeSet;
use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::AtomicBool;

use image::{ImageFormat, ImageReader};
use serde_json::json;

use crate::asset_uri::parse_error;
use crate::gltf_export::{binary_document, read_gltf_document};
use crate::gltf_optimize::check_cancelled;
use crate::model_assets::io_error;
use crate::LoadError;

const MAX_PACKED_BYTES: usize = 512 * 1024 * 1024;
const MAX_IMAGE_PIXELS: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_PIXELS: u64 = 512 * 1024 * 1024;

/// Only called inside the cache's atomic write. Read one bounded image at a
/// time. Keep meshopt's virtual buffer and compressed geometry offsets intact.
pub(crate) fn resize_webp_views(
    path: &Path,
    edge: u32,
    cancelled: &AtomicBool,
) -> Result<(), LoadError> {
    let invalid = || parse_error(path, "MODEL_PREPARATION_TEXTURE_FAILED");
    let over_budget = || parse_error(path, "MODEL_PREPARATION_BUDGET_EXCEEDED");
    check_cancelled(path, cancelled)?;
    let (mut doc, bin) = read_gltf_document(path, Some((MAX_PACKED_BYTES, 32 * 1024 * 1024)))?;
    let views: BTreeSet<_> = doc["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|image| image["mimeType"] == "image/webp")
        .filter_map(|image| image["bufferView"].as_u64())
        .collect();
    if views.is_empty() {
        return Ok(());
    }
    let mut bin = bin.ok_or_else(invalid)?;
    if !doc["buffers"][0].is_object() {
        return Err(invalid());
    }
    let original_len = bin.len();
    let mut remaining = MAX_TOTAL_PIXELS;
    let mut changed = false;
    for index in views {
        check_cancelled(path, cancelled)?;
        let view = doc
            .get_mut("bufferViews")
            .and_then(|v| v.get_mut(index as usize))
            .ok_or_else(invalid)?;
        if view["buffer"] != 0 {
            return Err(invalid());
        }
        let offset = view["byteOffset"].as_u64().unwrap_or(0) as usize;
        let len = view["byteLength"].as_u64().ok_or_else(invalid)? as usize;
        let end = offset
            .checked_add(len)
            .filter(|&end| end <= original_len)
            .ok_or_else(invalid)?;
        let data = &bin[offset..end];
        let reader = || ImageReader::with_format(Cursor::new(data), ImageFormat::WebP);
        let (w, h) = reader().into_dimensions().map_err(|_| invalid())?;
        if w.max(h) <= edge {
            continue;
        }
        let pixels = u64::from(w) * u64::from(h);
        if pixels > MAX_IMAGE_PIXELS || pixels > remaining {
            return Err(over_budget());
        }
        remaining -= pixels;
        let decoded = reader().decode().map_err(|_| invalid())?;
        check_cancelled(path, cancelled)?;
        let resized = decoded.thumbnail(edge, edge);
        drop(decoded);
        let mut encoded = Cursor::new(Vec::new());
        resized
            .write_to(&mut encoded, ImageFormat::WebP)
            .map_err(|_| invalid())?;
        let bytes = encoded.into_inner();
        // Leave the original byte ranges intact in case another view overlaps
        // the image. No geometry or extension offsets need to be relocated.
        let start = (bin.len() + 3) & !3;
        if start + bytes.len() > MAX_PACKED_BYTES {
            return Err(over_budget());
        }
        bin.try_reserve_exact(start - bin.len() + bytes.len())
            .map_err(|_| over_budget())?;
        bin.resize(start, 0);
        bin.extend_from_slice(&bytes);
        view["byteOffset"] = json!(start);
        view["byteLength"] = json!(bytes.len());
        changed = true;
    }
    if changed {
        check_cancelled(path, cancelled)?;
        doc["buffers"][0]["byteLength"] = json!(bin.len());
        let glb = binary_document(path, &doc, bin)?;
        let out = std::fs::File::create(path).map_err(|e| io_error(path, e))?;
        glb.to_writer(out).map_err(|_| invalid())?;
        check_cancelled(path, cancelled)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gltf_inspect::{inspect_gltf_file, needs_preview_optimize};
    use crate::gltf_optimize::validate_budget;
    use crate::ViewerDetail;

    fn model(path: &Path, count: usize) -> Vec<u8> {
        let pixels = image::RgbaImage::from_pixel(2048, 1024, image::Rgba([60, 10, 120, 160]));
        let mut encoded = Cursor::new(Vec::new());
        pixels.write_to(&mut encoded, ImageFormat::WebP).unwrap();
        let mut bin = vec![1, 2, 3, 4];
        bin.extend_from_slice(encoded.get_ref());
        let doc = json!({
            "asset": {"version":"2.0"},
            "buffers": [{"byteLength":bin.len()}, {"byteLength": 36, "extensions":{"EXT_meshopt_compression":{"fallback":true}}}],
            "bufferViews": [
                {"buffer":0,"byteOffset":4,"byteLength":encoded.get_ref().len()},
                {"buffer":1,"byteLength":36,"extensions":{"EXT_meshopt_compression":{"buffer":0,"byteOffset":0,"byteLength":4}}}
            ],
            "images":vec![json!({"bufferView":0,"mimeType":"image/webp"});count]
        });
        let bytes = binary_document(path, &doc, bin).unwrap().to_vec().unwrap();
        std::fs::write(path, &bytes).unwrap();
        bytes
    }

    #[test]
    fn direct_load_shares_the_existing_memory_limit_only_for_passthrough_textures() {
        let dir = crate::cache::tests::TempDir::new();
        let path = dir.0.join("direct.glb");
        model(&path, 18);
        let stats = inspect_gltf_file(&path).unwrap();
        assert!(stats.texture_bytes > 128 * 1024 * 1024);
        assert_eq!(stats.texture_bytes, stats.passthrough_texture_bytes);
        assert!(!needs_preview_optimize(&stats));
        let direct =
            crate::prepare_viewer_model(&path, None, &AtomicBool::new(false), None).unwrap();
        assert_eq!(direct.level, "original");
        assert_eq!(direct.path, path.canonicalize().unwrap());
        for modified in [
            crate::gltf_inspect::GltfQuickStats {
                passthrough_texture_bytes: 0,
                ..stats.clone()
            },
            crate::gltf_inspect::GltfQuickStats {
                max_texture_edge: 8192,
                ..stats.clone()
            },
            crate::gltf_inspect::GltfQuickStats {
                triangle_count: 2_000_001,
                ..stats.clone()
            },
            crate::gltf_inspect::GltfQuickStats {
                geometry_bytes: 100 * 1024 * 1024,
                ..stats.clone()
            },
            crate::gltf_inspect::GltfQuickStats {
                file_size: 2 << 30,
                ..stats
            },
        ] {
            assert!(needs_preview_optimize(&modified));
        }
    }

    #[test]
    fn webp_resize_preserves_alpha_aspect_and_meshopt_offsets_and_honors_cancellation() {
        let dir = crate::cache::tests::TempDir::new();
        let path = dir.0.join("output.glb");
        let original = model(&path, 26);
        assert!(validate_budget(&path, ViewerDetail::Preview).is_err());
        assert!(resize_webp_views(&path, 512, &AtomicBool::new(true)).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), original);
        let cancel = AtomicBool::new(false);
        resize_webp_views(&path, 512, &cancel).unwrap();
        let stats = validate_budget(&path, ViewerDetail::Preview).unwrap();
        assert_eq!(stats.max_texture_edge, 512);
        let (doc, bin) = read_gltf_document(&path, None).unwrap();
        let data = bin.unwrap();
        assert_eq!(&data[..4], &[1, 2, 3, 4]);
        assert_eq!(
            doc["bufferViews"][1]["extensions"]["EXT_meshopt_compression"]["byteOffset"],
            0
        );
        assert_eq!(doc["buffers"][1]["byteLength"], 36);
        let view = &doc["bufferViews"][0];
        let offset = view["byteOffset"].as_u64().unwrap() as usize;
        let len = view["byteLength"].as_u64().unwrap() as usize;
        assert_eq!(offset % 4, 0);
        assert_eq!(doc["buffers"][0]["byteLength"], offset + len);
        let rgba = image::load_from_memory(&data[offset..offset + len])
            .unwrap()
            .into_rgba8();
        assert_eq!(rgba.dimensions(), (512, 256));
        assert_eq!(rgba.get_pixel(0, 0).0, [60, 10, 120, 160]);
        let resized = std::fs::read(&path).unwrap();
        resize_webp_views(&path, 512, &cancel).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), resized);
    }
}
