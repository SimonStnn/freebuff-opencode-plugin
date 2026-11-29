// Shared types for the bridge, the catalog client and the OpenCode plugin.

export type LogFn = (kind: string, message: string) => void

export interface FreebuffModel {
  id: string
  key: string
  handle?: string
  name: string
  price?: number | null
  access?: string
  locked?: boolean
  contextWindow: number
  multimodal: boolean
  section: string
}

export interface Credential {
  authToken: string
  id?: string
  email?: string
  name?: string
  source?: string
}

export interface CatalogSnapshot {
  models: FreebuffModel[]
  fetchId: string
  balance: number
  daily: unknown
  status: string
  lockedModelIds: string[]
}

export interface FreebuffClient {
  account: { id: string; email: string; name: string }
  call: (pathname: string, options?: CallOptions) => Promise<CallResult>
  snapshot: () => Promise<CatalogSnapshot>
  modelFrom: (requested: string | null | undefined, models: FreebuffModel[]) => FreebuffModel | null
  readonly fetchId: string
}

export interface CallOptions {
  method?: string
  body?: unknown
  extra?: Record<string, string>
  timeoutMs?: number
}

export interface CallResult {
  status: number
  ok: boolean
  json: Record<string, unknown> | null
  text: string
  headers: Headers
}

export interface ContentPart {
  type?: string
  text?: string
}

export type MessageContent = string | Array<string | ContentPart | null | undefined> | null | undefined

export interface ChatMessage {
  role?: string
  content?: MessageContent
}

export interface ToolCall {
  index: number
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export interface ParsedResult {
  text: string
  reasoning: string
  toolCalls: ToolCall[]
  finishReason: string
  usage: Record<string, unknown> | null
}

// Progressive updates read from the official CLI's own transcript.
export type CLIEvent =
  | { type: "reasoning" | "content" | "activity"; text: string }
  | {
      type: "result"
      ok: boolean
      text: string
      error: string
      // The CLI's chat directory name, usable with `freebuff --continue <id>`.
      conversationId?: string
      exitCode?: number | null
    }

export interface BridgeOptions {
  port?: number
  host?: string
  apiKey?: string
  log?: LogFn
}

export interface BridgeHandle {
  server: import("node:http").Server
  apiKey: string
  address: () => import("node:net").AddressInfo | string | null
  close: () => Promise<void>
}
