import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  checkForUpdates,
  clearViewerCache,
  completeStartup,
  downloadUpdate,
  getAppInfo,
  getUiBundle,
  listModelsInFolder,
  loadModel,
  normalizeModelPath,
  modelFileSize,
  installDownloadedUpdate,
  openExternalUrl,
  pathKind,
  type PathKind,
  revealModelInFolder,
  prepareViewerModel,
  cancelViewerPreparation,
  saveCutoutBatch,
  saveCutoutDialog,
  exportModelDialog,
  onLoadProgress,
  onPackProgress,
  onUpdateDownloadProgress,
  openFolderDialog,
  openModelDialog,
  setLocale,
  viewerCacheSize,
} from "./bridge";
import { mountOverlayTitlebar } from "./titlebar";
import {
  gltfLoadHint,
  MODEL_FORMATS,
  isModelPath,
  modelExtension,
  unsupportedModelMessage,
} from "./model-path";
import {
  formatAppDate,
  formatBytes,
  formatCount,
  formatDimension,
  formatLibraryLimit,
  formatModelCount,
  formatModelFormat,
  rgbaCss,
} from "./format";
import { CutoutSettings } from "./cutout-settings";
import { CutoutExportError, DEFAULT_CUTOUT_OPTIONS } from "./cutout-export";
import { CutoutFrameGuide } from "./cutout-frame-guide";
import { CutoutPreviewPanel } from "./cutout-preview-panel";
import {
  loadCutoutUserOptions,
  saveCutoutUserOptions,
  type CutoutUserOptions,
} from "./cutout-options";
import {
  copyPngToClipboard,
  pngObjectUrl,
  revokePngObjectUrl,
} from "./cutout-flow";
import { activeModelFolderKey, libraryTreeListKey, renderLibraryTree } from "./library-tree";
import { filterLibrary, updateRecent } from "./library-filter";
import { LibraryContextMenu } from "./library-menu";
import { isPathUnderDir, resolveLibraryMenuContext } from "./library-path";
import {
  bindingFromEvent,
  formatBindings,
  renderShortcutsSettings,
  ShortcutStore,
  type ShortcutId,
} from "./shortcuts";
import type { AppInfo, AppPhase, ModelExportFormat, ModelListEntry, ModelLoadProgress, PreparedViewerModel, SceneSummary, UiBundle, UpdateCheckResult, ViewerModelLevel } from "./types";
import {
  initTheme,
  loadStoredThemePref,
  setThemePreference,
  watchSystemTheme,
  type ThemePref,
} from "./theme";
import { MeshExportDialog } from "./mesh-export-dialog";
import { AnimationPanel } from "./animation-panel";
import { AxisOrientationWidget } from "./axis-widget";
import { invalidateSceneThemeCache } from "./scene-theme";
import { delay, dockPrism, flushUi } from "./ui";
import { SceneOptionsStore, type SceneGuideOptions } from "./scene-options";
import { UpdatePreferencesStore } from "./update-preferences";
import { canRenderWireframe, type ColorPreset } from "./model-appearance";
import { ModelViewport, type SavedCamera } from "./viewer";
import { measureViewportInsets } from "./viewport-framing";

/** Maximum models kept in the library list. */
export const MAX_LIBRARY_MODELS = 100;

/** Advisory hint when load fails for models at or above this on-disk size. */
const LARGE_MODEL_HINT_BYTES = 100 * 1024 * 1024;
import {
  localizeBackendLoadError,
  PREVIEW_OPTIMIZE_BYTES,
  resolveLoadFailureMessage,
} from "./load-failure";

type LocalePref = "en" | "zh-Hans" | "system";

const FALLBACK_REPOSITORY = "https://github.com/imboni/trivor";
const DISMISSED_UPDATE_KEY = "trivor:dismissed-update-version";
/** Wait after launch before hitting the network; lets the shell paint and settle first. */
const UPDATE_STARTUP_CHECK_DELAY_MS = 3000;
const UPDATE_STARTUP_SETTLE_POLL_MS = 100;
const UPDATE_STARTUP_SETTLE_TIMEOUT_MS = 60_000;

function fallbackAppInfo(): AppInfo {
  return {
    version: "",
    build_date: "",
    repository: FALLBACK_REPOSITORY,
    homepage: FALLBACK_REPOSITORY,
    issues_url: `${FALLBACK_REPOSITORY}/issues`,
    releases_url: `${FALLBACK_REPOSITORY}/releases`,
    license: "MIT",
    copyright: "Copyright © 2026 imboni and contributors.",
  };
}

export class App {
  private ui!: UiBundle;
  private phase: AppPhase = "empty";
  private summary: SceneSummary | null = null;
  private loadPercent = 0;
  private parseProgress = 0;
  private packProgress = 0;
  private loadingExpectsPreview = false;
  private loadingStage: "parse" | "pack" | "render" = "parse";
  private status = "";
  private loadFailure: { path: string; viewerPath: string | null; raw: string } | null =
    null;
  private settingsOpen = false;
  private focusBeforeModal: HTMLElement | null = null;
  private clearConfirmOpen = false;
  private static readonly POP_MOTION_MS = 200;

  private libraryClearPopShown = false;
  private libraryClearPopTimer: ReturnType<typeof setTimeout> | null = null;
  private cacheConfirmOpen = false;
  private cacheClearPopShown = false;
  private cacheClearPopTimer: ReturnType<typeof setTimeout> | null = null;
  private viewerCacheBytes: number | null = null;
  private cacheSizeRequest = 0;
  private cacheSizeFetchedForSettings = false;
  private cacheClearing = false;
  private explorerCollapsed = false;
  private inspectorCollapsed = false;
  /** After dismissing a load error overlay, keep the inspector hidden until the next model open. */
  private inspectorHiddenAfterError = false;
  private viewportInsetsRaf = 0;
  private cinemaMode = false;
  private cinemaRotatePaused = false;
  private cinemaIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private cinemaChromeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cinemaIdleMs = 3000;
  private readonly cinemaChromeIdleMs = 2400;

  private folderPath: string | null = null;
  /** Folder roots added via “open folder”; drives the library tree. */
  private libraryRoots: string[] = [];
  private recentModels: string[] = [];
  private recentOnly = false;
  private readonly librarySearch: HTMLInputElement;
  private collapsedFolders = new Set<string>();
  private models: ModelListEntry[] = [];
  private activePath: string | null = null;
  private readonly summaryCache = new Map<string, SceneSummary>();
  private readonly cameraByPath = new Map<string, SavedCamera>();
  private loadToken = 0;
  private openRequestToken = 0;
  private activeLoadRequest: string | null = null;
  private preparedLevel: ViewerModelLevel | null = null;
  private refinementNext: "preview" | "detail" | null = null;
  private refinementState: "idle" | "preparing" | "stopped" | "failed" = "idle";
  private refinementPercent = 0;
  private sidebarItemAnimating = false;
  private libraryRefreshing = false;
  private libraryGeneration = 0;
  private dialogOpen = false;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private updateStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private setGridParallaxDormant: ((dormant: boolean) => void) | null = null;
  private appInfo: AppInfo | null = null;
  private updateState: "idle" | "checking" | "uptodate" | "available" | "error" = "idle";
  private updateResult: UpdateCheckResult | null = null;
  /** Kept after update check metadata expires so the banner still shows the version. */
  private cachedLatestVersion: string | null = null;
  private updateBannerVisible = false;
  private updateDownloadState: "idle" | "downloading" = "idle";
  private updateDownloadPercent = 0;
  private updateDownloadedBytes = 0;
  private updateDownloadTotalBytes = 0;
  private pendingStartupUpdateBanner = false;
  private cutoutMode = false;
  private cutoutPanelsSnapshot: { explorer: boolean; inspector: boolean } | null = null;
  private cutoutExporting = false;
  private cutoutExportToken = 0;
  private modelExporting = false;
  private cutoutPreviewOpen = false;
  private cutoutPendingBytes: Uint8Array | null = null;
  private cutoutPreviewUrl: string | null = null;
  private readonly cutoutSettings: CutoutSettings;
  private cutoutUserOptions: CutoutUserOptions = loadCutoutUserOptions();
  private sceneGuidesSyncedForReady = false;
  private cutoutFrameGuideShown = false;
  private readonly shortcuts = new ShortcutStore();
  private shortcutRecording: ShortcutId | null = null;
  private readonly sceneOptions = new SceneOptionsStore();
  private readonly updatePreferences = new UpdatePreferencesStore();

  private readonly shell: HTMLElement;
  private readonly reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly viewport: ModelViewport;
  private readonly cutoutFrameGuide: CutoutFrameGuide;
  private readonly cutoutPreviewPanel: CutoutPreviewPanel;
  private readonly meshExportDialog: MeshExportDialog;
  private pendingMeshSource: { path: string; token: number } | null = null;
  private readonly animationPanel: AnimationPanel;
  private readonly axisWidget: AxisOrientationWidget;
  private readonly libraryMenu: LibraryContextMenu;
  private readonly els: Record<string, HTMLElement>;

  constructor(root: HTMLElement) {
    this.shell = document.createElement("div");
    this.shell.className = "shell is-starting";
    this.shell.innerHTML = SHELL_HTML;
    root.appendChild(this.shell);
    mountOverlayTitlebar(this.shell);

    const pick = (sel: string) => this.shell.querySelector(sel) as HTMLElement;
    this.librarySearch = this.shell.querySelector<HTMLInputElement>("[data-bind=library-search]")!;
    this.els = {
      dropHint: pick("[data-bind=drop-hint]"),
      libraryRecent: pick("[data-action=library-recent]"),
      toolWireframe: pick("[data-action=toggle-wireframe]"),
      openButton: pick("[data-action=open]"),
      brandMark: pick(".workspace-brand img"),
      toolbarSlot: pick(".toolbar-slot"),
      settingsBtn: pick("[data-action=settings]"),
      sidebarTitle: pick("[data-bind=sidebar-title]"),
      modelCount: pick("[data-bind=model-count]"),
      sidebarBody: pick("[data-bind=sidebar]"),
      explorerDrawer: pick("[data-bind=explorer-drawer]"),
      viewportMain: pick(".viewport"),
      viewportHost: pick(".viewport-host"),
      axisWidget: pick("[data-bind=axis-widget]"),
      overlay: pick("[data-bind=overlay]"),
      refinement: pick("[data-bind=model-refinement]"),
      refinementLabel: pick("[data-bind=model-refinement-label]"),
      refinementStop: pick("[data-action=stop-refinement]"),
      viewportDock: pick("[data-bind=viewport-dock]"),
      toolZoomOut: pick("[data-action=zoom-out]"),
      toolZoomIn: pick("[data-action=zoom-in]"),
      toolFitView: pick("[data-action=fit-view]"),
      toolResetView: pick("[data-action=reset-view]"),
      toolToggleCutout: pick("[data-action=toggle-cutout-mode]"),
      cutoutRunBar: pick("[data-bind=cutout-run-bar]"),
      cutoutRunBtn: pick("[data-action=run-cutout-export]"),
      cutoutRunLabel: pick("[data-bind=cutout-run-label]"),
      cutoutSettings: pick("[data-action=cutout-settings]"),
      cinemaCutout: pick("[data-action=cinema-cutout]"),
      cutoutMaxEdge: pick("[data-bind=cutout-max-edge]"),
      cutoutSupersampling: pick("[data-bind=cutout-supersampling]"),
      cutoutSizeLabel: pick("[data-bind=cutout-size-label]"),
      cutoutSupersamplingLabel: pick("[data-bind=cutout-supersampling-label]"),
      toolCinema: pick("[data-action=cinema-mode]"),
      toolPreviewGrid: pick("[data-action=toggle-preview-grid]"),
      toolSceneGuides: pick("[data-action=toggle-scene-guides]"),
      cinemaExit: pick("[data-action=exit-cinema]"),
      cinemaToggleRotate: pick("[data-action=cinema-toggle-rotate]"),
      cinemaControls: pick(".cinema-controls"),
      expandInspector: pick("[data-action=expand-inspector]"),
      toggleLibrary: pick("[data-action=toggle-library]"),
      clearLibrary: pick("[data-action=clear-library]"),
      collapseExplorer: pick("[data-action=collapse-explorer]"),
      collapseInspector: pick("[data-action=collapse-inspector]"),
      closeSettings: pick("[data-action=close-settings]"),
      inspector: pick(".inspector-panel"),
      inspectorLabel: pick("[data-bind=inspector-label]"),
      inspectorTitle: pick("[data-bind=inspector-title]"),
      inspectorBody: pick("[data-bind=inspector]"),
      settingsBackdrop: pick("[data-bind=settings]"),
      settingsPanel: pick(".settings-panel"),
      settingsBody: pick(".settings-body"),
      settingsTitle: pick("[data-bind=settings-title]"),
      languageLabel: pick("[data-bind=language-label]"),
      localeGroup: pick("[data-bind=locale-group]"),
      appearanceLabel: pick("[data-bind=appearance-label]"),
      themeGroup: pick("[data-bind=theme-group]"),
      shortcutsLabel: pick("[data-bind=shortcuts-label]"),
      shortcutsResetAll: pick("[data-action=reset-shortcuts]"),
      shortcutsResetAllLabel: pick("[data-bind=shortcuts-reset-all-label]"),
      shortcutsList: pick("[data-bind=shortcuts-list]"),
      sceneLabel: pick("[data-bind=scene-label]"),
      sceneOptionsList: pick("[data-bind=scene-options-list]"),
      updatesLabel: pick("[data-bind=updates-label]"),
      updateSettingsList: pick("[data-bind=update-settings-list]"),
      storageLabel: pick("[data-bind=storage-label]"),
      cacheTitle: pick("[data-bind=cache-title]"),
      cacheHint: pick("[data-bind=cache-hint]"),
      cacheSize: pick("[data-bind=cache-size]"),
      clearCacheBtn: pick("[data-action=clear-cache]"),
      clearCacheLabel: pick("[data-bind=clear-cache-label]"),
      cacheClearConfirm: pick("[data-bind=cache-clear-confirm]"),
      cacheClearConfirmMessage: pick("[data-bind=cache-clear-confirm-message]"),
      cacheClearConfirmCancel: pick("[data-action=clear-cache-cancel]"),
      cacheClearConfirmOk: pick("[data-action=clear-cache-confirm]"),
      cutoutBackdrop: pick("[data-bind=cutout-backdrop]"),
      cutoutPreviewPanel: pick("[data-bind=cutout-preview-panel]"),
      cutoutPreviewHeader: pick("[data-bind=cutout-preview-header]"),
      cutoutPreviewStage: pick("[data-bind=cutout-preview-stage]"),
      cutoutPreviewViewport: pick("[data-bind=cutout-preview-viewport]"),
      cutoutPreviewResize: pick("[data-bind=cutout-preview-resize]"),
      cutoutPreviewTitle: pick("[data-bind=cutout-preview-title]"),
      cutoutPreviewImage: pick("[data-bind=cutout-preview-image]") as HTMLImageElement,
      cutoutPreviewMeta: pick("[data-bind=cutout-preview-meta]"),
      cutoutPreviewReset: pick("[data-action=cutout-preview-reset]"),
      cutoutPreviewCancel: pick("[data-action=cutout-preview-cancel]"),
      cutoutPreviewContinue: pick("[data-action=cutout-preview-continue]"),
      cutoutPreviewCopy: pick("[data-action=cutout-preview-copy]"),
      aboutLabel: pick("[data-bind=about-label]"),
      aboutName: pick("[data-bind=about-name]"),
      aboutVersion: pick("[data-bind=about-version]"),
      aboutTagline: pick("[data-bind=about-tagline]"),
      aboutDesc: pick("[data-bind=about-desc]"),
      aboutMeta: pick("[data-bind=about-meta]"),
      resourcesLabel: pick("[data-bind=resources-label]"),
      checkUpdatesBtn: pick("[data-action=check-updates]"),
      checkUpdatesIcon: pick("[data-bind=check-updates-icon]"),
      checkUpdatesLabel: pick("[data-bind=check-updates-label]"),
      downloadUpdateBtn: pick("[data-action=download-update]"),
      downloadUpdateLabel: pick("[data-bind=download-update-label]"),
      updateStatus: pick("[data-bind=update-status]"),
      updateStatusIcon: pick("[data-bind=update-status-icon]"),
      updateStatusText: pick("[data-bind=update-status-text]"),
      updateBanner: pick("[data-bind=update-banner]"),
      updateBannerTitle: pick("[data-bind=update-banner-title]"),
      updateBannerBody: pick("[data-bind=update-banner-body]"),
      updateDownloadProgress: pick("[data-bind=update-download-progress]"),
      updateDownloadProgressBar: pick("[data-bind=update-download-progress-bar]"),
      updateBannerDownloadLabel: pick("[data-bind=update-banner-download-label]"),
      updateBannerDismissBtn: pick("[data-action=dismiss-update-banner]"),
      linkGithub: pick("[data-bind=link-github]"),
      linkReleases: pick("[data-bind=link-releases]"),
      linkIssues: pick("[data-bind=link-issues]"),
      linkLicense: pick("[data-bind=link-license]"),
      perspectiveGridFar: pick(".perspective-grid--far"),
      perspectiveGridNear: pick(".perspective-grid--near"),
      perspectiveGlow: pick(".perspective-glow"),
      toast: pick("[data-bind=toast]"),
      toastIcon: pick("[data-bind=toast-icon]"),
      toastText: pick("[data-bind=toast-text]"),
      clearConfirmPop: pick("[data-bind=clear-confirm]"),
      clearConfirmMessage: pick("[data-bind=clear-confirm-message]"),
      clearConfirmCancel: pick("[data-action=clear-library-cancel]"),
      clearConfirmOk: pick("[data-action=clear-library-confirm]"),
    };

    this.viewport = new ModelViewport(this.els.viewportHost);
    this.cutoutSettings = new CutoutSettings(this.shell, (options, batch) => {
      this.cutoutUserOptions = options;
      saveCutoutUserOptions(options);
      if (batch) void this.beginCutoutExport(false, true);
      this.paintCutoutModeUi();
      this.cutoutFrameGuide.scheduleUpdate(0);
    });
    this.cutoutFrameGuide = new CutoutFrameGuide(this.els.viewportHost, {
      getModelViewer: () => (this.phase === "ready" ? this.viewport.element : null),
      getOptions: () => this.cutoutExportOptions(),
    });
    this.cutoutFrameGuide.bind();
    this.cutoutPreviewPanel = new CutoutPreviewPanel({
      backdrop: this.els.cutoutBackdrop,
      panel: this.els.cutoutPreviewPanel,
      header: this.els.cutoutPreviewHeader,
      stage: this.els.cutoutPreviewStage,
      viewport: this.els.cutoutPreviewViewport,
      image: this.els.cutoutPreviewImage as HTMLImageElement,
      resizeHandle: this.els.cutoutPreviewResize,
      resetButton: this.els.cutoutPreviewReset,
      meta: this.els.cutoutPreviewMeta,
    });
    this.cutoutPreviewPanel.bind();
    this.axisWidget = new AxisOrientationWidget(this.els.axisWidget, () => this.viewport.element);
    this.libraryMenu = new LibraryContextMenu(this.shell);
    this.libraryMenu.setHandler((action, ctx) => {
      if (action === "show-in-folder" && ctx.revealPath) {
        void revealModelInFolder(ctx.revealPath).catch(() => this.showToast(this.ui.error_path_unavailable, "error"));
        return;
      }
      if (action === "refresh-folder" && ctx.folderDir) {
        void this.refreshFolder(ctx.folderDir);
        return;
      }
      if (action === "refresh-library") {
        void this.refreshLibrary();
      }
    });
    this.meshExportDialog = new MeshExportDialog(this.shell);
    this.animationPanel = new AnimationPanel(
      this.shell, this.viewport.animation, () => this.scheduleFramingInsets(),
      () => this.showToast(this.ui.animation_failed, "error"),
    );
    let lastAnimationPose = "";
    this.viewport.animation.subscribe((state) => {
      const pose = state.paused && !state.locked
        ? JSON.stringify([state.name, state.currentTime]) : "moving";
      if (pose === lastAnimationPose) return;
      lastAnimationPose = pose;
      this.paintCutoutModeUi();
      if (this.cutoutFrameGuideShown) this.cutoutFrameGuide.scheduleUpdate(0);
    });
    this.viewport.attachWheelSurface(this.els.viewportMain);
    this.bind();
    this.bindCinemaIdleResume();
    this.bindCinemaChromeIdle();
    this.bindParallax();
    window.addEventListener("resize", () => this.scheduleFramingInsets(), { passive: true });
    window.addEventListener(
      "resize",
      () => {
        if (!this.cacheConfirmOpen || !this.settingsOpen) return;
        this.cacheConfirmOpen = false;
        this.paintCacheSection();
      },
      { passive: true },
    );
  }

  async start(): Promise<void> {
    let bundle = await getUiBundle();
    const storedTheme = loadStoredThemePref();
    if (storedTheme !== bundle.theme_pref) {
      bundle = await setThemePreference(storedTheme);
    }
    this.ui = bundle;
    try {
      this.appInfo = await getAppInfo();
    } catch {
      this.appInfo = fallbackAppInfo();
    }
    initTheme(bundle);
    watchSystemTheme(() => this.ui.theme_pref as ThemePref, () => this.onThemeResolved());
    this.applyUi();
    await onLoadProgress((p) => this.handleModelProgress("parse", p));
    await onPackProgress((p) => this.handleModelProgress("pack", p));
    await listen<string>("menu-action", (e) => this.onMenuAction(e.payload));
    // Finder can deliver another selection between the native handoff and
    // resolution of completeStartup. Keep the order without decoding each file.
    let startupQueue: string[] | null = [];
    await listen<string[] | string>("open-path", (e) => {
      const paths = Array.isArray(e.payload) ? e.payload : [e.payload];
      if (startupQueue) startupQueue = startupQueue.concat(paths);
      else void this.openDroppedPaths(paths);
    });
    await getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "over") return;
      const allowed = !this.dialogOpen && !this.settingsOpen && !this.meshExportDialog.open &&
        !this.cutoutSettings.open && !this.cutoutPreviewOpen && !this.cutoutExporting && !this.modelExporting;
      this.shell.classList.toggle("is-dragging-models", allowed && payload.type === "enter");
      if (allowed && payload.type === "drop") void this.openDroppedPaths(payload.paths);
    });
    document.addEventListener("keydown", (e) => this.onKey(e));
    const pendingOpens = (await completeStartup()).concat(startupQueue);
    startupQueue = null;
    if (pendingOpens.length) await this.openDroppedPaths(pendingOpens);
    this.paint();
    void this.checkForUpdatesOnStartup();
  }

  private bindSettingsActions(): void {
    const bind = (action: string, handler: () => void) => {
      for (const el of this.shell.querySelectorAll<HTMLElement>(`[data-action="${action}"]`)) {
        if (el.closest(".settings-panel") === null) continue;
        el.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          handler();
        });
      }
    };

    bind("check-updates", () => void this.handleCheckUpdates(false));
    bind("download-update", () => void this.downloadUpdateInApp());
    bind("open-github", () => void this.openRepository());
    bind("open-releases", () => void this.openReleaseNotes());
    bind("open-issues", () => void this.openIssueTracker());
    bind("open-license", () => void this.openLicense());
    bind("clear-cache", () => {
      if ((this.els.clearCacheBtn as HTMLButtonElement).disabled) return;
      this.dismissExplorerPopovers();
      this.cacheConfirmOpen = !this.cacheConfirmOpen;
      this.paintCacheSection();
    });

    this.els.cacheClearConfirm.addEventListener("click", (e) => e.stopPropagation());
    this.els.cacheClearConfirmCancel.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.cacheConfirmOpen = false;
      this.paintCacheSection();
    });
    this.els.cacheClearConfirmOk.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.performClearCache();
    });

    this.els.shortcutsList.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const edit = target.closest<HTMLElement>("[data-action=edit-shortcut]");
      if (edit?.dataset.shortcutId) {
        e.preventDefault();
        this.startShortcutRecording(edit.dataset.shortcutId as ShortcutId);
        return;
      }
      const restore = target.closest<HTMLElement>("[data-action=restore-shortcut]");
      if (restore?.dataset.shortcutId) {
        e.preventDefault();
        this.shortcuts.reset(restore.dataset.shortcutId as ShortcutId);
        this.shortcutRecording = null;
        this.paintShortcutsSection();
      }
    });
    bind("reset-shortcuts", () => {
      this.shortcuts.resetAll();
      this.shortcutRecording = null;
      this.paintShortcutsSection();
    });
  }

  private appMeta(): AppInfo {
    return this.appInfo ?? fallbackAppInfo();
  }

  private onMenuAction(action: string): void {
    if (this.meshExportDialog.open || this.cutoutSettings.open || this.cutoutPreviewOpen) return;
    switch (action) {
      case "open-file":
        void this.pickModelOrFolder();
        break;
      case "settings":
        this.openSettings();
        break;
      case "zoom-in":
        if (this.phase === "ready") this.viewport.zoomIn();
        break;
      case "zoom-out":
        if (this.phase === "ready") this.viewport.zoomOut();
        break;
      case "reset-view":
        this.resetView();
        break;
      case "fit-view":
        void this.fitView();
        break;
      case "check-updates":
        this.openSettings();
        void this.handleCheckUpdates(true);
        break;
      case "release-notes":
        void this.openReleaseNotes();
        break;
      case "view-github":
        void this.openRepository();
        break;
      case "report-issue":
        void this.openIssueTracker();
        break;
      case "export-model":
        void this.exportActiveModel();
        break;
      case "export-model-stl":
        this.openMeshExport("stl");
        break;
      case "export-model-obj":
        this.openMeshExport("obj");
        break;
      case "export-model-gltf":
        void this.exportActiveModel("gltf");
        break;
      default:
        break;
    }
  }

  private bind(): void {
    this.els.refinementStop.addEventListener("click", () => this.stopRefinement());
    this.els.openButton.addEventListener("click", () => void this.pickModelOrFolder());
    this.els.settingsBtn.addEventListener("click", () => {
      this.openSettings();
    });
    this.els.settingsPanel.addEventListener("click", (e) => {
      if (this.cacheConfirmOpen) {
        const target = e.target as HTMLElement;
        if (
          !target.closest("[data-bind=cache-clear-confirm]") &&
          !target.closest("[data-action=clear-cache]")
        ) {
          this.cacheConfirmOpen = false;
          this.paintCacheSection();
        }
      }
      e.stopPropagation();
    });
    this.els.settingsBody.addEventListener(
      "scroll",
      () => {
        if (!this.cacheConfirmOpen) return;
        this.cacheConfirmOpen = false;
        this.paintCacheSection();
      },
      { passive: true },
    );
    this.els.settingsBackdrop.addEventListener("click", (e) => {
      if (this.cacheConfirmOpen) {
        const target = e.target as HTMLElement;
        if (
          !target.closest("[data-bind=cache-clear-confirm]") &&
          !target.closest("[data-action=clear-cache]")
        ) {
          this.cacheConfirmOpen = false;
          this.paintCacheSection();
        }
      }
      if (e.target === this.els.settingsBackdrop) this.closeSettings();
    });
    this.els.closeSettings.addEventListener("click", () => this.closeSettings());
    this.bindSettingsActions();

    this.els.updateBannerDismissBtn?.addEventListener("click", () => this.dismissUpdateBanner());
    for (const el of this.shell.querySelectorAll<HTMLElement>('[data-action="download-update-in-app"]')) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        void this.downloadUpdateInApp();
      });
    }

    this.els.viewportHost.addEventListener("dblclick", () => {
      if (this.phase === "ready") void this.fitView();
    });

    this.els.overlay.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-action=dismiss-error]");
      if (!btn) return;
      e.preventDefault();
      this.dismissError();
    });

    this.els.toolZoomIn.addEventListener("click", () => {
      this.viewport.zoomIn();
      this.viewport.focus();
    });
    this.els.toolZoomOut.addEventListener("click", () => {
      this.viewport.zoomOut();
      this.viewport.focus();
    });
    this.els.toolFitView.addEventListener("click", () => {
      void this.fitView();
      this.viewport.focus();
    });
    this.els.toolResetView.addEventListener("click", () => {
      this.resetView();
      this.viewport.focus();
    });
    this.els.cutoutSettings.addEventListener("click", () => this.cutoutSettings.show(this.ui, this.cutoutUserOptions));
    this.els.cinemaCutout.addEventListener("click", () => {
      this.toggleCutoutMode();
      this.viewport.focus();
    });
    this.els.toolToggleCutout.addEventListener("click", () => {
      this.toggleCutoutMode();
      this.viewport.focus();
    });
    this.els.cutoutRunBtn.addEventListener("click", () => {
      void this.beginCutoutExport();
      this.viewport.focus();
    });
    this.els.cutoutMaxEdge.addEventListener("change", () => {
      const select = this.els.cutoutMaxEdge as HTMLSelectElement;
      const value = select.value === "4096" ? 4096 : select.value === "1024" ? 1024 : 2048;
      this.cutoutUserOptions = { ...this.cutoutUserOptions, maxLongEdge: value };
      saveCutoutUserOptions(this.cutoutUserOptions);
      this.cutoutFrameGuide.scheduleUpdate(0);
    });
    this.els.cutoutSupersampling.addEventListener("change", () => {
      const input = this.els.cutoutSupersampling as HTMLInputElement;
      this.cutoutUserOptions = {
        ...this.cutoutUserOptions,
        superSampling: input.checked ? 2 : 1,
      };
      saveCutoutUserOptions(this.cutoutUserOptions);
    });

    for (const action of ["close-cutout-flow", "cutout-preview-cancel"] as const) {
      this.shell.querySelectorAll(`[data-action=${action}]`).forEach((node) => {
        node.addEventListener("click", () => this.closeCutoutFlow());
      });
    }
    this.els.cutoutPreviewContinue.addEventListener("click", () => {
      void this.saveCutoutWithDialog();
    });
    this.els.cutoutPreviewCopy.addEventListener("click", () => {
      void this.copyCutoutToClipboard();
    });
    this.els.toolCinema.addEventListener("click", () => {
      this.setCinemaMode(!this.cinemaMode);
      this.viewport.focus();
    });
    this.els.toolPreviewGrid.addEventListener("click", () => {
      this.sceneOptions.toggle("previewGrid");
      this.applySceneOptions();
      this.paint();
      this.viewport.focus();
    });
    this.els.toolWireframe.addEventListener("click", () => {
      this.sceneOptions.toggle("wireframe");
      this.applySceneOptions();
      this.paint();
      this.viewport.focus();
    });
    this.els.toolSceneGuides.addEventListener("click", () => {
      this.sceneOptions.toggle("showGuides");
      this.applySceneOptions();
      if (this.settingsOpen) this.syncSceneSettingsUi();
      this.paint();
      this.viewport.focus();
    });
    this.els.sceneOptionsList.addEventListener("click", (e) => {
      const reset = (e.target as HTMLElement).closest("[data-action=reset-appearance]");
      if (reset) {
        this.sceneOptions.set({ colorPreset: "original", wireframe: false, modelOpacity: 1, hue: 0, saturation: 0, lightness: 0 });
        this.applySceneOptions();
        this.paintSceneSettings(true);
        return;
      }
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-scene-option]");
      if (!btn) return;
      const key = btn.dataset.sceneOption;
      if (key !== "previewGrid" && key !== "showGuides" && key !== "wireframe") return;
      this.sceneOptions.toggle(key);
      this.applySceneOptions();
      if (this.settingsOpen) this.syncSceneSettingsUi();
      this.paint();
    });
    this.els.sceneOptionsList.addEventListener("change", (e) => {
      const target = e.target as HTMLElement;
      if (target.dataset.appearancePreset !== undefined) {
        const preset = (target as HTMLSelectElement).value as ColorPreset;
        this.sceneOptions.set({ colorPreset: preset });
        this.applySceneOptions();
        return;
      }
    });
    this.els.sceneOptionsList.addEventListener("input", (e) => {
      const target = e.target as HTMLElement;
      const channel = target.dataset.appearanceChannel;
      if (channel === "hue" || channel === "saturation" || channel === "lightness") {
        const value = (target as HTMLInputElement).valueAsNumber;
        this.sceneOptions.set({ [channel]: value });
        target.parentElement!.querySelector("output")!.textContent = String(value) + (channel === "hue" ? "°" : "%");
        this.applySceneOptions();
      } else if (target.dataset.appearanceOpacity !== undefined) {
        const opacity = Number((target as HTMLInputElement).value) / 100;
        this.sceneOptions.set({ modelOpacity: opacity });
        this.applySceneOptions();
        const output = this.els.sceneOptionsList.querySelector("[data-appearance-value]");
        if (output) output.textContent = `${Math.round(opacity * 100)}%`;
      }
    });
    this.els.updateSettingsList.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-update-setting]");
      if (!btn) return;
      const key = btn.dataset.updateSetting;
      if (key !== "autoCheckOnStartup") return;
      this.updatePreferences.toggleAutoCheckOnStartup();
      this.syncUpdateSettingsUi();
    });
    this.els.cinemaExit.addEventListener("click", () => {
      this.setCinemaChromeIdle(false);
      this.setCinemaMode(false);
      this.viewport.focus();
    });
    this.els.cinemaToggleRotate.addEventListener("click", () => {
      this.setCinemaChromeIdle(false);
      this.scheduleCinemaChromeHide();
      this.toggleCinemaRotatePause();
      this.viewport.focus();
    });
    this.els.expandInspector.addEventListener("click", () => {
      if (this.inspectorCollapsed) {
        this.inspectorCollapsed = false;
        this.inspectorHiddenAfterError = false;
        this.paint();
      }
    });
    this.els.toggleLibrary.addEventListener("click", () => this.toggleExplorerCollapsed());
    this.els.clearLibrary.addEventListener("click", (e) => {
      e.stopPropagation();
      this.dismissExplorerPopovers({ clearConfirm: true });
      this.clearConfirmOpen = !this.clearConfirmOpen;
      this.paint();
    });
    this.els.clearConfirmCancel.addEventListener("click", (e) => {
      e.stopPropagation();
      this.dismissExplorerPopovers();
    });
    this.els.clearConfirmOk.addEventListener("click", (e) => {
      e.stopPropagation();
      this.performClearLibrary();
    });
    document.addEventListener("click", () => {
      if (this.clearConfirmOpen) {
        this.dismissExplorerPopovers();
        return;
      }
      this.libraryMenu.hide();
      if (this.cacheConfirmOpen) {
        this.cacheConfirmOpen = false;
        this.paintCacheSection();
      }
    });
    this.els.clearConfirmPop.addEventListener("click", (e) => e.stopPropagation());
    this.els.collapseExplorer.addEventListener("click", () => this.toggleExplorerCollapsed());
    this.els.collapseInspector.addEventListener("click", () => this.toggleInspectorCollapsed());

    const filterChanged = () => {
      this.dismissExplorerPopovers();
      this.paintSidebar();
      this.els.sidebarBody.scrollTop = 0;
    };
    this.librarySearch.addEventListener("input", filterChanged);
    this.librarySearch.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (this.librarySearch.value) {
          this.librarySearch.value = "";
          filterChanged();
        } else this.viewport.focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.els.sidebarBody.querySelector<HTMLButtonElement>("[data-action=select-model]")?.click();
      } else if (this.shortcuts.match(e) === "library_search") {
        e.preventDefault();
        this.librarySearch.select();
      }
    });
    this.els.libraryRecent.addEventListener("click", () => {
      this.recentOnly = !this.recentOnly;
      filterChanged();
    });
    this.els.sidebarBody.addEventListener("contextmenu", (e) => {
      if (this.libraryRefreshing) return;
      const target = e.target as HTMLElement;
      if (!this.els.sidebarBody.contains(target)) return;
      e.preventDefault();

      this.dismissExplorerPopovers();

      const menuCtx = resolveLibraryMenuContext(target);
      const canRefreshLibrary = this.libraryRoots.length > 0;
      if (!menuCtx.folderDir && !menuCtx.revealPath && !canRefreshLibrary) return;

      this.libraryMenu.show({
        ui: this.ui,
        x: e.clientX,
        y: e.clientY,
        folderDir: menuCtx.folderDir,
        revealPath: menuCtx.revealPath,
        canRefreshLibrary,
      });
    });
    this.els.sidebarBody.addEventListener("scroll", () => this.libraryMenu.hide(), {
      passive: true,
    });

    this.els.sidebarBody.addEventListener("click", (e) => {
      this.dismissExplorerPopovers();

      const target = e.target as HTMLElement;

      const toggleFolder = target.closest<HTMLElement>("[data-action=toggle-folder]");
      if (toggleFolder?.dataset.folderKey) {
        e.preventDefault();
        this.toggleFolderCollapsed(toggleFolder.dataset.folderKey);
        return;
      }

      const removeBtn = target.closest<HTMLElement>("[data-action=remove-model]");
      if (removeBtn) {
        e.preventDefault();
        e.stopPropagation();
        const path = removeBtn.dataset.modelPath;
        if (path) this.removeModel(path);
        return;
      }
      const selectBtn = target.closest<HTMLElement>("[data-action=select-model]");
      if (selectBtn) {
        const path = selectBtn.dataset.modelPath;
        if (path && (path !== this.activePath || this.phase === "error" || this.refinementState === "stopped" || this.refinementState === "failed")) {
          void this.openPath(path);
        }
      }
    });

    this.els.localeGroup.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-locale]");
      if (!btn?.dataset.locale) return;
      const pref = btn.dataset.locale as LocalePref;
      void setLocale(pref).then((bundle) => {
        this.ui = bundle;
        this.applyUi();
        this.paint();
      });
    });

    this.els.themeGroup.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-theme]");
      if (!btn?.dataset.theme) return;
      const pref = btn.dataset.theme as ThemePref;
      void setThemePreference(pref).then((bundle) => {
        this.ui = bundle;
        initTheme(bundle);
        this.onThemeResolved();
        this.syncThemeSegmentsActive();
        this.paint();
      });
    });
  }

  private bindParallax(): void {
    const reduced = this.reducedMotion;
    const { perspectiveGridNear: near, perspectiveGridFar: far, perspectiveGlow: glow } = this.els;
    let dormant = false;
    let frame = 0;
    let x = 0;
    let y = 0;
    const reset = (): void => {
      cancelAnimationFrame(frame);
      frame = 0;
      near.style.transform = far.style.transform = glow.style.transform = "";
    };

    this.setGridParallaxDormant = (next) => {
      if (!dormant && next) reset();
      dormant = next;
    };
    reduced.addEventListener("change", () => {
      reset();
      if (reduced.matches) {
        for (const animation of this.els.brandMark.getAnimations()) animation.cancel();
      }
    });
    window.addEventListener("mousemove", (event) => {
      if (dormant || reduced.matches) return;
      x = event.clientX / window.innerWidth - 0.5;
      y = event.clientY / window.innerHeight - 0.5;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        near.style.transform = `translate3d(${x * 20}px, ${y * 12}px, 0)`;
        far.style.transform = `translate3d(${x * 9}px, ${y * 6}px, 0)`;
        glow.style.transform = `translate3d(${x * -26}px, ${y * -12}px, 0)`;
      });
    }, { passive: true });
  }

  private applyUi(): void {
    this.meshExportDialog.setUi(this.ui);
    this.animationPanel.setUi(this.ui);
    document.documentElement.lang = this.ui.locale;
    document.title = this.ui.window_title;
    this.els.settingsBtn.title = this.ui.settings;
    this.els.settingsBtn.setAttribute("aria-label", this.ui.settings);
    this.els.sidebarTitle.textContent = this.ui.sidebar_models;
    this.els.dropHint.textContent = this.ui.library_drop;
    this.librarySearch.placeholder = this.ui.library_search;
    this.librarySearch.setAttribute("aria-label", this.ui.library_search);
    this.els.libraryRecent.title = this.ui.library_recent;
    this.els.libraryRecent.setAttribute("aria-label", this.ui.library_recent);
    this.els.toolWireframe.setAttribute("aria-label", this.ui.scene_wireframe);
    this.els.inspectorLabel.textContent = this.ui.inspector_title;
    this.els.settingsTitle.textContent = this.ui.settings;
    this.els.languageLabel.textContent = this.ui.language;
    this.els.appearanceLabel.textContent = this.ui.appearance;
    this.els.shortcutsLabel.textContent = this.ui.settings_shortcuts;
    this.els.shortcutsResetAllLabel.textContent = this.ui.shortcuts_reset_all;
    this.els.shortcutsResetAll.title = this.ui.shortcuts_reset_all;
    this.els.shortcutsResetAll.setAttribute("aria-label", this.ui.shortcuts_reset_all);
    this.els.sceneLabel.textContent = this.ui.settings_viewer_scene;
    this.paintSceneSettings(true);
    this.els.updatesLabel.textContent = this.ui.settings_updates;
    this.paintUpdateSettings(true);
    this.els.storageLabel.textContent = this.ui.settings_storage;
    this.els.cacheTitle.textContent = this.ui.clear_cache_title;
    this.els.cacheHint.textContent = this.ui.clear_cache_hint;
    this.els.clearCacheLabel.textContent = this.ui.clear_cache;
    this.paintCacheSection(true);
    this.els.aboutLabel.textContent = this.ui.settings_about;
    this.els.resourcesLabel.textContent = this.ui.settings_resources;
    this.els.checkUpdatesLabel.textContent = this.ui.check_for_updates;
    this.els.downloadUpdateLabel.textContent = this.ui.download_update;
    this.els.updateBannerDownloadLabel.textContent = this.ui.download_update;
    this.els.updateBannerDismissBtn?.setAttribute("aria-label", this.ui.update_dismiss);
    this.paintUpdateBanner();
    this.els.linkGithub.textContent = this.ui.view_on_github;
    this.els.linkReleases.textContent = this.ui.view_release_notes;
    this.els.linkIssues.textContent = this.ui.report_issue;
    this.els.linkLicense.textContent = this.ui.license_mit;
    this.paintShortcutsSection();
    this.paintAboutSection();
    this.els.toolZoomOut.title = this.ui.tool_zoom_out;
    this.els.toolZoomOut.setAttribute("aria-label", this.ui.tool_zoom_out);
    this.els.toolZoomIn.title = this.ui.tool_zoom_in;
    this.els.toolZoomIn.setAttribute("aria-label", this.ui.tool_zoom_in);
    this.els.toolFitView.title = this.ui.tool_fit_view;
    this.els.toolFitView.setAttribute("aria-label", this.ui.tool_fit_view);
    this.els.toolResetView.title = this.ui.tool_reset_view;
    this.els.toolResetView.setAttribute("aria-label", this.ui.tool_reset_view);
    this.els.cinemaCutout.title = this.ui.tool_export_cutout;
    this.els.cinemaCutout.setAttribute("aria-label", this.ui.tool_export_cutout);
    this.els.cutoutSettings.title = this.ui.cutout_settings;
    this.els.cutoutSettings.setAttribute("aria-label", this.ui.cutout_settings);
    this.els.toolToggleCutout.title = this.ui.tool_export_cutout;
    this.els.toolToggleCutout.setAttribute("aria-label", this.ui.tool_export_cutout);
    this.els.cutoutRunLabel.textContent = this.ui.cutout_create;
    this.els.cutoutRunBtn.setAttribute("aria-label", this.ui.cutout_create);
    this.els.cutoutPreviewTitle.textContent = this.ui.cutout_preview_title;
    this.els.cutoutPreviewReset.title = this.ui.tool_reset_view;
    this.els.cutoutPreviewReset.setAttribute("aria-label", this.ui.tool_reset_view);
    this.els.cutoutPreviewCancel.textContent = this.ui.cancel;
    this.els.cutoutPreviewContinue.textContent = this.ui.cutout_save_title;
    this.els.cutoutPreviewCopy.textContent = this.ui.cutout_copy_title;
    this.els.cutoutSizeLabel.textContent = this.ui.cutout_size_label;
    this.els.cutoutMaxEdge.setAttribute("aria-label", this.ui.cutout_size_label);
    this.els.cutoutSupersamplingLabel.textContent = this.ui.cutout_supersampling;
    (this.els.cutoutMaxEdge as HTMLSelectElement).value = String(this.cutoutUserOptions.maxLongEdge);
    (this.els.cutoutSupersampling as HTMLInputElement).checked =
      this.cutoutUserOptions.superSampling === 2;
    for (const btn of this.shell.querySelectorAll<HTMLElement>("[data-action=close-cutout-flow]")) {
      btn.setAttribute("aria-label", this.ui.cancel);
    }
    this.els.toolCinema.title = this.ui.tool_cinema;
    this.els.toolCinema.setAttribute("aria-label", this.ui.tool_cinema);
    this.els.toolPreviewGrid.title = this.ui.tool_preview_grid;
    this.els.toolPreviewGrid.setAttribute("aria-label", this.ui.tool_preview_grid);
    this.els.toolSceneGuides.title = this.ui.tool_scene_guides;
    this.els.toolSceneGuides.setAttribute("aria-label", this.ui.tool_scene_guides);
    this.els.cinemaExit.title = this.ui.tool_exit_cinema;
    this.els.cinemaExit.setAttribute("aria-label", this.ui.tool_exit_cinema);
    this.els.expandInspector.title = this.ui.expand_inspector;
    this.els.expandInspector.setAttribute("aria-label", this.ui.expand_inspector);
    this.paintCinemaControls();
    this.els.toggleLibrary.title = this.ui.toggle_library;
    this.els.toggleLibrary.setAttribute("aria-label", this.ui.toggle_library);
    this.paintPanelToggles();
    this.els.clearLibrary.title = this.ui.clear_library;
    this.els.clearLibrary.setAttribute("aria-label", this.ui.clear_library);
    this.els.closeSettings.title = this.ui.close_settings;
    this.els.closeSettings.setAttribute("aria-label", this.ui.close_settings);
    this.paintModelCount();
    this.renderLocaleSegments();
    this.renderThemeSegments();
    if (this.phase === "error" && this.loadFailure) {
      this.refreshLoadFailureStatus();
    }
  }

  private refreshLoadFailureStatus(): void {
    if (!this.loadFailure) return;
    this.status = resolveLoadFailureMessage(
      this.ui,
      this.loadFailure.path,
      new Error(this.loadFailure.raw),
      this.loadFailure.viewerPath,
      (p) => this.modelFileSizeForPath(p),
    );
    delete this.els.overlay.dataset.overlayKind;
  }

  private paintModelCount(visible = this.models.length): void {
    const el = this.els.modelCount;
    const empty = this.models.length === 0;
    if (empty) {
      el.textContent = "";
    } else if (visible !== this.models.length) {
      el.textContent = `${visible} / ${this.models.length}`;
    } else {
      const template = this.models.length === 1 ? this.ui.single_model_count : this.ui.model_count;
      el.textContent = formatModelCount(template, this.models.length, this.ui.locale);
    }
    const clearBtn = this.els.clearLibrary as HTMLButtonElement;
    clearBtn.disabled = empty;
    clearBtn.classList.toggle("is-disabled", empty);
  }

  private renderLocaleSegments(): void {
    const ui = this.ui;
    const seg = (id: LocalePref, label: string) =>
      `<button type="button" class="seg" data-locale="${id}">${label}</button>`;
    this.els.localeGroup.innerHTML = [
      seg("en", ui.lang_en),
      seg("zh-Hans", ui.lang_zh),
      seg("system", ui.lang_system),
    ].join("");
    this.syncLocaleSegmentsActive();
  }

  private renderThemeSegments(): void {
    const ui = this.ui;
    const seg = (id: ThemePref, label: string) =>
      `<button type="button" class="seg" data-theme="${id}">${label}</button>`;
    this.els.themeGroup.innerHTML = [
      seg("dark", ui.theme_dark),
      seg("light", ui.theme_light),
      seg("system", ui.theme_system),
    ].join("");
    this.syncThemeSegmentsActive();
  }

  private syncLocaleSegmentsActive(): void {
    const active = this.ui.locale_pref;
    this.els.localeGroup.querySelectorAll<HTMLElement>("[data-locale]").forEach((el) => {
      el.classList.toggle("active", el.dataset.locale === active);
    });
  }

  private syncThemeSegmentsActive(): void {
    const active = this.ui.theme_pref;
    this.els.themeGroup.querySelectorAll<HTMLElement>("[data-theme]").forEach((el) => {
      el.classList.toggle("active", el.dataset.theme === active);
    });
  }

  private onKey(e: KeyboardEvent): void {
    if (this.meshExportDialog.open || this.cutoutSettings.open || e.isComposing) return;
    if (this.shortcutRecording) {
      this.handleShortcutRecord(e);
      return;
    }

    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      this.libraryMenu.hide();
      if (this.clearConfirmOpen || this.cacheConfirmOpen) {
        e.preventDefault();
        if (this.clearConfirmOpen) {
          this.dismissExplorerPopovers();
          this.els.clearLibrary.focus();
        } else {
          this.cacheConfirmOpen = false;
          this.paintCacheSection();
          this.els.clearCacheBtn.focus({ preventScroll: true });
        }
        return;
      }
      if (this.cutoutFlowOpen()) {
        e.preventDefault();
        this.closeCutoutFlow();
        return;
      }
      if (this.cutoutMode && !this.settingsOpen) {
        e.preventDefault();
        this.setCutoutMode(false);
        return;
      }
    }

    if (
      e.key === "Escape" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      this.phase === "error" &&
      !this.settingsOpen &&
      !this.cacheConfirmOpen &&
      !this.clearConfirmOpen
    ) {
      e.preventDefault();
      this.dismissError();
      return;
    }

    const action = this.shortcuts.match(e);
    if (!action) return;
    // The folder-only shortcut no longer has a separate native menu item.
    const openShortcut = (action === "open_file" || action === "open_folder") && (e.metaKey || e.ctrlKey);
    if (!openShortcut && e.key !== "Escape" && e.target instanceof HTMLElement &&
        (e.target.isContentEditable || e.target.matches("input, textarea, select"))) return;

    if (action === "close_settings") {
      e.preventDefault();
      if (this.cinemaMode && !this.settingsOpen) {
        this.setCinemaMode(false);
        return;
      }
      if (this.clearConfirmOpen) {
        this.dismissExplorerPopovers();
        return;
      }
      if (this.cacheConfirmOpen) {
        this.cacheConfirmOpen = false;
        this.paintCacheSection();
        return;
      }
      if (this.settingsOpen) this.closeSettings();
      return;
    }

    if (this.cutoutPreviewOpen && action !== "cutout_copy") return;
    if (this.settingsOpen && action !== "settings") return;
    if (this.runShortcut(action)) e.preventDefault();
  }

  private runShortcut(action: ShortcutId): boolean {
    switch (action) {
      case "open_file":
        void this.pickModelOrFolder();
        return true;
      case "library_search":
        if (!this.models.length || this.cinemaMode || this.cutoutMode) return false;
        if (this.explorerCollapsed) this.toggleExplorerCollapsed();
        this.librarySearch.focus();
        this.librarySearch.select();
        return true;
      case "open_folder":
        void this.pickModelOrFolder("folder");
        return true;
      case "settings":
        this.openSettings();
        return true;
      case "zoom_in":
        if (this.phase !== "ready") return false;
        this.viewport.zoomIn();
        return true;
      case "zoom_out":
        if (this.phase !== "ready") return false;
        this.viewport.zoomOut();
        return true;
      case "fit_view":
        if (this.phase !== "ready") return false;
        void this.fitView();
        return true;
      case "reset_view":
        if (this.phase !== "ready") return false;
        this.resetView();
        return true;
      case "cinema_mode":
        if (this.phase !== "ready") return false;
        this.setCinemaMode(!this.cinemaMode);
        return true;
      case "cutout_copy":
        if (this.cutoutPreviewOpen && this.cutoutPendingBytes) void this.copyCutoutToClipboard();
        else if (this.phase === "ready" && !this.settingsOpen) void this.beginCutoutExport(true);
        else return false;
        return true;
      case "export_model":
        if (this.phase !== "ready") return false;
        void this.exportActiveModel();
        return true;
      default:
        return false;
    }
  }

  private startShortcutRecording(id: ShortcutId): void {
    this.shortcutRecording = id;
    this.paintShortcutsSection();
  }

  private handleShortcutRecord(e: KeyboardEvent): void {
    e.preventDefault();
    e.stopPropagation();
    const id = this.shortcutRecording;
    if (!id) return;

    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      this.shortcutRecording = null;
      this.paintShortcutsSection();
      return;
    }

    const binding = bindingFromEvent(e);
    if (!binding) return;

    if (this.shortcuts.setBinding(id, binding)) {
      this.shortcutRecording = null;
      this.paintShortcutsSection();
      return;
    }
    this.showToast(this.ui.shortcuts_conflict);
  }

  private paintShortcutsSection(): void {
    const button = this.els.openButton;
    const bindings = this.shortcuts.bindingsFor("open_file");
    button.querySelector("span")!.textContent = this.ui.open_file;
    button.querySelector("kbd")!.textContent = formatBindings(bindings.slice(0, 1));
    button.title = [this.ui.file_dialog_filter, formatBindings(bindings)].filter(Boolean).join("   ");
    const copy = {
      section: this.ui.settings_shortcuts,
      categoryGeneral: this.ui.shortcuts_category_general,
      categoryViewer: this.ui.shortcuts_category_viewer,
      pressKeys: this.ui.shortcuts_press_keys,
      resetAll: this.ui.shortcuts_reset_all,
      restore: this.ui.shortcuts_restore,
      doubleClickFit: this.ui.shortcuts_double_click_fit,
    };
    this.els.shortcutsList.innerHTML = renderShortcutsSettings(
      this.ui,
      copy,
      this.shortcuts,
      this.shortcutRecording,
    );
  }

  private syncSceneSettingsUi(opts: SceneGuideOptions = this.sceneOptions.get()): void {
    for (const btn of this.els.sceneOptionsList.querySelectorAll<HTMLElement>(
      "[data-scene-option]",
    )) {
      const key = btn.dataset.sceneOption as keyof SceneGuideOptions | undefined;
      if (!key) continue;
      if (key === "wireframe") {
        const limited = this.wireframeLimited();
        btn.toggleAttribute("disabled", limited);
        btn.title = limited ? this.ui.wireframe_limit : this.ui.scene_wireframe;
        btn.setAttribute("aria-checked", String(opts.wireframe && !limited));
      } else btn.setAttribute("aria-checked", String(opts[key]));
    }
  }

  private wireframeLimited(): boolean {
    return this.phase === "ready" && !canRenderWireframe(this.viewport.element);
  }

  private paintSceneSettings(rebuild = false): void {
    const opts = this.sceneOptions.get();
    if (!rebuild && this.els.sceneOptionsList.querySelector("[data-scene-option]")) {
      this.syncSceneSettingsUi(opts);
      return;
    }
    const rows: { key: keyof SceneGuideOptions; label: string; icon: string }[] = [
      { key: "previewGrid", label: this.ui.scene_preview_grid, icon: "grid_on" },
      { key: "showGuides", label: this.ui.scene_guides, icon: "open_with" },
      { key: "wireframe", label: this.ui.scene_wireframe, icon: "polyline" },
    ];
    const channels = ["hue", "saturation", "lightness"] as const;
    const presets = ["original", "clay", "warm", "cool", "vintage", "contrast", "mono"] as const;
    this.els.sceneOptionsList.innerHTML = `${rows
      .map(({ key, label, icon }) => {
        const on = opts[key];
        return `
          <button
            type="button"
            class="settings-scene-row"
            data-scene-option="${key}"
            role="switch"
            aria-checked="${on ? "true" : "false"}"
            title="${escapeAttr(label)}"
            aria-label="${escapeAttr(label)}"
          >
            <span class="settings-scene-row-label">
              <span class="material-symbols-outlined settings-scene-row-icon" aria-hidden="true">${icon}</span>
              <span class="settings-scene-row-text">${escapeHtml(label)}</span>
            </span>
            <span class="settings-scene-row-actions">
              <span class="settings-scene-switch" aria-hidden="true">
                <span class="settings-scene-switch-knob"></span>
              </span>
            </span>
          </button>`;
      })
      .join("")}
      <div class="settings-scene-appearance">
        <label class="settings-scene-appearance-row">
          <span class="settings-scene-row-text">${escapeHtml(this.ui.scene_appearance_preset)}</span>
          <select class="settings-scene-select" data-appearance-preset="1">
            ${presets.map((preset) =>
              `<option value="${preset}"${opts.colorPreset === preset ? " selected" : ""}>${escapeHtml(this.ui[`appearance_${preset}`])}</option>`,
            ).join("")}
          </select>
        </label>
        ${channels.map((key) => {
          const limit = key === "hue" ? 180 : 100;
          return `<label class="settings-scene-appearance-row">
            <span class="settings-scene-row-text">${escapeHtml(this.ui[`appearance_${key}`])}</span>
            <input type="range" min="-${limit}" max="${limit}" value="${opts[key]}" data-appearance-channel="${key}">
            <output>${opts[key]}${key === "hue" ? "°" : "%"}</output>
          </label>`;
        }).join("")}
        <label class="settings-scene-appearance-row">
          <span class="settings-scene-row-text">${escapeHtml(this.ui.scene_appearance_opacity)}</span>
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            value="${Math.round(opts.modelOpacity * 100)}"
            data-appearance-opacity="1"
          />
          <output data-appearance-value>${Math.round(opts.modelOpacity * 100)}%</output>
        </label>
        <button type="button" class="btn btn-secondary" data-action="reset-appearance">${escapeHtml(this.ui.scene_appearance_reset)}</button>
      </div>`;
    this.syncSceneSettingsUi(opts);
  }

  private paintUpdateSettings(rebuild = false): void {
    const opts = this.updatePreferences.get();
    if (!rebuild && this.els.updateSettingsList.querySelector("[data-update-setting]")) {
      this.syncUpdateSettingsUi(opts);
      return;
    }
    const label = this.ui.auto_check_updates_on_launch;
    const on = opts.autoCheckOnStartup;
    this.els.updateSettingsList.innerHTML = `
      <button
        type="button"
        class="settings-scene-row"
        data-update-setting="autoCheckOnStartup"
        role="switch"
        aria-checked="${on ? "true" : "false"}"
        title="${escapeAttr(label)}"
        aria-label="${escapeAttr(label)}"
      >
        <span class="settings-scene-row-label">
          <span class="material-symbols-outlined settings-scene-row-icon" aria-hidden="true">update</span>
          <span class="settings-scene-row-text">${escapeHtml(label)}</span>
        </span>
        <span class="settings-scene-row-actions">
          <span class="settings-scene-switch" aria-hidden="true">
            <span class="settings-scene-switch-knob"></span>
          </span>
        </span>
      </button>`;
  }

  private syncUpdateSettingsUi(
    opts: ReturnType<UpdatePreferencesStore["get"]> = this.updatePreferences.get(),
  ): void {
    for (const btn of this.els.updateSettingsList.querySelectorAll<HTMLElement>(
      "[data-update-setting]",
    )) {
      if (btn.dataset.updateSetting !== "autoCheckOnStartup") continue;
      btn.setAttribute("aria-checked", opts.autoCheckOnStartup ? "true" : "false");
    }
  }

  private positionCacheClearConfirm(): void {
    const pop = this.els.cacheClearConfirm;
    const btn = this.els.clearCacheBtn;
    const pad = 8;
    const gap = 6;

    const apply = (): void => {
      pop.style.visibility = "hidden";
      pop.classList.remove("hidden");

      const btnRect = btn.getBoundingClientRect();
      const panelRect = this.els.settingsPanel.getBoundingClientRect();
      const popRect = pop.getBoundingClientRect();
      const width = popRect.width || 184;
      const height = popRect.height || 72;

      let top = btnRect.bottom + gap;
      if (top + height > window.innerHeight - pad) {
        top = Math.max(pad, btnRect.top - height - gap);
      }

      let left = btnRect.left + (btnRect.width - width) / 2;
      const minLeft = Math.max(pad, panelRect.left + pad);
      const maxLeft = Math.min(window.innerWidth - width - pad, panelRect.right - width - pad);
      left = Math.max(minLeft, Math.min(left, maxLeft));

      pop.style.top = `${top}px`;
      pop.style.left = `${left}px`;
      pop.style.visibility = "";
    };

    apply();
  }

  /** Close library context menu and optional clear-library confirm. */
  private dismissExplorerPopovers(keep?: { clearConfirm?: boolean }): void {
    this.libraryMenu.hide();
    if (keep?.clearConfirm || !this.clearConfirmOpen) return;
    this.clearConfirmOpen = false;
    this.syncLibraryClearPop();
    this.els.clearLibrary.classList.remove("is-active");
  }

  private openSettings(): void {
    if (this.settingsOpen) return;
    this.dismissExplorerPopovers();
    this.settingsOpen = true;
    this.paint();
    this.syncModalFocus();
  }

  private closeSettings(): void {
    this.settingsOpen = false;
    this.cacheConfirmOpen = false;
    this.cacheSizeFetchedForSettings = false;
    this.shortcutRecording = null;
    this.paint();
    this.syncModalFocus();
  }

  private syncModalFocus(): void {
    const { cutoutBackdrop, settingsBackdrop, cacheClearConfirm, toast } = this.els;
    const modal = this.cutoutPreviewOpen ? cutoutBackdrop : this.settingsOpen ? settingsBackdrop : null;
    if (modal && !this.focusBeforeModal) {
      this.focusBeforeModal = document.activeElement instanceof HTMLElement
        ? document.activeElement : this.els.viewportHost;
    }
    // The cache confirmation lives outside the scrollable settings panel.
    for (const child of this.shell.children) {
      if (!(child instanceof HTMLElement) || child instanceof HTMLDialogElement || child === toast) continue;
      child.inert = !!modal && child !== modal && !(modal === settingsBackdrop && child === cacheClearConfirm);
    }
    if (modal) {
      const initial = this.cutoutPreviewOpen ? this.els.cutoutPreviewCancel : this.els.closeSettings;
      initial.focus({ preventScroll: true });
    } else {
      const previous = this.focusBeforeModal;
      this.focusBeforeModal = null;
      if (previous && previous !== document.body && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    }
  }

  private syncFadePop(opts: {
    open: boolean;
    pop: HTMLElement;
    isShown: () => boolean;
    markShown: (value: boolean) => void;
    timer: () => ReturnType<typeof setTimeout> | null;
    setTimer: (value: ReturnType<typeof setTimeout> | null) => void;
    prepareOpen?: () => void;
    resetClosed?: () => void;
  }): void {
    const { open, pop, isShown, markShown, timer, setTimer, prepareOpen, resetClosed } = opts;

    if (open) {
      const pending = timer();
      if (pending) {
        clearTimeout(pending);
        setTimer(null);
      }

      const wasVisible = isShown() && pop.classList.contains("is-visible");
      markShown(true);
      pop.classList.remove("hidden");
      prepareOpen?.();
      if (wasVisible) return;

      requestAnimationFrame(() => {
        pop.classList.add("is-visible");
      });
      return;
    }

    if (!isShown() || timer()) return;

    pop.classList.remove("is-visible");
    setTimer(
      setTimeout(() => {
        pop.classList.add("hidden");
        resetClosed?.();
        markShown(false);
        setTimer(null);
      }, App.POP_MOTION_MS),
    );
  }

  private syncLibraryClearPop(): void {
    this.syncFadePop({
      open: this.clearConfirmOpen,
      pop: this.els.clearConfirmPop,
      isShown: () => this.libraryClearPopShown,
      markShown: (value) => {
        this.libraryClearPopShown = value;
      },
      timer: () => this.libraryClearPopTimer,
      setTimer: (value) => {
        this.libraryClearPopTimer = value;
      },
      prepareOpen: () => {
        this.els.clearConfirmMessage.textContent = this.ui.clear_library_confirm;
        this.els.clearConfirmCancel.textContent = this.ui.cancel;
        this.els.clearConfirmOk.textContent = this.ui.clear_library;
      },
    });
  }

  private syncCacheClearPop(): void {
    this.syncFadePop({
      open: this.cacheConfirmOpen && this.settingsOpen,
      pop: this.els.cacheClearConfirm,
      isShown: () => this.cacheClearPopShown,
      markShown: (value) => {
        this.cacheClearPopShown = value;
      },
      timer: () => this.cacheClearPopTimer,
      setTimer: (value) => {
        this.cacheClearPopTimer = value;
      },
      prepareOpen: () => {
        this.els.cacheClearConfirmMessage.textContent = this.ui.clear_cache_confirm;
        this.els.cacheClearConfirmCancel.textContent = this.ui.cancel;
        this.els.cacheClearConfirmOk.textContent = this.ui.clear_cache;
        this.positionCacheClearConfirm();
      },
      resetClosed: () => {
        this.els.cacheClearConfirm.style.top = "";
        this.els.cacheClearConfirm.style.left = "";
        this.els.cacheClearConfirm.style.visibility = "";
      },
    });
  }

  private paintCacheSection(force = false): void {
    const inUse = this.phase === "loading" || this.refinementState === "preparing";
    if (inUse) this.cacheConfirmOpen = false;
    this.syncCacheClearPop();
    const popOpen = this.cacheConfirmOpen && this.settingsOpen;
    this.els.clearCacheBtn.classList.toggle("is-active", popOpen);
    this.els.clearCacheBtn.setAttribute("aria-expanded", popOpen ? "true" : "false");

    const bytes = this.viewerCacheBytes;
    const btn = this.els.clearCacheBtn as HTMLButtonElement;
    const disabled = inUse || this.cacheClearing || bytes === 0 || bytes === null;
    btn.disabled = disabled;
    (this.els.cacheClearConfirmOk as HTMLButtonElement).disabled = disabled;
    btn.classList.toggle("is-loading", this.cacheClearing);

    if (!force && !this.settingsOpen) return;
    const sizeEl = this.els.cacheSize;
    sizeEl.textContent =
      bytes === null ? "…" : bytes === 0 ? "0 B" : formatBytes(bytes, this.ui);
    sizeEl.classList.toggle("is-empty", bytes === 0);
    sizeEl.classList.toggle("is-loading", bytes === null);
  }

  private async refreshViewerCacheSize(): Promise<void> {
    if (this.cacheClearing) return;
    const request = ++this.cacheSizeRequest;
    try {
      const bytes = await viewerCacheSize();
      if (request !== this.cacheSizeRequest) return;
      this.viewerCacheBytes = bytes;
    } catch {
      if (request !== this.cacheSizeRequest) return;
      this.viewerCacheBytes = 0;
    }
    this.paintCacheSection();
  }

  private async performClearCache(): Promise<void> {
    if (this.cacheClearing || this.phase === "loading" || this.refinementState === "preparing") {
      this.paintCacheSection();
      return;
    }
    this.cacheClearing = true;
    this.cacheSizeRequest++;
    this.cacheConfirmOpen = false;
    this.paintCacheSection();
    try {
      const result = await clearViewerCache();
      this.viewerCacheBytes = 0;
      const message =
        result.bytes_cleared > 0
          ? this.ui.clear_cache_success.replace(
              "{size}",
              formatBytes(result.bytes_cleared, this.ui),
            )
          : this.ui.clear_cache_empty;
      this.showToast(message, result.bytes_cleared > 0 ? "success" : "default");
    } catch {
      this.showToast(this.ui.clear_cache_failed, "error");
      this.viewerCacheBytes = null;
    } finally {
      this.cacheClearing = false;
      if (this.viewerCacheBytes === null) void this.refreshViewerCacheSize();
      this.paintCacheSection();
    }
  }

  private applySceneOptions(force = false): void {
    if (this.phase !== "ready") return;
    const opts = this.sceneOptions.get();
    this.cutoutFrameGuide.scheduleUpdate();
    this.viewport.syncSceneGuides(
      { previewGrid: opts.previewGrid, showGuides: opts.showGuides },
      force,
    );
    this.viewport.syncModelAppearance(
      { preset: opts.colorPreset, opacity: opts.modelOpacity, wireframe: opts.wireframe,
        hue: opts.hue, saturation: opts.saturation, lightness: opts.lightness },
      force,
    );
  }

  private syncSceneGuidesAfterModelReady(force = true): void {
    this.sceneGuidesSyncedForReady = false;
    this.applySceneOptions(force);
    this.paintWireframeButton();
    if (this.settingsOpen) this.syncSceneSettingsUi();
    this.sceneGuidesSyncedForReady = true;
  }

  private setCutoutMode(enabled: boolean): void {
    if (this.cutoutMode === enabled) return;
    if (enabled) {
      this.cutoutPanelsSnapshot = {
        explorer: this.explorerCollapsed,
        inspector: this.inspectorCollapsed,
      };
      this.explorerCollapsed = true;
      this.inspectorCollapsed = true;
    } else {
      if (this.cutoutPanelsSnapshot) {
        this.explorerCollapsed = this.cutoutPanelsSnapshot.explorer;
        this.inspectorCollapsed = this.cutoutPanelsSnapshot.inspector;
        this.cutoutPanelsSnapshot = null;
      }
      this.cutoutSettings.close();
      this.closeCutoutFlow();
      this.cutoutFrameGuide.cancelSchedule();
      this.cutoutFrameGuide.setVisible(false);
      this.cutoutFrameGuideShown = false;
    }
    this.cutoutMode = enabled;
    if (this.cinemaMode) {
      this.clearCinemaIdleTimer();
      this.clearCinemaChromeTimer();
      this.setCinemaChromeIdle(false);
      this.viewport.setAutoRotate(!enabled && !this.cinemaRotatePaused && this.phase === "ready");
      if (!enabled) this.scheduleCinemaChromeHide();
    }
    this.paintCutoutModeUi();
    this.paint();
  }

  private toggleCutoutMode(): void {
    if (this.phase !== "ready") {
      this.showToast(this.ui.cutout_no_model);
      return;
    }
    this.setCutoutMode(!this.cutoutMode);
  }

  private paintCutoutModeUi(): void {
    const active = this.cutoutMode && this.phase === "ready";
    this.shell.classList.toggle("is-cutout-mode", active);
    this.els.toolToggleCutout.classList.toggle("is-active", active);
    this.els.cinemaCutout.classList.toggle("is-active", active);
    this.els.cinemaCutout.setAttribute("aria-pressed", String(active));
    this.els.toolToggleCutout.setAttribute("aria-pressed", String(active));
    (this.els.cinemaToggleRotate as HTMLButtonElement).disabled = active;
    (this.els.cutoutSettings as HTMLButtonElement).disabled = this.cutoutExporting;
    (this.els.cutoutRunBtn as HTMLButtonElement).disabled = this.cutoutExporting;
    (this.els.cutoutMaxEdge as HTMLSelectElement).disabled = this.cutoutExporting;
    (this.els.cutoutSupersampling as HTMLInputElement).disabled = this.cutoutExporting;
    const showFrame =
      this.cutoutUserOptions.crop === "silhouette" && !this.cutoutUserOptions.autoFit &&
      this.cutoutMode &&
      this.phase === "ready" &&
      !this.cutoutFlowOpen() &&
      !this.cutoutExporting &&
      this.viewport.animation.state.paused &&
      !this.viewport.animation.state.locked;
    if (showFrame !== this.cutoutFrameGuideShown) {
      this.cutoutFrameGuideShown = showFrame;
      this.cutoutFrameGuide.setVisible(showFrame);
    }
  }

  private onThemeResolved(): void {
    invalidateSceneThemeCache();
    this.applySceneOptions(true);
  }

  private cutoutExportOptions() {
    return {
      ...DEFAULT_CUTOUT_OPTIONS,
      ...this.cutoutUserOptions,
      background: this.cutoutUserOptions.solid ? this.cutoutUserOptions.color : null,
    };
  }

  private cutoutFlowOpen(): boolean {
    return this.cutoutPreviewOpen;
  }

  private closeCutoutFlow(): void {
    this.cutoutExportToken++;
    revokePngObjectUrl(this.cutoutPreviewUrl);
    this.cutoutPreviewUrl = null;
    this.cutoutPendingBytes = null;
    this.cutoutPreviewOpen = false;
    this.cutoutPreviewPanel.reset();
    this.paintCutoutModals();
    this.paintCutoutModeUi();
  }

  private paintCutoutModals(): void {
    const open = this.cutoutFlowOpen();
    const changed = this.els.cutoutBackdrop.classList.contains("hidden") === open;
    this.els.cutoutBackdrop.classList.toggle("hidden", !open);
    this.els.cutoutPreviewPanel.classList.toggle("hidden", !this.cutoutPreviewOpen);
    if (this.cutoutPreviewOpen && this.cutoutPreviewUrl) {
      this.cutoutPreviewPanel.show(this.cutoutPreviewUrl);
    }
    if (changed) this.syncModalFocus();
  }

  private async beginCutoutExport(quickCopy = false, batch = false): Promise<void> {
    if (this.cutoutExporting || this.cutoutPreviewOpen) return;
    if (this.phase !== "ready" || !this.activePath || (!quickCopy && !this.cutoutMode)) {
      this.showToast(this.ui.cutout_no_model);
      return;
    }
    const source = this.activePath;
    const options = this.cutoutExportOptions();
    const output = quickCopy ? "copy" : options.output;
    const token = ++this.cutoutExportToken;
    const loadToken = this.loadToken;
    const current = () => token === this.cutoutExportToken && loadToken === this.loadToken && this.phase === "ready";
    this.cutoutExporting = true;
    this.paintCutoutModeUi();
    let hideProgress = this.showToast(this.ui.cutout_exporting, undefined, true);
    try {
      if (batch) {
        const frames = await this.viewport.exportFourViews(this.sceneOptions.get(), options, async (index) => {
          if (!current()) return false;
          hideProgress = this.showToast(this.ui.cutout_batch_progress.replace("{n}", String(index + 1)), undefined, true);
          await flushUi();
          return current();
        });
        if (!current()) return;
        hideProgress = this.showToast(this.ui.cutout_batch_save, undefined, true);
        const saved = await saveCutoutBatch(source, frames);
        if (current() && saved) this.showToast(this.ui.cutout_saved.replace("{path}", saved), "success");
        return;
      }
      const render = async () => {
        await flushUi();
        if (!current()) throw new Error("cancelled");
        const bytes = await this.viewport.exportCutout(this.sceneOptions.get(), options);
        if (!current()) throw new Error("cancelled");
        return bytes;
      };
      const rendering = render();
      const copying = output === "copy" || output === "both"
        ? copyPngToClipboard(rendering).then(() => true, () => false)
        : null;
      const bytes = await rendering;
      const copied = await copying;
      if (!current()) return;
      if (copied) this.showToast(this.ui.cutout_copied, "success");
      if (output === "copy" && copied) return;
      if (output === "save" || output === "both") {
        try {
          const saved = await saveCutoutDialog(source, bytes);
          if (!current()) return;
          if (saved) this.showToast(this.ui.cutout_saved.replace("{path}", saved), "success");
          if (copied !== false) return;
        } catch (error) {
          if (!current()) return;
          this.showToast(localizeBackendLoadError(String(error), this.ui) ?? this.ui.cutout_failed, "error");
        }
      }
      // Preserve rendered bytes for a manual retry after a denied clipboard or failed save.
      if (copied === false) this.showToast(this.ui.cutout_copy_failed, "error");
      revokePngObjectUrl(this.cutoutPreviewUrl);
      this.cutoutPendingBytes = bytes;
      this.cutoutPreviewUrl = pngObjectUrl(bytes);
      this.cutoutPreviewOpen = true;
      if (this.cinemaMode) this.setCinemaChromeIdle(false);
      this.paintCutoutModals();
    } catch (err) {
      if (current()) this.handleCutoutExportError(err);
    } finally {
      hideProgress();
      this.cutoutExporting = false;
      this.paintCutoutModeUi();
    }
  }

  private handleCutoutExportError(err: unknown): void {
    if (err instanceof CutoutExportError) {
      if (err.code === "not_ready") this.showToast(this.ui.cutout_no_model);
      else if (err.code === "empty") this.showToast(this.ui.cutout_empty, "error");
      else if (err.code === "too_large") this.showToast(this.ui.cutout_too_large, "error");
      else this.showToast(this.ui.cutout_failed, "error");
    } else {
      this.showToast(this.ui.cutout_failed, "error");
    }
  }

  private async copyCutoutToClipboard(): Promise<void> {
    if (!this.cutoutPendingBytes) return;
    try {
      await copyPngToClipboard(this.cutoutPendingBytes);
      this.showToast(this.ui.cutout_copied, "success");
    } catch {
      this.showToast(this.ui.cutout_copy_failed, "error");
    }
  }

  private openMeshExport(format: "obj" | "stl"): void {
    if (this.modelExporting || this.meshExportDialog.open) return;
    if (this.phase !== "ready" || !this.activePath) {
      this.showToast(this.ui.cutout_no_model);
      return;
    }
    const source = { path: this.activePath, token: this.loadToken };
    this.pendingMeshSource = source;
    this.meshExportDialog.show(format, (scale) => {
      this.pendingMeshSource = null;
      if (this.phase !== "ready" || this.activePath !== source.path || this.loadToken !== source.token) return;
      if (scale !== null) void this.exportActiveModel(format, format === "stl" ? scale : undefined);
    });
  }

  private async exportActiveModel(format: ModelExportFormat = "glb", stlScale?: number): Promise<void> {
    if (this.modelExporting || this.meshExportDialog.open) return;
    if (this.phase !== "ready" || !this.activePath) {
      this.showToast(this.ui.cutout_no_model);
      return;
    }
    const sourcePath = this.activePath;
    const stem = sourcePath.split(/[/\\]/).pop()?.replace(/\.[^.]+$/, "") || "model";
    this.modelExporting = true;
    const progress = this.showToast(this.ui.export_model_exporting, undefined, true);
    try {
      const saved = await exportModelDialog(`${stem}.${format}`, sourcePath, format, stlScale);
      if (!saved) return;
      this.showToast(this.ui.export_model_saved.replace("{path}", saved), "success");
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      this.showToast(localizeBackendLoadError(raw, this.ui) ?? this.ui.export_model_failed, "error");
    } finally {
      this.modelExporting = false;
      progress?.();
    }
  }

  private async saveCutoutWithDialog(): Promise<void> {
    if (!this.cutoutPendingBytes || !this.activePath) return;
    const token = this.cutoutExportToken;
    try {
      const saved = await saveCutoutDialog(this.activePath, this.cutoutPendingBytes);
      if (token !== this.cutoutExportToken) return;
      if (!saved) return;
      this.showToast(this.ui.cutout_saved.replace("{path}", saved), "success");
      this.closeCutoutFlow();
    } catch (error) {
      if (token === this.cutoutExportToken) {
        this.showToast(localizeBackendLoadError(String(error), this.ui) ?? this.ui.cutout_failed, "error");
      }
    }
  }

  private resetView(): void {
    if (this.phase !== "ready") return;
    const path = this.activePath;
    const initial = path ? this.cameraByPath.get(path) : undefined;
    if (initial) {
      this.viewport.importSnapshot(initial);
    }
    this.viewport.reset();
  }

  private persistCameraForPath(path: string): void {
    const snap = this.viewport.exportSnapshot();
    if (snap) this.cameraByPath.set(path, snap);
  }

  /** Persist the framing captured after this load (used only for reset-view fallback). */
  private saveInitialCameraForPath(path: string): void {
    this.persistCameraForPath(path);
  }

  private async fitView(): Promise<void> {
    if (this.phase !== "ready") return;
    this.syncFramingInsets();
    await this.viewport.fit();
  }

  private modelPanelsVisible(): boolean {
    const hasErrorMetadata =
      this.phase === "error" &&
      this.activePath !== null &&
      this.summaryCache.has(this.activePath);
    return (
      this.phase === "ready" ||
      (this.phase === "loading" && this.activePath !== null) ||
      hasErrorMetadata ||
      (this.models.length > 0 &&
        (this.phase === "error" || (this.phase === "empty" && this.activePath === null)))
    );
  }

  private viewportFramingContext() {
    const interactive = this.phase === "ready";
    const showModelPanels = this.modelPanelsVisible();
    const hasLibrary = showModelPanels && this.models.length > 0;
    return {
      cinemaMode: this.cinemaMode,
      showDock: interactive && !this.cinemaMode,
      hasLibrary,
      explorerCollapsed: this.explorerCollapsed,
      showInspector: showModelPanels,
      inspectorCollapsed: this.inspectorCollapsed,
      showInspectorTab:
        showModelPanels &&
        this.inspectorCollapsed &&
        !this.cinemaMode &&
        !this.inspectorHiddenAfterError,
      showAxisWidget: this.phase === "ready",
    };
  }

  private syncFramingInsets(): void {
    const context = this.viewportFramingContext();
    const insets = measureViewportInsets(this.els.viewportHost, this.shell, context);
    // Use the panels' final layout boxes, independent of their entrance animation.
    let left = 12;
    let right = this.shell.clientWidth - 12;
    if (!context.cinemaMode && context.hasLibrary && !context.explorerCollapsed) {
      left = Math.max(left, this.els.explorerDrawer.offsetLeft + this.els.explorerDrawer.offsetWidth + 12);
    }
    if (!context.cinemaMode && context.showInspector && !context.inspectorCollapsed) {
      right = Math.min(right, this.els.inspector.offsetLeft - 12);
    }
    if (context.cinemaMode) right = this.els.cinemaControls.offsetLeft - 12;
    this.animationPanel.element.style.left = `${(left + right) / 2}px`;
    this.animationPanel.element.style.width = `${Math.min(360, Math.max(180, right - left))}px`;
    this.viewport.setFramingInsets(insets);
  }

  private scheduleFramingInsets(): void {
    if (this.viewportInsetsRaf) return;
    this.viewportInsetsRaf = requestAnimationFrame(() => {
      this.viewportInsetsRaf = 0;
      this.syncFramingInsets();
    });
  }

  private bindCinemaChromeIdle(): void {
    const reveal = (): void => {
      if (!this.cinemaMode) return;
      this.setCinemaChromeIdle(false);
      this.scheduleCinemaChromeHide();
    };

    window.addEventListener("mousemove", reveal, { passive: true });
    this.els.cinemaControls.addEventListener("mouseenter", reveal);
    this.els.axisWidget.addEventListener("mouseenter", reveal);
  }

  private scheduleCinemaChromeHide(): void {
    if (!this.cinemaMode || this.cutoutMode || this.cutoutPreviewOpen) return;
    if (this.cinemaChromeTimer) clearTimeout(this.cinemaChromeTimer);
    this.cinemaChromeTimer = setTimeout(() => {
      this.cinemaChromeTimer = null;
      if (this.cinemaMode) this.setCinemaChromeIdle(true);
    }, this.cinemaChromeIdleMs);
  }

  private clearCinemaChromeTimer(): void {
    if (this.cinemaChromeTimer) {
      clearTimeout(this.cinemaChromeTimer);
      this.cinemaChromeTimer = null;
    }
  }

  private setCinemaChromeIdle(idle: boolean): void {
    const on = idle && this.cinemaMode && !this.cutoutMode && !this.cutoutPreviewOpen;
    this.els.cinemaControls.classList.toggle("is-chrome-idle", on);
    this.shell.classList.toggle("is-cinema-chrome-idle", on);
    document.documentElement.classList.toggle("is-cinema-cursor-hidden", on);
    this.viewport.setCursorHidden(on);
  }

  private bindCinemaIdleResume(): void {
    const surface = this.els.viewportMain;
    surface.addEventListener("pointerdown", () => {
      if (!this.cinemaMode || this.cutoutMode || this.cinemaRotatePaused) return;
      this.clearCinemaIdleTimer();
      this.setCinemaChromeIdle(false);
      this.scheduleCinemaChromeHide();
      this.viewport.setAutoRotate(false);
      this.paintCinemaControls();
    });
    surface.addEventListener("pointerup", () => {
      if (!this.cinemaMode || this.cutoutMode || this.cinemaRotatePaused) return;
      this.scheduleCinemaIdleResume();
    });
    surface.addEventListener(
      "wheel",
      () => {
        if (!this.cinemaMode || this.cutoutMode || this.cinemaRotatePaused) return;
        this.setCinemaChromeIdle(false);
        this.scheduleCinemaChromeHide();
        this.viewport.setAutoRotate(false);
        this.paintCinemaControls();
        this.scheduleCinemaIdleResume();
      },
      { passive: true },
    );
  }

  private scheduleCinemaIdleResume(): void {
    if (!this.cinemaMode || this.cutoutMode || this.cinemaRotatePaused) return;
    if (this.cinemaIdleTimer) clearTimeout(this.cinemaIdleTimer);
    this.cinemaIdleTimer = setTimeout(() => {
      this.cinemaIdleTimer = null;
      if (!this.cinemaMode || this.cutoutMode || this.cinemaRotatePaused || this.phase !== "ready") return;
      this.resetView();
      this.viewport.setAutoRotate(true);
      this.paintCinemaControls();
    }, this.cinemaIdleMs);
  }

  private clearCinemaIdleTimer(): void {
    if (this.cinemaIdleTimer) {
      clearTimeout(this.cinemaIdleTimer);
      this.cinemaIdleTimer = null;
    }
  }

  private setCinemaMode(on: boolean): void {
    if (on && this.phase !== "ready") return;
    if (on === this.cinemaMode) return;
    this.setCutoutMode(false);
    this.cinemaMode = on;
    if (on) {
      this.cinemaRotatePaused = false;
      this.resetView();
      this.viewport.setAutoRotate(true);
      this.setCinemaChromeIdle(false);
      void customElements.whenDefined("model-viewer").then(() => {
        if (this.cinemaMode) this.scheduleCinemaChromeHide();
      });
      this.paintCinemaControls();
    } else {
      this.clearCinemaIdleTimer();
      this.clearCinemaChromeTimer();
      this.setCinemaChromeIdle(false);
      this.cinemaRotatePaused = false;
      this.viewport.setAutoRotate(false);
    }
    this.paint();
  }

  private toggleCinemaRotatePause(): void {
    if (!this.cinemaMode || this.cutoutMode) return;
    if (this.viewport.isAutoRotateActive()) {
      this.cinemaRotatePaused = true;
      this.clearCinemaIdleTimer();
      this.viewport.setAutoRotate(false);
    } else {
      this.cinemaRotatePaused = false;
      this.resetView();
      this.viewport.setAutoRotate(true);
    }
    this.paintCinemaControls();
  }

  private paintCinemaControls(): void {
    if (!this.cinemaMode) return;
    const rotating = this.viewport.isAutoRotateActive();
    const label = rotating ? this.ui.tool_pause_rotate : this.ui.tool_resume_rotate;
    const icon = rotating ? "pause" : "play_arrow";
    this.els.cinemaToggleRotate.title = label;
    this.els.cinemaToggleRotate.setAttribute("aria-label", label);
    this.els.cinemaToggleRotate.classList.toggle("is-paused", !rotating);
    this.els.cinemaToggleRotate.classList.toggle("is-active", rotating);
    const sym = this.els.cinemaToggleRotate.querySelector(".material-symbols-outlined");
    if (sym) sym.textContent = icon;
  }

  private toggleExplorerCollapsed(): void {
    if (this.cinemaMode || this.models.length === 0) return;
    this.dismissExplorerPopovers();
    this.explorerCollapsed = !this.explorerCollapsed;
    this.paint();
  }

  private toggleInspectorCollapsed(): void {
    if (this.cinemaMode) return;
    if (!this.modelPanelsVisible()) return;
    this.inspectorCollapsed = !this.inspectorCollapsed;
    if (!this.inspectorCollapsed) this.inspectorHiddenAfterError = false;
    this.paint();
  }

  private paintPanelToggles(): void {
    const collapseLabel = this.ui.collapse_panel;
    const expandLabel = this.ui.expand_panel;
    this.els.collapseExplorer.title = this.explorerCollapsed ? expandLabel : collapseLabel;
    this.els.collapseExplorer.setAttribute(
      "aria-label",
      this.explorerCollapsed ? expandLabel : collapseLabel,
    );
    this.els.collapseInspector.title = this.inspectorCollapsed ? expandLabel : collapseLabel;
    this.els.collapseInspector.setAttribute(
      "aria-label",
      this.inspectorCollapsed ? expandLabel : collapseLabel,
    );
    const expIcon = this.els.collapseExplorer.querySelector(".material-symbols-outlined");
    if (expIcon) {
      expIcon.textContent = this.explorerCollapsed ? "chevron_right" : "chevron_left";
    }
    const inspIcon = this.els.collapseInspector.querySelector(".material-symbols-outlined");
    if (inspIcon) {
      inspIcon.textContent = this.inspectorCollapsed ? "chevron_left" : "chevron_right";
    }

    const showModelPanels = this.modelPanelsVisible();
    const showLibraryToggle = showModelPanels && this.models.length > 0 && !this.cinemaMode;
    const librarySlot = this.els.toggleLibrary.parentElement;
    librarySlot?.classList.toggle("is-visible", showLibraryToggle);
    this.els.toggleLibrary.classList.toggle("is-visible", showLibraryToggle);
    this.els.toggleLibrary.classList.toggle(
      "is-active",
      showLibraryToggle && !this.explorerCollapsed,
    );
    (this.els.toggleLibrary as HTMLButtonElement).disabled = !showLibraryToggle;
    this.els.toggleLibrary.setAttribute("aria-hidden", showLibraryToggle ? "false" : "true");
    this.els.toggleLibrary.setAttribute("aria-expanded", String(!this.explorerCollapsed));
    const libraryIcon = this.els.toggleLibrary.querySelector(".material-symbols-outlined");
    if (libraryIcon) {
      libraryIcon.textContent = this.explorerCollapsed ? "chevron_right" : "side_navigation";
    }
  }

  private async pickModelOrFolder(mode: "any" | "folder" = "any"): Promise<void> {
    if (this.dialogOpen) return;
    this.dismissExplorerPopovers();
    this.dialogOpen = true;
    let path: string | null;
    let kind: PathKind;
    try {
      path = await (mode === "folder" ? openFolderDialog() : openModelDialog());
      if (!path) return;
      const request = this.openRequestToken;
      const generation = this.libraryGeneration;
      kind = mode === "folder" ? "directory" : await pathKind(path);
      if (request !== this.openRequestToken || generation !== this.libraryGeneration) return;
    } catch {
      this.showToast(this.ui.error_path_unavailable, "error");
      return;
    } finally {
      this.dialogOpen = false;
    }
    if (kind === "directory") await this.loadFolder(path);
    else if (kind === "file") await this.openPath(path, { addToList: true });
    else this.showToast(this.ui.error_path_unavailable, "error");
  }

  private async loadFolder(dir: string): Promise<void> {
    const generation = this.libraryGeneration;
    const opening = this.openRequestToken;
    try {
      const items = await listModelsInFolder(dir);
      if (generation !== this.libraryGeneration) return;
      if (items.length === 0) {
        if (this.models.length === 0 && !this.activePath) {
          this.phase = "error";
          this.status = this.ui.error_folder_empty;
          this.paint();
        } else this.showToast(this.ui.error_folder_empty);
        return;
      }
      const root = await normalizeModelPath(dir).catch(() => dir);
      if (generation !== this.libraryGeneration) return;
      const pathsBefore = new Set(this.models.map((m) => m.path));
      const previousActive = this.activePath;
      let skipped = 0;
      for (const entry of items) {
        if (!this.tryUpsertModel(entry)) skipped++;
      }
      if (skipped > 0) this.notifyLibraryLimit(skipped);
      if (skipped === items.length) return;
      this.folderPath = root;
      this.registerLibraryRoot(root);
      const firstNew = this.models.find((entry) => !pathsBefore.has(entry.path));
      if (opening !== this.openRequestToken) {
        this.paint();
        return;
      }

      if (
        previousActive &&
        this.models.some((m) => m.path === previousActive)
      ) {
        if (this.phase === "error" && items.some((m) => m.path === previousActive)) {
          await this.openPath(previousActive);
        } else {
          this.paint();
        }
        return;
      }

      const toOpen = firstNew?.path ?? items.find((item) => pathsBefore.has(item.path))?.path;
      if (toOpen && this.activePath !== toOpen) {
        await this.openPath(toOpen);
      } else {
        this.paint();
      }
    } catch (err) {
      if (generation !== this.libraryGeneration) return;
      const message = err instanceof Error ? err.message : String(err);
      if (this.activePath || this.models.length) {
        this.showToast(message, "error");
        return;
      }
      this.phase = "error";
      this.status = message;
      this.paint();
    }
  }

  private registerLibraryRoot(dir: string): void {
    const normalized = dir.replace(/\\/g, "/").replace(/\/$/, "");
    if (!this.libraryRoots.includes(normalized)) {
      this.libraryRoots.push(normalized);
    }
  }

  private async refreshFolder(dir: string): Promise<void> {
    await this.refreshLibrary([dir]);
  }

  private async refreshLibrary(roots = [...this.libraryRoots]): Promise<void> {
    if (this.libraryRefreshing) return;
    if (roots.length === 0) {
      this.showToast(this.ui.refresh_library_unavailable);
      return;
    }
    this.libraryRefreshing = true;
    const generation = this.libraryGeneration;
    const previous = new Map(this.models.map((model) => [model.path, model]));
    this.libraryMenu.hide();
    try {
      const scanned = new Map<string, ModelListEntry>();
      for (const root of roots) {
        const items = await listModelsInFolder(root);
        if (generation !== this.libraryGeneration) return;
        for (const item of items) scanned.set(item.path, item);
      }

      const removed = new Set<string>();
      let nextIndex = 0;
      let kept = 0;
      this.models = this.models.filter((m) => {
        // Opening another model while a slow network folder is scanned must
        // not remove that new entry using an older directory snapshot.
        if (previous.get(m.path) !== m || scanned.has(m.path) ||
            !roots.some((r) => isPathUnderDir(m.path, r))) {
          kept++;
          return true;
        }
        if (m.path === this.activePath) nextIndex = kept;
        removed.add(m.path);
        this.summaryCache.delete(m.path);
        this.cameraByPath.delete(m.path);
        return false;
      });

      let skipped = 0;
      for (const entry of scanned.values()) {
        if (!this.tryUpsertModel(entry)) skipped++;
      }
      if (skipped > 0) this.notifyLibraryLimit(skipped);
      if (removed.size) this.recentModels = this.recentModels.filter((path) => !removed.has(path));
      if (this.activePath && removed.has(this.activePath)) {
        this.selectAfterRemoval(nextIndex);
        return;
      }
      this.paint();
    } catch (err) {
      if (generation === this.libraryGeneration) this.showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      this.libraryRefreshing = false;
    }
  }

  private selectAfterRemoval(index: number): void {
    if (this.models.length === 0) {
      this.unloadScene();
      return;
    }

    this.activePath = null;
    this.summary = null;
    this.viewport.clear();

    const next = this.models[Math.min(index, this.models.length - 1)]!;
    void this.openPath(next.path);
  }

  private toggleFolderCollapsed(folderKey: string): void {
    if (this.collapsedFolders.has(folderKey)) {
      this.collapsedFolders.delete(folderKey);
    } else {
      this.collapsedFolders.add(folderKey);
    }

    const folder = this.els.sidebarBody.querySelector<HTMLElement>(
      `.lib-folder[data-folder-key="${CSS.escape(folderKey)}"]`,
    );
    if (!folder) {
      this.paintSidebar();
      return;
    }

    const collapsed = this.collapsedFolders.has(folderKey);
    folder.classList.toggle("is-collapsed", collapsed);
    const toggle = folder.querySelector<HTMLElement>("[data-action=toggle-folder]");
    toggle?.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }

  /** Add or update a library entry. Returns false when the list is full and this is a new path. */
  private tryUpsertModel(entry: ModelListEntry): boolean {
    const i = this.models.findIndex((m) => m.path === entry.path);
    if (i >= 0) {
      this.models[i] = entry;
      return true;
    }
    if (this.models.length >= MAX_LIBRARY_MODELS) return false;
    this.models.push(entry);
    return true;
  }

  private notifyLibraryLimit(skipped: number): void {
    if (skipped <= 0) return;
    const message = formatLibraryLimit(
      this.ui.library_limit,
      MAX_LIBRARY_MODELS,
      skipped,
      this.ui.locale,
    );
    this.showToast(message);
  }

  private dismissError(): void {
    if (this.phase !== "error") return;
    this.cancelModelPreparation();
    this.loadFailure = null;
    this.status = "";
    this.activePath = null;
    this.summary = null;
    this.inspectorCollapsed = true;
    this.inspectorHiddenAfterError = true;
    this.viewport.clear();
    this.phase = "empty";
    this.paint();
  }

  private showToast(message: string, tone: "default" | "success" | "error" = "default", persistent = false): () => void {
    const el = this.els.toast;
    const icon = tone === "success" ? "check_circle" : tone === "error" ? "error_outline" : "info";
    el.classList.remove("is-success", "is-error");
    if (tone === "success") el.classList.add("is-success");
    if (tone === "error") el.classList.add("is-error");
    this.els.toastIcon.textContent = icon;
    this.els.toastText.textContent = message;
    el.classList.add("is-visible");
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = null;
    const hide = () => {
      el.classList.remove("is-visible");
      this.toastTimer = null;
    };
    if (!persistent) this.toastTimer = setTimeout(hide, 4500);
    return () => { if (this.els.toastText.textContent === message && !this.toastTimer) hide(); };
  }

  private modelFileSizeForPath(path: string): number {
    if (this.summary?.path === path) return this.summary.file_size;
    const cached = this.summaryCache.get(path);
    if (cached) return cached.file_size;
    return this.models.find((m) => m.path === path)?.file_size ?? 0;
  }

  private largeModelLoadHint(path: string): string | null {
    const size = this.modelFileSizeForPath(path);
    if (size < LARGE_MODEL_HINT_BYTES) return null;
    return this.ui.error_large_model_hint.replace("{size}", formatBytes(size, this.ui));
  }

  private clearUpdateStatusTimer(): void {
    if (this.updateStatusTimer) {
      clearTimeout(this.updateStatusTimer);
      this.updateStatusTimer = null;
    }
  }

  private scheduleUpdateStatusClear(): void {
    this.clearUpdateStatusTimer();
    this.updateStatusTimer = setTimeout(() => {
      this.updateStatusTimer = null;
      if (this.updateState === "checking" || this.updateDownloadState === "downloading") return;
      if (this.updateBannerVisible) return;
      this.updateState = "idle";
      this.updateResult = null;
      this.cachedLatestVersion = null;
      this.paintAboutSection();
    }, 60_000);
  }

  private latestUpdateVersion(): string {
    return this.updateResult?.latest_version ?? this.cachedLatestVersion ?? "";
  }

  private formatUpdateDownloadProgress(): string {
    const pct = this.updateDownloadPercent;
    if (this.updateDownloadTotalBytes > 0) {
      return `${formatBytes(this.updateDownloadedBytes, this.ui)} / ${formatBytes(this.updateDownloadTotalBytes, this.ui)} (${pct}%)`;
    }
    if (this.updateDownloadedBytes > 0) {
      return `${formatBytes(this.updateDownloadedBytes, this.ui)} (${pct}%)`;
    }
    return this.ui.update_downloading.replace("{percent}", String(pct));
  }

  private formatVersionLine(): string {
    const info = this.appMeta();
    const version = info.version ? `v${info.version}` : "…";
    const date = formatAppDate(info.build_date, this.ui.locale);
    return date ? `${version} · ${date}` : version;
  }

  private paintAboutSection(): void {
    const info = this.appMeta();
    this.els.aboutName.textContent = this.ui.app_name;
    this.els.aboutTagline.textContent = this.ui.tagline;
    this.els.aboutDesc.textContent = this.ui.about_description;
    this.els.aboutVersion.textContent = this.formatVersionLine();
    this.els.aboutMeta.textContent = `${info.copyright} · ${info.license}`;

    const checkBtn = this.els.checkUpdatesBtn as HTMLButtonElement | null;
    const checkIcon = this.els.checkUpdatesIcon;
    const checkLabel = this.els.checkUpdatesLabel;
    const downloadBtn = this.els.downloadUpdateBtn as HTMLButtonElement | null;
    const hintEl = this.els.updateStatus;
    const hintIcon = this.els.updateStatusIcon;
    const hintText = this.els.updateStatusText;
    if (!checkBtn || !checkIcon || !checkLabel || !downloadBtn || !hintEl || !hintIcon || !hintText) {
      return;
    }

    const checking = this.updateState === "checking";
    const downloading = this.updateDownloadState === "downloading";
    checkLabel.textContent = checking ? this.ui.update_checking : this.ui.check_for_updates;
    checkIcon.classList.toggle("hidden", checking);
    checkBtn.disabled = checking || downloading;
    checkBtn.classList.toggle("is-loading", checking);
    downloadBtn.classList.toggle("hidden", this.updateState !== "available");
    downloadBtn.disabled = downloading;

    const showHint =
      this.updateState === "uptodate" ||
      this.updateState === "available" ||
      this.updateState === "error";
    hintEl.classList.toggle("hidden", !showHint);
    hintEl.classList.remove("is-success", "is-info", "is-error");
    if (!showHint) {
      hintIcon.textContent = "";
      hintText.textContent = "";
      return;
    }

    switch (this.updateState) {
      case "uptodate":
        hintEl.classList.add("is-success");
        hintIcon.textContent = "check_circle";
        hintText.textContent = this.ui.update_up_to_date;
        break;
      case "available":
        hintEl.classList.add("is-info");
        hintIcon.textContent = downloading ? "download" : "system_update";
        hintText.textContent = downloading
          ? this.formatUpdateDownloadProgress()
          : this.ui.update_available.replace("{version}", this.latestUpdateVersion());
        break;
      case "error":
        hintEl.classList.add("is-error");
        hintIcon.textContent = "error_outline";
        hintText.textContent = this.ui.update_check_failed;
        break;
      default:
        hintIcon.textContent = "";
        hintText.textContent = "";
        break;
    }
  }

  private async checkForUpdatesOnStartup(): Promise<void> {
    if (!this.updatePreferences.get().autoCheckOnStartup) return;
    await delay(UPDATE_STARTUP_CHECK_DELAY_MS);
    await this.waitUntilStartupReady();
    await flushUi();
    await this.handleCheckUpdates(false, { silent: true, fromStartup: true });
  }

  private waitUntilStartupReady(): Promise<void> {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (this.phase !== "loading" || Date.now() - started >= UPDATE_STARTUP_SETTLE_TIMEOUT_MS) {
          resolve();
          return;
        }
        setTimeout(tick, UPDATE_STARTUP_SETTLE_POLL_MS);
      };
      tick();
    });
  }

  private maybeShowStartupUpdateBanner(): void {
    if (this.phase === "loading") {
      this.pendingStartupUpdateBanner = true;
      return;
    }
    this.pendingStartupUpdateBanner = false;
    this.showUpdateBannerIfNeeded();
  }

  private showUpdateBannerIfNeeded(): void {
    const version = this.latestUpdateVersion();
    if (!version || this.updateState !== "available") {
      this.updateBannerVisible = false;
      this.paintUpdateBanner();
      return;
    }
    let dismissed: string | null = null;
    try { dismissed = localStorage.getItem(DISMISSED_UPDATE_KEY); } catch { /* Session only. */ }
    this.updateBannerVisible = dismissed !== version;
    this.paintUpdateBanner();
  }

  private paintUpdateBanner(): void {
    const banner = this.els.updateBanner;
    const title = this.els.updateBannerTitle;
    const body = this.els.updateBannerBody;
    const progress = this.els.updateDownloadProgress;
    const progressBar = this.els.updateDownloadProgressBar;
    if (!banner || !title || !body || !progress || !progressBar) return;

    const version = this.latestUpdateVersion();
    const downloading = this.updateDownloadState === "downloading";
    banner.classList.toggle("hidden", !this.updateBannerVisible);
    banner.classList.toggle("is-downloading", downloading);
    title.textContent = this.ui.update_banner_title.replace("{version}", version);
    body.textContent = downloading
      ? this.formatUpdateDownloadProgress()
      : this.ui.update_banner_body;
    progress.classList.toggle("hidden", !downloading);
    progressBar.style.width = `${this.updateDownloadPercent}%`;

    for (const el of this.shell.querySelectorAll<HTMLButtonElement>('[data-action="download-update-in-app"]')) {
      el.disabled = downloading;
    }
    if (this.els.updateBannerDismissBtn) {
      (this.els.updateBannerDismissBtn as HTMLButtonElement).disabled = downloading;
    }
  }

  private dismissUpdateBanner(): void {
    const version = this.latestUpdateVersion();
    try { if (version) localStorage.setItem(DISMISSED_UPDATE_KEY, version); } catch { /* Session only. */ }
    this.updateBannerVisible = false;
    this.paintUpdateBanner();
  }

  private async openUpdateInBrowser(): Promise<void> {
    const url = this.updateResult?.release_page ?? this.updateResult?.download_url ?? this.appMeta().releases_url;
    await this.openExternal(url);
  }

  private async downloadUpdateInApp(): Promise<void> {
    if (this.updateDownloadState === "downloading") return;

    const url = this.updateResult?.download_url;
    if (!url) {
      await this.openUpdateInBrowser();
      return;
    }

    this.updateDownloadState = "downloading";
    this.updateDownloadPercent = 0;
    this.updateDownloadedBytes = 0;
    this.updateDownloadTotalBytes = 0;
    this.updateBannerVisible = true;
    this.clearUpdateStatusTimer();
    this.paintUpdateBanner();
    this.paintAboutSection();

    let unlisten: (() => void) | undefined;
    try {
      unlisten = await onUpdateDownloadProgress((progress) => {
        this.updateDownloadPercent = progress.percent;
        this.updateDownloadedBytes = progress.downloaded;
        this.updateDownloadTotalBytes = progress.total;
        this.paintUpdateBanner();
        this.paintAboutSection();
      });
      const path = await downloadUpdate(url);
      await installDownloadedUpdate(path);
      this.showToast(this.ui.update_download_complete, "success");
      this.dismissUpdateBanner();
    } catch {
      this.showToast(this.ui.update_download_failed, "error");
      await this.openUpdateInBrowser();
    } finally {
      unlisten?.();
      this.updateDownloadState = "idle";
      this.paintUpdateBanner();
      this.paintAboutSection();
      if (this.updateState === "available") {
        this.scheduleUpdateStatusClear();
      }
    }
  }

  private async handleCheckUpdates(
    fromMenu: boolean,
    options: { silent?: boolean; fromStartup?: boolean } = {},
  ): Promise<void> {
    const silent = options.silent ?? false;
    const fromStartup = options.fromStartup ?? false;
    if (this.updateState === "checking" || this.updateDownloadState === "downloading") return;
    this.clearUpdateStatusTimer();
    this.updateState = "checking";
    this.paintAboutSection();
    try {
      const result = await checkForUpdates();
      this.updateResult = result;
      if (result.latest_version) {
        this.cachedLatestVersion = result.latest_version;
      }
      this.updateState = result.update_available ? "available" : "uptodate";
      if (fromMenu) {
        this.showToast(
          result.update_available
            ? this.ui.update_available.replace("{version}", result.latest_version ?? "")
            : this.ui.update_up_to_date,
        );
      }
      if (!result.update_available) {
        this.pendingStartupUpdateBanner = this.updateBannerVisible = false;
        this.paintUpdateBanner();
      } else {
        if (fromStartup) this.maybeShowStartupUpdateBanner();
        else this.showUpdateBannerIfNeeded();
      }
    } catch {
      this.updateState = "error";
      if (!silent) this.showToast(this.ui.update_check_failed);
    } finally {
      this.paintAboutSection();
      if (
        this.updateState === "uptodate" ||
        this.updateState === "available" ||
        this.updateState === "error"
      ) {
        this.scheduleUpdateStatusClear();
      }
    }
  }

  private async openExternal(url: string | null | undefined): Promise<void> {
    if (!url) {
      this.showToast(this.ui.open_link_failed);
      return;
    }
    try {
      await openExternalUrl(url);
    } catch {
      this.showToast(this.ui.open_link_failed);
    }
  }

  private openRepository(): Promise<void> {
    const info = this.appMeta();
    return this.openExternal(info.repository || info.homepage);
  }

  private openReleaseNotes(): Promise<void> {
    return this.openExternal(this.appMeta().releases_url);
  }

  private openIssueTracker(): Promise<void> {
    return this.openExternal(this.appMeta().issues_url);
  }

  private openLicense(): Promise<void> {
    const repo = this.appMeta().repository;
    return this.openExternal(repo ? `${repo}/blob/main/LICENSE` : null);
  }

  private modelEntryFromPath(path: string): ModelListEntry | null {
    const ext = modelExtension(path);
    if (!isModelPath(path)) return null;
    const name = path.split(/[/\\]/).pop() ?? "model";
    const existing = this.models.find((m) => m.path === path);
    return {
      path,
      name,
      format: ext,
      file_size: existing?.file_size ?? 0,
    };
  }

  /** Finder selections and drops share the same ordering, deduplication
   * and cancellation rules. Only the first accepted model needs decoding. */
  private async openDroppedPaths(paths: string[]): Promise<void> {
    const generation = this.libraryGeneration;
    const request = ++this.openRequestToken;
    const current = () => generation === this.libraryGeneration && request === this.openRequestToken;
    const entries = new Map<string, ModelListEntry>();
    const roots = new Set<string>();
    let problem = this.ui.error_unknown_file_type;
    for (const input of new Set(paths)) {
      if (!current()) return;
      try {
        const path = await normalizeModelPath(input);
        if (!current()) return;
        const kind = await pathKind(path);
        if (!current()) return;
        if (kind === "directory") {
          const items = await listModelsInFolder(path);
          if (!current()) return;
          if (items.length) roots.add(path);
          else problem = this.ui.error_folder_empty;
          for (const item of items) entries.set(item.path, item);
        } else if (kind === "file") {
          const entry = this.modelEntryFromPath(path);
          if (entry) {
            if (!entries.has(path)) entries.set(path, entry);
          } else problem = unsupportedModelMessage(modelExtension(path), this.ui);
        } else problem = this.ui.error_path_unavailable;
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
    }
    if (!current()) return;
    if (!entries.size) {
      this.showToast(problem, "error");
      return;
    }
    this.dismissExplorerPopovers();
    let first: string | undefined;
    let skipped = 0;
    for (const entry of entries.values()) {
      if (this.tryUpsertModel(entry)) first ??= entry.path;
      else skipped++;
    }
    if (skipped) this.notifyLibraryLimit(skipped);
    if (!first) return;
    for (const root of roots) {
      if (this.models.some((entry) => isPathUnderDir(entry.path, root))) this.registerLibraryRoot(root);
    }
    this.librarySearch.value = "";
    this.recentOnly = false;
    this.paintSidebar();
    await this.openPath(first);
  }

  private async openPath(path: string, opts?: { addToList?: boolean }): Promise<void> {
    const opening = ++this.openRequestToken;
    if (opts?.addToList) {
      try {
        path = await normalizeModelPath(path);
      } catch {
        /* keep original */
      }
      if (opening !== this.openRequestToken) return;
    } else if (!this.models.some((entry) => entry.path === path)) {
      // A row can disappear during its removal animation or a folder refresh.
      return;
    }

    const ext = modelExtension(path);
    if (!isModelPath(path)) {
      this.showToast(unsupportedModelMessage(ext, this.ui), "error");
      return;
    }

    if (opts?.addToList) {
      const entry = this.modelEntryFromPath(path);
      if (entry && !this.tryUpsertModel(entry)) {
        this.notifyLibraryLimit(1);
        return;
      }
    }

    if (this.activePath === path && this.phase === "ready" && this.refinementState !== "stopped" && this.refinementState !== "failed") {
      return;
    }

    const prevPath = this.activePath;
    if (prevPath && prevPath !== path && this.phase === "ready") {
      this.persistCameraForPath(prevPath);
    }

    this.cancelModelPreparation();
    const token = ++this.loadToken;
    const accessRequestId = crypto.randomUUID();
    this.activeLoadRequest = accessRequestId;
    this.summaryCache.delete(path);
    this.loadFailure = null;
    this.inspectorHiddenAfterError = false;
    this.activePath = path;
    this.phase = "loading";
    this.loadPercent = 0;
    this.parseProgress = 0;
    this.packProgress = 0;
    this.loadingExpectsPreview = false;
    this.loadingStage = "parse";
    this.status = "";
    this.paint();

    await flushUi();
    if (token !== this.loadToken) return;

    let viewerPath: string | null = null;
    let prepared: PreparedViewerModel | null = null;
    try {
      // Refresh the size before preparation, even when the inspector is delayed.
      let fileSize = 0;
      try {
        fileSize = await modelFileSize(path);
      } catch {
        fileSize = this.modelFileSizeForPath(path);
      }
      if (token !== this.loadToken) return;
      const entry = this.models.find((model) => model.path === path);
      if (entry && fileSize > 0) entry.file_size = fileSize;
      this.loadingExpectsPreview = fileSize >= PREVIEW_OPTIMIZE_BYTES;

      this.loadingStage = !this.loadingExpectsPreview ? "parse" : "pack";
      this.parseProgress = 0;
      this.packProgress = 0;
      this.syncLoadingProgress();

      if (this.cinemaMode) {
        this.viewport.setAutoRotate(false);
        this.paintCinemaControls();
      }

      this.loadingStage = "pack";
      prepared = await prepareViewerModel(path, accessRequestId);
      if (token !== this.loadToken) return;
      viewerPath = prepared.path;

      const summaryPromise = loadModel(path, accessRequestId, true).then((summary) => {
        if (token !== this.loadToken) return summary;
        this.summaryCache.set(path, summary);
        this.parseProgress = 100;
        if (token === this.loadToken && this.phase === "loading") {
          this.syncLoadingProgress();
        }
        if (this.phase === "ready") {
          this.summary = summary;
          const listed = this.models.find((model) => model.path === path);
          if (listed && listed.file_size !== summary.file_size) {
            listed.file_size = summary.file_size;
            this.paintSidebar();
          }
          delete this.els.inspectorBody.dataset.contentKey;
          this.paintInspector();
        }
        return summary;
      });
      // Metadata is supplementary; it must not delay an already usable preview.
      void summaryPromise.catch(() => {});

      this.packProgress = 100;
      this.syncLoadingProgress();

      this.loadingStage = "render";
      const assetUrl = convertFileSrc(viewerPath, "asset");
      this.loadPercent = 92;
      this.paintOverlay();

      this.syncFramingInsets();
      await this.viewport.load(assetUrl, this.ui.error_viewer_load);

      if (token !== this.loadToken) return;
      if (
        this.models.length === 0 ||
        this.activePath !== path ||
        !this.models.some((m) => m.path === path)
      ) {
        if (token === this.loadToken && this.phase === "loading") {
          this.phase = this.models.length === 0 ? "empty" : "ready";
        }
        return;
      }

      // Finish the current panel before replacing its summary or changing phase.
      this.loadPercent = 100;
      this.paintOverlay();
      this.summary = this.summaryCache.get(path) ?? null;
      const listed = this.models.find((model) => model.path === path);
      if (listed && this.summary) listed.file_size = this.summary.file_size;
      this.recentModels = updateRecent(this.recentModels, path);
      this.saveInitialCameraForPath(path);
      this.phase = "ready";
      this.preparedLevel = prepared.level;
      this.refinementNext = prepared.next_level;
      this.syncSceneGuidesAfterModelReady();
      if (this.cinemaMode && !this.cinemaRotatePaused) {
        this.resetView();
        this.viewport.setAutoRotate(true);
      }
      this.viewport.focus();
      this.paintCinemaControls();
      this.paint();
      if (prepared.next_level) void this.refineModel(path, accessRequestId, token);
    } catch (err) {
      if (token !== this.loadToken) return;
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.startsWith("MODEL_ASSETS_ACCESS_")) this.summaryCache.delete(path);
      this.loadFailure = {
        path,
        viewerPath,
        raw,
      };
      this.phase = "error";
      this.status = resolveLoadFailureMessage(
        this.ui,
        path,
        err,
        viewerPath,
        (p) => this.modelFileSizeForPath(p),
      );
      const largeHint = this.largeModelLoadHint(path);
      if (largeHint && !this.loadingExpectsPreview) this.showToast(largeHint, "error");
      this.summary = null;
      this.viewport.clear();
      if (this.cinemaMode) {
        this.setCinemaMode(false);
        return;
      }
    }
    this.paint();
  }

  private cancelModelPreparation(keepPreview = false): void {
    if (!keepPreview) {
      this.openRequestToken++;
      this.preparedLevel = null;
      this.refinementNext = null;
      this.refinementState = "idle";
      this.refinementPercent = 0;
    }
    const request = this.activeLoadRequest;
    this.activeLoadRequest = null;
    this.viewport.cancelRefinement();
    if (request) void cancelViewerPreparation(request).catch(() => {});
  }

  private stopRefinement(): void {
    if (this.refinementState !== "preparing") return;
    this.cancelModelPreparation(true);
    this.refinementState = "stopped";
    this.paintRefinement();
  }

  private handleModelProgress(kind: "parse" | "pack", progress: ModelLoadProgress): void {
    if (!this.activeLoadRequest || progress.request_id !== this.activeLoadRequest) return;
    const percent = Math.max(0, Math.min(100, progress.percent));
    if (!Number.isFinite(percent)) return;
    if (kind === "pack" && this.phase === "ready" && this.refinementState === "preparing") {
      if (this.refinementPercent === percent) return;
      this.refinementPercent = percent;
      this.paintRefinement();
    } else if (this.phase === "loading") {
      if (kind === "parse") this.parseProgress = percent;
      else this.packProgress = percent;
      this.syncLoadingProgress();
    }
  }

  private async refineModel(path: string, request: string, token: number): Promise<void> {
    const current = () => token === this.loadToken && request === this.activeLoadRequest && path === this.activePath;
    this.refinementState = "preparing";
    try {
      while (this.refinementNext && current()) {
        this.refinementPercent = 0;
        this.paintRefinement();
        // Model export can run the converter too. Avoid starting another heavy job
        // while it or high-resolution capture is already working.
        while (current() && (this.modelExporting || this.cutoutExporting)) await delay(50);
        if (!current()) return;
        const prepared = await prepareViewerModel(path, request, this.refinementNext);
        if (!current()) return;
        const swapped = await this.viewport.refine(convertFileSrc(prepared.path, "asset"), this.ui.error_viewer_load);
        if (!current() || !swapped) return;
        this.preparedLevel = prepared.level;
        this.refinementNext = prepared.next_level;
        // The hidden viewer already received these options. Only changes made
        // while its animation was settling need another material update.
        this.syncSceneGuidesAfterModelReady(false);
        this.cutoutFrameGuide.scheduleUpdate(0);
        this.paintCutoutModeUi();
      }
      if (current()) this.refinementState = "idle";
    } catch (err) {
      if (current()) {
        this.refinementState = "failed";
        const raw = err instanceof Error ? err.message : String(err);
        this.showToast(localizeBackendLoadError(raw, this.ui) ?? this.ui.model_detail_failed, "error");
      }
    } finally {
      if (current()) this.paintRefinement();
    }
  }

  private paintRefinement(): void {
    this.paintCacheSection();
    const visible = this.phase === "ready" && this.preparedLevel !== null && this.preparedLevel !== "original";
    this.els.refinement.classList.toggle("hidden", !visible);
    this.els.refinement.style.display = visible ? "flex" : "none";
    if (!visible) return;
    const level = this.preparedLevel === "structure" ? this.ui.loading_structure_preview
      : this.preparedLevel === "preview" ? this.ui.model_preview_ready : this.ui.model_detail_ready;
    const pending = this.refinementNext === "preview" ? this.ui.loading_model_preview : this.ui.loading_model_details;
    const progress = this.refinementPercent > 0 && this.refinementPercent < 100
      ? ` ${Math.floor(this.refinementPercent)}%` : "";
    const status = this.refinementState === "preparing" ? pending + progress
      : this.refinementState === "stopped" ? this.ui.model_preview_stopped
      : this.refinementState === "failed" ? this.ui.model_detail_failed : "";
    this.els.refinementLabel.textContent = [level, status].filter(Boolean).join(" · ");
    this.els.refinementStop.textContent = this.ui.stop_refinement;
    this.els.refinementStop.classList.toggle("hidden", this.refinementState !== "preparing");
    this.els.refinementStop.style.display = this.refinementState === "preparing" ? "" : "none";
  }

  private paintWireframeButton(): void {
    const button = this.els.toolWireframe;
    const limited = this.wireframeLimited();
    const enabled = this.sceneOptions.get().wireframe && !limited;
    button.classList.toggle("is-active", enabled);
    button.setAttribute("aria-pressed", String(enabled));
    button.toggleAttribute("disabled", limited);
    button.title = limited ? this.ui.wireframe_limit : this.ui.scene_wireframe;
  }

  private get showWelcome(): boolean {
    return this.phase === "empty" && this.models.length === 0;
  }

  private paint(): void {
    if (this.pendingMeshSource && (this.phase !== "ready" || this.activePath !== this.pendingMeshSource.path || this.loadToken !== this.pendingMeshSource.token)) {
      this.meshExportDialog.close();
      this.pendingMeshSource = null;
    }
    this.animationPanel.setReady(this.phase === "ready");
    this.paintRefinement();
    const interactive = this.phase === "ready";
    const welcome = this.showWelcome;
    // Capture the visible prism before paintOverlay replaces the welcome content.
    const prism = this.phase === "loading" && this.shell.classList.contains("is-welcome") &&
      !this.settingsOpen && !this.reducedMotion.matches
      ? this.els.overlay.querySelector(".empty-mark")?.getBoundingClientRect()
      : null;
    const overlayVisible = this.phase === "loading" || this.phase === "error" || welcome;
    const switching = this.phase === "loading" && this.summary !== null;

    this.els.settingsBackdrop.classList.toggle("hidden", !this.settingsOpen);
    if (this.settingsOpen) {
      if (!this.cacheSizeFetchedForSettings) {
        this.cacheSizeFetchedForSettings = true;
        void this.refreshViewerCacheSize();
      }
      this.paintAboutSection();
      this.paintShortcutsSection();
      this.paintSceneSettings();
      this.paintUpdateSettings();
      this.paintCacheSection();
    } else {
      this.paintCacheSection(true);
    }
    this.syncLibraryClearPop();
    this.els.clearLibrary.classList.toggle("is-active", this.clearConfirmOpen);
    this.els.viewportMain.classList.toggle("is-interactive", interactive);
    const modelPreview =
      this.phase === "ready" || (this.phase === "loading" && this.activePath !== null);
    this.shell.classList.toggle("is-model-preview", modelPreview);
    this.shell.classList.remove("is-starting");
    this.shell.classList.toggle("is-welcome", welcome);
    if (this.phase === "ready") {
      if (!this.sceneGuidesSyncedForReady) {
        this.applySceneOptions();
        this.sceneGuidesSyncedForReady = true;
      }
    } else {
      this.sceneGuidesSyncedForReady = false;
    }
    this.viewport.setPresentationMode(this.phase === "ready");
    if (this.phase !== "ready" && this.cutoutPreviewOpen && !this.cutoutMode) this.closeCutoutFlow();
    if (this.phase !== "ready" && this.cutoutMode) this.setCutoutMode(false);
    else this.paintCutoutModeUi();
    this.setGridParallaxDormant?.(!welcome || this.settingsOpen);
    this.els.overlay.classList.toggle("is-visible", overlayVisible);
    this.els.overlay.classList.toggle("is-empty", welcome);
    this.els.overlay.classList.toggle("is-loading", this.phase === "loading");
    this.els.overlay.classList.toggle("is-switching", switching);
    this.els.overlay.classList.toggle("is-error", this.phase === "error");
    const showModelPanels = this.modelPanelsVisible();
    const hasLibrary = showModelPanels && this.models.length > 0;

    this.shell.classList.toggle("is-cinema", this.cinemaMode);
    this.shell.classList.toggle("is-explorer-collapsed", this.explorerCollapsed);
    this.shell.classList.toggle("is-inspector-collapsed", this.inspectorCollapsed);

    this.els.explorerDrawer.classList.toggle("is-visible", hasLibrary);
    this.els.explorerDrawer.classList.toggle("is-collapsed", this.explorerCollapsed);
    this.els.explorerDrawer.classList.toggle("is-clear-pop-open", this.libraryClearPopShown);
    const showInspector = showModelPanels && !this.inspectorHiddenAfterError;
    this.els.inspector.classList.toggle("is-visible", showInspector);
    this.els.inspector.classList.toggle("is-collapsed", this.inspectorCollapsed);

    this.els.viewportDock.classList.toggle("is-visible", interactive && !this.cinemaMode);
    this.axisWidget.setActive(this.phase === "ready");
    this.els.toolCinema.classList.toggle("is-active", this.cinemaMode);
    const sceneOpts = this.sceneOptions.get();
    this.paintWireframeButton();
    this.els.toolPreviewGrid.classList.toggle("is-active", sceneOpts.previewGrid);
    this.els.toolSceneGuides.classList.toggle("is-active", sceneOpts.showGuides);
    const showInspectorTab =
      showModelPanels &&
      this.inspectorCollapsed &&
      !this.cinemaMode &&
      !this.inspectorHiddenAfterError;
    this.els.expandInspector.classList.toggle("is-visible", showInspectorTab);
    this.paintPanelToggles();
    if (this.cinemaMode) this.paintCinemaControls();

    this.paintSidebar();
    this.paintOverlay();
    this.paintInspector();
    if (prism) dockPrism(this.els.brandMark, prism);
    this.scheduleFramingInsets();
    if (this.pendingStartupUpdateBanner && this.phase !== "loading") {
      this.pendingStartupUpdateBanner = false;
      this.showUpdateBannerIfNeeded();
    }
  }

  private paintInspector(): void {
    const body = this.els.inspectorBody;
    const loading = this.phase === "loading" && this.activePath !== null;
    const ready = this.phase === "ready" && this.summary !== null;
    const failedSummary =
      this.phase === "error" && this.activePath
        ? this.summaryCache.get(this.activePath)
        : undefined;
    const titleEntry = this.activePath
      ? this.models.find((m) => m.path === this.activePath)
      : undefined;
    const contentKey = loading
      ? `loading:${this.activePath}:${this.ui.locale}`
      : ready
        ? `model:${this.summary!.path}:${this.ui.locale}`
        : failedSummary
          ? `error:${failedSummary.path}:${this.ui.locale}`
          : "idle";

    this.els.inspectorTitle.textContent =
      titleEntry?.name ?? failedSummary?.name ?? this.summary?.name ?? "—";
    body.classList.toggle("is-loading", loading);
    body.classList.toggle("is-placeholder", !loading && !ready && !failedSummary);
    if (body.dataset.contentKey === contentKey) return;

    body.dataset.contentKey = contentKey;
    body.innerHTML = loading
      ? this.inspectorSkeletonHtml(this.ui)
      : ready
        ? this.inspectorHtml(this.ui, this.summary!)
        : failedSummary
          ? this.inspectorHtml(this.ui, failedSummary)
          : "";
  }

  private inspectorSkeletonHtml(ui: UiBundle): string {
    const line = (w: string) => `<div class="skeleton-line ${w}"></div>`;
    const kv = () => `
      <div class="skeleton-kv">
        ${line("w-40")}
        ${line("w-24")}
      </div>`;

    return `
      <div class="detail-skeleton" aria-busy="true" aria-label="${escapeAttr(ui.loading)}">
        ${line("w-56")}
        <div class="skeleton-group">${kv()}${kv()}${kv()}${kv()}</div>
        <div class="detail-divider"></div>
        <div class="skeleton-block-title">${line("w-28")}</div>
        <div class="skeleton-group">${kv()}${kv()}${kv()}</div>
        <div class="detail-divider"></div>
        <div class="skeleton-block-title">${line("w-20")}</div>
        <div class="skeleton-mat">${line("w-full")}</div>
        <div class="skeleton-mat">${line("w-full")}</div>
      </div>`;
  }

  private removeModel(path: string): void {
    if (this.sidebarItemAnimating) return;
    void this.removeModelAnimated(path);
  }

  private findModelRow(path: string): HTMLElement | null {
    return (
      this.els.sidebarBody.querySelector<HTMLElement>(
        `[data-action=remove-model][data-model-path="${CSS.escape(path)}"]`,
      )?.closest(".model-row") ?? null
    );
  }

  private animateListItemOut(el: HTMLElement): Promise<void> {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return Promise.resolve();
    }

    const height = el.getBoundingClientRect().height;
    el.style.overflow = "hidden";
    el.style.maxHeight = `${height}px`;

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        el.removeEventListener("transitionend", onTransitionEnd);
        resolve();
      };

      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== el || event.propertyName !== "max-height") return;
        finish();
      };

      el.addEventListener("transitionend", onTransitionEnd);
      window.setTimeout(finish, 420);

      requestAnimationFrame(() => {
        el.classList.add("is-removing");
      });
    });
  }

  private async removeModelAnimated(path: string): Promise<void> {
    const index = this.models.findIndex((m) => m.path === path);
    if (index < 0) return;

    const generation = this.libraryGeneration;
    const row = this.findModelRow(path);

    this.sidebarItemAnimating = true;
    try {
      if (row) {
        await this.animateListItemOut(row);
        row.remove();
      }

      const currentIndex = this.models.findIndex((m) => m.path === path);
      if (currentIndex < 0 || generation !== this.libraryGeneration) return;
      this.libraryGeneration++;
      this.models.splice(currentIndex, 1);
      this.recentModels = this.recentModels.filter((item) => item !== path);
      this.summaryCache.delete(path);
      this.cameraByPath.delete(path);

      if (this.activePath !== path && this.models.length) {
        this.paint();
        return;
      }
      this.selectAfterRemoval(currentIndex);
    } finally {
      this.sidebarItemAnimating = false;
    }
  }

  private performClearLibrary(): void {
    if (this.models.length === 0) {
      this.dismissExplorerPopovers();
      this.paint();
      return;
    }
    this.dismissExplorerPopovers();
    this.models = [];
    this.summaryCache.clear();
    this.cameraByPath.clear();
    this.libraryRoots = [];
    this.collapsedFolders.clear();
    this.unloadScene();
  }

  private unloadScene(): void {
    this.loadFailure = null;
    this.recentModels = [];
    this.recentOnly = false;
    this.librarySearch.value = "";
    this.libraryGeneration++;
    this.cancelModelPreparation();
    this.cinemaMode = false;
    this.clearCinemaChromeTimer();
    this.setCinemaChromeIdle(false);
    if (this.cutoutMode) this.setCutoutMode(false);
    this.loadToken++;
    this.activePath = null;
    this.summary = null;
    this.folderPath = null;
    this.libraryRoots = [];
    this.collapsedFolders.clear();
    this.explorerCollapsed = false;
    this.phase = "empty";
    this.status = "";
    this.cinemaRotatePaused = false;
    this.clearCinemaIdleTimer();
    this.viewport.setAutoRotate(false);
    this.viewport.clear();
    this.paint();
  }

  private paintSidebar(): void {
    const body = this.els.sidebarBody;
    const query = this.librarySearch.value.trim();
    const flat = !!query || this.recentOnly;
    const models = filterLibrary(this.models, query, this.recentOnly ? this.recentModels : null);
    this.els.libraryRecent.setAttribute("aria-pressed", String(this.recentOnly));
    this.els.sidebarTitle.textContent = this.recentOnly ? this.ui.library_recent : this.ui.sidebar_models;
    const listKey = [this.ui.locale, flat, !!query, libraryTreeListKey(models, this.libraryRoots)].join("\0");
    const prevCount = Number(body.dataset.modelCount ?? "0");
    const count = this.models.length;

    if (body.dataset.listKey !== listKey) {
      const scrollTop = body.scrollTop;
      body.dataset.listKey = listKey;
      body.dataset.modelCount = String(count);
      body.innerHTML = renderLibraryTree({
        models, flat,
        emptyLabel: query ? this.ui.library_no_match : this.recentOnly ? this.ui.library_no_recent : undefined,
        roots: this.libraryRoots,
        activePath: this.activePath,
        collapsedFolders: this.collapsedFolders,
        ui: this.ui,
      });
      if (this.recentOnly) {
        body.scrollTop = 0;
      } else if (!flat && count > prevCount && prevCount > 0) {
        body.scrollTop = body.scrollHeight;
      } else {
        body.scrollTop = scrollTop;
      }
    }

    const active = this.activePath;
    const activeFolderKey = activeModelFolderKey(active);
    for (const row of body.querySelectorAll<HTMLElement>(".model-row")) {
      const path = row
        .querySelector<HTMLElement>("[data-action=select-model]")
        ?.getAttribute("data-model-path");
      row.classList.toggle("active", path === active);
    }
    for (const folder of body.querySelectorAll<HTMLElement>(".lib-folder")) {
      const key = folder.getAttribute("data-folder-key");
      const containsActive = activeFolderKey !== null && key === activeFolderKey;
      folder.classList.toggle("contains-active", containsActive);
    }

    this.paintModelCount(models.length);
  }

  private paintOverlay(): void {
    // Keep a single Open button as the welcome overlay comes and goes.
    const { openButton, toolbarSlot, overlay } = this.els;
    const welcome = this.showWelcome;
    if (!welcome && openButton.parentElement !== toolbarSlot) {
      toolbarSlot.append(openButton);
    }
    if (this.phase === "ready" || (this.phase === "empty" && !welcome)) return;
    if (this.phase === "loading") {
      const kind = `loading:${this.summary ? "switch" : "full"}:${this.ui.locale}`;
      if (overlay.dataset.overlayKind !== kind) {
        overlay.dataset.overlayKind = kind;
        overlay.innerHTML = this.overlayHtml(this.ui);
      }
      const fill = overlay.querySelector<HTMLElement>(".load-fill");
      const label = overlay.querySelector(".load-text");
      if (fill) fill.style.transform = `scaleX(${this.loadPercent / 100})`;
      if (label) label.textContent = this.loadingLabel();
      return;
    }
    const kind =
      this.phase === "empty"
        ? `empty:${this.ui.locale}`
        : `${this.phase}:${this.ui.locale}:${this.status}`;
    if (overlay.dataset.overlayKind !== kind) {
      overlay.dataset.overlayKind = kind;
      overlay.innerHTML = this.overlayHtml(this.ui);
    }
    if (welcome) {
      const slot = overlay.querySelector(".welcome-actions")!;
      if (openButton.parentElement !== slot) slot.append(openButton);
    }
  }

  private syncLoadingProgress(): void {
    if (this.phase !== "loading" || this.loadingStage === "render") return;

    // Parse and pack events can overlap or arrive out of order.
    const previous = this.loadPercent;
    const parseDone = this.parseProgress >= 100;
    const optimizing = this.loadingExpectsPreview || this.packProgress > 0;
    if (!parseDone && !optimizing) {
      this.loadingStage = "parse";
      this.loadPercent = Math.min(
        40,
        Math.floor(this.parseProgress * 0.35 + this.packProgress * 0.05),
      );
    } else {
      this.loadingStage = "pack";
      const packPct = Math.max(this.packProgress, optimizing ? 2 : 0);
      this.loadPercent = Math.min(
        90,
        parseDone ? 10 + Math.floor(packPct * 0.8) : 5 + Math.floor(packPct * 0.75),
      );
    }
    this.loadPercent = Math.max(previous, this.loadPercent);
    this.paintOverlay();
  }

  private loadingLabel(): string {
    const stage =
      this.loadingStage === "parse"
        ? this.ui.loading_reading
        : this.loadingStage === "pack"
          ? this.loadingExpectsPreview
            ? this.ui.loading_optimizing_preview
            : this.ui.loading_packing
          : this.ui.loading_rendering;
    return `${stage} · ${this.loadPercent}%`;
  }

  private overlayHtml(ui: UiBundle): string {
    if (this.phase === "loading") {
      const compact = this.summary !== null;
      return `
        <div class="load-panel ${compact ? "is-compact" : ""}" aria-busy="true" aria-label="${escapeAttr(ui.loading)}">
          <div class="load-bar"><div class="load-fill"></div></div>
          <p class="load-text">${escapeHtml(this.loadingLabel())}</p>
        </div>`;
    }
    if (this.phase === "empty") {
      return `
        <div class="empty-hero">
          <div class="empty-prism" aria-hidden="true">
            <img class="empty-mark" src="/prism.png" width="224" height="224" alt="" />
            <div class="prism-light"></div>
          </div>
          <h1 class="empty-brand" aria-label="${escapeAttr(ui.app_name)}">Trivor</h1>
          <p class="empty-hint">${escapeHtml(ui.empty_title)}</p>
          <div class="welcome-actions"></div>
          <p class="empty-formats">${MODEL_FORMATS.join(" · ")}</p>
        </div>`;
    }
    if (this.phase === "error") {
      return `
        <div class="error-panel">
          <div class="error-icon" aria-hidden="true"><span class="material-symbols-outlined">error_outline</span></div>
          <h3 class="error-title">${escapeHtml(ui.error_title)}</h3>
          <p class="error-message">${escapeHtml(this.status)}</p>
          <button type="button" class="error-dismiss" data-action="dismiss-error">${escapeHtml(ui.error_dismiss)}</button>
        </div>`;
    }
    return "";
  }

  private inspectorHtml(ui: UiBundle, s: SceneSummary): string {
    const fmt = formatModelFormat(s.format, ui);
    const meta = [formatBytes(s.file_size, ui), fmt].join(" · ");
    const notice = ["ply", "fbx", "dae"].includes(s.format)
      ? ui.static_import_notice
      : s.format === "obj" || s.format === "stl" ? ui.model_import_notice : "";
    const converted = notice
      ? `<p class="detail-empty">${escapeHtml(notice.replace("{format}", fmt))}</p>`
      : "";

    const kv = (key: string, val: string) => `
      <div class="kv-row">
        <span class="kv-key">${escapeHtml(key)}</span>
        <span class="kv-val" title="${escapeAttr(val)}">${escapeHtml(val)}</span>
      </div>`;

    const stats = [
      kv(ui.metric_vertices, formatCount(s.vertex_count, ui.locale)),
      kv(ui.metric_triangles, formatCount(s.triangle_count, ui.locale)),
      kv(ui.metric_meshes, formatCount(s.mesh_count, ui.locale)),
      kv(ui.metric_materials, formatCount(s.material_count, ui.locale)),
    ].join("");

    const mats = s.materials
      .map(
        (m) => `
        <li class="mat-item">
          <span class="swatch" style="background:${rgbaCss(m.base_color)}"></span>
          <span class="mat-item-name" title="${escapeAttr(m.name)}">${escapeHtml(m.name)}</span>
        </li>`,
      )
      .join("");

    const materialsBody = mats
      ? `<ul class="mat-list">${mats}</ul>`
      : `<p class="detail-empty">${escapeHtml(ui.metric_none)}</p>`;

    return `
      <article class="detail-content">
        <div class="detail-core">
          <p class="detail-meta">${escapeHtml(meta)}</p>
          ${converted}
          <div class="kv-group">${stats}</div>
          <div class="detail-divider"></div>
          <section class="detail-block">
            <h4 class="detail-block-title">${escapeHtml(ui.panel_dimensions)}</h4>
            ${dimensionRows(ui, s)}
          </section>
        </div>
        <section class="detail-materials">
          <h4 class="detail-block-title">${escapeHtml(ui.panel_materials)}</h4>
          <div class="detail-materials-scroll scroll-subtle">${materialsBody}</div>
        </section>
      </article>`;
  }
}

function dimensionRows(ui: UiBundle, s: SceneSummary): string {
  const rows = [
    { key: ui.metric_axis_w, val: s.bounds_w },
    { key: ui.metric_axis_h, val: s.bounds_h },
    { key: ui.metric_axis_d, val: s.bounds_d },
  ];

  const longest = Math.max(...rows.map((row) => row.val), Number.EPSILON);
  return rows
    .map(
      (r) => `
      <div class="kv-row">
        <span class="kv-key">${escapeHtml(r.key)}</span>
        <span class="dimension-track" aria-hidden="true"><i style="width:${(r.val / longest) * 100}%"></i></span>
        <span class="kv-val">${escapeHtml(formatDimension(r.val, ["obj", "stl", "ply", "fbx"].includes(s.format) ? ui.unit_source : ui.unit_meter))}</span>
      </div>`,
    )
    .join("");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/'/g, "&#39;");
}

const SHELL_HTML = `
  <div class="titlebar-drag" data-tauri-drag-region aria-hidden="true"></div>

  <div class="library-drop" aria-hidden="true">
    <div class="glass-capsule">
      <span class="material-symbols-outlined">drive_folder_upload</span>
      <span data-bind="drop-hint"></span>
    </div>
  </div>
  <div class="viewport-bg" aria-hidden="true">
    <div class="welcome-sky">
      <div class="perspective-scene">
        <div class="perspective-grid perspective-grid--far"></div>
        <div class="perspective-grid perspective-grid--near"></div>
      </div>
      <div class="perspective-glow"></div>
    </div>
  </div>

  <main class="viewport">
    <div class="viewport-host" tabindex="0"></div>
    <div class="overlay" data-bind="overlay"></div>
    <div class="axis-widget" data-bind="axis-widget" aria-hidden="true"></div>
    <div class="glass-capsule refinement-bar hidden" data-bind="model-refinement">
      <span data-bind="model-refinement-label" role="status" aria-live="polite"></span>
      <button type="button" class="error-dismiss" data-action="stop-refinement"></button>
    </div>
  </main>

  <header class="workspace-bar">
    <div class="library-slot">
      <button type="button" class="bar-btn glass" data-action="toggle-library" aria-label="">
        <span class="material-symbols-outlined" aria-hidden="true">side_navigation</span>
      </button>
    </div>
    <div class="toolbar-slot">
      <button type="button" class="open-btn glass" data-action="open">
        <svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 18V6a2 2 0 0 1 2-2h4l2.5 2.5H18a2 2 0 0 1 2 2V10"/>
          <path class="folder-lid" d="M3 18l1.7-6.5A2 2 0 0 1 6.6 10h13.6a1.5 1.5 0 0 1 1.45 1.9l-1.8 6.6a2 2 0 0 1-1.93 1.5H5a2 2 0 0 1-2-2Z"/>
        </svg>
        <span></span><kbd aria-hidden="true"></kbd>
      </button>
    </div>
    <div class="workspace-brand" aria-hidden="true"><img src="/prism.png" alt="" /><span>Trivor</span></div>
    <button type="button" class="bar-btn glass" data-action="settings" aria-label="">
      <span class="material-symbols-outlined" aria-hidden="true">settings</span>
    </button>
  </header>

  <aside class="explorer-drawer glass-capsule" data-bind="explorer-drawer">
    <div class="explorer-drawer-head">
      <div class="panel-head-text">
        <span class="explorer-drawer-title" data-bind="sidebar-title"></span>
        <span class="explorer-drawer-count" data-bind="model-count"></span>
      </div>
      <div class="explorer-drawer-actions">
        <div class="explorer-clear-anchor">
          <button type="button" class="panel-toggle" data-action="clear-library" aria-label="">
            <span class="material-symbols-outlined">playlist_remove</span>
          </button>
          <div
            class="library-clear-pop glass-capsule hidden"
            data-bind="clear-confirm"
            role="alertdialog"
            aria-modal="true"
          >
            <p class="library-clear-pop-text" data-bind="clear-confirm-message"></p>
            <div class="library-clear-pop-actions">
              <button type="button" class="library-clear-pop-btn" data-action="clear-library-cancel"></button>
              <button type="button" class="library-clear-pop-btn library-clear-pop-btn-primary" data-action="clear-library-confirm"></button>
            </div>
          </div>
        </div>
        <button type="button" class="panel-toggle" data-action="collapse-explorer" aria-label="">
          <span class="material-symbols-outlined">chevron_left</span>
        </button>
      </div>
    </div>
    <div class="library-filters">
      <label class="library-search">
        <span class="material-symbols-outlined" aria-hidden="true">search</span>
        <input type="search" data-bind="library-search" autocomplete="off" spellcheck="false" maxlength="200">
      </label>
      <button type="button" class="panel-toggle" data-action="library-recent" aria-pressed="false">
        <span class="material-symbols-outlined" aria-hidden="true">history</span>
      </button>
    </div>
    <div class="explorer-drawer-body scroll-subtle" data-bind="sidebar"></div>
  </aside>

  <aside class="inspector-panel glass-capsule">
    <header class="inspector-head">
      <div class="inspector-head-row">
        <span class="inspector-label" data-bind="inspector-label"></span>
        <button type="button" class="panel-toggle" data-action="collapse-inspector" aria-label="">
          <span class="material-symbols-outlined">chevron_right</span>
        </button>
      </div>
      <h2 class="inspector-title" data-bind="inspector-title">—</h2>
    </header>
    <div class="inspector-body scroll-subtle" data-bind="inspector"></div>
  </aside>

  <footer class="bottom-dock glass-capsule" data-bind="viewport-dock">
    <div class="dock-group">
      <button type="button" class="dock-btn" data-action="toggle-preview-grid" aria-label="">
        <span class="material-symbols-outlined">grid_on</span>
      </button>
      <button type="button" class="dock-btn" data-action="toggle-wireframe" aria-pressed="false">
        <span class="material-symbols-outlined" aria-hidden="true">polyline</span>
      </button>
      <button type="button" class="dock-btn" data-action="toggle-scene-guides" aria-label="">
        <span class="dock-icon-axes" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <circle cx="12" cy="13" r="1.4" fill="currentColor" opacity="0.55"/>
            <path d="M12 13V5.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>
            <path d="M12 5.5L10.2 8.2M12 5.5l1.8 2.7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M12 13H19" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>
            <path d="M19 13l-2.4-1.5M19 13l-2.4 1.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M12 13L6.5 17.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>
            <path d="M6.5 17.5l1.9-2.2M6.5 17.5l2.8.3" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
      </button>
    </div>
    <span class="dock-divider" aria-hidden="true"></span>
    <div class="dock-group">
      <button type="button" class="dock-btn" data-action="cinema-mode" aria-label="">
        <span class="material-symbols-outlined">360</span>
      </button>
    </div>
    <span class="dock-divider" aria-hidden="true"></span>
    <div class="dock-group">
      <button type="button" class="dock-btn" data-action="fit-view" aria-label="">
        <span class="material-symbols-outlined">fit_screen</span>
      </button>
      <button type="button" class="dock-btn" data-action="zoom-out" aria-label="">
        <span class="material-symbols-outlined">zoom_out</span>
      </button>
      <button type="button" class="dock-btn" data-action="zoom-in" aria-label="">
        <span class="material-symbols-outlined">zoom_in</span>
      </button>
      <button type="button" class="dock-btn" data-action="reset-view" aria-label="">
        <span class="material-symbols-outlined">restart_alt</span>
      </button>
      <button type="button" class="dock-btn" data-action="toggle-cutout-mode" aria-label="">
        <span class="dock-icon-cutout" aria-hidden="true">
          <span class="material-symbols-outlined">content_cut</span>
        </span>
      </button>
    </div>
  </footer>

  <div class="cutout-run-bar" data-bind="cutout-run-bar">
    <div class="cutout-export-options glass-capsule">
      <label class="cutout-export-option">
        <span data-bind="cutout-size-label"></span>
        <select class="cutout-export-select" data-bind="cutout-max-edge" aria-label="">
          <option value="1024">1024 px</option>
          <option value="2048">2048 px</option>
          <option value="4096">4096 px</option>
        </select>
      </label>
      <label class="cutout-export-option cutout-export-option-check">
        <input type="checkbox" data-bind="cutout-supersampling" checked />
        <span data-bind="cutout-supersampling-label"></span>
      </label>
      <button type="button" class="cutout-settings-trigger" data-action="cutout-settings" aria-haspopup="dialog">
        <span class="material-symbols-outlined" aria-hidden="true">tune</span>
      </button>
    </div>
    <button type="button" class="cutout-run-btn glass-capsule" data-action="run-cutout-export">
      <span class="material-symbols-outlined" aria-hidden="true">content_cut</span>
      <span data-bind="cutout-run-label"></span>
    </button>
  </div>

  <div class="cinema-controls">
    <button type="button" class="cinema-ctrl glass-capsule" data-action="cinema-cutout">
      <span class="material-symbols-outlined" aria-hidden="true">content_cut</span>
    </button>
    <button type="button" class="cinema-ctrl glass-capsule" data-action="cinema-toggle-rotate" aria-label="">
      <span class="material-symbols-outlined">pause</span>
    </button>
    <button type="button" class="cinema-ctrl glass-capsule" data-action="exit-cinema" aria-label="">
      <span class="material-symbols-outlined">close</span>
    </button>
  </div>

  <button type="button" class="panel-expand-tab glass-capsule" data-action="expand-inspector" aria-label="">
    <span class="material-symbols-outlined">chevron_left</span>
  </button>

  <div class="update-banner glass-capsule hidden" data-bind="update-banner" role="status" aria-live="polite">
    <span class="update-banner-icon" aria-hidden="true">
      <span class="material-symbols-outlined">new_releases</span>
    </span>
    <div class="update-banner-copy">
      <p class="update-banner-title" data-bind="update-banner-title"></p>
      <p class="update-banner-body" data-bind="update-banner-body"></p>
      <div class="update-banner-progress hidden" data-bind="update-download-progress">
        <div class="update-banner-progress-track">
          <div class="update-banner-progress-bar" data-bind="update-download-progress-bar"></div>
        </div>
      </div>
    </div>
    <button type="button" class="update-banner-action" data-action="download-update-in-app">
      <span class="material-symbols-outlined" aria-hidden="true">download</span>
      <span data-bind="update-banner-download-label"></span>
    </button>
    <button type="button" class="update-banner-dismiss" data-action="dismiss-update-banner" aria-label="">
      <span class="material-symbols-outlined" aria-hidden="true">close</span>
    </button>
  </div>

  <div class="app-toast glass-capsule" data-bind="toast" role="status" aria-live="polite">
    <span class="app-toast-icon" aria-hidden="true">
      <span class="material-symbols-outlined" data-bind="toast-icon"></span>
    </span>
    <span class="app-toast-text" data-bind="toast-text"></span>
  </div>

  <div class="settings-backdrop hidden" data-bind="settings">
    <div class="settings-panel glass-capsule" role="dialog" aria-modal="true" aria-labelledby="settings-heading">
      <header class="settings-header">
        <h2 id="settings-heading" data-bind="settings-title"></h2>
        <button type="button" class="settings-close" data-action="close-settings" aria-label="">
          <span class="material-symbols-outlined">close</span>
        </button>
      </header>
      <div class="settings-body scroll-subtle">
        <div class="settings-section">
          <label data-bind="language-label"></label>
          <div class="segmented" data-bind="locale-group"></div>
        </div>
        <div class="settings-section">
          <label data-bind="appearance-label"></label>
          <div class="segmented" data-bind="theme-group"></div>
        </div>
        <div class="settings-section">
          <label data-bind="scene-label"></label>
          <div class="settings-scene">
            <div class="settings-scene-grid" data-bind="scene-options-list"></div>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-section-head">
            <label data-bind="shortcuts-label"></label>
            <button type="button" class="settings-shortcut-reset-all" data-action="reset-shortcuts">
              <span class="material-symbols-outlined settings-shortcut-reset-all-icon" aria-hidden="true">restart_alt</span>
              <span class="settings-shortcut-reset-all-label" data-bind="shortcuts-reset-all-label"></span>
            </button>
          </div>
          <div class="settings-shortcuts" data-bind="shortcuts-list"></div>
        </div>
        <div class="settings-section">
          <label data-bind="updates-label"></label>
          <div class="settings-scene">
            <div class="settings-scene-grid" data-bind="update-settings-list"></div>
          </div>
        </div>
        <div class="settings-section" data-bind="storage-section">
          <label data-bind="storage-label"></label>
          <div class="settings-scene">
            <p class="settings-cache-hint" data-bind="cache-hint"></p>
            <div class="settings-scene-grid">
              <div class="settings-scene-row is-static settings-scene-row--full settings-cache-row">
                <span class="settings-scene-row-label">
                  <span class="material-symbols-outlined settings-scene-row-icon" aria-hidden="true">storage</span>
                  <span class="settings-scene-row-text settings-cache-row-text">
                    <span data-bind="cache-title"></span>
                    <span class="settings-cache-size" data-bind="cache-size">…</span>
                  </span>
                </span>
                <span class="settings-scene-row-actions">
                  <button type="button" class="settings-shortcut-reset-all" data-action="clear-cache" aria-expanded="false">
                    <span class="material-symbols-outlined settings-shortcut-reset-all-icon" aria-hidden="true">delete_sweep</span>
                    <span class="settings-shortcut-reset-all-label" data-bind="clear-cache-label"></span>
                  </button>
                </span>
              </div>
            </div>
          </div>
        </div>
        <div class="settings-divider" aria-hidden="true"></div>
        <div class="settings-section">
          <label data-bind="about-label"></label>
          <div class="settings-about">
            <p class="settings-about-name" data-bind="about-name"></p>
            <div class="settings-about-version-row">
              <span class="settings-about-version" data-bind="about-version"></span>
              <button type="button" class="settings-about-inline-action settings-about-inline-btn" data-action="check-updates">
                <span class="material-symbols-outlined settings-about-action-icon" data-bind="check-updates-icon" aria-hidden="true">refresh</span>
                <span class="settings-about-action-label" data-bind="check-updates-label"></span>
              </button>
              <button type="button" class="settings-about-inline-action settings-about-inline-action-primary settings-about-inline-btn hidden" data-action="download-update">
                <span class="material-symbols-outlined settings-about-action-icon" aria-hidden="true">download</span>
                <span class="settings-about-action-label" data-bind="download-update-label"></span>
              </button>
            </div>
            <p class="settings-about-hint settings-about-status hidden" data-bind="update-status">
              <span class="material-symbols-outlined settings-about-status-icon" data-bind="update-status-icon" aria-hidden="true"></span>
              <span class="settings-about-status-text" data-bind="update-status-text"></span>
            </p>
            <p class="settings-about-tagline" data-bind="about-tagline"></p>
            <p class="settings-about-desc" data-bind="about-desc"></p>
            <p class="settings-about-meta" data-bind="about-meta"></p>
          </div>
        </div>
        <div class="settings-section">
          <label data-bind="resources-label"></label>
          <div class="settings-links">
            <button type="button" class="settings-link" data-action="open-github">
              <span class="settings-link-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" focusable="false">
                  <path fill="currentColor" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"/>
                </svg>
              </span>
              <span data-bind="link-github"></span>
            </button>
            <button type="button" class="settings-link" data-action="open-releases">
              <span class="material-symbols-outlined" aria-hidden="true">new_releases</span>
              <span data-bind="link-releases"></span>
            </button>
            <button type="button" class="settings-link" data-action="open-issues">
              <span class="material-symbols-outlined" aria-hidden="true">bug_report</span>
              <span data-bind="link-issues"></span>
            </button>
            <button type="button" class="settings-link" data-action="open-license">
              <span class="material-symbols-outlined" aria-hidden="true">gavel</span>
              <span data-bind="link-license"></span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div class="cutout-backdrop hidden" data-bind="cutout-backdrop">
    <div
      class="cutout-panel cutout-preview-panel glass-capsule hidden"
      data-bind="cutout-preview-panel"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cutout-preview-heading"
    >
      <header class="cutout-panel-header cutout-panel-drag-handle" data-bind="cutout-preview-header">
        <h2 id="cutout-preview-heading" data-bind="cutout-preview-title"></h2>
        <button type="button" class="cutout-panel-close" data-action="close-cutout-flow" aria-label="">
          <span class="material-symbols-outlined">close</span>
        </button>
      </header>
      <div class="cutout-preview-body">
        <div class="cutout-preview-stage" data-bind="cutout-preview-stage">
          <div class="cutout-preview-viewport" data-bind="cutout-preview-viewport">
            <img class="cutout-preview-image" data-bind="cutout-preview-image" alt="" />
          </div>
          <span class="cutout-preview-meta" data-bind="cutout-preview-meta"></span>
          <button type="button" class="cutout-preview-reset" data-action="cutout-preview-reset">
            <span class="material-symbols-outlined" aria-hidden="true">restart_alt</span>
          </button>
        </div>
      </div>
      <footer class="cutout-panel-footer">
        <button type="button" class="btn btn-secondary" data-action="cutout-preview-cancel"></button>
        <button type="button" class="btn btn-secondary" data-action="cutout-preview-copy"></button>
        <button type="button" class="btn btn-primary" data-action="cutout-preview-continue"></button>
      </footer>
      <div class="cutout-preview-resize-handle" data-bind="cutout-preview-resize" aria-hidden="true"></div>
    </div>
  </div>

  <div
    class="confirm-pop-shell library-clear-pop glass-capsule settings-cache-clear-pop hidden"
    data-bind="cache-clear-confirm"
    role="alertdialog"
    aria-modal="true"
  >
    <p class="library-clear-pop-text" data-bind="cache-clear-confirm-message"></p>
    <div class="library-clear-pop-actions">
      <button type="button" class="library-clear-pop-btn" data-action="clear-cache-cancel"></button>
      <button type="button" class="library-clear-pop-btn library-clear-pop-btn-primary" data-action="clear-cache-confirm"></button>
    </div>
  </div>
`;
