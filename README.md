# Freebuff for OpenCode

Use the Freebuff models already installed on this machine from OpenCode's normal model picker.

Freebuff free mode only works through its official CLI, desktop app, or website. This integration respects that: model discovery reads Freebuff's catalog, and every chat prompt is sent through the installed `freebuff` CLI itself. It does not call Freebuff's chat API directly.

The repository adds a small OpenCode V2 plugin. At startup the plugin:

1. starts a local OpenAI-compatible bridge on `127.0.0.1` (random free port),
2. registers a `freebuff` provider with a random per-process local API key, and
3. adds the Freebuff catalog to `/models` as `freebuff/<model>`.

No credentials, tokens, or device keys are stored in this repository. The bridge reads them from the official Freebuff CLI config, so `freebuff login` remains the only sign-in step.

## Requirements

- OpenCode 2.x
- `freebuff` CLI installed and signed in
- Node.js 20+
- Python 3 (standard library only)

Check sign-in with:

```sh
freebuff doctor
```

If needed, sign in first:

```sh
freebuff login
```

## Use

Run OpenCode from this directory:

```sh
opencode
```

Then open `/models` and select any `freebuff/...` model, for example:

```text
freebuff/deepseek-v4-1-flash
freebuff/solar-mini-4
freebuff/glyph-cluster
```

To verify registration without opening the TUI:

```sh
opencode models --standalone | grep '^freebuff/'
```

To send one test prompt:

```sh
opencode run --standalone --model freebuff/deepseek-v4-1-flash "Reply with exactly: OK"
```

Each chat request briefly opens the real CLI in a private PTY, temporarily selects the requested model in the CLI settings, waits for the CLI's own transcript to contain the completed answer, and then restores the previous settings. Requests are serialized so this never races with another bridge request.

## Tests

```sh
npm test
```

## Standalone bridge

The plugin starts the bridge automatically. A standalone process is also available for debugging or for other OpenAI-compatible clients:

```sh
node bin/freebuff-bridge.js
```

It listens on `http://127.0.0.1:8787/v1` by default with API key `freebuff-local`:

```sh
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/v1/models \
  -H 'Authorization: Bearer freebuff-local'
```

A chat request can be tested with:

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer freebuff-local' \
  -H 'Content-Type: application/json' \
  -d '{"model":"solar-mini-4","stream":false,"messages":[{"role":"user","content":"Reply with exactly: OK"}]}'
```

Useful environment variables:

| Variable | Purpose |
| --- | --- |
| `FREEBUFF_API_BASE` | Override the Freebuff API origin for catalog reads (default `https://www.codebuff.com`). |
| `FREEBUFF_CONFIG_DIR` | Override the official CLI config directory. |
| `FREEBUFF_AUTH_TOKEN` | Use an auth token from the environment for catalog reads instead of the CLI credentials file. |
| `FREEBUFF_CLI` | Path to the official `freebuff` executable. |
| `FREEBUFF_CLI_CWD` | Directory passed to the CLI. Defaults to the bridge process working directory. |
| `FREEBUFF_CLI_TIMEOUT_MS` | Maximum wait for one CLI answer (default `180000`). |
| `FREEBUFF_PYTHON` | Python 3 executable used for the PTY helper. |
| `FREEBUFF_CLI_DEBUG=1` | Print helper diagnostics to stderr. |
| `PORT`, `HOST`, `FREEBUFF_BRIDGE_KEY` | Standalone bridge listen address and API key. |

## Files

```text
.opencode/plugins/freebuff/index.js  OpenCode V2 plugin: bridge lifecycle + model registration
scripts/freebuff-cli.py              PTY helper that drives the official CLI and reads its transcript
src/cli.js                           Node wrapper around the official-CLI helper
src/bridge.js                        OpenAI-compatible HTTP endpoints
src/freebuff.js                      Read-only Freebuff catalog client
src/models.js                        Catalog snapshot used as a fallback list
src/util.js                          Prompt/SSE conversion helpers
opencode.jsonc                       Default OpenCode model
```

## Notes

This is an unofficial integration and is not affiliated with Codebuff or Freebuff. OpenCode tool calls are not forwarded: the official CLI owns its own tool runtime, so the bridge is text-in/text-out.
