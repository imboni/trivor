use super::*;
use crate::cache::tests::TempDir;

fn triangle() -> Vec<u8> {
    let mut data = Vec::new();
    for n in [1u32, 3] {
        data.extend(n.to_le_bytes());
    }
    for p in [[0f32, 0., 0.], [2., 0., 0.], [0., 3., 0.]] {
        for c in p.into_iter().chain([0., 0., 1.]) {
            data.extend(c.to_le_bytes());
        }
        data.extend([255, 128, 0, 255]);
    }
    data
}

#[test]
fn static_import_roundtrips_geometry_source_labels_and_cache_identity() {
    let dir = TempDir::new();
    let flag = AtomicBool::new(false);
    for ext in ["ply", "fbx", "dae"] {
        let source = dir.0.join(format!("测试 file.{}", ext.to_uppercase()));
        fs::write(&source, b"input").unwrap();
        let (ticket, input) = begin_static_import(&source, &flag).unwrap().unwrap();
        assert_eq!(input, b"input");
        assert!(ticket
            .cache_path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(&format!("imported-{ext}-v2-")));
        finish_static_import(ticket, &triangle(), &flag).unwrap();
        let cached = cached_glb(&source).unwrap();
        let prepared = crate::prepare_viewer_model(&source, None, &flag, None).unwrap();
        assert_eq!(prepared.path, cached);
        let summary = crate::load_scene_summary(&source, None).unwrap();
        assert_eq!(summary.triangle_count, 1);
        assert_eq!(summary.vertex_count, 3);
        assert_eq!(summary.format, ext);
        assert_eq!(summary.file_size, 5);
        assert_eq!((summary.bounds_w, summary.bounds_h), (2., 3.));
        assert!(begin_static_import(&source, &flag).unwrap().is_none());
        fs::write(&source, b"changed source").unwrap();
        assert!(cached_glb(&source).is_err());
        fs::remove_file(cached).unwrap();
    }
}

#[test]
fn rejects_invalid_cache_and_rebuilds_without_following_links() {
    use gltf::binary::Glb;
    let dir = TempDir::new();
    let source = dir.0.join("cube.ply");
    fs::write(&source, b"source").unwrap();
    let flag = AtomicBool::new(false);
    let (ticket, _) = begin_static_import(&source, &flag).unwrap().unwrap();
    let path = ticket.cache_path.clone();
    finish_static_import(ticket, &triangle(), &flag).unwrap();
    let bytes = fs::read(&path).unwrap();
    for uri in [
        "../ignored.bin",
        "https://example.invalid/a",
        "data:;base64,AAAA",
    ] {
        let mut glb = Glb::from_slice(&bytes).unwrap();
        let mut doc: serde_json::Value = serde_json::from_slice(&glb.json).unwrap();
        doc["buffers"][0]["uri"] = uri.into();
        glb.json = serde_json::to_vec(&doc).unwrap().into();
        fs::write(&path, glb.to_vec().unwrap()).unwrap();
        assert!(cached_glb(&source).is_err());
        assert!(begin_static_import(&source, &flag).unwrap().is_some());
    }
    fs::remove_file(&path).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&source, &path).unwrap();
    let (ticket, _) = begin_static_import(&source, &flag).unwrap().unwrap();
    finish_static_import(ticket, &triangle(), &flag).unwrap();
    assert_eq!(fs::read(cached_glb(&source).unwrap()).unwrap(), bytes);
    assert_eq!(fs::read(&source).unwrap(), b"source");
    fs::remove_file(path).unwrap();
}

#[test]
fn reject_stale_and_cancelled_conversions_before_publishing() {
    let dir = TempDir::new();
    let source = dir.0.join("mesh.fbx");
    fs::write(&source, b"input").unwrap();
    let flag = AtomicBool::new(false);
    let (ticket, _) = begin_static_import(&source, &flag).unwrap().unwrap();
    let cache = ticket.cache_path.clone();
    fs::write(&source, b"new source bytes").unwrap();
    assert!(finish_static_import(ticket, &triangle(), &flag)
        .unwrap_err()
        .to_string()
        .contains("STATIC_IMPORT_CHANGED"));
    assert!(!cache.exists());
    let (ticket, _) = begin_static_import(&source, &flag).unwrap().unwrap();
    assert!(finish_static_import(ticket, &triangle(), &AtomicBool::new(true)).is_err());
    assert!(cached_glb(&source).is_err());
}

#[test]
fn reject_unbounded_or_invalid_static_input_before_use() {
    let dir = TempDir::new();
    let source = dir.0.join("mesh.dae");
    let flag = AtomicBool::new(false);
    File::create(&source).unwrap().set_len(8 * MIB + 1).unwrap();
    assert!(begin_static_import(&source, &flag)
        .unwrap_err()
        .to_string()
        .contains("STATIC_IMPORT_LIMIT"));
    let mut nan = triangle();
    nan[8..12].copy_from_slice(&f32::NAN.to_le_bytes());
    let mut bad_normal = triangle();
    bad_normal[28..32].fill(0);
    let mut trailing = triangle();
    trailing.push(0);
    for payload in [
        Vec::new(),
        vec![255; 12],
        triangle()[..16].to_vec(),
        nan,
        bad_normal,
        trailing,
    ] {
        assert!(build_glb(&source, &payload, &flag).is_err());
    }
}
