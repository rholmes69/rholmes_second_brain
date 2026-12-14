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
  CLAUDE_MODEL: z.string().min(1, 'CLAUDE_MODEL is required'),
  // Optional directory of SKILL.md folders JARVIS can load on demand. Kept
  // optional and deliberately NOT .refine(existsSync)'d: an unset or missing
  // path just means no skills are loaded (loadSkills degrades gracefully),
  // exactly like the optional Teams block -- voice must keep working without it.
  SKILLS_PATH: z.string().optional()
})

// LLM fallback: which reasoning engine handles conversations. 'auto'
// (default) tries Claude first and only falls back to a local Ollama model
// on a quota/billing error (HTTP 429 or 402) -- i.e. hitting a monthly
// Anthropic spend cap degrades to local instead of breaking JARVIS outright.
// 'ollama' forces local-only (skip the doomed Claude round-trip once you
// already know quota is out); 'anthropic' forces Claude-only, no fallback
// (lets quota errors surface directly instead of masking them).
const llmProviderSchema = z.object({
  LLM_PROVIDER: z.enum(['auto', 'anthropic', 'ollama']).default('auto')
})

// Local Ollama fallback target. All optional: if unset, 'auto' mode simply
// has nothing to fall back to and quota errors surface exactly as before
// this feature existed. Only validated/used at the point a fallback is
// actually attempted (llm-client.ts), matching the lazy TTS/STT pattern below.
const ollamaConfigSchema = z.object({
  OLLAMA_HOST: z.string().optional(),
  OLLAMA_MODEL: z.string().optional(),
  OLLAMA_TIMEOUT: z.coerce.number().int().positive().default(60)
})

// Which TTS backend to use. 'gemini' (default) or 'elevenlabs'. Only the
// selected provider's config is validated (loaded lazily by tts.ts), so you
// don't need keys for the one you aren't using.
const ttsProviderSchema = z.object({
  TTS_PROVIDER: z.enum(['gemini', 'elevenlabs']).default('gemini')
})

// TTS: Gemini API (simple API key, no GCP billing/service-account gate --
// the GCP project's billing account had issues, so this sidesteps it entirely).
const geminiConfigSchema = z.object({
  GEMINI_API_KEY: z.string().min(1, 'GEMINI_API_KEY is required'),
  TTS_MODEL: z.string().min(1).default('gemini-2.5-flash-preview-tts'),
  TTS_VOICE: z.string().min(1).default('Zephyr')
})

// TTS alternative: ElevenLabs (set TTS_PROVIDER=elevenlabs). Sidesteps the
// Gemini spend cap and supports instant voice cloning -- ELEVENLABS_VOICE_ID
// is the cloned/prebuilt voice. Returns MP3, which the browser and Electron
// players both decode natively, so no WAV wrapping is needed.
const elevenLabsConfigSchema = z.object({
  ELEVENLABS_API_KEY: z.string().min(1, 'ELEVENLABS_API_KEY is required'),
  ELEVENLABS_VOICE_ID: z.string().min(1, 'ELEVENLABS_VOICE_ID is required'),
  ELEVENLABS_MODEL: z.string().min(1).default('eleven_turbo_v2_5')
})

// Which STT backend to use. 'whisper' (default, local, private) or 'deepgram'
// (cloud, no local ML setup -- good for a headless host). Only the selected
// provider's config is validated, loaded lazily by stt.ts.
const sttProviderSchema = z.object({
  STT_PROVIDER: z.enum(['whisper', 'deepgram']).default('whisper')
})

// STT: local faster-whisper via a persistent Python subprocess -- no cloud
// dependency or API key at all. Used when STT_PROVIDER=whisper.
const whisperConfigSchema = z.object({
  WHISPER_MODEL: z.string().min(1).default('large-v3'),
  WHISPER_DEVICE: z.string().min(1).default('auto'),
  WHISPER_COMPUTE: z.string().min(1).default('auto'),
  WHISPER_LANGUAGE: z.string().optional()
})

// STT alternative: Deepgram cloud (set STT_PROVIDER=deepgram). Sends the audio
// clip to Deepgram's /v1/listen and reads back the transcript -- no local model
// or GPU needed, which suits a headless server.
const deepgramConfigSchema = z.object({
  DEEPGRAM_API_KEY: z.string().min(1, 'DEEPGRAM_API_KEY is required'),
  DEEPGRAM_MODEL: z.string().min(1).default('nova-2')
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

// Ticketing: connects Jack to the IT Ticketing System via its own MCP server
// -- a local Python/FastMCP stdio subprocess, same bridge pattern as the
// Obsidian vault (see mcp-client.ts's connectTicketingMcp). Entirely
// optional, like Teams: a missing/invalid value here must NOT fail-fast the
// whole app (see loadTicketingConfig).
//
// TICKETING_API_BASE_URL points at 127.0.0.1:18005 on the VM, not the
// ticketing backend directly -- the office network only permits
// PC-initiated traffic into the VM's subnet, not the reverse (verified live
// 2026-08-11: requests from the VM reached the backend and got a 200, but
// the response never routed back). An SSH reverse tunnel from Roderick's PC
// (reverse-tunnel-watchdog.ps1, in the ticketing repo's mcp-server folder)
// forwards the VM's local 18005 back to that PC's 127.0.0.1:8005, so this
// VM only ever talks to its own loopback.
const ticketingConfigSchema = z.object({
  TICKETING_MCP_SERVER_PATH: z
    .string()
    .min(1, 'TICKETING_MCP_SERVER_PATH is required')
    .refine(existsSync, 'TICKETING_MCP_SERVER_PATH does not point to an existing file'),
  TICKETING_PYTHON_PATH: z
    .string()
    .min(1, 'TICKETING_PYTHON_PATH is required')
    .refine(existsSync, 'TICKETING_PYTHON_PATH does not point to an existing file'),
  TICKETING_API_BASE_URL: z.string().min(1, 'TICKETING_API_BASE_URL is required'),
  ENTRA_TENANT_ID: z.string().min(1, 'ENTRA_TENANT_ID is required'),
  ENTRA_MCP_CLIENT_ID: z.string().min(1, 'ENTRA_MCP_CLIENT_ID is required'),
  ENTRA_MCP_CLIENT_SECRET: z.string().min(1, 'ENTRA_MCP_CLIENT_SECRET is required'),
  ENTRA_WEB_APP_CLIENT_ID: z.string().min(1, 'ENTRA_WEB_APP_CLIENT_ID is required')
})

// Remote mode (since 2026-11-04): the ticketing MCP server runs as its own
// container on VM 103 (it-ticketing-uat), streamable HTTP with a bearer key.
// Setting TICKETING_MCP_URL selects this mode and makes every field in
// ticketingConfigSchema above unnecessary (the Entra credentials live on
// that server). https is enforced so the bearer key never travels in clear
// text. See mcp-client.ts's connectTicketingMcp.
const ticketingRemoteConfigSchema = z.object({
  TICKETING_MCP_URL: z
    .string()
    .url('TICKETING_MCP_URL must be a full URL')
    .refine((value) => value.startsWith('https://'), 'TICKETING_MCP_URL must use https://'),
  TICKETING_MCP_API_KEY: z.string().min(1, 'TICKETING_MCP_API_KEY is required when TICKETING_MCP_URL is set')
})

// Email: Jack sends as ithelpdesk@deltahealthcenter.org via Microsoft
// Graph's application-only Mail.Send permission, client-credentials
// OAuth2 -- a dedicated Entra app registration, separate from the
// ticketing and Teams ones (see email-client.ts's header comment on why:
// the app is scoped, via an Exchange Application Access Policy configured
// outside this codebase, to only ever send as this one mailbox). Optional
// like ticketing/Teams -- a missing/invalid value here must not fail-fast
// the whole app.
const emailConfigSchema = z.object({
  EMAIL_TENANT_ID: z.string().min(1, 'EMAIL_TENANT_ID is required'),
  EMAIL_CLIENT_ID: z.string().min(1, 'EMAIL_CLIENT_ID is required'),
  EMAIL_CLIENT_SECRET: z.string().min(1, 'EMAIL_CLIENT_SECRET is required'),
  EMAIL_SENDER_ADDRESS: z.string().min(1, 'EMAIL_SENDER_ADDRESS is required')
})

// General-purpose email: Jack sends as jackai@deltahealthcenter.org for
// everything that isn't IT-Helpdesk-ticketing-app correspondence (that
// still goes out via emailConfigSchema/ithelpdesk@ above). Its own Entra
// app registration, same "one credential per mailbox" reasoning as
// email-client.ts's header comment -- the Exchange Application Access
// Policy scoping it to jackai@ only must be granted outside this codebase
// before this sender will actually work. Optional like every other
// integration -- a missing/invalid value here must not fail-fast the whole
// app, and simply leaves send_email unregistered (see claude-agent.ts).
const generalEmailConfigSchema = z.object({
  GENERAL_EMAIL_TENANT_ID: z.string().min(1, 'GENERAL_EMAIL_TENANT_ID is required'),
  GENERAL_EMAIL_CLIENT_ID: z.string().min(1, 'GENERAL_EMAIL_CLIENT_ID is required'),
  GENERAL_EMAIL_CLIENT_SECRET: z.string().min(1, 'GENERAL_EMAIL_CLIENT_SECRET is required'),
  GENERAL_EMAIL_SENDER_ADDRESS: z.string().min(1, 'GENERAL_EMAIL_SENDER_ADDRESS is required')
})

// License audit: finds Microsoft 365 Business Basic license holders with no
// recent sign-in activity (m365-license-audit.ts). A separate, dedicated
// Entra app registration from the email sender (Graph permissions:
// User.Read.All + AuditLog.Read.All -- read-only directory data, a smaller
// blast radius than Mail.Send's "send as anyone" risk, but still its own
// credential rather than folded into another integration's identity).
// Report-only capability -- see m365-license-audit.ts's header comment.
const licenseAuditConfigSchema = z.object({
  LICENSE_AUDIT_TENANT_ID: z.string().min(1, 'LICENSE_AUDIT_TENANT_ID is required'),
  LICENSE_AUDIT_CLIENT_ID: z.string().min(1, 'LICENSE_AUDIT_CLIENT_ID is required'),
  LICENSE_AUDIT_CLIENT_SECRET: z.string().min(1, 'LICENSE_AUDIT_CLIENT_SECRET is required')
})

// Calendar: reads rholmes@deltahealthcenter.org's Outlook calendar via
// Microsoft Graph's Calendars.Read application permission. Separate,
// dedicated Entra app registration from every other Graph integration
// (email, license audit), scoped via an Exchange Application Access
// Policy to this one mailbox only. Read-only.
const calendarConfigSchema = z.object({
  CALENDAR_TENANT_ID: z.string().min(1, 'CALENDAR_TENANT_ID is required'),
  CALENDAR_CLIENT_ID: z.string().min(1, 'CALENDAR_CLIENT_ID is required'),
  CALENDAR_CLIENT_SECRET: z.string().min(1, 'CALENDAR_CLIENT_SECRET is required'),
  CALENDAR_MAILBOX: z.string().min(1, 'CALENDAR_MAILBOX is required')
})

export type CoreConfig = z.infer<typeof coreConfigSchema>
export type LlmProvider = z.infer<typeof llmProviderSchema>['LLM_PROVIDER']
export type OllamaConfig = z.infer<typeof ollamaConfigSchema>
export type TtsProvider = z.infer<typeof ttsProviderSchema>['TTS_PROVIDER']
export type GeminiConfig = z.infer<typeof geminiConfigSchema>
export type ElevenLabsConfig = z.infer<typeof elevenLabsConfigSchema>
export type SttProvider = z.infer<typeof sttProviderSchema>['STT_PROVIDER']
export type WhisperConfig = z.infer<typeof whisperConfigSchema>
export type DeepgramConfig = z.infer<typeof deepgramConfigSchema>
export type SchedulerConfig = z.infer<typeof schedulerConfigSchema>
export type TicketingConfig =
  | ({ mode: 'http' } & z.infer<typeof ticketingRemoteConfigSchema>)
  | ({ mode: 'stdio' } & z.infer<typeof ticketingConfigSchema>)
export type TeamsConfig = z.infer<typeof teamsConfigSchema>
export type EmailConfig = z.infer<typeof emailConfigSchema>
export type GeneralEmailConfig = z.infer<typeof generalEmailConfigSchema>
export type LicenseAuditConfig = z.infer<typeof licenseAuditConfigSchema>
export type CalendarConfig = z.infer<typeof calendarConfigSchema>

let cachedCoreConfig: CoreConfig | undefined
let cachedOllamaConfig: OllamaConfig | undefined
let cachedGeminiConfig: GeminiConfig | undefined
let cachedElevenLabsConfig: ElevenLabsConfig | undefined
let cachedWhisperConfig: WhisperConfig | undefined
let cachedDeepgramConfig: DeepgramConfig | undefined
let cachedSchedulerConfig: SchedulerConfig | undefined
let cachedTicketingConfig: TicketingConfig | undefined
let cachedTeamsConfig: TeamsConfig | undefined
let cachedEmailConfig: EmailConfig | undefined
let cachedGeneralEmailConfig: GeneralEmailConfig | undefined
let cachedLicenseAuditConfig: LicenseAuditConfig | undefined
let cachedCalendarConfig: CalendarConfig | undefined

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

/** Returns the selected LLM fallback policy ('auto' by default). */
export function loadLlmProvider(): LlmProvider {
  const result = llmProviderSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  return result.data.LLM_PROVIDER
}

/** Loads the local Ollama fallback target. Called by llm-client.ts only when a fallback is actually attempted. */
export function loadOllamaConfig(): OllamaConfig {
  if (cachedOllamaConfig) return cachedOllamaConfig
  const result = ollamaConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedOllamaConfig = result.data
  return cachedOllamaConfig
}

/** Returns the selected TTS backend ('gemini' by default). */
export function loadTtsProvider(): TtsProvider {
  const result = ttsProviderSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  return result.data.TTS_PROVIDER
}

/** Validates Gemini TTS config. Called by tts.ts when TTS_PROVIDER=gemini. */
export function loadGeminiConfig(): GeminiConfig {
  if (cachedGeminiConfig) return cachedGeminiConfig
  const result = geminiConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedGeminiConfig = result.data
  return cachedGeminiConfig
}

/** Validates ElevenLabs TTS config. Called by tts.ts when TTS_PROVIDER=elevenlabs. */
export function loadElevenLabsConfig(): ElevenLabsConfig {
  if (cachedElevenLabsConfig) return cachedElevenLabsConfig
  const result = elevenLabsConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedElevenLabsConfig = result.data
  return cachedElevenLabsConfig
}

/** Returns the selected STT backend ('whisper' by default). */
export function loadSttProvider(): SttProvider {
  const result = sttProviderSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  return result.data.STT_PROVIDER
}

/** Validates local Whisper config. Called by stt.ts when STT_PROVIDER=whisper. */
export function loadWhisperConfig(): WhisperConfig {
  if (cachedWhisperConfig) return cachedWhisperConfig
  const result = whisperConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedWhisperConfig = result.data
  return cachedWhisperConfig
}

/** Validates Deepgram STT config. Called by stt.ts when STT_PROVIDER=deepgram. */
export function loadDeepgramConfig(): DeepgramConfig {
  if (cachedDeepgramConfig) return cachedDeepgramConfig
  const result = deepgramConfigSchema.safeParse(process.env)
  if (!result.success) reportAndExit(result.error)
  cachedDeepgramConfig = result.data
  return cachedDeepgramConfig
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

/**
 * Validates ticketing MCP config. Deliberately does NOT fail-fast like the
 * core config -- throws a plain Error instead of calling reportAndExit, so
 * the composition root can catch it and skip the ticketing subagent while
 * the rest of Jack (vault/memory/scheduler, voice, Teams) keeps running.
 * Mirrors loadTeamsConfig's graceful-degradation shape exactly. All fields
 * are required (no explicit ENABLED switch, unlike Teams) -- absence of any
 * one of them just means the feature is off, same as SKILLS_PATH being unset.
 */
export function loadTicketingConfig(): TicketingConfig {
  if (cachedTicketingConfig) return cachedTicketingConfig
  const remote = Boolean(process.env.TICKETING_MCP_URL)
  const result = remote ? ticketingRemoteConfigSchema.safeParse(process.env) : ticketingConfigSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    throw new Error(`Ticketing config invalid or incomplete (${issues})`)
  }
  cachedTicketingConfig = { mode: remote ? 'http' : 'stdio', ...result.data } as TicketingConfig
  return cachedTicketingConfig
}

/**
 * Validates email-sending config. Same graceful-degradation shape as
 * loadTicketingConfig -- throws instead of failing fast, so the composition
 * root can skip wiring up send_email while the rest of Jack keeps running.
 */
export function loadEmailConfig(): EmailConfig {
  if (cachedEmailConfig) return cachedEmailConfig
  const result = emailConfigSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    throw new Error(`Email config invalid or incomplete (${issues})`)
  }
  cachedEmailConfig = result.data
  return cachedEmailConfig
}

/**
 * Validates general-purpose (jackai@) email config. Same graceful-
 * degradation shape as loadEmailConfig -- throws instead of failing fast,
 * so the composition root can skip wiring up send_email while ithelpdesk@
 * sending (and everything else) keeps working.
 */
export function loadGeneralEmailConfig(): GeneralEmailConfig {
  if (cachedGeneralEmailConfig) return cachedGeneralEmailConfig
  const result = generalEmailConfigSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    throw new Error(`General email config invalid or incomplete (${issues})`)
  }
  cachedGeneralEmailConfig = result.data
  return cachedGeneralEmailConfig
}

/**
 * Validates license-audit config. Same graceful-degradation shape as
 * loadEmailConfig/loadTicketingConfig -- throws instead of failing fast, so
 * the composition root can skip wiring up find_unused_licenses while the
 * rest of Jack keeps running.
 */
export function loadLicenseAuditConfig(): LicenseAuditConfig {
  if (cachedLicenseAuditConfig) return cachedLicenseAuditConfig
  const result = licenseAuditConfigSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    throw new Error(`License audit config invalid or incomplete (${issues})`)
  }
  cachedLicenseAuditConfig = result.data
  return cachedLicenseAuditConfig
}

/**
 * Validates calendar-read config. Same graceful-degradation shape as
 * loadLicenseAuditConfig/loadEmailConfig -- throws instead of failing
 * fast, so the composition root can skip wiring up calendar reading while
 * the rest of Jack keeps running.
 */
export function loadCalendarConfig(): CalendarConfig {
  if (cachedCalendarConfig) return cachedCalendarConfig
  const result = calendarConfigSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    throw new Error(`Calendar config invalid or incomplete (${issues})`)
  }
  cachedCalendarConfig = result.data
  return cachedCalendarConfig
}
