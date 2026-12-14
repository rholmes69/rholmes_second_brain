import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const IDENTITY_DIR = join(__dirname, '../../identity')
const SOUL_PATH = join(IDENTITY_DIR, 'soul.md')
const USER_PATH = join(IDENTITY_DIR, 'user.md')

function readIfExists(path: string): string {
  if (!existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8').trim()
  } catch (error) {
    console.warn(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`)
    return ''
  }
}

export interface Identity {
  soul: string
  user: string
}

/**
 * Loads soul.md (who the agent is -- name, personality, chain of command)
 * and user.md (who it's built for -- company, primary user) from
 * JARVIS_Voice_Agent/identity/, read once at startup and baked into the
 * system prompt (see claude-agent.ts). Both optional: if either or both are
 * missing, createClaudeAgent falls back to its original generic identity
 * line -- same graceful-degradation posture as the optional skills/Teams
 * features, so a fresh checkout without these files still runs.
 */
export function loadIdentity(): Identity {
  return { soul: readIfExists(SOUL_PATH), user: readIfExists(USER_PATH) }
}
