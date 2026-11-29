import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { askOfficialCLI } from "../src/cli"
import { shouldRunCLI } from "../src/util"
import type { CLIEvent } from "../src/types"

const FAKE_HELPER = fileURLToPath(new URL("./fixtures/fake-cli.py", import.meta.url))

test("the CLI helper forwards reasoning, activity and answer deltas", async () => {
  const previous = process.env.FREEBUFF_PYTHON
  process.env.FREEBUFF_PYTHON = FAKE_HELPER
  const events: CLIEvent[] = []
  try {
    const answer = await askOfficialCLI({
      prompt: "Say hello",
      modelKey: "m-test",
      onEvent: (event) => events.push(event),
    })
    assert.equal(answer, "Hello world")
    assert.deepEqual(events.map((event) => event.type), ["reasoning", "activity", "content", "content"])
    assert.equal((events[0] as { text: string }).text, "I should check the files first.")
    assert.match((events[1] as { text: string }).text, /read_files/)
  } finally {
    if (previous === undefined) delete process.env.FREEBUFF_PYTHON
    else process.env.FREEBUFF_PYTHON = previous
  }
})

test("no CLI session is started without a real user prompt", () => {
  assert.equal(shouldRunCLI({ messages: [{ role: "system", content: "You are a title generator" }] }), false)
  assert.equal(shouldRunCLI({ messages: [{ role: "user", content: "   " }] }), false)
  assert.equal(shouldRunCLI({}), false)
  assert.equal(shouldRunCLI({ messages: [{ role: "user", content: "Fix the bug" }] }), true)
})
