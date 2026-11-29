// Runs the installed official Freebuff CLI and returns its answer.
//
// Freebuff free mode explicitly refuses third-party API clients, so all chat
// traffic goes through the real CLI terminal UI. The helper reads the CLI's
// own local chat transcript instead of scraping terminal escape codes.

import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { CLIEvent, LogFn } from "./types"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPER = path.resolve(HERE, "..", "scripts", "freebuff-cli.py")

// The official CLI indexes its working directory on every launch. Use this
// small integration repo instead of the caller's cwd: chat is text-only, and a
// large cwd can make the CLI take minutes to become ready.
export const DEFAULT_CLI_CWD = path.resolve(HERE, "..")

type CLIResult = Extract<CLIEvent, { type: "result" }>

interface AskOptions {
  prompt?: string
  modelKey?: string
  cwd?: string
  timeoutMs?: number
  // Resume an earlier Freebuff chat instead of creating a new one.
  conversationId?: string
  log?: LogFn
  onEvent?: (event: CLIEvent) => void
  onResult?: (result: CLIResult) => void
}

export function askOfficialCLI({
  prompt,
  modelKey,
  cwd = DEFAULT_CLI_CWD,
  timeoutMs = 180_000,
  conversationId,
  log = () => {},
  onEvent = () => {},
  onResult = () => {},
}: AskOptions = {}): Promise<string> {
  if (!prompt || !modelKey) return Promise.reject(new Error("prompt and modelKey are required"))

  const args = [
    HELPER,
    `--prompt=${prompt}`,
    `--model-key=${modelKey}`,
    `--cwd=${cwd}`,
    `--timeout=${Math.max(10_000, timeoutMs)}`,
  ]
  if (conversationId) args.push("--continue", conversationId)

  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FREEBUFF_PYTHON || "python3", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })
    let stdout = ""
    let stderr = ""
    let result: CLIResult | null = null

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => { stdout += chunk })
    child.stderr.on("data", (chunk: string) => { stderr += chunk })

    child.on("error", (error: Error) => {
      reject(new Error(`could not start Freebuff CLI helper: ${error.message}`))
    })

    child.on("close", () => {
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let event: CLIEvent
        try {
          event = JSON.parse(trimmed) as CLIEvent
        } catch {
          log("cli", `invalid helper output: ${trimmed.slice(0, 500)}`)
          continue
        }
        if (event.type === "result") result = event
        else onEvent(event)
      }

      if (!result) {
        log("cli", stderr.trim() || "CLI helper returned no output")
        return reject(new Error("Freebuff CLI helper returned no output"))
      }
      onResult(result)
      if (!result.ok || !result.text) {
        return reject(new Error(result.error || "Freebuff CLI returned no answer"))
      }
      resolve(result.text)
    })
  })
}
