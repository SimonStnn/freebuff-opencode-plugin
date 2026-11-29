// Small pure helpers shared by the bridge and the plugin.
// No dependencies: this file must stay safe to import from an OpenCode plugin.

export function slug(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[·•]/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
}

export function normalizeName(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[·•]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

export function contentToText(content) {
  if (typeof content === "string") return content
  if (content == null) return ""
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part?.type === "text" && typeof part.text === "string") return part.text
        if (typeof part?.text === "string") return part.text
        return ""
      })
      .join("")
  }
  return String(content)
}

function normalizeToolArguments(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return "{}"
  try {
    const value = JSON.parse(text)
    if (value && typeof value === "object" && !Array.isArray(value)) return JSON.stringify(value)
    return "{}"
  } catch {
    return "{}"
  }
}

/**
 * Turn OpenAI-style messages into one single-line prompt for the official CLI.
 * The official CLI has its own system prompt and tool runtime. OpenCode's
 * system/developer instructions are intentionally dropped: sending the full
 * harness prompt into the CLI's input box is both unnecessary and large enough
 * to stall the terminal. Only the actual conversation text is forwarded.
 */
export function promptFromMessages(messages) {
  const input = Array.isArray(messages) ? messages : []
  const parts = []

  for (const message of input) {
    if (!message || typeof message !== "object") continue
    const role = String(message.role || "")
    if (role === "system" || role === "developer") continue
    const text = contentToText(message.content)
    if (!text) continue
    if (role === "assistant") {
      parts.push(`Assistant: ${text}`)
    } else if (role === "tool" || role === "function") {
      parts.push(`Tool result: ${text}`)
    } else {
      parts.push(text)
    }
  }

  return parts.join("\n\n").replace(/\s+/g, " ").trim()
}

/** Parse an SSE body into one aggregated result. */
export function parseSSE(raw) {
  let text = ""
  let reasoning = ""
  let usage = null
  let finishReason = null
  const calls = new Map()

  for (const line of String(raw ?? "").split("\n")) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      continue
    }
    if (chunk?.usage) usage = chunk.usage
    const choice = chunk?.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? choice.message ?? {}
    if (typeof delta.content === "string") text += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number.isInteger(call?.index) ? call.index : 0
        const current = calls.get(index) ?? { id: "", name: "", arguments: "" }
        if (call.id) current.id = call.id
        if (call.function?.name) current.name += call.function.name
        if (typeof call.function?.arguments === "string") current.arguments += call.function.arguments
        calls.set(index, current)
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }

  const toolCalls = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, call]) => ({
      index,
      id: call.id || `call_${index}`,
      type: "function",
      function: { name: call.name, arguments: normalizeToolArguments(call.arguments) },
    }))
    .filter((call) => call.function.name)

  if (toolCalls.length) finishReason = "tool_calls"
  return { text, reasoning, toolCalls, finishReason: finishReason || "stop", usage }
}

/** Build a non-streaming OpenAI chat completion from parsed SSE data. */
export function buildCompletion(parsed, model) {
  const message = {
    role: "assistant",
    content: parsed.text || (parsed.toolCalls.length ? null : ""),
  }
  if (parsed.reasoning) message.reasoning_content = parsed.reasoning
  if (parsed.toolCalls.length) {
    message.tool_calls = parsed.toolCalls.map(({ index, ...call }) => call)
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
export function writeSSE(res, parsed, model) {
  const id = `chatcmpl-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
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

export function parseBody(raw) {
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}
