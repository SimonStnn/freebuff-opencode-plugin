// OpenCode V2 plugin: starts a loopback Freebuff bridge and registers its
// models as a normal OpenAI-compatible provider.

import crypto from "node:crypto"
import { createBridge } from "../../../src/bridge"
import { FALLBACK_MODELS } from "../../../src/models"
import { contentToText } from "../../../src/util"
import type { BridgeHandle, ChatMessage, FreebuffModel } from "../../../src/types"

interface ProviderEditor {
  get: (id: string) => unknown
  add: (value: unknown) => void
}

interface TitleEvent {
  model?: { providerID?: string }
  messages?: ChatMessage[]
  result?: string
}

interface HttpRequestEvent {
  sessionID?: string
  kind?: string
  request: { headers: { set: (name: string, value: string) => void } }
}

interface PluginContext {
  provider: {
    transform: (editor: (editor: ProviderEditor) => void | Promise<void>) => Promise<unknown>
    reload: () => Promise<unknown>
  }
  session: {
    hook: <T>(
      name: string,
      handler: (event: T) => void,
      options?: { providerID?: string },
    ) => Promise<unknown>
  }
}

interface PluginState {
  generation: string
  users: number
  ready: Promise<BridgeHandle> | null
}

// The plugin can be loaded globally and, inside this repo, locally too. Share
// one bridge across all instances in the same OpenCode server process. The
// generation makes a hot-reloaded module ignore state left by the old module.
const STATE = Symbol.for("freebuff.opencode.state")
const GENERATION = crypto.randomBytes(8).toString("hex")
const globalState = globalThis as unknown as Record<symbol, PluginState | undefined>

function toModel(model: FreebuffModel, fallback: Partial<FreebuffModel> = {}): Record<string, unknown> {
  return {
    id: model.id,
    modelID: model.key,
    providerID: "freebuff",
    name: model.name || fallback.name || model.id,
    // Chat stays text in / text out because the official CLI owns its tool
    // runtime. Reasoning is supported: the bridge streams the CLI's own
    // thinking and tool activity in `reasoning_content` deltas.
    capabilities: {
      tools: false,
      reasoning: { supported: true },
      input: ["text"],
      output: ["text"],
    },
    compatibility: { reasoningField: "reasoning_content" },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: fallback.contextWindow || 200_000,
      output: 32_000,
    },
  }
}

// Title generation would otherwise launch a whole Freebuff CLI session just to
// name a chat. Derive it locally from the first user message instead.
function localTitle(messages: unknown): string {
  const user = [...(Array.isArray(messages) ? messages as ChatMessage[] : [])]
    .reverse()
    .find((message) => message?.role === "user")
  const raw = contentToText(user?.content)
  const wrapped = raw.match(/<message>([\s\S]*?)<\/message>/)
  const text = (wrapped ? wrapped[1] : raw).replace(/\s+/g, " ").trim()
  return text.slice(0, 60) || "New session"
}

async function register(ctx: PluginContext): Promise<BridgeHandle> {
  const apiKey = crypto.randomBytes(24).toString("hex")
  const bridge = await createBridge({
    port: 0,
    host: "127.0.0.1",
    apiKey,
    log: (kind, message) => console.error(`[freebuff:${kind}] ${message}`),
  })
  const address = bridge.address()
  const port = typeof address === "object" && address ? address.port : 0

  const info = {
    id: "freebuff",
    name: "Freebuff",
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey,
      headerTimeout: 600_000,
      chunkTimeout: false,
    },
  }

  const fallbackByKey = new Map(FALLBACK_MODELS.map((model) => [model.key, model]))
  // Register the checked-in snapshot immediately so /models is never empty,
  // then refresh from the live catalog in the background.
  const source = {
    models: FALLBACK_MODELS.map((model) => toModel(model, fallbackByKey.get(model.key))),
  }

  await ctx.provider.transform((editor) => {
    if (!editor.get("freebuff")) editor.add({ info, models: source.models })
  })

  void (async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) return
      const listed = await response.json() as { data?: FreebuffModel[] }
      if (!Array.isArray(listed.data) || !listed.data.length) return
      const next = listed.data.map((model) => toModel(model, fallbackByKey.get(model.key)))
      const unchanged =
        next.length === source.models.length &&
        next.every((model, index) =>
          model.id === source.models[index].id && model.name === source.models[index].name)
      if (unchanged) return
      source.models = next
      await ctx.provider.reload()
    } catch {
      // The checked-in snapshot already covers /models when the catalog is offline.
    }
  })()

  return bridge
}

export default {
  id: "freebuff",
  async setup(ctx: PluginContext): Promise<() => Promise<void> | void> {
    // This hook is per plugin instance/location, so register it every time.
    // It avoids a slow official-CLI round trip just to name a session.
    try {
      await ctx.session.hook("title", (event: TitleEvent) => {
        if (event.model?.providerID !== "freebuff") return
        event.result = localTitle(event.messages)
      })
    } catch {
      // Older plugin contexts may not expose session hooks; chat still works.
    }

    // Tag each real turn with its OpenCode session so the bridge can resume the
    // matching Freebuff chat on the next message. Auxiliary kinds are marked so
    // the bridge can reject them without spending a metered CLI session.
    try {
      await ctx.session.hook("http.request", (event: HttpRequestEvent) => {
        const kind = event.kind || "unknown"
        event.request.headers.set("x-freebuff-kind", kind)
        if (kind === "primary" && event.sessionID) {
          event.request.headers.set("x-freebuff-session", event.sessionID)
        }
      }, { providerID: "freebuff" })
    } catch {
      // Session continuity is best effort; untagged requests still work.
    }

    let state = globalState[STATE]
    if (!state || state.generation !== GENERATION) {
      state = { generation: GENERATION, users: 0, ready: null }
      globalState[STATE] = state
    }
    state.users += 1

    if (!state.ready) state.ready = register(ctx)

    let bridge: BridgeHandle
    try {
      bridge = await state.ready
    } catch (error) {
      state.users -= 1
      if (globalState[STATE] === state && state.users === 0) delete globalState[STATE]
      throw error
    }

    return () => {
      state.users -= 1
      if (globalState[STATE] === state && state.users === 0) {
        delete globalState[STATE]
        return bridge.close()
      }
    }
  },
}
