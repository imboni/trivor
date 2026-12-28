"""STL export UI regression checks with a mocked native save/conversion boundary.

Run with Vite listening on 1420 (or set TRIVOR_TEST_URL):
  python3 tests/browser-stl-export.py --output /private/tmp/trivor-stl-export
A tiny generated GLB uses the real viewer. Rust export tests cover STL geometry;
neither suite exercises the native file dialog UI.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright
from browser_test_support import close_test_browser

spec = importlib.util.spec_from_file_location('smoke', Path(__file__).with_name('browser-regressions.py'))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
ROOT = Path(__file__).resolve().parents[1]
SOURCE = '/fixtures/source-model.glb'


def ui_bundle(locale='en'):
    bundle = smoke.ui_bundle()
    if locale == 'zh-Hans':
        source = (ROOT / 'crates/i18n/src/lib.rs').read_text()
        messages = {key: json.loads(value) for key, value in re.findall(
            r'\(Locale::ZhHans, MessageKey::(\w+)\)\s*=>\s*(?:\{\s*)?("(?:[^"\\]|\\.)*")', source)}
        for key, message in re.findall(r'(\w+): t\(MessageKey::(\w+)\)', source):
            if message in messages:
                bundle[key] = messages[message]
    bundle.update(locale=locale, locale_pref=locale)
    return bundle


INIT = r"""
const callbacks=new Map(),listeners=new Map();let sequence=1;
window.__exportCalls=[];window.__viewerSources=[];
window.__exportMode='success';window.__exportError='';window.__pendingExport=null;
window.__finishExport=(value,error=null)=>{
 const pending=window.__pendingExport;window.__pendingExport=null;
 if(!pending)throw Error('No pending export');
 if(error!==null)pending.reject(error);else pending.resolve(value);
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
window.__TAURI_INTERNALS__={
 metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
 transformCallback(fn){const id=sequence++;callbacks.set(id,fn);return id;},
 unregisterCallback(id){callbacks.delete(id);},
 convertFileSrc(path){window.__viewerSources.push(path);return new URL('/fixtures/cube.glb',location.origin).href;},
 async invoke(cmd,args={}){
  if(cmd==='plugin:event|listen'){listeners.set(args.event,callbacks.get(args.handler));return sequence++;}
  if(cmd==='get_ui_bundle'||cmd==='set_theme'||cmd==='set_locale')return window.__bundle;
  if(cmd==='get_app_info')return {version:'0.5.0',build_date:'2026-10-31',repository:'',homepage:'',license:'MIT'};
  if(cmd==='complete_startup')return ['/fixtures/source-model.glb'];
  if(cmd==='normalize_model_path')return args.path;
  if(cmd==='path_kind')return 'file';
  if(cmd==='model_file_size')return 4096;
  if(cmd==='load_model')return {path:args.path,name:args.path.split('/').at(-1),format:'glb',file_size:4096,vertex_count:8,triangle_count:12,mesh_count:1,material_count:1,materials:[],bounds_w:2,bounds_h:1.2,bounds_d:.8};
  if(cmd==='prepare_viewer_model')return {path:'/viewer-cache/source-preview.glb',level:'original',next_level:null};
  if(cmd==='cancel_viewer_preparation')return null;
  if(cmd==='viewer_cache_size')return 0;
  if(cmd==='check_for_updates')return {update_available:false};
  if(cmd==='export_model_dialog'){
   window.__exportCalls.push(args);
   if(window.__exportMode==='hold')return new Promise((resolve,reject)=>{window.__pendingExport={resolve,reject};});
   if(window.__exportMode==='error')throw window.__exportError;
   if(window.__exportMode==='cancel')return null;
   return '/output/'+args.defaultFilename;
  }
  throw Error('Unexpected STL test IPC '+cmd);
 }
};
window.__emit=(event,payload)=>listeners.get(event)?.({event,payload});
"""


def open_dialog(page):
    page.evaluate("window.__emit('menu-action','export-model-stl')")
    dialog = page.locator('[data-bind=stl-export-dialog]')
    dialog.wait_for(state='visible')
    return dialog


def export_count(page):
    return page.evaluate('window.__exportCalls.length')


def wait_export_done(page):
    page.wait_for_function('!window.__app.modelExporting')


def assert_clickable(locator):
    rect = locator.bounding_box()
    assert rect and rect['width'] > 0 and rect['height'] > 0
    assert locator.evaluate('''el=>{
      const r=el.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return hit===el||el.contains(hit);
    }'''), 'Control is obscured: '+str(locator)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=Path(tempfile.gettempdir()) / 'trivor-stl-export')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    results = []

    def passed(name, **details):
        results.append({'check': name, **details})
        print('PASS', name, json.dumps(details), flush=True)

    with sync_playwright() as p:
        executable = os.environ.get('TRIVOR_CHROME')
        if not executable and Path('/Applications/Google Chrome.app').exists():
            executable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        browser = p.chromium.launch(headless=True, executable_path=executable,
            args=['--enable-webgl', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        page = None
        try:
            page = browser.new_page(viewport={'width': 1280, 'height': 840}, device_scale_factor=1)
            errors, external = [], []
            page.on('pageerror', lambda error: errors.append(str(error)))
            origin = urlparse(smoke.BASE).netloc

            def route_assets(route):
                url = urlparse(route.request.url)
                if url.scheme in ('http', 'https') and url.netloc != origin:
                    external.append(route.request.url)
                    route.abort()
                else:
                    route.continue_()

            page.route('**/*', route_assets)
            page.route('**/fixtures/cube.glb', lambda route: route.fulfill(body=smoke.cube_glb(), content_type='model/gltf-binary'))
            page.route('**/src/main.ts*', lambda route: route.fulfill(body=route.fetch().text()+'\nwindow.__app=app;', content_type='application/javascript'))
            page.add_init_script('window.__bundle='+json.dumps(ui_bundle())+';'+INIT)
            page.goto(smoke.BASE, wait_until='networkidle')
            page.wait_for_function('window.__app?.phase==="ready"', timeout=30000)
            assert page.evaluate("window.__viewerSources.includes('/viewer-cache/source-preview.glb')")
            passed('source asset rendered through a distinct prepared preview')

            dialog = open_dialog(page)
            scale = page.locator('[data-bind=stl-scale]')
            cancel = page.locator('[data-action=stl-export-cancel]')
            confirm = page.locator('[data-action=stl-export-confirm]')
            assert scale.input_value() == '1'
            assert set(scale.locator('option').evaluate_all('els=>els.map(el=>el.value)')) == {'1', '1000'}
            copy = dialog.inner_text().lower()
            for concept in ('stl', 'material', 'texture', 'animation'):
                assert concept in copy, (concept, copy)
            assert 'static' in copy and 'default scene' in copy and 'current animation frame' in copy
            assert ('unit' in copy), copy
            assert export_count(page) == 0
            assert dialog.evaluate('el=>el.contains(document.activeElement)'), 'Opening should focus the dialog'
            passed('explicit format-loss and default-pose notice precedes conversion')

            cancel.click()
            dialog.wait_for(state='hidden')
            assert export_count(page) == 0
            assert not page.evaluate('window.__app.modelExporting')
            passed('cancel closes without invoking native export')

            open_dialog(page)
            page.keyboard.press('Escape')
            dialog.wait_for(state='hidden')
            assert export_count(page) == 0
            assert not dialog.evaluate('el=>el.contains(document.activeElement)'), 'Escape must not leave focus in a hidden dialog'
            passed('Escape dismisses and releases dialog focus')

            open_dialog(page)
            page.mouse.click(5, 5)
            dialog.wait_for(state='hidden')
            assert export_count(page) == 0
            passed('backdrop dismisses without exporting')

            open_dialog(page)
            for _ in range(8):
                page.keyboard.press('Tab')
                # Native Chromium dialogs may send Tab to browser chrome (body
                # as activeElement), but never to inert background app controls.
                assert dialog.evaluate('el=>el.contains(document.activeElement)||document.activeElement===document.body'), 'Tab reached a background control'
            if page.evaluate('document.activeElement===document.body'):
                page.keyboard.press('Tab')
                assert dialog.evaluate('el=>el.contains(document.activeElement)')
            page.keyboard.press('Shift+Tab')
            assert dialog.evaluate('el=>el.contains(document.activeElement)||document.activeElement===document.body')
            page.locator('[data-action=settings]').evaluate('el=>el.focus()')
            assert not page.locator('[data-action=settings]').evaluate('el=>el===document.activeElement')
            cancel.click()
            passed('native modal focus keeps background app controls inert')

            for multiplier in (1, 1000):
                before = export_count(page)
                open_dialog(page)
                assert scale.input_value() == '1', 'Each export begins with original numeric units'
                scale.select_option(str(multiplier))
                page.evaluate("window.__exportMode='hold'")
                confirm.click()
                page.wait_for_function('window.__pendingExport!==null&&window.__app.modelExporting')
                invocation = page.evaluate('window.__exportCalls.at(-1)')
                assert invocation['sourcePath'] == SOURCE, invocation
                assert invocation['defaultFilename'] == 'source-model.stl', invocation
                assert invocation['format'] == 'stl' and invocation['stlScale'] == multiplier, invocation
                assert invocation.get('accessRequestId'), invocation
                page.evaluate("""()=>{
                  window.__emit('menu-action','export-model-stl');
                  window.__emit('menu-action','export-model');
                  window.__emit('menu-action','export-model-gltf');
                  document.querySelector('[data-action=stl-export-confirm]').click();
                }""")
                assert export_count(page) == before + 1
                page.evaluate("window.__finishExport('/output/source-model.stl')")
                wait_export_done(page)
                dialog.wait_for(state='hidden')
                assert '/output/source-model.stl' in page.locator('[data-bind=toast-text]').inner_text()
                passed('original source and unit scale reach one native save request', scale=multiplier, invocation=invocation)

            open_dialog(page)
            page.evaluate("window.__exportMode='cancel'")
            before = export_count(page)
            confirm.click()
            page.wait_for_function('count=>window.__exportCalls.length===count+1&&!window.__app.modelExporting', arg=before)
            dialog.wait_for(state='hidden')
            assert not page.locator('[data-bind=toast]').evaluate("el=>el.classList.contains('is-error')")
            open_dialog(page)
            cancel.click()
            passed('cancelling the native save dialog clears busy state and allows retry')

            # Never let a confirmation prepared for one model silently export another.
            open_dialog(page)
            before = export_count(page)
            page.evaluate("window.__app.openPath('/fixtures/replacement.glb',{addToList:true})")
            page.wait_for_function('window.__app.phase==="ready"&&window.__app.activePath==="/fixtures/replacement.glb"')
            dialog.wait_for(state='hidden')
            page.locator('[data-action=stl-export-confirm]').evaluate('el=>el.click()')
            assert export_count(page) == before
            page.evaluate('path=>window.__app.openPath(path)', SOURCE)
            page.wait_for_function('path=>window.__app.phase==="ready"&&window.__app.activePath===path', arg=SOURCE)
            passed('model replacement invalidates the old export confirmation')

            # This mock returns the machine-readable code from the conversion boundary.
            # The user-facing toast must be localized and omit that code.
            for locale in ('en', 'zh-Hans'):
                bundle = ui_bundle(locale)
                page.evaluate('bundle=>{window.__bundle=bundle;window.__app.ui=bundle;window.__app.applyUi();}', bundle)
                for code in ('UNSUPPORTED', 'INVALID', 'LIMIT', 'EMPTY'):
                    open_dialog(page)
                    page.evaluate("error=>{window.__exportMode='error';window.__exportError=error;}", 'STL_EXPORT_'+code+': internal conversion detail')
                    before = export_count(page)
                    confirm.click()
                    page.wait_for_function('count=>window.__exportCalls.length===count+1&&!window.__app.modelExporting', arg=before)
                    message = page.locator('[data-bind=toast-text]').inner_text()
                    expected = bundle['stl_export_'+code.lower()]
                    assert message == expected, (locale, code, message, expected)
                    assert 'STL_EXPORT_' not in message
                    assert page.locator('[data-bind=toast]').evaluate("el=>el.classList.contains('is-error')")
                passed('conversion failures are actionable and localized', locale=locale)

            for locale in ('en', 'zh-Hans'):
                bundle = ui_bundle(locale)
                page.evaluate('bundle=>{window.__bundle=bundle;window.__app.ui=bundle;window.__app.applyUi();}', bundle)
                for theme in ('dark', 'light'):
                    page.set_viewport_size({'width': 1024, 'height': 680})
                    page.evaluate('theme=>document.documentElement.dataset.theme=theme', theme)
                    open_dialog(page)
                    rect = dialog.bounding_box()
                    assert rect and rect['x'] >= 0 and rect['y'] >= 0 and rect['x']+rect['width'] <= 1024 and rect['y']+rect['height'] <= 680, rect
                    assert not dialog.evaluate('el=>el.scrollWidth>el.clientWidth'), 'Horizontal dialog overflow'
                    for control in (scale, cancel, confirm):
                        assert_clickable(control)
                    contrast = confirm.evaluate('''el=>{
                      const s=getComputedStyle(el);
                      const luminance=color=>{
                        const rgb=color.match(/[\d.]+/g).slice(0,3).map(n=>Number(n)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
                        return .2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2];
                      };
                      const values=[luminance(s.color),luminance(s.backgroundColor)].sort((a,b)=>b-a);
                      return (values[0]+.05)/(values[1]+.05);
                    }''')
                    assert contrast >= 4.5, (locale,theme,contrast)
                    assert scale.get_attribute('aria-label') or scale.get_attribute('aria-labelledby') or scale.evaluate('el=>el.labels.length>0')
                    page.screenshot(path=str(args.output / f'stl-export-{locale}-{theme}.png'))
                    cancel.click()
                    passed('localized dialog fits and remains clickable', locale=locale, theme=theme)

            for locale in ('en', 'zh-Hans'):
                bundle = ui_bundle(locale)
                page.evaluate('bundle=>{window.__bundle=bundle;window.__app.ui=bundle;window.__app.applyUi();}', bundle)
                page.evaluate("window.__emit('menu-action','export-model-obj')")
                dialog.wait_for(state='visible')
                assert not scale.is_visible() and bundle['obj_export_notice'] in dialog.inner_text()
                page.keyboard.press('Escape')
                assert page.evaluate('window.__app.pendingMeshSource === null')
                page.evaluate("""() => {
                    window.__exportMode='error';
                    window.__exportError='MODEL_EXPORT_PROTECTED';
                    window.__emit('menu-action','export-model-obj');
                }""")
                confirm.click()
                wait_export_done(page)
                invocation = page.evaluate('window.__exportCalls.at(-1)')
                assert invocation['format'] == 'obj' and invocation['sourcePath'] == SOURCE
                assert invocation['defaultFilename'] == 'source-model.obj' and 'stlScale' not in invocation
                assert page.locator('[data-bind=toast-text]').inner_text() == bundle['model_export_protected']
                open_dialog(page)
                assert scale.is_visible() and scale.input_value() == '1'
                cancel.click()
                passed('OBJ source, localized protection and dialog cleanup', locale=locale)

            # Keep direct-save semantics for glTF and GLB.
            page.evaluate("window.__exportMode='success'")
            for event, format_name in [('export-model', 'glb'), ('export-model-gltf', 'gltf')]:
                before = export_count(page)
                page.evaluate('event=>window.__emit("menu-action",event)', event)
                page.wait_for_function('count=>window.__exportCalls.length===count+1&&!window.__app.modelExporting', arg=before)
                invocation = page.evaluate('window.__exportCalls.at(-1)')
                assert invocation['sourcePath'] == SOURCE and invocation['format'] == format_name
                assert invocation['defaultFilename'] == f'source-model.{format_name}'
            passed('GLB and embedded glTF exports keep their existing direct-save behavior')

            assert not errors, errors
            assert not external, external
            passed('offline UI flow has no browser exceptions or external requests')
            (args.output / 'result.json').write_text(json.dumps(results, indent=2))
        except Exception:
            if page is not None:
                page.screenshot(path=str(args.output / 'failure.png'))
                print('STATE', page.evaluate('({phase:window.__app?.phase,busy:window.__app?.modelExporting,calls:window.__exportCalls,toast:document.querySelector("[data-bind=toast-text]")?.textContent})'), flush=True)
            raise
        finally:
            close_test_browser(p, browser)


if __name__ == '__main__':
    main()
