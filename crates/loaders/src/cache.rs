//! Cache identity includes source location and referenced assets; writes are published atomically.

use std::collections::{hash_map::DefaultHasher, BTreeSet};
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(test)]
use std::time::UNIX_EPOCH;

use crate::model_assets::io_error;
use crate::LoadError;

static TEMP_ID: AtomicU64 = AtomicU64::new(0);

// Keep dependency discovery within the existing legacy-import budget, before
// opening material files. Limits also cover files growing during the scan.
const OBJ_BYTES: u64 = crate::gltf_inspect::PREVIEW_OPTIMIZE_BYTES;
const MTL_BYTES: u64 = 32 * 1024 * 1024;
const OBJ_LINE_BYTES: usize = 1024 * 1024;
const OBJ_PATHS: usize = 10_000;
const OBJ_PATH_PROBES: usize = 100_000;
const OBJ_PATH_PROBE_BYTES: usize = 16 * 1024 * 1024;

fn obj_limit(source: &Path) -> LoadError {
    crate::asset_uri::parse_error(source, "MODEL_PREPARATION_LARGE_FORMAT_UNSUPPORTED")
}

struct ObjDependencies<'a> {
    source: &'a Path,
    cancelled: &'a AtomicBool,
    paths: BTreeSet<PathBuf>,
    materials: BTreeSet<(PathBuf, PathBuf)>,
    dependency_bytes: u64,
    scanned_bytes: u64,
    probes: usize,
    probe_bytes: usize,
}

impl<'a> ObjDependencies<'a> {
    fn new(source: &'a Path, cancelled: &'a AtomicBool) -> Self {
        Self {
            source,
            cancelled,
            paths: BTreeSet::new(),
            materials: BTreeSet::new(),
            dependency_bytes: 0,
            scanned_bytes: 0,
            probes: 0,
            probe_bytes: 0,
        }
    }

    fn add(&mut self, path: PathBuf) -> Result<(), LoadError> {
        if self.paths.contains(&path) {
            return Ok(());
        }
        if self.paths.len() >= OBJ_PATHS {
            return Err(obj_limit(self.source));
        }
        match std::fs::metadata(&path) {
            Ok(meta) => {
                if !meta.is_file() {
                    return Err(crate::asset_uri::parse_error(
                        self.source,
                        "OBJ dependency is not a regular file",
                    ));
                }
                self.dependency_bytes = self
                    .dependency_bytes
                    .checked_add(meta.len())
                    .filter(|n| *n < OBJ_BYTES)
                    .ok_or_else(|| obj_limit(self.source))?;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(io_error(&path, err)),
        }
        self.paths.insert(path);
        Ok(())
    }

    fn is_file(&mut self, path: &Path) -> Result<bool, LoadError> {
        crate::gltf_optimize::check_cancelled(self.source, self.cancelled)?;
        self.probes += 1;
        self.probe_bytes = self.probe_bytes.saturating_add(path.as_os_str().len());
        if self.probes > OBJ_PATH_PROBES || self.probe_bytes > OBJ_PATH_PROBE_BYTES {
            return Err(obj_limit(self.source));
        }
        dependency_is_file(path)
    }

    fn lines(&mut self, path: &Path, limit: u64, material: bool) -> Result<(), LoadError> {
        // Check metadata before open: a FIFO must never block this worker.
        let meta = std::fs::metadata(path).map_err(|e| io_error(path, e))?;
        if !meta.is_file() {
            return Err(crate::asset_uri::parse_error(
                self.source,
                "OBJ dependency is not a regular file",
            ));
        }
        if meta.len() > limit || self.scanned_bytes.saturating_add(meta.len()) >= OBJ_BYTES {
            return Err(obj_limit(self.source));
        }
        let file = std::fs::File::open(path).map_err(|e| io_error(path, e))?;
        let mut reader = BufReader::new(file.take(limit + 1));
        let mut consumed = 0u64;
        let mut line = String::new();
        loop {
            crate::gltf_optimize::check_cancelled(self.source, self.cancelled)?;
            line.clear();
            // Take on the buffered reader caps allocation before read_line.
            let count = reader
                .by_ref()
                .take(OBJ_LINE_BYTES as u64 + 1)
                .read_line(&mut line)
                .map_err(|e| io_error(path, e))?;
            if count == 0 {
                break;
            }
            consumed += count as u64;
            self.scanned_bytes += count as u64;
            if count > OBJ_LINE_BYTES || consumed > limit || self.scanned_bytes >= OBJ_BYTES {
                return Err(obj_limit(self.source));
            }
            if material {
                self.material_line(path, &line)?;
            } else {
                self.obj_line(&line)?;
            }
        }
        Ok(())
    }

    fn obj_line(&mut self, line: &str) -> Result<(), LoadError> {
        let mut parts = line.trim_start().splitn(2, char::is_whitespace);
        if parts.next() != Some("mtllib") {
            return Ok(());
        }
        let rest = parts.next().unwrap_or("").trim();
        let base = self.source.parent().unwrap_or_else(|| Path::new("."));
        // Preserve complete names containing spaces or '#', before trying comments.
        let whole = base.join(rest.trim_matches('"'));
        let libraries = if self.is_file(&whole)? {
            vec![whole]
        } else {
            let rest = rest.split('#').next().unwrap_or("").trim();
            let whole = base.join(rest.trim_matches('"'));
            if self.is_file(&whole)? {
                vec![whole]
            } else {
                let mut libraries = Vec::new();
                for name in rest.split_whitespace() {
                    if libraries.len() >= OBJ_PATHS {
                        return Err(obj_limit(self.source));
                    }
                    libraries.push(base.join(name.trim_matches('"')));
                }
                libraries
            }
        };
        for library in libraries {
            self.add(library.clone())?;
            let real = match library.canonicalize() {
                Ok(path) => path,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(err) => return Err(io_error(&library, err)),
            };
            let parent = library
                .parent()
                .unwrap_or(base)
                .canonicalize()
                .map_err(|e| io_error(&library, e))?;
            // A symlinked MTL can resolve relative textures in a different
            // directory; deduplicate only within the same resolution context.
            if self.materials.insert((real, parent)) {
                self.lines(&library, MTL_BYTES, true)?;
            }
        }
        Ok(())
    }

    fn material_line(&mut self, library: &Path, line: &str) -> Result<(), LoadError> {
        let mut parts = line.trim().splitn(2, char::is_whitespace);
        let directive = parts.next().unwrap_or("");
        if !directive.starts_with("map_")
            && !matches!(directive, "bump" | "disp" | "decal" | "norm" | "refl")
        {
            return Ok(());
        }
        let value = parts.next().unwrap_or("").trim();
        let without_comment = value.split('#').next().unwrap_or("").trim();
        let base = self.source.parent().unwrap_or_else(|| Path::new("."));
        let material_base = library.parent().unwrap_or_else(|| Path::new("."));
        let mut path = None;
        'values: for value in [value, without_comment] {
            for base in [base, material_base] {
                // No vector of every suffix: malformed option lines cannot
                // allocate one path per token before the work budget is checked.
                for candidate in std::iter::once(value).chain(
                    value
                        .char_indices()
                        .filter(|(_, c)| c.is_whitespace())
                        .map(|(i, c)| &value[i + c.len_utf8()..]),
                ) {
                    let candidate = base.join(candidate.trim_matches('"'));
                    if self.is_file(&candidate)? {
                        path = Some(candidate);
                        break 'values;
                    }
                }
            }
        }
        self.add(
            path.unwrap_or_else(|| {
                base.join(without_comment.split_whitespace().last().unwrap_or(""))
            }),
        )
    }
}

fn dependency_is_file(path: &Path) -> Result<bool, LoadError> {
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(metadata.is_file()),
        Err(error) => match io_error(path, error) {
            error @ LoadError::PermissionDenied { .. } => Err(error),
            _ => Ok(false),
        },
    }
}

pub(crate) fn obj_dependencies(
    source: &Path,
    cancelled: &AtomicBool,
) -> Result<BTreeSet<PathBuf>, LoadError> {
    let mut scan = ObjDependencies::new(source, cancelled);
    scan.add(source.to_path_buf())?;
    scan.lines(source, OBJ_BYTES - 1, false)?;
    Ok(scan.paths)
}

pub(crate) fn referenced_paths(source: &Path) -> Result<BTreeSet<PathBuf>, LoadError> {
    let source = source.canonicalize().map_err(|e| io_error(source, e))?;
    let mut paths = BTreeSet::from([source.clone()]);
    match source
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "obj" => return obj_dependencies(&source, &AtomicBool::new(false)),
        "gltf" | "glb" => {
            paths.extend(crate::gltf_inspect::external_paths(&source)?);
        }
        _ => {}
    }
    Ok(paths)
}

#[cfg(test)]
pub(crate) fn cache_key(source: &Path, tag: &str) -> Result<String, LoadError> {
    cache_key_for_paths(referenced_paths(source)?.iter().map(PathBuf::as_path), tag)
}

/// Reuse the dependency paths from the budget scan. Rediscovering those paths
/// for each candidate cache would require scanning every inline data URI again.
pub(crate) fn cache_key_for_paths<'a>(
    paths: impl IntoIterator<Item = &'a Path>,
    tag: &str,
) -> Result<String, LoadError> {
    let mut hasher = DefaultHasher::new();
    tag.hash(&mut hasher);
    for path in paths {
        path.hash(&mut hasher);
        match std::fs::metadata(path) {
            Ok(meta) => {
                meta.len().hash(&mut hasher);
                meta.modified().ok().hash(&mut hasher);
                #[cfg(unix)]
                {
                    // Editors and synchronizers can preserve size and mtime on
                    // replacement. Include the file identity and change stamp.
                    use std::os::unix::fs::MetadataExt;
                    (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()).hash(&mut hasher);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false.hash(&mut hasher),
            Err(err) => return Err(io_error(path, err)),
        }
    }
    Ok(format!("{tag}-{:016x}", hasher.finish()))
}

pub(crate) fn valid_glb(path: &Path) -> bool {
    // Cache entries written by Trivor contain JSON and at most one BIN chunk.
    // Inspect just the two chunk headers, without reading any geometry bytes.
    if !std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        return false;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let Ok(length) = file.metadata().map(|m| m.len()) else {
        return false;
    };
    let mut header = [0u8; 20];
    if file.read_exact(&mut header).is_err()
        || &header[..8] != b"glTF\x02\0\0\0"
        || u32::from_le_bytes(header[8..12].try_into().unwrap()) as u64 != length
        || &header[16..] != b"JSON"
    {
        return false;
    }
    let json_len = u32::from_le_bytes(header[12..16].try_into().unwrap()) as u64;
    if json_len == 0 || json_len % 4 != 0 || json_len + 20 > length {
        return false;
    }
    if json_len + 20 == length {
        return true;
    }
    let mut bin = [0u8; 8];
    file.seek(SeekFrom::Start(json_len + 20)).is_ok()
        && file.read_exact(&mut bin).is_ok()
        && &bin[4..] == b"BIN\0"
        && length % 4 == 0
        && json_len + 28 + u32::from_le_bytes(bin[..4].try_into().unwrap()) as u64 == length
}

pub(crate) fn write_atomic(
    dest: &Path,
    write: impl FnOnce(&Path) -> Result<(), LoadError>,
) -> Result<(), LoadError> {
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| io_error(parent, e))?;
    let temp = parent.join(format!(
        ".trivor-{}-{}.glb",
        std::process::id(),
        TEMP_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let result =
        write(&temp).and_then(|()| std::fs::rename(&temp, dest).map_err(|e| io_error(dest, e)));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) struct TempDir(pub PathBuf);
    impl TempDir {
        pub(crate) fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "trivor-tests-{}-{}",
                std::process::id(),
                TEMP_ID.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn assert_obj_limit(path: &Path) {
        let error = referenced_paths(path).unwrap_err().to_string();
        assert!(
            error.contains("MODEL_PREPARATION_LARGE_FORMAT_UNSUPPORTED"),
            "{error}"
        );
    }

    #[test]
    fn obj_scan_rejects_oversized_materials_and_dependencies_before_reading() {
        let dir = TempDir::new();
        let source = dir.0.join("mesh.obj");
        let material = dir.0.join("material.mtl");
        std::fs::write(&source, "mtllib material.mtl\n").unwrap();
        let file = std::fs::File::create(&material).unwrap();
        file.set_len(MTL_BYTES + 1).unwrap();
        assert_obj_limit(&source);

        std::fs::write(&material, "map_Kd huge.png\n").unwrap();
        std::fs::File::create(dir.0.join("huge.png"))
            .unwrap()
            .set_len(OBJ_BYTES)
            .unwrap();
        assert_obj_limit(&source);

        std::fs::File::create(&source)
            .unwrap()
            .set_len(OBJ_BYTES)
            .unwrap();
        assert_obj_limit(&source);
    }

    #[test]
    fn obj_scan_caps_lines_path_count_and_candidate_work() {
        let dir = TempDir::new();
        let source = dir.0.join("mesh.obj");
        let material = dir.0.join("material.mtl");
        std::fs::write(&source, "mtllib material.mtl\n").unwrap();
        std::fs::write(&material, "#".repeat(OBJ_LINE_BYTES + 1)).unwrap();
        assert_obj_limit(&source);

        // Below the line limit, but a suffix search would otherwise perform
        // hundreds of thousands of increasingly long filesystem lookups.
        std::fs::write(
            &material,
            format!("map_Kd {}missing.png\n", "x ".repeat(100_000)),
        )
        .unwrap();
        assert_obj_limit(&source);

        let libraries = (0..=OBJ_PATHS)
            .map(|i| format!("absent{i}.mtl"))
            .collect::<Vec<_>>()
            .join(" ");
        std::fs::write(&source, format!("mtllib {libraries}\n")).unwrap();
        assert_obj_limit(&source);
    }

    #[test]
    fn duplicate_material_references_are_scanned_once() {
        let dir = TempDir::new();
        let source = dir.0.join("mesh.obj");
        let material = dir.0.join("material.mtl");
        let obj = "mtllib material.mtl\nmtllib ./material.mtl\n".repeat(500);
        let mtl = format!("{}map_Kd color.png\n", "# padding\n".repeat(10_000));
        std::fs::write(&source, &obj).unwrap();
        std::fs::write(&material, &mtl).unwrap();
        std::fs::write(dir.0.join("color.png"), b"texture").unwrap();
        let source = source.canonicalize().unwrap();
        let cancelled = AtomicBool::new(false);
        let mut scan = ObjDependencies::new(&source, &cancelled);
        scan.add(source.clone()).unwrap();
        scan.lines(&source, OBJ_BYTES - 1, false).unwrap();
        assert_eq!(scan.materials.len(), 1);
        assert_eq!(scan.scanned_bytes, (obj.len() + mtl.len()) as u64);
        assert!(scan
            .paths
            .contains(&dir.0.join("color.png").canonicalize().unwrap()));
    }

    #[test]
    fn obj_paths_preserve_spaces_hashes_comments_and_multiple_libraries() {
        let dir = TempDir::new();
        let source = dir.0.join("mesh.obj");
        let material = dir.0.join("a # material.mtl");
        let texture = dir.0.join("color # map.png");
        std::fs::write(
            &source,
            "mtllib \"a # material.mtl\"\nmtllib b.mtl c.mtl # comment\n",
        )
        .unwrap();
        std::fs::write(&material, "map_Kd -s 1 1 1 \"color # map.png\"\n").unwrap();
        std::fs::write(&texture, b"texture").unwrap();
        std::fs::write(dir.0.join("b.mtl"), "# b\n").unwrap();
        std::fs::write(dir.0.join("c.mtl"), "# c\n").unwrap();
        let paths = referenced_paths(&source).unwrap();
        assert!(paths.contains(&material.canonicalize().unwrap()));
        assert!(paths.contains(&texture.canonicalize().unwrap()));
        assert!(paths.contains(&dir.0.join("b.mtl").canonicalize().unwrap()));
        assert!(paths.contains(&dir.0.join("c.mtl").canonicalize().unwrap()));
    }

    #[cfg(unix)]
    #[test]
    fn material_deduplication_preserves_distinct_relative_texture_directories() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new();
        let source = dir.0.join("mesh.obj");
        let material = dir.0.join("shared.mtl");
        std::fs::write(&source, "mtllib a/material.mtl b/material.mtl\n").unwrap();
        std::fs::write(&material, "map_Kd color.png\n").unwrap();
        for name in ["a", "b"] {
            let base = dir.0.join(name);
            std::fs::create_dir(&base).unwrap();
            symlink(&material, base.join("material.mtl")).unwrap();
            std::fs::write(base.join("color.png"), name).unwrap();
        }
        let paths = referenced_paths(&source).unwrap();
        assert!(paths.contains(&dir.0.join("a/color.png").canonicalize().unwrap()));
        assert!(paths.contains(&dir.0.join("b/color.png").canonicalize().unwrap()));
    }

    #[test]
    fn obj_texture_cache_prefers_obj_directory_then_material_directory() {
        let dir = TempDir::new();
        let materials = dir.0.join("materials");
        std::fs::create_dir(&materials).unwrap();
        let source = dir.0.join("mesh.obj");
        std::fs::write(&source, "mtllib materials/color.mtl\nv 0 0 0\n").unwrap();
        std::fs::write(
            materials.join("color.mtl"),
            "newmtl A\nmap_Kd -s 1 1 1 color map.png\n",
        )
        .unwrap();
        let texture_in_mtl_dir = materials.join("color map.png");
        let texture_in_obj_dir = dir.0.join("color map.png");
        let key = || cache_key(&source, "obj-v2").unwrap();

        std::fs::write(&texture_in_mtl_dir, b"material-relative texture").unwrap();
        let material_key = key();
        std::fs::write(&texture_in_mtl_dir, b"updated material-relative texture").unwrap();
        let updated_material_key = key();
        assert_ne!(material_key, updated_material_key);

        std::fs::write(&texture_in_obj_dir, b"OBJ-relative texture").unwrap();
        let obj_key = key();
        assert_ne!(updated_material_key, obj_key);
        // The MTL-relative file is shadowed by gltfpack's OBJ-relative lookup.
        std::fs::write(&texture_in_mtl_dir, b"unused changed texture").unwrap();
        assert_eq!(obj_key, key());
        std::fs::write(&texture_in_obj_dir, b"updated OBJ-relative texture").unwrap();
        assert_ne!(obj_key, key());
    }

    #[test]
    fn cache_rejects_truncated_chunks_even_when_the_file_length_matches() {
        let dir = TempDir::new();
        let source = dir.0.join("source.gltf");
        let dest = dir.0.join("cached.glb");
        std::fs::write(&source, r#"{"asset":{"version":"2.0"},"buffers":[{"uri":"data:application/octet-stream;base64,AQIDBA==","byteLength":4}]}"#).unwrap();
        crate::export_model_glb(&source, &dest).unwrap();
        assert!(valid_glb(&dest));
        let original = std::fs::read(&dest).unwrap();
        let bin = 20 + u32::from_le_bytes(original[12..16].try_into().unwrap()) as usize;
        for offset in [12, 16, bin, bin + 4] {
            let mut broken = original.clone();
            broken[offset..offset + 4].copy_from_slice(&u32::MAX.to_le_bytes());
            std::fs::write(&dest, broken).unwrap();
            assert!(!valid_glb(&dest));
        }
        #[cfg(unix)]
        {
            std::fs::write(&dest, original).unwrap();
            let link = dir.0.join("alias.glb");
            std::os::unix::fs::symlink(&dest, &link).unwrap();
            assert!(!valid_glb(&link));
        }
    }

    #[cfg(unix)]
    #[test]
    fn atomic_sidecar_replacement_with_preserved_length_and_mtime_invalidates_cache() {
        let dir = TempDir::new();
        let source = dir.0.join("a.gltf");
        let buffer = dir.0.join("mesh.bin");
        let replacement = dir.0.join("updated.bin");
        std::fs::write(
            &source,
            r#"{"asset":{"version":"2.0"},"buffers":[{"uri":"mesh.bin","byteLength":4}]}"#,
        )
        .unwrap();
        std::fs::write(&buffer, b"abcd").unwrap();
        let before = cache_key(&source, "key").unwrap();
        let modified = buffer.metadata().unwrap().modified().unwrap();
        let mut new = std::fs::File::create(&replacement).unwrap();
        std::io::Write::write_all(&mut new, b"efgh").unwrap();
        new.set_times(std::fs::FileTimes::new().set_modified(modified))
            .unwrap();
        drop(new);
        std::fs::rename(&replacement, &buffer).unwrap();
        assert_ne!(before, cache_key(&source, "key").unwrap());
    }

    #[test]
    fn imported_cache_separates_locations_and_tracks_materials_and_textures() {
        let a = TempDir::new();
        let b = TempDir::new();
        for dir in [&a.0, &b.0] {
            std::fs::write(dir.join("mesh.obj"), "mtllib material.mtl\nv 0 0 0\n").unwrap();
            std::fs::write(
                dir.join("material.mtl"),
                "newmtl A\nmap_Kd -s 1 1 1 texture with spaces.png\n",
            )
            .unwrap();
            std::fs::write(dir.join("texture with spaces.png"), b"first").unwrap();
        }
        let modified = UNIX_EPOCH + std::time::Duration::new(1_700_000_000, 123_000_000);
        for dir in [&a.0, &b.0] {
            for name in ["mesh.obj", "material.mtl", "texture with spaces.png"] {
                std::fs::File::options()
                    .write(true)
                    .open(dir.join(name))
                    .unwrap()
                    .set_times(std::fs::FileTimes::new().set_modified(modified))
                    .unwrap();
            }
        }
        let key = || cache_key(&a.0.join("mesh.obj"), "obj-v2").unwrap();
        let original = key();
        assert_ne!(
            original,
            cache_key(&b.0.join("mesh.obj"), "obj-v2").unwrap()
        );
        std::fs::write(a.0.join("texture with spaces.png"), b"different texture").unwrap();
        let texture_change = key();
        assert_ne!(original, texture_change);
        std::fs::write(a.0.join("material.mtl"), "newmtl Other\n").unwrap();
        assert_ne!(texture_change, key());
    }
}
