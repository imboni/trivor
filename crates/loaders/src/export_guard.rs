//! Guard the selected save-panel file without requiring permission to create siblings.
use std::collections::BTreeSet;
use std::fs::{File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::{asset_uri::parse_error, model_assets::io_error, LoadError};

fn protected(source: &Path) -> LoadError {
    parse_error(source, "MODEL_EXPORT_PROTECTED")
}

/// Save a cutout already validated by the native PNG command. A selected PNG
/// may also be a referenced texture, even through another filename or link.
pub fn save_cutout_png(source: &Path, dest: &Path, bytes: &[u8]) -> Result<(), LoadError> {
    let source = source.canonicalize().map_err(|e| io_error(source, e))?;
    ProtectedSources::read(&source)?.write(&source, None, dest, bytes)
}

// Resolve missing references as well: a texture may not have been copied yet.
// Walk iteratively so even a malformed URI with many components is bounded by
// the call site's input length rather than by the process stack.
fn resolved_path(path: &Path) -> Option<PathBuf> {
    let mut base = path;
    let mut tail = Vec::new();
    loop {
        if let Ok(mut resolved) = base.canonicalize() {
            for name in tail.into_iter().rev() {
                resolved.push(name);
            }
            return Some(resolved);
        }
        tail.push(base.file_name()?);
        base = base
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DependencyStamp {
    path: PathBuf,
    length: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64),
}

#[cfg(unix)]
fn identity(meta: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

pub(crate) fn dependency_stamp(path: &Path) -> Result<Option<DependencyStamp>, LoadError> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Err(protected(path)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(path, error)),
    };
    Ok(Some(DependencyStamp {
        path: path.canonicalize().map_err(|e| io_error(path, e))?,
        length: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        identity: identity(&meta),
    }))
}

pub(crate) struct ProtectedSources {
    pub(crate) dependencies: BTreeSet<PathBuf>,
    pub(crate) stamps: Vec<Option<DependencyStamp>>,
}

impl ProtectedSources {
    pub(crate) fn read(source: &Path) -> Result<Self, LoadError> {
        let dependencies = crate::cache::referenced_paths(source)?;
        let stamps = dependencies
            .iter()
            .map(|p| dependency_stamp(p))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            dependencies,
            stamps,
        })
    }

    pub(crate) fn check(&self, source: &Path, dest: &Path) -> Result<(), LoadError> {
        let destination = checked_destination(dest)?;
        let resolved = resolved_path(dest).ok_or_else(|| protected(source))?;
        for (path, stamp) in self.dependencies.iter().zip(&self.stamps) {
            if &dependency_stamp(path)? != stamp {
                return Err(protected(source));
            }
            check_alias(
                source,
                path,
                stamp.as_ref(),
                &resolved,
                destination.as_ref(),
            )?;
        }
        Ok(())
    }

    pub(crate) fn check_before_write(&self, source: &Path, dest: &Path) -> Result<(), LoadError> {
        self.check(source, dest)?;
        // A concurrent save can pair old references with new stamps. Rediscover
        // between stamp checks to catch newly referenced assets as well.
        if crate::cache::referenced_paths(source)? != self.dependencies {
            return Err(protected(source));
        }
        self.check(source, dest)
    }

    /// The original file and a converted GLB cache can both feed one export.
    /// Validate both before overwriting any bytes in the selected file.
    pub(crate) fn write(
        &self,
        source: &Path,
        converted: Option<&Path>,
        dest: &Path,
        bytes: &[u8],
    ) -> Result<(), LoadError> {
        self.write_with(source, converted, dest, |mut file| file.write_all(bytes))
    }

    /// The caller has completed all conversion and validation. Permit streaming
    /// its final representation to the selected file without a second full copy.
    pub(crate) fn write_with(
        &self,
        source: &Path,
        converted: Option<&Path>,
        dest: &Path,
        write: impl FnOnce(File) -> io::Result<()>,
    ) -> Result<(), LoadError> {
        let expected = checked_destination(dest)?;
        self.check_before_write(source, dest)?;
        if let Some(converted) = converted {
            check_alias(
                source,
                converted,
                dependency_stamp(converted)?.as_ref(),
                &resolved_path(dest).ok_or_else(|| protected(source))?,
                expected.as_ref(),
            )?;
        }
        let mut options = OpenOptions::new();
        options.write(true);
        let file = if let Some(expected) = expected {
            // Never truncate on open. A replaced path (including a hardlink
            // swapped in after validation) must not redirect the write.
            let file = options.open(dest).map_err(|e| io_error(dest, e))?;
            let opened = file.metadata().map_err(|e| io_error(dest, e))?;
            if !opened.is_file() || !same_open_file(&opened, &expected) {
                return Err(protected(source));
            }
            file.set_len(0).map_err(|e| io_error(dest, e))?;
            file
        } else {
            options
                .create_new(true)
                .open(dest)
                .map_err(|e| io_error(dest, e))?
        };
        write(file).map_err(|e| io_error(dest, e))
    }
}

fn checked_destination(path: &Path) -> Result<Option<Metadata>, LoadError> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta)),
        Ok(_) => Err(protected(path)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(path, error)),
    }
}

fn same_open_file(a: &Metadata, b: &Metadata) -> bool {
    #[cfg(unix)]
    if identity(a) != identity(b) {
        return false;
    }
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

fn check_alias(
    source: &Path,
    path: &Path,
    stamp: Option<&DependencyStamp>,
    dest: &Path,
    _dest_meta: Option<&Metadata>,
) -> Result<(), LoadError> {
    if let Some(stamp) = stamp {
        if stamp.path == dest {
            return Err(protected(source));
        }
        #[cfg(unix)]
        if _dest_meta.is_some_and(|meta| identity(meta) == stamp.identity) {
            return Err(protected(source));
        }
    } else if resolved_path(path).as_deref() == Some(dest) {
        return Err(protected(source));
    }
    Ok(())
}

/// Compare serialized chunks without building a second multi-GB buffer.
struct FileComparison {
    file: io::BufReader<File>,
    different: bool,
}

impl Write for FileComparison {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let mut buf = [0u8; 16 * 1024];
        for chunk in bytes.chunks(buf.len()) {
            match self.file.read_exact(&mut buf[..chunk.len()]) {
                Ok(()) if &buf[..chunk.len()] == chunk => continue,
                Err(e) if e.kind() != io::ErrorKind::UnexpectedEof => return Err(e),
                _ => {
                    self.different = true;
                    return Err(io::Error::other("different output"));
                }
            }
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Preserve idempotent re-export of a self-contained asset while never
/// rewriting the original. A different encoding requires a new location.
pub(crate) fn identical_in_place(
    source: &Path,
    dest: &Path,
    write: impl FnOnce(&mut dyn Write) -> io::Result<()>,
) -> Result<bool, LoadError> {
    if checked_destination(dest)?.is_none() || dest.canonicalize().ok().as_deref() != Some(source) {
        return Ok(false);
    }
    let file = File::open(source).map_err(|e| io_error(source, e))?;
    let mut comparison = FileComparison {
        file: io::BufReader::new(file),
        different: false,
    };
    let result = write(&mut comparison);
    if comparison.different {
        return Err(protected(source));
    }
    result.map_err(|e| io_error(source, e))?;
    if comparison
        .file
        .read(&mut [0])
        .map_err(|e| io_error(source, e))?
        != 0
    {
        return Err(protected(source));
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_cutout_never_replaces_a_referenced_texture() {
        let dir = crate::cache::tests::TempDir::new();
        let source = dir.0.join("source.gltf");
        std::fs::write(
            &source,
            br#"{"asset":{"version":"2.0"},"images":[{"uri":"base%20color.png"}]}"#,
        )
        .unwrap();
        let texture = dir.0.join("base color.png");
        std::fs::write(&texture, b"original").unwrap();
        let error = save_cutout_png(&source, &texture, b"cutout").unwrap_err();
        assert!(error.to_string().contains("MODEL_EXPORT_PROTECTED"));
        assert_eq!(std::fs::read(&texture).unwrap(), b"original");
        let dest = dir.0.join("cutout.png");
        save_cutout_png(&source, &dest, b"cutout").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"cutout");
    }
}
