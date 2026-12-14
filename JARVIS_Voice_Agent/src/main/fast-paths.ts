import type { SecondBrainAgent } from './second-brain-agent'
import type { MemoryAgent } from './memory-agent'
import type { LicenseAuditor, LicenseAuditResult } from './m365-license-audit'
import type { CalendarClient, CalendarEvent } from './outlook-calendar'
import { centralToday, addDays, formatYmd } from './outlook-calendar'

/**
 * Deterministic, LLM-free shortcuts for a handful of well-defined, frequent
 * requests -- extracted from web-server.ts (2026-08-07/08-10) so every
 * channel (web/voice, Teams, and Electron if it's ever wired up) shares one
 * implementation instead of drifting copies. Checked before handing a
 * request to the full agent loop.
 *
 * Why this exists at all: verified live, repeatedly, that the local Ollama
 * fallback is unreliable on exactly these requests -- fabricating a daily
 * briefing instead of reading the real one, losing track of tool results
 * across the multi-hop subagent relay, and (most recently, via Teams
 * 2026-08-10) completely misreading "what can you do?" as a request to look
 * up the user's own phone number and spiraling through half a dozen
 * unproductive tool calls chasing it. None of these are Teams-specific or
 * web-specific bugs -- they're local-model reliability gaps that show up on
 * any channel that routes through the full agent, which is exactly why this
 * lives in one shared module rather than being special-cased per channel.
 *
 * find_unused_licenses joined this list 2026-08-19 for the same reason,
 * verified live: it returns a large tool result (~90 candidates in this
 * tenant) that the local Ollama fallback then has to both process and
 * summarize in its own words -- enough text, at the fallback's throughput,
 * to sit right at or past OLLAMA_TIMEOUT, and it separately produced
 * self-contradictory bucketing (the same account listed under two
 * different inactivity ranges) when it did finish. Unlike the others, the
 * underlying data source (Microsoft Graph) can't be pre-generated the way
 * a daily briefing note can -- this fast path calls the live API itself
 * and formats the result deterministically, the same "let code do what
 * code can already do reliably" fix used throughout this file.
 */
export async function tryFastPaths(
  userText: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  licenseAudit?: LicenseAuditor,
  calendar?: CalendarClient
): Promise<string | null> {
  return (
    (await tryDailyBriefingFastPath(userText, secondBrain)) ??
    (await tryPhoneLookupFastPath(userText, secondBrain, memory)) ??
    (await tryCapabilityTourFastPath(userText)) ??
    (await tryLicenseAuditFastPath(userText, licenseAudit)) ??
    (await tryCalendarFastPath(userText, calendar))
  )
}

// --- Daily briefing ---------------------------------------------------------

const DAILY_BRIEFING_INTENT = /\b(daily\s+briefing|my\s+briefing|brief\s+me|catch\s+me\s+up)\b/i

function extractLatestDatedSection(noteText: string): string {
  const headingRe = /^#\s+\d{4}-\d{2}-\d{2}\s*$/gm
  const matches = [...noteText.matchAll(headingRe)]
  if (matches.length === 0) return noteText.trim()
  const last = matches[matches.length - 1]
  return noteText.slice(last.index).trim()
}

async function tryDailyBriefingFastPath(userText: string, secondBrain: SecondBrainAgent): Promise<string | null> {
  if (!DAILY_BRIEFING_INTENT.test(userText)) return null
  try {
    const noteText = await secondBrain.readNote('Daily Briefing.md')
    return extractLatestDatedSection(noteText)
  } catch {
    return "You don't have a Daily Briefing note yet -- nothing's been generated so far."
  }
}

// --- Phone/extension lookup --------------------------------------------------

const PHONE_LOOKUP_INTENT = /\b(phone (?:number|extension)|office (?:phone|extension)|ext(?:ension)?)\b/i
const PHONE_DIRECTORY_NOTE = '1_Doing/Company/Employee Phone Directory/Employee Phone Directory.md'
const PHONE_CACHE_TTL_MINUTES = 60

function extractLookupName(userText: string): string | null {
  const stripped = userText
    .replace(/(\w)'s\b/gi, '$1')
    .replace(/(\w)'(?!\w)/g, '$1')
    .replace(/\?/g, '')
    .replace(/\b(what|whats|is|can|you|please|tell|me|find|get|know|do|have|for|of|the|give)\b/gi, ' ')
    .replace(/\b(office|phone|number|extension|ext)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.length > 0 ? stripped : null
}

function findDirectoryLine(directoryText: string, name: string): string | null {
  const needle = name.toLowerCase()
  const line = directoryText.split('\n').find((l) => l.toLowerCase().includes(needle))
  return line ? line.trim().replace(/^-\s*/, '') : null
}

async function tryPhoneLookupFastPath(
  userText: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent
): Promise<string | null> {
  if (!PHONE_LOOKUP_INTENT.test(userText)) return null
  const name = extractLookupName(userText)
  if (!name) return null

  const shortTerm = await memory.recallShort()
  const cacheMatch = shortTerm
    .split('\n')
    .find((l) => l.trim().startsWith('- **') && l.toLowerCase().includes(name.toLowerCase()))
  if (cacheMatch) {
    const content = cacheMatch.split(' -- ').slice(1).join(' -- ').trim()
    return `${content || cacheMatch.trim()} (from short-term memory)`
  }

  let directoryText: string
  try {
    directoryText = await secondBrain.readNote(PHONE_DIRECTORY_NOTE)
  } catch {
    return null
  }
  const vaultLine = findDirectoryLine(directoryText, name)
  if (!vaultLine) return `No entry for "${name}" found in the Employee Phone Directory.`

  await memory.rememberShort(vaultLine, PHONE_CACHE_TTL_MINUTES)
  return vaultLine
}

// --- Capability tour ---------------------------------------------------------

const CAPABILITY_TOUR_INTENT =
  /\b(what can you do|show me your capabilities|capability tour|what are your (?:skills|features|capabilities)|give me a tour|tour of your (?:capabilities|features))\b/i

const CAPABILITY_TOUR_SCRIPT =
  "Sure, here's a quick tour of what I can do. I'm connected directly to your Obsidian vault, so I can read, write, and search notes on command -- for example, I can pull an employee's phone extension straight from the company directory in under a second, or read back the daily project briefing that gets generated automatically every morning. I keep two kinds of memory: short-term, which expires on its own after an hour, and long-term, which persists indefinitely for standing facts and preferences. I can take dictated meeting notes and file them into the vault with attendees, decisions, and action items organized automatically. I can import documents too -- PDFs, Word, Excel, PowerPoint -- straight into the vault as searchable notes. And if the Claude API ever runs low on quota, I automatically fall back to a locally-hosted model, so I keep working instead of going offline. Try me: ask about a project, look up a phone number, or just tell me something to remember."

async function tryCapabilityTourFastPath(userText: string): Promise<string | null> {
  return CAPABILITY_TOUR_INTENT.test(userText) ? CAPABILITY_TOUR_SCRIPT : null
}

// --- M365 license audit -------------------------------------------------

const LICENSE_AUDIT_INTENT =
  /\b(unused (?:microsoft )?(?:365 )?(?:business basic )?licen[cs]es?|licen[cs]e audit|inactive (?:business basic )?licen[cs]es?|who hasn'?t (?:logged|signed) in|free up (?:m365|microsoft 365)? ?seats?)\b/i

// Only shown as a spoken/conversational reply of this length is reasonable;
// nothing is hidden -- the total is always stated, and the note tells the
// user how many more exist beyond what's listed.
const LICENSE_AUDIT_DISPLAY_CAP = 20
const LICENSE_AUDIT_DEFAULT_CUTOFF_DAYS = 90

function extractCutoffDays(userText: string): number {
  const days = userText.match(/(\d+)\s*days?\b/i)
  if (days) return parseInt(days[1], 10)
  const months = userText.match(/(\d+)\s*months?\b/i)
  if (months) return parseInt(months[1], 10) * 30
  return LICENSE_AUDIT_DEFAULT_CUTOFF_DAYS
}

function formatLicenseAuditResult(result: LicenseAuditResult): string {
  if (result.candidates.length === 0) {
    return `No unused licenses found. All ${result.totalBusinessBasicAssigned} Business Basic license(s) have had activity within the last ${result.cutoffDays} days.`
  }

  const shown = result.candidates.slice(0, LICENSE_AUDIT_DISPLAY_CAP)
  const lines = shown.map((c) => {
    const activity = c.lastActivity ? `last active ${c.daysSinceLastActivity} days ago` : 'no activity ever recorded'
    return `- ${c.displayName} <${c.email}> -- ${activity}`
  })
  const moreNote =
    result.candidates.length > shown.length
      ? `\n\n...and ${result.candidates.length - shown.length} more not shown -- ask to see the full list if you need it.`
      : ''

  return (
    `${result.candidates.length} of ${result.totalBusinessBasicAssigned} Business Basic license holders have had no recorded activity in the last ${result.cutoffDays} days:\n\n` +
    `${lines.join('\n')}${moreNote}\n\n` +
    `These are candidates for license reclamation -- review and decide individually. This is report-only; nothing was removed, disabled, or changed.`
  )
}

async function tryLicenseAuditFastPath(userText: string, licenseAudit: LicenseAuditor | undefined): Promise<string | null> {
  if (!licenseAudit) return null
  if (!LICENSE_AUDIT_INTENT.test(userText)) return null

  try {
    const result = await licenseAudit.findUnusedLicenses(extractCutoffDays(userText))
    return formatLicenseAuditResult(result)
  } catch (error) {
    // Fails the same way the agent-loop tool path would (report the real
    // error, never fabricate a plausible-looking result) -- just without
    // the LLM round-trip to get there.
    return `License audit failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

// --- Outlook calendar ---------------------------------------------------

// Deliberately conservative -- only matches plain "show me the list" asks.
// Anything needing actual reasoning over event times ("am I free Tuesday
// afternoon?", "what's between my 2pm and 4pm meetings?") is NOT matched
// here on purpose, so it falls through to the full agent loop and its
// get_calendar_events tool instead of this fast path trying to answer a
// question it can't actually reason about.
const CALENDAR_INTENT =
  /\b(what'?s on my calendar|my calendar (?:for )?(?:today|tomorrow|this week)|show me my (?:calendar|schedule)|calendar (?:for )?(?:today|tomorrow|this week))\b/i

function resolveCalendarRange(userText: string): { start: string; end: string; label: string } {
  const today = centralToday()
  if (/\btomorrow\b/i.test(userText)) {
    const ymd = formatYmd(addDays(today, 1))
    return { start: ymd, end: ymd, label: 'tomorrow' }
  }
  if (/\bthis week\b/i.test(userText)) {
    // "This week" as a rolling 7-day window from today, not the calendar
    // week -- more useful for "what's coming up" than a Sun/Mon-anchored
    // week that could already be half over.
    return { start: formatYmd(today), end: formatYmd(addDays(today, 7)), label: 'the next 7 days' }
  }
  const ymd = formatYmd(today)
  return { start: ymd, end: ymd, label: 'today' }
}

function formatCalendarEvents(events: CalendarEvent[], label: string): string {
  if (events.length === 0) return `Nothing on your calendar for ${label}.`
  const lines = events.map((e) => {
    const time = e.isAllDay ? 'All day' : `${e.start} - ${e.end}`
    const loc = e.location ? ` (${e.location})` : ''
    return `- ${time}: ${e.subject}${loc}`
  })
  return `${events.length} event(s) for ${label}:\n\n${lines.join('\n')}`
}

async function tryCalendarFastPath(userText: string, calendar: CalendarClient | undefined): Promise<string | null> {
  if (!calendar) return null
  if (!CALENDAR_INTENT.test(userText)) return null

  const { start, end, label } = resolveCalendarRange(userText)
  try {
    const events = await calendar.getEvents(start, end)
    return formatCalendarEvents(events, label)
  } catch (error) {
    return `Calendar lookup failed: ${error instanceof Error ? error.message : String(error)}`
  }
}
