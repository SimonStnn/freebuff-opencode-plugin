import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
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
  let conversation = ""
  try {
    const answer = await askOfficialCLI({
      prompt: "Say hello",
      modelKey: "m-test",
      onEvent: (event) => events.push(event),
      onResult: (result) => { conversation = result.conversationId || "" },
    })
    assert.equal(answer, "Hello world")
    assert.equal(conversation, "test-conversation")
    assert.deepEqual(events.map((event) => event.type), ["reasoning", "activity", "content", "content"])
    assert.equal((events[0] as { text: string }).text, "I should check the files first.")
    assert.match((events[1] as { text: string }).text, /read_files/)
  } finally {
    if (previous === undefined) delete process.env.FREEBUFF_PYTHON
    else process.env.FREEBUFF_PYTHON = previous
  }
})

test("the CLI helper passes a known conversation id to the official CLI", async () => {
  const previousPython = process.env.FREEBUFF_PYTHON
  const previousArgsFile = process.env.FAKE_CLI_ARGS_FILE
  const directory = "/tmp/opencode"
  const argsFile = path.join(directory, `freebuff-cli-args-${process.pid}.json`)
  fs.mkdirSync(directory, { recursive: true })
  process.env.FREEBUFF_PYTHON = FAKE_HELPER
  process.env.FAKE_CLI_ARGS_FILE = argsFile
  try {
    await askOfficialCLI({
      prompt: "Follow up",
      modelKey: "m-test",
      conversationId: "chat-123",
    })
    const args = JSON.parse(fs.readFileSync(argsFile, "utf8")) as string[]
    const flag = args.indexOf("--continue")
    assert.ok(flag >= 0)
    assert.equal(args[flag + 1], "chat-123")
  } finally {
    fs.rmSync(argsFile, { force: true })
    if (previousPython === undefined) delete process.env.FREEBUFF_PYTHON
    else process.env.FREEBUFF_PYTHON = previousPython
    if (previousArgsFile === undefined) delete process.env.FAKE_CLI_ARGS_FILE
    else process.env.FAKE_CLI_ARGS_FILE = previousArgsFile
  }
})

test("no CLI session is started without a real user prompt", () => {
  assert.equal(shouldRunCLI({ messages: [{ role: "system", content: "You are a title generator" }] }), false)
  assert.equal(shouldRunCLI({ messages: [{ role: "user", content: "   " }] }), false)
  assert.equal(shouldRunCLI({}), false)
  assert.equal(shouldRunCLI({ messages: [{ role: "user", content: "Fix the bug" }] }), true)
})
