import { app, BrowserWindow } from 'electron'
import { loadCoreConfig, loadTeamsConfig, loadTicketingConfig, loadEmailConfig, loadGeneralEmailConfig, loadLicenseAuditConfig, loadCalendarConfig } from './config'
import { createMainWindow } from './window'
import { registerIpcHandlers } from './ipc-handlers'
import { createSecondBrainAgent, SecondBrainAgent } from './second-brain-agent'
import { createMemoryAgent } from './memory-agent'
import { createSchedulerAgent } from './scheduler-agent'
import { createTicketingAgent, TicketingAgent } from './ticketing-agent'
import { createEmailClient, EmailClient } from './email-client'
import { createLicenseAuditor, LicenseAuditor } from './m365-license-audit'
import { createCalendarClient, CalendarClient } from './outlook-calendar'
import { createTeamsAdapter } from './teams-adapter'
import { createTeamsConversationRegistry } from './teams-conversations'
import { createTeamsHandler } from './teams-handler'
import { startTeamsServer } from './teams-server'
import { loadSkills } from './skills'

// Shared across the app's lifetime, not tied to any one window -- closed
// explicitly on quit (see below), not on window close, so it survives a
// window being closed and recreated via 'activate'.
let secondBrainForCleanup: SecondBrainAgent | undefined
let ticketingForCleanup: TicketingAgent | undefined

app.whenReady().then(async () => {
  const config = loadCoreConfig() // fails fast, before any window exists, if a required var is missing

  // Loaded once here (the composition root) and shared by both channels, like
  // the subagent singletons below. Empty when SKILLS_PATH is unset/missing.
  const skills = loadSkills(config.SKILLS_PATH)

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

    // Ticketing is entirely optional -- see web-index.ts's identical block
    // for the full reasoning (reverse-tunnel dependency, graceful degradation).
    let ticketing: TicketingAgent | undefined
    try {
      const ticketingConfig = loadTicketingConfig()
      ticketing = await createTicketingAgent(
        config.ANTHROPIC_API_KEY,
        config.CLAUDE_MODEL,
        ticketingConfig
      )
      ticketingForCleanup = ticketing
      console.log(`Ticketing MCP integration enabled (${ticketingConfig.mode}).`)
    } catch (error) {
      console.log(`Ticketing integration disabled: ${error instanceof Error ? error.message : String(error)}`)
    }

    // Helpdesk email (ithelpdesk@) is entirely optional -- see web-index.ts's
    // identical block. Used only for IT-Helpdesk-ticketing-app
    // correspondence (see claude-agent.ts's send_helpdesk_email tool);
    // everything else goes out via generalEmail below.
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

    // License auditing is entirely optional -- see web-index.ts's identical block.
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

    // Calendar reading is entirely optional -- see web-index.ts's identical block.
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

    const window = createMainWindow()
    registerIpcHandlers(window, config, secondBrain, memory, scheduler, skills, ticketing, helpdeskEmail, generalEmail, licenseAudit, calendar)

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
        scheduler,
        skills,
        ticketing,
        helpdeskEmail,
        generalEmail,
        licenseAudit,
        calendar
      )
      const handler = createTeamsHandler(registry, secondBrain, memory, licenseAudit, calendar)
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
  ticketingForCleanup?.close().catch(() => undefined)
})
