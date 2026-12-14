import { GoogleGenAI, Modality } from '@google/genai'
import { loadGeminiConfig, loadElevenLabsConfig, loadTtsProvider } from './config'

let client: GoogleGenAI | undefined

function getClient(apiKey: string): GoogleGenAI {
  if (!client) client = new GoogleGenAI({ apiKey })
  return client
}

/** Gemini TTS returns raw 16-bit PCM at 24kHz mono -- wrap it in a WAV header so it's playable. */
function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  const header = Buffer.alloc(44)

  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)

  return Buffer.concat([header, pcm])
}

/** Gemini TTS: returns raw PCM wrapped in a WAV header (no GCP billing/service account needed). */
async function synthesizeWithGemini(text: string): Promise<Buffer> {
  const config = loadGeminiConfig()
  const response = await getClient(config.GEMINI_API_KEY).models.generateContent({
    model: config.TTS_MODEL,
    contents: [{ parts: [{ text }] }],
    config: {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: config.TTS_VOICE } }
      }
    }
  })

  const base64Audio = response.data
  if (!base64Audio) throw new Error('Gemini TTS returned no audio content')
  return pcmToWav(Buffer.from(base64Audio, 'base64'))
}

/**
 * ElevenLabs TTS: returns MP3 bytes directly (both the browser and Electron
 * players decode MP3 natively, so no WAV wrapping is needed). Uses the global
 * fetch -- no SDK dependency.
 */
async function synthesizeWithElevenLabs(text: string): Promise<Buffer> {
  const config = loadElevenLabsConfig()
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${config.ELEVENLABS_VOICE_ID}?output_format=mp3_44100_128`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'xi-api-key': config.ELEVENLABS_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg'
    },
    body: JSON.stringify({ text, model_id: config.ELEVENLABS_MODEL })
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`ElevenLabs TTS failed: ${response.status} ${detail}`)
  }
  return Buffer.from(await response.arrayBuffer())
}

/** Synthesizes speech for the final response text via the configured TTS provider. */
export async function synthesizeSpeech(text: string): Promise<Buffer> {
  return loadTtsProvider() === 'elevenlabs'
    ? synthesizeWithElevenLabs(text)
    : synthesizeWithGemini(text)
}
