"""Strict cleanup for the main-app Playwright regressions.

Playwright's synchronous close APIs have no timeout. Keep a separate deadline
through context, browser and driver shutdown, and fail if cleanup needs help.
"""
import faulthandler
import json
import math
import threading
import time


class BrowserTeardownError(RuntimeError):
    pass


def close_test_browser(playwright, browser, timeout=30):
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Browser teardown timeout must be finite and positive")

    # This is the child handle created by this sync_playwright() instance, not a
    # process-name search or a PID from another browser session. Playwright has
    # no public driver handle, so keep this private API use in one place.
    driver = playwright._impl_obj._connection._transport._proc
    forced = threading.Event()
    started = time.monotonic()
    stage = "contexts"
    errors = []

    def deadline():
        forced.set()
        print(f"FAIL browser teardown exceeded {timeout:g}s during {stage}; "
              "terminating this test's Playwright driver", flush=True)
        faulthandler.dump_traceback()
        try:
            # The child handle checks returncode before signalling, avoiding a
            # stale, independently looked-up PID.
            driver.terminate()
        except ProcessLookupError:
            pass

    watchdog = threading.Timer(timeout, deadline)
    watchdog.daemon = True
    watchdog.start()
    try:
        for index, context in enumerate(list(browser.contexts), 1):
            stage = f"context {index}"
            print(f"TEARDOWN closing {stage}", flush=True)
            try:
                # Closing contexts first releases pages, routes and WebGL work
                # before asking the browser process itself to exit.
                context.close()
            except Exception as error:
                errors.append(error)
        stage = "browser"
        print("TEARDOWN closing browser", flush=True)
        try:
            browser.close()
        except Exception as error:
            errors.append(error)
    finally:
        stage = "driver"
        print("TEARDOWN stopping Playwright driver", flush=True)
        try:
            # stop() is idempotent with the enclosing context manager's exit.
            # Include it in the deadline instead of leaving another unbounded
            # shutdown after this helper returns.
            playwright.stop()
        except Exception as error:
            errors.append(error)
        finally:
            watchdog.cancel()
            watchdog.join()

    result = {"status": "failed" if forced.is_set() or errors else "passed",
              "forcedDriverTermination": forced.is_set(),
              "elapsedMs": round((time.monotonic() - started) * 1000, 2)}
    print("TEARDOWN " + json.dumps(result), flush=True)
    if forced.is_set():
        raise BrowserTeardownError(f"Browser teardown exceeded {timeout:g}s") from (errors[0] if errors else None)
    if errors:
        raise BrowserTeardownError("Browser teardown failed: " + str(errors[0])) from errors[0]
    return result
