#!/usr/bin/env node
// Standalone bridge. The OpenCode plugin starts this automatically; this
// entrypoint is useful for `curl` checks and debugging.

import { createBridge } from "../src/bridge"

const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || "127.0.0.1"
const apiKey = process.env.FREEBUFF_BRIDGE_KEY || "freebuff-local"

const bridge = await createBridge({ port, host, apiKey, log: (kind, message) => console.error(`[${kind}] ${message}`) })
const address = bridge.address()
const boundPort = typeof address === "object" && address ? address.port : port

console.log(`Freebuff bridge listening on http://${host}:${boundPort}/v1`)
console.log(`API key: ${apiKey}`)

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await bridge.close()
    process.exit(0)
  })
}
