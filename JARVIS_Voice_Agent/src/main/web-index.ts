import 'dotenv/config' // electron-vite injects .env in the Electron path; a plain-Node run must load it itself
import { loadCoreConfig } from './config'
import { createSecondBrainAgent } from './second-brain-agent'
import { createMemoryAgent } from './memory-agent'
import { createSchedulerAgent } from './scheduler-agent'
import { startWebServer } from './web-server'

/**
 * Standalone composition root for the browser front-end -- the Electron-free
 * counterpart to index.ts. It builds the same secondBrain/memory/scheduler
 * singletons (secondBrain owns the one long-lived MCP subprocess) and hands
 * them to the web server. Runs as plain Node (via tsx), so no display or
 * Electron binary is needed -- ideal for a headless host reached over SSH.
 */
async function main(): Promise<void> {
  const config = loadCoreConfig() // fails fast if a required var is missing

  const secondBrain = await createSecondBrainAgent(
    config.ANTHROPIC_API_KEY,
    config.CLAUDE_MODEL,
    config.OBSIDIAN_MCP_SERVER_PATH,
    config.OBSIDIAN_VAULT_PATH
  )
  const memory = createMemoryAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)
  const scheduler = createSchedulerAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)

  const server = startWebServer({ config, secondBrain, memory, scheduler })

  // Close the MCP subprocess cleanly on Ctrl-C / kill, matching index.ts's
  // before-quit teardown.
  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\nReceived ${signal}, shutting down...`)
    server.close()
    secondBrain
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(0))
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error) => {
  console.error('Failed to start JARVIS web UI:', error)
  process.exit(1)
})
