#!/usr/bin/env python3
"""Ask the installed official Freebuff CLI one question and return its answer.

The CLI is the supported way to use Freebuff free mode. This helper drives its
real terminal UI through a PTY, then reads the CLI's own local chat transcript.
It never calls Freebuff's chat API directly.

Output is a single JSON object on stdout. Diagnostics go to stderr only when
FREEBUFF_CLI_DEBUG=1.
"""

import argparse
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

DEBUG = os.environ.get("FREEBUFF_CLI_DEBUG") == "1"


def debug(message):
    if DEBUG:
        print(f"[freebuff-cli] {message}", file=sys.stderr, flush=True)


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def write_all(fd, data, timeout=60):
    """Write to a PTY in small chunks, waiting for the CLI to drain its buffer."""
    view = memoryview(data)
    deadline = time.time() + timeout
    while view:
        remaining = deadline - time.time()
        if remaining <= 0:
            raise TimeoutError("timed out writing the prompt to the Freebuff CLI")
        _, writable, _ = select.select([], [fd], [], min(1.0, remaining))
        if not writable:
            continue
        written = os.write(fd, view[:1024])
        view = view[written:]


def kill(process, pgid):
    """Stop the CLI wrapper and every process it spawned."""
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=3)
    except Exception:
        pass
    # The wrapper can exit while its real CLI binary is still alive. Always
    # follow up with SIGKILL on the whole group before settings are restored.
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=1)
    except Exception:
        pass


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--model-key", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--timeout", type=int, default=180000)
    return parser.parse_args()


def main():
    args = parse_args()
    prompt = args.prompt
    config = Path(os.environ.get("FREEBUFF_CONFIG_DIR", Path.home() / ".config" / "manicode"))
    settings = config / "settings.json"
    projects = config / "projects"
    cli = os.environ.get("FREEBUFF_CLI") or shutil.which("freebuff")

    if not cli:
        print(json.dumps({"ok": False, "error": "freebuff CLI not found in PATH"}))
        return

    config.mkdir(parents=True, exist_ok=True)
    lock_path = config / ".freebuff-integration.lock"
    with lock_path.open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)

        original_raw = settings.read_text() if settings.exists() else None
        original = json.loads(original_raw) if original_raw else {}
        modified = dict(original)
        modified["freebuffModelKey"] = args.model_key
        write_json(settings, modified)
        debug(f"temporarily selected model {args.model_key}")

        baseline = set()
        if projects.exists():
            baseline = {str(path) for path in projects.glob("*/chats/*/chat-messages.json")}

        master, slave = pty.openpty()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        process = subprocess.Popen(
            [cli, "--cwd", args.cwd, "--trust-agents"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env=env,
            cwd=args.cwd,
            close_fds=True,
            start_new_session=True,
        )
        pgid = process.pid
        os.close(slave)

        raw = bytearray()
        started = time.time()
        deadline = started + max(10, args.timeout / 1000)

        def pump(seconds):
            end = min(time.time() + seconds, deadline)
            while time.time() < end:
                readable, _, _ = select.select([master], [], [], 0.2)
                if not readable:
                    continue
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return
                if not data:
                    return
                raw.extend(data)

        def restore():
            if original_raw is None:
                settings.unlink(missing_ok=True)
            else:
                settings.write_text(original_raw)

        answer = ""
        error = ""
        try:
            # Wait until the CLI's input box is on screen before typing.
            while time.time() < min(started + 30, deadline):
                pump(0.2)
                lower = bytes(raw[-200000:]).lower()
                if b"coding task" in lower or b"enter a" in lower:
                    break
            pump(0.5)
            debug(f"cli ready after {time.time() - started:.1f}s")

            write_all(master, prompt.encode("utf-8") + b"\r")

            while time.time() < deadline and not answer:
                pump(0.5)
                if not projects.exists():
                    continue
                for path in sorted(projects.glob("*/chats/*/chat-messages.json")):
                    if str(path) in baseline:
                        continue
                    try:
                        messages = json.loads(path.read_text())
                    except Exception:
                        continue
                    indices = [
                        index for index, message in enumerate(messages)
                        if message.get("variant") == "user" and message.get("content") == prompt
                    ]
                    if not indices:
                        continue
                    for message in messages[indices[-1] + 1:]:
                        if message.get("variant") != "ai" or not message.get("isComplete"):
                            continue
                        blocks = message.get("blocks") or []
                        text = "".join(
                            block.get("content", "")
                            for block in blocks
                            if isinstance(block, dict) and block.get("type") == "text"
                        )
                        if text.strip():
                            answer = text
                            debug(f"answer found in {path}")
                            break
                    if answer:
                        break

            if not answer:
                error = "official Freebuff CLI did not return an answer before the timeout"
        except Exception as exc:
            error = f"official Freebuff CLI helper failed: {exc}"
            debug(error)
        finally:
            try:
                os.write(master, b"/exit\r")
            except OSError:
                pass
            pump(3)
            try:
                os.write(master, b"\x03")
            except OSError:
                pass
            pump(1)
            kill(process, pgid)
            restore()
            if DEBUG:
                (config / f".freebuff-cli-raw-{os.getpid()}.log").write_bytes(bytes(raw[-200000:]))
            try:
                os.close(master)
            except OSError:
                pass

        print(json.dumps({
            "ok": bool(answer),
            "text": answer,
            "error": error,
            "exitCode": process.returncode,
        }))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "text": "", "error": str(exc)}))
