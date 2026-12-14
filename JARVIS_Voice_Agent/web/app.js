// JARVIS web front-end. Talks to the Node backend (web-server.ts) over three
// channels: an SSE stream (/api/events) for live state/transcript/tool-call
// updates, POST /api/converse-text (typed query), and POST /api/converse (a
// recorded voice clip). TTS audio is decoded and played *here in the browser*
// on the client's own speakers -- the whole reason the web UI makes remote
// audio (and now remote voice) work without any server-side audio device.

// --- Theme (light / system / dark) --------------------------------------------
// Applied first, before anything else runs, to minimize the flash of the
// default (dark) theme on load if the user previously chose light. Can't
// fully eliminate it with an inline <head> script the standard way -- the
// page's CSP is script-src 'self', which blocks inline scripts -- so this
// external module is the earliest hook available.
const THEME_KEY = 'jarvis-theme'

function applyTheme(choice) {
  if (choice === 'system') {
    document.documentElement.removeAttribute('data-theme')
  } else {
    document.documentElement.setAttribute('data-theme', choice)
  }
  document.querySelectorAll('.theme-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeChoice === choice)
  })
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY) || 'system'
  applyTheme(saved)
  document.querySelectorAll('.theme-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.themeChoice
      localStorage.setItem(THEME_KEY, choice)
      applyTheme(choice)
    })
  })
}

initTheme()

const ring = document.getElementById('state-ring')
const stateLabel = document.getElementById('state-label')
const transcript = document.getElementById('transcript')
const form = document.getElementById('text-input-form')
const input = document.getElementById('text-input')
const sendButton = document.getElementById('send-button')
const talkButton = document.getElementById('talk-button')
const conn = document.getElementById('conn')
const modelBadge = document.getElementById('model-badge')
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
const waveformCanvas = document.getElementById('waveform')
const waveformCtx = waveformCanvas.getContext('2d')
const toolbarNoteBtn = document.getElementById('toolbar-note-btn')
const toolbarDocBtn = document.getElementById('toolbar-doc-btn')
const notePanel = document.getElementById('note-panel')
const docPanel = document.getElementById('doc-panel')
const toolbarFilesBtn = document.getElementById('toolbar-files-btn')
const vaultModal = document.getElementById('vault-modal')
const vaultClose = document.getElementById('vault-close')
const vaultBreadcrumb = document.getElementById('vault-breadcrumb')
const vaultStatus = document.getElementById('vault-status')
const vaultList = document.getElementById('vault-list')
const vaultFileView = document.getElementById('vault-file-view')
const vaultFileMeta = document.getElementById('vault-file-meta')
const vaultFileContent = document.getElementById('vault-file-content')
const vaultBack = document.getElementById('vault-back')
const vaultEditBtn = document.getElementById('vault-edit-btn')
const vaultEditor = document.getElementById('vault-editor')
const vaultEditorTextarea = document.getElementById('vault-editor-textarea')
const vaultEditorSave = document.getElementById('vault-editor-save')
const vaultEditorCancel = document.getElementById('vault-editor-cancel')
const vaultEditorStatus = document.getElementById('vault-editor-status')

// AudioContext is created lazily on the first user gesture so the browser's
// autoplay policy lets it produce sound.
let audioCtx = null
function getAudioContext() {
  if (!audioCtx) audioCtx = new AudioContext()
  return audioCtx
}

// --- Live waveform (mic input while listening, TTS playback while speaking) ---

let waveformRAF = null

// Draws bars from whatever AnalyserNode is passed in -- the same drawing
// loop serves both the mic-input case (beginRecording) and the TTS-playback
// case (playAudio), so listening and speaking both get a live visual instead
// of just the pulsing ring.
function startWaveformFrom(analyserNode) {
  const data = new Uint8Array(analyserNode.frequencyBinCount)
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--cyan').trim() || '#38e1ff'
  waveformCanvas.classList.add('active')

  function draw() {
    waveformRAF = requestAnimationFrame(draw)
    analyserNode.getByteFrequencyData(data)
    const { width, height } = waveformCanvas
    waveformCtx.clearRect(0, 0, width, height)
    waveformCtx.fillStyle = accent
    const bars = 40 // fixed bar count, sampled down from the analyser's bins -- reads cleanly at this canvas size
    const step = Math.floor(data.length / bars) || 1
    const barWidth = width / bars
    for (let i = 0; i < bars; i++) {
      const level = data[i * step] / 255
      const barHeight = Math.max(2, level * height)
      waveformCtx.fillRect(i * barWidth, (height - barHeight) / 2, barWidth - 2, barHeight)
    }
  }
  draw()
}

function stopWaveform() {
  if (waveformRAF) cancelAnimationFrame(waveformRAF)
  waveformRAF = null
  waveformCanvas.classList.remove('active')
  waveformCtx.clearRect(0, 0, waveformCanvas.width, waveformCanvas.height)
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

// Reflects which model actually answered the last turn -- 'anthropic'
// (Claude, normal operation) or 'ollama' (local fallback, e.g. Claude quota
// exhausted -- see llm-client.ts). Defaults to CLAUDE since that's what
// LLM_PROVIDER=auto tries first; updates the moment a real reply comes back.
function setModelBadge(provider) {
  if (provider !== 'ollama' && provider !== 'anthropic') return
  modelBadge.dataset.provider = provider
  modelBadge.textContent = provider === 'ollama' ? 'LOCAL FALLBACK' : 'CLAUDE'
}

// `animate`: reveals the text progressively (a typewriter effect) instead of
// setting it all at once. Note this is a client-side simulation, not true
// token-level streaming -- the backend's tool-loop architecture returns the
// full response in one shot after it finishes (see web-server.ts/runTurn),
// so there's nothing to stream from the server. This just makes the reveal
// feel live once the text arrives, which is what it's for (demo polish).
function addEntry(role, text, animate = false) {
  const el = document.createElement('div')
  el.className = `entry ${role}`
  transcript.appendChild(el)
  transcript.scrollTop = transcript.scrollHeight

  if (!animate || !text) {
    el.textContent = text
    return
  }

  let shown = 0
  const CHARS_PER_TICK = 2
  const TICK_MS = 12
  const timer = setInterval(() => {
    shown = Math.min(text.length, shown + CHARS_PER_TICK)
    el.textContent = text.slice(0, shown)
    transcript.scrollTop = transcript.scrollHeight
    if (shown >= text.length) clearInterval(timer)
  }, TICK_MS)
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
    addEntry(entry.role, entry.text, entry.role === 'assistant')
  })
  source.addEventListener('toolcall', (e) => addToolCall(JSON.parse(e.data)))
  source.addEventListener('provider', (e) => setModelBadge(JSON.parse(e.data)))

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
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    src.buffer = decoded
    src.connect(analyser)
    analyser.connect(ctx.destination) // still reaches the speakers -- analyser is just a tap, not a filter
    src.onended = () => {
      stopWaveform()
      resolve()
    }
    setState('speaking')
    startWaveformFrom(analyser)
    src.start()
  })
}

// Shared tail for both text and voice turns: play the reply, then reset.
async function finishTurn(result) {
  if (result) setModelBadge(result.provider)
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

    const ctx = getAudioContext()
    const source = ctx.createMediaStreamSource(stream)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    source.connect(analyser) // tap only -- deliberately not connected to destination, so the mic isn't echoed back
    startWaveformFrom(analyser)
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
  stopWaveform()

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

// --- Toolbar (toggles the note/document panels) -------------------------------

// Mutually exclusive: opening one closes the other, so the footer doesn't
// grow to fit both at once. Clicking the already-open panel's button closes
// it (a normal toggle), matching how the old <details>/<summary> behaved.
function togglePanel(panel, btn, otherPanel, otherBtn) {
  const opening = panel.hidden
  panel.hidden = true
  otherPanel.hidden = true
  btn.setAttribute('aria-pressed', 'false')
  otherBtn.setAttribute('aria-pressed', 'false')
  if (opening) {
    panel.hidden = false
    btn.setAttribute('aria-pressed', 'true')
  }
}

function closePanel(panel, btn) {
  panel.hidden = true
  btn.setAttribute('aria-pressed', 'false')
}

toolbarNoteBtn.addEventListener('click', () => togglePanel(notePanel, toolbarNoteBtn, docPanel, toolbarDocBtn))
toolbarDocBtn.addEventListener('click', () => togglePanel(docPanel, toolbarDocBtn, notePanel, toolbarNoteBtn))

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
    setTimeout(() => closePanel(notePanel, toolbarNoteBtn), 900) // let the confirmation register before it collapses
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
    setTimeout(() => closePanel(docPanel, toolbarDocBtn), 900) // let the confirmation register before it collapses
  } catch (err) {
    console.error('document import failed:', err)
    docStatus.className = 'note-status err'
    docStatus.textContent = `⚠ ${err.message}`
  } finally {
    lockUI(false)
  }
})

// --- Vault file browser (read-only) --------------------------------------
// Direct filesystem browsing via /api/vault/* (vault-browser.ts) -- no LLM
// or MCP round-trip involved, see that file's header comment for why.

let vaultCurrentPath = '' // '' = vault root
let vaultCurrentEntries = [] // cached listing for the current path, so "Back" doesn't need a refetch

function vaultSegments(path) {
  return path ? path.split('/').filter(Boolean) : []
}

function renderVaultBreadcrumb(path) {
  vaultBreadcrumb.textContent = ''
  const segments = vaultSegments(path)

  const rootBtn = document.createElement('button')
  rootBtn.type = 'button'
  rootBtn.textContent = 'Vault'
  if (segments.length === 0) rootBtn.disabled = true
  rootBtn.addEventListener('click', () => loadVaultDirectory(''))
  vaultBreadcrumb.appendChild(rootBtn)

  let built = ''
  segments.forEach((segment, i) => {
    built = built ? `${built}/${segment}` : segment
    const sep = document.createElement('span')
    sep.className = 'sep'
    sep.textContent = '/'
    vaultBreadcrumb.appendChild(sep)

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = segment
    const target = built
    if (i === segments.length - 1) btn.disabled = true
    else btn.addEventListener('click', () => loadVaultDirectory(target))
    vaultBreadcrumb.appendChild(btn)
  })
}

function vaultEntryIcon(entry) {
  if (entry.type === 'dir') return '📁'
  const name = entry.name.toLowerCase()
  if (name.endsWith('.md') || name.endsWith('.markdown')) return '📝'
  if (/\.(png|jpe?g|gif|webp|svg)$/.test(name)) return '🖼'
  return '📄'
}

function formatVaultSize(bytes) {
  if (bytes == null) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function renderVaultList(entries) {
  vaultList.textContent = ''
  if (entries.length === 0) {
    vaultStatus.hidden = false
    vaultStatus.className = 'vault-status'
    vaultStatus.textContent = 'This folder is empty.'
    return
  }
  vaultStatus.hidden = true

  for (const entry of entries) {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'vault-entry'

    const icon = document.createElement('span')
    icon.className = 'vault-entry-icon'
    icon.textContent = vaultEntryIcon(entry)
    btn.appendChild(icon)

    const name = document.createElement('span')
    name.className = 'vault-entry-name'
    name.textContent = entry.name
    btn.appendChild(name)

    if (entry.type === 'file' && entry.size != null) {
      const meta = document.createElement('span')
      meta.className = 'vault-entry-meta'
      meta.textContent = formatVaultSize(entry.size)
      btn.appendChild(meta)
    }

    btn.addEventListener('click', () => {
      if (entry.type === 'dir') loadVaultDirectory(entry.path)
      else openVaultFile(entry.path)
    })
    li.appendChild(btn)
    vaultList.appendChild(li)
  }
}

async function loadVaultDirectory(path) {
  vaultFileView.hidden = true
  vaultList.hidden = false
  vaultStatus.hidden = true
  vaultCurrentPath = path
  renderVaultBreadcrumb(path)

  try {
    const res = await fetch(`/api/vault/list?path=${encodeURIComponent(path)}`)
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    vaultCurrentEntries = data.entries
    renderVaultList(data.entries)
  } catch (err) {
    console.error('vault list failed:', err)
    vaultList.textContent = ''
    vaultStatus.hidden = false
    vaultStatus.className = 'vault-status err'
    vaultStatus.textContent = `⚠ ${err.message}`
  }
}

function renderVaultFileBody(data) {
  vaultFileContent.textContent = ''
  if (data.kind === 'markdown' && data.html) {
    // Server-rendered + sanitized (marked + sanitize-html, see
    // vault-browser.ts) -- the only innerHTML use in this app, and only for
    // output that's already been through that sanitization pass.
    vaultFileContent.innerHTML = data.html
  } else if (data.kind === 'text' && data.text != null) {
    const pre = document.createElement('pre')
    pre.className = 'vault-plain'
    pre.textContent = data.text // textContent, not innerHTML -- plain text is never parsed as markup
    vaultFileContent.appendChild(pre)
  } else if (data.kind === 'image') {
    const img = document.createElement('img')
    img.src = `/api/vault/raw?path=${encodeURIComponent(data.path)}`
    img.alt = data.name
    vaultFileContent.appendChild(img)
  } else {
    const p = document.createElement('p')
    p.className = 'vault-status'
    p.textContent = data.note || 'No preview available for this file type.'
    vaultFileContent.appendChild(p)
  }
}

// Holds the last-loaded file's full response (path/kind/raw|text/mtime) --
// the editor reads from this rather than re-fetching when you click Edit,
// and its mtime is what the save request checks against for the
// optimistic-concurrency guard.
let vaultCurrentFileData = null

async function openVaultFile(path) {
  vaultList.hidden = true
  vaultFileView.hidden = false
  vaultFileMeta.textContent = 'Loading…'
  vaultFileContent.textContent = ''
  vaultFileContent.hidden = false
  closeVaultEditor(false) // reset any editor state left over from a previously-open file
  vaultEditBtn.hidden = true
  vaultCurrentFileData = null

  let data
  try {
    const res = await fetch(`/api/vault/file?path=${encodeURIComponent(path)}`)
    data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    vaultCurrentFileData = data
    vaultFileMeta.textContent = `${data.name} — ${formatVaultSize(data.size)}`
    renderVaultFileBody(data)
    // Editing is only offered for kinds the editor can actually round-trip
    // as plain text -- images/other (PDF, binary, ...) have no sensible
    // "raw source" to hand-edit.
    vaultEditBtn.hidden = !(data.kind === 'markdown' || data.kind === 'text')
  } catch (err) {
    console.error('vault file load failed:', err)
    vaultFileMeta.textContent = data?.name || ''
    vaultFileContent.textContent = ''
    const p = document.createElement('p')
    p.className = 'vault-status err'
    p.textContent = `⚠ ${err.message}`
    vaultFileContent.appendChild(p)
  }
}

// --- Vault file editor (markdown/text only) -------------------------------

function openVaultEditor() {
  if (!vaultCurrentFileData) return
  const source = vaultCurrentFileData.kind === 'markdown' ? vaultCurrentFileData.raw : vaultCurrentFileData.text
  vaultEditorTextarea.value = source ?? ''
  vaultEditorStatus.hidden = true
  vaultEditorStatus.className = 'vault-status'
  vaultFileContent.hidden = true
  vaultBack.hidden = true // force Save/Cancel as the only way out while editing, rather than losing a draft to an accidental Back click
  vaultEditBtn.hidden = true
  vaultEditor.hidden = false
  vaultEditorTextarea.focus()
}

// `confirmIfDirty`: skip the "discard changes?" prompt when this is called
// as a reset (e.g. opening a different file), not a genuine user cancel.
function closeVaultEditor(confirmIfDirty = true) {
  if (vaultEditor.hidden) return
  const original = vaultCurrentFileData
    ? (vaultCurrentFileData.kind === 'markdown' ? vaultCurrentFileData.raw : vaultCurrentFileData.text) ?? ''
    : ''
  if (confirmIfDirty && vaultEditorTextarea.value !== original) {
    if (!confirm('Discard your unsaved changes to this file?')) return
  }
  vaultEditor.hidden = true
  vaultFileContent.hidden = false
  vaultBack.hidden = false
  if (vaultCurrentFileData) vaultEditBtn.hidden = !(vaultCurrentFileData.kind === 'markdown' || vaultCurrentFileData.kind === 'text')
}

async function saveVaultEditor() {
  if (!vaultCurrentFileData) return
  vaultEditorSave.disabled = true
  vaultEditorStatus.hidden = false
  vaultEditorStatus.className = 'vault-status'
  vaultEditorStatus.textContent = 'Saving…'

  try {
    const res = await fetch('/api/vault/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: vaultCurrentFileData.path,
        content: vaultEditorTextarea.value,
        expectedMtime: vaultCurrentFileData.mtime
      })
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    // Re-fetch rather than render the raw edit locally -- markdown needs a
    // real server-side re-render (wiki-links, sanitized HTML), and this
    // also picks up the fresh mtime for the next edit session in one step.
    vaultEditor.hidden = true
    vaultBack.hidden = false
    await openVaultFile(vaultCurrentFileData.path)
  } catch (err) {
    console.error('vault file save failed:', err)
    vaultEditorStatus.className = 'vault-status err'
    vaultEditorStatus.textContent = `⚠ ${err.message}`
  } finally {
    vaultEditorSave.disabled = false
  }
}

vaultEditBtn.addEventListener('click', openVaultEditor)
vaultEditorCancel.addEventListener('click', () => closeVaultEditor(true))
vaultEditorSave.addEventListener('click', saveVaultEditor)

function openVaultModal() {
  closePanel(notePanel, toolbarNoteBtn)
  closePanel(docPanel, toolbarDocBtn)
  vaultModal.hidden = false
  toolbarFilesBtn.setAttribute('aria-pressed', 'true')
  loadVaultDirectory('')
}

function closeVaultModal() {
  // Reuses the editor's own dirty-check/confirm -- if there's an unsaved
  // edit and the user declines to discard it, bail out without closing.
  if (!vaultEditor.hidden) {
    const before = vaultEditor.hidden
    closeVaultEditor(true)
    if (vaultEditor.hidden === before) return // confirm() was declined
  }
  vaultModal.hidden = true
  toolbarFilesBtn.setAttribute('aria-pressed', 'false')
}

toolbarFilesBtn.addEventListener('click', () => {
  if (vaultModal.hidden) openVaultModal()
  else closeVaultModal()
})
vaultClose.addEventListener('click', closeVaultModal)
vaultModal.addEventListener('click', (e) => {
  if (e.target === vaultModal) closeVaultModal() // click on the dimmed backdrop, not the panel itself
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !vaultModal.hidden) closeVaultModal()
})
vaultBack.addEventListener('click', () => {
  vaultFileView.hidden = true
  vaultList.hidden = false
  renderVaultList(vaultCurrentEntries) // already-fetched listing, no refetch needed
})

connectEvents()
