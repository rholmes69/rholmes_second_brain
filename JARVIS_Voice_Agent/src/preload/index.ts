import { contextBridge, ipcRenderer } from 'electron'

export type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking'

export interface ConverseResult {
  transcript: string
  responseText: string
  audio: ArrayBuffer
}

export interface TextConverseResult {
  responseText: string
  audio: ArrayBuffer
}

export interface ToolCallInfo {
  name: string
  input: unknown
}

export interface TranscriptEntry {
  role: 'user' | 'assistant'
  text: string
}

const jarvisApi = {
  converse: (audio: ArrayBuffer): Promise<ConverseResult> => ipcRenderer.invoke('jarvis:converse', audio),

  // Text in instead of mic, but otherwise the full pipeline -- returns the
  // reply text plus synthesized speech audio so the HUD can speak it too.
  converseText: (text: string): Promise<TextConverseResult> => ipcRenderer.invoke('jarvis:converse-text', text),

  onState: (callback: (state: VoiceState) => void): void => {
    ipcRenderer.on('jarvis:state', (_event, state: VoiceState) => callback(state))
  },

  onToolCall: (callback: (info: ToolCallInfo) => void): void => {
    ipcRenderer.on('jarvis:tool-call', (_event, info: ToolCallInfo) => callback(info))
  },

  onTranscriptEntry: (callback: (entry: TranscriptEntry) => void): void => {
    ipcRenderer.on('jarvis:transcript', (_event, entry: TranscriptEntry) => callback(entry))
  },

  // Fires once the Claude/MCP pipeline has actually finished connecting --
  // the talk button stays disabled until this fires.
  onReady: (callback: () => void): void => {
    ipcRenderer.on('jarvis:ready', () => callback())
  }
}

contextBridge.exposeInMainWorld('jarvis', jarvisApi)

export type JarvisApi = typeof jarvisApi
