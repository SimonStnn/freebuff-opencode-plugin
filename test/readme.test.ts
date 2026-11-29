import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { FALLBACK_MODELS } from "../src/models"

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")

function modelsSection(): string {
  const start = readme.indexOf("## Models")
  assert.notEqual(start, -1, "README has no ## Models section")
  const rest = readme.slice(start + "## Models".length)
  const end = rest.indexOf("\n## ")
  return end === -1 ? rest : rest.slice(0, end)
}

test("README model table lists only ids from the shipped snapshot", () => {
  const known = new Set(FALLBACK_MODELS.map((model) => model.id))
  const listed = [...modelsSection().matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1])

  assert.ok(listed.length >= 5, `expected a model table, found ${listed.length} rows`)
  for (const id of listed) {
    assert.ok(known.has(id), `README lists a model id that is not in src/models.ts: ${id}`)
  }
})

test("README documents the default model from opencode.jsonc", () => {
  const config = JSON.parse(readFileSync(new URL("../opencode.jsonc", import.meta.url), "utf8")) as { model: string }
  const defaultModel = config.model.replace(/^freebuff\//, "")
  assert.ok(
    modelsSection().includes(`\`${defaultModel}\``),
    `README does not mention the default model ${defaultModel}`,
  )
})
