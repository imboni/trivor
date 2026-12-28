import "@google/model-viewer";
import { ModelAnimationController, type AnimationTarget } from "./model-animation";

import { exportCutoutPng, type CutoutExportOptions } from "./cutout-export";
import {
  resetModelAppearanceCache,
  syncModelAppearance as applyModelAppearanceToModel,
  type ModelAppearanceOptions,
} from "./model-appearance";
import {
  releaseSceneGuides,
  syncSceneGuides as applySceneGuidesToModel,
  type SceneGuideSyncOptions,
} from "./scene-guides";
import { adjustCameraForViewportInsets, type ViewportInsets } from "./viewport-framing";
import { getModelScene } from "./model-scene-access";

interface SphericalPosition {
  theta: number;
  phi: number;
  radius: number;
}

interface Vector3D {
  x: number;
  y: number;
  z: number;
  toString(): string;
}

type ModelViewerElement = HTMLElement & AnimationTarget & {
  src: string | null;
  readonly loaded: boolean;
  cameraTarget: string;
  cameraOrbit: string;
  disableZoom: boolean;
  autoRotateDelay: number;
  getCameraOrbit(): SphericalPosition;
  getCameraTarget(): Vector3D;
  getFieldOfView(): number;
  fieldOfView: string;
  updateFraming(): Promise<void>;
  updateComplete: Promise<boolean>;
  readonly turntableRotation: number;
  resetTurntableRotation(theta?: number): void;
  jumpCameraToGoal(): void;
  getBoundingBoxCenter(): { x: number; y: number; z: number };
  getDimensions(): { x: number; y: number; z: number };
}

/** ~12% radius change per toolbar click. */
const ZOOM_STEP = 0.88;
/** A damping time constant, not a duration: 20ms reaches ~95% in 100ms. */
const INTERPOLATION_DECAY_MS = 20;
/** A 100px wheel delta changes distance by ~13%, independently of zoom range. */
const WHEEL_ZOOM_PER_PIXEL = 0.0012;
/** model-viewer attribute; default is 1. */
const ZOOM_SENSITIVITY = "0.82";
/** Degrees per second; model-viewer default feels fast in cinema mode. */
const AUTO_ROTATE_SPEED = "6deg";
const AUTO_ROTATE_DELAY_MS = 0;

const PRESENTATION = {
  shadowIntensity: "1.24",
  shadowSoftness: "0.68",
  exposure: "1.08",
  environmentImage: "neutral",
} as const;

const DEFAULT_SCENE = {
  shadowIntensity: "1",
  shadowSoftness: "1",
  exposure: "1",
  environmentImage: "neutral",
} as const;

function applyScenePresentation(mv: ModelViewerElement, enabled: boolean): void {
  const scene = enabled ? PRESENTATION : DEFAULT_SCENE;
  mv.setAttribute("shadow-intensity", scene.shadowIntensity);
  mv.setAttribute("shadow-softness", scene.shadowSoftness);
  mv.setAttribute("exposure", scene.exposure);
  mv.setAttribute("environment-image", scene.environmentImage);
  if (enabled) {
    mv.setAttribute("tone-mapping", "aces");
  } else {
    mv.removeAttribute("tone-mapping");
  }
}

export interface SavedCamera {
  targetX: number;
  targetY: number;
  targetZ: number;
  theta: number;
  phi: number;
  radiusM: number;
  /** Degrees; wheel zoom couples FOV with orbit radius in model-viewer. */
  fieldOfViewDeg: number;
  /** Scene turntable yaw (rad); auto-rotate spins this, not cameraOrbit. */
  turntableYaw: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatOrbit(orbit: SphericalPosition): string {
  return `${orbit.theta}rad ${orbit.phi}rad ${orbit.radius}m`;
}

function formatTarget(target: Vector3D): string {
  return `${target.x}m ${target.y}m ${target.z}m`;
}

function formatFieldOfView(degrees: number): string {
  return `${degrees}deg`;
}

/** Pick equivalent angle so interpolation takes the short arc after auto-rotate. */
function thetaNearCurrent(current: number, target: number): number {
  const tau = Math.PI * 2;
  let t = target;
  while (t - current > Math.PI) t -= tau;
  while (t - current < -Math.PI) t += tau;
  return t;
}

function createModelViewerElement(): ModelViewerElement {
  const element = document.createElement("model-viewer") as ModelViewerElement;
  // LODs can be large; retain only live scenes, not the library's default five models.
  (element.constructor as unknown as { modelCacheSize: number }).modelCacheSize = 0;
  element.id = "viewport";
  element.setAttribute("camera-controls", "");
  element.setAttribute("touch-action", "none");
  element.setAttribute("shadow-intensity", "1");
  element.setAttribute("exposure", "1");
  element.setAttribute("environment-image", "neutral");
  element.setAttribute("interaction-prompt", "none");
  /** Tap on empty space otherwise triggers recenter() → zoom all the way out. */
  element.setAttribute("disable-tap", "");
  element.setAttribute("ar-modes", "");
  element.setAttribute("zoom-sensitivity", ZOOM_SENSITIVITY);
  element.setAttribute("interpolation-decay", String(INTERPOLATION_DECAY_MS));
  element.setAttribute("min-camera-orbit", "auto auto 8%");
  element.setAttribute("max-camera-orbit", "auto auto 800%");
  element.disableZoom = false;
  return element;
}

function releaseViewer(element: ModelViewerElement): void {
  releaseSceneGuides(element);
  // Disconnect's built-in disposal is delayed. Release GPU resources immediately,
  // and again if an already-started decoder finishes after cancellation.
  const dispose = () => getModelScene(element)?.dispose();
  const cleanup = () => {
    element.removeEventListener("load", cleanup);
    element.removeEventListener("error", cleanup);
    dispose();
  };
  element.addEventListener("load", cleanup, { once: true });
  element.addEventListener("error", cleanup, { once: true });
  element.src = null;
  dispose();
  element.remove();
}

function fieldOfViewAttribute(mv: ModelViewerElement, degrees: number): string {
  const scene = getModelScene(mv);
  const aspectScale = scene ? Math.tan(scene.adjustedFoV(90) * Math.PI / 360) : 1;
  return formatFieldOfView(2 * Math.atan(Math.tan(degrees * Math.PI / 360) / aspectScale) * 180 / Math.PI);
}

function waitFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    let left = count;
    const tick = () => {
      if (--left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SETTLE_TIMEOUT_MS = 8_000;
const LOAD_POLL_MS = 100;
const LOAD_TIMEOUT_MS = 120_000;

/** Wait until orbit radius and FOV stop changing (post-load interpolation). */
async function waitForCameraSettled(mv: ModelViewerElement): Promise<void> {
  let lastRadius = Number.NaN;
  let lastFov = Number.NaN;
  let stableFrames = 0;
  const maxFrames = 72;
  for (let i = 0; i < maxFrames; i++) {
    const { radius } = mv.getCameraOrbit();
    const fov = mv.getFieldOfView();
    const radiusStable =
      Number.isFinite(lastRadius) && Math.abs(radius - lastRadius) < 1e-4;
    const fovStable = Number.isFinite(lastFov) && Math.abs(fov - lastFov) < 1e-3;
    if (radiusStable && fovStable) {
      if (++stableFrames >= 4) return;
    } else {
      stableFrames = 0;
    }
    lastRadius = radius;
    lastFov = fov;
    await waitFrames(1);
  }
}

/** Reset camera + turntable before loading another model on the same viewer. */
async function prepareModelSwap(mv: ModelViewerElement, current: () => boolean): Promise<void> {
  releaseSceneGuides(mv);
  mv.resetTurntableRotation(0);
  mv.cameraTarget = "auto auto auto";
  mv.cameraOrbit = "auto auto auto";
  mv.fieldOfView = "auto";
  if (mv.src) {
    mv.src = null;
    await waitFrames(2);
  }
  if (!current()) return;
  mv.jumpCameraToGoal();
  await mv.updateComplete;
}

/** Handle shell and viewer wheel input once, without model-viewer's FOV/radius coupling. */
function bindWheelZoom(target: HTMLElement, viewport: ModelViewport): void {
  const onWheel = (e: WheelEvent) => {
    const mv = viewport.element;
    if (!mv.src || !mv.loaded || !Number.isFinite(e.deltaY) || e.deltaY === 0) return;
    e.preventDefault();
    e.stopPropagation();
    viewport.stepZoomFromWheel(e.deltaY, e.deltaMode);
  };
  target.addEventListener("wheel", onWheel, { passive: false, capture: true });
}

export class ModelViewport {
  private mv: ModelViewerElement;
  readonly host: HTMLElement;
  readonly animation = new ModelAnimationController();

  private savedCamera: SavedCamera | null = null;
  private framingInsets: ViewportInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  private fitInFlight = false;
  private loadGen = 0;
  private loadAbort?: AbortController;
  private cursorHidden = false;
  private presentationMode = false;
  private zoomGoalRadius: number | null = null;
  private refinementGeneration = 0;
  private refinementViewport: ModelViewport | null = null;
  private refinementHost: HTMLElement | null = null;
  private sceneOperation: Promise<void> = Promise.resolve();
  private guideOptions: SceneGuideSyncOptions | null = null;
  private appearanceOptions: ModelAppearanceOptions | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.mv = createModelViewerElement();
    host.appendChild(this.mv);
    // Drag, pan, pinch and model-viewer's keyboard controls establish a new pose.
    host.addEventListener("pointerdown", () => this.clearZoomGoal(), { capture: true });
    host.addEventListener("keydown", () => this.clearZoomGoal(), { capture: true });
  }

  get element(): ModelViewerElement {
    return this.mv;
  }

  hasSavedCamera(): boolean {
    return this.savedCamera !== null;
  }

  exportSnapshot(): SavedCamera | null {
    return this.savedCamera ? { ...this.savedCamera } : null;
  }

  /** Current pose, distinct from the initial pose retained for Reset. */
  captureLiveCamera(): SavedCamera {
    const orbit = this.mv.getCameraOrbit();
    const target = this.mv.getCameraTarget();
    return { targetX: target.x, targetY: target.y, targetZ: target.z,
      theta: orbit.theta, phi: orbit.phi, radiusM: orbit.radius,
      fieldOfViewDeg: this.mv.getFieldOfView(), turntableYaw: this.mv.turntableRotation };
  }

  private async withSceneLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.sceneOperation;
    let release!: () => void;
    this.sceneOperation = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await operation(); }
    finally { release(); }
  }

  cancelRefinement(): void {
    this.refinementGeneration++;
    this.refinementViewport?.loadAbort?.abort();
    if (this.refinementViewport) {
      this.refinementViewport.loadGen++;
      this.refinementViewport.animation.dispose();
      releaseViewer(this.refinementViewport.mv);
    }
    this.refinementViewport = null;
    this.refinementHost?.remove();
    this.refinementHost = null;
  }

  /** Load one replacement while keeping the current model interactive. */
  async refine(assetUrl: string, loadErrorMessage = "Failed to load model"): Promise<boolean> {
    this.cancelRefinement();
    const generation = this.refinementGeneration;
    const previous = this.mv;
    const wrapper = document.createElement("div");
    Object.assign(wrapper.style, { position: "absolute", inset: "0", opacity: "0", pointerEvents: "none" });
    wrapper.setAttribute("aria-hidden", "true");
    this.host.appendChild(wrapper);
    const incoming = new ModelViewport(wrapper);
    incoming.mv.id = "";
    incoming.mv.setAttribute("loading", "eager");
    incoming.setFramingInsets(this.framingInsets);
    this.refinementHost = wrapper;
    this.refinementViewport = incoming;
    const current = () => generation === this.refinementGeneration && this.mv === previous;
    try {
      await incoming.load(assetUrl, loadErrorMessage);
      if (!current()) return false;
      return await this.withSceneLock(async () => {
        if (!current()) return false;
        const next = incoming.mv;
        const initial = this.savedCamera;
        for (const attr of ["min-camera-orbit", "max-camera-orbit"]) {
          const value = previous.getAttribute(attr);
          if (value !== null) next.setAttribute(attr, value);
        }
        await next.updateComplete;
        if (!current()) return false;
        if (this.guideOptions) applySceneGuidesToModel(next, this.guideOptions, true);
        if (this.appearanceOptions) applyModelAppearanceToModel(next, this.appearanceOptions, true);
        // Prepare animation on the hidden replacement. The live controller must
        // keep owning previous until all asynchronous work has been accepted.
        let animation = await this.animation.settledState();
        while (current()) {
          await incoming.animation.bind(next, animation);
          if (!current()) return false;
          const latest = await this.animation.settledState();
          if (latest.name === animation.name) { animation = latest; break; }
          animation = latest;
        }
        if (!current()) return false;
        const preparedAnimation = incoming.animation.state;
        const sameClip = animation.name !== null && preparedAnimation.name === animation.name;
        preparedAnimation.currentTime = sameClip && animation.duration > 0
          ? animation.currentTime / animation.duration * preparedAnimation.duration : 0;
        preparedAnimation.paused = !sameClip || animation.paused;
        preparedAnimation.speed = animation.speed;
        incoming.animation.unbind();
        // Copy the live camera after asynchronous animation preparation: the
        // foreground stays interactive until this synchronous handoff.
        const pose = this.captureLiveCamera();
        const rotating = this.isAutoRotateActive();
        next.resetTurntableRotation(pose.turntableYaw);
        next.cameraTarget = formatTarget({ x: pose.targetX, y: pose.targetY, z: pose.targetZ });
        next.cameraOrbit = formatOrbit({ theta: pose.theta, phi: pose.phi, radius: pose.radiusM });
        next.fieldOfView = fieldOfViewAttribute(next, pose.fieldOfViewDeg);
        next.jumpCameraToGoal();
        this.mv = next;
        this.animation.adoptPrepared(next, preparedAnimation);
        this.savedCamera = initial;
        this.clearZoomGoal();
        this.host.appendChild(next);
        next.id = "viewport";
        applyScenePresentation(next, this.presentationMode);
        this.setAutoRotate(rotating);
        this.applyCursorHidden();
        releaseViewer(previous);
        this.refinementViewport = null;
        this.refinementHost = null;
        wrapper.remove();
        return true;
      });
    } finally {
      if (generation === this.refinementGeneration && this.refinementViewport === incoming) {
        this.cancelRefinement();
      }
    }
  }

  importSnapshot(snapshot: SavedCamera | null): void {
    this.savedCamera = snapshot ? { ...snapshot } : null;
  }

  /** Single wheel binding on the viewport panel (avoid duplicate handlers). */
  attachWheelSurface(surface: HTMLElement): void {
    bindWheelZoom(surface, this);
  }

  focus(): void {
    this.host.focus();
  }

  setFramingInsets(insets: ViewportInsets): void {
    this.framingInsets = insets;
  }

  /** Exhibition-style lighting and ground shadow when previewing a model. */
  setPresentationMode(enabled: boolean): void {
    if (this.presentationMode === enabled) return;
    this.presentationMode = enabled;
    applyScenePresentation(this.mv, enabled);
  }

  isPresentationMode(): boolean {
    return this.presentationMode;
  }

  /** Optional grid floor, center marker, and XYZ axes in model space. */
  syncSceneGuides(opts: SceneGuideSyncOptions, force = false): void {
    this.guideOptions = { ...opts };
    applySceneGuidesToModel(this.mv, opts, force);
  }

  /** Global tint and opacity overrides (non-destructive). */
  syncModelAppearance(opts: ModelAppearanceOptions, force = false): void {
    this.appearanceOptions = { ...opts };
    void applyModelAppearanceToModel(this.mv, opts, force);
  }

  /** Hide OS cursor over the viewer (cinema idle); pierces model-viewer shadow DOM. */
  setCursorHidden(hidden: boolean): void {
    this.cursorHidden = hidden;
    this.applyCursorHidden();
    if (hidden && !this.mv.shadowRoot) {
      void customElements.whenDefined("model-viewer").then(() => {
        if (this.cursorHidden) this.applyCursorHidden();
      });
    }
  }

  private applyCursorHidden(): void {
    const hidden = this.cursorHidden;
    const cursor = hidden ? "none" : "";
    this.host.style.cursor = cursor;
    this.mv.style.cursor = cursor;

    const root = this.mv.shadowRoot;
    if (!root) return;

    const styleId = "trivor-cursor-hide";
    const existing = root.getElementById(styleId);
    if (hidden) {
      if (existing) return;
      const style = document.createElement("style");
      style.id = styleId;
      style.textContent =
        ":host, canvas, .userInput, .container, slot { cursor: none !important; }";
      root.appendChild(style);
      return;
    }
    existing?.remove();
  }

  /** Fresh element — only way to fully drop the previous model's camera in WKWebView. */
  private replaceViewerElement(): void {
    releaseViewer(this.mv);
    this.mv = createModelViewerElement();
    if (this.presentationMode) applyScenePresentation(this.mv, true);
    this.host.appendChild(this.mv);
    this.applyCursorHidden();
  }

  async load(assetUrl: string, loadErrorMessage = "Failed to load model"): Promise<void> {
    this.cancelRefinement();
    this.animation.unbind();
    this.clearZoomGoal();
    // Reserve the generation before the first await: clear/stop must also
    // invalidate loads that have not started the custom element's decoder yet.
    if (this.loadAbort) {
      this.loadAbort.abort();
      // model-viewer's error event carries no source URL. An interrupted
      // decoder must not be able to mark its replacement as loaded or failed.
      this.replaceViewerElement();
    }
    const abort = new AbortController();
    this.loadAbort = abort;
    const gen = ++this.loadGen;
    this.savedCamera = null;
    const mv = this.mv;
    const current = () => gen === this.loadGen && mv === this.mv && !abort.signal.aborted;

    const settle = async (): Promise<void> => {
      if (gen !== this.loadGen || mv !== this.mv || !mv.src) return;
      mv.resetTurntableRotation(0);
      try {
        await Promise.race([
          (async () => {
            await this.reframeToVisibleArea(mv);
            if (gen !== this.loadGen || mv !== this.mv || !mv.src) return;
            await waitForCameraSettled(mv);
          })(),
          waitMs(SETTLE_TIMEOUT_MS),
        ]);
      } catch {
        /* framing is best-effort */
      }
      if (gen !== this.loadGen || mv !== this.mv || !mv.src) return;
      this.captureInitialCamera();
      this.setPresentationMode(true);
    };

    try {
      await customElements.whenDefined("model-viewer");
      if (!current()) return;
      if (mv.src && (mv.src !== assetUrl || !mv.loaded)) {
        await prepareModelSwap(mv, current);
      }
      if (!current()) return;
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          if (gen !== this.loadGen) {
            done = true;
            resolve();
            return;
          }
          done = true;
          fn();
        };
        let modelReady = false;
        const onReady = (event?: Event) => {
          const url = event ? (event as CustomEvent<{ url?: string }>).detail?.url : undefined;
          if (url && url !== assetUrl) return;
          if (modelReady) return;
          modelReady = true;
          void settle().finally(() => finish(resolve));
        };
        const onError = (event?: Event) => {
          const detail = event
            ? (event as CustomEvent<{ sourceError?: Error }>).detail?.sourceError
            : undefined;
          const reason = detail?.message?.trim();
          finish(() => reject(new Error(reason || loadErrorMessage)));
        };
        abort.signal.addEventListener("abort", () => finish(resolve), { once: true });
        mv.addEventListener("load", onReady, { signal: abort.signal });
        mv.addEventListener("error", onError, { once: true, signal: abort.signal });

        mv.src = assetUrl;

        void (async () => {
          const deadline = Date.now() + LOAD_TIMEOUT_MS;
          while (!done && !abort.signal.aborted && gen === this.loadGen) {
            if (mv === this.mv && mv.src === assetUrl && mv.loaded) {
              onReady();
              return;
            }
            if (Date.now() >= deadline) break;
            await waitMs(LOAD_POLL_MS);
          }
          if (!done && gen === this.loadGen && !abort.signal.aborted) {
            onError();
          }
        })();
      });
      if (current()) await this.animation.bind(mv);
    } finally {
      abort.abort();
      if (this.loadAbort === abort) this.loadAbort = undefined;
    }
  }

  /** Drop the WebGL scene; recreating the element is reliable in WKWebView. */
  clear(): void {
    this.cancelRefinement();
    this.animation.unbind();
    this.clearZoomGoal();
    this.loadAbort?.abort();
    this.loadAbort = undefined;
    this.loadGen++;
    this.savedCamera = null;
    this.presentationMode = false;
    resetModelAppearanceCache();
    this.replaceViewerElement();
  }

  /** Positive wheel delta moves away; equal opposite input restores the same distance. */
  stepZoomFromWheel(deltaY: number, deltaMode = 0): void {
    if (!Number.isFinite(deltaY) || deltaY === 0) return;
    const unit = deltaMode === 1 ? 18 : deltaMode === 2 ? Math.max(1, this.host.clientHeight) : 1;
    this.stepZoom(Math.exp(clamp(deltaY * unit * WHEEL_ZOOM_PER_PIXEL, -4, 4)));
  }

  private clearZoomGoal(): void {
    this.zoomGoalRadius = null;
  }

  private setZoomBounds(base: number): void {
    const min = `auto auto ${base * 0.15}m`;
    const max = `auto auto ${base * 5}m`;
    // model-viewer jumps to the goal when these attributes are assigned, even
    // to the same value. Configure them once, not on every wheel event.
    if (this.mv.getAttribute("min-camera-orbit") !== min) this.mv.setAttribute("min-camera-orbit", min);
    if (this.mv.getAttribute("max-camera-orbit") !== max) this.mv.setAttribute("max-camera-orbit", max);
  }

  /** Smooth zoom in/out with a fixed relative step (toolbar buttons). */
  stepZoom(factor: number): void {
    const mv = this.mv;
    if (!mv.src || !mv.loaded || !Number.isFinite(factor) || factor <= 0 || factor === 1) return;
    const base = this.savedCamera?.radiusM ?? mv.getCameraOrbit().radius;
    if (!Number.isFinite(base) || base <= 0) return;

    const current = mv.getCameraOrbit();
    const minR = base * 0.15;
    const maxR = base * 5;
    // Accumulate against the pending goal so rapid wheel events are not lost
    // while the camera is still interpolating. Keep its clamps in sync to avoid
    // accumulating an unreachable goal that delays reversing at a limit.
    const radius = clamp((this.zoomGoalRadius ?? current.radius) * factor, minR, maxR);
    this.zoomGoalRadius = radius;
    this.setZoomBounds(base);
    mv.cameraOrbit = formatOrbit({
      theta: current.theta,
      phi: current.phi,
      radius,
    });
  }

  zoomIn(): void {
    this.stepZoom(ZOOM_STEP);
  }

  zoomOut(): void {
    this.stepZoom(1 / ZOOM_STEP);
  }

  /** Re-frame to bounds (double-click / F). Does not change the stored initial pose. */
  async fit(): Promise<void> {
    if (this.fitInFlight || !this.mv.src) return;
    this.fitInFlight = true;
    try {
      await this.reframeToVisibleArea(this.mv);
    } finally {
      this.fitInFlight = false;
    }
  }

  /** Restore the pose captured when this model finished loading. */
  reset(): boolean {
    this.clearZoomGoal();
    const snap = this.savedCamera;
    if (!this.mv.src || !snap) return false;

    this.setAutoRotate(false);
    this.mv.resetTurntableRotation(snap.turntableYaw ?? 0);
    this.syncCameraAttributesFromState();

    const viewer = this.mv;
    const generation = this.loadGen;
    requestAnimationFrame(() => {
      if (viewer !== this.mv || generation !== this.loadGen || !viewer.src || snap !== this.savedCamera) return;
      this.applySavedCamera();
    });
    return true;
  }

  /** Mirror live camera into attributes so a new goal can interpolate (needed after auto-rotate). */
  private syncCameraAttributesFromState(): void {
    const mv = this.mv;
    if (!mv.src) return;
    const orbit = mv.getCameraOrbit();
    const target = mv.getCameraTarget();
    const fov = mv.getFieldOfView();
    mv.cameraTarget = formatTarget(target);
    if (Number.isFinite(fov) && fov > 0) {
      mv.fieldOfView = fieldOfViewAttribute(mv, fov);
    }
    mv.cameraOrbit = formatOrbit(orbit);
  }

  private async reframeToVisibleArea(mv: ModelViewerElement): Promise<void> {
    const generation = this.loadGen;
    const current = () => mv === this.mv && generation === this.loadGen && Boolean(mv.src);
    this.clearZoomGoal();
    mv.setAttribute("min-camera-orbit", "auto auto 8%");
    mv.setAttribute("max-camera-orbit", "auto auto 800%");
    mv.cameraTarget = "auto auto auto";
    mv.cameraOrbit = "auto auto auto";
    mv.fieldOfView = "auto";
    await mv.updateFraming();
    if (!current()) return;
    await mv.updateComplete;
    if (!current()) return;
    adjustCameraForViewportInsets(mv, this.framingInsets);
    mv.jumpCameraToGoal();
    this.setZoomBounds(this.savedCamera?.radiusM ?? mv.getCameraOrbit().radius);
  }

  private applySavedCamera(): void {
    const snap = this.savedCamera;
    const mv = this.mv;
    if (!snap || !mv.src) return;
    const current = mv.getCameraOrbit();
    mv.cameraTarget = formatTarget({
      x: snap.targetX,
      y: snap.targetY,
      z: snap.targetZ,
    });
    if (Number.isFinite(snap.fieldOfViewDeg) && snap.fieldOfViewDeg > 0) {
      mv.fieldOfView = fieldOfViewAttribute(mv, snap.fieldOfViewDeg);
    }
    mv.cameraOrbit = formatOrbit({
      theta: thetaNearCurrent(current.theta, snap.theta),
      phi: snap.phi,
      radius: snap.radiusM,
    });
  }

  isAutoRotateActive(): boolean {
    return this.mv.hasAttribute("auto-rotate");
  }

  setAutoRotate(enabled: boolean): void {
    const mv = this.mv;
    if (enabled) {
      mv.autoRotateDelay = AUTO_ROTATE_DELAY_MS;
      mv.setAttribute("auto-rotate-delay", String(AUTO_ROTATE_DELAY_MS));
      mv.setAttribute("auto-rotate", "");
      mv.setAttribute("rotation-per-second", AUTO_ROTATE_SPEED);
    } else {
      mv.removeAttribute("auto-rotate");
      mv.removeAttribute("rotation-per-second");
    }
  }

  /** Freeze the pose through measurement and capture, including optional camera fitting. */
  async exportCutout(
    guideOpts: SceneGuideSyncOptions,
    options?: CutoutExportOptions,
  ): Promise<Uint8Array> {
    return this.captureViews(guideOpts, options, [undefined]).then(([bytes]) => bytes);
  }

  exportFourViews(
    guideOpts: SceneGuideSyncOptions, options: CutoutExportOptions,
    next: (index: number) => Promise<boolean>,
  ): Promise<Uint8Array[]> {
    return this.captureViews(guideOpts, {
      ...options, autoFit: true, maxLongEdge: Math.min(options.maxLongEdge, 2048),
    }, [0, Math.PI / 2, Math.PI, -Math.PI / 2], next);
  }

  private captureViews(
    guideOpts: SceneGuideSyncOptions, options: CutoutExportOptions | undefined,
    angles: Array<number | undefined>, next?: (index: number) => Promise<boolean>,
  ): Promise<Uint8Array[]> {
    const generation = this.loadGen;
    return this.withSceneLock(() => this.animation.withFrozen(async () => {
      const mv = this.mv;
      const frames: Uint8Array[] = [];
      const pose = {};
      for (const [index, angle] of angles.entries()) {
        if (next && !await next(index)) throw new Error("cancelled");
        if (generation !== this.loadGen || mv !== this.mv || !mv.src) throw new Error("cancelled");
        frames.push(await exportCutoutPng({
          mv, guideOpts, pose,
          syncGuides: (opts) => applySceneGuidesToModel(mv, opts),
          getPresentation: () => this.presentationMode,
          setPresentation: (enabled) => this.setPresentationMode(enabled),
          options: options && { ...options, angle },
        }));
      }
      return frames;
    }));
  }

  private captureInitialCamera(): void {
    const mv = this.mv;
    const orbit = mv.getCameraOrbit();
    const fov = mv.getFieldOfView();
    if (!Number.isFinite(orbit.radius) || orbit.radius <= 0) return;
    if (!Number.isFinite(fov) || fov <= 0) return;
    const target = mv.getCameraTarget();
    this.savedCamera = {
      targetX: target.x,
      targetY: target.y,
      targetZ: target.z,
      theta: orbit.theta,
      phi: orbit.phi,
      radiusM: orbit.radius,
      fieldOfViewDeg: fov,
      turntableYaw: mv.turntableRotation,
    };
    this.setZoomBounds(orbit.radius);
  }
}
