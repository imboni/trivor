use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_IMAGE: u64 = 512 * 1024 * 1024;

pub fn validate_image(file: &mut File) -> Result<(), String> {
    let invalid = || "Invalid DMG image".to_string();
    let metadata = file.metadata().map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() < 512 {
        return Err(invalid());
    }
    // Tauri's hdiutil UDZO images use a 512-byte UDIF trailer. Check its magic,
    // version and size so a renamed script/executable is not passed to opener.
    // This is format validation, not an authenticity or signing assertion.
    let mut trailer = [0u8; 12];
    file.seek(SeekFrom::End(-512)).map_err(|_| invalid())?;
    file.read_exact(&mut trailer).map_err(|_| invalid())?;
    if &trailer[..4] != b"koly"
        || u32::from_be_bytes(trailer[4..8].try_into().unwrap()) != 4
        || u32::from_be_bytes(trailer[8..12].try_into().unwrap()) != 512
    {
        return Err("Downloaded file is not a supported DMG image".into());
    }
    Ok(())
}

/// Only the release assets published by this repository can enter the installer cache.
pub fn release_filename<'a>(url: &'a str, repository: &str) -> Option<&'a str> {
    let suffix = url
        .strip_prefix(repository)?
        .strip_prefix("/releases/download/")?;
    let (tag, name) = suffix.split_once('/')?;
    let version = tag.strip_prefix('v').unwrap_or(tag);
    let parsed = semver::Version::parse(version).ok()?;
    if !parsed.pre.is_empty()
        || name.len() > 180
        || !name.starts_with("Trivor-")
        || !name.ends_with(".dmg")
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._+".contains(&byte))
    {
        return None;
    }
    Some(name)
}

/// Stream to a unique sibling. Only the final rename may replace an existing installer.
pub fn download(
    mut source: impl Read,
    dest: &Path,
    expected: u64,
    mut received: impl FnMut(u64),
) -> Result<u64, String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = dest.parent().ok_or("Invalid cache path")?;
    if expected > MAX_IMAGE || !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()) {
        return Err("Invalid update size or cache directory".into());
    }
    let partial = dir.join(format!(
        ".update-{}-{}.part",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .open(&partial)
        .map_err(|e| e.to_string())?;
    let started = std::time::Instant::now();
    let result = (|| {
        let mut buffer = [0u8; 64 * 1024];
        let mut size = 0;
        loop {
            if started.elapsed() > std::time::Duration::from_secs(30 * 60) {
                return Err("Update download timed out".into());
            }
            let read = source.read(&mut buffer).map_err(|e| e.to_string())?;
            if read == 0 {
                break;
            }
            size += read as u64;
            if size > MAX_IMAGE || (expected > 0 && size > expected) {
                return Err("Unexpected update size".to_owned());
            }
            file.write_all(&buffer[..read]).map_err(|e| e.to_string())?;
            received(size);
        }
        if expected > 0 && size != expected {
            return Err("Incomplete update".into());
        }
        validate_image(&mut file)?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&partial, dest).map_err(|e| e.to_string())?;
        Ok(size)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_release_paths() {
        let repo = "https://github.com/imboni/trivor";
        let url = format!("{repo}/releases/download/v0.5.0/Trivor-0.5.0-macOS.dmg");
        assert_eq!(release_filename(&url, repo), Some("Trivor-0.5.0-macOS.dmg"));
        for bad in [
            url.replace("https:", "http:"),
            url.replace("github.com", "github.com.example.com"),
            url.replace("imboni/", "other/"),
            url.replace("v0.5.0/", "v0.5.0/../"),
            url.replace("v0.5.0/", "v0.5.0-rc.1/"),
            url.replace("macOS", "macOS%2Fetc"),
            url.replace("macOS", "macOS?param="),
        ] {
            assert_eq!(release_filename(&bad, repo), None, "{bad}");
        }
    }

    #[test]
    fn invalid_and_incomplete_downloads_keep_the_previous_file() {
        let dir = std::env::temp_dir().join(format!("trivor-transfer-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let dest = dir.join("Trivor-test.dmg");
        fs::write(&dest, b"previous").unwrap();
        let mut data = [0u8; 1024];
        assert!(download(&data[..], &dest, 1024, |_| {}).is_err());
        data[512..524].copy_from_slice(b"koly\0\0\0\x04\0\0\x02\0");
        for size in [1023, 1025, MAX_IMAGE + 1] {
            assert!(download(&data[..], &dest, size, |_| {}).is_err());
        }
        assert_eq!(fs::read(&dest).unwrap(), b"previous");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        for expected in [0, 1024] {
            let mut last = 0;
            assert_eq!(
                download(&data[..], &dest, expected, |size| last = size).unwrap(),
                1024
            );
            assert_eq!(last, 1024);
            assert_eq!(fs::read(&dest).unwrap(), data);
        }
        fs::remove_file(dest).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
