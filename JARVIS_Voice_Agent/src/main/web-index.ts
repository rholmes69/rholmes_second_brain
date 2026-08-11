import 'dotenv/config' // electron-vite injects .env in the Electron path; a plain-Node run must load it itself
import { loadCoreConfig, loadTeamsConfig, loadTicketingConfig } from './config'
import { createSecondBrainAgent } from './second-brain-agent'
import { createMemoryAgent } from './memory-agent'
import { createSchedulerAgent } from './scheduler-agent'
import { createTicketingAgent, TicketingAgent } from './ticketing-agent'
import { startWebServer } from './web-server'
import { createTeamsAdapter } from './teams-adapter'
import { createTeamsConversationRegistry } from './teams-conversations'
import { createTeamsHandler } from './teams-handler'
import { startTeamsServer } from './teams-server'
import { loadSkills } from './skills'

/**
 * Standalone composition root for the browser front-end -- the Electron-free
 * counterpart to index.ts. It builds the same secondBrain/memory/scheduler
 * singletons (secondBrain owns the one long-lived MCP subprocess) and hands
 * them to the web server. Runs as plain Node (via tsx), so no display or
 * Electron binary is needed -- ideal for a headless host reached over SSH.
 */
async function main(): Promise<void> {
  const config = loadCoreConfig() // fails fast if a required var is missing

  const skills = loadSkills(config.SKILLS_PATH)

  const secondBrain = await createSecondBrainAgent(
    config.ANTHROPIC_API_KEY,
    config.CLAUDE_MODEL,
    config.OBSIDIAN_MCP_SERVER_PATH,
    config.OBSIDIAN_VAULT_PATH
  )
  const memory = createMemoryAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)
  const scheduler = createSchedulerAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)

  // Ticketing is entirely optional -- a missing/invalid ticketing config (or
  // the reverse tunnel/backend on the other end being down) must not affect
  // the rest of Jack, same reasoning as the Teams try/catch below. Built
  // before startWebServer so the same instance can be handed to both the
  // web/voice channel and the Teams registry, one MCP subprocess shared by
  // both -- same pattern as secondBrain/memory/scheduler above.
  let ticketing: TicketingAgent | undefined
  try {
    const ticketingConfig = loadTicketingConfig()
    ticketing = await createTicketingAgent(
      config.ANTHROPIC_API_KEY,
      config.CLAUDE_MODEL,
      ticketingConfig.TICKETING_PYTHON_PATH,
      ticketingConfig.TICKETING_MCP_SERVER_PATH,
      ticketingConfig.TICKETING_API_BASE_URL
    )
    console.log('Ticketing MCP integration enabled.')
  } catch (error) {
    console.log(`Ticketing integration disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  const server = startWebServer({ config, secondBrain, memory, scheduler, skills, ticketing })

  // Teams is entirely optional -- a missing/invalid TEAMS_ENABLED (or the
  // rest of the Teams config) must not affect the web/voice channel, which
  // is why this is its own try/catch. Mirrors index.ts's (Electron) Teams
  // startup exactly -- this was previously only wired up there, meaning
  // Teams had no path to start at all on this headless deployment
  // regardless of whether TEAMS_ENABLED/credentials were set.
  try {
    const teamsConfig = loadTeamsConfig()
    const adapter = createTeamsAdapter(teamsConfig)
    const registry = createTeamsConversationRegistry(
      config.ANTHROPIC_API_KEY,
      config.CLAUDE_MODEL,
      secondBrain,
      memory,
      scheduler,
      skills,
      ticketing
    )
    const handler = createTeamsHandler(registry, secondBrain, memory)
    startTeamsServer(teamsConfig, adapter, handler)
  } catch (error) {
    console.log(`Teams integration disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  // Close the MCP subprocess(es) cleanly on Ctrl-C / kill, matching index.ts's
  // before-quit teardown.
  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\nReceived ${signal}, shutting down...`)
    server.close()
    Promise.allSettled([secondBrain.close(), ticketing?.close() ?? Promise.resolve()]).finally(() =>
      process.exit(0)
    )
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error) => {
  console.error('Failed to start J.A.C.K. web UI:', error)
  process.exit(1)
})
