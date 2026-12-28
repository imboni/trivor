//! Save the four cardinal views together. The webview supplies PNGs and
//! a naming hint. Only the native folder picker chooses where they are saved.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const NAMES: [&str; 4] = ["front.png", "right.png", "back.png", "left.png"];
const MAX_PNG: usize = 20 * 1024 * 1024;
type Views<'a> = [&'a [u8]; NAMES.len()];

fn parse_batch(mut bytes: &[u8]) -> Result<Views<'_>, String> {
    const INVALID: &str = "Invalid cutout batch";
    let mut views: Views<'_> = Default::default();
    for view in &mut views {
        let prefix = bytes.get(..4).ok_or(INVALID)?;
        let len = u32::from_le_bytes(prefix.try_into().map_err(|_| INVALID)?) as usize;
        if !(1..=MAX_PNG).contains(&len) {
            return Err(INVALID.into());
        }
        *view = bytes.get(4..4 + len).ok_or(INVALID)?;
        bytes = &bytes[4 + len..];
    }
    if !bytes.is_empty() {
        return Err(INVALID.into());
    }
    for view in views {
        crate::binary_ipc::validate_png(view)?;
    }
    Ok(views)
}

fn folder_name(source: &Path) -> String {
    let stem = source.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let mut name = String::new();
    // Leave room for the suffix without splitting a multibyte character.
    for ch in stem.trim_start_matches(['.', ' ']).chars() {
        if name.len() + ch.len_utf8() > 180 {
            break;
        }
        name.push(if ch.is_control() || "/\\:*?\"<>|".contains(ch) {
            '_'
        } else {
            ch
        });
    }
    let name = name.trim();
    format!("{}-cutouts", if name.is_empty() { "model" } else { name })
}

fn create_folder(parent: &Path, source: &Path) -> io::Result<PathBuf> {
    let name = folder_name(source);
    let mut candidate = parent.join(&name);
    let mut number = 1usize;
    loop {
        // Atomic mkdir also handles existing files, symlinks and simultaneous saves.
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                number += 1;
                candidate = parent.join(format!("{name} {number}"));
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(unix)]
fn same_file(path: &Path, file: &File) -> bool {
    use std::os::unix::fs::MetadataExt;
    matches!((fs::symlink_metadata(path), file.metadata()), (Ok(a), Ok(b))
        if a.dev() == b.dev() && a.ino() == b.ino())
}

fn write_views(directory: &Path, views: Views<'_>) -> io::Result<()> {
    let mut created = Vec::with_capacity(NAMES.len());
    #[cfg(unix)]
    let folder = File::open(directory)?;
    let result = (|| {
        for (name, bytes) in NAMES.into_iter().zip(views) {
            #[cfg(unix)]
            if !same_file(directory, &folder) {
                return Err(io::Error::other("Cutout folder changed"));
            }
            let path = directory.join(name);
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
            let result = file.write_all(bytes).and_then(|_| file.sync_all());
            created.push((path, file));
            result?;
        }
        Ok(())
    })();
    if result.is_err() {
        #[cfg(unix)]
        if !same_file(directory, &folder) {
            return result;
        }
        // Roll back only files we actually created. Keep any concurrent additions.
        for (path, file) in created {
            #[cfg(unix)]
            if !same_file(&path, &file) {
                continue;
            }
            drop(file);
            let _ = fs::remove_file(path);
        }
        let _ = fs::remove_dir(directory);
    }
    result
}

#[tauri::command]
pub async fn save_cutout_batch(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    let source = request
        .headers()
        .get("x-trivor-source")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| urlencoding::decode(value).ok())
        .map(|value| PathBuf::from(value.as_ref()))
        .filter(|path| path.is_absolute())
        .ok_or("Missing cutout source")?;
    let bytes = crate::binary_ipc::bytes(request.body(), 80 * 1024 * 1024)?;
    tauri::async_runtime::spawn_blocking(move || {
        let views = parse_batch(&bytes)?;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = tx.send(rfd::FileDialog::new().pick_folder());
        })
        .map_err(|e| e.to_string())?;
        let Some(parent) = rx.recv().map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let directory = create_folder(&parent, &source).map_err(|e| e.to_string())?;
        write_views(&directory, views).map_err(|e| e.to_string())?;
        Ok(Some(directory.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(color: u8) -> Vec<u8> {
        let mut data = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut data, 1, 1);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[color, 0, 0, 255]).unwrap();
        }
        data
    }

    fn packet() -> Vec<u8> {
        let mut bytes = Vec::new();
        for i in 0..4 {
            let image = png(i);
            bytes.extend_from_slice(&(image.len() as u32).to_le_bytes());
            bytes.extend_from_slice(&image);
        }
        bytes
    }

    #[test]
    fn requires_exactly_four_bounded_complete_pngs() {
        let bytes = packet();
        for end in 0..bytes.len() {
            assert!(parse_batch(&bytes[..end]).is_err());
        }
        for size in [0, (MAX_PNG + 1) as u32, u32::MAX] {
            let mut malformed = bytes.clone();
            malformed[..4].copy_from_slice(&size.to_le_bytes());
            assert!(parse_batch(&malformed).is_err());
        }
        let mut trailing = bytes.clone();
        trailing.push(0);
        assert!(parse_batch(&trailing).is_err());
        let mut corrupt = bytes;
        *corrupt.last_mut().unwrap() ^= 1;
        assert_eq!(parse_batch(&corrupt).unwrap_err(), "Invalid cutout PNG");
    }

    #[test]
    fn takes_only_a_visible_bounded_filename_from_the_source() {
        assert_eq!(
            folder_name(Path::new("/a/../.列车 #1.glb")),
            "列车 #1-cutouts"
        );
        assert_eq!(folder_name(Path::new("/")), "model-cutouts");
        let long = folder_name(Path::new(&format!("/{}.glb", "车".repeat(200))));
        assert_eq!(long, format!("{}-cutouts", "车".repeat(60)));
    }

    #[test]
    fn saves_in_view_order_and_rolls_back_only_its_own_files() {
        let root = std::env::temp_dir().join(format!("trivor-cutouts-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let source = Path::new("/unused/Train.glb");
        let first = create_folder(&root, source).unwrap();
        let bytes = packet();
        let views = parse_batch(&bytes).unwrap();
        write_views(&first, views).unwrap();
        for (i, name) in ["front.png", "right.png", "back.png", "left.png"]
            .iter()
            .enumerate()
        {
            assert_eq!(fs::read(first.join(name)).unwrap(), png(i as u8));
        }
        let second = create_folder(&root, source).unwrap();
        assert_eq!(second, root.join("Train-cutouts 2"));
        fs::write(second.join("back.png"), b"existing").unwrap();
        assert!(write_views(&second, views).is_err());
        assert_eq!(fs::read(second.join("back.png")).unwrap(), b"existing");
        assert_eq!(fs::read_dir(&second).unwrap().count(), 1);
        assert_eq!(fs::read_dir(&first).unwrap().count(), 4);
        #[cfg(unix)]
        {
            let symlink = root.join("Train-cutouts 3");
            std::os::unix::fs::symlink(&second, &symlink).unwrap();
            assert!(write_views(&symlink, views).is_err());
            assert_eq!(fs::read_dir(&second).unwrap().count(), 1);
            assert_eq!(
                create_folder(&root, source).unwrap(),
                root.join("Train-cutouts 4")
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}
