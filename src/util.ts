// Small pure helpers shared by the bridge and the plugin.
// No dependencies: this file must stay safe to import from an OpenCode plugin.

import type { ServerResponse } from "node:http"
import type { ChatMessage, ContentPart, MessageContent, ParsedResult, ToolCall } from "./types"

export function slug(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[·•]/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
}

export function normalizeName(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[·•]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

export function contentToText(content: MessageContent | unknown): string {
  if (typeof content === "string") return content
  if (content == null) return ""
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object") {
          const item = part as ContentPart
          if (item.type === "text" && typeof item.text === "string") return item.text
          if (typeof item.text === "string") return item.text
        }
        return ""
      })
      .join("")
  }
  return String(content)
}

function normalizeToolArguments(raw: unknown): string {
  const text = String(raw ?? "").trim()
  if (!text) return "{}"
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === "object" && !Array.isArray(value)) return JSON.stringify(value)
    return "{}"
  } catch {
    return "{}"
  }
}

/**
 * Turn OpenAI-style messages into one small, single-line prompt for the CLI.
 *
 * The official CLI keeps its own conversation (keyed by its working directory)
 * and has its own system prompt and tool runtime. Forwarding OpenCode's whole
 * transcript duplicates context, makes prompts huge, and can fill the PTY input
 * buffer before the CLI is ready to read. Only the latest user message is sent.
 */
export function promptFromMessages(messages: unknown): string {
  const input: ChatMessage[] = Array.isArray(messages) ? (messages as ChatMessage[]) : []
  const candidates = input.filter(
    (message) => message && typeof message === "object" && message.role !== "system" && message.role !== "developer",
  )
  const latestUser = [...candidates].reverse().find((message) => message.role === "user")
  const chosen = latestUser || [...candidates].reverse().find((message) => contentToText(message.content))
  if (!chosen) return ""
  return contentToText(chosen.content).replace(/\s+/g, " ").trim().slice(0, 16_000)
}

/**
 * Guard the expensive part of the bridge: launching the official CLI creates a
 * metered Freebuff session. Model listing, health checks, title generation and
 * probe requests must never reach that point.
 */
export function shouldRunCLI(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.messages)) return false
  const messages = body.messages as ChatMessage[]
  const hasUserText = messages.some(
    (message) => message?.role === "user" && contentToText(message.content).trim().length > 0,
  )
  return hasUserText && promptFromMessages(messages).length > 0
}

/** Parse an SSE body into one aggregated result. */
export function parseSSE(raw: unknown): ParsedResult {
  let text = ""
  let reasoning = ""
  let usage: Record<string, unknown> | null = null
  let finishReason: string | null = null
  const calls = new Map<number, { id: string; name: string; arguments: string }>()

  for (const line of String(raw ?? "").split("\n")) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    let chunk: Record<string, unknown>
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>
    } catch {
      continue
    }
    if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage as Record<string, unknown>
    const choices = chunk.choices as Array<Record<string, unknown>> | undefined
    const choice = choices?.[0]
    if (!choice) continue
    const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>
    if (typeof delta.content === "string") text += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls as Array<Record<string, unknown>>) {
        const index = Number.isInteger(raw.index) ? (raw.index as number) : 0
        const current = calls.get(index) ?? { id: "", name: "", arguments: "" }
        if (typeof raw.id === "string") current.id = raw.id
        const fn = raw.function as Record<string, unknown> | undefined
        if (typeof fn?.name === "string") current.name += fn.name
        if (typeof fn?.arguments === "string") current.arguments += fn.arguments
        calls.set(index, current)
      }
    }
    if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason
  }

  const toolCalls: ToolCall[] = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, call]) => ({
      index,
      id: call.id || `call_${index}`,
      type: "function" as const,
      function: { name: call.name, arguments: normalizeToolArguments(call.arguments) },
    }))
    .filter((call) => call.function.name)

  if (toolCalls.length) finishReason = "tool_calls"
  return { text, reasoning, toolCalls, finishReason: finishReason || "stop", usage }
}

/** Build a non-streaming OpenAI chat completion from parsed SSE data. */
export function buildCompletion(parsed: ParsedResult, model: string): Record<string, unknown> {
  const message: Record<string, unknown> = {
    role: "assistant",
    content: parsed.text || (parsed.toolCalls.length ? null : ""),
  }
  if (parsed.reasoning) message.reasoning_content = parsed.reasoning
  if (parsed.toolCalls.length) {
    message.tool_calls = parsed.toolCalls.map(({ index: _index, ...call }) => call)
  }
  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: parsed.finishReason }],
    ...(parsed.usage ? { usage: parsed.usage } : {}),
  }
}

/** Write a parsed result back to an OpenAI-compatible streaming client. */
export function writeSSE(res: ServerResponse, parsed: ParsedResult, model: string): void {
  const id = `chatcmpl-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const send = (chunk: Record<string, unknown>) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  const base = { id, object: "chat.completion.chunk", created, model }

  send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })
  if (parsed.text) {
    send({ ...base, choices: [{ index: 0, delta: { content: parsed.text }, finish_reason: null }] })
  }
  if (parsed.reasoning) {
    send({ ...base, choices: [{ index: 0, delta: { reasoning_content: parsed.reasoning }, finish_reason: null }] })
  }
  for (const call of parsed.toolCalls) {
    send({
      ...base,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: call.index,
            id: call.id,
            type: "function",
            function: { name: call.function.name, arguments: call.function.arguments },
          }],
        },
        finish_reason: null,
      }],
    })
  }
  if (parsed.usage) send({ ...base, choices: [], usage: parsed.usage })
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: parsed.finishReason }] })
  res.write("data: [DONE]\n\n")
  res.end()
}

export function parseBody(raw: string): Record<string, unknown> | null {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}
