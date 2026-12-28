export type CutoutMaxLongEdge = 1024 | 2048 | 4096;

export type CutoutUserOptions = {
  maxLongEdge: CutoutMaxLongEdge;
  superSampling: 1 | 2;
  crop: "silhouette" | "viewport";
  paddingPx: number;
  includeShadow: boolean;
  includeGuides: boolean;
  autoFit: boolean;
  solid: boolean;
  color: string;
  output: "preview" | "copy" | "save" | "both";
};

const STORAGE_KEY = "trivor.cutout.export.v1";

export const DEFAULT_CUTOUT_USER_OPTIONS: CutoutUserOptions = {
  maxLongEdge: 2048,
  superSampling: 2,
  crop: "silhouette",
  paddingPx: 16,
  includeShadow: false,
  includeGuides: false,
  autoFit: false,
  solid: false,
  color: "#ffffff",
  output: "preview",
};

export function loadCutoutUserOptions(): CutoutUserOptions {
  try {
    const p: Partial<CutoutUserOptions> = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    const defaults = DEFAULT_CUTOUT_USER_OPTIONS;
    return {
      maxLongEdge: p.maxLongEdge === 1024 || p.maxLongEdge === 4096 ? p.maxLongEdge : defaults.maxLongEdge,
      superSampling: p.superSampling === 1 ? 1 : 2,
      crop: p.crop === "viewport" ? p.crop : defaults.crop,
      paddingPx: typeof p.paddingPx === "number" && Number.isFinite(p.paddingPx)
        ? Math.max(0, Math.min(64, Math.round(p.paddingPx))) : defaults.paddingPx,
      includeShadow: p.includeShadow === true,
      includeGuides: p.includeGuides === true,
      autoFit: p.autoFit === true,
      solid: p.solid === true,
      color: typeof p.color === "string" && /^#[a-f0-9]{6}$/i.test(p.color) ? p.color : defaults.color,
      output: p.output === "copy" || p.output === "save" || p.output === "both" ? p.output : "preview",
    };
  } catch {
    return { ...DEFAULT_CUTOUT_USER_OPTIONS };
  }
}

export function saveCutoutUserOptions(options: CutoutUserOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(options));
  } catch {
    // Export still works when storage is full or unavailable in the webview.
  }
}
