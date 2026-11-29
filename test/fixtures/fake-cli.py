#!/usr/bin/env python3
"""Deterministic stand-in for freebuff-cli.py used by unit tests."""

import json

events = [
    {"type": "reasoning", "text": "I should check the files first."},
    {"type": "activity", "text": "⚙ read_files — README.md\n"},
    {"type": "content", "text": "Hello "},
    {"type": "content", "text": "world"},
    {"type": "result", "ok": True, "text": "Hello world", "error": "", "exitCode": 0},
]

for event in events:
    print(json.dumps(event), flush=True)
