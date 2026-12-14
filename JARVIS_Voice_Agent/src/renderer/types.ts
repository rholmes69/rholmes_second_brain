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

export interface JarvisApi {
  converse: (audio: ArrayBuffer) => Promise<ConverseResult>
  converseText: (text: string) => Promise<TextConverseResult>
  onState: (callback: (state: VoiceState) => void) => void
  onToolCall: (callback: (info: ToolCallInfo) => void) => void
  onTranscriptEntry: (callback: (entry: TranscriptEntry) => void) => void
  onReady: (callback: () => void) => void
}

declare global {
  interface Window {
    jarvis: JarvisApi
  }
}
