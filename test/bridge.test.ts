import assert from "node:assert/strict"
import test from "node:test"
import { FALLBACK_MODELS } from "../src/models"
import { buildCompletion, parseSSE, promptFromMessages, slug } from "../src/util"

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
