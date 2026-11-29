// OpenCode V2 plugin: starts a loopback Freebuff bridge and registers its
// models as a normal OpenAI-compatible provider.

import crypto from "node:crypto"
import { createBridge } from "../../../src/bridge.js"
import { FALLBACK_MODELS } from "../../../src/models.js"

export default {
  id: "freebuff",
  async setup(ctx) {
    const apiKey = crypto.randomBytes(24).toString("hex")
    const bridge = await createBridge({
      port: 0,
      host: "127.0.0.1",
      apiKey,
      log: (kind, message) => console.error(`[freebuff:${kind}] ${message}`),
    })
    const { port } = bridge.address()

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
    let catalog = FALLBACK_MODELS
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (response.ok) {
        const listed = await response.json()
        if (Array.isArray(listed.data) && listed.data.length) catalog = listed.data
      }
    } catch {
      // The checked-in snapshot keeps /models usable when the catalog is offline.
    }

    const models = catalog.map((model) => {
      const fallback = fallbackByKey.get(model.key)
      return {
        id: model.id,
        modelID: model.key,
        providerID: "freebuff",
        name: model.name || fallback?.name || model.id,
        capabilities: {
          tools: false,
          input: ["text"],
          output: ["text"],
        },
        variants: [],
        time: { released: 0 },
        cost: [],
        status: "active",
        enabled: true,
        limit: {
          context: fallback?.contextWindow || 200_000,
          output: 32_000,
        },
      }
    })

    await ctx.provider.transform((editor) => {
      editor.add({ info, models })
    })

    return () => bridge.close()
  },
}
