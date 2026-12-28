//! Offline static mesh conversion. The renderer receives bounded source bytes,
//! never a general file-reading API or a choice of cache destination.
use crate::commands::{ensure_model_access_inner, format_load_error, LoadProgress};
use crate::{preparation_jobs, AppState};
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Request, Response};
use tauri::{async_runtime, Emitter, Manager, State, WebviewWindow};
use trivor_i18n::I18n;
use trivor_loaders::{begin_static_import, finish_static_import, StaticImport};

struct Pending {
    id: String,
    ticket: StaticImport,
    cancelled: Arc<AtomicBool>,
}

// Only retain metadata. Errors or worker termination may leave unused tickets.
static PENDING: Mutex<VecDeque<Pending>> = Mutex::new(VecDeque::new());

fn progress(window: &WebviewWindow, id: &str, percent: u8) {
    let _ = window.emit(
        "pack-progress",
        LoadProgress {
            percent,
            request_id: Some(id.to_owned()),
        },
    );
}

#[tauri::command]
pub async fn read_static_import(
    path: String,
    access_request_id: String,
    for_export: bool,
    window: WebviewWindow,
    state: State<'_, Mutex<AppState>>,
) -> Result<Response, String> {
    let id = access_request_id;
    if id.is_empty()
        || id.len() > 128
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("STATIC_IMPORT_INVALID".into());
    }
    let locale = state.lock().expect("app state").locale;
    let cancelled = if for_export {
        Arc::new(AtomicBool::new(false))
    } else {
        preparation_jobs::register(&id)
    };
    async_runtime::spawn_blocking(move || {
        let _operation = preparation_jobs::acquire_operation(Some(&cancelled))?;
        let i18n = I18n::new(locale);
        let source = Path::new(&path).canonicalize().map_err(|e| e.to_string())?;
        let ext = source
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !source.is_file() || !matches!(ext.as_str(), "ply" | "fbx" | "dae") {
            return Err("STATIC_IMPORT_INVALID".into());
        }
        ensure_model_access_inner(
            window.app_handle(),
            &source,
            Some(&id),
            &i18n,
            Some(&cancelled),
        )?;
        progress(&window, &id, 10);
        let Some((ticket, bytes)) =
            begin_static_import(&source, &cancelled).map_err(|e| format_load_error(e, &i18n))?
        else {
            return Ok(Response::new(Vec::<u8>::new()));
        };
        progress(&window, &id, 30);
        let mut pending = PENDING.lock().map_err(|e| e.to_string())?;
        pending.retain(|p| !p.cancelled.load(Ordering::Relaxed) && p.id != id);
        if pending.len() >= 8 {
            pending.pop_front();
        }
        pending.push_back(Pending {
            id,
            ticket,
            cancelled,
        });
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn store_static_import(
    request: Request<'_>,
    window: WebviewWindow,
    state: State<'_, Mutex<AppState>>,
) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-trivor-import")
        .and_then(|s| s.to_str().ok())
        .ok_or("STATIC_IMPORT_INVALID")?;
    let job = {
        let mut pending = PENDING.lock().map_err(|e| e.to_string())?;
        let index = pending
            .iter()
            .position(|p| p.id == id)
            .ok_or("STATIC_IMPORT_CHANGED")?;
        pending.remove(index).ok_or("STATIC_IMPORT_CHANGED")?
    };
    let bytes = crate::binary_ipc::bytes(request.body(), 41 * 1024 * 1024)
        .map_err(|_| "STATIC_IMPORT_INVALID")?;
    let locale = state.lock().expect("app state").locale;
    async_runtime::spawn_blocking(move || {
        let _operation = preparation_jobs::acquire_operation(Some(&job.cancelled))?;
        progress(&window, &job.id, 80);
        finish_static_import(job.ticket, &bytes, &job.cancelled)
            .map_err(|e| format_load_error(e, &I18n::new(locale)))
    })
    .await
    .map_err(|e| e.to_string())?
}
