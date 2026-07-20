import type { VoiceState } from './types'

const STATE_LABELS: Record<VoiceState, string> = {
  idle: 'IDLE',
  listening: 'LISTENING',
  thinking: 'THINKING',
  speaking: 'SPEAKING'
}

const STATE_COLORS: Record<VoiceState, string> = {
  idle: '#1c5a70',
  listening: '#4ce3ff',
  thinking: '#4ce3ff',
  speaking: '#ffffff'
}

const BAR_COUNT = 48

export class Visualizer {
  private ring: HTMLElement
  private label: HTMLElement
  private ctx: CanvasRenderingContext2D
  private analyser: AnalyserNode | undefined
  private data: Uint8Array<ArrayBuffer> | undefined
  private state: VoiceState = 'idle'
  private rafId: number

  constructor(ring: HTMLElement, label: HTMLElement, canvas: HTMLCanvasElement) {
    this.ring = ring
    this.label = label
    this.ctx = canvas.getContext('2d')!
    this.rafId = requestAnimationFrame(this.draw)
  }

  setState(state: VoiceState): void {
    this.state = state
    this.ring.dataset.state = state
    this.label.textContent = STATE_LABELS[state]
  }

  /** Pass an analyser to drive a live waveform (mic during listening, playback during speaking). */
  attachAnalyser(analyser: AnalyserNode | undefined): void {
    this.analyser = analyser
    this.data = analyser ? new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount)) : undefined
  }

  private draw = (): void => {
    const canvas = this.ctx.canvas
    const w = canvas.width
    const h = canvas.height
    const cx = w / 2
    const cy = h / 2
    const innerRadius = Math.min(w, h) * 0.32

    this.ctx.clearRect(0, 0, w, h)

    const hasLiveAudio =
      this.analyser && this.data && (this.state === 'listening' || this.state === 'speaking')

    if (hasLiveAudio && this.analyser && this.data) {
      this.analyser.getByteFrequencyData(this.data)
      this.ctx.strokeStyle = STATE_COLORS[this.state]
      this.ctx.lineWidth = 3
      this.ctx.lineCap = 'round'

      const step = Math.max(1, Math.floor(this.data.length / BAR_COUNT))
      for (let i = 0; i < BAR_COUNT; i++) {
        const value = this.data[i * step] / 255
        const angle = (i / BAR_COUNT) * Math.PI * 2
        const barLength = innerRadius * 0.15 + value * innerRadius * 0.5
        const x1 = cx + Math.cos(angle) * innerRadius
        const y1 = cy + Math.sin(angle) * innerRadius
        const x2 = cx + Math.cos(angle) * (innerRadius + barLength)
        const y2 = cy + Math.sin(angle) * (innerRadius + barLength)

        this.ctx.beginPath()
        this.ctx.moveTo(x1, y1)
        this.ctx.lineTo(x2, y2)
        this.ctx.stroke()
      }
    }

    this.rafId = requestAnimationFrame(this.draw)
  }

  destroy(): void {
    cancelAnimationFrame(this.rafId)
  }
}
