mod binary_ipc;
mod chrome;
mod commands;
mod converted_import;
mod cutout_batch;
#[cfg(target_os = "macos")]
mod macos_update;
mod menu;
#[cfg(target_os = "macos")]
mod model_access;
mod open_external;
#[cfg(target_os = "macos")]
mod open_panel;
mod preparation_jobs;
mod update_image;

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{Manager, RunEvent};
use trivor_core::{LocalePreference, ThemePreference};
use trivor_loaders::{ensure_gltfpack_configured, set_gltfpack_dev_bundle, set_viewer_cache_dir};

use open_external::{enqueue_external_open, PendingOpens};

pub struct AppState {
    pub locale: LocalePreference,
    pub theme: ThemePreference,
}

fn system_prefers_dark() -> bool {
    matches!(dark_light::detect(), Ok(dark_light::Mode::Dark))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "trivor=info".into()),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(Mutex::new(AppState {
            locale: LocalePreference::System,
            theme: ThemePreference::System,
        }))
        .manage(PendingOpens::default())
        .invoke_handler(tauri::generate_handler![
            commands::get_ui_bundle,
            commands::set_locale,
            commands::set_theme,
            commands::normalize_model_path,
            commands::model_file_size,
            commands::viewer_cache_size,
            commands::clear_viewer_cache_cmd,
            commands::open_model_dialog,
            commands::open_folder_dialog,
            commands::save_cutout_dialog,
            cutout_batch::save_cutout_batch,
            commands::export_model_dialog,
            commands::scan_models_folder,
            commands::resolve_viewer_model_path,
            commands::prepare_viewer_model,
            converted_import::read_static_import,
            converted_import::store_static_import,
            commands::cancel_viewer_preparation,
            commands::load_model,
            commands::reveal_in_finder,
            commands::get_app_info,
            commands::check_for_updates,
            commands::download_update,
            commands::install_downloaded_update,
            open_external::complete_startup,
            open_external::path_kind,
        ])
        .setup(|app| {
            let handle = app.handle();

            if let Ok(cache) = handle.path().app_cache_dir() {
                let viewer_cache = cache.join("viewer");
                let _ = std::fs::create_dir_all(&viewer_cache);
                set_viewer_cache_dir(viewer_cache);
            }

            ensure_gltfpack_configured();
            set_gltfpack_dev_bundle(PathBuf::from(env!("CARGO_MANIFEST_DIR")));

            let window = app.get_webview_window("main").expect("main window");

            let icon = tauri::include_image!("icons/icon.png");
            let _ = window.set_icon(icon);

            let state = app.state::<Mutex<AppState>>();
            let guard = state.lock().expect("app state");
            let resolved = guard.theme.resolve(system_prefers_dark());
            let follow_system = guard.theme == trivor_core::ThemePreference::System;
            drop(guard);
            chrome::apply(&window, resolved, follow_system);

            menu::install(handle)?;

            Ok(())
        })
        .on_menu_event(|app, event| {
            menu::handle_event(app, &event);
        })
        .build(tauri::generate_context!())
        .expect("error building Trivor")
        .run(|app, event| {
            if matches!(event, RunEvent::ExitRequested { .. }) {
                preparation_jobs::cancel_all();
            }
            if matches!(event, RunEvent::Exit) {
                preparation_jobs::shutdown();
            }
            if let RunEvent::Opened { urls } = event {
                let paths = urls
                    .into_iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .map(|path| path.to_string_lossy().into_owned())
                    .collect();
                enqueue_external_open(app, paths);
            }
        });
}
