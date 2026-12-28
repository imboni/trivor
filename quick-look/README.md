# Trivor Quick Look Extensions

**Trivor 0.5.0** introduced Finder previews and thumbnails for `.glb` files.
**Trivor 0.6.0** adds glTF 2.0 `.gltf` files with embedded resources or
readable companion files in the same folder. Space previews automatically select
one of four hardware capacity tiers with a 128–512 MiB file budget.
Background thumbnails retain a fixed 64 MiB file budget.

## Usage

Install the complete app from [GitHub Releases](https://github.com/imboni/trivor/releases/latest)
or build it locally for the latest features. Select a supported model in Finder
and press **Space**. Drag to rotate, scroll to zoom, and use
**Fit**, **F**, or double-click to restore the fitted view. Space remains available
to close Quick Look. The preview follows the system appearance and language.

If macOS has disabled the extension, search System Settings for **Extensions**
and enable **Trivor GLB & glTF Preview** and **Trivor GLB & glTF Thumbnail**
under Quick Look. The 0.5.0 versions have GLB-only names.
Other registered extensions can affect which provider macOS chooses.

Finder thumbnails use a fixed three-quarter camera and transparent background.
They are rendered locally, including Draco, meshopt and KTX2 models, at up to
1024 pixels. Trivor can show a texture-free thumbnail when a
full rendering exceeds the texture or triangle budget. Requests that still
exceed a limit or fail to render return to the system's fallback icon.

## Compatibility

The minimum deployment target is **macOS 13**. Runtime testing for 0.6.0 used
**macOS 27.3.1 on Apple Silicon**, with SDK 27.0. Both extension architectures,
`arm64` and `x86_64`, were compiled; Intel hardware and older macOS versions were
not runtime-tested for this release. See [test results](../tests/README.md) and the
[supported content and budgets below](#scope-and-limits).

## Scope and limits

- GLB 2.0 files must be self-contained. Trivor also supports glTF
  2.0 JSON with base64 data URIs and readable same-folder buffers (`.bin`,
  `.buffer`, `.glbin`) and textures (PNG, JPEG, WebP, KTX2). Percent-encoded
  names and a leading `./` are supported. Subdirectories, parent traversal,
  symbolic links, absolute paths and network resources are blocked.
- Finder may grant the extension access only to the selected file. If a
  referenced file is unavailable, open the model in Trivor with folder access
  or save a self-contained GLB. Quick Look never requests extra access.
- The JSON budget includes embedded base64 data in a `.gltf` source.
  The file budget applies both to the source plus its referenced files and
  to the aligned, self-contained GLB built in memory. The extension leaves
  the original files unchanged.
- Same model-viewer renderer and dependency versions as Trivor, with bundled
  Draco, meshopt and KTX2/Basis decoders. Assets are loaded locally; the page's
  content security policy blocks external resources.
- Models are shown at their initial static pose. No conversion, editing, library,
  inspector or animation playback is included.
- KTX2 previews accept the bounded 2D LDR/Basis paths, including supported LDR
  GPU block-compressed formats. HDR, array/3D textures,
  and raw formats whose decompression cannot be covered by this estimate show
  guidance to use the main app.
- Space preview capacity adapts to the machine. The following are maximums for
  each tier; the GPU and current system conditions can lower the selected budget.
  The thumbnail column describes full-color rendering.

  | Budget | Standard | Expanded | Large | Maximum | Thumbnail |
  |---|---:|---:|---:|---:|---:|
  | Physical memory required | Any | 16 GiB | 32 GiB | 64 GiB | Any |
  | File size | 128 MiB | 256 MiB | 384 MiB | 512 MiB | 64 MiB |
  | JSON metadata | 8 MiB | 16 MiB | 24 MiB | 32 MiB | 4 MiB |
  | Triangles, including instances | 3 million | 5 million | 8 million | 12 million | 1 million |
  | Draw calls | 1024 | 2048 | 4096 | 6144 | 512 |
  | Nodes / instances | 25,000 | 50,000 | 75,000 | 100,000 | 10,000 |
  | Estimated decoded geometry | 256 MiB | 512 MiB | 1024 MiB | 1536 MiB | 128 MiB |
  | Estimated decoded textures, including mipmaps | 256 MiB | 512 MiB | 1024 MiB | 1536 MiB | 128 MiB |
  | Geometry + textures combined | 384 MiB | 768 MiB | 1536 MiB | 2304 MiB | 256 MiB |

  A thumbnail over the texture limit can keep its original geometry, vertex
  colors and material base colors. It removes texture references before
  rendering and checks the resulting model again with a zero texture budget.
  This approximation may change surface detail, colors and transparency.
  With an Expanded or higher hardware tier, this texture-free fallback also
  allows up to 1.8 million triangles for models at most 8 MiB with at most
  96 MiB of estimated geometry. Warnings and high temperatures disable this
  higher triangle limit. Critical memory pressure cancels active renders.

  The interactive preview's combined budget stays within one quarter of the smallest valid Metal
  recommended working set across the machine's GPUs. If that is below the
  standard tier, the combined and individual decoded-resource caps are reduced
  further. An unavailable GPU estimate selects standard. This is an estimate of
  resource capacity, not free VRAM or a GPU speed benchmark.

  Serious/critical thermal conditions and memory-pressure warnings select
  standard for new requests, still subject to the GPU cap. Critical memory
  pressure rejects new previews and cancels previews that are still loading;
  an already rendered preview remains visible. The pressure monitor starts with
  an unknown state and listens for changes. Each request freezes one budget for
  both native and web validation; recovery does not restart cancelled work.
  The preview's capacity badge shows its selected tier, with current file and
  texture limits available in the tooltip and accessibility label.

  These are application budgets, not macOS file-size limits. A small compressed
  GLB can exceed the decoded texture budget. Images are inspected before decoding,
  and the complete mipmap chain is summed, including compressed-block padding;
  geometry estimates include buffer-view copies, per-primitive instance matrices
  and normalized animation output expansion. Compressed geometry estimates depend on the glTF declarations.
  These estimates do not include every decoder temporary, source-data copy or
  WebKit allocation, so they are not a peak-memory guarantee. All profiles retain
  at most 4096 animation channels/samplers, 8192 tracks and
  node depth 128.
- Models over a limit show the resource, its estimated usage and the limit,
  with guidance pointing to Trivor's main app,
  which retains its progressive large-model loading. A 30-second deadline avoids
  leaving the preview indefinitely busy.

The native host reads the selected file and allowed glTF companions into a
bounded immutable snapshot. It closes file handles before serving that snapshot
and bundled resources through a restricted URL scheme. The host yields between
1 MiB transfer batches so a new selection can interrupt delivery. It releases
the snapshot once WebKit receives the model. The page uses the declared size
to stream the model into a single buffer. It uses a nonpersistent WKWebView and read-only file
access. WebKit also requires the sandbox network-client entitlement to start its
WebContent/GPU/Networking processes, even with a local custom scheme; the page's
external-resource and navigation restrictions remain enforced.
Replacement and controller teardown cancel outstanding work; stale messages cannot
finish a newer preview.

The thumbnail provider uses a separate WKWebView that is never attached to a
window. Offscreen capture renders without depending on a visible frame callback.
Only one model renders at a time; at most 64 requests are retained, each with a
15-second total deadline covering queue wait, file reads and rendering. A blocked
file read retains its slot until it returns, with at most two outstanding reads,
so timeouts cannot accumulate unbounded background work. Results that arrive
after their request has expired are discarded. Critical memory pressure cancels
queued requests, reads and rendering, and rejects new requests until recovery.

## Build and verify

Only the macOS Command Line Tools SDK and Swift compiler are required. The extension
uses `NSViewController` / `QLPreviewingController`; no separate Xcode project or
downloaded framework is needed.

```sh
npm run build:quicklook:web
TAURI_ENV_TARGET_TRIPLE=universal-apple-darwin npm run build:quicklook
npm test
npm run test:quicklook:native
npm run test:thumbnail:queue
npm run test:thumbnail:native
npm run tauri build -- --bundles app
node scripts/verify-macos-bundle.mjs target/release/bundle/macos/Trivor.app arm64
```

Use `x86_64` in the final check on an Intel Mac. A universal app build uses
`--target universal-apple-darwin` and verifies both `arm64 x86_64`.
Generated files are staged in ignored `src-tauri/.bundle/`. The macOS bundle hook
builds and signs both extensions for the selected architecture(s), using the same
identity as the main app but separate read-only entitlements. CI verifies the
embedded extensions' versions, architectures, resources and signatures.
The complete app embeds `TrivorQuickLook.appex` and `TrivorThumbnail.appex` under
`Trivor.app/Contents/PlugIns/`.

Ad-hoc local signatures are not Apple notarization. Developer ID distribution must
sign the complete app, helper and both extensions and notarize the containing package;
see [the release guide](../docs/RELEASE.md).

For local registration diagnostics, inspect the exact extension:

```sh
pluginkit -m -A -D -vv -i com.imboni.trivor.quicklook
pluginkit -m -A -D -vv -i com.imboni.trivor.thumbnail
```

Actual Finder preview testing is required in addition to compilation and signature
checks. `native/SmokeHarness/main.swift` also hosts the real controller for isolated
WebKit testing; its bundle uses the same `Resources/web` and a `SmokeFixturePath`
Info.plist entry. This harness does not prove Finder extension registration.

`npm run build:quicklook:integration` builds a native controller integration app
with camera, compressed-format, glTF resource, error and rapid-replacement checks.
Run its executable with `--automated` for a temporary test window that exits
after reporting to stdout. The thumbnail native tests run with no visible window.
Pass `-- --no-artifacts` to skip writing PNGs and reports to the sandbox cache.
Set `TRIVOR_QL_TEST_STAGING` to use an isolated build directory for either harness.
The thumbnail build also produces a separate
`QLThumbnailGenerator` diagnostic for exercising the registered system provider.
See [test commands and results](../tests/README.md).

## References

- [Apple QuickLookUI](https://developer.apple.com/documentation/quicklookui)
- [Apple: What's New in File Management and Quick Look](https://developer.apple.com/videos/play/wwdc2019/719/)
- Trivor architecture: `docs/large-models.md`, main app `src/viewer.ts`
