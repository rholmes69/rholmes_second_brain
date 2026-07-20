import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import { createInterface } from 'readline'
import { join } from 'path'
import { mkdtemp, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { loadWhisperConfig } from './config'

const PYTHON_PATH = join(__dirname, '../../python/.venv/Scripts/python.exe')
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

export async function transcribeAudio(audio: Buffer): Promise<string> {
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
