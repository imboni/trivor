use std::fs;
use std::path::Path;
use trivor_core::ModelListEntry;

use crate::model_assets::io_error;
use crate::LoadError;

pub const MODEL_EXTENSIONS: &[&str] = &["glb", "gltf", "obj", "stl", "ply", "fbx", "dae"];
const MAX_DEPTH: u8 = 4;

fn scan_dir(dir: &Path, depth: u8, out: &mut Vec<ModelListEntry>) -> Result<(), LoadError> {
    for entry in fs::read_dir(dir).map_err(|e| io_error(dir, e))? {
        let entry = entry.map_err(|e| io_error(dir, e))?;
        let path = entry.path();
        // DirEntry::file_type does not follow symlinks. Never escape the chosen
        // folder or offer sockets, devices and named pipes as model inputs.
        let kind = entry.file_type().map_err(|e| io_error(&path, e))?;
        if kind.is_dir() && depth < MAX_DEPTH {
            scan_dir(&path, depth + 1, out)?;
        } else if kind.is_file() {
            let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
                continue;
            };
            let format = ext.to_ascii_lowercase();
            if !MODEL_EXTENSIONS.contains(&format.as_str()) {
                continue;
            }
            let metadata = entry.metadata().map_err(|e| io_error(&path, e))?;
            if !metadata.is_file() {
                continue;
            }
            out.push(ModelListEntry {
                path: path.to_string_lossy().into_owned(),
                name: entry.file_name().to_string_lossy().into_owned(),
                format,
                file_size: metadata.len(),
            });
        }
    }
    Ok(())
}

/// A failed scan must not look like an empty folder when refreshing the library.
pub fn list_models_in_folder(dir: &Path) -> Result<Vec<ModelListEntry>, LoadError> {
    let root = dir.canonicalize().map_err(|e| io_error(dir, e))?;
    let mut items = Vec::new();
    scan_dir(&root, 0, &mut items)?;
    items.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::tests::TempDir;

    #[test]
    fn scan_is_stable_bounded_and_skips_symlinks_and_directories() {
        let root = TempDir::new();
        let dir = &root.0;
        fs::create_dir_all(dir.join("a/b/c/d/e")).unwrap();
        for name in [
            "Z.PLY",
            "a/1.DAE",
            "a/b/c/d/mesh.fBx",
            "a/b/c/d/e/too-deep.glb",
            "skip.txt",
        ] {
            fs::write(dir.join(name), b"123").unwrap();
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(dir, dir.join("a/loop")).unwrap();
            symlink(dir.join("Z.PLY"), dir.join("link.ply")).unwrap();
            fs::create_dir(dir.join("folder.obj")).unwrap();
        }
        let items = list_models_in_folder(dir).unwrap();
        assert_eq!(
            items.iter().map(|e| e.format.as_str()).collect::<Vec<_>>(),
            ["ply", "dae", "fbx"]
        );
        assert!(items.iter().all(|e| e.file_size == 3));
        assert!(list_models_in_folder(&dir.join("absent")).is_err());
        assert!(list_models_in_folder(&dir.join("Z.PLY")).is_err());
    }
}
