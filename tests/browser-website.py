"""Exercise the actual static site with Chromium and Python Playwright.

Start a local server for website/ first, or pass the public site URL.
"""
import argparse
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
RELEASES = "https://github.com/imboni/trivor/releases/"


def check_layout(page, width, lang, theme):
    if page.locator("html").get_attribute("lang") != lang:
        page.locator("#lang-toggle").click()
    if page.locator("html").get_attribute("data-theme") != theme:
        page.locator("#theme-toggle").click()
    assert page.locator("html").get_attribute("lang") == lang
    assert page.locator("html").get_attribute("data-theme") == theme
    assert page.locator("html").get_attribute("data-site-version") == VERSION
    assert page.locator(".release span").first.inner_text() == "v" + VERSION
    assert page.locator(".release").get_attribute("href") == RELEASES + "tag/v" + VERSION
    for button in page.locator(".primary").all():
        assert button.get_attribute("href") == RELEASES + "latest"
        assert ("下载" in button.inner_text()) == (lang == "zh-Hans")
    assert ("⌘F" in page.locator(".feature-list").inner_text())
    assert page.evaluate("""() => Array.from(document.querySelectorAll('[data-i18n]'))
        .every(e=>e.textContent.trim() && e.textContent !== 'undefined')""")
    page.locator(".preview img").evaluate("i=>i.decode()")
    assert page.locator(".preview img").evaluate(
        "(i,t)=>i.currentSrc.includes('screenshot-'+t+'.webp') && i.naturalWidth===1920", theme)
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth"), (width, lang)
    assert page.evaluate("""() => [...document.querySelectorAll('a.button, .header button')]
        .filter(el=>el.offsetWidth).every(el=> {
          const r=el.getBoundingClientRect();
          return r.left>=0 && r.right<=innerWidth && el.scrollWidth<=el.clientWidth+1;
        })"""), (width, lang)
    assert page.locator("canvas").is_visible()
    assert page.evaluate("""() => {
        const rect = s => document.querySelector(s).getBoundingClientRect();
        const boxes = ['.intro', '.controls', '.selection'].map(rect);
        return boxes.every((a, i) => a.left >= 0 && a.right <= innerWidth &&
          boxes.slice(i + 1).every(b => a.right <= b.left || b.right <= a.left ||
            a.bottom <= b.top || b.bottom <= a.top));
    }"""), (width, lang, theme, "overlapping controls")
    print("PASS layout", width, lang, theme)


def check_png(page, model="Aster"):
    with page.expect_download() as download:
        page.locator("#save").click()
    file = download.value
    assert file.suggested_filename == f"Trivor-{model}.png"
    from PIL import Image
    with Image.open(file.path()) as image:
        assert image.format == "PNG" and image.mode == "RGBA"
        assert image.width == page.locator("canvas").evaluate("c=>c.width")
        assert image.getpixel((0, 0))[3] == 0
        bounds = image.getbbox()
        assert bounds and bounds[0] > 0 and bounds[1] > 0
        assert bounds[2] < image.width and bounds[3] < image.height
        pixels = image.tobytes()
    file.delete()
    return pixels


def check_controls(page):
    page.evaluate("window.scrollTo(0,0)")
    canvas = page.locator("canvas")
    page.locator("#reset-view").click()
    original = check_png(page)
    canvas.press("ArrowRight")
    assert check_png(page) != original
    canvas.press("Home")
    assert check_png(page) == original
    rect = canvas.bounding_box()
    x, y = rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 98, y + 32, steps=4)
    page.mouse.up()
    turned = check_png(page)
    assert turned != original
    page.locator("#mesh").click()
    assert page.locator("#mesh").get_attribute("aria-pressed") == "true"
    assert check_png(page) != turned
    page.locator("#spin").click()
    assert page.locator("#spin").get_attribute("aria-pressed") == "true"
    page.locator("#reset-view").click()
    for button in ("#mesh", "#spin"):
        assert page.locator(button).get_attribute("aria-pressed") == "false"
    assert check_png(page) == original
    print("PASS rotate, wireframe, reset, keyboard and PNG transparency")


def check_models(page):
    label = page.locator(".model-info strong")
    assert label.inner_text() == "Aster"
    initial = check_png(page)
    page.locator("#spin").click()
    page.locator("#mesh").click()
    for direction, model in [("prev", "Flux"), ("prev", "Orbit"), ("next", "Flux"), ("next", "Aster")]:
        page.locator(f"#{direction}-model").click()
        assert label.inner_text() == model
        for button in ("#mesh", "#spin"):
            assert page.locator(button).get_attribute("aria-pressed") == "false"
        pixels = check_png(page, model)
        assert (pixels == initial) == (model == "Aster")
        page.locator("#mesh").click()
        assert check_png(page, model) != pixels
    page.locator("#reset-view").click()
    print("PASS gallery wraparound, view reset and per-model PNG export")


def check_motion(page):
    # Switch modes while the sweep is running. A still should always contain a complete view.
    page.emulate_media(reduced_motion="no-preference")
    page.locator("#mesh").click()
    page.wait_for_function("document.querySelector('.viewport').style.getPropertyValue('--scan') !== ''")
    early = check_png(page)
    assert early == check_png(page)
    page.evaluate("""() => {
        const click = id => document.getElementById(id).click();
        click('mesh'); click('next-model'); click('prev-model'); click('spin');
        window.scrollTo({top: document.body.scrollHeight, behavior: 'instant'});
    }""")
    page.wait_for_selector(".viewport.paused", state="attached")
    page.evaluate("window.scrollTo({top: 0, behavior: 'instant'})")
    page.wait_for_selector(".viewport.paused", state="detached")
    assert page.locator("#spin").get_attribute("aria-pressed") == "true"
    assert page.locator(".model-info strong").inner_text() == "Aster"
    page.locator("#reset-view").click()
    page.emulate_media(reduced_motion="reduce")
    assert page.locator(".viewport").evaluate("el=>getComputedStyle(el).animationName") == "none"
    print("PASS sweep export, rapid switching, offscreen pause, resume and reduced motion")


def check_details(page, mobile):
    if mobile:
        page.locator("#menu").click()
        assert page.locator("nav").is_visible()
        page.keyboard.press("Escape")
        assert not page.locator("nav").is_visible()
        page.locator("#menu").click()
    page.locator('nav a[href="#formats"]').click()
    assert page.url.endswith("#formats")
    page.locator("#formats summary").click()
    assert page.locator(".file-guide").is_visible()
    page.locator("#formats summary").click()
    page.locator("#enlarge").click()
    page.locator("dialog img").evaluate("i=>i.decode()")
    assert page.locator("dialog").is_visible()
    if mobile:
        assert page.locator(".expanded").evaluate("el=>el.scrollWidth>el.clientWidth && el.scrollLeft>0")
    page.keyboard.press("Escape")
    assert not page.locator("dialog").is_visible()
    page.locator(".preview img").click()
    page.locator("#close-preview").click()
    assert not page.locator("dialog").is_visible()
    for summary in page.locator(".answers summary").all():
        summary.click()
        assert summary.evaluate("el => el.parentElement.open")
        summary.click()
    print("PASS navigation, formats, full preview and FAQ", "mobile" if mobile else "desktop")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", nargs="?", default="http://127.0.0.1:8080/")
    url = parser.parse_args().url
    errors = []
    with sync_playwright() as pw:
        chrome = os.environ.get("TRIVOR_CHROME")
        if not chrome and Path("/Applications/Google Chrome.app").exists():
            chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        browser = pw.chromium.launch(
            headless=True, executable_path=chrome,
            args=["--enable-webgl", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
        try:
            page = browser.new_page(locale="en-US", color_scheme="dark", reduced_motion="reduce")
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("response", lambda r: errors.append((r.status, r.url)) if r.status >= 400 else None)
            page.on("request", lambda r: errors.append(r.url) if urlsplit(r.url).scheme in
                    ("http", "https") and urlsplit(r.url).netloc != urlsplit(url).netloc else None)
            page.goto(url, wait_until="networkidle")
            page.locator("canvas").wait_for(state="visible")
            page.evaluate("document.fonts.ready")
            for width in [1440, 1024, 820, 390, 320]:
                page.set_viewport_size({"width": width, "height": 880})
                for lang in ["en", "zh-Hans"]:
                    for theme in ["dark", "light"]:
                        check_layout(page, width, lang, theme)
                if width in (1440, 390):
                    check_controls(page)
                    check_models(page)
                    check_motion(page)
                    check_details(page, width == 390)
                    page.evaluate("window.scrollTo(0,0)")
            page.reload(wait_until="networkidle")
            assert page.locator("html").get_attribute("lang") == "zh-Hans"
            assert page.locator("html").get_attribute("data-theme") == "light"
            page.add_init_script("""
              Object.defineProperty(window,'localStorage',{get(){throw Error('Blocked')}});
              const original=HTMLCanvasElement.prototype.getContext;
              HTMLCanvasElement.prototype.getContext=function(type,...args){
                return type==='webgl2' ? null : original.call(this,type,...args)
              };
            """)
            page.reload(wait_until="networkidle")
            assert page.locator(".poster").is_visible()
            page.locator(".poster").evaluate("el=>el.decode()")
            assert not page.locator(".controls").is_visible()
            assert not page.locator(".selection").is_visible()
            assert page.locator("html").get_attribute("lang") == "en"
            page.locator("#lang-toggle").click()
            assert page.locator("html").get_attribute("lang") == "zh-Hans"
            assert not errors, errors
            print("PASS persistence, blocked storage and static fallback")
        finally:
            browser.close()


if __name__ == "__main__":
    main()
