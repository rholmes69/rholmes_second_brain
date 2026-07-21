import express from 'express'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'
import { createClaudeAgent } from './claude-agent'
import { synthesizeSpeech } from './tts'
import { transcribeAudio } from './stt'
import { extractText } from './document-extract'
import type { CoreConfig } from './config'
import type { SecondBrainAgent } from './second-brain-agent'
import type { MemoryAgent } from './memory-agent'
import type { SchedulerAgent } from './scheduler-agent'

export interface WebServerOptions {
  config: CoreConfig
  secondBrain: SecondBrainAgent
  memory: MemoryAgent
  scheduler: SchedulerAgent
  host?: string
  port?: number
}

/**
 * Browser front-end for JARVIS, an alternative to the Electron HUD. The key
 * difference is *where the audio plays*: the Electron renderer plays TTS on
 * the machine running the app, whereas here the audio is shipped to the
 * browser and played on the client's own speakers. That makes remote use
 * (e.g. over an SSH tunnel) trivial -- no PulseAudio bridge required.
 *
 * It reuses the exact same agent pipeline as the voice/Teams channels: a
 * single orchestrator ClaudeAgent over the shared secondBrain/memory/scheduler
 * singletons. Live turn events (state changes, transcript entries, nested
 * subagent tool calls) are pushed to the browser over Server-Sent Events,
 * mirroring how ipc-handlers.ts forwards them to the Electron HUD over IPC.
 */
export function startWebServer(opts: WebServerOptions): Server {
  const { config, secondBrain, memory, scheduler } = opts
  const host = opts.host ?? process.env.WEB_HOST ?? '127.0.0.1'
  const port = Number(opts.port ?? process.env.WEB_PORT ?? 8080)

  // One orchestrator for the web channel (mirrors the single ongoing voice
  // conversation in ipc-handlers.ts). Single-flight: the HUD runs one turn at
  // a time, so a shared onToolCall is safe -- same assumption as claude-agent.ts.
  const agent = createClaudeAgent(
    config.ANTHROPIC_API_KEY,
    config.CLAUDE_MODEL,
    secondBrain,
    memory,
    scheduler
  )

  // SSE fan-out. The browser subscribes to /api/events and receives live
  // updates as a turn runs. setMaxListeners(0) because a page reload adds a
  // fresh listener and we don't want the Node warning.
  const bus = new EventEmitter()
  bus.setMaxListeners(0)
  const emit = (type: string, data: unknown): void => {
    bus.emit('sse', { type, data })
  }

  async function runTurn(userText: string): Promise<string> {
    emit('transcript', { role: 'user', text: userText })
    emit('state', 'thinking')
    const responseText = await agent.converse(userText, (info) => emit('toolcall', info))
    emit('transcript', { role: 'assistant', text: responseText })
    return responseText
  }

  // Synthesize the reply to a base64 WAV. A TTS failure must not fail the turn
  // -- the text reply already reached the browser -- so fall back to '' (no
  // audio) and log clearly, mirroring ipc-handlers.ts's synthesizeToArrayBuffer.
  async function synthesizeBase64(responseText: string): Promise<string> {
    try {
      const wav = await synthesizeSpeech(responseText)
      return wav.toString('base64')
    } catch (error) {
      console.error('Text-to-speech failed:', error)
      return ''
    }
  }

  // Append `body` to a vault note as a new timestamped section, creating the
  // note (with an H1 title) if it doesn't exist yet. Used by both the pasted-
  // note and document-import paths so every addition is dated and nothing is
  // ever overwritten. Direct MCP writes (no LLM) -- deterministic and free.
  async function appendTimestampedSection(
    notePath: string,
    title: string,
    body: string,
    sourceLabel: string,
    clientStamp?: string
  ): Promise<void> {
    // Prefer the browser-supplied local timestamp; fall back to server UTC (the
    // box's clock) if the client didn't send one (e.g. a raw API call).
    const stamp = clientStamp?.trim() || new Date().toISOString().replace('T', ' ').replace(/\..+$/, '') + ' UTC'
    const heading = sourceLabel ? `## ${stamp} — ${sourceLabel}` : `## ${stamp}`
    const section = `${heading}\n\n${body.trim()}\n`

    let exists = true
    try {
      await secondBrain.readNote(notePath)
    } catch {
      exists = false // read_note throws when the file doesn't exist yet
    }

    if (exists) {
      await secondBrain.appendNote(notePath, `\n---\n\n${section}`)
    } else {
      await secondBrain.writeNote(notePath, `# ${title}\n\n${section}`)
    }
  }

  const app = express()
  app.use(express.json({ limit: '2mb' }))
  app.use(express.static(join(__dirname, '../../web')))

  // Live event stream: state / transcript / toolcall frames as a turn runs.
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    })
    res.write('retry: 2000\n\n')
    res.write('event: state\ndata: "idle"\n\n') // sync a freshly-loaded page

    const listener = (frame: { type: string; data: unknown }): void => {
      res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame.data)}\n\n`)
    }
    bus.on('sse', listener)

    // Comment heartbeat keeps idle connections (and SSH-tunnelled ones) alive.
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000)
    req.on('close', () => {
      clearInterval(heartbeat)
      bus.off('sse', listener)
    })
  })

  // Text turn: run the pipeline and return the reply text plus synthesized
  // speech (base64 WAV) for the browser to play locally.
  app.post('/api/converse-text', async (req, res) => {
    const text = String(req.body?.text ?? '').trim()
    if (!text) {
      res.status(400).json({ error: 'empty text' })
      return
    }
    try {
      const responseText = await runTurn(text)
      emit('state', 'speaking')
      const audio = await synthesizeBase64(responseText)
      res.json({ responseText, audio })
    } catch (error) {
      console.error('converse-text failed:', error)
      emit('state', 'idle')
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
    }
  })

  // Capture a pasted note straight into the vault as a new timestamped section
  // (creating the note if needed, appending otherwise). A deterministic save,
  // not a dialogue -- written directly, no LLM and no TTS.
  app.post('/api/note', async (req, res) => {
    const text = String(req.body?.text ?? '').trim()
    const target = (String(req.body?.target ?? '').trim() || 'LLM Wiki').replace(/\.md$/i, '')
    if (!text) {
      res.status(400).json({ error: 'empty note' })
      return
    }
    try {
      emit('state', 'thinking')
      const notePath = `${target}.md`
      await appendTimestampedSection(notePath, target, text, 'pasted note', String(req.body?.timestamp ?? ''))
      const message = `Saved to ${notePath}`
      emit('transcript', { role: 'assistant', text: message })
      emit('state', 'idle')
      res.json({ ok: true, message, notePath })
    } catch (error) {
      console.error('note save failed:', error)
      emit('state', 'idle')
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
    }
  })

  // Import a document (PDF / Word / Excel / PowerPoint / ...) into the vault.
  // The browser POSTs the raw file bytes with X-Filename (and optional X-Target
  // folder) headers. We extract its text and write a titled Markdown note
  // directly (no LLM in the loop -- extracted text can be large). write_note
  // creates parent folders, so a target like "Inbox" just works.
  app.post('/api/document', express.raw({ type: () => true, limit: '50mb' }), async (req, res) => {
    const data = req.body as Buffer
    if (!Buffer.isBuffer(data) || data.length === 0) {
      res.status(400).json({ error: 'no file received' })
      return
    }
    const rawName = req.headers['x-filename']
    const filename = ((rawName ? decodeURIComponent(String(rawName)) : '') || 'document').trim()
    const folder = (String(req.headers['x-target'] ?? '').trim() || 'Inbox').replace(/^\/+|\/+$/g, '')
    const clientStamp = req.headers['x-timestamp'] ? decodeURIComponent(String(req.headers['x-timestamp'])) : ''
    try {
      emit('state', 'thinking')
      const text = await extractText(data, filename)
      if (!text.trim()) throw new Error('No extractable text found in the document.')

      // Note title/path from the filename, minus extension, with vault-unsafe
      // characters flattened to spaces.
      const base =
        filename.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() ||
        'Imported document'
      const notePath = `${folder}/${base}.md`
      // Append a timestamped section (create-if-missing). Re-importing the same
      // filename adds a new dated version instead of overwriting the old one.
      await appendTimestampedSection(notePath, base, text, `imported from \`${filename}\``, clientStamp)
      emit('transcript', {
        role: 'assistant',
        text: `Imported "${filename}" → ${notePath} (${text.length.toLocaleString()} chars)`
      })
      emit('state', 'idle')
      res.json({ ok: true, notePath, filename, chars: text.length })
    } catch (error) {
      console.error('document import failed:', error)
      emit('state', 'idle')
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
    }
  })

  // Voice turn (push-to-talk): the browser records a clip and POSTs the raw
  // audio bytes here. We transcribe it (STT), run the same pipeline as the
  // text path, and return the transcript + reply + synthesized speech.
  // express.raw buffers the binary body for this route only (the global
  // express.json above ignores non-JSON content types and leaves the stream
  // intact for this middleware to read).
  app.post('/api/converse', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
    const audio = req.body as Buffer
    if (!Buffer.isBuffer(audio) || audio.length === 0) {
      res.status(400).json({ error: 'no audio' })
      return
    }
    try {
      emit('state', 'thinking') // transcribing
      const transcript = await transcribeAudio(audio, req.headers['content-type'])
      if (!transcript.trim()) {
        // Nothing intelligible (e.g. silence / accidental tap) -- don't burn a
        // Claude turn; just reset the HUD.
        emit('state', 'idle')
        res.json({ transcript: '', responseText: '', audio: '' })
        return
      }
      const responseText = await runTurn(transcript)
      emit('state', 'speaking')
      const speech = await synthesizeBase64(responseText)
      res.json({ transcript, responseText, audio: speech })
    } catch (error) {
      console.error('converse (voice) failed:', error)
      emit('state', 'idle')
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
    }
  })

  const server = app.listen(port, host, () => {
    console.log(`JARVIS web UI listening on http://${host}:${port}`)
  })
  return server
}
