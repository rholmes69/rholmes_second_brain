import { app, BrowserWindow } from 'electron'
import { loadCoreConfig, loadTeamsConfig } from './config'
import { createMainWindow } from './window'
import { registerIpcHandlers } from './ipc-handlers'
import { createSecondBrainAgent, SecondBrainAgent } from './second-brain-agent'
import { createMemoryAgent } from './memory-agent'
import { createSchedulerAgent } from './scheduler-agent'
import { createTeamsAdapter } from './teams-adapter'
import { createTeamsConversationRegistry } from './teams-conversations'
import { createTeamsHandler } from './teams-handler'
import { startTeamsServer } from './teams-server'

// Shared across the app's lifetime, not tied to any one window -- closed
// explicitly on quit (see below), not on window close, so it survives a
// window being closed and recreated via 'activate'.
let secondBrainForCleanup: SecondBrainAgent | undefined

app.whenReady().then(async () => {
  const config = loadCoreConfig() // fails fast, before any window exists, if a required var is missing

  try {
    // secondBrain/memory/scheduler are singletons shared by both the voice
    // channel (ipc-handlers.ts, one ongoing conversation) and the Teams
    // channel (teams-conversations.ts, one conversation per group chat) --
    // constructed once here, the composition root, rather than inside either
    // consumer.
    const secondBrain = await createSecondBrainAgent(
      config.ANTHROPIC_API_KEY,
      config.CLAUDE_MODEL,
      config.OBSIDIAN_MCP_SERVER_PATH,
      config.OBSIDIAN_VAULT_PATH
    )
    secondBrainForCleanup = secondBrain
    const memory = createMemoryAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)
    const scheduler = createSchedulerAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)

    const window = createMainWindow()
    registerIpcHandlers(window, config, secondBrain, memory, scheduler)

    // Teams is entirely optional -- a missing/invalid TEAMS_ENABLED (or the
    // rest of the Teams config) must not affect voice, which is why this is
    // its own try/catch rather than sharing the one above.
    try {
      const teamsConfig = loadTeamsConfig()
      const adapter = createTeamsAdapter(teamsConfig)
      const registry = createTeamsConversationRegistry(
        config.ANTHROPIC_API_KEY,
        config.CLAUDE_MODEL,
        secondBrain,
        memory,
        scheduler
      )
      const handler = createTeamsHandler(registry)
      startTeamsServer(teamsConfig, adapter, handler)
    } catch (error) {
      console.log(`Teams integration disabled: ${error instanceof Error ? error.message : String(error)}`)
    }
  } catch (error) {
    console.error('Failed to initialize Claude/MCP pipeline:', error)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  secondBrainForCleanup?.close().catch(() => undefined)
})
