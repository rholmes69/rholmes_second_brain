import { ipcMain, BrowserWindow } from 'electron'
import { CoreConfig } from './config'
import { SecondBrainAgent } from './second-brain-agent'
import { MemoryAgent } from './memory-agent'
import { SchedulerAgent } from './scheduler-agent'
import { createClaudeAgent } from './claude-agent'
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
 * separate from Teams' per-conversation agents. 'jarvis:converse-text' is an
 * M2 scaffold to prove this pipeline without audio in the way -- kept
 * alongside 'jarvis:converse' as a debug fallback. 'jarvis:converse' does
 * real mic input via local faster-whisper (M3) and speaks the response via
 * the Gemini TTS API (M4).
 */
export function registerIpcHandlers(
  window: BrowserWindow,
  config: CoreConfig,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  scheduler: SchedulerAgent
): void {
  const agent = createClaudeAgent(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL, secondBrain, memory, scheduler)

  async function runTurn(userText: string): Promise<string> {
    window.webContents.send('jarvis:transcript', { role: 'user', text: userText })
    window.webContents.send('jarvis:state', 'thinking')

    const responseText = await agent.converse(userText, (info) => {
      window.webContents.send('jarvis:tool-call', info)
    })

    window.webContents.send('jarvis:transcript', { role: 'assistant', text: responseText })
    return responseText
  }

  ipcMain.handle('jarvis:converse-text', async (_event, userText: string) => {
    const responseText = await runTurn(userText)
    window.webContents.send('jarvis:state', 'idle')
    return responseText
  })

  ipcMain.handle('jarvis:converse', async (_event, audio: ArrayBuffer) => {
    const transcript = await transcribeAudio(Buffer.from(audio))
    const responseText = await runTurn(transcript)

    window.webContents.send('jarvis:state', 'speaking')

    // A TTS failure shouldn't blow up an otherwise-successful exchange -- the
    // text response has already reached the renderer above; fall back to no
    // audio and log clearly here rather than rejecting the whole IPC call.
    let speechBuffer = new ArrayBuffer(0)
    try {
      const speech = await synthesizeSpeech(responseText)
      speechBuffer = speech.buffer.slice(
        speech.byteOffset,
        speech.byteOffset + speech.byteLength
      ) as ArrayBuffer
    } catch (error) {
      console.error('Text-to-speech failed:', error)
    }
    // Renderer flips state back to 'idle' once playback actually ends (see audio-playback.ts).

    return { transcript, responseText, audio: speechBuffer }
  })

  // Connecting to the MCP subprocess (in index.ts, before this function runs)
  // is async -- the renderer's talk button stays disabled until this fires,
  // so a click can't race a handler that doesn't exist yet.
  window.webContents.send('jarvis:ready')
}
