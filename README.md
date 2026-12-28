<div align="center">
  <img src="public/logo.png" width="96" alt="Trivor logo" />
  <h1>Trivor</h1>
  <p><em>See every dimension.</em></p>
  <p>Native glTF / GLB viewer for macOS</p>
  <p><strong>English</strong> · <a href="README.zh-Hans.md">简体中文</a></p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" /></a>
    <a href="https://github.com/imboni/trivor/releases"><img src="https://img.shields.io/badge/platform-macOS%2013%2B-lightgrey" alt="macOS 13+" /></a>
    <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-24C8DB" alt="Tauri 2" /></a>
  </p>
  <p><sub>Parts of this codebase were developed with AI assistance and reviewed by project maintainers.</sub></p>
</div>

---

## Overview

Trivor is a lightweight, native macOS application for inspecting **glTF** and **GLB** 3D assets. It combines a Rust backend for parsing and metadata with a WebGL viewport powered by [Google model-viewer](https://github.com/google/model-viewer).

## New in 0.6.0

The redesigned workspace has translucent panels, compact controls and transitions that follow your Mac’s Reduce Motion setting.

Use **Open** on the welcome screen to choose a model file or folder in one dialog. After loading a model, find **Open** in the upper-left toolbar. Drag models or folders onto the window to add them together. Press **⌘F** to search by name, format or folder. The history button shows up to 20 recently opened models in this session. The dock also has a wireframe view.

Trivor now includes [GLB/glTF animation controls](docs/animation.md), [static PLY, FBX and DAE import](docs/static-import.md), [appearance controls, four-view PNGs and OBJ/STL export](docs/editing-and-export.md). Press **⌘⇧C** to copy the current view as a PNG. The viewer bundles its Draco decoder for offline use.

[Finder previews and thumbnails](quick-look/README.md) can open embedded glTF and readable same-folder dependencies. Texture-heavy models may use a simplified thumbnail.

## Features

| Area | Capabilities |
|------|--------------|
| **Viewport** | Orbit, zoom, fit visible area, reset to initial view; double-click to fit; cinema mode with auto-rotate |
| **Library** | Open files and folders from one dialog, drag in multiple items, search and filter recent models |
| **Inspector** | Vertex / triangle / mesh / material counts; bounding dimensions; material swatches |
| **Scene aids** | Optional grid floor; model center and axis guides (off by default) |
| **Cutout export** | Preview, copy or save a PNG of the current frame, or save four orthographic views |
| **Model export** | Save a self-contained GLB, embedded glTF, or static OBJ or STL geometry |
| **System integration** | Native menu bar; Finder “Open with”; configurable keyboard shortcuts |
| **Finder Quick Look** | GLB and glTF thumbnails and Space previews with four automatic capacity tiers |
| **Preferences** | Dark, light, or system appearance; English and Simplified Chinese UI |

## Requirements

| | |
|---|---|
| **OS** | macOS 13 Ventura or later |
| **Architecture** | Apple Silicon and Intel (universal build from releases) |
| **Formats** | `.gltf` (JSON + sidecar resources), `.glb`, `.obj` and `.stl`, plus static mesh import for `.ply`, `.fbx` and `.dae`. |

Version 0.6.0 was tested on macOS 27.3.1 (Apple Silicon). Local validation used SDK 27.0; release CI uses the macOS 15 runner's SDK, with the same macOS 13 minimum deployment target. Intel binaries are included in the universal build; this release does not claim runtime testing on Intel hardware or older macOS versions. See [test results and compatibility limits](tests/README.md).

> **Note:** Keep `.gltf` sidecar files in the same folder. Large GLB/glTF models show a structure overview, then progressively finer previews, with cancellation. A roughly **2 GB** geometry fixture has been tested. These remain simplified previews; see [budgets and limits](docs/large-models.md).

## Installation

Download the latest installation package from [GitHub Releases](https://github.com/imboni/trivor/releases/latest).

1. Download the latest `.dmg`.
2. Drag **Trivor** into **Applications**.
3. Open a model from Finder or from **File → Open…** inside the app.

> **Security:** Trivor is distributed via GitHub. The default release uses ad-hoc signing without Apple notarization, so macOS may block it on first launch.
>
> **Allow the app once:** open **System Settings → Privacy & Security**, scroll to **Security**, and click **Open Anyway** next to the Trivor message—or in Finder, **Control-click** **Trivor → Open** and confirm. After that, launch normally from Applications.

## Usage

### Open models

- **File → Open…** (`⌘O`) — choose a model or a folder to scan for supported models. Use `⇧⌘O` for a folder-only picker.
- **Finder** — right-click a supported model or folder → **Open With → Trivor**.

### Finder Quick Look

Install the complete app, select a `.glb` or `.gltf` in Finder and press **Space**.
Drag to orbit, scroll to zoom, and click **Fit**, press **F**, or double-click to
restore the fitted view. If disabled, search System Settings for **Extensions**
and enable **Trivor GLB & glTF Preview** and **Trivor GLB & glTF Thumbnail** under Quick Look.

Finder also displays GLB and glTF thumbnails, including textured Draco, meshopt
and KTX2 models. Thumbnails use a fixed three-quarter view with a transparent
background and are generated locally without opening the app window.

Space previews support self-contained GLB 2.0 and glTF 2.0 with embedded or readable same-folder resources. File budgets range from **128–512 MiB**,
selected automatically across four tiers using physical memory capacity, GPU
recommendations and current thermal and memory-pressure conditions.
Decoded geometry, textures, their combined size and scene complexity are also
bounded. Limit messages identify the
resource and estimated usage. Background thumbnails retain a lower 64 MiB file
budget; see the [supported content and full budget table](quick-look/README.md#scope-and-limits).
Oversized models and inaccessible resources show guidance to open the main app, which
retains progressive previews for models around 2 GB. Unsupported thumbnails use
the system's fallback icon.

### Library

- Select a model in the sidebar to load it in the viewport.
- Hover a row to remove it or right-click for **Show in Finder**.
- Right-click for **Refresh folder** or **Refresh library**.
- **Clear list** removes all entries without deleting files on disk.

### Export models

- **File → Export GLB…** (`⌘⇧E`) saves a self-contained binary model.
- **File → Export glTF (Embedded)…** saves one `.gltf` JSON file with buffers and textures embedded; no companion folder is needed.
- **File → Export OBJ…** and **File → Export STL…** save [static geometry](docs/editing-and-export.md#mesh-export-limits) with face normals.
- GLB and glTF exports support GLB, glTF, OBJ and STL sources. They use the original model rather than a simplified preview; scene tint and opacity are preview/cutout settings and do not alter the exported model.
- [PLY, FBX and DAE](docs/static-import.md) export from the converted static mesh.
- Embedded glTF uses base64 for binary resources, so it is usually larger than GLB. OBJ/STL exports retain the geometry and materials supported by their import conversion.

### Viewport

| Control | Action |
|---------|--------|
| Drag | Orbit |
| Scroll / pinch | Zoom |
| **Fit** (`⌘0`, `F`, or double-click) | Frame the model in the **visible area** (between panels and dock) |
| **Reset** (`⌘R` or `R`) | Return to the **initial camera** when the model was opened |
| Bottom dock | **Scene** (grid, axes, cutout) · **Cinema** · **Camera** (fit, zoom, reset) |

On macOS, the window uses a transparent overlay title bar: drag the top strip to move the window, double-click it to zoom. After changing `tauri.conf.json` title bar settings, fully quit and restart `npm run tauri dev`.

### Cinema mode

Press **`P`** or use the dock cinema control for a chrome-minimal preview. Auto-rotate can be paused from the on-screen control. Press **`Esc`** or exit cinema to restore panels.

### Settings

Open **Settings** (`⌘,`) to change language, appearance, keyboard shortcuts, viewer scene options, and clear preview cache under **Storage**. Shortcut bindings are stored locally and can be reset to defaults.

## Default keyboard shortcuts

| Shortcut | Action |
|----------|--------|
| `⌘O` | Open a model or folder |
| `⌘⇧O` | Open folder |
| `⌘,` | Settings |
| `Esc` | Close settings |
| `⌘+` / `⌘−` | Zoom in / out |
| `⌘0` / `F` | Fit visible area |
| `⌘R` / `R` | Reset to initial view |
| `P` | Cinema mode |
| Double-click viewport | Fit visible area |

All shortcuts except double-click fit can be remapped in **Settings → Shortcuts**.

## Development

### Prerequisites

- macOS 13+
- [Rust](https://rustup.rs/) 1.77+
- [Node.js](https://nodejs.org/) 20+

### Run locally

```bash
git clone https://github.com/imboni/trivor.git
cd trivor
npm install
bash scripts/fetch-gltfpack.sh   # large-model preview (macOS gltfpack sidecars)
npm run tauri dev
```

### Build release artifacts

```bash
npm run tauri build -- --target universal-apple-darwin
```

Output:

| Artifact | Path |
|----------|------|
| `.app` | `src-tauri/target/universal-apple-darwin/release/bundle/macos/` |
| `.dmg` | `src-tauri/target/universal-apple-darwin/release/bundle/dmg/` |

Signed and notarized release steps: [docs/RELEASE.md](docs/RELEASE.md).

App icon regeneration: [docs/icon.md](docs/icon.md).

### Project layout

```text
trivor/
├── src/                 # TypeScript UI (Vite); viewport-framing.ts handles panel-aware fit
├── src-tauri/           # Tauri shell, menus, IPC commands
├── crates/
│   ├── core/            # Scene summary types
│   ├── loaders/         # glTF / GLB load and pack
│   └── i18n/            # UI strings (en / zh-Hans)
├── assets/              # Branding sources (app icon)
├── public/              # Static assets served to the web UI
└── docs/                # Release and contributor docs
```

## Documentation

| Document | Description |
|----------|-------------|
| [README.zh-Hans.md](README.zh-Hans.md) | Simplified Chinese readme |
| [CHANGELOG.md](CHANGELOG.md) | Version history |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guide |
| [SECURITY.md](SECURITY.md) | Vulnerability reporting |
| [docs/RELEASE.md](docs/RELEASE.md) | macOS release signing |
| [Quick Look](quick-look/README.md) | Finder Space previews, thumbnails, supported content and budgets |
| [docs/large-models.md](docs/large-models.md) | Large GLB preview & roadmap |
| [docs/icon.md](docs/icon.md) | Application icon workflow |

## Third-party software

Trivor is built on open-source components. The table below lists **direct** dependencies that materially affect runtime behavior, rendering, or distribution. Transitive dependencies are omitted.

### Application & rendering

| Software | Role in Trivor | License | Project |
|----------|----------------|---------|---------|
| [Tauri](https://tauri.app/) 2 | Native macOS shell, IPC, bundling | MIT / Apache-2.0 | [tauri-apps/tauri](https://github.com/tauri-apps/tauri) |
| [@google/model-viewer](https://modelviewer.dev/) | 3D viewport web component | Apache-2.0 | [google/model-viewer](https://github.com/google/model-viewer) |
| [Draco](https://github.com/google/draco) | Bundled offline glTF geometry decoder | Apache-2.0 | [License](public/decoders/basis/LICENSE) |
| [Basis Universal](https://github.com/BinomialLLC/basis_universal) | Bundled offline KTX2 texture transcoder | Apache-2.0 | [License](public/decoders/basis/LICENSE) |
| [Three.js](https://threejs.org/) | WebGL rendering (via model-viewer; scene grid and guides) | MIT | [mrdoob/three.js](https://github.com/mrdoob/three.js) |
| [gltf](https://crates.io/crates/gltf) (Rust) | glTF / GLB parsing, inspection, and packing | MIT / Apache-2.0 | [gltf-rs/gltf](https://github.com/gltf-rs/gltf) |
| [meshoptimizer / gltfpack](https://github.com/zeux/meshoptimizer) | Simplified meshopt preview for models ≥ 200 MB | MIT | [zeux/meshoptimizer](https://github.com/zeux/meshoptimizer) |

### Desktop integration & backend utilities

| Software | Role in Trivor | License | Project |
|----------|----------------|---------|---------|
| [@tauri-apps/plugin-opener](https://v2.tauri.app/plugin/opener/) | Open external URLs (updates, GitHub) | MIT / Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| [rfd](https://crates.io/crates/rfd) | Native open-file / open-folder dialogs | MIT | [PolyMeilex/rfd](https://github.com/PolyMeilex/rfd) |
| [ureq](https://crates.io/crates/ureq) | HTTP client for update checks | MIT / Apache-2.0 | [algesten/ureq](https://github.com/algesten/ureq) |
| [dark-light](https://crates.io/crates/dark-light) | System appearance detection | MIT | [rust-dark-light/dark-light](https://github.com/rust-dark-light/dark-light) |

### Supporting Rust libraries

| Software | Role in Trivor | License |
|----------|----------------|---------|
| [serde](https://serde.rs/) / [serde_json](https://github.com/serde-rs/json) | Config and IPC serialization | MIT / Apache-2.0 |
| [glam](https://crates.io/crates/glam) | Linear algebra for scene bounds | MIT |
| [rayon](https://crates.io/crates/rayon) | Parallel glTF processing | MIT |
| [image](https://crates.io/crates/image) | Texture decoding during load | MIT |

### UI fonts & icons

Loaded at runtime for the web UI:

| Asset | Role in Trivor | License | Source |
|-------|----------------|---------|--------|
| [Inter](https://rsms.me/inter/) | Primary UI typeface | OFL-1.1 | [rsms/inter](https://github.com/rsms/inter) |
| [JetBrains Mono](https://www.jetbrains.com/lp/mono/) | Monospace labels and metrics | Apache-2.0 | [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono) |
| [Material Symbols Outlined](https://fonts.google.com/icons) | Icon font | Apache-2.0 | [google/material-design-icons](https://github.com/google/material-design-icons) |

### Format specification

| Specification | Role in Trivor |
|---------------|----------------|
| [Khronos glTF 2.0](https://www.khronos.org/gltf/) | Supported 3D asset container format |

Full license texts for bundled components are available in their respective repositories and in [LICENSE](LICENSE) for this project’s own code.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before submitting changes.

## Security

Report security issues privately — see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © [imboni](https://github.com/imboni) and contributors.
