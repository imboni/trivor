"""Focused cleanup/runner checks with isolated fake children, no browser needed."""
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

from browser_test_support import BrowserTeardownError, close_test_browser

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("browser_runner", ROOT / "scripts/test-browser.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class BrowserCleanupTests(unittest.TestCase):
    def fixture(self, close_context=None):
        calls = []
        driver = SimpleNamespace(terminate=lambda: calls.append("terminate"))
        playwright = SimpleNamespace(
            _impl_obj=SimpleNamespace(_connection=SimpleNamespace(_transport=SimpleNamespace(_proc=driver))),
            stop=lambda: calls.append("driver"))
        context = SimpleNamespace(close=close_context or (lambda: calls.append("context")))
        browser = SimpleNamespace(contexts=[context], close=lambda: calls.append("browser"))
        return calls, driver, playwright, browser

    def test_normal_cleanup_closes_context_before_browser_and_driver(self):
        calls, _, playwright, browser = self.fixture()
        with redirect_stdout(io.StringIO()):
            result = close_test_browser(playwright, browser)
        self.assertEqual(calls, ["context", "browser", "driver"])
        self.assertEqual(result["status"], "passed")
        self.assertFalse(result["forcedDriverTermination"])

    def test_close_error_is_not_swallowed_and_driver_still_stops(self):
        def fail():
            raise RuntimeError("context close failed")
        calls, _, playwright, browser = self.fixture(fail)
        with redirect_stdout(io.StringIO()), self.assertRaisesRegex(BrowserTeardownError, "context close failed"):
            close_test_browser(playwright, browser)
        self.assertEqual(calls, ["browser", "driver"])

    def test_stalled_close_terminates_only_its_driver_and_fails(self):
        released = threading.Event()
        calls, driver, playwright, browser = self.fixture(lambda: released.wait(5))
        driver.terminate = lambda: (calls.append("terminate"), released.set())
        with redirect_stdout(io.StringIO()), patch("browser_test_support.faulthandler.dump_traceback"), \
                self.assertRaisesRegex(BrowserTeardownError, "exceeded"):
            close_test_browser(playwright, browser, timeout=0.02)
        self.assertEqual(calls, ["terminate", "browser", "driver"])

    def test_driver_shutdown_is_also_inside_deadline(self):
        released = threading.Event()
        calls, driver, playwright, browser = self.fixture()
        playwright.stop = lambda: released.wait(5)
        driver.terminate = lambda: (calls.append("terminate"), released.set())
        with redirect_stdout(io.StringIO()), patch("browser_test_support.faulthandler.dump_traceback"), \
                self.assertRaises(BrowserTeardownError):
            close_test_browser(playwright, browser, timeout=0.02)
        self.assertEqual(calls, ["context", "browser", "terminate"])


class BrowserRunnerTests(unittest.TestCase):
    def test_sigterm_cancellation_cleans_child_and_writes_nonzero_report(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "results"
            child_pid = Path(folder) / "child.pid"
            fake_suite = Path(folder) / "waiting-suite.py"
            fake_suite.write_text("import os,pathlib,time\n" +
                                  f"pathlib.Path({str(child_pid)!r}).write_text(str(os.getpid()))\n" +
                                  "time.sleep(30)\n")
            command = "\n".join([
                "import importlib.util,sys",
                f"spec=importlib.util.spec_from_file_location('runner',{str(ROOT/'scripts/test-browser.py')!r})",
                "runner=importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)",
                f"runner.SUITES={{'regressions':{str(fake_suite)!r}}}",
                f"sys.argv=['test-browser','--output',{str(output)!r}]",
                "sys.exit(runner.main())",
            ])
            process = subprocess.Popen([sys.executable, "-c", command], stdout=subprocess.PIPE,
                                       stderr=subprocess.STDOUT, text=True, start_new_session=True)
            try:
                deadline = time.monotonic() + 5
                while not child_pid.exists() and time.monotonic() < deadline:
                    time.sleep(.02)
                self.assertTrue(child_pid.exists(), "runner did not start its fake suite")
                process.terminate()
                log, _ = process.communicate(timeout=10)
                self.assertEqual(process.returncode, 130, log)
                report = json.loads((output / "result.json").read_text())
                self.assertEqual(report[0]["status"], "interrupted")
                self.assertNotEqual(report[0]["returncode"], 0)
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(child_pid.read_text()), 0)
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=10)

    def test_signal_permission_error_is_not_hidden_with_live_members(self):
        with patch.object(runner.os, "killpg", side_effect=PermissionError), \
                patch.object(runner.subprocess, "check_output", return_value="123 S\n"), \
                self.assertRaises(PermissionError):
            runner.signal_test_group(SimpleNamespace(pid=123), 15)

    def test_macos_exited_group_error_requires_no_live_members(self):
        with patch.object(runner.os, "killpg", side_effect=PermissionError), \
                patch.object(runner.subprocess, "check_output", return_value="123 Z\n456 S\n"):
            runner.signal_test_group(SimpleNamespace(pid=123), 15)

    def test_cleanup_never_signals_an_already_reaped_process(self):
        process = subprocess.Popen([sys.executable, "-c", "pass"], start_new_session=True)
        process.wait(timeout=5)
        with patch.object(runner.os, "killpg") as killpg:
            runner.stop_test_process(process)
            killpg.assert_not_called()

    def test_failed_suite_retains_exit_code_and_log(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / "suite.log"
            result = runner.run_suite([sys.executable, "-c", "print('assertion failed'); raise SystemExit(7)"], log, 5)
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["returncode"], 7)
            self.assertIn("assertion failed", log.read_text())

    def test_timeout_kills_owned_group_but_leaves_other_process_alone(self):
        with tempfile.TemporaryDirectory() as folder:
            pid_file = Path(folder) / "child.pid"
            # The child ignores TERM to exercise the final group cleanup. Its
            # parent reaps it when TERM arrives, avoiding a zombie on test exit.
            program = "\n".join([
                "import pathlib, signal, subprocess, sys, time",
                "child = subprocess.Popen([sys.executable, '-c', 'import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)'])",
                f"pathlib.Path({str(pid_file)!r}).write_text(str(child.pid))",
                "def stop(*args):",
                "    child.kill(); child.wait(); raise SystemExit(143)",
                "signal.signal(signal.SIGTERM, stop)",
                "time.sleep(60)",
            ])
            unrelated = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
            try:
                result = runner.run_suite([sys.executable, "-c", program], Path(folder)/"timeout.log", 0.5)
                self.assertEqual(result["status"], "timeout")
                self.assertNotEqual(result["returncode"], 0)
                self.assertIsNone(unrelated.poll())
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(pid_file.read_text()), 0)
            finally:
                unrelated.terminate()
                unrelated.wait(timeout=5)

    def test_runner_lock_rejects_overlap_and_releases_after_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with runner.suite_lock(root):
                with self.assertRaisesRegex(RuntimeError, "Another browser runner"):
                    with runner.suite_lock(root):
                        self.fail("overlapping run acquired the lock")
            with self.assertRaisesRegex(RuntimeError, "test failure"):
                with runner.suite_lock(root):
                    raise RuntimeError("test failure")
            with runner.suite_lock(root):
                pass


if __name__ == "__main__":
    unittest.main(verbosity=2)
