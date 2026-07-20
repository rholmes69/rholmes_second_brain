export class AudioPlayback {
  private context: AudioContext = new AudioContext()
  private analyserNode: AnalyserNode

  constructor() {
    this.analyserNode = this.context.createAnalyser()
    this.analyserNode.fftSize = 256
  }

  /** Live frequency data for the playback signal, for driving the "speaking" waveform. */
  getAnalyser(): AnalyserNode {
    return this.analyserNode
  }

  /**
   * Resumes the underlying AudioContext. Call this from within a real user
   * gesture (e.g. the talk button's mousedown) -- the context is constructed
   * at module load, before any click, so Chromium's autoplay policy starts
   * it 'suspended' and playback would otherwise produce no sound at all.
   */
  async resume(): Promise<void> {
    if (this.context.state === 'suspended') await this.context.resume()
  }

  /** Decodes and plays a clip, invoking onEnded when playback finishes. */
  async play(audio: ArrayBuffer, onEnded: () => void): Promise<void> {
    await this.resume()

    if (audio.byteLength === 0) {
      console.warn('AudioPlayback.play() called with an empty buffer -- nothing to play.')
      onEnded()
      return
    }

    const buffer = await this.context.decodeAudioData(audio.slice(0))
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.analyserNode)
    this.analyserNode.connect(this.context.destination)
    source.onended = onEnded
    source.start()
    console.log(`AudioPlayback: playing ${buffer.duration.toFixed(2)}s (context state: ${this.context.state})`)
  }
}
