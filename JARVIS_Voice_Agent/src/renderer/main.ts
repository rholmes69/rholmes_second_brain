import './types'
import { Visualizer } from './visualizer'
import { Transcript } from './transcript'
import { AudioCapture } from './audio-capture'
import { AudioPlayback } from './audio-playback'

const ring = document.getElementById('state-ring')!
const label = document.getElementById('state-label')!
const canvas = document.getElementById('waveform') as HTMLCanvasElement
const transcriptEl = document.getElementById('transcript')!

const visualizer = new Visualizer(ring, label, canvas)
const transcript = new Transcript(transcriptEl)

visualizer.setState('idle')

window.jarvis.onState((state) => visualizer.setState(state))
window.jarvis.onTranscriptEntry((entry) => transcript.addEntry(entry))
window.jarvis.onToolCall((info) => transcript.addToolCall(info))
window.jarvis.onReady(() => {
  talkButton.disabled = false
  talkButton.textContent = 'Hold to Talk'
})

// Text input stands in for the mic until M3. It runs the full pipeline,
// including speaking the reply -- so it plays the returned audio through the
// same AudioPlayback/visualizer path the push-to-talk flow uses below.
const textForm = document.getElementById('text-input-form') as HTMLFormElement
const textInput = document.getElementById('text-input') as HTMLInputElement

textForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const text = textInput.value.trim()
  if (!text) return
  textInput.value = ''
  textInput.disabled = true

  window.jarvis
    .converseText(text)
    .then(async (result) => {
      if (result.audio.byteLength > 0) {
        visualizer.attachAnalyser(playback.getAnalyser())
        await playback.play(result.audio, () => {
          visualizer.attachAnalyser(undefined)
          visualizer.setState('idle')
        })
      } else {
        console.warn('jarvis:converse-text returned no audio -- TTS likely failed; see main-process console.')
        visualizer.setState('idle')
      }
    })
    .catch((error) => {
      console.error('jarvis:converse-text failed:', error)
      visualizer.setState('idle')
    })
    .finally(() => {
      textInput.disabled = false
      textInput.focus()
    })
})

// Push-to-talk mic input.
const talkButton = document.getElementById('talk-button') as HTMLButtonElement
const capture = new AudioCapture()
const playback = new AudioPlayback()
let recording = false
// Tracks the in-flight capture.start() call -- getUserMedia is async, so a
// fast click can fire mouseup before it resolves. endRecording() awaits this
// before calling stop(), instead of racing it.
let startPromise: Promise<void> = Promise.resolve()

async function beginRecording(): Promise<void> {
  if (recording) return
  recording = true
  talkButton.classList.add('recording')
  visualizer.setState('listening')

  startPromise = (async () => {
    // Resume synchronously off this real user gesture -- belt-and-suspenders
    // alongside AudioPlayback.play()'s own resume() call.
    await playback.resume()
    await capture.start()
    visualizer.attachAnalyser(capture.getAnalyser())
  })()

  try {
    await startPromise
  } catch (error) {
    console.error('Microphone access failed:', error)
    recording = false
    talkButton.classList.remove('recording')
    visualizer.setState('idle')
  }
}

async function endRecording(): Promise<void> {
  if (!recording) return
  recording = false
  talkButton.classList.remove('recording')

  try {
    await startPromise // make sure capture.start() actually finished before stopping
  } catch {
    return // beginRecording's own catch already reset state
  }

  const audio = await capture.stop()
  visualizer.attachAnalyser(undefined)

  try {
    const result = await window.jarvis.converse(audio)

    if (result.audio.byteLength > 0) {
      visualizer.attachAnalyser(playback.getAnalyser())
      await playback.play(result.audio, () => {
        visualizer.attachAnalyser(undefined)
        visualizer.setState('idle')
      })
    } else {
      console.warn('jarvis:converse returned no audio -- TTS likely failed; see main-process console.')
      visualizer.setState('idle')
    }
  } catch (error) {
    console.error('jarvis:converse failed:', error)
    visualizer.setState('idle')
  }
}

talkButton.addEventListener('mousedown', beginRecording)
talkButton.addEventListener('mouseup', endRecording)
talkButton.addEventListener('mouseleave', endRecording)
talkButton.addEventListener('touchstart', (event) => {
  event.preventDefault()
  beginRecording()
})
talkButton.addEventListener('touchend', (event) => {
  event.preventDefault()
  endRecording()
})
