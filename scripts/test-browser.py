#!/usr/bin/env python3
"""Run the main-app browser suites serially against an already-running Vite.

Example: python3 scripts/test-browser.py --output /private/tmp/trivor-browser
The runner never starts/stops Vite or reuses a user's browser. Logs and actual
exit codes are retained even when a suite times out or is interrupted.
"""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
SUITES = {
    "regressions": "browser-regressions.py",
    "animation": "browser-animation.py",
    "stl": "browser-stl-export.py",
    "imports": "browser-converted-import.py",
}


@contextmanager
def suite_lock(root=ROOT):
    key = hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:16]
    path = Path(tempfile.gettempdir()) / f"trivor-browser-{key}.lock"
    with path.open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError("Another browser runner is active for this checkout; wait for it to finish") from error
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def signal_test_group(process, sig):
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        return
    except PermissionError:
        # Darwin can return EPERM (not ESRCH) for a group containing only the
        # unreaped zombie leader. Prove no live member remains before accepting
        # that result; actual signal permission failures must propagate.
        groups = subprocess.check_output(["ps", "-axo", "pgid=,stat="], text=True)
        for line in groups.splitlines():
            fields = line.split()
            if fields and fields[0] == str(process.pid):
                if len(fields) != 2 or not fields[1].startswith("Z"):
                    raise


def stop_test_process(process, grace=3):
    """Signal only the session/process group this runner created for one suite."""
    # Popen.wait() can reap the leader while handling KeyboardInterrupt. Its
    # old PID is no longer an owned signalling boundary once returncode is set.
    if process.returncode is not None:
        return
    signal_test_group(process, signal.SIGTERM)
    # Do not reap the group leader yet. Keeping its PID allocated prevents PID
    # reuse between TERM and KILL, even if it exits before its children.
    time.sleep(grace)
    # The parent can exit before an unresponsive driver/browser child does.
    # A dedicated process group lets us reap that remainder without looking up
    # or signalling browsers by executable name.
    signal_test_group(process, signal.SIGKILL)
    process.wait()


def run_suite(command, log_path, timeout, env=None):
    started = time.monotonic()
    status = "failed"
    with log_path.open("w") as log:
        process = subprocess.Popen(command, cwd=ROOT, stdout=log,
                                   stderr=subprocess.STDOUT, env=env,
                                   start_new_session=True)
        try:
            process.wait(timeout=timeout)
            status = "passed" if process.returncode == 0 else "failed"
        except subprocess.TimeoutExpired:
            status = "timeout"
            log.write(f"\nFAIL suite exceeded {timeout:g}s; cleaning only its process group\n")
            log.flush()
            stop_test_process(process)
        except KeyboardInterrupt:
            status = "interrupted"
            stop_test_process(process)
    return {"status": status, "returncode": process.returncode,
            "elapsedSeconds": round(time.monotonic() - started, 2),
            "log": str(log_path)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", action="append", choices=SUITES,
                        help="Run only these suites, serially (default: all)")
    parser.add_argument("--timeout", type=float, default=300,
                        help="Deadline per suite including browser teardown, in seconds (default: 300)")
    parser.add_argument("--output", type=Path,
                        help="Log/report directory (default: a new temporary directory)")
    args = parser.parse_args()
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be finite and positive")
    output = (args.output or Path(tempfile.mkdtemp(prefix="trivor-browser-"))).resolve()
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    # Record the browser process lifecycle when diagnosing a shutdown failure.
    env["DEBUG"] = ",".join(filter(None, [env.get("DEBUG"), "pw:browser"]))
    report = []

    def interrupted(_signum, _frame):
        # CI/tool cancellation often sends TERM, not the terminal's Ctrl-C.
        # Route both through run_suite's owned-process cleanup and report.
        raise KeyboardInterrupt

    previous_term = signal.signal(signal.SIGTERM, interrupted)
    try:
        with suite_lock():
            output.mkdir(parents=True, exist_ok=True)
            (output / "result.json").unlink(missing_ok=True)
            for name in args.suite or SUITES:
                print(f"START {name} (deadline {args.timeout:g}s)", flush=True)
                command = [sys.executable, "-u", str(ROOT / "tests" / SUITES[name])]
                if name != "regressions":
                    command += ["--output", str(output / name)]
                result = {"suite": name, **run_suite(command, output / f"{name}.log", args.timeout, env)}
                report.append(result)
                (output / "result.json").write_text(json.dumps(report, indent=2) + "\n")
                print(Path(result["log"]).read_text(), end="", flush=True)
                print(f"{result['status'].upper()} {name}: exit {result['returncode']}", flush=True)
                if result["status"] != "passed":
                    return 130 if result["status"] == "interrupted" else 124 if result["status"] == "timeout" else 1
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("Browser runner interrupted before starting the next suite", file=sys.stderr)
        return 130
    finally:
        signal.signal(signal.SIGTERM, previous_term)
    print(f"REPORT {output / 'result.json'}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
