//! One macOS picker for both the model viewer and the library.
use std::path::PathBuf;

use objc2::{rc::Retained, MainThreadMarker};
use objc2_app_kit::{NSModalResponseCancel, NSModalResponseOK, NSOpenPanel};
use objc2_foundation::{ns_string, NSArray, NSString};
use objc2_uniform_type_identifiers::UTType;

fn configure(panel: &NSOpenPanel, message: &str) -> Result<(), String> {
    // Include folders in the filter as well as enabling directory selection.
    let mut types: Vec<Retained<UTType>> = Vec::new();
    types.push(
        UTType::typeWithIdentifier(ns_string!("public.folder")).ok_or("Missing folder type")?,
    );
    for extension in trivor_loaders::MODEL_EXTENSIONS {
        let model_type = UTType::typeWithFilenameExtension(&NSString::from_str(extension))
            .ok_or_else(|| format!("Missing model type for .{extension}"))?;
        types.push(model_type);
    }
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(true);
    panel.setAllowsMultipleSelection(false);
    panel.setAllowedContentTypes(&NSArray::from_retained_slice(&types));
    panel.setMessage(Some(&NSString::from_str(message)));
    Ok(())
}

pub fn choose(message: &str) -> Result<Option<PathBuf>, String> {
    let mtm = MainThreadMarker::new().ok_or("Open panel requires the main thread")?;
    let panel = NSOpenPanel::openPanel(mtm);
    configure(&panel, message)?;
    let response = panel.runModal();
    if response == NSModalResponseCancel {
        return Ok(None);
    }
    if response != NSModalResponseOK {
        return Err("Open panel was interrupted".into());
    }
    panel
        .URL()
        .and_then(|url| url.to_file_path())
        .map(Some)
        .ok_or_else(|| "No local path selected".into())
}
