import { ipcMain, BrowserWindow } from 'electron'
import { CoreConfig } from './config'
import { SecondBrainAgent } from './second-brain-agent'
import { MemoryAgent } from './memory-agent'
import { SchedulerAgent } from './scheduler-agent'
import { TicketingAgent } from './ticketing-agent'
import { EmailClient } from './email-client'
import { LicenseAuditor } from './m365-license-audit'
import { CalendarClient } from './outlook-calendar'
import { createClaudeAgent } from './claude-agent'
import { Skill } from './skills'
import { transcribeAudio } from './stt'
import { synthesizeSpeech } from './tts'

/**
 * Wires the four-agent pipeline to IPC for the voice channel: JARVIS
 * (claude-agent.ts) delegates to three subagents -- the Second Brain
 * subagent (second-brain-agent.ts) via consult_second_brain, the Memory
 * subagent (memory-agent.ts) via consult_memory, and the Scheduler subagent
 * (scheduler-agent.ts) via consult_scheduler -- rather than holding the
 * vault's MCP tools, the memory tools, or the scheduler tools itself.
 * secondBrain/memory/scheduler are constructed once in index.ts and shared
 * with the Teams channel too (see teams-conversations.ts); this function
 * builds its own single ClaudeAgent for the one ongoing voice conversation,
 * separate from Teams' per-conversation agents. 'jarvis:converse-text' takes
 * typed text instead of mic input but otherwise runs the full pipeline,
 * including speaking the reply via Gemini TTS -- handy for driving JARVIS
 * without a mic (e.g. over a remote display). 'jarvis:converse' does real mic
 * input via local faster-whisper (M3) and speaks the response via the Gemini
 * TTS API (M4).
 */
export function registerIpcHandlers(
  window: BrowserWindow,
  config: CoreConfig,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  scheduler: SchedulerAgent,
  skills: Skill[],
  ticketing?: TicketingAgent,
  helpdeskEmail?: EmailClient,
  generalEmail?: EmailClient,
  licenseAudit?: LicenseAuditor,
  calendar?: CalendarClient
): void {
  const agent = createClaudeAgent(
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

  async function runTurn(userText: string): Promise<string> {
    window.webContents.send('jarvis:transcript', { role: 'user', text: userText })
    window.webContents.send('jarvis:state', 'thinking')

    const responseText = await agent.converse(userText, (info) => {
      window.webContents.send('jarvis:tool-call', info)
    })

    window.webContents.send('jarvis:transcript', { role: 'assistant', text: responseText })
    return responseText
  }

  // Synthesize the reply to a playable WAV ArrayBuffer. A TTS failure must not
  // blow up an otherwise-successful exchange -- the text response has already
  // reached the renderer -- so fall back to an empty buffer (no audio) and log
  // clearly rather than rejecting the IPC call. Shared by both the voice path
  // and the text path so typing into the HUD speaks the reply too.
  async function synthesizeToArrayBuffer(responseText: string): Promise<ArrayBuffer> {
    try {
      const speech = await synthesizeSpeech(responseText)
      return speech.buffer.slice(
        speech.byteOffset,
        speech.byteOffset + speech.byteLength
      ) as ArrayBuffer
    } catch (error) {
      console.error('Text-to-speech failed:', error)
      return new ArrayBuffer(0)
    }
  }

  ipcMain.handle('jarvis:converse-text', async (_event, userText: string) => {
    const responseText = await runTurn(userText)
    window.webContents.send('jarvis:state', 'speaking')
    const audio = await synthesizeToArrayBuffer(responseText)
    // Renderer flips state back to 'idle' once playback actually ends (see audio-playback.ts).
    return { responseText, audio }
  })

  ipcMain.handle('jarvis:converse', async (_event, audio: ArrayBuffer) => {
    const transcript = await transcribeAudio(Buffer.from(audio))
    const responseText = await runTurn(transcript)
    window.webContents.send('jarvis:state', 'speaking')
    const speechBuffer = await synthesizeToArrayBuffer(responseText)
    // Renderer flips state back to 'idle' once playback actually ends (see audio-playback.ts).
    return { transcript, responseText, audio: speechBuffer }
  })

  // Connecting to the MCP subprocess (in index.ts, before this function runs)
  // is async -- the renderer's talk button stays disabled until this fires,
  // so a click can't race a handler that doesn't exist yet.
  window.webContents.send('jarvis:ready')
}
