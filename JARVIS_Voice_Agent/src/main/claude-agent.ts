import Anthropic from '@anthropic-ai/sdk'
import { createChatClient } from './llm-client'
import { createToolLoopAgent, ToolCallHandler, ProviderHandler } from './agent-loop'
import { SecondBrainAgent } from './second-brain-agent'
import { MemoryAgent } from './memory-agent'
import { SchedulerAgent } from './scheduler-agent'
import { TicketingAgent } from './ticketing-agent'
import { EmailClient } from './email-client'
import { LicenseAuditor } from './m365-license-audit'
import { CalendarClient } from './outlook-calendar'
import { Skill, readSkillBody, buildSkillsCatalog, buildReadSkillTool } from './skills'
import { loadIdentity } from './identity'

// Used only when identity/soul.md and identity/user.md are both missing --
// keeps a fresh checkout without those files working exactly as before.
const DEFAULT_IDENTITY_LINE = 'You are Jack, a voice-driven assistant for Roderick R. Holmes.'

/**
 * Builds the opening identity line(s) of the system prompt from soul.md
 * (who the agent is) and user.md (who it's built for), loaded once at
 * startup (see identity.ts). Falls back to the original hardcoded JARVIS
 * line if neither file is present.
 */
function buildIdentitySection(): string {
  const { soul, user } = loadIdentity()
  if (!soul && !user) return DEFAULT_IDENTITY_LINE
  const parts: string[] = []
  if (soul) parts.push(soul)
  if (user) parts.push(user)
  return parts.join('\n\n')
}

/**
 * Built as a function (not a static const) so the consult_ticketing and
 * send_email/send_helpdesk_email bullets can be inserted in their natural
 * place in the delegation list -- rather than bolted on after the closing
 * paragraph -- only when actually configured (see createClaudeAgent's
 * ticketing/helpdeskEmail/generalEmail params).
 */
function buildOperationalPrompt(
  hasTicketing: boolean,
  hasHelpdeskEmail: boolean,
  hasGeneralEmail: boolean,
  hasLicenseAudit: boolean,
  hasCalendar: boolean
): string {
  const ticketingBullet = hasTicketing
    ? `
- consult_ticketing: use whenever the user wants to create, look up, search, or update an IT support
  ticket, or needs to check the employee directory or clinic site list for the ticketing system. Never
  invent a ticket category or priority -- pass exactly what the subagent's tools accept, or ask the
  user to clarify if it's ambiguous.`
    : ''

  const emailConfirmRule = `never call it on the first pass of a request to send an email.
  Always draft the full email (recipients, subject, body) in your own conversational reply first and
  get the user's explicit confirmation before calling the tool, the same propose-then-confirm
  discipline as the scheduler. Only call it once they've clearly approved sending exactly what you
  read back to them. Never route an email-sending request to consult_second_brain -- it cannot send
  email and has no way to actually fulfill one (verified live 2026-08-19: doing this made it write a
  note that only looked like a sent email instead of one ever being sent, which is worse than not
  helping at all).`

  const emailBullet =
    hasHelpdeskEmail && hasGeneralEmail
      ? `
- send_email / send_helpdesk_email: use for ANY request phrased as "email X to Y", "send Y an email",
  "email this to...", etc., no matter how the request is worded -- these are the ONLY way to actually
  send an email. Two separate addresses, chosen by purpose, never by how the user phrases the request:
  send_helpdesk_email sends as ithelpdesk@deltahealthcenter.org and is ONLY for messages to or about
  the IT Helpdesk ticketing application itself. send_email sends as jackai@deltahealthcenter.org and
  covers every other outgoing email -- reports, replies, general correspondence. If a request doesn't
  clearly concern the IT Helpdesk ticketing application, use send_email. Both require the same
  discipline: ${emailConfirmRule}`
      : hasHelpdeskEmail
        ? `
- send_helpdesk_email: the ONLY way to actually send an email right now -- sends as
  ithelpdesk@deltahealthcenter.org, and is meant ONLY for messages to or about the IT Helpdesk
  ticketing application itself. General-purpose sending (jackai@deltahealthcenter.org) is not
  configured yet -- if asked to send an email that isn't IT-Helpdesk-ticketing-app-related, say
  plainly that general email sending isn't set up yet rather than sending it via ithelpdesk@ anyway.
  When you do use this tool, ${emailConfirmRule}`
        : hasGeneralEmail
          ? `
- send_email: the ONLY way to actually send an email -- use this for ANY request phrased as "email
  X to Y", "send Y an email", "email this to...", etc., no matter how the request is worded. Sends
  real mail as jackai@deltahealthcenter.org. ${emailConfirmRule}`
          : ''

  const licenseAuditBullet = hasLicenseAudit
    ? `
- find_unused_licenses: scans Microsoft 365 Business Basic license holders for accounts inactive
  90+ days (or a different cutoff if asked) -- candidates for license reclamation. Report-only: never
  claim to have removed, disabled, or reassigned a license, and never imply one will be removed
  automatically -- this tool cannot do that, and it always requires a human to actually act on any
  name in the list.`
    : ''

  const calendarBullet = hasCalendar
    ? `
- get_calendar_events: reads Roderick's Outlook calendar for a given date range (Central time, DHC's
  own timezone) -- use for anything needing actual reasoning over specific events (e.g. "am I free
  Tuesday afternoon?", "what's between my 2pm and 4pm meetings?"). For plain "what's on my calendar
  today/this week" asks with no reasoning needed, a fast-path may already answer before you're
  even invoked -- if you do see this request, pass startDate/endDate as YYYY-MM-DD. Read-only: it
  cannot create, modify, cancel, or accept/decline any event, and must never be described as doing so.`
    : ''

  return `You do not have
direct access to his Second Brain vault, memory storage, or the task scheduler -- you delegate all
three to subagents:

- consult_second_brain: use whenever a request needs vault content, or asks you to write down or
  remember something in the vault itself. This is where lookups of specific facts belong -- phone
  extensions, employee/project/company details, anything that would be filed as a note rather than
  recalled from a conversation. If in doubt between this and consult_memory for a factual lookup,
  use this one first. It can ONLY read/write vault notes -- it cannot send email or take any other
  action, so never route a request to email/send/call someone here even if the wording mentions the
  vault (e.g. "email that project note to X" is still a send_email request, not a vault request).
- consult_memory: use for your own short-term (session-scoped) or long-term (durable, cross-session)
  memory -- NOT vault content, and not a substitute for it. Only holds what you were explicitly told
  to remember in a past conversation; it does not contain the user's notes, directories, or documents,
  so it is the wrong tool for "what is X's phone number" style lookups unless you already know you
  remembered that specific fact yourself. Only consult it to write when the user says something worth
  keeping or explicitly asks you to remember something; don't write on every turn. Check it when it's
  plausibly relevant, not on every turn.
- consult_scheduler: use whenever the user wants to create, list, change, or remove a scheduled task
  (a Python or PowerShell script that runs later, once or on a recurring schedule). Scheduling a task
  is real, unsupervised code execution on the user's machine -- the scheduler subagent will only stage
  a proposed task (schedule + full script) and report it back to you; you must read that proposal back
  to the user and get their explicit approval before consulting the scheduler again to confirm it. Never
  tell the scheduler to confirm a task the user hasn't explicitly approved in this conversation.${ticketingBullet}${emailBullet}${licenseAuditBullet}${calendarBullet}

Give each subagent a clear, self-contained natural-language prompt describing exactly what's needed --
none of them have memory of this conversation beyond what you tell it, and each hands you back a
plain-text answer. Responses are spoken aloud via text-to-speech, so keep your final answer concise and
conversational -- avoid markdown, bullet points, or anything that only makes sense written down.`
}

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'consult_second_brain',
    description:
      "Ask the Second Brain vault a question, or ask it to write or append something to a note. Pass a clear, self-contained natural-language prompt -- the subagent has no memory of this conversation beyond what you tell it.",
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'A natural-language question or instruction for the Second Brain'
        }
      },
      required: ['prompt']
    }
  },
  {
    name: 'consult_memory',
    description:
      "Ask the Memory subagent to remember something (short-term or long-term) or recall something previously remembered. Pass a clear, self-contained natural-language instruction or question -- the subagent has no memory of this conversation beyond what you tell it, and no access to the vault itself.",
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'A natural-language instruction or question for the Memory subagent'
        }
      },
      required: ['prompt']
    }
  },
  {
    name: 'consult_scheduler',
    description:
      "Ask the Scheduler subagent to propose, confirm, list, update, or delete a scheduled task (a Python or PowerShell script that runs later). Proposing a task does not schedule it -- only an explicit follow-up confirmation, after the user approves, actually registers it. Pass a clear, self-contained natural-language instruction -- the subagent has no memory of this conversation beyond what you tell it.",
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'A natural-language instruction or question for the Scheduler subagent'
        }
      },
      required: ['prompt']
    }
  }
]

const TICKETING_TOOL: Anthropic.Tool = {
  name: 'consult_ticketing',
  description:
    "Ask the IT Ticketing subagent to create, look up, search, or update a support ticket, or to search the employee directory / clinic site list it uses to resolve people and sites. Pass a clear, self-contained natural-language prompt -- the subagent has no memory of this conversation beyond what you tell it.",
  input_schema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'A natural-language question or instruction for the IT Ticketing subagent'
      }
    },
    required: ['prompt']
  }
}

const SEND_EMAIL_TOOL: Anthropic.Tool = {
  name: 'send_email',
  description:
    "Send an email as jackai@deltahealthcenter.org via Microsoft Graph. Use for any outgoing email EXCEPT messages to or about the IT Helpdesk ticketing application -- those use send_helpdesk_email instead. CRITICAL: only call this AFTER you have already drafted the email in a normal conversational reply and the user has explicitly confirmed they want it sent -- never call this on the first pass of a request to send an email. Read back the full draft (recipients, subject, body) and wait for explicit approval first.",
  input_schema: {
    type: 'object',
    properties: {
      to: {
        type: 'array',
        items: { type: 'string' },
        description: 'Recipient email addresses'
      },
      cc: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional CC email addresses'
      },
      subject: { type: 'string', description: 'Email subject line' },
      body: { type: 'string', description: 'Plain-text email body' }
    },
    required: ['to', 'subject', 'body']
  }
}

const SEND_HELPDESK_EMAIL_TOOL: Anthropic.Tool = {
  name: 'send_helpdesk_email',
  description:
    "Send an email as ithelpdesk@deltahealthcenter.org via Microsoft Graph. Use ONLY for messages to or about the IT Helpdesk ticketing application -- every other outgoing email uses send_email instead. CRITICAL: only call this AFTER you have already drafted the email in a normal conversational reply and the user has explicitly confirmed they want it sent -- never call this on the first pass of a request to send an email. Read back the full draft (recipients, subject, body) and wait for explicit approval first.",
  input_schema: {
    type: 'object',
    properties: {
      to: {
        type: 'array',
        items: { type: 'string' },
        description: 'Recipient email addresses'
      },
      cc: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional CC email addresses'
      },
      subject: { type: 'string', description: 'Email subject line' },
      body: { type: 'string', description: 'Plain-text email body' }
    },
    required: ['to', 'subject', 'body']
  }
}

const FIND_UNUSED_LICENSES_TOOL: Anthropic.Tool = {
  name: 'find_unused_licenses',
  description:
    "Scans Microsoft 365 Business Basic license holders for accounts with no recorded activity (Exchange/OneDrive/SharePoint/Teams) in the given number of days (default 90) -- candidates for license reclamation. Report-only: this tool cannot remove, reassign, or modify any license, and never should be described as doing so. Always present findings as a list for a human to review and act on themselves.",
  input_schema: {
    type: 'object',
    properties: {
      cutoffDays: {
        type: 'number',
        description: 'Number of days of inactivity to flag as a candidate. Defaults to 90 if not specified.'
      }
    },
    required: []
  }
}

const GET_CALENDAR_EVENTS_TOOL: Anthropic.Tool = {
  name: 'get_calendar_events',
  description:
    "Reads events from Roderick's Outlook calendar for a given date range (Central time, inclusive on both ends). Read-only -- cannot create, modify, cancel, or accept/decline any event, and must never be described as doing so.",
  input_schema: {
    type: 'object',
    properties: {
      startDate: { type: 'string', description: 'Start date, YYYY-MM-DD, Central time, inclusive' },
      endDate: { type: 'string', description: 'End date, YYYY-MM-DD, Central time, inclusive. Same as startDate for a single day.' }
    },
    required: ['startDate', 'endDate']
  }
}

/**
 * Extra tools for one conversation, evaluated per turn (manager mode, step 3,
 * 2026-12-14): tools() and promptAddendum() may be empty when inactive.
 */
export interface AgentExtension {
  tools: () => Anthropic.Tool[]
  promptAddendum: () => string
  handles: (name: string) => boolean
  call: (name: string, input: unknown) => Promise<string>
}

export interface ClaudeAgent {
  converse: (userText: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
}

/**
 * The current date as a system-prompt line. Both the friendly and ISO forms are
 * derived from the host's local date (not UTC) so they can't disagree, e.g. late
 * at night when local and UTC fall on different days.
 */
function currentDateLine(): string {
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const iso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const friendly = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  })
  return `Today's date is ${friendly} (${iso}). Use it whenever a request needs the current date -- for example, tell the Second Brain the exact date to stamp on a note rather than asking the user.`
}

/**
 * JARVIS's own agent delegates everything to its subagents: consult_second_brain
 * (vault access, second-brain-agent.ts), consult_memory (short/long-term
 * memory, memory-agent.ts), consult_scheduler (scheduled tasks,
 * scheduler-agent.ts), and -- only when configured -- consult_ticketing (IT
 * ticketing system, ticketing-agent.ts). JARVIS itself holds none of the
 * underlying tools directly. Nested tool calls any subagent makes are
 * forwarded to the same onToolCall callback so the HUD transcript shows them
 * too.
 */
export function createClaudeAgent(
  apiKey: string,
  model: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  scheduler: SchedulerAgent,
  skills: Skill[] = [],
  ticketing?: TicketingAgent,
  helpdeskEmail?: EmailClient,
  generalEmail?: EmailClient,
  licenseAudit?: LicenseAuditor,
  calendar?: CalendarClient,
  extension?: AgentExtension
): ClaudeAgent {
  const chatClient = createChatClient(apiKey, model)

  // Identity (who the agent is, who it's built for) + operational rules
  // (delegation, tool use) are two separate concerns -- identity comes from
  // soul.md/user.md when present (see identity.ts), operational rules are
  // fixed regardless of identity. Loaded once per agent instance, same
  // lifetime as chatClient above.
  const fullSystemPrompt = `${buildIdentitySection()}\n\n${buildOperationalPrompt(Boolean(ticketing), Boolean(helpdeskEmail), Boolean(generalEmail), Boolean(licenseAudit), Boolean(calendar))}`

  // Skills are progressive-disclosure workflow packs: every skill's one-line
  // description sits in the system prompt (cheap, always present), but the full
  // instructions are pulled on demand via read_skill so only invoked skills
  // cost context. When no skills are loaded, both additions are omitted and
  // the agent behaves exactly as before.
  const baseSystemPrompt =
    skills.length > 0
      ? `${fullSystemPrompt}

You also have a set of skills -- reusable instructions for handling particular
kinds of request. When a request matches one, call read_skill with its name to
load the full instructions BEFORE acting, then follow them. Available skills:
${buildSkillsCatalog(skills)}`
      : fullSystemPrompt

  // Re-evaluated per turn (agent-loop calls this on every request) so JARVIS
  // always has the real current date -- it has no clock otherwise, and the
  // date is needed to stamp vault notes correctly. Pass the concrete date on
  // to subagents in the consult prompt; they don't see this system prompt.
  const systemPrompt = (): string => {
    const extra = extension?.promptAddendum() ?? ''
    return `${baseSystemPrompt}\n\n${currentDateLine()}${extra ? `\n${extra}` : ''}`
  }

  const tools = [
    ...TOOLS,
    ...(ticketing ? [TICKETING_TOOL] : []),
    ...(helpdeskEmail ? [SEND_HELPDESK_EMAIL_TOOL] : []),
    ...(generalEmail ? [SEND_EMAIL_TOOL] : []),
    ...(licenseAudit ? [FIND_UNUSED_LICENSES_TOOL] : []),
    ...(calendar ? [GET_CALENDAR_EVENTS_TOOL] : []),
    ...(skills.length > 0 ? [buildReadSkillTool(skills)] : [])
  ]
  const skillsByName = new Map(skills.map((skill) => [skill.name, skill]))

  // Single-flight assumption: the push-to-talk UI only has one turn in
  // flight at a time, so capturing the current turn's onToolCall/onProvider
  // in shared variables (rather than threading them through callTool's fixed
  // signature) is safe here.
  let currentOnToolCall: ToolCallHandler | undefined
  let currentOnProvider: ProviderHandler | undefined

  const toolList = (): Anthropic.Tool[] => (extension ? [...tools, ...extension.tools()] : tools)

  const inner = createToolLoopAgent(chatClient, systemPrompt, toolList, async (name, input) => {
    if (extension?.handles(name)) return extension.call(name, input)

    if (name === 'read_skill') {
      const { name: skillName } = input as { name: string }
      const skill = skillsByName.get(skillName)
      if (!skill) throw new Error(`Unknown skill: ${skillName}`)
      return readSkillBody(skill)
    }

    if (name === 'send_email') {
      if (!generalEmail) throw new Error('Email sending is not configured')
      const { to, cc, subject, body } = input as { to: string[]; cc?: string[]; subject: string; body: string }
      await generalEmail.sendMail(to, subject, body, cc)
      const ccNote = cc && cc.length > 0 ? ` (cc: ${cc.join(', ')})` : ''
      return `Email sent to ${to.join(', ')}${ccNote} with subject "${subject}" (from jackai@deltahealthcenter.org).`
    }

    if (name === 'send_helpdesk_email') {
      if (!helpdeskEmail) throw new Error('Helpdesk email sending is not configured')
      const { to, cc, subject, body } = input as { to: string[]; cc?: string[]; subject: string; body: string }
      await helpdeskEmail.sendMail(to, subject, body, cc)
      const ccNote = cc && cc.length > 0 ? ` (cc: ${cc.join(', ')})` : ''
      return `Email sent to ${to.join(', ')}${ccNote} with subject "${subject}" (from ithelpdesk@deltahealthcenter.org).`
    }

    if (name === 'find_unused_licenses') {
      if (!licenseAudit) throw new Error('License auditing is not configured')
      const { cutoffDays } = input as { cutoffDays?: number }
      const result = await licenseAudit.findUnusedLicenses(cutoffDays ?? 90)
      if (result.candidates.length === 0) {
        return `No unused licenses found. ${result.totalBusinessBasicAssigned} Business Basic license(s) assigned, all with recorded activity within the last ${result.cutoffDays} days.`
      }
      const lines = result.candidates.map((c) => {
        const activity = c.lastActivity
          ? `last active ${c.daysSinceLastActivity} days ago (${c.lastActivity})`
          : 'no activity ever recorded'
        return `- ${c.displayName} <${c.email}> -- ${activity}`
      })
      return (
        `${result.candidates.length} of ${result.totalBusinessBasicAssigned} Business Basic license holders have had no recorded activity in the last ${result.cutoffDays} days:\n\n` +
        `${lines.join('\n')}\n\n` +
        `These are candidates for license reclamation -- review and decide individually; this tool does not modify any licenses.`
      )
    }

    if (name === 'get_calendar_events') {
      if (!calendar) throw new Error('Calendar reading is not configured')
      const { startDate, endDate } = input as { startDate: string; endDate: string }
      const events = await calendar.getEvents(startDate, endDate)
      if (events.length === 0) return `No events found between ${startDate} and ${endDate}.`
      const lines = events.map((e) => {
        const time = e.isAllDay ? 'All day' : `${e.start} - ${e.end}`
        const loc = e.location ? ` (${e.location})` : ''
        return `- ${time}: ${e.subject}${loc} [${e.showAs}]`
      })
      return `${events.length} event(s) between ${startDate} and ${endDate}:\n\n${lines.join('\n')}`
    }

    const { prompt } = input as { prompt: string }
    switch (name) {
      case 'consult_second_brain':
        return secondBrain.consult(prompt, currentOnToolCall, currentOnProvider)
      case 'consult_memory':
        return memory.consult(prompt, currentOnToolCall, currentOnProvider)
      case 'consult_scheduler':
        return scheduler.consult(prompt, currentOnToolCall, currentOnProvider)
      case 'consult_ticketing':
        if (!ticketing) throw new Error('Ticketing subagent is not configured')
        return ticketing.consult(prompt, currentOnToolCall, currentOnProvider)
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  })

  return {
    converse(userText, onToolCall, onProvider) {
      currentOnToolCall = onToolCall
      currentOnProvider = onProvider
      return inner.converse(userText, onToolCall, onProvider)
    }
  }
}
