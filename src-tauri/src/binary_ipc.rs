//! Binary requests normally arrive through the custom IPC protocol. Tauri's
//! postMessage fallback sends the same payload as a JSON array of byte values.
use std::io::Cursor;

use tauri::ipc::InvokeBody;

pub(crate) fn bytes(body: &InvokeBody, limit: usize) -> Result<Vec<u8>, String> {
    const INVALID: &str = "Invalid binary IPC payload";
    let length = match body {
        InvokeBody::Raw(data) => data.len(),
        InvokeBody::Json(value) => value.as_array().ok_or(INVALID)?.len(),
    };
    if length > limit {
        return Err("Binary IPC payload exceeds size limit".into());
    }
    let mut out = Vec::new();
    out.try_reserve_exact(length).map_err(|_| INVALID)?;
    match body {
        InvokeBody::Raw(data) => out.extend_from_slice(data),
        InvokeBody::Json(value) => {
            for item in value.as_array().ok_or(INVALID)? {
                let byte = item
                    .as_u64()
                    .and_then(|n| u8::try_from(n).ok())
                    .ok_or(INVALID)?;
                out.push(byte);
            }
        }
    }
    Ok(out)
}

/// Validate a single canvas PNG before presenting the save dialog. Decode
/// row by row so validation never needs another full-size RGBA image.
pub(crate) fn validate_png(bytes: &[u8]) -> Result<(), String> {
    const INVALID: &str = "Invalid cutout PNG";
    const MAX_EDGE: u32 = 4096;
    let mut options = png::DecodeOptions::default();
    options.set_ignore_checksums(false);
    options.set_skip_ancillary_crc_failures(false);
    let mut input = Cursor::new(bytes);
    let mut decoder = png::Decoder::new_with_options(&mut input, options);
    decoder.set_limits(png::Limits {
        bytes: 4 * 1024 * 1024,
    });
    let info = decoder.read_header_info().map_err(|_| INVALID)?;
    if !(1..=MAX_EDGE).contains(&info.width) || !(1..=MAX_EDGE).contains(&info.height) {
        return Err(INVALID.into());
    }
    let mut reader = decoder.read_info().map_err(|_| INVALID)?;
    if reader.info().animation_control.is_some() {
        return Err(INVALID.into());
    }
    while reader.next_row().map_err(|_| INVALID)?.is_some() {}
    reader.finish().map_err(|_| INVALID)?;
    if input.position() != bytes.len() as u64 {
        return Err(INVALID.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_native_and_postmessage_bytes_with_the_same_size_limit() {
        for body in [
            InvokeBody::Raw(vec![0, 1, 255]),
            InvokeBody::Json(json!([0, 1, 255])),
        ] {
            assert_eq!(bytes(&body, 3).unwrap(), [0, 1, 255]);
            assert!(bytes(&body, 2).is_err());
        }
        for body in [InvokeBody::Raw(Vec::new()), InvokeBody::Json(json!([]))] {
            assert!(bytes(&body, 0).unwrap().is_empty());
        }
    }

    #[test]
    fn rejects_malformed_json_bytes_without_casting_or_wrapping() {
        for value in [
            json!(null),
            json!({"bytes":[0]}),
            json!("AA=="),
            json!([-1]),
            json!([256]),
            json!([1.5]),
            json!([0, "1"]),
            json!([true]),
        ] {
            assert!(bytes(&InvokeBody::Json(value), 16).is_err());
        }
    }

    fn cutout(width: u32, height: u32) -> Vec<u8> {
        let mut output = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut output, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer
                .write_image_data(&vec![127; (width * height * 4) as usize])
                .unwrap();
        }
        output
    }

    #[test]
    fn rejects_corrupt_or_incomplete_png_before_saving() {
        let original = cutout(3, 2);
        validate_png(&original).unwrap();
        for end in 0..original.len() {
            assert!(validate_png(&original[..end]).is_err(), "prefix {end}");
        }
        let idat = original
            .windows(4)
            .position(|bytes| bytes == b"IDAT")
            .unwrap();
        for offset in [0, 16, idat - 4, idat + 4, original.len() - 1] {
            let mut corrupt = original.clone();
            corrupt[offset] ^= 0x80;
            assert!(validate_png(&corrupt).is_err(), "byte {offset}");
        }
        let mut extra = original.clone();
        extra.extend_from_slice(&original);
        assert!(validate_png(&extra).is_err());
    }

    #[test]
    fn enforces_the_canvas_dimension_limit_on_both_axes() {
        for (width, height) in [(1, 4096), (4096, 1)] {
            validate_png(&cutout(width, height)).unwrap();
        }
        for (width, height) in [(1, 4097), (4097, 1)] {
            assert!(validate_png(&cutout(width, height)).is_err());
        }
    }
}
