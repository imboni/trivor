import type { SceneGuideSyncOptions } from "./scene-guides";
import { captureCutoutFrameOffscreen, type CutoutCaptureOptions } from "./cutout-display-capture";
import { type ModelViewerCaptureHost } from "./model-scene-access";

export type CutoutExportOptions = {
  paddingPx: number;
  maxLongEdge: number;
  includeShadow: boolean;
  autoFit: boolean;
  angle?: number;
  includeGuides: boolean;
  crop: "silhouette" | "viewport";
  background: string | null;
  alphaThreshold: number;
  superSampling: 1 | 2;
};

export const DEFAULT_CUTOUT_OPTIONS: CutoutExportOptions = {
  paddingPx: 16,
  maxLongEdge: 2048,
  includeShadow: false,
  autoFit: false,
  includeGuides: false,
  crop: "silhouette",
  background: null,
  alphaThreshold: 1,
  superSampling: 2,
};

export type CutoutExportErrorCode = "not_ready" | "empty" | "too_large";

export class CutoutExportError extends Error {
  readonly code: CutoutExportErrorCode;

  constructor(code: CutoutExportErrorCode) {
    super(code);
    this.code = code;
  }
}

type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

export type CutoutExportContext = {
  mv: ModelViewerCaptureHost;
  guideOpts: SceneGuideSyncOptions;
  syncGuides: (opts: SceneGuideSyncOptions) => void;
  getPresentation: () => boolean;
  setPresentation: (enabled: boolean) => void;
  options?: CutoutExportOptions;
  pose?: CutoutCaptureOptions["pose"];
};

export type CutoutAlphaBounds = Bounds;

export function findCutoutAlphaBounds(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = DEFAULT_CUTOUT_OPTIONS.alphaThreshold,
): CutoutAlphaBounds | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= threshold) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return maxX < minX || maxY < minY ? null : { minX, minY, maxX, maxY };
}

/** Padding is measured in final output pixels, independent of capture scale. */
export function computeCutoutRenderScale(
  bounds: Bounds,
  paddingPx: number,
  maxLongEdge: number,
): number {
  const longEdge = Math.max(bounds.maxX - bounds.minX + 1, bounds.maxY - bounds.minY + 1);
  return (maxLongEdge - paddingPx * 2) / longEdge;
}

export async function exportCutoutPng(ctx: CutoutExportContext): Promise<Uint8Array> {
  const options = { ...DEFAULT_CUTOUT_OPTIONS, ...ctx.options };
  const viewport = options.crop === "viewport";
  if (viewport) options.paddingPx = 0;
  if (
    !Number.isInteger(options.maxLongEdge) || options.maxLongEdge < 1 ||
    options.maxLongEdge > 4096 || !Number.isInteger(options.paddingPx) ||
    options.paddingPx < 0 || options.paddingPx * 2 >= options.maxLongEdge ||
    ![1, 2].includes(options.superSampling) || !Number.isFinite(options.alphaThreshold) ||
    options.alphaThreshold < 0 || options.alphaThreshold >= 255
  ) {
    throw new CutoutExportError("too_large");
  }

  const captureOptions = {
    pose: ctx.pose ?? {},
    includeShadow: options.includeShadow,
    includeGuides: options.includeGuides,
    autoFit: options.autoFit,
    angle: options.angle,
  };
  const measure = await captureCutoutFrameOffscreen(ctx.mv, captureOptions);
  const whole = (image: ImageData) => ({ minX: 0, minY: 0, maxX: image.width - 1, maxY: image.height - 1 });
  const bounds1x = viewport ? whole(measure) : findCutoutAlphaBounds(
    measure.data, measure.width, measure.height, options.alphaThreshold,
  );
  if (!bounds1x) throw new CutoutExportError("empty");

  // Render just the model region, not a potentially enormous mostly-empty
  // viewport. One measurement-pixel of guard space retains antialiased edges.
  const region = {
    x: Math.max(0, bounds1x.minX - 1),
    y: Math.max(0, bounds1x.minY - 1),
    width: 0,
    height: 0,
    fullWidth: measure.width,
    fullHeight: measure.height,
  };
  region.width = Math.min(measure.width, bounds1x.maxX + 2) - region.x;
  region.height = Math.min(measure.height, bounds1x.maxY + 2) - region.y;
  const renderScale = computeCutoutRenderScale(
    { minX: 0, minY: 0, maxX: region.width - 1, maxY: region.height - 1 },
    options.paddingPx,
    options.maxLongEdge,
  );
  const capture = await captureCutoutFrameOffscreen(ctx.mv, {
    ...captureOptions,
    renderScale: renderScale * options.superSampling,
    region,
  });
  const bounds = viewport ? whole(capture) : findCutoutAlphaBounds(
    capture.data, capture.width, capture.height, options.alphaThreshold,
  );
  if (!bounds) throw new CutoutExportError("empty");

  const output = cropScaleToPngCanvas(capture, bounds, options.paddingPx, options.maxLongEdge, options.background);
  try {
    return await canvasToPngBytes(output);
  } finally {
    output.width = output.height = 0;
  }
}

function cropScaleToPngCanvas(
  source: ImageData,
  bounds: Bounds,
  paddingPx: number,
  maxLongEdge: number,
  background: string | null,
): HTMLCanvasElement {
  const cropW = bounds.maxX - bounds.minX + 1;
  const cropH = bounds.maxY - bounds.minY + 1;
  const scale = computeCutoutRenderScale(bounds, paddingPx, maxLongEdge);
  const drawW = Math.max(1, Math.round(cropW * scale));
  const drawH = Math.max(1, Math.round(cropH * scale));
  const out = document.createElement("canvas");
  out.width = drawW + paddingPx * 2;
  out.height = drawH + paddingPx * 2;
  // WebKit can swap red and blue on individual strips when compositing
  // accelerated canvases. Both surfaces are written/read by the CPU.
  const ctx = out.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new CutoutExportError("empty");

  // Composite only after measuring alpha so a solid fill never expands the trim.
  if (background && /^#[a-f0-9]{6}$/i.test(background)) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, out.width, out.height);
  }

  // A full 8192² scratch canvas would add 256 MiB on top of the readback.
  // Use overlapping strips with integer destination edges and one global
  // transform. The overlap lets the filter read past every interior seam.
  const scratch = document.createElement("canvas");
  const rows = Math.max(1, Math.floor(4_194_304 / cropW * drawH / cropH));
  scratch.width = cropW;
  scratch.height = Math.min(cropH, Math.ceil(rows * cropH / drawH) + 18);
  try {
    const scratchCtx = scratch.getContext("2d", { willReadFrequently: true });
    if (!scratchCtx) throw new CutoutExportError("empty");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (scratch.height === cropH) {
      scratchCtx.putImageData(source, -bounds.minX, -bounds.minY);
      ctx.drawImage(scratch, 0, 0, cropW, cropH, paddingPx, paddingPx, drawW, drawH);
    } else {
      for (let y = 0; y < drawH; y += rows) {
        const end = Math.min(y + rows, drawH);
        const startPx = Math.max(0, Math.floor(y * cropH / drawH) - 8);
        const endPx = Math.min(cropH, Math.ceil(end * cropH / drawH) + 8);
        const height = endPx - startPx;
        scratchCtx.putImageData(source, -bounds.minX, -bounds.minY - startPx,
          bounds.minX, bounds.minY + startPx, cropW, height);
        ctx.save();
        ctx.beginPath();
        ctx.rect(paddingPx, paddingPx + y, drawW, end - y);
        ctx.clip();
        ctx.drawImage(scratch, 0, 0, cropW, height,
          paddingPx, paddingPx + startPx * drawH / cropH, drawW, height * drawH / cropH);
        ctx.restore();
      }
    }
  } catch (error) {
    out.width = out.height = 0;
    throw error;
  } finally {
    scratch.width = scratch.height = 0;
  }
  return out;
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new CutoutExportError("empty"));
        return;
      }
      void blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
    }, "image/png");
  });
}
