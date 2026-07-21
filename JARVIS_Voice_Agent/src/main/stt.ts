import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import { createInterface } from 'readline'
import { join } from 'path'
import { mkdtemp, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { loadWhisperConfig, loadDeepgramConfig, loadSttProvider } from './config'

// venv layout differs by platform: Scripts/python.exe on Windows, bin/python on
// POSIX. The original hardcoded Windows path broke any non-Windows host.
const PYTHON_PATH = join(
  __dirname,
  '../../python/.venv',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
)
const SERVER_SCRIPT = join(__dirname, '../../python/whisper_server.py')

let proc: ChildProcessWithoutNullStreams | undefined
let readyPromise: Promise<void> | undefined
const pending: Array<(line: string) => void> = []

/**
 * Spawns whisper_server.py once and keeps it alive for the app's lifetime --
 * loading large-v3 takes real time, so a fresh process per utterance would
 * make every turn slow. Requests are handled strictly one at a time, which
 * matches the push-to-talk UI (one utterance in flight at a time).
 */
function ensureServer(): Promise<void> {
  if (proc && readyPromise) return readyPromise

  const config = loadWhisperConfig()
  proc = spawn(PYTHON_PATH, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      WHISPER_MODEL: config.WHISPER_MODEL,
      WHISPER_DEVICE: config.WHISPER_DEVICE,
      WHISPER_COMPUTE: config.WHISPER_COMPUTE,
      WHISPER_LANGUAGE: config.WHISPER_LANGUAGE ?? ''
    }
  })

  createInterface({ input: proc.stdout }).on('line', (line) => {
    pending.shift()?.(line)
  })
  proc.stderr.on('data', (data) => console.error('[whisper]', data.toString()))

  readyPromise = new Promise((resolve) => {
    pending.push(() => resolve()) // whisper_server.py's first line is {"ready": true}
  })
  return readyPromise
}

async function transcribeWithWhisper(audio: Buffer): Promise<string> {
  await ensureServer()

  const dir = await mkdtemp(join(tmpdir(), 'jarvis-audio-'))
  const audioPath = join(dir, 'clip.webm')
  await writeFile(audioPath, audio)

  try {
    const response = await new Promise<string>((resolve) => {
      pending.push(resolve)
      proc!.stdin.write(JSON.stringify({ audio_path: audioPath }) + '\n')
    })

    const parsed = JSON.parse(response) as { transcript?: string; error?: string }
    if (parsed.error) throw new Error(`Whisper transcription failed: ${parsed.error}`)
    return parsed.transcript ?? ''
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Deepgram cloud STT: POST the raw audio bytes to /v1/listen and read back the
 * transcript. Content-Type is passed straight through (Deepgram sniffs the
 * container), so browser webm/opus and mp3 both work. Uses the global fetch --
 * no SDK dependency.
 */
async function transcribeWithDeepgram(audio: Buffer, mimeType?: string): Promise<string> {
  const config = loadDeepgramConfig()
  const url = `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(config.DEEPGRAM_MODEL)}&smart_format=true&punctuate=true`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Token ${config.DEEPGRAM_API_KEY}`,
      'Content-Type': mimeType || 'audio/webm'
    },
    body: new Uint8Array(audio)
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`Deepgram transcription failed: ${response.status} ${detail}`)
  }

  const data = (await response.json()) as {
    results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> }
  }
  return data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? ''
}

/** Transcribes a spoken audio clip via the configured STT provider. */
export async function transcribeAudio(audio: Buffer, mimeType?: string): Promise<string> {
  return loadSttProvider() === 'deepgram'
    ? transcribeWithDeepgram(audio, mimeType)
    : transcribeWithWhisper(audio)
}
