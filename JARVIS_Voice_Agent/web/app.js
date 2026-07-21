// JARVIS web front-end. Talks to the Node backend (web-server.ts) over three
// channels: an SSE stream (/api/events) for live state/transcript/tool-call
// updates, POST /api/converse-text (typed query), and POST /api/converse (a
// recorded voice clip). TTS audio is decoded and played *here in the browser*
// on the client's own speakers -- the whole reason the web UI makes remote
// audio (and now remote voice) work without any server-side audio device.

const ring = document.getElementById('state-ring')
const stateLabel = document.getElementById('state-label')
const transcript = document.getElementById('transcript')
const form = document.getElementById('text-input-form')
const input = document.getElementById('text-input')
const sendButton = document.getElementById('send-button')
const talkButton = document.getElementById('talk-button')
const conn = document.getElementById('conn')
const noteText = document.getElementById('note-text')
const noteTarget = document.getElementById('note-target')
const noteSave = document.getElementById('note-save')
const noteStatus = document.getElementById('note-status')
const docDrop = document.getElementById('doc-drop')
const docDropLabel = document.getElementById('doc-drop-label')
const docFile = document.getElementById('doc-file')
const docTarget = document.getElementById('doc-target')
const docUploadBtn = document.getElementById('doc-upload-btn')
const docStatus = document.getElementById('doc-status')

// AudioContext is created lazily on the first user gesture so the browser's
// autoplay policy lets it produce sound.
let audioCtx = null
function getAudioContext() {
  if (!audioCtx) audioCtx = new AudioContext()
  return audioCtx
}

// Single-flight: one turn (text or voice) at a time, matching the backend's
// shared-agent assumption.
let busy = false

// A timestamp in the viewer's own local timezone (e.g. "2026-07-21 12:55:45 EDT"),
// sent with saves so vault entries are dated in local time, not the server's UTC.
function localStamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  let tz = ''
  try {
    tz =
      new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
        .formatToParts(d)
        .find((p) => p.type === 'timeZoneName')?.value || ''
  } catch {
    tz = ''
  }
  return `${date} ${time} ${tz}`.trim()
}

function setState(state) {
  ring.dataset.state = state
  stateLabel.textContent = state.toUpperCase()
}

function addEntry(role, text) {
  const el = document.createElement('div')
  el.className = `entry ${role}`
  el.textContent = text
  transcript.appendChild(el)
  transcript.scrollTop = transcript.scrollHeight
}

function addToolCall(info) {
  const el = document.createElement('div')
  el.className = 'entry tool'
  let args = ''
  try {
    args = JSON.stringify(info.input)
  } catch {
    args = String(info.input)
  }
  el.textContent = `⚙ ${info.name}(${args})`
  transcript.appendChild(el)
  transcript.scrollTop = transcript.scrollHeight
}

function lockUI(locked) {
  busy = locked
  input.disabled = locked
  sendButton.disabled = locked
  talkButton.disabled = locked
  noteSave.disabled = locked
  docUploadBtn.disabled = locked || docFile.files.length === 0
}

// --- Live event stream (SSE) --------------------------------------------------

function connectEvents() {
  const source = new EventSource('/api/events')

  source.addEventListener('open', () => {
    conn.dataset.connected = 'true'
    if (!busy) lockUI(false)
  })

  source.addEventListener('state', (e) => setState(JSON.parse(e.data)))
  source.addEventListener('transcript', (e) => {
    const entry = JSON.parse(e.data)
    addEntry(entry.role, entry.text)
  })
  source.addEventListener('toolcall', (e) => addToolCall(JSON.parse(e.data)))

  source.addEventListener('error', () => {
    conn.dataset.connected = 'false' // EventSource auto-reconnects
  })
}

// --- Audio playback -----------------------------------------------------------

function base64ToArrayBuffer(b64) {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

async function playAudio(base64Audio) {
  const ctx = getAudioContext()
  if (ctx.state === 'suspended') await ctx.resume()

  const decoded = await ctx.decodeAudioData(base64ToArrayBuffer(base64Audio))
  await new Promise((resolve) => {
    const src = ctx.createBufferSource()
    src.buffer = decoded
    src.connect(ctx.destination)
    src.onended = resolve
    setState('speaking')
    src.start()
  })
}

// Shared tail for both text and voice turns: play the reply, then reset.
async function finishTurn(result) {
  if (result && result.audio) {
    await playAudio(result.audio)
  } else {
    console.warn('No audio returned -- TTS failed or nothing was said; see server console.')
  }
  setState('idle')
}

// --- Text turn ----------------------------------------------------------------

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const text = input.value.trim()
  if (!text || busy) return

  getAudioContext() // prime audio inside this user gesture
  input.value = ''
  lockUI(true)

  try {
    const res = await fetch('/api/converse-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    })
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    await finishTurn(await res.json())
  } catch (err) {
    console.error('converse-text failed:', err)
    addEntry('tool', `⚠ error: ${err.message}`)
    setState('idle')
  } finally {
    lockUI(false)
    input.focus()
  }
})

// --- Voice turn (push-to-talk) ------------------------------------------------

let mediaStream = null
let recorder = null
let chunks = []
let recording = false
let startPromise = Promise.resolve()

// getUserMedia needs a secure context; http://localhost (e.g. via the SSH
// tunnel) qualifies, a bare LAN IP over http does not.
async function getStream() {
  if (!mediaStream) mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true })
  return mediaStream
}

async function beginRecording() {
  if (recording || busy) return
  recording = true
  talkButton.classList.add('recording')
  talkButton.textContent = 'Listening…'
  setState('listening')
  getAudioContext() // prime playback inside this gesture

  startPromise = (async () => {
    const stream = await getStream()
    chunks = []
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data)
    }
    recorder.onstop = () => sendVoice()
    recorder.start()
  })()

  try {
    await startPromise
  } catch (err) {
    console.error('Microphone access failed:', err)
    addEntry('tool', `⚠ mic error: ${err.message}`)
    recording = false
    talkButton.classList.remove('recording')
    talkButton.textContent = 'Hold to Talk'
    setState('idle')
  }
}

async function endRecording() {
  if (!recording) return
  recording = false
  talkButton.classList.remove('recording')
  talkButton.textContent = 'Hold to Talk'

  try {
    await startPromise // ensure recorder.start() actually happened before stopping
  } catch {
    return // beginRecording's catch already reset state
  }
  if (recorder && recorder.state !== 'inactive') recorder.stop() // triggers onstop -> sendVoice()
}

async function sendVoice() {
  const blob = new Blob(chunks, { type: recorder?.mimeType || 'audio/webm' })
  if (blob.size === 0) {
    setState('idle')
    return
  }
  lockUI(true)
  try {
    const res = await fetch('/api/converse', {
      method: 'POST',
      headers: { 'Content-Type': blob.type },
      body: blob
    })
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    await finishTurn(await res.json())
  } catch (err) {
    console.error('converse (voice) failed:', err)
    addEntry('tool', `⚠ error: ${err.message}`)
    setState('idle')
  } finally {
    lockUI(false)
  }
}

talkButton.addEventListener('mousedown', beginRecording)
talkButton.addEventListener('mouseup', endRecording)
talkButton.addEventListener('mouseleave', endRecording)
talkButton.addEventListener('touchstart', (e) => {
  e.preventDefault()
  beginRecording()
})
talkButton.addEventListener('touchend', (e) => {
  e.preventDefault()
  endRecording()
})

// Spacebar push-to-talk, unless the user is typing in the text box.
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !e.repeat && document.activeElement !== input) {
    e.preventDefault()
    beginRecording()
  }
})
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && document.activeElement !== input) {
    e.preventDefault()
    endRecording()
  }
})

// --- Note capture (paste text -> vault) ---------------------------------------

noteSave.addEventListener('click', async () => {
  const text = noteText.value.trim()
  if (!text || busy) return
  const target = noteTarget.value.trim() || 'LLM Wiki'

  lockUI(true)
  noteStatus.className = 'note-status'
  noteStatus.textContent = `Saving to ${target}…`

  try {
    const res = await fetch('/api/note', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, target, timestamp: localStamp() })
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    noteStatus.className = 'note-status ok'
    noteStatus.textContent = `✓ ${data.message || `Saved to ${target}`}`
    noteText.value = ''
  } catch (err) {
    console.error('note save failed:', err)
    noteStatus.className = 'note-status err'
    noteStatus.textContent = `⚠ ${err.message}`
  } finally {
    lockUI(false)
  }
})

// --- Document upload (file -> extract -> vault) -------------------------------

function showChosenFile() {
  const file = docFile.files[0]
  if (file) {
    docDropLabel.textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024)).toLocaleString()} KB)`
    docDrop.classList.add('has-file')
  } else {
    docDropLabel.textContent = 'Choose a file — or drop it here'
    docDrop.classList.remove('has-file')
  }
  docUploadBtn.disabled = busy || docFile.files.length === 0
}

docFile.addEventListener('change', showChosenFile)

// Drag-and-drop onto the drop zone.
;['dragenter', 'dragover'].forEach((evt) =>
  docDrop.addEventListener(evt, (e) => {
    e.preventDefault()
    docDrop.classList.add('dragover')
  })
)
;['dragleave', 'drop'].forEach((evt) =>
  docDrop.addEventListener(evt, (e) => {
    e.preventDefault()
    docDrop.classList.remove('dragover')
  })
)
docDrop.addEventListener('drop', (e) => {
  if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
    docFile.files = e.dataTransfer.files
    showChosenFile()
  }
})

docUploadBtn.addEventListener('click', async () => {
  const file = docFile.files[0]
  if (!file || busy) return
  const target = docTarget.value.trim() || 'Inbox'

  lockUI(true)
  docStatus.className = 'note-status'
  docStatus.textContent = `Importing ${file.name}…`

  try {
    const res = await fetch('/api/document', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
        'X-Target': target,
        'X-Timestamp': encodeURIComponent(localStamp())
      },
      body: file
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    docStatus.className = 'note-status ok'
    docStatus.textContent = `✓ Imported to ${data.notePath} (${(data.chars || 0).toLocaleString()} chars)`
    docFile.value = ''
    showChosenFile()
  } catch (err) {
    console.error('document import failed:', err)
    docStatus.className = 'note-status err'
    docStatus.textContent = `⚠ ${err.message}`
  } finally {
    lockUI(false)
  }
})

connectEvents()
