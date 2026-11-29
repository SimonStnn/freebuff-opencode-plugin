#!/usr/bin/env python3
"""Deterministic stand-in for freebuff-cli.py used by unit tests."""

import json
import os
import sys

args_file = os.environ.get("FAKE_CLI_ARGS_FILE")
if args_file:
    with open(args_file, "w", encoding="utf-8") as handle:
        json.dump(sys.argv, handle)

conversation = ""
if "--continue" in sys.argv:
    index = sys.argv.index("--continue")
    if index + 1 < len(sys.argv):
        conversation = sys.argv[index + 1]

events = [
    {"type": "reasoning", "text": "I should check the files first."},
    {"type": "activity", "text": "⚙ read_files — README.md\n"},
    {"type": "content", "text": "Hello "},
    {"type": "content", "text": "world"},
    {
        "type": "result",
        "ok": True,
        "text": "Hello world",
        "error": "",
        "conversationId": conversation or "test-conversation",
        "exitCode": 0,
    },
]

for event in events:
    print(json.dumps(event), flush=True)
