import { config as loadDotenv } from 'dotenv'
import { existsSync } from 'fs'
import { z } from 'zod'

loadDotenv()

// Required from M2 onward: the reasoning engine and the MCP tool bridge.
const coreConfigSchema = z.object({
  ANTHROPIC_API_KEY: z.string().min(1, 'ANTHROPIC_API_KEY is required'),
  OBSIDIAN_VAULT_PATH: z
    .string()
    .min(1, 'OBSIDIAN_VAULT_PATH is required')
    .refine(existsSync, 'OBSIDIAN_VAULT_PATH does not point to an existing path'),
  OBSIDIAN_MCP_SERVER_PATH: z
    .string()
    .min(1, 'OBSIDIAN_MCP_SERVER_PATH is required')
    .refine(existsSync, 'OBSIDIAN_MCP_SERVER_PATH does not point to an existing path'),
  CLAUDE_MODEL: z.string().min(1, 'CLAUDE_MODEL is required')
})

// TTS: Gemini API (simple API key, no GCP billing/service-account gate --
// the GCP project's billing account had issues, so this sidesteps it entirely).
const geminiConfigSchema = z.object({
  GEMINI_API_KEY: z.string().min(1, 'GEMINI_API_KEY is required'),
  TTS_MODEL: z.string().min(1).default('gemini-2.5-flash-preview-tts'),
  TTS_VOICE: z.string().min(1).default('Zephyr')
})

// STT: local faster-whisper via a persistent Python subprocess -- no cloud
// dependency or API key at all.
const whisperConfigSchema = z.object({
  WHISPER_MODEL: z.string().min(1).default('large-v3'),
  WHISPER_DEVICE: z.string().min(1).default('auto'),
  WHISPER_COMPUTE: z.string().min(1).default('auto'),
  WHISPER_LANGUAGE: z.string().optional()
})

// Scheduler: Python interpreter used to run scheduled Python scripts. Kept
// separate from python/.venv (which is dedicated to faster-whisper) since
// user-scheduled scripts are general-purpose, not STT-specific.
const schedulerConfigSchema = z.object({
  SCHEDULER_PYTHON_PATH: z
    .string()
    .min(1, 'SCHEDULER_PYTHON_PATH is required')
    .refine(existsSync, 'SCHEDULER_PYTHON_PATH does not point to an existing file')
})

// Teams: Bot Framework app registration, from Azure AD -- entirely optional.
// Unlike the other schemas, a missing/invalid value here must NOT fail-fast
// the whole app (see loadTeamsConfig): voice-only use should keep working
// without Azure ever being set up.
//
// TEAMS_ENABLED is a separate, explicit on/off switch -- deliberately NOT
// tied to TEAMS_BOT_APP_ID being non-empty. Verified directly against the
// installed botframework-connector package: PasswordServiceClientCredentialFactory's
// isAuthenticationDisabled() checks whether MicrosoftAppId itself is nil/empty,
// not the password -- so a non-empty placeholder App ID would NOT trigger
// anonymous mode, it would trigger real (and failing) credential validation.
// Genuine local Bot Framework Emulator testing needs TEAMS_BOT_APP_ID left
// truly blank, which is why "enabled" can't be inferred from its presence.
const teamsConfigSchema = z.object({
  TEAMS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  TEAMS_BOT_APP_ID: z.string().optional(),
  TEAMS_BOT_APP_PASSWORD: z.string().optional(),
  TEAMS_BOT_TENANT_ID: z.string().optional(),
  TEAMS_BOT_PORT: z.coerce.number().int().positive().default(3978)
})

export type CoreConfig = z.infer<typeof coreConfigSchema>
export type GeminiConfig = z.infer<typeof geminiConfigSchema>
export type WhisperConfig = z.infer<typeof whisperConfigSchema>
export type SchedulerConfig = z.infer<typeof schedulerConfigSchema>
export type TeamsConfig = z.infer<typeof teamsConfigSchema>

let cachedCoreConfig: CoreConfig | undefined
let cachedGeminiConfig: GeminiConfig | undefined
let cachedWhisperConfig: WhisperConfig | undefined
let cachedSchedulerConfig: SchedulerConfig | undefined
let cachedTeamsConfig: TeamsConfig | undefined

function reportAndExit(error: z.ZodError): never {
  const issues = error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n')
  console.error(`Invalid configuration. Check .env against .env.example:\n${issues}`)
  process.exit(1)
}

/**
 * Validates the vars M2 depends on (Claude + MCP tool bridge). Called before
 * any BrowserWindow is created so a missing/invalid var fails with a named,
 * actionable error instead of surfacing later as an opaque SDK auth failure
 * mid-conversation.
 */
export function loadCoreConfig(): CoreConfig {
  if (cachedCoreConfig) return cachedCoreConfig
  const result = coreConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedCoreConfig = result.data
  return cachedCoreConfig
}

/** Validates Gemini TTS config. Called when tts.ts is constructed. */
export function loadGeminiConfig(): GeminiConfig {
  if (cachedGeminiConfig) return cachedGeminiConfig
  const result = geminiConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedGeminiConfig = result.data
  return cachedGeminiConfig
}

/** Validates local Whisper config. Called when stt.ts is constructed. */
export function loadWhisperConfig(): WhisperConfig {
  if (cachedWhisperConfig) return cachedWhisperConfig
  const result = whisperConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedWhisperConfig = result.data
  return cachedWhisperConfig
}

/** Validates the scheduler's Python path. Called when a Python task is confirmed (scheduler.ts). */
export function loadSchedulerConfig(): SchedulerConfig {
  if (cachedSchedulerConfig) return cachedSchedulerConfig
  const result = schedulerConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedSchedulerConfig = result.data
  return cachedSchedulerConfig
}

/**
 * Validates Teams bot config. Deliberately does NOT fail-fast like the other
 * loaders -- throws a plain Error instead of calling reportAndExit, so
 * index.ts can catch it and disable the Teams server while the rest of the
 * app (voice) keeps running. Throws if TEAMS_ENABLED is not 'true', not just
 * on schema errors -- see the schema comment for why this can't be inferred
 * from TEAMS_BOT_APP_ID's presence.
 */
export function loadTeamsConfig(): TeamsConfig {
  if (cachedTeamsConfig) return cachedTeamsConfig
  const result = teamsConfigSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    throw new Error(`Teams config invalid (${issues})`)
  }
  if (!result.data.TEAMS_ENABLED) {
    throw new Error("Teams integration disabled (set TEAMS_ENABLED=true in .env to enable it)")
  }
  cachedTeamsConfig = result.data
  return cachedTeamsConfig
}
