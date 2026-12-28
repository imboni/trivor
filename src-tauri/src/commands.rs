use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{async_runtime, AppHandle, Emitter, Manager, State, WebviewWindow};
use trivor_core::{LocalePreference, ModelListEntry, SceneSummary, ThemePreference};
use trivor_i18n::{I18n, MessageKey, UiBundle};
use trivor_loaders::{
    clear_viewer_cache, file_size, list_models_in_folder, load_scene_summary, resolve_viewer_model,
    viewer_cache_byte_size, LoadError,
};

use crate::chrome;
use crate::menu;
use crate::AppState;

#[cfg(target_os = "macos")]
static MODEL_ACCESS_GATE: Mutex<crate::model_access::ModelAccessGate> =
    Mutex::new(crate::model_access::ModelAccessGate::new());

/// Runs on a blocking worker; native panels themselves must run on the main thread.
fn ensure_model_access(
    app: &AppHandle,
    source: &Path,
    request_id: Option<&str>,
    i18n: &I18n,
) -> Result<(), String> {
    ensure_model_access_inner(app, source, request_id, i18n, None)
}

pub(crate) fn ensure_model_access_inner(
    app: &AppHandle,
    source: &Path,
    request_id: Option<&str>,
    i18n: &I18n,
    cancelled: Option<&std::sync::atomic::AtomicBool>,
) -> Result<(), String> {
    let probe = || match cancelled {
        Some(flag) => trivor_loaders::ensure_model_assets_readable_cancellable(source, flag),
        None => trivor_loaders::ensure_model_assets_readable(source),
    };
    #[cfg(target_os = "macos")]
    {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);
        // Existing/direct IPC callers can omit the ID. The frontend supplies
        // one shared ID for the metadata and viewer requests of each load.
        let fallback = format!("native-{}", NEXT_REQUEST.fetch_add(1, Ordering::Relaxed));
        let request_id = request_id.unwrap_or(&fallback);
        let directory = source.parent().unwrap_or(source).to_path_buf();
        let title = i18n.t(MessageKey::ModelAssetsFolderTitle).to_owned();
        MODEL_ACCESS_GATE.lock().map_err(|e| e.to_string())?.ensure(
            source,
            request_id,
            probe,
            || {
                let (tx, rx) = std::sync::mpsc::sync_channel(1);
                app.run_on_main_thread(move || {
                    let selected = rfd::FileDialog::new()
                        .set_title(title)
                        .set_directory(directory)
                        .pick_folder();
                    let _ = tx.send(selected);
                })
                .map_err(|e| e.to_string())?;
                rx.recv().map_err(|e| e.to_string())
            },
            |error| format_load_error(error, i18n),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, request_id);
        probe().map_err(|error| format_load_error(error, i18n))
    }
}

#[derive(serde::Serialize, Clone)]
pub struct LoadProgress {
    pub percent: u8,
    pub request_id: Option<String>,
}

fn system_prefers_dark() -> bool {
    matches!(dark_light::detect(), Ok(dark_light::Mode::Dark))
}

fn build_bundle(state: &AppState) -> UiBundle {
    let i18n = trivor_i18n::I18n::new(state.locale);
    UiBundle::from_prefs(&i18n, state.locale, state.theme, system_prefers_dark())
}

#[tauri::command]
pub fn get_ui_bundle(state: State<'_, Mutex<AppState>>) -> UiBundle {
    let state = state.lock().expect("app state");
    build_bundle(&state)
}

#[tauri::command]
pub fn set_locale(
    preference: String,
    app: tauri::AppHandle,
    state: State<'_, Mutex<AppState>>,
) -> UiBundle {
    let pref = match preference.as_str() {
        "en" => LocalePreference::En,
        "zh-Hans" => LocalePreference::ZhHans,
        "system" => LocalePreference::System,
        _ => LocalePreference::System,
    };
    let mut guard = state.lock().expect("app state");
    guard.locale = pref;
    let bundle = build_bundle(&guard);
    drop(guard);
    if let Err(e) = menu::install(&app) {
        tracing::warn!(%e, "failed to rebuild app menu after locale change");
    }
    bundle
}

#[tauri::command]
pub fn set_theme(
    preference: String,
    window: WebviewWindow,
    state: State<'_, Mutex<AppState>>,
) -> UiBundle {
    let pref = match preference.as_str() {
        "dark" => ThemePreference::Dark,
        "light" => ThemePreference::Light,
        "system" => ThemePreference::System,
        _ => ThemePreference::System,
    };
    {
        let mut guard = state.lock().expect("app state");
        guard.theme = pref;
    }
    let bundle = build_bundle(&state.lock().expect("app state"));
    let resolved = match bundle.theme {
        "light" => trivor_core::Theme::Light,
        _ => trivor_core::Theme::Dark,
    };
    chrome::apply(&window, resolved, pref == ThemePreference::System);
    bundle
}

fn canonicalize_path(path: &Path) -> String {
    path.canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
pub async fn normalize_model_path(path: String) -> Result<String, String> {
    async_runtime::spawn_blocking(move || canonicalize_path(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn open_model_dialog(
    app: AppHandle,
    state: State<'_, Mutex<AppState>>,
) -> Result<Option<String>, String> {
    let locale = state.lock().expect("app state").locale;
    let message = I18n::new(locale).t(MessageKey::FileDialogFilter);
    let (tx, mut rx) = async_runtime::channel::<Result<Option<PathBuf>, String>>(1);
    app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        let selection = crate::open_panel::choose(message);
        #[cfg(not(target_os = "macos"))]
        let selection = Ok(rfd::FileDialog::new()
            .add_filter(message, trivor_loaders::MODEL_EXTENSIONS)
            .pick_file());
        let _ = tx.try_send(selection);
    })
    .map_err(|e| e.to_string())?;

    let path = rx.recv().await.ok_or("Open panel closed unexpectedly")??;
    Ok(path.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub fn open_folder_dialog() -> Option<String> {
    rfd::FileDialog::new()
        .pick_folder()
        .map(|p| p.to_string_lossy().into_owned())
}

/// macOS requires native save panels on the main thread.
fn save_file_on_main_thread(
    app: &AppHandle,
    filter_name: String,
    extensions: &[&str],
    default_filename: &str,
) -> Result<Option<PathBuf>, String> {
    let extensions: Vec<String> = extensions.iter().map(|ext| (*ext).to_string()).collect();
    let default_name = default_filename.trim().to_string();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let app = app.clone();

    app.run_on_main_thread(move || {
        let mut dialog = rfd::FileDialog::new().add_filter(filter_name, &extensions);
        if !default_name.is_empty() {
            dialog = dialog.set_file_name(&default_name);
        }
        let _ = tx.send(dialog.save_file());
    })
    .map_err(|e| e.to_string())?;

    rx.recv().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_cutout_dialog(
    app: AppHandle,
    state: State<'_, Mutex<AppState>>,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    let locale = state.lock().expect("app state").locale;
    let source = request
        .headers()
        .get("x-trivor-source")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| urlencoding::decode(value).ok())
        .map(|value| PathBuf::from(value.as_ref()))
        .filter(|path| path.is_absolute())
        .ok_or("Missing cutout source")?;
    let bytes = crate::binary_ipc::bytes(request.body(), 80 * 1024 * 1024)?;
    async_runtime::spawn_blocking(move || {
        crate::binary_ipc::validate_png(&bytes)?;
        let i18n = I18n::new(locale);
        let filter = i18n.t(MessageKey::PngDialogFilter).to_string();
        let stem = source
            .file_stem()
            .and_then(|v| v.to_str())
            .unwrap_or("model");
        let name = format!("{stem}-cutout.png");
        let Some(path) = save_file_on_main_thread(&app, filter, &["png"], &name)? else {
            return Ok(None);
        };
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
        {
            return Err("Expected a PNG filename".into());
        }
        trivor_loaders::save_cutout_png(&source, &path, &bytes)
            .map_err(|e| format_load_error(e, &i18n))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelExportFormat {
    #[default]
    Glb,
    Gltf,
    Stl,
    Obj,
}

fn model_export_scale(
    format: ModelExportFormat,
    requested: Option<f64>,
) -> Result<f64, &'static str> {
    if format != ModelExportFormat::Stl {
        return Ok(1.0);
    }
    let scale = requested.unwrap_or(1.0);
    if scale == 1.0 || scale == 1000.0 {
        Ok(scale)
    } else {
        Err("STL_EXPORT_INVALID")
    }
}

#[tauri::command]
pub async fn export_model_dialog(
    app: AppHandle,
    state: State<'_, Mutex<AppState>>,
    default_filename: String,
    source_path: String,
    access_request_id: Option<String>,
    format: Option<ModelExportFormat>,
    stl_scale: Option<f64>,
) -> Result<Option<String>, String> {
    let locale = {
        let state = state.lock().expect("app state");
        state.locale
    };

    async_runtime::spawn_blocking(move || {
        // Omitted by older callers, which continue to export GLB.
        let format = format.unwrap_or_default();
        let source = PathBuf::from(&source_path);
        let i18n = I18n::new(locale);
        let scale = model_export_scale(format, stl_scale).map_err(str::to_owned)?;
        let _operation = crate::preparation_jobs::acquire_operation(None)?;
        ensure_model_access(&app, &source, access_request_id.as_deref(), &i18n)?;
        let (filter_key, extension) = match format {
            ModelExportFormat::Glb => (MessageKey::GlbDialogFilter, "glb"),
            ModelExportFormat::Gltf => (MessageKey::GltfDialogFilter, "gltf"),
            ModelExportFormat::Obj => (MessageKey::ObjDialogFilter, "obj"),
            ModelExportFormat::Stl => (MessageKey::StlDialogFilter, "stl"),
        };
        let filter = i18n.t(filter_key).to_owned();

        let path = match save_file_on_main_thread(&app, filter, &[extension], &default_filename)? {
            Some(path) => path,
            None => return Ok(None),
        };

        match format {
            ModelExportFormat::Glb => trivor_loaders::export_model_glb(&source, &path),
            ModelExportFormat::Gltf => trivor_loaders::export_model_gltf(&source, &path),
            ModelExportFormat::Obj => trivor_loaders::export_model_obj(&source, &path),
            ModelExportFormat::Stl => trivor_loaders::export_model_stl(&source, &path, scale),
        }
        .map_err(|e| format_load_error(e, &i18n))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn scan_models_folder(
    dir: String,
    state: State<'_, Mutex<AppState>>,
) -> Result<Vec<ModelListEntry>, String> {
    let locale = state.lock().expect("app state").locale;
    async_runtime::spawn_blocking(move || {
        let i18n = I18n::new(locale);
        list_models_in_folder(Path::new(&dir)).map_err(|e| format_load_error(e, &i18n))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Returns a path model-viewer can load (packs separate `.gltf` into a cached `.glb`).
#[tauri::command]
pub async fn resolve_viewer_model_path(
    path: String,
    access_request_id: Option<String>,
    window: WebviewWindow,
    state: State<'_, Mutex<AppState>>,
) -> Result<String, String> {
    let locale = state.lock().expect("app state").locale;
    let window = window.clone();
    let cancelled = access_request_id
        .as_deref()
        .map(crate::preparation_jobs::register);
    async_runtime::spawn_blocking(move || {
        let _operation = crate::preparation_jobs::acquire_operation(cancelled.as_deref())?;
        let i18n = I18n::new(locale);
        ensure_model_access_inner(
            window.app_handle(),
            Path::new(&path),
            access_request_id.as_deref(),
            &i18n,
            cancelled.as_deref(),
        )?;
        let scope = window.asset_protocol_scope();
        let progress = move |pct: u8| {
            let _ = window.emit(
                "pack-progress",
                LoadProgress {
                    percent: pct,
                    request_id: access_request_id.clone(),
                },
            );
        };
        let asset = resolve_viewer_model(Path::new(&path), Some(&progress))
            .map_err(|e| format_load_error(e, &i18n))?;
        scope.allow_file(&asset).map_err(|e| e.to_string())?;
        Ok(asset.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Prepare one bounded stage. The frontend keeps the previous stage visible while this runs.
#[tauri::command]
pub async fn prepare_viewer_model(
    path: String,
    access_request_id: String,
    level: Option<trivor_loaders::ViewerDetail>,
    window: WebviewWindow,
    state: State<'_, Mutex<AppState>>,
) -> Result<trivor_loaders::PreparedViewerModel, String> {
    let locale = state.lock().expect("app state").locale;
    let cancelled = crate::preparation_jobs::register(&access_request_id);
    async_runtime::spawn_blocking(move || {
        let _operation = crate::preparation_jobs::acquire_operation(Some(&cancelled))?;
        use std::sync::atomic::Ordering;
        if cancelled.load(Ordering::Relaxed) {
            return Err("MODEL_PREPARATION_CANCELLED".into());
        }
        let i18n = I18n::new(locale);
        ensure_model_access_inner(
            window.app_handle(),
            Path::new(&path),
            Some(&access_request_id),
            &i18n,
            Some(&cancelled),
        )?;
        if cancelled.load(Ordering::Relaxed) {
            return Err("MODEL_PREPARATION_CANCELLED".into());
        }
        let scope = window.asset_protocol_scope();
        let progress = move |percent: u8| {
            let _ = window.emit(
                "pack-progress",
                LoadProgress {
                    percent,
                    request_id: Some(access_request_id.clone()),
                },
            );
        };
        let prepared = trivor_loaders::prepare_viewer_model(
            Path::new(&path),
            level,
            &cancelled,
            Some(&progress),
        )
        .map_err(|e| format_load_error(e, &i18n))?;
        // Each stage returns a self-contained asset, including packed sidecars.
        scope
            .allow_file(&prepared.path)
            .map_err(|e| e.to_string())?;
        Ok(prepared)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_viewer_preparation(access_request_id: String) {
    crate::preparation_jobs::cancel(&access_request_id);
}

#[tauri::command]
pub async fn load_model(
    path: String,
    access_request_id: Option<String>,
    window: WebviewWindow,
    state: State<'_, Mutex<AppState>>,
) -> Result<SceneSummary, String> {
    let _ = window.emit(
        "load-progress",
        LoadProgress {
            percent: 0,
            request_id: access_request_id.clone(),
        },
    );

    let locale = state.lock().expect("app state").locale;
    let window = window.clone();
    let cancelled = access_request_id
        .as_deref()
        .map(crate::preparation_jobs::register);
    async_runtime::spawn_blocking(move || {
        let _operation = crate::preparation_jobs::acquire_operation(cancelled.as_deref())?;
        let i18n = I18n::new(locale);
        ensure_model_access_inner(
            window.app_handle(),
            Path::new(&path),
            access_request_id.as_deref(),
            &i18n,
            cancelled.as_deref(),
        )?;
        let progress = move |pct: u8| {
            let _ = window.emit(
                "load-progress",
                LoadProgress {
                    percent: pct,
                    request_id: access_request_id.clone(),
                },
            );
        };
        match cancelled.as_deref() {
            Some(flag) => trivor_loaders::load_scene_summary_cancellable(
                Path::new(&path),
                flag,
                Some(&progress),
            ),
            None => load_scene_summary(Path::new(&path), Some(&progress)),
        }
        .map_err(|e| format_load_error(e, &i18n))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn model_file_size(path: String) -> Result<u64, String> {
    async_runtime::spawn_blocking(move || file_size(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn viewer_cache_size() -> Result<u64, String> {
    async_runtime::spawn_blocking(viewer_cache_byte_size)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct ClearCacheResult {
    pub bytes_cleared: u64,
}

#[tauri::command]
pub async fn clear_viewer_cache_cmd(
    state: State<'_, Mutex<AppState>>,
) -> Result<ClearCacheResult, String> {
    let locale = state.lock().expect("app state").locale;
    async_runtime::spawn_blocking(move || {
        let _operation = crate::preparation_jobs::try_operation()
            .ok_or_else(|| I18n::new(locale).t(MessageKey::ClearCacheFailed).to_owned())?;
        clear_viewer_cache()
            .map(|bytes| ClearCacheResult {
                bytes_cleared: bytes,
            })
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn format_load_error(err: LoadError, i18n: &I18n) -> String {
    match err {
        LoadError::UnsupportedFormat(ext) => i18n
            .t(MessageKey::ErrorUnsupportedExt)
            .replace("{ext}", &ext),
        LoadError::Io { message, .. } => message,
        LoadError::Parse { message, .. } => message,
        LoadError::PermissionDenied { path } => {
            #[cfg(target_os = "macos")]
            {
                format!("MODEL_ASSETS_ACCESS_DENIED:{}", path.display())
            }
            #[cfg(not(target_os = "macos"))]
            {
                format!("Permission denied: {}", path.display())
            }
        }
    }
}

#[tauri::command]
pub async fn reveal_in_finder(path: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || reveal_in_finder_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn reveal_in_finder_blocking(path: &str) -> Result<(), String> {
    let path = Path::new(path);
    if !path.exists() {
        return Err(format!("Path not found: {}", path.display()));
    }

    let status = reveal_path_in_file_manager(path).map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "Failed to reveal {} (exit {:?})",
            path.display(),
            status.code()
        ))
    }
}

fn reveal_path_in_file_manager(path: &Path) -> std::io::Result<std::process::ExitStatus> {
    use std::process::Command;

    #[cfg(target_os = "macos")]
    {
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        if canonical.is_dir() {
            Command::new("open").arg(&canonical).status()
        } else {
            Command::new("open").args(["-R"]).arg(&canonical).status()
        }
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", path.display()))
            .status()
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if path.is_dir() {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        Command::new("xdg-open").arg(target).status()
    }
}

#[derive(serde::Serialize)]
pub struct AppInfo {
    pub version: String,
    pub build_date: String,
    pub repository: String,
    pub homepage: String,
    pub issues_url: String,
    pub releases_url: String,
    pub license: String,
    pub copyright: String,
}

#[derive(serde::Serialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub latest_published_at: Option<String>,
    pub update_available: bool,
    pub release_page: Option<String>,
    pub download_url: Option<String>,
}

#[derive(serde::Deserialize)]
struct GhRelease {
    tag_name: String,
    html_url: String,
    published_at: Option<String>,
    assets: Vec<GhAsset>,
    prerelease: bool,
    draft: bool,
}

#[derive(serde::Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

const APP_COPYRIGHT: &str = "Copyright © 2026 imboni and contributors.";
const APP_REPOSITORY: &str = "https://github.com/imboni/trivor";
const APP_GITHUB_REPO: &str = "imboni/trivor";

fn package_repository() -> String {
    let repo = env!("CARGO_PKG_REPOSITORY");
    if repo.is_empty() {
        APP_REPOSITORY.to_string()
    } else {
        repo.to_string()
    }
}

fn github_repo_path(repository: &str) -> String {
    let trimmed = repository
        .trim_start_matches("https://github.com/")
        .trim_end_matches(".git");
    if trimmed.is_empty() {
        APP_GITHUB_REPO.to_string()
    } else {
        trimmed.to_string()
    }
}

#[tauri::command]
pub fn get_app_info() -> AppInfo {
    let repository = package_repository();
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        build_date: env!("BUILD_DATE").to_string(),
        repository: repository.clone(),
        homepage: env!("CARGO_PKG_HOMEPAGE").to_string(),
        issues_url: format!("{repository}/issues"),
        releases_url: format!("{repository}/releases"),
        license: env!("CARGO_PKG_LICENSE").to_string(),
        copyright: APP_COPYRIGHT.to_string(),
    }
}

#[tauri::command]
pub async fn check_for_updates() -> Result<UpdateCheckResult, String> {
    async_runtime::spawn_blocking(check_for_updates_blocking)
        .await
        .map_err(|e| e.to_string())?
}

fn check_for_updates_blocking() -> Result<UpdateCheckResult, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let repository = package_repository();
    let repo_path = github_repo_path(&repository);

    let url = format!("https://api.github.com/repos/{repo_path}/releases/latest");
    let response = match ureq::get(&url)
        .timeout(Duration::from_secs(15))
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", "Trivor")
        .call()
    {
        Ok(response) => response,
        Err(ureq::Error::Status(404, _)) => return Ok(up_to_date_result(current)),
        Err(e) => return Err(format!("Network error: {e}")),
    };

    if response.status() != 200 {
        if response.status() == 404 {
            return Ok(up_to_date_result(current));
        }
        return Err(format!("GitHub API returned {}", response.status()));
    }

    let body = response.into_string().map_err(|e| e.to_string())?;
    let release: GhRelease = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    if release.draft || release.prerelease {
        return Ok(up_to_date_result(current));
    }

    let latest = release.tag_name.trim_start_matches('v').to_string();
    let update_available = is_version_newer(&latest, &current);
    let download_url = release
        .assets
        .iter()
        .find(|a| {
            crate::update_image::release_filename(&a.browser_download_url, &repository)
                == Some(a.name.as_str())
        })
        .map(|a| a.browser_download_url.clone());
    let latest_published_at = release
        .published_at
        .map(|value| value.chars().take(10).collect());

    Ok(UpdateCheckResult {
        current_version: current,
        latest_version: Some(latest),
        latest_published_at,
        update_available,
        release_page: Some(
            if release
                .html_url
                .starts_with(&format!("{repository}/releases/"))
            {
                release.html_url
            } else {
                format!("{repository}/releases")
            },
        ),
        download_url,
    })
}

fn up_to_date_result(current_version: String) -> UpdateCheckResult {
    UpdateCheckResult {
        current_version,
        latest_version: None,
        latest_published_at: None,
        update_available: false,
        release_page: None,
        download_url: None,
    }
}

#[derive(Clone, serde::Serialize)]
pub struct DownloadProgress {
    pub percent: u8,
    pub downloaded: u64,
    pub total: u64,
}

/// Fallback total when `Content-Length` is missing (progress capped at 95% until done).
const UPDATE_DOWNLOAD_ESTIMATED_BYTES: u64 = 25 * 1024 * 1024;

fn parse_content_length(response: &ureq::Response) -> u64 {
    response
        .header("Content-Length")
        .or_else(|| response.header("content-length"))
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0)
}

fn emit_download_progress(
    window: &WebviewWindow,
    percent: u8,
    downloaded: u64,
    total: u64,
    last_pct: &mut u8,
    last_emitted_downloaded: &mut u64,
) {
    const EMIT_STEP: u64 = 32 * 1024;
    let should_emit = percent != *last_pct
        || downloaded.saturating_sub(*last_emitted_downloaded) >= EMIT_STEP
        || (percent == 100 && *last_emitted_downloaded != downloaded);
    if !should_emit {
        return;
    }
    *last_pct = percent;
    *last_emitted_downloaded = downloaded;
    let _ = window.emit(
        "update-download-progress",
        DownloadProgress {
            percent,
            downloaded,
            total,
        },
    );
}

fn download_update_blocking(url: &str, window: &WebviewWindow) -> Result<String, String> {
    let file_name = crate::update_image::release_filename(url, &package_repository())
        .ok_or("Invalid release asset")?;
    let agent = ureq::AgentBuilder::new()
        .https_only(true)
        .redirects(4)
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(60))
        .build();

    let _ = window.emit(
        "update-download-progress",
        DownloadProgress {
            percent: 0,
            downloaded: 0,
            total: 0,
        },
    );

    let response = agent
        .get(url)
        .set("Accept", "application/octet-stream")
        .set("User-Agent", "Trivor")
        .call()
        .map_err(|e| format!("Network error: {e}"))?;

    if response.status() != 200 {
        return Err(format!("Download failed with status {}", response.status()));
    }

    let total = parse_content_length(&response);

    let dir = window
        .app_handle()
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("updates");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(file_name);

    let mut last_pct = 255u8;
    let mut last_emitted_downloaded = 0u64;
    let mut emit = |percent, downloaded| {
        emit_download_progress(
            window,
            percent,
            downloaded,
            total,
            &mut last_pct,
            &mut last_emitted_downloaded,
        );
    };
    emit(0, 0);
    let downloaded = crate::update_image::download(response.into_reader(), &dest, total, |size| {
        let percent = match (size * 100).checked_div(total) {
            Some(percent) => percent.min(99),
            None => (size * 100 / UPDATE_DOWNLOAD_ESTIMATED_BYTES).min(95),
        };
        emit(percent as u8, size);
    })?;
    emit(100, downloaded);
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn download_update(url: String, window: WebviewWindow) -> Result<String, String> {
    let window = window.clone();
    async_runtime::spawn_blocking(move || download_update_blocking(&url, &window))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn install_downloaded_update(path: String, app: tauri::AppHandle) -> Result<(), String> {
    let path = Path::new(&path);
    if !path.exists() {
        return Err(format!("File not found: {}", path.display()));
    }

    #[cfg(target_os = "macos")]
    {
        crate::macos_update::open_downloaded_dmg(path, &app)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let status = reveal_path_in_file_manager(path).map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("Failed to open installer".to_string())
        }
    }
}

fn is_version_newer(latest: &str, current: &str) -> bool {
    let parse =
        |version: &str| semver::Version::parse(version.strip_prefix('v').unwrap_or(version));
    match (parse(latest), parse(current)) {
        (Ok(latest), Ok(current)) => {
            latest.pre.is_empty() && latest.cmp_precedence(&current).is_gt()
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        format_load_error, is_version_newer, model_export_scale, up_to_date_result,
        ModelExportFormat,
    };

    #[test]
    fn model_export_formats_keep_legacy_default_and_accept_meshes() {
        assert_eq!(
            serde_json::from_str::<Option<ModelExportFormat>>("null")
                .unwrap()
                .unwrap_or_default(),
            ModelExportFormat::Glb
        );
        for (json, expected) in [
            ("\"glb\"", ModelExportFormat::Glb),
            ("\"gltf\"", ModelExportFormat::Gltf),
            ("\"obj\"", ModelExportFormat::Obj),
            ("\"stl\"", ModelExportFormat::Stl),
        ] {
            assert_eq!(
                serde_json::from_str::<ModelExportFormat>(json).unwrap(),
                expected
            );
        }
        assert!(serde_json::from_str::<ModelExportFormat>("\"xyz\"").is_err());
    }

    #[test]
    fn stl_scale_accepts_only_explicit_unit_choices_before_dialogs() {
        assert_eq!(model_export_scale(ModelExportFormat::Stl, None), Ok(1.0));
        assert_eq!(
            model_export_scale(ModelExportFormat::Stl, Some(1.0)),
            Ok(1.0)
        );
        assert_eq!(
            model_export_scale(ModelExportFormat::Stl, Some(1000.0)),
            Ok(1000.0)
        );
        for invalid in [
            0.0,
            -1.0,
            0.001,
            2.0,
            1000.1,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ] {
            assert_eq!(
                model_export_scale(ModelExportFormat::Stl, Some(invalid)),
                Err("STL_EXPORT_INVALID")
            );
        }
        // This STL-only option cannot change the geometry of existing export formats.
        for format in [
            ModelExportFormat::Glb,
            ModelExportFormat::Gltf,
            ModelExportFormat::Obj,
        ] {
            assert_eq!(model_export_scale(format, Some(1000.0)), Ok(1.0));
        }
    }

    #[test]
    fn stl_error_codes_reach_frontend_for_locale_aware_messages() {
        let i18n = trivor_i18n::I18n::with_locale(trivor_core::Locale::ZhHans);
        for code in [
            "STL_EXPORT_UNSUPPORTED",
            "STL_EXPORT_INVALID",
            "STL_EXPORT_LIMIT",
            "STL_EXPORT_EMPTY",
        ] {
            let message = format!("{code}:detail");
            let error = trivor_loaders::LoadError::Parse {
                path: std::path::PathBuf::from("model.glb"),
                message: message.clone(),
            };
            assert_eq!(format_load_error(error, &i18n), message);
        }
    }

    #[test]
    fn up_to_date_result_has_no_update() {
        let result = up_to_date_result("0.0.2".to_string());
        assert!(!result.update_available);
        assert!(result.latest_version.is_none());
    }

    #[test]
    fn is_version_newer_compares_semver() {
        assert!(is_version_newer("0.0.3", "0.0.2"));
        assert!(is_version_newer("1.0.0", "0.9.9"));
        assert!(!is_version_newer("0.0.2", "0.0.2"));
        assert!(!is_version_newer("0.0.1", "0.0.2"));
        assert!(!is_version_newer("1.bad.2", "0.0.2"));
        assert!(!is_version_newer("2.0.0-beta.1", "1.0.0"));
        assert!(!is_version_newer("1.0.0+build.2", "1.0.0"));
        assert!(is_version_newer("v1.0.1", "1.0.0"));
    }
}
