"""Verify the packaged cutout renderer in macOS WebKit after npm run build.

Run python3 tests/macos-cutout.py on a Mac with Swift and the Python Playwright
package used by browser-regressions.py. No browser download or Vite server
is needed. Only the temporary copy of the app gets an IPC mock and test hook.
"""
import argparse
import html
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
TEST = Path(__file__).with_suffix('')
sys.dont_write_bytecode = True

PROBE = """
const report = value => window.webkit.messageHandlers.cutout.postMessage(value);
window.addEventListener('error', e => report({error: e.message || 'Script error'}));
window.addEventListener('unhandledrejection', e => report({error: String(e.reason)}));
window.__startupPaths = [];
window.isTauri = true;
window.__TAURI_INTERNALS__.convertFileSrc = () => 'tauri://localhost/fixtures/cube.glb';

async function probe() {
  const find = action => document.querySelector('[data-action=' + action + ']');
  const assertHit = button => {
    const rect = button.getBoundingClientRect();
    if (!button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)))
      throw Error('Blocked open action ' + button.dataset.action);
  };
  for (let i = 0; i < 100 && !document.querySelector('.is-welcome [data-action=open]'); i++)
    await new Promise(resolve => setTimeout(resolve, 100));
  await document.querySelector('.empty-mark').decode();
  await new Promise(resolve => setTimeout(resolve, 500));
  if (document.querySelectorAll('[data-action=open]').length !== 1)
    throw Error('Expected one Open action');
  assertHit(find('open'));
  find('open').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  if (window.__app.phase !== 'empty' || window.__app.dialogOpen)
    throw Error('Cancelling Open did not restore the welcome state');
  window.__dialogResult = '/fixtures/cube.glb';
  find('open').click();
  if (window.__openDialogs.join() !== 'open_model_dialog,open_model_dialog')
    throw Error('Unexpected dialog order ' + window.__openDialogs);
  for (let i = 0; i < 300 && window.__app?.phase !== 'ready'; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const app = window.__app;
  if (app?.phase !== 'ready') throw Error('Cube did not load: ' + app?.status);
  assertHit(find('open'));
  app.setCutoutMode(true);
  const pose = () => JSON.stringify(app.viewport.captureLiveCamera());
  const before = pose();
  for (const [edge, sampling] of [[1024, 1], [2048, 2], [4096, 2]]) {
    Object.assign(app.cutoutUserOptions, {maxLongEdge: edge, superSampling: sampling, output: 'preview'});
    await app.beginCutoutExport();
    if (!app.cutoutPreviewOpen || !app.cutoutPendingBytes) throw Error('No PNG at ' + edge);
    // Pass the actual export bytes to ImageIO. Repainting the image through
    // WebKit would test the same canvas implementation twice.
    const png = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([app.cutoutPendingBytes], {type: 'image/png'}));
    });
    report({edge, png});
    document.querySelector('[data-action=cutout-preview-cancel]').click();
  }
  Object.assign(app.cutoutUserOptions, {maxLongEdge: 1024, superSampling: 1});
  await app.beginCutoutExport(false, true);
  const views = window.__batch;
  if (views?.length !== 4 || !views.every(v => Math.max(...v) === 1024)
      || views[0].join() !== views[2].join() || views[1].join() !== views[3].join()
      || views[0][0] <= views[1][0]) throw Error('Unexpected batch ' + JSON.stringify(views));
  if (pose() !== before) throw Error('Export moved the live camera');
  report({batch: views});
}
window.addEventListener('load', () => probe().catch(e => report({error: String(e)})));
"""


def prepare(dist, site):
    smoke = runpy.run_path(str(ROOT / 'tests/browser-regressions.py'))
    shutil.copytree(dist, site)
    (site / 'fixtures').mkdir(exist_ok=True)
    (site / 'fixtures/cube.glb').write_bytes(smoke['cube_glb']())
    page = (site / 'index.html').read_text()
    bundle = re.search(r'<script[^>]+src="/(assets/index-[\w-]+\.js)"', page)
    if not bundle:
        raise RuntimeError('Cannot find the built app module. Run npm run build.')
    module = site / bundle[1]
    source = module.read_text()
    # Vite minifies the variable name. Locate the actual app startup call.
    match = re.search(r'([\w$]+)\.start\(\);\s*(?=export\s*\{|$)', source)
    if not match:
        raise RuntimeError('App startup changed. Update the temporary test hook.')
    module.write_text(source + '\nwindow.__app = ' + match[1] + ';\n')
    (site / 'probe.js').write_text('window.__bundle=' + json.dumps(smoke['ui_bundle']()) +
                                   ';\n' + smoke['INIT'] + PROBE)
    csp = json.loads((ROOT / 'src-tauri/tauri.conf.json').read_text())['app']['security']['csp']
    meta = '<meta http-equiv="Content-Security-Policy" content="' + html.escape(csp) + '">'
    (site / 'index.html').write_text(page.replace('<head>', '<head>' + meta + '<script src="/probe.js"></script>', 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=ROOT / 'dist')
    parser.add_argument('--output', type=Path, help='Keep the isolated run under this directory')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('WKWebView requires macOS')
    if not (args.dist / 'index.html').is_file():
        parser.error('Run npm run build before this test')

    def run(work):
        site = work / 'site'
        prepare(args.dist, site)
        binary = work / 'macos-cutout'
        subprocess.run(['swiftc', '-O', '-module-cache-path', work / 'swift-cache',
                        TEST / 'main.swift', '-o', binary], check=True, timeout=180)
        subprocess.run([binary, site], check=True, timeout=110)

    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
        run(Path(tempfile.mkdtemp(prefix='cutout-', dir=args.output)))
    else:
        with tempfile.TemporaryDirectory(prefix='trivor-cutout-') as work:
            run(Path(work))


if __name__ == '__main__':
    main()
