import { measureCutoutFrameBounds } from "./cutout-display-capture";
import { DEFAULT_CUTOUT_OPTIONS } from "./cutout-export";
import { type ModelViewerCaptureHost } from "./model-scene-access";

export type CutoutFrameGuideDeps = {
  getModelViewer: () => ModelViewerCaptureHost | null;
  getOptions?: () => typeof DEFAULT_CUTOUT_OPTIONS;
};

export class CutoutFrameGuide {
  private readonly overlay: HTMLElement;
  private enabled = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private updateGen = 0;
  private measuring = false;
  private updateRequested = false;
  private boundMv: ModelViewerCaptureHost | null = null;
  private cameraListenerAttached = false;
  private readonly onCameraChange = () => this.scheduleUpdate(120);

  constructor(
    private readonly viewportHost: HTMLElement,
    private readonly deps: CutoutFrameGuideDeps,
  ) {
    this.overlay = document.createElement("div");
    this.overlay.className = "cutout-frame-guide hidden";
    this.overlay.setAttribute("aria-hidden", "true");
    viewportHost.appendChild(this.overlay);
  }

  bind(): void {
    window.addEventListener("resize", () => this.scheduleUpdate(120));
  }

  private bindModelViewer(mv: ModelViewerCaptureHost | null): void {
    if (this.boundMv === mv && (mv == null) === !this.cameraListenerAttached) return;
    if (this.boundMv && this.cameraListenerAttached) {
      this.boundMv.removeEventListener("camera-change", this.onCameraChange);
      this.cameraListenerAttached = false;
    }
    this.boundMv = mv;
    if (mv) {
      mv.addEventListener("camera-change", this.onCameraChange);
      this.cameraListenerAttached = true;
    }
  }

  setVisible(visible: boolean): void {
    if (this.enabled === visible) {
      if (visible) this.bindModelViewer(this.deps.getModelViewer());
      return;
    }
    this.enabled = visible;
    if (!visible) {
      this.bindModelViewer(null);
      this.cancelSchedule();
      this.overlay.classList.add("hidden");
      return;
    }
    this.bindModelViewer(this.deps.getModelViewer());
    this.scheduleUpdate(200);
  }

  scheduleUpdate(debounceMs = 120): void {
    if (!this.enabled) return;
    // A progressive replacement can retain visibility without setVisible()
    // running again. Camera events must follow the newly displayed element.
    this.bindModelViewer(this.deps.getModelViewer());
    // Invalidate the measurement now, not only when the debounce expires.
    // Animation scrubbing can change the pose while its readback is in flight.
    this.updateGen++;
    this.updateRequested = false;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.updateRequested = true;
      void this.update();
    }, debounceMs);
  }

  cancelSchedule(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.updateGen++;
    this.updateRequested = false;
  }

  private async update(): Promise<void> {
    if (!this.enabled || this.measuring || !this.updateRequested) return;
    this.updateRequested = false;
    const mv = this.deps.getModelViewer();
    if (!mv?.loaded) {
      this.overlay.classList.add("hidden");
      return;
    }

    const gen = this.updateGen;
    this.measuring = true;
    try {
      const options = this.deps.getOptions?.() ?? DEFAULT_CUTOUT_OPTIONS;
      const bounds = await measureCutoutFrameBounds(mv, options);
      if (gen !== this.updateGen || !this.enabled || mv !== this.deps.getModelViewer()) return;
      if (!bounds) {
        this.overlay.classList.add("hidden");
        return;
      }

      const canvasRect = mv.getBoundingClientRect();
      const hostRect = this.viewportHost.getBoundingClientRect();
      if (canvasRect.width < 1 || canvasRect.height < 1) {
        this.overlay.classList.add("hidden");
        return;
      }

      const scaleX = canvasRect.width / bounds.frameWidth;
      const scaleY = canvasRect.height / bounds.frameHeight;
      const silhouetteWidth = (bounds.maxX - bounds.minX + 1) * scaleX;
      const silhouetteHeight = (bounds.maxY - bounds.minY + 1) * scaleY;
      const outputEdge = options.maxLongEdge;
      const pad = options.paddingPx *
        Math.max(silhouetteWidth, silhouetteHeight) /
        (outputEdge - options.paddingPx * 2);

      const left = canvasRect.left - hostRect.left + bounds.minX * scaleX - pad;
      const top = canvasRect.top - hostRect.top + bounds.minY * scaleY - pad;
      const width = silhouetteWidth + pad * 2;
      const height = silhouetteHeight + pad * 2;

      this.overlay.style.left = `${Math.max(0, left)}px`;
      this.overlay.style.top = `${Math.max(0, top)}px`;
      this.overlay.style.width = `${Math.max(1, Math.min(hostRect.width, left + width) - Math.max(0, left))}px`;
      this.overlay.style.height = `${Math.max(1, Math.min(hostRect.height, top + height) - Math.max(0, top))}px`;
      this.overlay.classList.remove("hidden");
    } catch {
      if (gen === this.updateGen && mv === this.deps.getModelViewer()) this.overlay.classList.add("hidden");
    } finally {
      this.measuring = false;
      // A request whose timer fired during readback must not be dropped. Start
      // just the latest request; no polling while the current readback is busy.
      if (this.enabled && this.updateRequested) void this.update();
    }
  }
}
