use super::*;
use crate::cache::tests::TempDir;
use crate::export_guard::dependency_stamp;
use serde_json::json;

#[test]
fn stale_dependency_list_with_new_stamps_cannot_overwrite_a_new_source_buffer() {
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    let source = write_model(&dir.0, doc.clone(), data.clone(), false);
    let victim = dir.0.join("victim.stl");
    std::fs::write(&victim, &data).unwrap();

    // Deterministically reproduce a mutation between referenced_paths and
    // stamp collection; no scheduling or sleep is involved in this regression.
    let dependencies = crate::cache::referenced_paths(&source).unwrap();
    doc["buffers"][0]["uri"] = json!("victim.stl");
    std::fs::write(&source, serde_json::to_vec(&doc).unwrap()).unwrap();
    let source_bytes = std::fs::read(&source).unwrap();
    let stamps = dependencies
        .iter()
        .map(|p| dependency_stamp(p))
        .collect::<Result<_, _>>()
        .unwrap();
    let snapshot = ProtectedSources {
        dependencies,
        stamps,
    };
    // The former stamp-only guard accepted this inconsistent snapshot.
    snapshot.check(&source, &victim).unwrap();
    let output = gltf_bytes(&source, 1., Format::Stl).unwrap();
    assert_eq!(output.len(), 134);
    let result = snapshot
        .check_before_write(&source, &victim)
        .and_then(|()| std::fs::write(&victim, &output).map_err(|e| io_error(&victim, e)));
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("MODEL_EXPORT_PROTECTED"));
    assert_eq!(std::fs::read(&victim).unwrap(), data);
    assert_eq!(std::fs::read(&source).unwrap(), source_bytes);
}

#[test]
fn stale_material_references_with_new_stamps_are_rejected_before_write() {
    let dir = TempDir::new();
    let source = dir.0.join("model.obj");
    let material = dir.0.join("color.mtl");
    let victim = dir.0.join("victim.stl");
    std::fs::write(&source, "mtllib color.mtl\n").unwrap();
    std::fs::write(&material, "map_Kd original.png\n").unwrap();
    std::fs::write(dir.0.join("original.png"), b"old texture").unwrap();
    std::fs::write(&victim, b"new texture must survive").unwrap();
    let dependencies = crate::cache::referenced_paths(&source).unwrap();
    std::fs::write(&material, "map_Kd victim.stl\n").unwrap();
    let stamps = dependencies
        .iter()
        .map(|p| dependency_stamp(p))
        .collect::<Result<_, _>>()
        .unwrap();
    let snapshot = ProtectedSources {
        dependencies,
        stamps,
    };
    snapshot.check(&source, &victim).unwrap();
    assert!(snapshot.check_before_write(&source, &victim).is_err());
    assert_eq!(std::fs::read(&victim).unwrap(), b"new texture must survive");
}

#[test]
fn oversized_obj_material_is_a_limit_and_leaves_existing_output_untouched() {
    let dir = TempDir::new();
    let source = dir.0.join("model.obj");
    let material = dir.0.join("oversized.mtl");
    let dest = dir.0.join("keep.stl");
    std::fs::write(&source, "mtllib oversized.mtl\n").unwrap();
    std::fs::File::create(&material)
        .unwrap()
        .set_len(33 * 1024 * 1024)
        .unwrap();
    std::fs::write(&dest, b"keep me").unwrap();
    let error = export_model_stl(&source, &dest, 1.).unwrap_err();
    assert!(error.to_string().contains("STL_EXPORT_LIMIT:"), "{error}");
    assert_eq!(std::fs::read(&dest).unwrap(), b"keep me");
    assert_eq!(std::fs::read(&source).unwrap(), b"mtllib oversized.mtl\n");
    assert_eq!(
        std::fs::metadata(&material).unwrap().len(),
        33 * 1024 * 1024
    );
}

#[test]
fn dependency_snapshot_rejects_changes_before_output_and_preserves_missing_path_protection() {
    let dir = TempDir::new();
    let source = dir.0.join("model.obj");
    let material = dir.0.join("color.mtl");
    let texture = dir.0.join("missing.png");
    let dest = dir.0.join("keep.stl");
    std::fs::write(&source, "mtllib color.mtl\n").unwrap();
    std::fs::write(&material, "map_Kd missing.png\n").unwrap();
    std::fs::write(&dest, b"keep me").unwrap();
    let snapshot = ProtectedSources::read(&source).unwrap();
    snapshot.check(&source, &dest).unwrap();
    assert!(snapshot.check(&source, &texture).is_err());

    std::fs::write(&material, "map_Kd changed.png\n# changed dependencies\n").unwrap();
    assert!(snapshot
        .check(&source, &dest)
        .unwrap_err()
        .to_string()
        .contains("MODEL_EXPORT_PROTECTED"));
    assert_eq!(std::fs::read(&dest).unwrap(), b"keep me");

    let snapshot = ProtectedSources::read(&source).unwrap();
    std::fs::write(&source, "mtllib another.mtl\n").unwrap();
    assert!(snapshot.check(&source, &dest).is_err());

    std::fs::write(&source, "mtllib color.mtl\n").unwrap();
    std::fs::write(&material, "map_Kd missing.png\n").unwrap();
    let snapshot = ProtectedSources::read(&source).unwrap();
    std::fs::write(&texture, b"new dependency").unwrap();
    assert!(snapshot.check(&source, &dest).is_err());
}

#[test]
fn reused_parser_errors_have_stable_stl_codes_and_preserve_io_errors() {
    let dir = TempDir::new();
    let source = dir.0.join("invalid.gltf");
    let dest = dir.0.join("keep.stl");
    std::fs::write(&source, b"{").unwrap();
    std::fs::write(&dest, b"keep me").unwrap();
    let error = export_model_stl(&source, &dest, 1.).unwrap_err();
    assert!(error.to_string().contains("STL_EXPORT_INVALID:"));
    assert_eq!(std::fs::read(&dest).unwrap(), b"keep me");
    let limit = normalize_error(parse_error(
        &source,
        "MODEL_PREPARATION_LARGE_FORMAT_UNSUPPORTED",
    ));
    assert!(limit.to_string().contains("STL_EXPORT_LIMIT:"));
    assert!(matches!(
        export_model_stl(&dir.0.join("missing.glb"), &dest, 1.),
        Err(LoadError::Io { .. })
    ));
}

fn model(positions: &[[f32; 3]], indices: Option<&[u16]>, mode: u8) -> (Value, Vec<u8>) {
    let mut data: Vec<u8> = positions
        .iter()
        .flatten()
        .flat_map(|n| n.to_le_bytes())
        .collect();
    let mut doc = json!({"asset":{"version":"2.0"},"scenes":[{"nodes":[0]}],"nodes":[{"mesh":0}],"meshes":[{"primitives":[{"attributes":{"POSITION":0},"mode":mode}]}],"buffers":[{"byteLength":data.len()}],"bufferViews":[{"buffer":0,"byteLength":data.len()}],"accessors":[{"bufferView":0,"componentType":5126,"count":positions.len(),"type":"VEC3"}]});
    if let Some(indices) = indices {
        doc["bufferViews"]
            .as_array_mut()
            .unwrap()
            .push(json!({"buffer":0,"byteOffset":data.len(),"byteLength":indices.len()*2}));
        doc["accessors"].as_array_mut().unwrap().push(
            json!({"bufferView":1,"componentType":5123,"count":indices.len(),"type":"SCALAR"}),
        );
        doc["meshes"][0]["primitives"][0]["indices"] = json!(1);
        data.extend(indices.iter().flat_map(|n| n.to_le_bytes()));
    }
    doc["buffers"][0]["byteLength"] = json!(data.len());
    (doc, data)
}
fn triangle() -> (Value, Vec<u8>) {
    model(&[[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]], None, 4)
}
fn write_model(dir: &Path, mut doc: Value, data: Vec<u8>, glb: bool) -> PathBuf {
    if glb {
        let path = dir.join("source.glb");
        let bytes = gltf::binary::Glb {
            header: gltf::binary::Header {
                magic: *b"glTF",
                version: 2,
                length: 0,
            },
            json: std::borrow::Cow::Owned(serde_json::to_vec(&doc).unwrap()),
            bin: Some(std::borrow::Cow::Owned(data)),
        }
        .to_vec()
        .unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    } else {
        let path = dir.join("source.gltf");
        doc["buffers"][0]["uri"] = json!("geometry%20data.bin");
        std::fs::write(dir.join("geometry data.bin"), data).unwrap();
        std::fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        path
    }
}
fn read_triangles(path: &Path) -> Vec<stl_io::Triangle> {
    let mut file = File::open(path).unwrap();
    stl_io::create_stl_reader(&mut file)
        .unwrap()
        .map(Result::unwrap)
        .collect()
}
fn assert_failure(doc: Value, data: Vec<u8>, code: &str) {
    let dir = TempDir::new();
    let source = write_model(&dir.0, doc, data, true);
    let dest = dir.0.join("keep.stl");
    std::fs::write(&dest, b"keep me").unwrap();
    let before = std::fs::read(&source).unwrap();
    let err = export_model_stl(&source, &dest, 1.)
        .unwrap_err()
        .to_string();
    assert!(err.contains(code), "{err}");
    assert_eq!(std::fs::read(&dest).unwrap(), b"keep me");
    assert_eq!(std::fs::read(&source).unwrap(), before);
}

#[test]
fn original_glb_and_external_gltf_roundtrip_with_unit_conversion() {
    for glb in [true, false] {
        for scale in [1., 1000.] {
            let dir = TempDir::new();
            let (doc, data) = triangle();
            let source = write_model(&dir.0, doc, data, glb);
            let dest = dir.0.join("triangle.stl");
            export_model_stl(&source, &dest, scale).unwrap();
            let triangles = read_triangles(&dest);
            assert_eq!(triangles.len(), 1);
            assert_eq!(triangles[0].normal.0, [0., 0., 1.]);
            assert_eq!(triangles[0].vertices[1].0, [scale as f32, 0., 0.]);
            assert_eq!(std::fs::metadata(&dest).unwrap().len(), 134);
            let mut file = File::open(&dest).unwrap();
            let mesh = stl_io::read_stl(&mut file).unwrap();
            assert_eq!(mesh.faces.len(), 1);
            assert_eq!(mesh.vertices.len(), 3);
        }
    }
}
#[test]
fn hierarchy_default_scene_and_repeated_mesh_instances_preserve_world_geometry() {
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    doc["scenes"] = json!([{"nodes":[3]},{"nodes":[0]}]);
    doc["scene"] = json!(1);
    doc["nodes"] = json!([{"translation":[10,20,30],"children":[1,2]},{"mesh":0,"scale":[2,3,4]},{"mesh":0,"translation":[-5,0,0]},{"mesh":0,"translation":[999,0,0]}]);
    let source = write_model(&dir.0, doc, data, true);
    let dest = dir.0.join("out.stl");
    export_model_stl(&source, &dest, 1.).unwrap();
    let t = read_triangles(&dest);
    assert_eq!(t.len(), 2);
    assert_eq!(
        t[0].vertices.map(|v| v.0),
        [[10., 20., 30.], [12., 20., 30.], [10., 23., 30.]]
    );
    assert_eq!(t[1].vertices[0].0, [5., 20., 30.]);
}
#[test]
fn mirrored_nonuniform_transform_repairs_winding_and_computes_unit_normals() {
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    doc["nodes"][0]["scale"] = json!([-2, 3, 4]);
    let source = write_model(&dir.0, doc, data, true);
    let dest = dir.0.join("out.stl");
    export_model_stl(&source, &dest, 1.).unwrap();
    let t = read_triangles(&dest);
    assert_eq!(
        t[0].vertices.map(|v| v.0),
        [[0., 0., 0.], [0., 3., 0.], [-2., 0., 0.]]
    );
    assert_eq!(t[0].normal.0, [0., 0., 1.]);
}
#[test]
fn strips_fans_and_indexed_triangles_triangulate_in_order() {
    for (mode, indices) in [
        (4, vec![0, 1, 2, 2, 1, 3]),
        (5, vec![0, 1, 2, 3]),
        (6, vec![0, 1, 3, 2]),
    ] {
        let dir = TempDir::new();
        let (doc, data) = model(
            &[[0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [1., 1., 0.]],
            Some(&indices),
            mode,
        );
        let source = write_model(&dir.0, doc, data, true);
        let dest = dir.0.join("out.stl");
        export_model_stl(&source, &dest, 1.).unwrap();
        let t = read_triangles(&dest);
        assert_eq!(t.len(), 2);
        assert!(t.iter().all(|t| t.normal.0 == [0., 0., 1.]));
    }
}
#[test]
fn sparse_positions_and_interleaved_storage_are_supported() {
    let dir = TempDir::new();
    let (mut doc, mut data) = triangle();
    let off = data.len();
    data.extend_from_slice(&[1, 2, 0, 0]);
    let values = data.len();
    for n in [2f32, 0., 0., 0., 3., 0.] {
        data.extend_from_slice(&n.to_le_bytes());
    }
    doc["buffers"][0]["byteLength"] = json!(data.len());
    doc["bufferViews"].as_array_mut().unwrap().extend([
        json!({"buffer":0,"byteOffset":off,"byteLength":2}),
        json!({"buffer":0,"byteOffset":values,"byteLength":24}),
    ]);
    doc["accessors"][0]["sparse"] = json!({"count":2,"indices":{"bufferView":1,"componentType":5121},"values":{"bufferView":2}});
    let source = write_model(&dir.0, doc, data, true);
    let dest = dir.0.join("out.stl");
    export_model_stl(&source, &dest, 1.).unwrap();
    assert_eq!(
        read_triangles(&dest)[0].vertices.map(|v| v.0),
        [[0., 0., 0.], [2., 0., 0.], [0., 3., 0.]]
    );
    let (mut doc, _) = triangle();
    let data: Vec<u8> = [0f32, 0., 0., 99., 1., 0., 0., 99., 0., 1., 0., 99.]
        .iter()
        .flat_map(|n| n.to_le_bytes())
        .collect();
    doc["buffers"][0]["byteLength"] = json!(48);
    doc["bufferViews"][0]["byteLength"] = json!(48);
    doc["bufferViews"][0]["byteStride"] = json!(16);
    let source = write_model(&dir.0, doc, data, true);
    export_model_stl(&source, &dest, 1.).unwrap();
    assert_eq!(read_triangles(&dest)[0].vertices[1].0, [1., 0., 0.]);
}
#[test]
fn data_uri_buffers_and_default_pose_animations_do_not_require_images() {
    use base64::Engine;
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    doc["buffers"][0]["uri"] = json!(format!(
        "data:application/octet-stream;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    ));
    doc["animations"] = json!([{"name":"ignored playback","channels":[],"samplers":[]}]);
    doc["images"] = json!([{"uri":"missing-texture.png"}]);
    let source = dir.0.join("embedded.gltf");
    std::fs::write(&source, serde_json::to_vec(&doc).unwrap()).unwrap();
    let dest = dir.0.join("out.stl");
    export_model_stl(&source, &dest, 1.).unwrap();
    assert_eq!(read_triangles(&dest)[0].vertices[1].0, [1., 0., 0.]);
}
#[test]
fn rejects_bad_indices_ranges_nonfinite_and_empty_geometry_without_touching_destination() {
    let (mut doc, data) = model(
        &[[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]],
        Some(&[0, 1, 9]),
        4,
    );
    assert_failure(doc.clone(), data.clone(), "STL_EXPORT_INVALID");
    doc["accessors"][0]["byteOffset"] = json!(usize::MAX);
    assert_failure(doc, data, "STL_EXPORT_INVALID");
    let (doc, data) = model(&[[0., 0., 0.], [f32::NAN, 0., 0.], [0., 1., 0.]], None, 4);
    assert_failure(doc, data, "STL_EXPORT_INVALID");
    let (doc, data) = model(&[[0., 0., 0.], [0., 0., 0.], [0., 0., 0.]], None, 4);
    assert_failure(doc, data, "STL_EXPORT_EMPTY");
    let (mut doc, data) = triangle();
    doc["accessors"][0]["count"] = json!(TRIANGLE_LIMIT * 3 + 1);
    assert_failure(doc, data, "STL_EXPORT_LIMIT");
    let (mut doc, data) = triangle();
    doc["buffers"][0]["byteLength"] = json!(BYTE_LIMIT + 1);
    assert_failure(doc, data, "STL_EXPORT_LIMIT");
}
#[test]
fn refuses_unsupported_geometry_instead_of_exporting_a_partial_scene() {
    let (doc, data) = triangle();
    for mut altered in [
        doc.clone(),
        doc.clone(),
        doc.clone(),
        doc.clone(),
        doc.clone(),
        doc.clone(),
    ]
    .into_iter()
    .enumerate()
    {
        match altered.0 {
            0 => altered.1["nodes"][0]["skin"] = json!(0),
            1 => altered.1["meshes"][0]["primitives"][0]["targets"] = json!([{}]),
            2 => altered.1["nodes"][0]["extensions"] = json!({"EXT_mesh_gpu_instancing":{}}),
            3 => {
                altered.1["meshes"][0]["primitives"][0]["extensions"] =
                    json!({"KHR_draco_mesh_compression":{}})
            }
            4 => altered.1["bufferViews"][0]["extensions"] = json!({"EXT_meshopt_compression":{}}),
            _ => altered.1["meshes"][0]["primitives"][0]["mode"] = json!(1),
        };
        assert_failure(altered.1, data.clone(), "STL_EXPORT_UNSUPPORTED");
    }
}
#[test]
fn cycles_depth_and_projective_matrices_are_rejected() {
    let (mut doc, data) = triangle();
    doc["nodes"][0]["children"] = json!([0]);
    assert_failure(doc, data, "STL_EXPORT_INVALID");
    let (mut doc, data) = triangle();
    doc["nodes"] = Value::Array(
        (0..130)
            .map(|i| {
                if i == 129 {
                    json!({"mesh":0})
                } else {
                    json!({"children":[i+1]})
                }
            })
            .collect(),
    );
    assert_failure(doc, data, "STL_EXPORT_LIMIT");
    let (mut doc, data) = triangle();
    let mut matrix = DMat4::IDENTITY.to_cols_array();
    matrix[3] = 1.;
    doc["nodes"][0]["matrix"] = json!(matrix);
    assert_failure(doc, data, "STL_EXPORT_INVALID");
}
#[test]
fn source_buffer_image_symlink_and_hardlink_destinations_are_protected() {
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    doc["images"] = json!([{"uri":"texture.png"}]);
    std::fs::write(dir.0.join("texture.png"), b"texture").unwrap();
    let source = write_model(&dir.0, doc, data, false);
    for dest in [
        &source,
        &dir.0.join("geometry data.bin"),
        &dir.0.join("texture.png"),
    ] {
        let before = std::fs::read(dest).unwrap();
        let err = export_model_stl(&source, dest, 1.).unwrap_err().to_string();
        assert!(err.contains("STL_EXPORT_INVALID"));
        assert_eq!(std::fs::read(dest).unwrap(), before);
    }
    #[cfg(unix)]
    {
        let symlink = dir.0.join("link.stl");
        std::os::unix::fs::symlink(&source, &symlink).unwrap();
        assert!(export_model_stl(&source, &symlink, 1.)
            .unwrap_err()
            .to_string()
            .contains("STL_EXPORT_INVALID"));
        let hardlink = dir.0.join("hard.stl");
        std::fs::hard_link(dir.0.join("geometry data.bin"), &hardlink).unwrap();
        assert!(export_model_stl(&source, &hardlink, 1.)
            .unwrap_err()
            .to_string()
            .contains("STL_EXPORT_INVALID"));
    }
}
#[test]
fn binary_and_ascii_stl_input_recompute_normals_and_scale() {
    let dir = TempDir::new();
    let source = dir.0.join("source.stl");
    std::fs::write(&source,b"solid test\nfacet normal 9 9 9\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test\n").unwrap();
    let binary = dir.0.join("binary.stl");
    export_model_stl(&source, &binary, 1000.).unwrap();
    let t = read_triangles(&binary);
    assert_eq!(t[0].normal.0, [0., 0., 1.]);
    assert_eq!(t[0].vertices[1].0, [1000., 0., 0.]);
    let again = dir.0.join("again.stl");
    export_model_stl(&binary, &again, 1.).unwrap();
    assert_eq!(
        std::fs::read(binary).unwrap(),
        std::fs::read(again).unwrap()
    );
}
#[test]
fn invalid_scale_and_source_size_fail_before_output_is_created() {
    let dir = TempDir::new();
    let (doc, data) = triangle();
    let source = write_model(&dir.0, doc, data, true);
    let dest = dir.0.join("out.stl");
    for scale in [0., -1., f64::NAN, f64::INFINITY, 10.] {
        assert!(export_model_stl(&source, &dest, scale)
            .unwrap_err()
            .to_string()
            .contains("STL_EXPORT_INVALID"));
        assert!(!dest.exists());
    }
    let huge = dir.0.join("huge.glb");
    File::create(&huge)
        .unwrap()
        .set_len(BYTE_LIMIT as u64 + 1)
        .unwrap();
    assert!(export_model_stl(&huge, &dest, 1.)
        .unwrap_err()
        .to_string()
        .contains("STL_EXPORT_LIMIT"));
    assert!(!dest.exists());
}
#[test]
fn obj_converter_exports_uncompressed_original_geometry_and_protects_materials() {
    crate::set_gltfpack_dev_bundle(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri"),
    );
    if crate::gltf_optimize::resolve_gltfpack().is_none() {
        eprintln!("OBJ integration requires bundled gltfpack");
        return;
    }
    let dir = TempDir::new();
    let source = dir.0.join("model.obj");
    std::fs::write(
        &source,
        b"mtllib model.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl plain\nf 1 2 3\n",
    )
    .unwrap();
    let material = dir.0.join("model.mtl");
    std::fs::write(&material, b"newmtl plain\nKd 1 0 0\n").unwrap();
    assert!(export_model_stl(&source, &material, 1.)
        .unwrap_err()
        .to_string()
        .contains("STL_EXPORT_INVALID"));
    let dest = dir.0.join("out.stl");
    export_model_stl(&source, &dest, 1.).unwrap();
    assert_eq!(read_triangles(&dest).len(), 1);
}

#[test]
fn missing_texture_destination_is_protected_without_reading_the_texture() {
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    doc["images"] = json!([{"uri":"missing.png"}]);
    let source = write_model(&dir.0, doc, data, true);
    let dest = dir.0.join("missing.png");
    assert!(export_model_stl(&source, &dest, 1.)
        .unwrap_err()
        .to_string()
        .contains("STL_EXPORT_INVALID"));
    assert!(!dest.exists());
}

#[test]
fn obj_is_one_static_file_with_world_coordinates_correct_winding_and_no_materials() {
    let dir = TempDir::new();
    let (mut doc, data) = triangle();
    doc["nodes"] = json!([{"mesh":0,"scale":[-2,3,4]}, {"mesh":0,"translation":[10,20,30]}]);
    doc["scenes"][0]["nodes"] = json!([0, 1]);
    doc["images"] = json!([{"uri":"unused.png"}]);
    doc["animations"] = json!([{"name":"ignored playback","channels":[],"samplers":[]}]);
    let out = TempDir::new();
    let dest = out.0.join("model.obj");
    for glb in [false, true] {
        let source = write_model(&dir.0, doc.clone(), data.clone(), glb);
        export_model_obj(&source, &dest).unwrap();
        let text = std::fs::read_to_string(&dest).unwrap();
        let lines: Vec<_> = text
            .lines()
            .filter(|s| s.starts_with("v ") || s.starts_with("f "))
            .collect();
        assert_eq!(
            lines,
            [
                "v 0 0 0",
                "v 0 3 0",
                "v -2 0 0",
                "f 1//1 2//1 3//1",
                "v 10 20 30",
                "v 11 20 30",
                "v 10 21 30",
                "f 4//2 5//2 6//2",
            ]
        );
        let normals: Vec<_> = text
            .lines()
            .filter_map(|line| line.strip_prefix("vn "))
            .map(|fields| {
                fields
                    .split_whitespace()
                    .map(|v| v.parse::<f32>().unwrap())
                    .collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(normals, [[0., 0., 1.]; 2]);
        assert!(!text.contains("mtllib") && !text.contains("usemtl"));
        assert_eq!(std::fs::read_dir(&out.0).unwrap().count(), 1);
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        crate::set_gltfpack_dev_bundle(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri"),
        );
        let summary = crate::load_scene_summary(&dest, None).unwrap();
        assert_eq!(summary.triangle_count, 2);
        let back = dir.0.join("back.stl");
        export_model_stl(&dest, &back, 1.).unwrap();
        assert_eq!(read_triangles(&back).len(), 2);
    }
}

#[test]
fn obj_reports_format_specific_errors_and_preserves_referenced_files() {
    let dir = TempDir::new();
    let dest = dir.0.join("out.obj");
    let (mut doc, data) = triangle();
    doc["images"] = json!([{"uri":"unused.png"}]);
    let source = write_model(&dir.0, doc.clone(), data.clone(), false);
    for path in [
        &source,
        &dir.0.join("geometry data.bin"),
        &dir.0.join("unused.png"),
    ] {
        let before = std::fs::read(path).ok();
        let error = export_model_obj(&source, path).unwrap_err().to_string();
        assert!(error.contains("OBJ_EXPORT_INVALID:"), "{error}");
        assert_eq!(std::fs::read(path).ok(), before);
    }
    std::fs::write(&dest, b"keep").unwrap();
    for (mode, count, code) in [
        (0, 3, "UNSUPPORTED"),
        (4, TRIANGLE_LIMIT * 3 + 1, "LIMIT"),
        (4, 5, "INVALID"),
    ] {
        doc["accessors"][0]["count"] = json!(count);
        doc["meshes"][0]["primitives"][0]["mode"] = json!(mode);
        let source = write_model(&dir.0, doc.clone(), data.clone(), true);
        let error = export_model_obj(&source, &dest).unwrap_err().to_string();
        assert!(error.contains(&format!("OBJ_EXPORT_{code}:")), "{error}");
        assert_eq!(std::fs::read(&dest).unwrap(), b"keep");
    }
    let (doc, data) = model(&[[0., 0., 0.]; 3], None, 4);
    let source = write_model(&dir.0, doc, data, true);
    assert!(export_model_obj(&source, &dest)
        .unwrap_err()
        .to_string()
        .contains("OBJ_EXPORT_EMPTY:"));
    assert_eq!(std::fs::read(&dest).unwrap(), b"keep");
}

#[test]
fn shared_stl_reader_handles_multiple_solids_and_binary_header_starting_with_solid() {
    let dir = TempDir::new();
    let source = dir.0.join("multi.stl");
    let solid = "solid part\nfacet normal 0 0 1\n outer loop\n vertex 0 0 0\nvertex 2 0 0\nvertex 0 3 0\nendloop\nendfacet\nendsolid part\n";
    std::fs::write(&source, solid.repeat(2)).unwrap();
    let binary = dir.0.join("binary.stl");
    export_model_stl(&source, &binary, 1.).unwrap();
    let mut bytes = std::fs::read(&binary).unwrap();
    assert_eq!(bytes.len(), 184);
    bytes[..7].copy_from_slice(b"solid \n");
    std::fs::write(&binary, &bytes).unwrap();
    let obj = dir.0.join("out.obj");
    let glb = dir.0.join("out.glb");
    for model in [&source, &binary] {
        export_model_obj(model, &obj).unwrap();
        assert_eq!(
            std::fs::read_to_string(&obj)
                .unwrap()
                .matches("\nf ")
                .count(),
            2
        );
        crate::export_model_glb(model, &glb).unwrap();
        let summary = crate::load_scene_summary(&glb, None).unwrap();
        assert_eq!((summary.triangle_count, summary.vertex_count), (2, 6));
        assert_eq!(
            crate::load_scene_summary(model, None)
                .unwrap()
                .triangle_count,
            2
        );
        gltf::import_slice(std::fs::read(&glb).unwrap()).unwrap();
    }
    std::fs::write(&obj, b"keep").unwrap();
    for malformed in [
        format!("{solid}solid unexpected EOF\n").into_bytes(),
        bytes[..bytes.len() - 1].to_vec(),
        [b"solid ".as_slice(), &vec![b'a'; 1024 * 1024]].concat(),
    ] {
        std::fs::write(&source, malformed).unwrap();
        assert!(export_model_obj(&source, &obj).is_err());
        assert_eq!(std::fs::read(&obj).unwrap(), b"keep");
        assert!(crate::load_scene_summary(&source, None).is_err());
    }
}
