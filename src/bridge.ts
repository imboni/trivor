import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { AppInfo, ClearCacheResult, ModelExportFormat, ModelListEntry, ModelLoadProgress, PreparedViewerModel, SceneSummary, UiBundle, UpdateCheckResult } from "./types";

export function getUiBundle(): Promise<UiBundle> {
  return invoke("get_ui_bundle");
}

export function setLocale(preference: "en" | "zh-Hans" | "system"): Promise<UiBundle> {
  return invoke("set_locale", { preference });
}

export function openModelDialog(): Promise<string | null> {
  return invoke("open_model_dialog");
}

export function normalizeModelPath(path: string): Promise<string> {
  return invoke("normalize_model_path", { path });
}

export function modelFileSize(path: string): Promise<number> {
  return invoke("model_file_size", { path });
}

export function openFolderDialog(): Promise<string | null> {
  return invoke("open_folder_dialog");
}

export function completeStartup(): Promise<string[]> {
  return invoke("complete_startup");
}

export type PathKind = "file" | "directory" | "missing";

export function pathKind(path: string): Promise<PathKind> {
  return invoke("path_kind", { path });
}

export function listModelsInFolder(dir: string): Promise<ModelListEntry[]> {
  return invoke("scan_models_folder", { dir });
}

const conversions = new Map<string, { path: string; controller: AbortController; ready: Promise<void> }>();

function afterConversion<T>(path: string, id: string | undefined, run: () => Promise<T>, forExport = false): Promise<T> {
  if (!/\.(?:ply|fbx|dae)$/i.test(path)) return run();
  const request = id ?? crypto.randomUUID();
  const active = conversions.get(request);
  if (active) {
    if (active.path !== path) return Promise.reject(new Error("STATIC_IMPORT_CHANGED"));
    return active.ready.then(run);
  }
  const controller = new AbortController();
  const ready = import("./converted-import")
    .then(({ ensureStaticImport }) => ensureStaticImport(path, request, forExport, controller.signal))
    .finally(() => conversions.delete(request));
  conversions.set(request, { path, controller, ready });
  return ready.then(run);
}

export function loadModel(path: string, accessRequestId?: string, prepared = false): Promise<SceneSummary> {
  const read = () => invoke<SceneSummary>("load_model", { path, accessRequestId });
  // The main viewer has already awaited prepareViewerModel for this request.
  // Standalone and parallel callers still need to start or join conversion.
  return prepared ? read() : afterConversion(path, accessRequestId, read);
}

/** Resolve a supported source to a model-viewer asset, converting or caching as needed. */
export function resolveViewerModelPath(path: string, accessRequestId?: string): Promise<string> {
  return afterConversion(path, accessRequestId, () => invoke("resolve_viewer_model_path", { path, accessRequestId }));
}

export function prepareViewerModel(path: string, accessRequestId: string, level?: "structure" | "preview" | "detail"): Promise<PreparedViewerModel> {
  return afterConversion(path, accessRequestId, () => invoke("prepare_viewer_model", { path, accessRequestId, level }));
}

export function cancelViewerPreparation(accessRequestId: string): Promise<void> {
  conversions.get(accessRequestId)?.controller.abort();
  return invoke("cancel_viewer_preparation", { accessRequestId });
}

export function onLoadProgress(handler: (progress: ModelLoadProgress) => void): Promise<() => void> {
  return listen<ModelLoadProgress>("load-progress", (e) => {
    handler(e.payload);
  });
}

export function onPackProgress(handler: (progress: ModelLoadProgress) => void): Promise<() => void> {
  return listen<ModelLoadProgress>("pack-progress", (e) => {
    handler(e.payload);
  });
}

export function revealModelInFolder(path: string): Promise<void> {
  return invoke("reveal_in_finder", { path });
}

export function getAppInfo(): Promise<AppInfo> {
  return invoke("get_app_info");
}

export function checkForUpdates(): Promise<UpdateCheckResult> {
  return invoke("check_for_updates");
}

export function downloadUpdate(url: string): Promise<string> {
  return invoke("download_update", { url });
}

export function installDownloadedUpdate(path: string): Promise<void> {
  return invoke("install_downloaded_update", { path });
}

export function viewerCacheSize(): Promise<number> {
  return invoke("viewer_cache_size");
}

export function clearViewerCache(): Promise<ClearCacheResult> {
  return invoke("clear_viewer_cache_cmd");
}

export interface UpdateDownloadProgress {
  percent: number;
  downloaded: number;
  total: number;
}

export function onUpdateDownloadProgress(
  handler: (progress: UpdateDownloadProgress) => void,
): Promise<() => void> {
  return listen<UpdateDownloadProgress>("update-download-progress", (e) => {
    handler(e.payload);
  });
}

export function openExternalUrl(url: string): Promise<void> {
  return openUrl(url);
}

export function exportModelDialog(
  defaultFilename: string,
  sourcePath: string,
  format: ModelExportFormat = "glb",
  stlScale?: number,
): Promise<string | null> {
  const accessRequestId = crypto.randomUUID();
  return afterConversion(sourcePath, accessRequestId, () => invoke("export_model_dialog", {
    defaultFilename, sourcePath, format, ...(format === "stl" ? { stlScale } : {}), accessRequestId,
  }), true);
}

export function saveCutoutBatch(sourcePath: string, frames: Uint8Array[]): Promise<string | null> {
  const size = frames.reduce((sum, data) => sum + 4 + data.byteLength, 0);
  if (frames.length !== 4 || size > 80 * 1024 * 1024 || frames.some((f) => !f.length || f.length > 20 * 1024 * 1024)) {
    throw new Error("Invalid cutout batch size");
  }
  const packet = new Uint8Array(size);
  const header = new DataView(packet.buffer);
  let offset = 0;
  for (const frame of frames) {
    header.setUint32(offset, frame.length, true);
    packet.set(frame, offset + 4);
    offset += 4 + frame.length;
  }
  return invoke("save_cutout_batch", packet, {
    headers: { "x-trivor-source": encodeURIComponent(sourcePath) },
  });
}

export function saveCutoutDialog(sourcePath: string, pngBytes: Uint8Array): Promise<string | null> {
  // Binary IPC avoids serializing millions of PNG bytes as a JSON array.
  return invoke("save_cutout_dialog", pngBytes, {
    headers: { "x-trivor-source": encodeURIComponent(sourcePath) },
  });
}
