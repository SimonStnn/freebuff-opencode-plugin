// Read-only Freebuff catalog client used by the local bridge.
//
// Freebuff free mode only works through the official CLI/Desktop apps, so this
// module deliberately does not implement chat, admission, or agent-run calls.
// It only reads the public model catalog and session summary so OpenCode can
// show the installed Freebuff models. Chat requests are handled by src/cli.ts.

import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { normalizeName, slug } from "./util"
import type { CallOptions, CallResult, CatalogSnapshot, Credential, FreebuffClient, FreebuffModel } from "./types"

const CLIENT_VERSION = "0.2.38"
const USER_AGENT =
  "ai-sdk/openai-compatible/0.0.0-test/codebuff ai-sdk/provider-utils/3.0.25 runtime/browser"

interface DeviceRecord {
  version: number
  publicKey: string
  privateKey: string
  registrations: Record<string, string>
}

export function apiBase(): string {
  return (process.env.FREEBUFF_API_BASE || process.env.FREEBUFF_HOST || "https://www.codebuff.com").replace(/\/+$/, "")
}

function configDir(): string {
  return process.env.FREEBUFF_CONFIG_DIR || path.join(os.homedir(), ".config", "manicode")
}

function b64url(buffer: Uint8Array | Buffer): string {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function sha256hex(value: unknown): string {
  return crypto.createHash("sha256").update(String(value ?? "")).digest("hex")
}

function errorFrom(res: Response, json: Record<string, unknown> | null, text: string): FreebuffError {
  const code = json?.status || json?.error || json?.code || ""
  const message = json?.message || json?.error || (typeof text === "string" ? text.slice(0, 300) : "") || `HTTP ${res.status}`
  return new FreebuffError(String(message), {
    status: res.status,
    code: String(code),
    body: json ?? text?.slice(0, 500),
  })
}

export class FreebuffError extends Error {
  readonly status: number
  readonly code: string
  readonly body: unknown

  constructor(message: string, { status = 0, code = "", body = null }: { status?: number; code?: string; body?: unknown } = {}) {
    super(message)
    this.name = "FreebuffError"
    this.status = status
    this.code = String(code || "")
    this.body = body
  }
}

export function loadCredentials(): Credential | null {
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
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
    const raw = (parsed as { default?: Record<string, unknown> } | null)?.default
    if (!raw || typeof raw.authToken !== "string" || !raw.authToken) return null
    try { fs.chmodSync(file, 0o600) } catch { /* best effort */ }
    return {
      authToken: raw.authToken,
      id: typeof raw.id === "string" ? raw.id : "",
      email: typeof raw.email === "string" ? raw.email : "",
      name: typeof raw.name === "string" ? raw.name : "",
      source: file,
    }
  } catch {
    return null
  }
}

function loadDeviceRecord(): DeviceRecord | null {
  const file = path.join(configDir(), "device-key.json")
  try {
    const record: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!record || typeof record !== "object") return null
    const raw = record as Partial<DeviceRecord>
    if (!raw.privateKey) return null
    return { ...raw, registrations: { ...(raw.registrations || {}) } } as DeviceRecord
  } catch {
    return null
  }
}

function generateDeviceRecord(): DeviceRecord {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  return {
    version: 1,
    publicKey: b64url(publicKey.export({ type: "spki", format: "der" }).subarray(-32)),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    registrations: {},
  }
}

function signHeaders({ privateKey, keyId, method, pathname, bodyText, fetchId }: {
  privateKey?: string
  keyId?: string
  method: string
  pathname: string
  bodyText: string | null
  fetchId: string
}): Record<string, string> {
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
export function createFreebuffClient(credential: Credential | null = loadCredentials()): FreebuffClient {
  if (!credential?.authToken) throw new Error("Freebuff is not signed in. Run `freebuff login` first.")
  const authToken = credential.authToken
  const host = apiBase()
  const scope = `${host} user:${credential.id || ""}`
  const device = loadDeviceRecord() || generateDeviceRecord()
  let fetchId = ""
  let deviceKeyId = device.registrations?.[scope] || ""
  let deviceRegistration: Promise<string> | null = null

  async function registerDevice(): Promise<string> {
    if (deviceKeyId) return deviceKeyId
    if (deviceRegistration) return deviceRegistration
    deviceRegistration = (async () => {
      try {
        const res = await fetch(`${host}/api/v1/freebuff/device-keys`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authToken}`,
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify({ publicKey: device.publicKey, client: "cli" }),
          signal: AbortSignal.timeout(15_000),
        })
        const text = await res.text()
        const json: Record<string, unknown> | null = text ? JSON.parse(text) as Record<string, unknown> : null
        if (res.ok && json?.keyId) {
          deviceKeyId = String(json.keyId)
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

  async function call(pathname: string, { method = "GET", body = null, extra = {}, timeoutMs = 120_000 }: CallOptions = {}): Promise<CallResult> {
    const bodyText = body == null ? null : typeof body === "string" ? body : JSON.stringify(body)
    const keyId = await registerDevice()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${authToken}`,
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
    let json: Record<string, unknown> | null = null
    try { json = text ? JSON.parse(text) as Record<string, unknown> : null } catch { /* non-JSON */ }
    if (!res.ok) throw errorFrom(res, json, text)
    return { status: res.status, ok: res.ok, json, text, headers: res.headers }
  }

  async function snapshot(): Promise<CatalogSnapshot> {
    const catalog = await call("/api/v1/freebuff/models")
    fetchId = typeof catalog.json?.fetchId === "string" ? catalog.json.fetchId : fetchId
    const session = await call("/api/v1/freebuff/session", {
      extra: { "x-freebuff-include-unused-rate-limits": "1" },
    })
    const freebucks = (session.json?.freebucks ?? {}) as Record<string, unknown>
    const prices = (freebucks.prices ?? {}) as Record<string, number>
    const seen = new Set<string>()
    const rows = Array.isArray(catalog.json?.rows) ? catalog.json.rows as Array<Record<string, unknown>> : []
    const models: FreebuffModel[] = rows
      .filter((row) => row && typeof row.key === "string" && typeof row.handle === "string")
      .map((row) => {
        const key = row.key as string
        const handle = row.handle as string
        const name = String(row.displayName || row.name || key)
        let id = slug(name) || slug(key)
        if (seen.has(id)) id = `${id}-${key.replace(/^m-/, "")}`
        seen.add(id)
        const placement = (row.placement ?? {}) as Record<string, unknown>
        return {
          id,
          key,
          handle,
          name,
          price: typeof prices[key] === "number" ? prices[key] : null,
          access: typeof row.access === "string" ? row.access : "open",
          locked: row.access === "locked",
          contextWindow: typeof row.contextWindow === "number" ? row.contextWindow : 200_000,
          multimodal: !!row.multimodal,
          section: typeof placement.section === "string" ? placement.section : "",
        }
      })

    return {
      models,
      fetchId,
      balance: typeof freebucks.balance === "number" ? freebucks.balance : 0,
      daily: freebucks.daily ?? null,
      status: typeof session.json?.status === "string" ? session.json.status : "none",
      lockedModelIds: Array.isArray(freebucks.planRequiredModelIds)
        ? freebucks.planRequiredModelIds as string[]
        : [],
    }
  }

  function modelFrom(requestedModel: string | null | undefined, models: FreebuffModel[]): FreebuffModel | null {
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
