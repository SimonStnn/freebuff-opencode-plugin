import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createBridge } from "../src/bridge"
import { FALLBACK_MODELS } from "../src/models"
import { buildCompletion, parseSSE, promptFromMessages, slug } from "../src/util"

const FAKE_HELPER = fileURLToPath(new URL("./fixtures/fake-cli.py", import.meta.url))

test("model ids are stable, unique OpenCode ids", () => {
  const ids = FALLBACK_MODELS.map((model) => model.id)
  assert.ok(ids.length > 10)
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) {
    assert.match(id, /^[a-z0-9-]+$/)
    assert.ok(!id.startsWith("-") && !id.endsWith("-"))
  }
  for (const model of FALLBACK_MODELS) {
    assert.match(model.key, /^m-[0-9a-f]+$/)
    assert.ok(model.name)
    assert.ok(model.contextWindow > 0)
  }
})

test("only the latest user message becomes a single-line CLI prompt", () => {
  const prompt = promptFromMessages([
    { role: "system", content: "Be concise." },
    { role: "developer", content: "You are an agent in a harness." },
    { role: "user", content: "Older question" },
    { role: "assistant", content: "Older answer" },
    { role: "user", content: "Hello\nworld" },
  ])

  assert.equal(prompt, "Hello world")
  assert.ok(!prompt.includes("\n"))
  assert.ok(!prompt.includes("harness"))
  assert.ok(!prompt.includes("Older"))
})

test("SSE is aggregated into an OpenAI completion", () => {
  const raw = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}',
    'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}],"usage":{"total_tokens":2}}',
    "data: [DONE]",
  ].join("\n")
  const parsed = parseSSE(raw)
  const completion = buildCompletion(parsed, "test-model")

  assert.equal(parsed.text, "Hello")
  assert.equal(parsed.finishReason, "stop")
  assert.equal((completion.choices as Array<{ message: { content: string } }>)[0].message.content, "Hello")
  assert.equal((completion.usage as { total_tokens: number }).total_tokens, 2)
})

test("slug creates readable model ids", () => {
  assert.equal(slug("Claude Haiku 5.5 · 100k context"), "claude-haiku-5-5-100k-context")
  assert.equal(slug("DeepSeek V4.1 Flash"), "deepseek-v4-1-flash")
})

test("one OpenCode session reuses the same Freebuff conversation", async () => {
  const previous = {
    token: process.env.FREEBUFF_AUTH_TOKEN,
    apiBase: process.env.FREEBUFF_API_BASE,
    configDir: process.env.FREEBUFF_CONFIG_DIR,
    python: process.env.FREEBUFF_PYTHON,
    argsFile: process.env.FAKE_CLI_ARGS_FILE,
  }
  const directory = path.join("/tmp/opencode", `freebuff-session-${process.pid}`)
  const argsFile = path.join(directory, "args.json")
  const mapFile = path.join(directory, ".freebuff-opencode-sessions.json")
  fs.mkdirSync(directory, { recursive: true })

  process.env.FREEBUFF_AUTH_TOKEN = "test-token"
  process.env.FREEBUFF_API_BASE = "http://127.0.0.1:1"
  process.env.FREEBUFF_CONFIG_DIR = directory
  process.env.FREEBUFF_PYTHON = FAKE_HELPER
  process.env.FAKE_CLI_ARGS_FILE = argsFile

  const bridge = await createBridge({ apiKey: "test-key", log: () => {} })
  try {
    const address = bridge.address()
    assert.ok(address && typeof address === "object")
    const url = `http://127.0.0.1:${address.port}/v1/chat/completions`
    const post = (text: string, extra: Record<string, string> = {}) => fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-key",
        "Content-Type": "application/json",
        ...extra,
      },
      body: JSON.stringify({
        model: FALLBACK_MODELS[0].id,
        stream: false,
        messages: [{ role: "user", content: text }],
      }),
    })

    const first = await post("First message", {
      "x-freebuff-kind": "primary",
      "x-freebuff-session": "session-1",
    })
    assert.equal(first.status, 200)
    const saved = JSON.parse(fs.readFileSync(mapFile, "utf8")) as Record<string, string>
    assert.equal(saved["session-1"], "test-conversation")

    const second = await post("Follow-up message", {
      "x-freebuff-kind": "primary",
      "x-freebuff-session": "session-1",
    })
    assert.equal(second.status, 200)
    const args = JSON.parse(fs.readFileSync(argsFile, "utf8")) as string[]
    const flag = args.indexOf("--continue")
    assert.ok(flag >= 0)
    assert.equal(args[flag + 1], "test-conversation")

    fs.rmSync(argsFile, { force: true })
    const auxiliary = await post("Title this", {
      "x-freebuff-kind": "title",
      "x-freebuff-session": "session-1",
    })
    assert.equal(auxiliary.status, 400)
    assert.equal(fs.existsSync(argsFile), false)
  } finally {
    await bridge.close()
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restore("FREEBUFF_AUTH_TOKEN", previous.token)
    restore("FREEBUFF_API_BASE", previous.apiBase)
    restore("FREEBUFF_CONFIG_DIR", previous.configDir)
    restore("FREEBUFF_PYTHON", previous.python)
    restore("FAKE_CLI_ARGS_FILE", previous.argsFile)
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
