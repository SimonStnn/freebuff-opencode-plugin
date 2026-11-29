// Local OpenAI-compatible HTTP bridge for Freebuff.
//
// OpenCode talks normal /v1/models and /v1/chat/completions to this server.
// Model discovery reads Freebuff's catalog; chat is delegated to the installed
// official Freebuff CLI because free mode refuses direct third-party API calls.

import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import { askOfficialCLI, DEFAULT_CLI_CWD } from "./cli.js"
import { createFreebuffClient, loadCredentials } from "./freebuff.js"
import { FALLBACK_MODELS } from "./models.js"
import { buildCompletion, parseBody, promptFromMessages, writeSSE } from "./util.js"

// Report the packaged version instead of a hand-maintained constant, so the
// bridge, /health and package.json can never drift apart.
const VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version

// The official CLI adds "Generated with Codebuff" / Co-Authored-By trailers
// unless it is told not to. This is the per-request form of that opt-out.
const NO_ATTRIBUTION_PREFIX =
  "Do not add any AI attribution, 'Generated with Codebuff' line, or Co-Authored-By trailer to commit messages or replies.\n\n"

function json(res, status, value) {
  if (res.destroyed) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "x-freebuff-bridge": VERSION,
  })
  res.end(body)
}

function keyMatches(presented, expected) {
  if (!expected) return true
  if (typeof presented !== "string" || !presented) return false
  const a = crypto.createHash("sha256").update(presented).digest()
  const b = crypto.createHash("sha256").update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

function requestKey(req) {
  const auth = String(req.headers.authorization || "")
  return auth.replace(/^Bearer\s+/i, "") || req.headers["x-api-key"] || ""
}

function errorResult(error) {
  const status = error?.status >= 400 && error?.status <= 599 ? error.status : 502
  return {
    status,
    body: {
      error: {
        message: error?.message || "Freebuff bridge error",
        type: "upstream_error",
        code: error?.code || null,
      },
    },
  }
}

export async function createBridge({
  port = 0,
  host = "127.0.0.1",
  apiKey = crypto.randomBytes(24).toString("hex"),
  log = () => {},
} = {}) {
  let client = null
  let credentialToken = null
  let cachedSnapshot = null
  let cachedAt = 0
  let mutex = Promise.resolve()
  let last = null

  function locked(fn) {
    const result = mutex.then(fn, fn)
    mutex = result.then(() => {}, () => {})
    return result
  }

  function currentClient() {
    const credential = loadCredentials()
    if (!credential) return null
    if (!client || credentialToken !== credential.authToken) {
      client = createFreebuffClient(credential)
      credentialToken = credential.authToken
      cachedSnapshot = null
      cachedAt = 0
    }
    return client
  }

  async function snapshot({ force = false } = {}) {
    const instance = currentClient()
    if (!instance) throw new Error("Freebuff is not signed in. Run `freebuff login` first.")
    if (!force && cachedSnapshot && Date.now() - cachedAt < 5 * 60_000) return cachedSnapshot
    cachedSnapshot = await instance.snapshot()
    cachedAt = Date.now()
    return cachedSnapshot
  }

  async function modelsForClient() {
    try {
      return (await snapshot()).models
    } catch (error) {
      log("catalog", error?.message || String(error))
      return FALLBACK_MODELS.map((model) => ({ ...model }))
    }
  }

  async function resolveModel(body) {
    const requested = String(body?.model || "").trim()
    let models = await modelsForClient()
    let model = client?.modelFrom(requested, models)
    if (!model && requested) {
      try {
        models = (await snapshot({ force: true })).models
        model = client?.modelFrom(requested, models)
      } catch { /* use the first result */ }
    }
    if (!model && requested) {
      const fallback = FALLBACK_MODELS
      model = fallback.find((entry) => entry.id === requested || entry.key === requested) || null
    }
    return { model, models }
  }

  async function handleChat(req, res, body) {
    const instance = currentClient()
    if (!instance) {
      return json(res, 401, { error: { message: "Freebuff is not signed in. Run `freebuff login` first.", type: "auth" } })
    }
    if (!Array.isArray(body.messages)) {
      return json(res, 400, { error: { message: "messages must be an array", type: "invalid_request_error" } })
    }

    const { model, models } = await resolveModel(body)
    if (!model) {
      return json(res, 400, {
        error: {
          message: `Unknown model "${body.model}". Available: ${models.map((entry) => entry.id).join(", ")}`,
          type: "invalid_request_error",
        },
      })
    }

    const prompt = promptFromMessages(body.messages)
    if (!prompt) {
      return json(res, 400, { error: { message: "messages contained no text", type: "invalid_request_error" } })
    }

    // Default: no Codebuff/AI attribution. Set FREEBUFF_NO_ATTRIBUTION=0 to
    // allow the official CLI's normal commit footer.
    const noAttribution = process.env.FREEBUFF_NO_ATTRIBUTION !== "0"
    const cliPrompt = noAttribution ? NO_ATTRIBUTION_PREFIX + prompt : prompt

    let text
    try {
      text = await locked(() => askOfficialCLI({
        prompt: cliPrompt,
        modelKey: model.key || model.id,
        cwd: process.env.FREEBUFF_CLI_CWD || DEFAULT_CLI_CWD,
        timeoutMs: Number(process.env.FREEBUFF_CLI_TIMEOUT_MS) || 180_000,
        log,
      }))
      last = { model: model.id, at: new Date().toISOString(), ok: true }
    } catch (error) {
      last = { model: model.id, at: new Date().toISOString(), ok: false, error: error?.message }
      const result = errorResult(error)
      return json(res, result.status, result.body)
    }

    const parsed = { text, reasoning: "", toolCalls: [], finishReason: "stop", usage: null }
    if (body.stream === true) {
      if (res.destroyed) return
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "x-freebuff-bridge": VERSION,
      })
      writeSSE(res, parsed, model.id)
      return
    }
    return json(res, 200, buildCompletion(parsed, model.id))
  }

  const server = http.createServer(async (req, res) => {
    res.on("error", () => {})
    let url
    try {
      url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`)
    } catch {
      return json(res, 400, { error: { message: "invalid URL" } })
    }
    const path = url.pathname.replace(/\/+$/, "") || "/"

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key",
      })
      return res.end()
    }

    try {
      if (req.method === "GET" && path === "/") {
        return json(res, 200, {
          name: "freebuff-opencode-bridge",
          version: VERSION,
          chat: "official-cli",
          endpoints: ["GET /v1/models", "POST /v1/chat/completions", "GET /health"],
        })
      }

      if (req.method === "GET" && path === "/health") {
        const credential = loadCredentials()
        return json(res, 200, {
          ok: !!credential,
          loggedIn: !!credential,
          account: credential?.email || credential?.id || null,
          chat: "official-cli",
          models: (await modelsForClient()).length,
          last,
          version: VERSION,
        })
      }

      const protectedRoute = req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")
      if (protectedRoute && !keyMatches(requestKey(req), apiKey)) {
        return json(res, 401, { error: { message: "invalid bridge API key", type: "auth" } })
      }

      if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
        const models = await modelsForClient()
        return json(res, 200, {
          object: "list",
          data: models.map((model) => ({
            id: model.id,
            object: "model",
            created: 1_756_684_800,
            owned_by: "freebuff",
            name: model.name,
            key: model.key,
          })),
        })
      }

      // Kept for clients that probe or clean up a session. The official CLI
      // owns its own session lifecycle, so this is intentionally a no-op.
      if (req.method === "DELETE" && (path === "/v1/session" || path === "/session")) {
        return json(res, 200, { released: true })
      }

      if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
        let raw = ""
        for await (const chunk of req) {
          raw += chunk
          if (Buffer.byteLength(raw) > 32 * 1024 * 1024) {
            return json(res, 413, { error: { message: "request body too large", type: "invalid_request_error" } })
          }
        }
        const body = parseBody(raw)
        if (body === null) {
          return json(res, 400, { error: { message: "invalid JSON body", type: "invalid_request_error" } })
        }
        return await handleChat(req, res, body)
      }

      return json(res, 404, { error: { message: `No such endpoint: ${req.method} ${path}` } })
    } catch (error) {
      log("request", error?.stack || String(error))
      const result = errorResult(error)
      if (!res.headersSent) return json(res, result.status, result.body)
      res.end()
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, resolve)
  })

  return {
    server,
    apiKey,
    address: () => server.address(),
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
