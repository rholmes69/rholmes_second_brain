import type { SecondBrainAgent } from './second-brain-agent'
import type { MemoryAgent } from './memory-agent'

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
 */
export async function tryFastPaths(
  userText: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent
): Promise<string | null> {
  return (
    (await tryDailyBriefingFastPath(userText, secondBrain)) ??
    (await tryPhoneLookupFastPath(userText, secondBrain, memory)) ??
    (await tryCapabilityTourFastPath(userText))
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
