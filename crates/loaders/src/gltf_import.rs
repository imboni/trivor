//! Import OBJ / STL into cached GLB for model-viewer.

use crate::cache;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;

use crate::gltf_loader::inspect_gltf_summary;
use crate::gltf_optimize::{check_cancelled, resolve_gltfpack};
use crate::LoadError;
use crate::ProgressFn;
use trivor_core::SceneSummary;

use crate::stl_glb;

fn report_progress(progress: Option<&ProgressFn<'_>>, pct: u8) {
    if let Some(f) = progress {
        f(pct.min(100));
    }
}

fn sidecar_missing_error(source: &Path) -> LoadError {
    LoadError::Parse {
        path: source.to_path_buf(),
        message: "GLTFPACK_SIDECAR_MISSING".into(),
    }
}

fn import_failed_error(source: &Path, detail: &str) -> LoadError {
    LoadError::Parse {
        path: source.to_path_buf(),
        message: format!("IMPORT_FAILED:{detail}"),
    }
}

fn run_gltfpack_import(
    source: &Path,
    dest: &Path,
    cancelled: &AtomicBool,
) -> Result<(), LoadError> {
    let gltfpack = resolve_gltfpack().ok_or_else(|| sidecar_missing_error(source))?;
    let mut command = Command::new(&gltfpack);
    command
        .arg("-i")
        .arg(source)
        .arg("-o")
        .arg(dest)
        .arg("-cc")
        .arg("-noq");
    if let Err(e) = crate::gltf_optimize::run_cancellable(&mut command, source, 0, cancelled) {
        check_cancelled(source, cancelled)?;
        tracing::warn!(path = %source.display(), %e, "failed to run gltfpack import");
        return Err(import_failed_error(source, "gltfpack"));
    }

    if cache::valid_glb(dest) {
        return Ok(());
    }

    tracing::warn!(
        path = %source.display(),
        "gltfpack import produced an invalid GLB"
    );
    Err(import_failed_error(source, "gltfpack"))
}

/// Reuse one OBJ/MTL scan for texture budgets, access checks and cache identity.
pub(crate) fn legacy_viewer_cache(
    source: &Path,
    cancelled: &AtomicBool,
    progress: Option<&ProgressFn<'_>>,
) -> Result<PathBuf, LoadError> {
    report_progress(progress, 5);
    let paths = crate::viewer_prepare::legacy_viewer_paths(source, cancelled)?;
    let is_obj = source
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("obj"));
    if is_obj {
        for path in &paths {
            check_cancelled(source, cancelled)?;
            std::fs::File::open(path).map_err(|e| crate::model_assets::io_error(path, e))?;
        }
    }
    let tag = if is_obj {
        "imported-obj-v3"
    } else {
        "imported-stl-v3"
    };
    let key = cache::cache_key_for_paths(paths.iter().map(PathBuf::as_path), tag)?;
    import_to_cache(source, is_obj, key, cancelled, progress)
}

/// Export may accept larger STL inputs under the native triangle budget.
pub(crate) fn legacy_export_cache(source: &Path) -> Result<PathBuf, LoadError> {
    let cancelled = AtomicBool::new(false);
    if source
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("stl"))
    {
        let key = cache::cache_key_for_paths([source], "imported-stl-v3")?;
        import_to_cache(source, false, key, &cancelled, None)
    } else {
        legacy_viewer_cache(source, &cancelled, None)
    }
}

fn import_to_cache(
    source: &Path,
    is_obj: bool,
    key: String,
    cancelled: &AtomicBool,
    progress: Option<&ProgressFn<'_>>,
) -> Result<PathBuf, LoadError> {
    let dest = crate::viewer_cache_dir().join(format!("{key}.glb"));
    if !cache::valid_glb(&dest) {
        report_progress(progress, if is_obj { 20 } else { 25 });
        check_cancelled(source, cancelled)?;
        cache::write_atomic(&dest, |temp| {
            if is_obj {
                run_gltfpack_import(source, temp, cancelled)?;
            } else {
                stl_glb::write_stl_as_glb(source, temp, cancelled)?;
            }
            check_cancelled(source, cancelled)
        })?;
    }
    check_cancelled(source, cancelled)?;
    report_progress(progress, 100);
    Ok(dest)
}

/// Inspector metadata for imported formats (convert-then-inspect, preserve source format label).
pub fn load_imported_scene_summary(
    source: &Path,
    format: &str,
    cancelled: &AtomicBool,
    progress: Option<&ProgressFn<'_>>,
) -> Result<SceneSummary, LoadError> {
    let source = source.canonicalize().map_err(|e| LoadError::Io {
        path: source.to_path_buf(),
        message: e.to_string(),
    })?;
    let source = source.as_path();
    let glb = match format {
        "obj" | "stl" => legacy_viewer_cache(source, cancelled, progress)?,
        "ply" | "fbx" | "dae" => crate::converted_import::cached_glb(source)?,
        other => return Err(LoadError::UnsupportedFormat(other.into())),
    };
    let mut summary = inspect_gltf_summary(&glb, None)?;
    summary.format = format.to_string();
    summary.path = source.to_string_lossy().into_owned();
    summary.name = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("model")
        .to_string();
    summary.file_size = crate::file_size(source)?;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::tests::TempDir;

    #[test]
    fn cancellation_at_import_start_never_publishes_obj_or_stl_cache() {
        let triangle = concat!(
            "solid triangle\nfacet normal 0 0 1\nouter loop\n",
            "vertex 0 0 0\nvertex 2 0 0\nvertex 0 3 0\n",
            "endloop\nendfacet\nendsolid triangle\n",
        );
        for (ext, body) in [
            ("obj", "v 0 0 0\nv 2 0 0\nv 0 3 0\nf 1 2 3\n"),
            ("stl", triangle),
        ] {
            let dir = TempDir::new();
            let source = dir.0.join(format!("triangle.{ext}"));
            std::fs::write(&source, body).unwrap();
            let key = cache::cache_key(&source, &format!("imported-{ext}-v3")).unwrap();
            let cache = crate::viewer_cache_dir().join(format!("{key}.glb"));
            let cancelled = AtomicBool::new(false);
            let stop = |pct: u8| {
                if pct >= 20 {
                    cancelled.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            };
            let check = |e: LoadError| {
                assert!(e.to_string().contains("MODEL_PREPARATION_CANCELLED"), "{e}");
                assert!(!cache.exists(), "{ext}");
            };
            check(crate::prepare_viewer_model(&source, None, &cancelled, Some(&stop)).unwrap_err());
            cancelled.store(false, std::sync::atomic::Ordering::Relaxed);
            check(
                crate::load_scene_summary_cancellable(&source, &cancelled, Some(&stop))
                    .unwrap_err(),
            );
        }
    }

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    fn bundled_obj_import_and_export_preserve_geometry() {
        let bundle = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../src-tauri/bin/gltfpack-aarch64-apple-darwin");
        crate::set_gltfpack_path(bundle);
        let dir = TempDir::new();
        let source = dir.0.join("triangle.obj");
        std::fs::write(&source, "v 0 0 0\nv 2 0 0\nv 0 3 0\nf 1 2 3\n").unwrap();
        let summary = crate::load_scene_summary(&source, None).unwrap();
        assert_eq!(summary.name, "triangle.obj");
        assert_eq!(summary.triangle_count, 1);
        assert_eq!(
            (summary.bounds_w, summary.bounds_h, summary.bounds_d),
            (2.0, 3.0, 0.0)
        );
        let dest = dir.0.join("exported.glb");
        crate::export_model_glb(&source, &dest).unwrap();
        assert!(cache::valid_glb(&dest));
        let exported = crate::inspect_gltf_summary(&dest, None).unwrap();
        assert_eq!(exported.triangle_count, 1);
        assert_eq!((exported.bounds_w, exported.bounds_h), (2.0, 3.0));
        let imported = legacy_export_cache(&source.canonicalize().unwrap()).unwrap();
        std::fs::remove_file(imported).unwrap();
    }

    #[test]
    fn stl_summary_preserves_filename_path_and_geometry() {
        let dir = TempDir::new();
        let source = dir.0.join("triangle.STL");
        std::fs::write(&source, "solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 3 0\nendloop\nendfacet\nendsolid triangle\n").unwrap();
        let summary = crate::load_scene_summary(&source, None).unwrap();
        assert_eq!(summary.name, "triangle.STL");
        assert_eq!(
            summary.path,
            source.canonicalize().unwrap().to_string_lossy()
        );
        assert_eq!(summary.format, "stl");
        assert_eq!(summary.triangle_count, 1);
        assert_eq!(summary.vertex_count, 3);
        assert_eq!(
            (summary.bounds_w, summary.bounds_h, summary.bounds_d),
            (2.0, 3.0, 0.0)
        );
        let imported = legacy_export_cache(&source.canonicalize().unwrap()).unwrap();
        assert!(cache::valid_glb(&imported));
        std::fs::remove_file(imported).unwrap();
    }
}
