use std::path::Path;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};

// Queue paths until the frontend installs its listener. A single
// lock makes the handoff atomic with Finder events arriving during startup.
#[derive(Default)]
pub struct PendingOpens(Mutex<StartupQueue>);

#[derive(Default)]
struct StartupQueue {
    ready: bool,
    pending: Vec<String>,
}

impl StartupQueue {
    fn enqueue(&mut self, paths: Vec<String>) -> Option<Vec<String>> {
        if self.ready {
            Some(paths)
        } else {
            self.pending.extend(paths);
            None
        }
    }

    fn start(&mut self) -> Vec<String> {
        self.ready = true;
        std::mem::take(&mut self.pending)
    }
}

pub fn enqueue_external_open(app: &AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    let immediate = app
        .state::<PendingOpens>()
        .0
        .lock()
        .expect("pending opens")
        .enqueue(paths);
    if let Some(paths) = immediate {
        let _ = app.emit_to("main", "open-path", paths);
    }
}

#[tauri::command]
pub fn complete_startup(pending: State<'_, PendingOpens>) -> Vec<String> {
    pending.0.lock().expect("pending opens").start()
}

#[tauri::command]
pub async fn path_kind(path: String) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || match Path::new(&path).metadata() {
        Ok(meta) if meta.is_dir() => "directory",
        Ok(meta) if meta.is_file() => "file",
        _ => "missing",
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn startup_delivers_each_path_once_before_or_after_the_handoff() {
        let mut queue = super::StartupQueue::default();
        assert_eq!(queue.enqueue(vec!["a".into(), "b".into()]), None);
        assert_eq!(queue.enqueue(vec!["c".into()]), None);
        assert_eq!(queue.start(), ["a", "b", "c"]);
        let batch = vec!["d".into(), "e".into()];
        assert_eq!(queue.enqueue(batch.clone()), Some(batch));
        assert!(queue.start().is_empty());
    }
}
