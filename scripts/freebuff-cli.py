#!/usr/bin/env python3
"""Ask the installed official Freebuff CLI one question and return its answer.

The CLI is the supported way to use Freebuff free mode. This helper drives its
real terminal UI through a PTY, then reads the CLI's own local chat transcript.
It never calls Freebuff's chat API directly.

Progress is printed as newline-delimited JSON while the CLI works:

    {"type":"reasoning","text":"..."}   chain of thought
    {"type":"activity","text":"..."}    tool call / command being executed
    {"type":"content","text":"..."}     user-facing answer text as it grows
    {"type":"result","ok":true,...}     final result

Diagnostics go to stderr only when FREEBUFF_CLI_DEBUG=1.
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


def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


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


def describe_tool(block):
    """Turn a transcript tool block into one readable activity line."""
    name = str(block.get("toolName") or "tool")
    payload = block.get("input")
    detail = ""
    if isinstance(payload, dict):
        for key in ("command", "cmd", "path", "paths", "query", "pattern"):
            if key in payload:
                value = payload[key]
                detail = " ".join(map(str, value)) if isinstance(value, list) else str(value)
                break
        if not detail:
            detail = json.dumps(payload, ensure_ascii=False)[:200]
    elif payload:
        detail = str(payload)[:200]
    line = f"⚙ {name}"
    if detail:
        line += f" — {detail}"
    output = str(block.get("output") or "").strip()
    if output:
        preview = output[:200].replace("\n", " ")
        line += f"\n↳ {preview}"
    return line + "\n"


def block_text(block):
    return str(block.get("content") or "")


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--model-key", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--timeout", type=int, default=180000)
    parser.add_argument("--continue", dest="conversation_id", default="")
    return parser.parse_args()


def main():
    args = parse_args()
    prompt = args.prompt
    config = Path(os.environ.get("FREEBUFF_CONFIG_DIR", Path.home() / ".config" / "manicode"))
    settings = config / "settings.json"
    projects = config / "projects"
    cli = os.environ.get("FREEBUFF_CLI") or shutil.which("freebuff")

    if not cli:
        emit({"type": "result", "ok": False, "text": "", "error": "freebuff CLI not found in PATH"})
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

        # A continued chat is updated in place, so it must not be treated as a
        # pre-existing conversation to skip. If the id is stale, fall back to a
        # fresh chat and report the new id in the result.
        active_conversation = args.conversation_id
        target = None
        if active_conversation:
            matches = list(projects.glob(f"*/chats/{active_conversation}/chat-messages.json")) if projects.exists() else []
            if matches:
                target = str(matches[0])
                baseline.discard(target)
                debug(f"continuing Freebuff chat {active_conversation}")
            else:
                debug(f"Freebuff chat {active_conversation} not found; starting a new chat")
                active_conversation = ""

        master, slave = pty.openpty()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        command = [cli, "--cwd", args.cwd, "--trust-agents"]
        if active_conversation:
            command += ["--continue", active_conversation]
        process = subprocess.Popen(
            command,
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
        emitted = {}
        try:
            # Wait until the CLI's input box is on screen before typing.
            while time.time() < min(started + 30, deadline):
                pump(0.2)
                lower = bytes(raw[-200000:]).lower()
                if (
                    b"coding task" in lower
                    or b"current task" in lower
                    or b"enter a" in lower
                    or b"session active" in lower
                ):
                    break
            pump(0.5)
            debug(f"cli ready after {time.time() - started:.1f}s")

            write_all(master, prompt.encode("utf-8") + b"\r")

            while time.time() < deadline and not answer:
                pump(0.25)
                if not projects.exists():
                    continue
                candidates = (
                    [Path(target)]
                    if target
                    else [
                        path for path in sorted(projects.glob("*/chats/*/chat-messages.json"))
                        if str(path) not in baseline
                    ]
                )
                for path in candidates:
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
                        if message.get("variant") != "ai":
                            continue
                        identifier = str(message.get("id") or path.name)
                        blocks = message.get("blocks") or []
                        for position, block in enumerate(blocks):
                            if not isinstance(block, dict):
                                continue
                            key = (identifier, position, block.get("type"))
                            kind = block.get("type")
                            if kind == "text":
                                text = block_text(block)
                                sent = emitted.get(key, 0)
                                if len(text) > sent:
                                    delta = text[sent:]
                                    emitted[key] = len(text)
                                    if block.get("textType") == "reasoning":
                                        emit({"type": "reasoning", "text": delta})
                                    else:
                                        emit({"type": "content", "text": delta})
                            elif kind == "tool":
                                line = describe_tool(block)
                                if emitted.get(key) != line:
                                    emitted[key] = line
                                    emit({"type": "activity", "text": line})
                        if not message.get("isComplete"):
                            continue
                        visible = [
                            block_text(block) for block in blocks
                            if isinstance(block, dict)
                            and block.get("type") == "text"
                            and block.get("textType") != "reasoning"
                            and block_text(block).strip()
                        ]
                        answer = "".join(visible).strip()
                        if not answer:
                            answer = "".join(
                                block_text(block) for block in blocks
                                if isinstance(block, dict) and block.get("type") == "text"
                            ).strip()
                        if answer:
                            active_conversation = active_conversation or path.parent.name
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

        emit({
            "type": "result",
            "ok": bool(answer),
            "text": answer,
            "error": error,
            "conversationId": active_conversation,
            "exitCode": process.returncode,
        })


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        emit({"type": "result", "ok": False, "text": "", "error": str(exc)})
