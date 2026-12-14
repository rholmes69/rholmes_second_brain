import 'dotenv/config' // electron-vite injects .env in the Electron path; a plain-Node run must load it itself
import { loadCoreConfig, loadTeamsConfig, loadTicketingConfig, loadEmailConfig, loadGeneralEmailConfig, loadLicenseAuditConfig, loadCalendarConfig } from './config'
import { createSecondBrainAgent } from './second-brain-agent'
import { createMemoryAgent } from './memory-agent'
import { createSchedulerAgent } from './scheduler-agent'
import { createTicketingAgent, TicketingAgent } from './ticketing-agent'
import { createEmailClient, EmailClient } from './email-client'
import { createLicenseAuditor, LicenseAuditor } from './m365-license-audit'
import { createCalendarClient, CalendarClient } from './outlook-calendar'
import { startWebServer } from './web-server'
import { createTeamsAdapter } from './teams-adapter'
import { createTeamsConversationRegistry } from './teams-conversations'
import { createTeamsHandler } from './teams-handler'
import { TeamsChatStore } from './teams-chats'
import { createManager } from './manager-requests'
import path from 'path'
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
      ticketingConfig
    )
    console.log(`Ticketing MCP integration enabled (${ticketingConfig.mode}).`)
  } catch (error) {
    console.log(`Ticketing integration disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  // Helpdesk email (ithelpdesk@) is entirely optional, same reasoning as
  // ticketing -- a missing/invalid config must not affect the rest of Jack.
  // No subprocess/connection to share here (createEmailClient is a
  // stateless OAuth2+HTTP wrapper), so unlike ticketing it doesn't need to
  // be built before startWebServer for resource-sharing reasons, just for
  // consistency. Used only for IT-Helpdesk-ticketing-app correspondence
  // (see claude-agent.ts's send_helpdesk_email tool); everything else goes
  // out via generalEmail below.
  let helpdeskEmail: EmailClient | undefined
  try {
    const emailConfig = loadEmailConfig()
    helpdeskEmail = createEmailClient(
      emailConfig.EMAIL_TENANT_ID,
      emailConfig.EMAIL_CLIENT_ID,
      emailConfig.EMAIL_CLIENT_SECRET,
      emailConfig.EMAIL_SENDER_ADDRESS
    )
    console.log(`Helpdesk email sending enabled (as ${emailConfig.EMAIL_SENDER_ADDRESS}).`)
  } catch (error) {
    console.log(`Helpdesk email sending disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  // General-purpose email (jackai@) is entirely optional, same reasoning
  // as helpdeskEmail above -- separate Entra app registration/credentials,
  // its own Exchange Application Access Policy grant. Covers every
  // outgoing email that isn't IT-Helpdesk-ticketing-app correspondence.
  let generalEmail: EmailClient | undefined
  try {
    const generalEmailConfig = loadGeneralEmailConfig()
    generalEmail = createEmailClient(
      generalEmailConfig.GENERAL_EMAIL_TENANT_ID,
      generalEmailConfig.GENERAL_EMAIL_CLIENT_ID,
      generalEmailConfig.GENERAL_EMAIL_CLIENT_SECRET,
      generalEmailConfig.GENERAL_EMAIL_SENDER_ADDRESS
    )
    console.log(`General email sending enabled (as ${generalEmailConfig.GENERAL_EMAIL_SENDER_ADDRESS}).`)
  } catch (error) {
    console.log(`General email sending disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  // License auditing is entirely optional, same reasoning as ticketing/email
  // -- a missing/invalid config must not affect the rest of Jack. Also a
  // stateless OAuth2+HTTP wrapper, no subprocess to share.
  let licenseAudit: LicenseAuditor | undefined
  try {
    const licenseAuditConfig = loadLicenseAuditConfig()
    licenseAudit = createLicenseAuditor(
      licenseAuditConfig.LICENSE_AUDIT_TENANT_ID,
      licenseAuditConfig.LICENSE_AUDIT_CLIENT_ID,
      licenseAuditConfig.LICENSE_AUDIT_CLIENT_SECRET
    )
    console.log('License audit capability enabled.')
  } catch (error) {
    console.log(`License audit capability disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  // Calendar reading is entirely optional, same reasoning as the others.
  let calendar: CalendarClient | undefined
  try {
    const calendarConfig = loadCalendarConfig()
    calendar = createCalendarClient(
      calendarConfig.CALENDAR_TENANT_ID,
      calendarConfig.CALENDAR_CLIENT_ID,
      calendarConfig.CALENDAR_CLIENT_SECRET,
      calendarConfig.CALENDAR_MAILBOX
    )
    console.log(`Calendar reading enabled (${calendarConfig.CALENDAR_MAILBOX}).`)
  } catch (error) {
    console.log(`Calendar reading disabled: ${error instanceof Error ? error.message : String(error)}`)
  }

  const server = startWebServer({
    config,
    secondBrain,
    memory,
    scheduler,
    skills,
    ticketing,
    helpdeskEmail,
    generalEmail,
    licenseAudit,
    calendar
  })

  // Teams is entirely optional -- a missing/invalid TEAMS_ENABLED (or the
  // rest of the Teams config) must not affect the web/voice channel, which
  // is why this is its own try/catch. Mirrors index.ts's (Electron) Teams
  // startup exactly -- this was previously only wired up there, meaning
  // Teams had no path to start at all on this headless deployment
  // regardless of whether TEAMS_ENABLED/credentials were set.
  try {
    const teamsConfig = loadTeamsConfig()
    const adapter = createTeamsAdapter(teamsConfig)
    // Manager mode: saved chats (step 1) and task requests (step 3).
    const chatStore = new TeamsChatStore(path.join(process.cwd(), 'data', 'teams-chats.json'))
    await chatStore.load()
    const manager = await createManager({
      store: chatStore,
      adapter,
      appId: teamsConfig.TEAMS_BOT_APP_ID || '',
      ticketing,
      requestsFile: path.join(process.cwd(), 'data', 'requests.json')
    })
    const registry = createTeamsConversationRegistry(
      config.ANTHROPIC_API_KEY,
      config.CLAUDE_MODEL,
      secondBrain,
      memory,
      scheduler,
      skills,
      ticketing,
      helpdeskEmail,
      generalEmail,
      licenseAudit,
      calendar,
      (conversationId) => manager.extensionFor(conversationId)
    )
    const handler = createTeamsHandler(registry, secondBrain, memory, licenseAudit, calendar, {
      adapter,
      appId: teamsConfig.TEAMS_BOT_APP_ID || '',
      store: chatStore,
      manager
    })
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
