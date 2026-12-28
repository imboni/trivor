"""Real WebGL smoke tests with a mocked native IPC boundary.

Run with Vite listening on 1420:
  python3 tests/browser-regressions.py
Requires Python Playwright and an installed Chromium browser. Native conversion
and save-dialog behavior are covered separately by the Rust tests.
"""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import struct
import tempfile

from playwright.sync_api import sync_playwright
from browser_test_support import close_test_browser
from draco_fixture import draco_cube

ROOT = Path(__file__).resolve().parents[1]
BASE = os.environ.get("TRIVOR_TEST_URL", "http://127.0.0.1:1420")


def ui_bundle():
    source = (ROOT / "crates/i18n/src/lib.rs").read_text()
    messages = {
        key: json.loads(value)
        for key, value in re.findall(
            r'\(_, MessageKey::(\w+)\)\s*=>\s*(?:\{\s*)?("(?:[^"\\]|\\.)*")', source
        )
    }
    bundle = {
        key: messages[message]
        for key, message in re.findall(r'(\w+): t\(MessageKey::(\w+)\)', source)
    }
    bundle.update(locale="en", locale_pref="en", theme="dark", theme_pref="system", window_title="Trivor")
    return bundle


def cube_glb():
    # Non-square silhouette and a colored PBR material exercise crop/aspect/color.
    positions = [(-1, -0.6, -0.4), (1, -0.6, -0.4), (1, 0.6, -0.4), (-1, 0.6, -0.4),
                 (-1, -0.6, 0.4), (1, -0.6, 0.4), (1, 0.6, 0.4), (-1, 0.6, 0.4)]
    indices = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
               3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]
    data = struct.pack('<24f', *[v for p in positions for v in p]) + struct.pack('<36H', *indices)
    doc = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
           "nodes": [{"mesh": 0}], "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
           "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [0.7, 0.2, 0.1, 1], "metallicFactor": 0, "roughnessFactor": 0.7}}],
           "buffers": [{"byteLength": len(data)}], "bufferViews": [{"buffer": 0, "byteLength": 96}, {"buffer": 0, "byteOffset": 96, "byteLength": 72}],
           "accessors": [{"bufferView": 0, "componentType": 5126, "count": 8, "type": "VEC3", "min": [-1, -.6, -.4], "max": [1, .6, .4]},
                         {"bufferView": 1, "componentType": 5123, "count": 36, "type": "SCALAR"}]}
    encoded = json.dumps(doc).encode()
    encoded += b' ' * (-len(encoded) % 4)
    return struct.pack('<III', 0x46546C67, 2, 28 + len(encoded) + len(data)) + struct.pack('<II', len(encoded), 0x4E4F534A) + encoded + struct.pack('<II', len(data), 0x004E4942) + data


INIT = r"""
const callbacks = new Map(), listeners = new Map();
let next = 1;
window.__exports = [];
window.__openDialogs = [];
window.__viewerSources = [];
window.__holdExportDialog = false;
window.__pendingExport = null;
window.__releaseExportDialog = value => {
  const finish=window.__pendingExport;
  window.__pendingExport=null;
  window.__holdExportDialog=false;
  finish(value);
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: {label: 'main'}, currentWebview: {label: 'main'} },
  transformCallback(fn) { const id = next++; callbacks.set(id, fn); return id; },
  unregisterCallback(id) { callbacks.delete(id); },
  convertFileSrc(path) { window.__viewerSources.push(path); return new URL('/fixtures/cube.glb', location.origin).href; },
  async invoke(cmd, args = {}, opts = {}) {
    if (cmd === 'plugin:event|listen') { listeners.set(args.event, callbacks.get(args.handler)); return next++; }
    if (cmd === 'get_ui_bundle' || cmd === 'set_theme') return window.__bundle;
    if (cmd === 'get_app_info') return {version:'0.3.0', build_date:'2026-06-03', repository:'', homepage:'', license:'MIT'};
    if (cmd === 'complete_startup') return window.__startupPaths ?? ['/fixtures/cube.glb'];
    if (cmd === 'open_model_dialog' || cmd === 'open_folder_dialog') {
      window.__openDialogs.push(cmd);
      return window.__dialogResult ?? null;
    }
    if (cmd === 'normalize_model_path') return args.path;
    if (cmd === 'resolve_viewer_model_path') return '/viewer-cache/cube-preview.glb';
    if (cmd === 'prepare_viewer_model' && args.path === '/fixtures/broken.glb') throw Error('Invalid model');
    if (cmd === 'prepare_viewer_model') return {path:'/viewer-cache/cube-preview.glb', level:'original', next_level:null};
    if (cmd === 'cancel_viewer_preparation') return null;
    if (cmd === 'path_kind') return args.path === '/组 B' ? 'directory' : 'file';
    if (cmd === 'scan_models_folder' && args.dir === '/组 B') return [
      {path:'/组 B/Bridge.glb',name:'Bridge.glb',format:'glb',file_size:2048},
      {path:'/组 B/Motor.stl',name:'Motor.stl',format:'stl',file_size:4096},
    ];
    if (cmd === 'model_file_size') return 2048;
    if (cmd === 'load_model') return {path:args.path, name:'cube.glb', format:'glb', file_size:2048, vertex_count:8, triangle_count:12, mesh_count:1, material_count:1, materials:[], bounds_w:2, bounds_h:1.2, bounds_d:.8};
    if (cmd === 'viewer_cache_size') return window.__cacheBytes ?? 0;
    if (cmd === 'check_for_updates') return {update_available:false, latest_version:'0.3.0'};
    if (cmd === 'export_model_dialog') {
      window.__exports.push(args);
      if (window.__holdExportDialog) return new Promise(resolve => { window.__pendingExport=resolve; });
      return '/output/' + args.defaultFilename;
    }
    if (cmd === 'save_cutout_batch') {
      const view = new DataView(args.buffer, args.byteOffset, args.byteLength);
      const views = [];
      for (let offset=0; offset<args.length;) {
        const len = view.getUint32(offset, true);
        const blob = new Blob([args.slice(offset+4,offset+4+len)],{type:'image/png'});
        const image=await createImageBitmap(blob);
        views.push([image.width,image.height]);
        image.close();
        offset += 4 + len;
      }
      window.__batch = views;
      return '/output/cube-cutouts';
    }
    if (cmd === 'save_cutout_dialog') {
      window.__cutoutSave = {path:decodeURIComponent(opts.headers['x-trivor-source']), signature:Array.from(args.slice(0,8))};
      if (window.__protected) throw 'MODEL_EXPORT_PROTECTED';
      return '/output/cube.png';
    }
    throw new Error('Unexpected IPC in smoke test: ' + cmd);
  }
};
window.__emit = (event, payload) => listeners.get(event)?.({event, payload});
"""

STATS = r"""async () => {
  const img = document.querySelector('[data-bind=cutout-preview-image]');
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width=img.naturalWidth; canvas.height=img.naturalHeight;
  const ctx=canvas.getContext('2d'); ctx.drawImage(img,0,0);
  const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
  let minX=canvas.width,minY=canvas.height,maxX=-1,maxY=-1,maxAlpha=0;
  for(let y=0;y<canvas.height;y++) for(let x=0;x<canvas.width;x++) {
    const a=pixels[(y*canvas.width+x)*4+3]; maxAlpha=Math.max(maxAlpha,a);
    if(a>1) {minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);}
  }
  const midX=Math.floor(canvas.width/2);
  const midOffset=(Math.floor(canvas.height/2)*canvas.width+midX)*4;
  const center=Array.from(pixels.subarray(midOffset,midOffset+4));
  // Strip compositing can corrupt a band while leaving the center pixel intact.
  let blueRows=0;
  for(let y=0;y<canvas.height;y++){
    const offset=(y*canvas.width+midX)*4;
    if(pixels[offset+3]===255 && pixels[offset+2]>pixels[offset]+10)blueRows++;
  }
  return {width:canvas.width,height:canvas.height,minX,minY,maxX,maxY,maxAlpha,center,blueRows,cornerAlpha:pixels[3],corner:Array.from(pixels.slice(0,4))};
}"""


def check_welcome_motion(page):
    button = page.locator('.welcome-actions [data-action=open]')
    pose = """button => [button, button.querySelector('.folder-lid')].map(el => {
        const {transform, translate, rotate, scale} = getComputedStyle(el);
        return [transform, translate, rotate, scale];
    })"""
    rest = button.evaluate(pose)
    button.hover()
    assert button.evaluate(pose) == rest
    assert page.locator('.empty-prism').evaluate(
        "el => !el.getAnimations({subtree:true}).some(a => a.playState === 'running')")
    page.mouse.move(0, 0)
    page.emulate_media(reduced_motion="no-preference")
    lid_rest = button.evaluate(pose)[1]
    button.hover()
    page.wait_for_function("""rest => {
        const {transform, translate, rotate, scale} = getComputedStyle(document.querySelector('.open-btn .folder-lid'));
        return [transform, translate, rotate, scale].some((value, i) => value !== rest[i]);
    }""", arg=lid_rest, timeout=3000)
    print('PASS Open hover respects reduced motion and live preference changes', flush=True)


def check_panel_motion(page):
    # Sample a partially reopened drawer deterministically, without timing a click
    # against a particular refresh rate. A quick Fit must use its final bounds.
    assert page.evaluate("""() => {
        const app = window.__app;
        const drawer = document.querySelector('.explorer-drawer');
        const toggle = document.querySelector('[data-action=toggle-library]');
        toggle.click();
        drawer.getBoundingClientRect();
        drawer.getAnimations().forEach(a => a.finish());
        toggle.click();
        const slide = drawer.getAnimations().find(a => a.transitionProperty === 'translate');
        if (!slide) return false;
        slide.pause();
        slide.currentTime = slide.effect.getTiming().duration / 4;
        app.syncFramingInsets();
        const midway = app.viewport.framingInsets.left;
        const edge = drawer.getBoundingClientRect().right;
        slide.finish();
        app.syncFramingInsets();
        return drawer.getBoundingClientRect().right > edge
            && Math.abs(app.viewport.framingInsets.left - midway) <= 1;
    }""")
    print('PASS camera framing during a sidebar transition', flush=True)


def check_open_action(page, path):
    state = '() => [window.__app.phase, window.__app.activePath, window.__app.models.length, window.__app.dialogOpen]'
    expected = ['ready', path, 1, False] if path else ['empty', None, 0, False]
    assert page.evaluate(state) == expected
    button = page.locator('[data-action=open]')
    assert button.count() == 1
    assert button.locator('span').inner_text() == 'Open'
    for viewport in ({"width": 1024, "height": 680}, page.viewport_size):
        page.set_viewport_size(viewport)
        button.click()
        assert page.evaluate('window.__openDialogs.splice(0)') == ['open_model_dialog']
        assert page.evaluate(state) == expected, viewport
    for keys, command in [('Meta+o', 'open_model_dialog'), ('Meta+Shift+o', 'open_folder_dialog')]:
        page.keyboard.press(keys)
        assert page.evaluate('window.__openDialogs.splice(0)') == [command]
        assert page.evaluate(state) == expected, keys
    print('PASS unified Open action, shortcuts and cancellation:', expected[0], flush=True)


def check_model_export(page, format_name, result):
    event = 'export-model-gltf' if format_name == 'gltf' else 'export-model'
    before = page.evaluate('window.__exports.length')
    page.evaluate("event => { window.__holdExportDialog=true; window.__emit('menu-action',event); }", event)
    page.wait_for_function('window.__app.modelExporting && window.__pendingExport !== null')
    invocation = page.evaluate('window.__exports.at(-1)')
    assert invocation['sourcePath'] == '/fixtures/cube.glb', invocation
    assert invocation['defaultFilename'] == f'cube.{format_name}', invocation
    assert invocation['format'] == format_name, invocation
    assert invocation.get('accessRequestId'), invocation
    # Either format must share the same guard while a real dialog would be pending.
    page.evaluate("() => { window.__emit('menu-action','export-model'); window.__emit('menu-action','export-model-gltf'); }")
    assert page.evaluate('window.__exports.length') == before + 1
    assert page.evaluate('window.__app.modelExporting')
    page.evaluate('result => window.__releaseExportDialog(result)', result)
    page.wait_for_function('!window.__app.modelExporting')
    toast = page.locator('[data-bind=toast]')
    assert not toast.evaluate("el => el.classList.contains('is-error')")
    assert toast.evaluate("el => el.classList.contains('is-success')") == (result is not None)
    if result is not None:
        assert result in page.locator('[data-bind=toast-text]').inner_text()


def check_reopened_gltf(page, path, index):
    """Load a real backend artifact; do not manufacture a browser-only export."""
    payload = path.read_bytes()
    doc = json.loads(payload)
    views = doc.get('bufferViews', [])
    compressed_views = [view for view in views
                        if 'EXT_meshopt_compression' in view.get('extensions', {})]
    compressed_payload_buffers = {
        view['extensions']['EXT_meshopt_compression']['buffer'] for view in compressed_views
    }
    for section in ('buffers', 'images'):
        for asset_index, asset in enumerate(doc.get(section, [])):
            uri = asset.get('uri')
            assert uri is None or uri.startswith('data:'), (path, section, uri)
            if section == 'buffers':
                references = [view for view in views if view.get('buffer') == asset_index]
                # The meshopt fallback marker is optional. URI-free decoded storage
                # is valid when every reference is supplied by the compressed data.
                virtual = (uri is None and references
                           and asset_index not in compressed_payload_buffers
                           and all(view in compressed_views for view in references))
                if virtual:
                    assert uri is None, (path, asset)
                else:
                    assert uri and ';base64,' in uri, (path, asset)
                    data = base64.b64decode(uri.split(',', 1)[1], validate=True)
                    assert len(data) == asset['byteLength'], (path, len(data), asset)
    if 'compressed' in path.stem.lower():
        assert compressed_views and 'EXT_meshopt_compression' in doc.get('extensionsRequired', []), path
    if 'obj' in path.stem.lower():
        assert len(doc.get('materials', [])) == 2 and len(doc.get('images', [])) == 1, path
    url = f'{BASE}/fixtures/exported-{index}.gltf'
    page.route(url, lambda route: route.fulfill(body=payload, content_type='model/gltf+json'))
    stats = page.evaluate("""async url => {
        const mv=document.querySelector('model-viewer');
        await new Promise((resolve,reject)=>{
            const abort=new AbortController();
            const timer=setTimeout(()=>{abort.abort();reject(new Error('Exported glTF load timed out'));},30000);
            const finish=callback=>{clearTimeout(timer);abort.abort();callback();};
            mv.addEventListener('load',()=>finish(resolve),{once:true,signal:abort.signal});
            mv.addEventListener('error',event=>finish(()=>reject(new Error(event.detail?.sourceError?.message || 'Exported glTF load failed'))),{once:true,signal:abort.signal});
            mv.src=url;
        });
        for(let i=0;i<4;i++) await new Promise(requestAnimationFrame);
        const scene=mv[Object.getOwnPropertySymbols(mv).find(s=>s.description==='scene')];
        let triangles=0,meshes=0;
        const textures=new Set();
        scene.model.traverse(object=>{
            if(!object.isMesh)return;
            meshes++;
            triangles+=(object.geometry.index?.count ?? object.geometry.attributes.position.count)/3;
            for(const material of Array.isArray(object.material)?object.material:[object.material]){
                for(const key of ['map','normalMap','roughnessMap','metalnessMap','emissiveMap','aoMap','alphaMap']){
                    if(material[key]?.image)textures.add(material[key].source);
                }
            }
        });
        const dimensions=mv.getDimensions();
        return {loaded:mv.loaded,meshes,triangles,materials:mv.model.materials.length,
                textureImages:textures.size,dimensions:[dimensions.x,dimensions.y,dimensions.z]};
    }""", url)
    assert stats['loaded'] and stats['triangles'] == 12, (path, stats)
    declared_materials = len(doc.get('materials', []))
    # A material-free STL export uses glTF's implicit default material; the
    # renderer may expose that material even though the JSON declares none.
    assert stats['materials'] in ({declared_materials} if declared_materials else {0, 1}), (path, stats)
    assert all(abs(actual - expected) < .005 for actual, expected in zip(stats['dimensions'], [2, 1.2, .8])), (path, stats)
    if doc.get('images'):
        assert stats['textureImages'] >= 1, (path, stats)
    print('PASS real self-contained glTF reopens:', str(path), json.dumps(stats), flush=True)


def check_library_and_wireframe(page):
    page.locator('[data-action=collapse-explorer]').click()
    page.keyboard.press('Meta+f')
    search = page.locator('[data-bind=library-search]')
    page.wait_for_function("document.activeElement?.dataset.bind==='library-search'")
    page.keyboard.press("Meta+Shift+o")
    assert page.evaluate("window.__openDialogs.splice(0)") == ["open_folder_dialog"]
    page.evaluate('''() => {
        const position={x:200,y:100};
        window.__emit('tauri://drag-enter',{paths:['/组 B'],position});
    }''')
    assert page.locator('.library-drop').is_visible()
    page.evaluate("window.__emit('tauri://drag-leave',{})")
    assert not page.locator('.library-drop').is_visible()
    page.evaluate("window.__emit('tauri://drag-drop',{paths:['/test.xyz'],position:{x:200,y:100}})")
    page.wait_for_function("document.querySelector('[data-bind=toast]').classList.contains('is-error')")
    assert page.evaluate('window.__app.phase==="ready"&&window.__app.activePath==="/fixtures/cube.glb"')
    page.evaluate('''window.__emit('tauri://drag-drop',{
        paths:['/fixtures/cube.glb','/组 A/Bridge.glb','/组 B','/组 B/Bridge.glb','/notes.txt'],
        position:{x:200,y:100}})''')
    page.wait_for_function("window.__app.models.length===4")
    assert page.evaluate("window.__viewerSources.length") == 1
    print('PASS drag feedback, unsupported drop recovery and deduplicated files and folders', flush=True)
    rows = page.locator('[data-action=select-model]')
    assert rows.count() == 4
    search.fill('no match')
    page.evaluate("""window.__emit('open-path',[
        '/fixtures/cube.glb','/组 B/Bridge.glb','/fixtures/cube.glb'])""")
    page.wait_for_function("window.__app.librarySearch.value===''")
    assert rows.count() == 4 and page.evaluate("window.__viewerSources.length") == 1
    print('PASS Finder batch resets filters and keeps the existing foreground model', flush=True)
    search.fill('组 b/ bri GLB')
    assert rows.count() == 1 and rows.first.get_attribute('data-model-path') == '/组 B/Bridge.glb'
    assert page.locator('[data-bind=model-count]').text_content() == '1 / 4'
    search.press('Enter')
    page.wait_for_function('window.__app.phase==="ready"&&window.__app.activePath==="/组 B/Bridge.glb"')
    page.keyboard.press('Meta+f')
    search.fill('not found')
    assert rows.count() == 0 and 'No matching' in page.locator('[data-bind=sidebar]').inner_text()
    search.press('Escape')
    assert rows.count() == 4
    history = page.locator('[data-action=library-recent]')
    history.click()
    assert rows.count() == 2
    assert rows.first.get_attribute('data-model-path') == '/组 B/Bridge.glb'
    page.screenshot(path=str(Path(tempfile.gettempdir()) / 'trivor-library.png'))
    rows.last.click()
    page.wait_for_function('window.__app.phase==="ready"&&window.__app.activePath==="/fixtures/cube.glb"')
    assert rows.first.get_attribute('data-model-path') == '/fixtures/cube.glb'
    history.click()
    assert rows.count() == 4 and page.locator('.lib-folder').count() == 3
    assert not page.evaluate("JSON.stringify(localStorage).includes('Bridge.glb')")
    print('PASS library search, keyboard focus, recent ordering and folder restoration', flush=True)

    toggle = page.locator('[data-action=toggle-wireframe]')
    silhouette = '''async () => {
        const v = window.__app.viewport;
        const bytes = await v.exportCutout({previewGrid:false,showGuides:false},
          {maxLongEdge:256,paddingPx:8,includeShadow:false,superSampling:1,alphaThreshold:1,autoFit:true});
        const image = await createImageBitmap(new Blob([bytes],{type:'image/png'}));
        const canvas = document.createElement('canvas');
        canvas.width=image.width; canvas.height=image.height;
        const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);image.close();
        const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
        let count=0;
        for(let i=3;i<pixels.length;i+=4) if(pixels[i]>1)count++;
        return count;
    }'''
    solid = page.evaluate(silhouette)
    toggle.click()
    assert toggle.get_attribute('aria-pressed') == 'true'
    lines = page.evaluate(silhouette)
    assert 50 < lines < solid / 2, (lines, solid)
    page.screenshot(path=str(Path(tempfile.gettempdir()) / 'trivor-wireframe.png'))
    page.locator('[data-action=settings]').click()
    setting=page.locator('[data-scene-option=wireframe]')
    assert setting.get_attribute('aria-checked') == 'true'
    setting.click()
    page.keyboard.press('Escape')
    assert toggle.get_attribute('aria-pressed') == 'false'
    restored = page.evaluate(silhouette)
    assert abs(solid-restored) < solid * .02, (solid, restored)
    print('PASS real wireframe render, settings sync and restored PNG coverage', lines, solid, restored, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reopen-gltf', type=Path, action='append', default=[],
                        help='Reopen an actual Rust-exported self-contained box fixture (repeatable)')
    args = parser.parse_args()
    with sync_playwright() as p:
        executable = os.environ.get("TRIVOR_CHROME")
        if not executable and Path('/Applications/Google Chrome.app').exists():
            executable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        browser = p.chromium.launch(headless=True, executable_path=executable, args=['--enable-webgl', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 840}, device_scale_factor=1, reduced_motion="reduce")
            errors = []
            requests = []
            page.on('request', lambda req: requests.append(req.url))
            page.route("https://**/*", lambda route: route.abort())
            page.on('pageerror', lambda error: (errors.append(str(error)), print('BROWSER ERROR:', str(error), flush=True)))
            page.on('console', lambda message: print('CONSOLE:', message.text, flush=True) if message.type == 'error' else None)
            page.on('requestfailed', lambda request: print('REQUEST FAILED:', request.url, request.failure, flush=True))
            page.add_init_script('window.isTauri = true; window.__startupPaths = []; window.__bundle = ' + json.dumps(ui_bundle()) + ';' + INIT)
            page.route('**/fixtures/cube.glb', lambda route: route.fulfill(body=cube_glb(), content_type='model/gltf-binary'))
            # Expose the existing instance only in this intercepted test response.
            page.route('**/src/main.ts*', lambda route: route.fulfill(body=route.fetch().text() + '\nwindow.__app = app;', content_type='application/javascript'))
            page.goto(BASE)
            page.wait_for_load_state('networkidle')
            check_welcome_motion(page)
            check_open_action(page, None)
            # Observe even a cached file's loading state without slowing down the model.
            page.evaluate("""() => {
                const monitor = new MutationObserver(() => {
                    const bar = document.querySelector('.overlay.is-loading .load-bar');
                    if (!bar) return;
                    window.__loadingSheen = getComputedStyle(bar, '::after').animationName;
                    const mark = document.querySelector('.workspace-brand img');
                    window.__docking = mark.getAnimations().some(a =>
                        a.effect.getKeyframes().some(frame => frame.transform?.includes('scale')));
                    monitor.disconnect();
                });
                monitor.observe(document.querySelector('.overlay'), {childList: true});
                window.__dialogResult = '/fixtures/cube.glb';
            }""")
            page.locator('[data-action=open]').click()
            assert page.evaluate('window.__openDialogs.splice(0)') == ['open_model_dialog']
            page.evaluate('window.__dialogResult = null')
            try:
                page.wait_for_function('window.__app?.phase === "ready"', timeout=30000)
            except Exception:
                print('LOAD STATE:', page.evaluate('({phase:window.__app?.phase, status:window.__app?.status, failure:window.__app?.loadFailure})'), flush=True)
                raise
            assert page.evaluate("""() => {
                const bar = document.querySelector('.load-bar');
                return window.__docking && window.__loadingSheen && window.__loadingSheen !== 'none'
                    && (!bar || (getComputedStyle(bar, '::after').animationName === 'none'
                        && bar.querySelector('.load-fill').style.transform === 'scaleX(1)'));
            }""")
            page.locator('.workspace-brand img').wait_for(state='visible', timeout=3000)
            assert page.locator('.workspace-bar [data-action=open]').is_visible()
            print('PASS toolbar placement and loading sheen cleanup after model load', flush=True)
            assert page.evaluate('customElements.get("model-viewer").meshoptDecoderLocation').endswith('/meshopt_decoder.js')
            print('PASS model loads with bundled meshopt decoder', flush=True)
            check_open_action(page, '/fixtures/cube.glb')
            check_panel_motion(page)
            check_library_and_wireframe(page)

            page.locator('[data-action=settings]').click()
            page.locator('[data-appearance-preset]').select_option('warm')
            page.locator('[data-appearance-opacity]').evaluate("el => { el.value = 50; el.dispatchEvent(new Event('input', {bubbles:true})); }")
            assert page.locator('[data-appearance-value]').inner_text() == '50%'
            assert page.evaluate('window.__app.sceneOptions.get().modelOpacity') == .5
            page.locator('[data-action=reset-appearance]').click()
            assert page.evaluate('window.__app.sceneOptions.get().modelOpacity') == 1
            assert page.evaluate('window.__app.sceneOptions.get().colorPreset') == 'original'
            page.keyboard.press('Escape')
            print('PASS live opacity and reset appearance', flush=True)

            assert page.evaluate("window.__viewerSources.includes('/viewer-cache/cube-preview.glb')")
            check_model_export(page, 'glb', '/output/cube.glb')
            check_model_export(page, 'gltf', '/output/cube.gltf')
            check_model_export(page, 'gltf', None)
            # A cancelled native dialog must allow a later export to start.
            check_model_export(page, 'gltf', '/output/cube-after-cancel.gltf')
            print('PASS GLB/glTF menus use original source, format and filename; success/cancel reset busy state', flush=True)

            page.locator('[data-action=toggle-cutout-mode]').click()
            page.wait_for_function("document.querySelector('.cutout-frame-guide') && !document.querySelector('.cutout-frame-guide').classList.contains('hidden')", timeout=15000)
            results=[]
            for size, sampling, viewport in [(2048, 1, (1280, 840)), (4096, 2, (800, 600))]:
                page.set_viewport_size({'width':viewport[0], 'height':viewport[1]})
                page.locator('[data-bind=cutout-max-edge]').select_option(str(size))
                page.locator('[data-bind=cutout-supersampling]').set_checked(sampling == 2)
                page.locator('[data-action=run-cutout-export]').click()
                page.wait_for_function('window.__app.cutoutPreviewOpen && !window.__app.cutoutExporting', timeout=60000)
                stats=page.evaluate(STATS)
                assert max(stats['width'], stats['height']) == size, stats
                assert stats['cornerAlpha'] == 0 and stats['maxAlpha'] == 255, stats
                assert 13 <= stats['minX'] <= 19 and 13 <= stats['minY'] <= 19, stats
                assert stats['center'][0] > stats['center'][2] and stats['center'][0] > 50, stats
                assert stats['blueRows'] == 0, stats
                results.append(stats)
                page.screenshot(path=str(Path(tempfile.gettempdir()) / f'trivor-cutout-{size}.png'))
                page.locator('[data-action=cutout-preview-cancel]').click()
            print('PASS 2048/1x and 4096/2x PNG export at different window sizes:', json.dumps(results), flush=True)
            # Appearance must survive real shader compilation and PNG color conversion.
            for preset, opacity in [('clay', 1), ('original', .5), ('original', 1)]:
                page.evaluate("([preset, opacity]) => { const app=window.__app; app.sceneOptions.set({colorPreset:preset, modelOpacity:opacity}); app.applySceneOptions(); }", [preset, opacity])
                page.locator('[data-bind=cutout-max-edge]').select_option('2048')
                page.locator('[data-bind=cutout-supersampling]').set_checked(False)
                page.locator('[data-action=run-cutout-export]').click()
                page.wait_for_function('window.__app.cutoutPreviewOpen && !window.__app.cutoutExporting', timeout=60000)
                stats=page.evaluate(STATS)
                if preset == 'clay':
                    assert max(stats['center'][:3]) - min(stats['center'][:3]) < 15, stats
                elif opacity == .5:
                    assert 120 <= stats['center'][3] <= 135, stats
                    assert all(abs(stats['center'][i] - results[0]['center'][i]) < 5 for i in range(3)), stats
                else:
                    assert stats['center'] == results[0]['center'], stats
                page.locator('[data-action=cutout-preview-cancel]').click()
            print('PASS clay shaders, transparent PNG color, original material restoration', flush=True)

            settings_button = page.locator('[data-action=cutout-settings]')
            page.set_viewport_size({'width':1024, 'height':680})
            settings_button.click()
            prefs = page.locator('dialog.cutout-settings')
            prefs.locator('[name=crop]').select_option('viewport')
            assert prefs.locator('[name=paddingPx]').is_disabled()
            page.keyboard.press('Escape')
            assert page.evaluate('window.__app.cutoutMode && window.__app.cutoutUserOptions.crop==="silhouette"')
            settings_button.click()
            prefs.locator('[name=crop]').select_option('viewport')
            prefs.locator('[name=background]').select_option('solid')
            prefs.locator('[name=color]').fill('#3478ab')
            prefs.locator('[name=autoFit]').check()
            page.screenshot(path=str(Path(tempfile.gettempdir()) / 'cutout-settings.png'))
            prefs.locator('[type=submit]').click()
            assert page.evaluate('JSON.parse(localStorage.getItem("trivor.cutout.export.v1")).color === "#3478ab"')
            page.locator('[data-bind=cutout-max-edge]').select_option('1024')
            camera = page.evaluate('window.__app.viewport.captureLiveCamera()')
            page.locator('[data-action=run-cutout-export]').click()
            page.wait_for_function('window.__app.cutoutPreviewOpen && !window.__app.cutoutExporting', timeout=60000)
            stats = page.evaluate(STATS)
            assert stats['width'] == 1024 and abs(stats['height'] - 680) <= 2, stats
            assert stats['corner'] == [52, 120, 171, 255], stats
            restored = page.evaluate('window.__app.viewport.captureLiveCamera()')
            assert all(abs(v-restored[key]) < .001 for key,v in camera.items()), (camera,restored)
            page.locator('[data-action=cutout-preview-cancel]').click()
            print('PASS settings cancellation, viewport pixels, solid fill and camera restoration', flush=True)

            settings_button.click()
            prefs.locator('[data-action=reset-cutout]').click()
            prefs.locator('[name=paddingPx]').fill('32')
            prefs.locator('[type=submit]').click()
            for preset,hue in [('mono',0),('original',120),('original',-120),('contrast',0),('vintage',0)]:
                page.evaluate("""([colorPreset,hue]) => {
                    const app=window.__app;
                    app.sceneOptions.set({colorPreset,hue});
                    app.applySceneOptions();
                }""", [preset,hue])
                page.locator('[data-action=run-cutout-export]').click()
                page.wait_for_function('window.__app.cutoutPreviewOpen && !window.__app.cutoutExporting', timeout=60000)
                stats=page.evaluate(STATS)
                rgb=stats['center'][:3]
                assert 29 <= stats['minX'] <= 35 and 29 <= stats['minY'] <= 35, stats
                if preset == 'mono':
                    assert max(rgb) - min(rgb) < 16, stats
                elif hue:
                    assert rgb.index(max(rgb)) == (1 if hue > 0 else 2), stats
                else:
                    assert rgb != results[0]['center'][:3] and stats['center'][3]==255, stats
                page.locator('[data-action=cutout-preview-cancel]').click()
            print('PASS shader presets, live hue changes and 32px transparent padding', flush=True)

            settings_button.click()
            prefs.locator('[data-preset=presentation]').click()
            assert prefs.locator('[name=background]').input_value() == 'solid'
            prefs.locator('[data-preset=original]').click()
            assert prefs.locator('[name=includeGuides]').is_checked()
            prefs.locator('[data-preset=design]').click()
            assert not prefs.locator('[name=includeShadow]').is_checked()
            assert prefs.locator('[name=crop]').input_value() == 'silhouette'
            assert prefs.locator('[name=background]').input_value() == 'transparent'
            assert not prefs.evaluate("el=>el.scrollWidth>el.clientWidth||el.scrollHeight>el.clientHeight")
            prefs.locator('.batch-trigger').click()
            page.wait_for_function('!window.__app.cutoutExporting', timeout=60000)
            views=page.evaluate('window.__batch')
            assert views and len(views)==4 and all(max(v)==1024 for v in views),views
            assert views[0]==views[2] and views[1]==views[3] and views[0][0]>views[1][0], views
            assert page.evaluate('window.__app.viewport.captureLiveCamera()')==restored
            print('PASS four orthographic PNG views, preserved camera and preset controls', views, flush=True)

            cancelled = page.evaluate("""async () => {
                const app=window.__app;
                const original=app.viewport.exportCutout;
                let finish;
                app.viewport.exportCutout=() => new Promise(resolve => { finish=resolve; });
                try {
                    const pending=app.beginCutoutExport();
                    while (!finish) await new Promise(requestAnimationFrame);
                    app.setCutoutMode(false);
                    finish(new Uint8Array([1,2,3]));
                    await pending;
                    return !app.cutoutPreviewOpen && app.cutoutPendingBytes === null;
                } finally { app.viewport.exportCutout=original; }
            }""")
            assert cancelled
            print('PASS cancelled export cannot reopen stale preview', flush=True)
            page.evaluate("window.__app.setCinemaMode(true)")
            cinema = page.locator('[data-action=cinema-cutout]')
            cinema.click()
            assert page.evaluate('window.__app.cutoutMode && !window.__app.viewport.isAutoRotateActive()')
            settings_button.wait_for(state='visible', timeout=5000)
            settings_button.click()
            page.keyboard.press('Escape')
            page.keyboard.press('Escape')
            assert page.evaluate('!window.__app.cutoutMode && window.__app.viewport.isAutoRotateActive()')
            page.keyboard.press('Escape')
            assert page.evaluate('!window.__app.cinemaMode')
            # Capture the generated ClipboardItem without touching the user's clipboard.
            page.evaluate("""() => {
              Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
                write: async ([item]) => { const blob=await item.getType('image/png'); window.__copiedBytes=blob.size; }
              }});
            }""")
            page.keyboard.press('Meta+Shift+c')
            page.wait_for_function('window.__copiedBytes>0 && !window.__app.cutoutExporting', timeout=30000)
            assert not page.evaluate('window.__app.cutoutPreviewOpen')
            page.evaluate("() => { navigator.clipboard.write=async()=>{throw new Error('denied')}; }")
            page.keyboard.press('Meta+Shift+c')
            page.wait_for_function('window.__app.cutoutPreviewOpen && !window.__app.cutoutExporting', timeout=30000)
            page.evaluate('window.__protected=true')
            page.locator('[data-action=cutout-preview-continue]').click()
            page.wait_for_function('document.querySelector("[data-bind=toast-text]").textContent === window.__bundle.model_export_protected')
            assert page.evaluate('window.__app.cutoutPreviewOpen')
            assert page.evaluate('window.__cutoutSave') == {'path':'/fixtures/cube.glb', 'signature':[137,80,78,71,13,10,26,10]}
            page.evaluate('window.__protected=false')
            page.locator('[data-action=cutout-preview-continue]').click()
            page.wait_for_function('!window.__app.cutoutPreviewOpen')
            print('PASS binary PNG save, source conflict and retry', flush=True)
            print('PASS cinema rotation and direct copy with denied clipboard fallback', flush=True)
            with tempfile.TemporaryDirectory() as tmp:
                asset = draco_cube(Path(tmp), cube_glb())
            page.route("**/fixtures/draco.glb", lambda route: route.fulfill(body=asset, content_type="model/gltf-binary"))
            dimensions = page.evaluate("""async () => {
                const mv = document.querySelector('model-viewer');
                await new Promise((resolve, reject) => {
                    const timeout = setTimeout(() => reject(Error('Draco timeout')), 15000);
                    mv.addEventListener('load', () => { clearTimeout(timeout); resolve(); }, {once:true});
                    mv.addEventListener('error', () => reject(Error('Draco decode failed')), {once:true});
                    mv.src='/fixtures/draco.glb';
                });
                const {x,y,z} = mv.getDimensions();
                return [x,y,z];
            }""")
            assert all(abs(a-b)<.002 for a,b in zip(dimensions,[2,1.2,.8])),dimensions
            assert any('/decoders/draco/draco_decoder.wasm' in u for u in requests),requests
            assert not any('gstatic.com' in u for u in requests),requests
            print('PASS Draco loads from the app with external network blocked', flush=True)
            for index, path in enumerate(args.reopen_gltf):
                check_reopened_gltf(page, path, index)
            page.evaluate('window.__cacheBytes = 4096')
            page.locator('[data-action=settings]').click()
            assert page.evaluate("document.activeElement.dataset.action === 'close-settings'")
            page.locator('[data-action=open]').evaluate('button => button.focus()')
            assert page.evaluate("document.activeElement.dataset.action === 'close-settings'")
            page.locator('[data-action=clear-cache]').scroll_into_view_if_needed()
            page.locator('[data-action=clear-cache]').click()
            page.locator('[data-action=clear-cache-cancel]').wait_for(state='visible', timeout=3000)
            page.keyboard.press('Escape')
            assert page.evaluate('__app.settingsOpen && !__app.cacheConfirmOpen')
            page.keyboard.press('Escape')
            assert page.evaluate("!__app.settingsOpen && document.activeElement.dataset.action === 'settings'")
            print('PASS settings focus and one-layer Escape dismissal', flush=True)
            # Failed loads must leave cinema mode and keep the toolbar accessible.
            page.evaluate("window.__dialogResult = '/fixtures/broken.glb'; __app.setCinemaMode(true)")
            page.keyboard.press('Meta+o')
            page.locator('[data-action=dismiss-error]').click(timeout=8000)
            assert page.evaluate('!__app.cinemaMode && __app.phase === "empty" && __app.models.length > 0')
            assert page.evaluate('window.__openDialogs.splice(0)') == ['open_model_dialog']
            page.evaluate('window.__dialogResult = null')
            page.locator('[data-action=open]').click(timeout=3000)
            assert page.evaluate('window.__openDialogs.splice(0)') == ['open_model_dialog']
            page.locator('[data-action=clear-library]').click()
            page.locator('[data-action=clear-library-confirm]').click()
            check_open_action(page, None)
            print('PASS Open after dismissing a failed model and clearing the library', flush=True)
            page.emulate_media(reduced_motion="reduce")
            page.evaluate("window.__dialogResult = '/组 B'")
            page.locator('[data-action=open]').click()
            assert page.evaluate('window.__openDialogs.splice(0)') == ['open_model_dialog']
            page.wait_for_function('__app.phase === "ready" && __app.activePath === "/组 B/Bridge.glb"')
            assert page.locator('.workspace-brand img').evaluate("el => !el.getAnimations().length")
            assert page.evaluate('__app.models.map(m => m.path).sort()') == ['/组 B/Bridge.glb', '/组 B/Motor.stl']
            print('PASS unified Open accepts a folder and loads its first model', flush=True)
            assert not errors, errors
            print('PASS no uncaught browser errors', flush=True)
        finally:
            close_test_browser(p, browser)


if __name__ == '__main__':
    main()
