import type { TranscriptEntry, ToolCallInfo } from './types'

export class Transcript {
  private container: HTMLElement

  constructor(container: HTMLElement) {
    this.container = container
  }

  addEntry(entry: TranscriptEntry): void {
    const el = document.createElement('div')
    el.className = `transcript-entry ${entry.role}`
    el.textContent = entry.text
    this.append(el)
  }

  addToolCall(info: ToolCallInfo): void {
    const el = document.createElement('div')
    el.className = 'transcript-entry tool-call'
    el.textContent = `${info.name}(${JSON.stringify(info.input)})`
    this.append(el)
  }

  private append(el: HTMLElement): void {
    this.container.appendChild(el)
    this.container.scrollTop = this.container.scrollHeight
  }
}
