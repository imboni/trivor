import type { UiBundle } from "./types";

export const MODEL_FORMATS = ["GLB", "glTF", "OBJ", "STL", "PLY", "FBX", "DAE"] as const;
const MODEL_EXT = new Set(MODEL_FORMATS.map((name) => name.toLowerCase()));

/** File extension from the basename (handles `foo.bar.gltf`). */
export function modelExtension(path: string): string {
  const base = path.split(/[/\\]/).pop() ?? path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isModelPath(path: string): boolean {
  return MODEL_EXT.has(modelExtension(path));
}

export function unsupportedModelMessage(ext: string, ui: UiBundle): string {
  if (!ext) return ui.error_unknown_file_type;
  return ui.error_unsupported_ext.replace("{ext}", ext);
}

export function gltfLoadHint(path: string, ui: UiBundle): string {
  if (modelExtension(path) !== "gltf") return "";
  return ui.error_gltf_sidecar_hint;
}
