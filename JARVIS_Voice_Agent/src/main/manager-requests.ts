import { promises as fs } from 'fs'
import path from 'path'
import Anthropic from '@anthropic-ai/sdk'
import type { CloudAdapter, TurnContext } from 'botbuilder'
import { TeamsChatStore, Route, sendProactive } from './teams-chats'
import type { TicketingAgent } from './ticketing-agent'
import type { AgentExtension } from './claude-agent'

/**
 * Manager mode, step 3 (added 2026-12-14): delegate a task and track it.
 * See docs/jack-manager-mode-design.md in the Ansible repo.
 *
 * Flow: in a manager-mode chat, the agent calls draft_request, which only
 * STAGES a request and returns a preview. The agent has no send tool. The
 * request goes out only when an approver (owner or TEAMS_APPROVER_EMAILS)
 * replies "yes" in the same chat -- handled in code by handleReply(), before
 * the agent sees the message. "no" discards it. A draft expires after 30 min.
 *
 * Requests are kept in data/requests.json (survives restarts). Assignee
 * replies (step 4) and reminders/overdue (step 5) build on the fields here.
 */

export type RequestStatus =
  | 'draft'
  | 'discarded'
  | 'sent'
  | 'acknowledged'
  | 'blocked'
  | 'overdue'
  | 'done'
  | 'cancelled'

const OPEN_STATUSES: RequestStatus[] = ['sent', 'acknowledged', 'blocked', 'overdue']

export interface RequestEvent {
  at: string
  by: string
  event: string
  note?: string
}

export interface TaskRequest {
  id: string
  status: RequestStatus
  assigneeEmail: string
  assigneeName: string
  task: string
  due: string | null // YYYY-MM-DD, Central
  itTicket: boolean
  ticketId?: number // created before the request is sent (2026-12-14: every request gets one)
  affectedEmail?: string // optional: the employee the task is about (resolved via lookup_employee)
  affectedName?: string
  affectedSite?: string // clinic site set on the ticket: the employee's own, else the default site
  affectedSiteDefaulted?: boolean // true when the directory had no site and the default was used
  ticketRef?: string
  sourceChatId: string // the manager-mode chat it was drafted in
  deliveryChatId?: string // the chat it was sent to
  createdBy: string
  createdAt: string
  draftExpires?: string
  approvedBy?: string
  approvedByName?: string
  approvedAt?: string
  messageId?: string
  remindersSent: number
  lastReminder?: string
  history: RequestEvent[]
}

interface RequestFile {
  version: 1
  nextId: number
  requests: TaskRequest[]
}

const DRAFT_TTL_MS = 30 * 60 * 1000
const YES_RE = /^(?:yes|y|yep|send it|send|confirm|approve|approved|go ahead)[.!]*$/i
const NO_RE = /^(?:no|n|cancel|stop|discard|don'?t send)[.!]*$/i

// Jack's model is cloud-hosted: requests that look like they carry patient
// details are refused in code, not just by instruction.
const PHI_RE =
  /\b(patients?|pt\.?s?|mrn|medical record|date of birth|dob|diagnos\w*|prescri\w*|chart(?:s|ing)?\b|ssn|social security)\b/i

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'draft_request',
    description:
      'Stage a task request for a staff member (manager mode only). Sends NOTHING: it returns a preview. ' +
      'Show the preview to the user and ask them to reply "yes" to send it or "no" to cancel -- you cannot ' +
      'send it yourself. Call again to change a draft (it replaces the previous one). Every request gets an ' +
      'IT ticket automatically when it is sent.',
    input_schema: {
      type: 'object',
      properties: {
        assignee: { type: 'string', description: "The person's name or email, e.g. 'Jamari' or 'jgriffin@deltahealthcenter.org'" },
        task: { type: 'string', description: 'What they are asked to do, one or two short sentences, written to them' },
        due_date: { type: 'string', description: 'Due date as YYYY-MM-DD (Central time), resolved from words like "Friday". Omit if none.' },
        affected_employee: {
          type: 'string',
          description:
            "Only when the task is about a specific employee (e.g. 'reset Mary Smith's password', 'set up Dr. Lee's laptop'): " +
            "that employee's name or email. It is looked up in the employee directory and linked to the ticket. Omit for tasks not about one person."
        }
      },
      required: ['assignee', 'task']
    }
  },
  {
    name: 'list_requests',
    description: 'List tracked task requests (manager mode only). Defaults to open requests (sent, acknowledged, blocked, overdue).',
    input_schema: {
      type: 'object',
      properties: {
        assignee: { type: 'string', description: 'Optional name or email to filter by' },
        status: { type: 'string', enum: ['open', 'done', 'cancelled', 'all'], description: 'Which requests to list; default open' }
      },
      required: []
    }
  },
  {
    name: 'update_request',
    description:
      'Update a sent request by id, e.g. R-0003 (manager mode only, approvers only): mark it done, blocked, ' +
      'acknowledged or cancelled, change its due date, or add a note. Does not message the assignee.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id, e.g. R-0003' },
        status: { type: 'string', enum: ['acknowledged', 'blocked', 'done', 'cancelled'] },
        due_date: { type: 'string', description: 'New due date, YYYY-MM-DD' },
        note: { type: 'string', description: 'Optional note for the history' }
      },
      required: ['id']
    }
  }
]

const PROMPT_ADDENDUM = `
Manager mode is ON in this chat. You coordinate work for Roderick Holmes and Davis Hayes Jr. with
three extra tools: draft_request, list_requests, update_request.
- To ask a staff member to do something, call draft_request. It never sends anything. Show the user
  the preview it returns and tell them to reply "yes" to send or "no" to cancel. You can NOT send a
  request yourself, and must never claim one was sent before the user has said yes and you've seen
  confirmation. To change a draft, call draft_request again.
- Resolve relative dates ("Friday", "next week") to YYYY-MM-DD using today's date. Ask if unclear.
- Every request gets an IT ticket, opened and assigned to the person when the request is sent; its
  number is included in the message. Requests are always signed "Request from Davis Hayes, Jr".
- When the task is about a specific employee (their password, laptop, account, phone, desk), pass
  them as affected_employee so the ticket is linked to them and their clinic site. Leave it out for
  tasks not about one person (a printer, a network closet, a room). If the lookup finds several or
  none, ask the user, then call draft_request again.
- Keep request text short, polite and specific. Never include patient names or any patient or clinical
  details; the tools refuse them.
- Use list_requests for "what's open", "what does Jamari have", etc. Use update_request when the user
  says a request is done, blocked or cancelled, or changes a due date.`

function centralToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) // YYYY-MM-DD
}

function prettyDate(ymd: string | null): string {
  if (!ymd) return 'no due date'
  const d = new Date(`${ymd}T12:00:00`)
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
}

function describePlace(route: Route): string {
  return route.viaGroup ? 'a group chat they and Jack are both in (with an @mention)' : 'their 1:1 chat with Jack'
}

// Every request is signed with this name, whichever approver said yes (decided
// 2026-12-14). The real approver is still recorded in requests.json and the log.
const SIGNATURE = (): string => (process.env.MANAGER_REQUEST_SIGNATURE || 'Davis Hayes, Jr').trim()
// Clinic site used when the affected employee has none in the directory (2026-12-14, Roderick).
const DEFAULT_SITE = (): string => (process.env.MANAGER_DEFAULT_CLINIC_SITE || 'Mound Bayou').trim()

export function formatRequestMessage(r: TaskRequest): string {
  const ticket = r.ticketId ? `#${r.ticketId}` : '#(assigned when sent)'
  return [
    `**Request from ${SIGNATURE()}** (${r.id})`,
    '',
    r.task,
    '',
    ...(r.affectedName ? [`**Affected employee:** ${r.affectedName}`] : []),
    `**Due:** ${prettyDate(r.due)}`,
    `**Ticket:** ${ticket}`
  ].join('\n')
}

const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/

type EmployeeParse =
  | { kind: 'one'; name: string; email: string; site?: string }
  | { kind: 'multi' }
  | { kind: 'none' }
  | { kind: 'unreadable' }

/**
 * Reads the subagent's final "EMPLOYEE: ..." line. Tolerant of formatting
 * (bold, backticks, "Name <email>", "Name | email", "Name - email", "Name (email)"):
 * a strict pattern here once turned a real match into "not found" (2026-12-14).
 */
export function parseEmployeeAnswer(answer: string): EmployeeParse {
  const clean = answer.replace(/[*`]/g, '')
  const line = clean
    .split('\n')
    .reverse()
    .find((l) => /EMPLOYEE\s*:/i.test(l))
  if (!line) return { kind: 'unreadable' }
  const rest = line.replace(/^.*?EMPLOYEE\s*:\s*/i, '').trim()
  if (/^MULTIPLE\b/i.test(rest)) return { kind: 'multi' }
  if (/^NONE\b/i.test(rest)) return { kind: 'none' }
  const email = EMAIL_RE.exec(rest)
  if (!email) return { kind: 'unreadable' }
  // "Name | email | clinic site": the site is whatever follows the email's field.
  if (rest.includes('|')) {
    const parts = rest.split('|').map((p) => p.trim())
    const at = parts.findIndex((p) => EMAIL_RE.test(p))
    const name = parts
      .slice(0, at)
      .join(' ')
      .replace(/[<>()[\],;:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const siteRaw = parts
      .slice(at + 1)
      .join(' ')
      .replace(/^(clinic\s*)?site\s*[:=-]?\s*/i, '')
      .replace(/[.\s]+$/, '')
      .trim()
    const site = !siteRaw || /^(none|n\/a|not set|\(not set\)|unknown|-)$/i.test(siteRaw) ? undefined : siteRaw
    return { kind: 'one', name: name || email[0], email: email[0].toLowerCase(), ...(site ? { site } : {}) }
  }
  const name = rest
    .replace(email[0], ' ')
    .replace(/[<>()[\]|,;:]+/g, ' ')
    .replace(/\s+-\s+|\s+-$|^-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return { kind: 'one', name: name || email[0], email: email[0].toLowerCase() }
}

// The ticketing subagent is asked to end with this line; parsed in code.
const TICKET_LINE_RE = /TICKET_ID:\s*#?(\d+)/i
const TICKET_FALLBACK_RE = /\bID:\s*#?(\d+)/i

class RequestStore {
  private data: RequestFile = { version: 1, nextId: 1, requests: [] }
  private saveChain: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8')) as RequestFile
      if (parsed && Array.isArray(parsed.requests)) this.data = parsed
      console.log(`Manager requests: ${this.data.requests.length} loaded from ${this.file}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('Manager requests: could not read file, starting empty:', error)
      }
    }
  }

  newId(): string {
    const id = `R-${String(this.data.nextId).padStart(4, '0')}`
    this.data.nextId += 1
    return id
  }

  add(r: TaskRequest): void {
    this.data.requests.push(r)
    this.save()
  }

  get(id: string): TaskRequest | undefined {
    const key = id.trim().toUpperCase()
    return this.data.requests.find((r) => r.id === key)
  }

  all(): TaskRequest[] {
    return this.data.requests
  }

  /** The live draft for a chat, if any; expired drafts are discarded on the way. */
  draftFor(chatId: string): TaskRequest | undefined {
    const now = Date.now()
    let found: TaskRequest | undefined
    for (const r of this.data.requests) {
      if (r.status !== 'draft' || r.sourceChatId !== chatId) continue
      if (r.draftExpires && Date.parse(r.draftExpires) < now) {
        this.event(r, 'system', 'discarded', 'draft expired')
        r.status = 'discarded'
        continue
      }
      found = r
    }
    return found
  }

  event(r: TaskRequest, by: string, event: string, note?: string): void {
    r.history.push({ at: new Date().toISOString(), by, event, ...(note ? { note } : {}) })
    this.save()
  }

  save(): void {
    const snapshot = JSON.stringify(this.data, null, 2)
    this.saveChain = this.saveChain
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
        const tmp = `${this.file}.tmp`
        await fs.writeFile(tmp, snapshot, { mode: 0o600 })
        await fs.rename(tmp, this.file)
      })
      .catch((error) => console.error('Manager requests: save failed:', error))
  }
}

export interface ManagerDeps {
  store: TeamsChatStore
  adapter: CloudAdapter
  appId: string
  ticketing?: TicketingAgent
  requestsFile: string
}

export interface Manager {
  /** Called by the Teams handler before each agent turn (one turn per chat at a time). */
  beginTurn: (chatId: string, sender: { email: string; name: string }) => void
  extensionFor: (chatId: string) => AgentExtension
  /** Approver "yes"/"no" on a staged draft. Returns true when handled. */
  handleReply: (context: TurnContext, chatId: string, text: string, sender: { email: string; name: string }) => Promise<boolean>
}

function loadApprovers(): Set<string> {
  const owner = (process.env.TEAMS_OWNER_EMAIL || 'rholmes@deltahealthcenter.org').trim().toLowerCase()
  const allowed = new Set(
    [owner, ...(process.env.TEAMS_ALLOWED_EMAILS || '').split(',')].map((e) => e.trim().toLowerCase()).filter(Boolean)
  )
  return new Set(
    [owner, ...(process.env.TEAMS_APPROVER_EMAILS || '').split(',')]
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e && allowed.has(e))
  )
}

export async function createManager(deps: ManagerDeps): Promise<Manager> {
  const requests = new RequestStore(deps.requestsFile)
  await requests.load()
  const approvers = loadApprovers()
  const turnSender = new Map<string, { email: string; name: string }>()

  function formatLine(r: TaskRequest): string {
    const ticket = r.ticketId ? ` [ticket #${r.ticketId}]` : ''
    return `- ${r.id} | ${r.assigneeName} | ${r.status} | due ${prettyDate(r.due)} | ${r.task.slice(0, 120)}${ticket}`
  }

  /** Resolves an employee through the ticketing directory (read-only lookup). */
  async function lookupEmployee(
    query: string
  ): Promise<{ ok: true; name: string; email: string; site?: string } | { ok: false; message: string }> {
    if (!deps.ticketing) return { ok: false, message: "The ticketing system isn't connected, so I can't look up the affected employee." }
    let answer = ''
    try {
      answer = await deps.ticketing.consult(
        `Use lookup_employee to find the employee matching "${query}". This is a read-only lookup: do not create or change anything.\n` +
          'lookup_employee matches ONE field at a time (first name, last name, or email), so a full name like "Jane Doe" finds nothing. ' +
          'For a full name, search by the last name, then keep only entries whose first name also matches; if that finds nothing, try the first name.\n' +
          'End your answer with ONE plain-text line (no bold, no markdown) in this form:\n' +
          '- exactly one match: EMPLOYEE: Full Name | email address | clinic site   (for example "EMPLOYEE: Jane Doe | jdoe@example.org | Cleveland"; write NONE for the site if it is "(not set)")\n' +
          '- no match: EMPLOYEE: NONE\n' +
          '- several matches: list each as "Full Name | email address | clinic site" on its own line, then end with EMPLOYEE: MULTIPLE'
      )
    } catch (error) {
      return { ok: false, message: `The employee lookup failed: ${String((error as Error)?.message ?? error)}` }
    }
    const parsed = parseEmployeeAnswer(answer)
    console.log(
      `Manager employee lookup "${query}": ${parsed.kind}${parsed.kind === 'one' ? ` ${parsed.email} site=${parsed.site ?? '(none)'}` : ''}`
    )
    if (parsed.kind === 'one') return { ok: true, name: parsed.name, email: parsed.email, site: parsed.site }
    if (parsed.kind === 'multi') {
      return {
        ok: false,
        message:
          `"${query}" matches more than one employee:\n${answer.replace(/EMPLOYEE\s*:\s*MULTIPLE/i, '').trim().slice(0, 600)}\n` +
          'Ask the user which one (an email address is best), then call draft_request again.'
      }
    }
    if (parsed.kind === 'none') {
      return {
        ok: false,
        message: `The ticketing directory has no employee matching "${query}". Ask the user to check the name, or leave the affected employee out.`
      }
    }
    // Couldn't read the answer: say so plainly, never "not found" (that misled once).
    console.warn(`Manager employee lookup unreadable for "${query}": ${answer.slice(0, 300)}`)
    return {
      ok: false,
      message:
        `Jack couldn't read the directory lookup result for "${query}" (a Jack-side parsing problem, not a directory ` +
        `mismatch: draft_request and the ticketing system use the same directory). Lookup said: ${answer.slice(0, 400)}`
    }
  }

  async function draftRequest(chatId: string, input: Record<string, unknown>): Promise<string> {
    const sender = turnSender.get(chatId)
    if (!sender || !approvers.has(sender.email)) return 'Only Roderick or Davis can create requests.'
    const task = String(input.task ?? '').trim()
    const assignee = String(input.assignee ?? '').trim()
    const due = input.due_date ? String(input.due_date).trim() : null
    if (!task || !assignee) return 'Both an assignee and a task are needed.'
    if (task.length > 600) return 'Keep the request under 600 characters.'
    if (PHI_RE.test(task)) {
      return 'Refused: the request looks like it mentions patients or clinical details. Rephrase it without any patient information.'
    }
    if (due && (!/^\d{4}-\d{2}-\d{2}$/.test(due) || Number.isNaN(Date.parse(due)))) return `Due date must be YYYY-MM-DD, got "${due}".`
    if (due && due < centralToday()) return `The due date ${due} is in the past.`

    const matches = deps.store.find(assignee)
    if (!matches.length) {
      return `I can't reach "${assignee}": they haven't messaged Jack in Teams yet. Ask them to send Jack a message once (a 1:1 chat is best).`
    }
    if (matches.length > 1) {
      return `"${assignee}" matches ${matches.map((m) => `${m.name} (${m.email})`).join(', ')}. Ask the user which one.`
    }
    const person = matches[0]
    const route = deps.store.routeTo(person.email)
    if (!route) return `I don't have a chat with ${person.name} I can use.`

    // Optional affected employee, resolved now so the preview shows exactly who.
    let affected: { name: string; email: string; site: string; defaulted: boolean } | undefined
    const affectedQuery = input.affected_employee ? String(input.affected_employee).trim() : ''
    if (affectedQuery) {
      if (PHI_RE.test(affectedQuery)) return 'Refused: the affected employee must be a staff member, not a patient.'
      const found = await lookupEmployee(affectedQuery)
      if (!found.ok) return found.message
      affected = { name: found.name, email: found.email, site: found.site || DEFAULT_SITE(), defaulted: !found.site }
    }

    const previous = requests.draftFor(chatId)
    if (previous) {
      previous.status = 'discarded'
      requests.event(previous, sender.email, 'discarded', 'replaced by a new draft')
    }

    const now = new Date()
    const r: TaskRequest = {
      id: requests.newId(),
      status: 'draft',
      assigneeEmail: person.email,
      assigneeName: person.name,
      task,
      due,
      itTicket: true,
      ...(affected
        ? {
            affectedEmail: affected.email,
            affectedName: affected.name,
            affectedSite: affected.site,
            affectedSiteDefaulted: affected.defaulted
          }
        : {}),
      sourceChatId: chatId,
      createdBy: sender.email,
      createdAt: now.toISOString(),
      draftExpires: new Date(now.getTime() + DRAFT_TTL_MS).toISOString(),
      remindersSent: 0,
      history: [{ at: now.toISOString(), by: sender.email, event: 'drafted' }]
    }
    requests.add(r)
    console.log(`Manager request drafted: ${r.id} for ${r.assigneeEmail} by ${sender.email} in ${chatId}`)

    return [
      `Draft ${r.id} staged (NOT sent):`,
      `To: ${person.name} (${person.email}), in ${describePlace(route)}`,
      'Message:',
      formatRequestMessage(r),
      '',
      affected
        ? `Affected employee on the ticket: ${affected.name} (${affected.email}). Clinic site: ${affected.site}` +
          (affected.defaulted ? ' (default: no site is set for them in the directory).' : '.')
        : 'Affected employee on the ticket: none.',
      `On "yes": an IT ticket is opened and assigned to ${person.name}, then the message is sent with its number.`,
      'Show this to the user. It goes out only if Roderick or Davis replies "yes" in this chat ("no" cancels). It expires in 30 minutes.'
    ].join('\n')
  }

  function listRequests(input: Record<string, unknown>): string {
    const status = String(input.status ?? 'open')
    let list = requests.all().filter((r) => r.status !== 'draft' && r.status !== 'discarded')
    if (status === 'open') list = list.filter((r) => OPEN_STATUSES.includes(r.status))
    else if (status !== 'all') list = list.filter((r) => r.status === status)
    if (input.assignee) {
      const who = deps.store.find(String(input.assignee)).map((p) => p.email)
      const q = String(input.assignee).toLowerCase()
      list = list.filter((r) => who.includes(r.assigneeEmail) || r.assigneeName.toLowerCase().includes(q))
    }
    if (!list.length) return `No ${status === 'all' ? '' : status + ' '}requests found.`
    return `${list.length} request(s):\n${list.map(formatLine).join('\n')}`
  }

  function updateRequest(chatId: string, input: Record<string, unknown>): string {
    const sender = turnSender.get(chatId)
    if (!sender || !approvers.has(sender.email)) return 'Only Roderick or Davis can update requests.'
    const r = requests.get(String(input.id ?? ''))
    if (!r || r.status === 'draft' || r.status === 'discarded') return `No sent request ${input.id}.`
    const changes: string[] = []
    if (input.due_date) {
      const due = String(input.due_date).trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return 'Due date must be YYYY-MM-DD.'
      changes.push(`due ${r.due ?? 'none'} -> ${due}`)
      r.due = due
      if (r.status === 'overdue' && due >= centralToday()) r.status = 'sent'
    }
    if (input.status) {
      const s = String(input.status) as RequestStatus
      if (!['acknowledged', 'blocked', 'done', 'cancelled'].includes(s)) return `Unknown status ${s}.`
      changes.push(`status ${r.status} -> ${s}`)
      r.status = s
    }
    if (!changes.length && !input.note) return 'Nothing to change.'
    requests.event(r, sender.email, changes.join('; ') || 'note', input.note ? String(input.note) : undefined)
    console.log(`Manager request updated: ${r.id} ${changes.join('; ')} by ${sender.email}`)
    return `${r.id} updated: ${changes.join('; ') || 'note added'}.`
  }

  async function sendDraft(context: TurnContext, r: TaskRequest, sender: { email: string; name: string }): Promise<void> {
    const route = deps.store.routeTo(r.assigneeEmail)
    if (!route) {
      await context.sendActivity(`I can no longer reach ${r.assigneeName}, so ${r.id} was not sent.`)
      return
    }

    // 1. Ticket first, so its number goes in the message. Reused on a retry,
    //    so a failed send never opens a second ticket.
    if (!r.ticketId) {
      if (!deps.ticketing) {
        await context.sendActivity(`The ticketing system isn't connected, so ${r.id} was not sent (every request needs a ticket).`)
        return
      }
      await context.sendActivity({ type: 'typing' })
      let answer = ''
      try {
        answer = await deps.ticketing.consult(
          `Open a new IT ticket for a task assigned through Jack's manager mode (request ${r.id}).\n` +
            `1. create_ticket with: title = a short title (under 100 characters) for: ${r.task}\n` +
            `   description = "${r.task}${r.due ? ` Due ${r.due}.` : ''} (Jack manager-mode request ${r.id}, from ${SIGNATURE()}.)"\n` +
            '   priority = P3 unless the task clearly says it is urgent; category = the best fit from list_categories.\n' +
            (r.affectedEmail ? `   affected_employee_email = ${r.affectedEmail}\n` : '   no affected employee.\n') +
            `2. update_ticket on the new ticket with technician_email = ${r.assigneeEmail}.\n` +
            (r.affectedEmail
              ? `3. update_ticket on the new ticket with clinic_site_name = "${r.affectedSite || DEFAULT_SITE()}" ` +
                '(a separate call, so a site-name problem never undoes the technician). If that name is rejected, ' +
                'say so, but still report the ticket.\n'
              : '') +
            'No patient information. End your answer with one line exactly like: TICKET_ID: <number>'
        )
      } catch (error) {
        console.error(`Manager request ticket failed: ${r.id}`, error)
        answer = `error: ${String((error as Error)?.message ?? error)}`
      }
      const match = TICKET_LINE_RE.exec(answer) || TICKET_FALLBACK_RE.exec(answer)
      if (!match) {
        r.draftExpires = new Date(Date.now() + DRAFT_TTL_MS).toISOString()
        requests.event(r, 'jack', 'ticket failed', answer.slice(0, 500))
        await context.sendActivity(
          `I couldn't open the IT ticket, so ${r.id} was **not sent**. The draft is still staged; reply "yes" to try again.\n\nTicketing said: ${answer.slice(0, 400)}`
        )
        return
      }
      r.ticketId = Number(match[1])
      r.ticketRef = answer.slice(0, 500)
      requests.event(r, 'jack', 'ticket opened', `#${r.ticketId}${r.affectedEmail ? ` site ${r.affectedSite || DEFAULT_SITE()}` : ''}`)
      if (r.affectedEmail && /no clinic site found/i.test(answer)) {
        console.warn(`Manager request ${r.id}: clinic site "${r.affectedSite || DEFAULT_SITE()}" was rejected on ticket #${r.ticketId}`)
        requests.event(r, 'jack', 'clinic site not set', r.affectedSite || DEFAULT_SITE())
      }
    }

    // 2. Send the request with the ticket number.
    const message = formatRequestMessage(r)
    let messageId: string | undefined
    try {
      messageId = await sendProactive(deps.adapter, deps.appId, route, message)
    } catch (error) {
      console.error(`Manager request send failed: ${r.id}`, error)
      r.draftExpires = new Date(Date.now() + DRAFT_TTL_MS).toISOString()
      requests.save()
      await context.sendActivity(
        `Ticket #${r.ticketId} is open, but I couldn't send ${r.id} to ${r.assigneeName}: ${String((error as Error)?.message ?? error)}. ` +
          'The draft is still staged; reply "yes" to try again (the same ticket will be used).'
      )
      return
    }
    const now = new Date().toISOString()
    r.status = 'sent'
    r.approvedBy = sender.email
    r.approvedByName = sender.name
    r.approvedAt = now
    r.deliveryChatId = route.chat.id
    r.messageId = messageId
    delete r.draftExpires
    requests.event(r, sender.email, 'approved and sent', `to ${route.chat.type} chat`)
    console.log(
      `Teams proactive sent: request ${r.id} (ticket #${r.ticketId}) to ${r.assigneeEmail} via ${route.chat.type} chat ` +
        `${route.chat.id}, signed "${SIGNATURE()}", drafted by ${r.createdBy}, approved by ${sender.email} at ${now} ` +
        `(message ${messageId ?? 'n/a'})`
    )
    await context.sendActivity(
      `Sent ${r.id} to ${r.assigneeName} in ${describePlace(route)}, signed "Request from ${SIGNATURE()}", with ticket #${r.ticketId}.`
    )
  }

  return {
    beginTurn(chatId, sender) {
      turnSender.set(chatId, sender)
    },

    extensionFor(chatId) {
      const active = (): boolean => deps.store.getMode(chatId) === 'manager'
      return {
        tools: () => (active() ? TOOLS : []),
        promptAddendum: () => (active() ? PROMPT_ADDENDUM : ''),
        handles: (name) => TOOLS.some((t) => t.name === name),
        call: async (name, input) => {
          if (!active()) return 'Manager mode is off in this chat, so this tool is unavailable.'
          const args = (input ?? {}) as Record<string, unknown>
          if (name === 'draft_request') return draftRequest(chatId, args)
          if (name === 'list_requests') return listRequests(args)
          if (name === 'update_request') return updateRequest(chatId, args)
          throw new Error(`Unknown manager tool: ${name}`)
        }
      }
    },

    async handleReply(context, chatId, text, sender) {
      if (!approvers.has(sender.email)) return false
      const draft = requests.draftFor(chatId)
      if (!draft) return false
      if (YES_RE.test(text)) {
        await sendDraft(context, draft, sender)
        return true
      }
      if (NO_RE.test(text)) {
        draft.status = 'discarded'
        requests.event(draft, sender.email, 'discarded', 'approver said no')
        await context.sendActivity(`OK, ${draft.id} was not sent.`)
        return true
      }
      return false
    }
  }
}
