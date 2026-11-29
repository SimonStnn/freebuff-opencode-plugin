// Read-only Freebuff catalog client used by the local bridge.
//
// Freebuff free mode only works through the official CLI/Desktop apps, so this
// module deliberately does not implement chat, admission, or agent-run calls.
// It only reads the public model catalog and session summary so OpenCode can
// show the installed Freebuff models. Chat requests are handled by src/cli.js.

import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { normalizeName, slug } from "./util.js"

const CLIENT_VERSION = "0.2.38"
const USER_AGENT =
  "ai-sdk/openai-compatible/0.0.0-test/codebuff ai-sdk/provider-utils/3.0.25 runtime/browser"

export function apiBase() {
  return (process.env.FREEBUFF_API_BASE || process.env.FREEBUFF_HOST || "https://www.codebuff.com").replace(/\/+$/, "")
}

function configDir() {
  return process.env.FREEBUFF_CONFIG_DIR || path.join(os.homedir(), ".config", "manicode")
}

function b64url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function sha256hex(value) {
  return crypto.createHash("sha256").update(value ?? "").digest("hex")
}

function errorFrom(res, json, text) {
  const code = json?.status || json?.error || json?.code || ""
  const message = json?.message || json?.error || (typeof text === "string" ? text.slice(0, 300) : "") || `HTTP ${res.status}`
  return new FreebuffError(message, { status: res.status, code, body: json ?? text?.slice(0, 500) })
}

export class FreebuffError extends Error {
  constructor(message, { status = 0, code = "", body = null } = {}) {
    super(message)
    this.name = "FreebuffError"
    this.status = status
    this.code = String(code || "")
    this.body = body
  }
}

export function loadCredentials() {
  const fromEnv = process.env.FREEBUFF_AUTH_TOKEN
  if (fromEnv) {
    return {
      authToken: fromEnv,
      id: process.env.FREEBUFF_USER_ID || "",
      email: process.env.FREEBUFF_EMAIL || "",
      name: process.env.FREEBUFF_NAME || "",
      source: "env",
    }
  }

  const file = path.join(configDir(), "credentials.json")
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))?.default
    if (!raw?.authToken) return null
    try { fs.chmodSync(file, 0o600) } catch { /* best effort */ }
    return { ...raw, source: file }
  } catch {
    return null
  }
}

function loadDeviceRecord() {
  const file = path.join(configDir(), "device-key.json")
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!record?.privateKey) return null
    return { ...record, registrations: { ...(record.registrations || {}) } }
  } catch {
    return null
  }
}

function generateDeviceRecord() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  return {
    version: 1,
    publicKey: b64url(publicKey.export({ type: "spki", format: "der" }).subarray(-32)),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    registrations: {},
  }
}

function signHeaders({ privateKey, keyId, method, pathname, bodyText, fetchId }) {
  if (!privateKey || !keyId) return {}
  const timestamp = String(Date.now())
  const payload = [
    "freebuff-device-v1",
    String(method).toUpperCase(),
    pathname,
    timestamp,
    sha256hex(bodyText ?? ""),
    fetchId || "",
  ].join("\n")
  const key = crypto.createPrivateKey({
    key: Buffer.from(privateKey, "base64"),
    format: "der",
    type: "pkcs8",
  })
  return {
    "x-freebuff-device-key": keyId,
    "x-freebuff-device-ts": timestamp,
    "x-freebuff-device-sig": b64url(crypto.sign(null, Buffer.from(payload), key)),
  }
}

/**
 * Create a client bound to the credentials found at creation time.
 * Token changes on disk are picked up on the next client creation.
 */
export function createFreebuffClient(credential = loadCredentials()) {
  if (!credential?.authToken) throw new Error("Freebuff is not signed in. Run `freebuff login` first.")
  const host = apiBase()
  const scope = `${host} user:${credential.id || ""}`
  const device = loadDeviceRecord() || generateDeviceRecord()
  let fetchId = ""
  let deviceKeyId = device.registrations?.[scope] || ""
  let deviceRegistration = null

  async function registerDevice() {
    if (deviceKeyId) return deviceKeyId
    if (deviceRegistration) return deviceRegistration
    deviceRegistration = (async () => {
      try {
        const res = await fetch(`${host}/api/v1/freebuff/device-keys`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${credential.authToken}`,
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify({ publicKey: device.publicKey, client: "cli" }),
          signal: AbortSignal.timeout(15_000),
        })
        const text = await res.text()
        const json = text ? JSON.parse(text) : null
        if (res.ok && json?.keyId) {
          deviceKeyId = json.keyId
          device.registrations[scope] = deviceKeyId
          return deviceKeyId
        }
        return ""
      } catch {
        return ""
      }
    })()
    return deviceRegistration
  }

  async function call(pathname, { method = "GET", body = null, extra = {}, timeoutMs = 120_000 } = {}) {
    const bodyText = body == null ? null : typeof body === "string" ? body : JSON.stringify(body)
    const keyId = await registerDevice()
    const headers = {
      Authorization: `Bearer ${credential.authToken}`,
      "User-Agent": USER_AGENT,
      "x-freebuff-client-version": CLIENT_VERSION,
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client": "cli",
      ...(fetchId ? { "x-freebuff-catalog-fetch": fetchId } : {}),
      ...signHeaders({
        privateKey: device.privateKey,
        keyId,
        method,
        pathname,
        bodyText,
        fetchId,
      }),
      ...extra,
    }
    if (bodyText != null) headers["Content-Type"] = "application/json"

    const res = await fetch(`${host}${pathname}`, {
      method,
      headers,
      body: bodyText ?? undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* non-JSON */ }
    if (!res.ok) throw errorFrom(res, json, text)
    return { status: res.status, ok: res.ok, json, text, headers: res.headers }
  }

  async function snapshot() {
    const catalog = await call("/api/v1/freebuff/models")
    fetchId = catalog.json?.fetchId || fetchId
    const session = await call("/api/v1/freebuff/session", {
      extra: { "x-freebuff-include-unused-rate-limits": "1" },
    })
    const prices = session.json?.freebucks?.prices || {}
    const seen = new Map()
    const models = (catalog.json?.rows || [])
      .filter((row) => row?.key && row?.handle)
      .map((row) => {
        const name = row.displayName || row.name || row.key
        let id = slug(name) || slug(row.key)
        if (seen.has(id)) id = `${id}-${row.key.replace(/^m-/, "")}`
        seen.set(id, true)
        return {
          id,
          key: row.key,
          handle: row.handle,
          name,
          price: prices[row.key] ?? null,
          access: row.access || "open",
          locked: row.access === "locked",
          contextWindow: row.contextWindow || 200_000,
          multimodal: !!row.multimodal,
          section: row.placement?.section || "",
        }
      })

    return {
      models,
      fetchId,
      balance: session.json?.freebucks?.balance ?? 0,
      daily: session.json?.freebucks?.daily ?? null,
      status: session.json?.status || "none",
      lockedModelIds: session.json?.freebucks?.planRequiredModelIds || [],
    }
  }

  function modelFrom(requestedModel, models) {
    const requested = String(requestedModel ?? "").trim()
    if (!requested) return models[0] || null
    const normalized = normalizeName(requested)
    return (
      models.find((model) => model.key === requested) ||
      models.find((model) => model.id === requested) ||
      models.find((model) => normalizeName(model.name) === normalized) ||
      models.find((model) => normalizeName(model.id) === normalized) ||
      null
    )
  }

  return {
    account: { id: credential.id || "", email: credential.email || "", name: credential.name || "" },
    call,
    snapshot,
    modelFrom,
    get fetchId() { return fetchId },
  }
}
