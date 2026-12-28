"""Check overlay-titlebar hit testing with the real app markup and styles.

Run: python3 tests/browser-chrome.py
Requires Python Playwright and Chromium (or TRIVOR_CHROME). No server or build.
Native traffic lights, vibrancy and system appearance need a macOS app check.
"""
import json
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def check_toolbar(page, left_inset):
    # Simulate the loaded workspace, including the case where the library
    # toggle is absent and Open becomes the first control.
    page.evaluate("""() => {
        document.querySelector('.open-btn span').textContent = 'Open';
        for (const selector of ['.library-slot', '.explorer-drawer', '.inspector-panel'])
            document.querySelector(selector).classList.add('is-visible');
        document.getAnimations().forEach(animation => animation.finish());
    }""")
    controls = [page.locator(f'[data-action="{action}"]') for action in
                ('toggle-library', 'open', 'settings')]
    toggle, opened, settings = [button.bounding_box() for button in controls]
    drawer = page.locator('.explorer-drawer').bounding_box()
    inspector = page.locator('.inspector-panel').bounding_box()
    brand = page.locator('.workspace-brand').bounding_box()
    width = page.viewport_size["width"]
    assert toggle['x'] == drawer['x'] == left_inset
    assert settings['x'] + settings['width'] == inspector['x'] + inspector['width'] == width - left_inset
    assert toggle['y'] == opened['y'] == settings['y']
    assert toggle['y'] >= 38 and toggle['y'] + toggle['height'] < drawer['y']
    assert toggle['x'] + toggle['width'] < opened['x']
    assert abs(brand['x'] + brand['width'] / 2 - width / 2) < 1
    for button in controls:
        assert button.evaluate("""el => {
            const {x, y, width, height} = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(x + width/2, y + height/2));
        }""")
    assert page.evaluate("document.elementFromPoint(innerWidth/2, 54).matches('.titlebar-drag')")
    page.locator('.library-slot').evaluate("el => el.classList.remove('is-visible')")
    assert controls[1].bounding_box()['x'] == left_inset


def main():
    config = json.loads((ROOT / 'src-tauri/tauri.conf.json').read_text())
    left_inset = config['app']['windows'][0]['trafficLightPosition']['x']
    source = (ROOT / "src/app.ts").read_text()
    shell = source.split("const SHELL_HTML = `", 1)[1].split("`;", 1)[0]
    assert "${" not in shell, "App markup now needs template evaluation"
    styles = "\n".join((ROOT / f"src/styles/{name}.css").read_text()
                       for name in ("tokens", "layout", "components"))
    executable = os.environ.get("TRIVOR_CHROME")
    if not executable and Path("/Applications/Google Chrome.app").exists():
        executable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=executable)
        try:
            page = browser.new_page(reduced_motion="reduce")
            for width, height in [(1024, 680), (1100, 760), (1280, 840)]:
                page.set_viewport_size({"width": width, "height": height})
                for theme in ("light", "dark"):
                    page.set_content(
                        f'<html class="is-macos-overlay-titlebar" data-theme="{theme}">'
                        f'<head><style>{styles}</style></head>'
                        f'<body><div id="app"><div class="shell">{shell}</div></div></body></html>'
                    )
                    assert page.evaluate("document.elementFromPoint(400, 20).classList.contains('titlebar-drag')")
                    check_toolbar(page, left_inset)

                    # Settings should intercept its entire backdrop, including
                    # the titlebar area, instead of accidentally moving the app.
                    page.locator(".settings-backdrop").evaluate("el => el.classList.remove('hidden')")
                    assert page.evaluate("!!document.elementFromPoint(400, 20).closest('.settings-backdrop')")
                    page.locator(".settings-backdrop").evaluate("el => el.classList.add('hidden')")

                    page.locator(".cutout-backdrop").evaluate("el => el.classList.remove('hidden')")
                    page.locator(".cutout-panel").evaluate("el => el.classList.remove('hidden')")
                    close = page.locator('[data-action="close-cutout-flow"]')
                    close.evaluate("el => { window.closeClicks = 0; el.addEventListener('click', () => window.closeClicks++); }")
                    rect = close.bounding_box()
                    assert rect and rect["y"] < 52, "Exercise the titlebar overlap"
                    for offset in (2, rect["height"] / 2, rect["height"] - 2):
                        x, y = rect["x"] + rect["width"] / 2, rect["y"] + offset
                        hit = page.evaluate("([x,y]) => document.elementFromPoint(x,y)?.closest('[data-action]')?.dataset.action", [x, y])
                        assert hit == "close-cutout-flow", (width, height, theme, x, y, hit)
                        page.mouse.click(x, y)
                    assert page.evaluate("window.closeClicks") == 3
                    print(f"PASS overlay modal controls: {width}x{height} {theme}")
        finally:
            browser.close()


if __name__ == "__main__":
    main()
