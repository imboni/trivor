"""Real WebGL regression checks for model animation controls.

Run with Vite listening on 1420 (or set TRIVOR_TEST_URL):
  python3 tests/browser-animation.py --output /private/tmp/trivor-animation
Only native IPC is mocked. Tiny generated GLBs exercise actual animation mixers,
UI controls, model replacement, refinement and transparent PNG capture offline.
"""
import argparse
import importlib.util
import json
import os
import re
from pathlib import Path
import struct
import tempfile
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright
from browser_test_support import close_test_browser

spec = importlib.util.spec_from_file_location('smoke', Path(__file__).with_name('browser-regressions.py'))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


def animated_glb(time_multiplier=1):
    """Reuse the real cube mesh, with independently selectable X/Y translations."""
    source = smoke.cube_glb()
    json_length = struct.unpack_from('<I', source, 12)[0]
    doc = json.loads(source[20:20 + json_length])
    payload = bytearray(source[28 + json_length:])
    doc['nodes'][0]['name'] = 'AnimatedPart'

    def accessor(values, kind, minimum=None, maximum=None):
        payload.extend(b'\0' * (-len(payload) % 4))
        offset = len(payload)
        payload.extend(struct.pack('<' + 'f' * len(values), *values))
        view = len(doc['bufferViews'])
        doc['bufferViews'].append({'buffer': 0, 'byteOffset': offset, 'byteLength': len(payload) - offset})
        index = len(doc['accessors'])
        item = {'bufferView': view, 'componentType': 5126,
                'count': len(values) // (3 if kind == 'VEC3' else 1), 'type': kind}
        if minimum is not None:
            item['min'], item['max'] = minimum, maximum
        doc['accessors'].append(item)
        return index

    animations = []
    for name, duration, positions in [
        ('Slide X', 4 * time_multiplier, [0, 0, 0, .5, 0, 0, .25, 0, 0]),
        ('Lift Y', 2 * time_multiplier, [0, 0, 0, 0, .5, 0, 0, .25, 0]),
    ]:
        times = accessor([0, duration / 2, duration], 'SCALAR', [0], [duration])
        values = accessor(positions, 'VEC3')
        animations.append({'name': name, 'samplers': [{'input': times, 'output': values, 'interpolation': 'LINEAR'}],
                           'channels': [{'sampler': 0, 'target': {'node': 0, 'path': 'translation'}}]})
    doc['animations'] = animations
    doc['buffers'][0]['byteLength'] = len(payload)
    encoded = json.dumps(doc).encode()
    encoded += b' ' * (-len(encoded) % 4)
    return (struct.pack('<III', 0x46546C67, 2, 28 + len(encoded) + len(payload))
            + struct.pack('<II', len(encoded), 0x4E4F534A) + encoded
            + struct.pack('<II', len(payload), 0x004E4942) + payload)


INIT = r"""
const callbacks=new Map(),listeners=new Map();let sequence=1;
window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
window.__TAURI_INTERNALS__={
 metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
 transformCallback(fn){const id=sequence++;callbacks.set(id,fn);return id;},
 unregisterCallback(id){callbacks.delete(id);},
 convertFileSrc(path){return new URL(path,location.origin).href;},
 async invoke(cmd,args={}){
  if(cmd==='plugin:event|listen'){listeners.set(args.event,callbacks.get(args.handler));return sequence++;}
  if(cmd==='get_ui_bundle'||cmd==='set_theme'||cmd==='set_locale')return window.__bundle;
  if(cmd==='get_app_info')return {version:'0.5.0',build_date:'2026-10-31',repository:'',homepage:'',license:'MIT'};
  if(cmd==='complete_startup')return ['/fixtures/animated.glb'];
  if(cmd==='normalize_model_path')return args.path;
  if(cmd==='path_kind')return 'file';
  if(cmd==='model_file_size')return 4096;
  if(cmd==='load_model')return {path:args.path,name:args.path.split('/').at(-1),format:'glb',file_size:4096,vertex_count:8,triangle_count:12,mesh_count:1,material_count:1,materials:[],bounds_w:2,bounds_h:1.2,bounds_d:.8};
  if(cmd==='prepare_viewer_model')return {path:args.path,level:'original',next_level:null};
  if(cmd==='cancel_viewer_preparation')return null;
  if(cmd==='viewer_cache_size')return 0;
  if(cmd==='check_for_updates')return {update_available:false};
  if(cmd==='save_cutout_dialog')return '/output/animated-cutout.png';
  throw Error('Unexpected animation test IPC '+cmd);
 }
};
window.__emit=(event,payload)=>listeners.get(event)?.({event,payload});
"""

POSE = r"""async () => {
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const mv=window.__app.viewport.element;
    const {getModelScene}=await import('/src/model-scene-access.ts');
    const node=getModelScene(mv).model.getObjectByName('AnimatedPart');
    if(!node)throw Error('Animated fixture node is missing');
    return [node.position.x,node.position.y,node.position.z];
}"""

# Capture the application's actual offscreen PNG at the selected animation pose.
# Geometry assertions below establish which frame was selected independently.
CAPTURE = r"""async () => {
    const v=window.__app.viewport;
    const bytes=await v.exportCutout({previewGrid:false,showGuides:false},{paddingPx:16,maxLongEdge:256,superSampling:1,includeShadow:false,alphaThreshold:1});
    const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
    const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
    const context=canvas.getContext('2d');context.drawImage(image,0,0);image.close();
    const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;
    let count=0,hash=2166136261;
    for(let i=0;i<pixels.length;i++){hash=Math.imul(hash^pixels[i],16777619)>>>0;if(i%4===3&&pixels[i]>1)count++;}
    return {bytes:bytes.length,width:canvas.width,height:canvas.height,visiblePixels:count,hash};
}"""


def state(page):
    return page.evaluate('window.__app.viewport.animation.state')


def guide_state(page):
    return page.evaluate('''() => {
        const app=window.__app, guide=app.cutoutFrameGuide;
        const element=document.querySelector('.cutout-frame-guide');
        return {animation:app.viewport.animation.state, camera:app.viewport.captureLiveCamera(),
            box:element.getBoundingClientRect().toJSON(), hidden:element.classList.contains('hidden'),
            style:{left:element.style.left,top:element.style.top,width:element.style.width,height:element.style.height},
            transitions:element.getAnimations().map(animation=>({playState:animation.playState,
                pending:animation.pending,currentTime:animation.currentTime})),
            measuring:guide.measuring, debouncePending:guide.debounceTimer!==null,
            updateRequested:guide.updateRequested, generation:guide.updateGen};
    }''')


def seek_ui(page, seconds):
    page.locator('[data-animation=timeline]').evaluate("(input,value)=>{input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));}", seconds)
    page.wait_for_function('value=>Math.abs(window.__app.viewport.animation.state.currentTime-value)<.02', arg=seconds)


def open_model(page, name):
    page.evaluate('name=>window.__app.openPath("/fixtures/"+name+".glb",{addToList:true})', name)
    page.wait_for_function('name=>window.__app.phase==="ready"&&window.__app.activePath.endsWith("/"+name+".glb")', arg=name, timeout=30000)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=None, help='Screenshot and JSON report folder (defaults to a new temp folder)')
    args = parser.parse_args()
    output = args.output or Path(tempfile.mkdtemp(prefix='trivor-animation-'))
    output.mkdir(parents=True, exist_ok=True)
    results = []
    (output/'result.json').unlink(missing_ok=True)

    def passed(name, **details):
        result = {'check': name, **details}
        results.append(result)
        print('PASS', name, json.dumps(details), flush=True)

    payloads = {'animated': animated_glb(), 'new': animated_glb(), 'detail': animated_glb(2),
                'fractional': animated_glb(0.75075),
                'detail2': animated_glb(2), 'static': smoke.cube_glb()}
    with sync_playwright() as p:
        executable = os.environ.get('TRIVOR_CHROME')
        if not executable and Path('/Applications/Google Chrome.app').exists():
            executable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        browser = p.chromium.launch(headless=True, executable_path=executable,
            args=['--enable-webgl', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        try:
            page = browser.new_page(viewport={'width':1280,'height':840}, device_scale_factor=1)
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
            page.add_init_script('window.__bundle='+json.dumps(smoke.ui_bundle())+';'+INIT)
            for name, data in payloads.items():
                page.route('**/fixtures/'+name+'.glb', lambda route, request, body=data: route.fulfill(body=body,content_type='model/gltf-binary'))
            page.route('**/src/main.ts*', lambda route: route.fulfill(body=route.fetch().text()+'\nwindow.__app=app;',content_type='application/javascript'))
            page.goto(smoke.BASE)
            page.wait_for_load_state('networkidle')
            page.wait_for_function('window.__app?.phase==="ready"&&window.__app.viewport.animation.state.names.length===2', timeout=30000)
            panel = page.locator('.animation-panel')
            assert panel.is_visible()
            initial = state(page)
            assert initial['name'] == 'Slide X' and initial['paused'] and initial['currentTime'] == 0
            assert initial['duration'] == 4 and initial['speed'] == 1
            assert page.locator('[data-animation=clip] option').count() == 2
            passed('animated model defaults to paused with clips', state=initial)

            updates = panel.evaluate("""panel => {
              const a = window.__app.viewport.animation;
              const observer = new MutationObserver(() => {});
              observer.observe(panel, {subtree:true, attributes:true, childList:true, characterData:true});
              for (const t of [.01, .02, .03, .04, .05]) a.seek(t);
              const writes = observer.takeRecords().length;
              const slider = panel.querySelector('[data-animation=timeline]');
              const value = slider.valueAsNumber;
              a.seek(.1);
              const time = panel.querySelector('.animation-time').textContent;
              const accessible = slider.getAttribute('aria-valuetext');
              observer.disconnect();
              a.seek(0);
              return {writes, value, time, accessible};
            }""")
            assert updates['writes'] == 0 and updates['value'] == .05, updates
            assert updates['time'] == updates['accessible'] == '0:00.1 / 0:04.0', updates
            passed('timeline advances without replacing unchanged controls or time labels', updates=updates)

            page.locator('[data-animation=toggle]').click()
            page.wait_for_function('window.__app.viewport.animation.state.currentTime>.15')
            page.locator('[data-animation=toggle]').click()
            paused = state(page)
            page.wait_for_timeout(200)
            assert state(page)['paused'] and abs(state(page)['currentTime'] - paused['currentTime']) < .01
            assert page.evaluate('window.__app.viewport.element.paused')
            passed('play advances and pause freezes real animation')

            seek_ui(page, 2)
            assert state(page)['paused']
            pose_x = page.evaluate(POSE)
            assert abs(pose_x[0] - .5) < .01 and abs(pose_x[1]) < .01, pose_x
            png_x = page.evaluate(CAPTURE)
            assert png_x['visiblePixels'] > 10000 and min(png_x['width'],png_x['height']) > 100
            passed('timeline seeks real geometry and captures current frame', pose=pose_x,png=png_x)

            seek_ui(page, 4)
            endpoint=page.evaluate(POSE)
            assert abs(endpoint[0]-.25)<.01, endpoint
            passed('exact timeline endpoint shows final pose rather than wrapping',pose=endpoint)

            page.locator('[data-animation=clip]').select_option('Lift Y')
            page.wait_for_function('window.__app.viewport.animation.state.name==="Lift Y"&&!window.__app.viewport.animation.state.locked')
            selected = state(page)
            assert selected['paused'] and selected['currentTime'] == 0 and selected['duration'] == 2, selected
            seek_ui(page, 1)
            pose_y = page.evaluate(POSE)
            assert abs(pose_y[0]) < .01 and abs(pose_y[1] - .5) < .01, pose_y
            png_y = page.evaluate(CAPTURE)
            assert png_y['visiblePixels'] > 10000 and min(png_y['width'],png_y['height']) > 100
            assert png_y['hash'] != png_x['hash'], 'Different poses must produce different PNG pixels'
            passed('clip switch resets time and changes real geometry without crossfade', pose=pose_y,png=png_y)

            # The lift puts the upper edge beyond the original bounding box.
            # An auto-fit using the rest pose crops the top of the front/back views.
            views = page.evaluate(r"""async () => {
              const v=window.__app.viewport;
              const frames=await v.exportFourViews({previewGrid:false,showGuides:false},
                {paddingPx:16,maxLongEdge:256,superSampling:2,includeShadow:false,alphaThreshold:1},
                async () => true);
              return Promise.all(frames.map(async bytes=>{
                const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
                const size=[image.width,image.height];image.close();return size;
              }));
            }""")
            assert all(abs(w-256)<=1 and abs(h-166)<=2 for w,h in views[::2]), views
            assert all(abs(w-181)<=2 and abs(h-256)<=1 for w,h in views[1::2]), views
            assert page.evaluate(POSE) == pose_y
            passed('fitted views include the entire lifted pose and keep the live frame', views=views)

            page.locator('[data-animation=speed]').select_option('2')
            assert state(page)['speed'] == 2 and page.evaluate('window.__app.viewport.element.timeScale') == 2
            seek_ui(page, .1)
            fast_seek=page.evaluate(POSE)
            assert abs(fast_seek[1]-.05)<.005, fast_seek
            page.locator('[data-animation=toggle]').click()
            page.wait_for_function('window.__app.viewport.animation.state.currentTime>.25')
            passed('speed selector controls active mixer')

            capture = page.evaluate(r"""async()=>{
              const v=window.__app.viewport,a=v.animation,samples=[];let active=true,locked=0;
              const stop=a.subscribe(s=>{if(s.locked){locked++;a.seek(0);a.setSpeed(.25);a.toggle();}});
              const tick=()=>{if(!active)return;if(a.state.locked)samples.push({time:v.element.currentTime,paused:v.element.paused});requestAnimationFrame(tick);};
              requestAnimationFrame(tick);
              try {
                const bytes=await v.exportCutout({previewGrid:false,showGuides:false},{paddingPx:16,maxLongEdge:256,superSampling:1,includeShadow:false,alphaThreshold:1});
                return {bytes:bytes.length,samples,locked,after:a.state};
              }finally{active=false;stop();}
            }""")
            assert capture['locked'] > 0 and capture['samples'], capture
            assert all(s['paused'] for s in capture['samples'])
            assert max(s['time'] for s in capture['samples']) - min(s['time'] for s in capture['samples']) < .00001
            assert capture['after']['speed'] == 2 and not capture['after']['paused'] and not capture['after']['locked']
            assert capture['bytes'] > 100
            passed('PNG capture freezes animation, locks controls and restores playback', samples=len(capture['samples']))
            failure=page.evaluate('''async()=>{
                const v=window.__app.viewport;let code=null;
                try{await v.exportCutout({previewGrid:false,showGuides:false},{paddingPx:16,maxLongEdge:16,superSampling:1,includeShadow:false,alphaThreshold:1});}
                catch(error){code=error.code;}
                return {code,state:v.animation.state};
            }''')
            assert failure['code']=='too_large' and not failure['state']['locked'] and not failure['state']['paused']
            assert failure['state']['speed']==2
            passed('failed PNG capture restores playback and unlocks controls')

            seek_ui(page, 1)
            page.locator('[data-animation=speed]').select_option('0.5')
            before = state(page)
            assert page.evaluate('window.__app.viewport.refine(new URL("/fixtures/detail.glb",location.origin).href)')
            after = state(page)
            assert after['name'] == before['name'] and after['duration'] == 4 and after['speed'] == .5 and after['paused'], after
            assert abs(after['currentTime'] / after['duration'] - before['currentTime'] / before['duration']) < .001
            pose_detail = page.evaluate(POSE)
            assert all(abs(a-b) < .01 for a,b in zip(pose_y, pose_detail)), pose_detail
            assert page.locator('[data-animation=clip]').input_value() == 'Lift Y'
            passed('refinement preserves clip, normalized progress, speed and pose', state=after)

            page.locator('[data-animation=toggle]').click()
            assert page.evaluate('window.__app.viewport.refine(new URL("/fixtures/detail2.glb",location.origin).href)')
            assert not state(page)['paused'] and state(page)['speed'] == .5
            page.wait_for_function('!window.__app.viewport.element.paused')
            passed('refinement preserves active playback')

            page.evaluate('window.__oldAnimationViewer=window.__app.viewport.element')
            open_model(page, 'static')
            assert not panel.is_visible() and state(page)['names'] == []
            page.evaluate("window.__oldAnimationViewer.dispatchEvent(new Event('play'));window.__oldAnimationViewer.dispatchEvent(new Event('load'))")
            assert not panel.is_visible() and state(page)['names'] == []
            passed('static model hides controls and ignores old viewer events')

            open_model(page, 'fractional')
            page.locator('[data-animation=timeline]').press('End')
            end = state(page)
            assert 3.002 < end['duration'] < 3.004 and end['currentTime'] == end['duration'], end
            passed('End reaches the exact last frame of a fractional-duration clip', state=end)

            open_model(page, 'new')
            reset = state(page)
            assert reset['name'] == 'Slide X' and reset['paused'] and reset['speed'] == 1 and reset['currentTime'] == 0, reset
            assert panel.is_visible()
            passed('new model resets animation without stale state')
            seek_ui(page, 2)
            camera_before = page.evaluate('window.__app.viewport.captureLiveCamera()')
            page.locator('[data-animation=timeline]').focus()
            page.locator('[data-animation=timeline]').press('ArrowRight')
            assert abs(state(page)['currentTime'] - 2.01) < .01
            assert state(page)['paused']
            camera_after = page.evaluate('window.__app.viewport.captureLiveCamera()')
            for key, value in camera_before.items():
                assert abs(camera_after[key]-value) < .001, (key,camera_before,camera_after)
            page.locator('[data-animation=toggle]').press('Space')
            page.wait_for_function('!window.__app.viewport.animation.state.paused')
            page.locator('[data-animation=toggle]').press('Space')
            assert state(page)['paused']
            passed('native keyboard timeline/play controls do not move camera')

            seek_ui(page, 0)
            page.locator('[data-action=toggle-cutout-mode]').click()
            guide=page.locator('.cutout-frame-guide')
            guide_ready = '!document.querySelector(".cutout-frame-guide").classList.contains("hidden")&&!window.__app.cutoutFrameGuide.measuring&&!window.__app.cutoutFrameGuide.debounceTimer&&!window.__app.cutoutFrameGuide.updateRequested&&!document.querySelector(".cutout-frame-guide").getAnimations().some(animation=>animation.playState==="running"||animation.pending)'
            page.wait_for_function(guide_ready)
            guide_start=guide.bounding_box()
            guide_trace={'start': guide_state(page)}
            seek_ui(page, 2)
            page.wait_for_function('x=>{const el=document.querySelector(".cutout-frame-guide");return !el.classList.contains("hidden")&&Math.abs(el.getBoundingClientRect().x-x)>2;}',arg=guide_start['x'])
            guide_trace['midBeforeSettled'] = guide_state(page)
            # A visible, moved box can still belong to an earlier readback.
            # Compare repeated poses after readback and CSS geometry transitions
            # have both settled, without extending the final position tolerance.
            page.wait_for_function(guide_ready)
            guide_mid=guide.bounding_box()
            guide_trace['midSettled'] = guide_state(page)
            page.locator('[data-animation=toggle]').click()
            page.wait_for_function('document.querySelector(".cutout-frame-guide").classList.contains("hidden")')
            seek_ui(page, 1)
            page.wait_for_function(guide_ready)
            page.locator('[data-animation=timeline]').evaluate('input=>{for(const time of [0,1.1,.2,2]){input.value=String(time);input.dispatchEvent(new Event("input",{bubbles:true}));}}')
            try:
                page.wait_for_function('expected=>{const el=document.querySelector(".cutout-frame-guide");return !el.classList.contains("hidden")&&!window.__app.cutoutFrameGuide.measuring&&!window.__app.cutoutFrameGuide.debounceTimer&&!window.__app.cutoutFrameGuide.updateRequested&&!el.getAnimations().some(animation=>animation.playState==="running"||animation.pending)&&Math.abs(el.getBoundingClientRect().x-expected)<2;}',arg=guide_mid['x'])
            finally:
                guide_trace['final'] = guide_state(page)
                guide_trace['expectedBox'] = guide_mid
                (output/'guide-state.json').write_text(json.dumps(guide_trace,indent=2))
            assert state(page)['paused']
            page.locator('[data-action=toggle-cutout-mode]').click()
            passed('cutout guide hides during playback and follows latest paused scrub')

            for width,height in [(1024,680),(1280,840)]:
                page.set_viewport_size({'width':width,'height':height})
                for theme in ['dark','light']:
                    page.evaluate('async theme=>{(await import("/src/theme/index.ts")).applyTheme(theme);}',theme)
                    page.wait_for_function('Array.from(document.querySelectorAll(".animation-panel button,.animation-panel input,.animation-panel select")).every(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})',timeout=3000)
                    bounds = panel.bounding_box()
                    assert bounds and bounds['x'] >= 0 and bounds['y'] >= 0
                    assert bounds['x']+bounds['width'] <= width and bounds['y']+bounds['height'] <= height
                    dock = page.locator('.bottom-dock').bounding_box()
                    assert dock and bounds['y']+bounds['height'] <= dock['y']
                    for selector in ['clip','toggle','timeline','speed']:
                        control=page.locator('[data-animation='+selector+']')
                        assert control.get_attribute('aria-label')
                        hit=control.evaluate('el=>{const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {ok:el.contains(hit),hit:hit?.outerHTML,rect:r.toJSON()};}')
                        assert hit['ok'], (width,height,theme,selector,hit)
                    page.screenshot(path=str(output/f'animation-{width}-{theme}.png'))
                    passed('animation controls visible and clickable',width=width,height=height,theme=theme)
            source=(smoke.ROOT/'crates/i18n/src/lib.rs').read_text()
            zh_messages={key:json.loads(value) for key,value in re.findall(r'\(Locale::ZhHans, MessageKey::(Animation\w+)\)\s*=>\s*("(?:[^"\\]|\\.)*")',source)}
            zh_fields={key:zh_messages[message] for key,message in re.findall(r'(animation_\w+): t\(MessageKey::(Animation\w+)\)',source)}
            assert {'animation_title','animation_clip','animation_play','animation_pause','animation_speed','animation_timeline'} <= set(zh_fields)
            page.evaluate('fields=>{Object.assign(window.__app.ui,fields);window.__app.applyUi();}',zh_fields)
            assert page.locator('[data-animation=clip]').get_attribute('aria-label') == zh_fields['animation_clip']
            assert page.locator('[data-animation=toggle]').get_attribute('aria-label') == zh_fields['animation_play']
            assert page.locator('[data-animation=timeline]').get_attribute('aria-label') == zh_fields['animation_timeline']
            page.screenshot(path=str(output/'animation-zh-light.png'))
            passed('Chinese labels update without reloading animation')
            assert not errors, errors
            assert not external, external
            passed('offline operation and no browser exceptions')
            (output/'result.json').write_text(json.dumps(results,indent=2))
            print('REPORT', output/'result.json', flush=True)
        except Exception:
            page.screenshot(path=str(output/'failure.png'))
            raise
        finally:
            close_test_browser(p, browser)


if __name__ == '__main__':
    main()
