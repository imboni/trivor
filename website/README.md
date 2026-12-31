# Trivor product site

Self-contained static landing page (`index.html`, `styles.css`, `main.js`, `camera.js`, `assets/`). No build step. Release metadata is checked against the app's `package.json` version.

## Assets

| File | Purpose |
|------|---------|
| `assets/prism.png` | 144 px rendition of the app’s glass prism for the header and favicon |
| `assets/terrain.svg` | Wireframe landscape from the app welcome screen |
| `assets/clouds.webp`, `assets/stars.svg` | Pre-rendered volumetric clouds and star field |
| `assets/aster.webp` | Initial astronaut pose, generated from the WebGL demo for loading and static fallback |
| `assets/orbit.webp` | Original camera render retained for existing links |
| `assets/fonts/` | Inter and JetBrains Mono web fonts with their OFL licenses |
| `assets/logo.png` | Original mark retained for existing links |
| `assets/screenshot-dark.png` | Dark theme screenshot (PNG fallback) |
| `assets/screenshot-dark.webp` | Dark theme screenshot (preferred) |
| `assets/screenshot-light.png` | Light theme screenshot (PNG fallback) |
| `assets/screenshot-light.webp` | Light theme screenshot (preferred) |

The workspace preview uses a 1920 × 1131 WebP screenshot with a PNG fallback for each theme. On narrow screens the larger view scrolls horizontally.

The WebGL 2 demo generates three original models locally. Use the previous and next buttons to switch between Aster (astronaut), Orbit (camera) and Flux (trefoil). Drag or use the arrow keys to rotate. Home resets the view. The toolbar exports the canvas in its current pose as a transparent PNG. Rotation only runs on request and pauses when the canvas leaves the viewport. Reduced motion disables the wireframe wipe, idle float, entrance effects and scroll parallax. Export during a wipe immediately completes the selected mode. The demo does not accept user files.

## Local preview

```bash
cd website
python3 -m http.server 8080
# open http://localhost:8080
```

From the repository root in a second terminal, run the browser checks with Python Playwright, Chromium and Pillow installed. `TRIVOR_CHROME` can select a different Chrome executable.

```bash
node scripts/check-website-release.mjs
python3 tests/browser-website.py http://127.0.0.1:8080/
```

## Deploy

Pushes to `main` that touch `website/**` deploy via [.github/workflows/pages.yml](../.github/workflows/pages.yml).
Publishing an app release or tag alone does not deploy this page.

Site URL: https://imboni.github.io/trivor/

Wait for **Deploy website** to succeed for the website commit, then verify the
live version, both languages, release notes and download link. A manual redeploy
is available with `gh workflow run pages.yml --ref main`. If old content remains,
check the served HTML and JavaScript with the browser cache disabled.

## Release updates

For every app release:

1. Update the English content and metadata in [index.html](./index.html) and the matching Chinese strings in [main.js](./main.js). Review the version badge, feature descriptions, format limits and installation guidance.
2. Set the HTML root's `data-site-version` to the app's package version. Update the HTML link marked `data-href="release-notes"` and `RELEASE_NOTES_URL` in `main.js` to `https://github.com/imboni/trivor/releases/tag/v{version}`. Update the HTML resource URLs to `main.js?v={version}` and `styles.css?v={version}` so a new release does not reuse an older release's cached script or stylesheet. Keep the download destination on `/releases/latest`. For site updates between releases, increment the optional `&amp;rev=2` suffix on both entry points. The WebGL module inherits the same query.
3. From the repository root, run `node scripts/check-website-release.mjs`. This dependency-free check runs before dependency installation in release CI and rejects mismatched version markers, release notes URLs or JavaScript/CSS version queries. It does not validate the meaning of the release copy or the live deployment.
4. Preview both languages and themes at desktop and mobile widths. Check links, local image loading and browser errors, then push to `main` and verify Pages as above.

The full app release checklist is in [docs/RELEASE.md](../docs/RELEASE.md).

## Customize

- [English copy and navigation](./index.html)
- [Chinese copy and interactions](./main.js)
- [Theme and layout](./styles.css)
- [Model geometry and shaders](./camera.js)
