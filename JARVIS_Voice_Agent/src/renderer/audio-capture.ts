export class AudioCapture {
  private stream: MediaStream | undefined
  private recorder: MediaRecorder | undefined
  private chunks: Blob[] = []
  private context: AudioContext | undefined
  private analyserNode: AnalyserNode | undefined

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    this.chunks = []

    this.context = new AudioContext()
    const source = this.context.createMediaStreamSource(this.stream)
    this.analyserNode = this.context.createAnalyser()
    this.analyserNode.fftSize = 256
    source.connect(this.analyserNode)

    this.recorder = new MediaRecorder(this.stream, { mimeType: 'audio/webm;codecs=opus' })
    this.recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.chunks.push(event.data)
    }
    this.recorder.start()
  }

  /** Live frequency data for the mic input, for driving the "listening" waveform. */
  getAnalyser(): AnalyserNode | undefined {
    return this.analyserNode
  }

  /** Stops recording and releases the mic; resolves with the captured clip. */
  async stop(): Promise<ArrayBuffer> {
    const recorder = this.recorder
    if (!recorder) throw new Error('AudioCapture.stop() called before start()')

    const blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => resolve(new Blob(this.chunks, { type: 'audio/webm;codecs=opus' }))
      recorder.stop()
    })

    this.stream?.getTracks().forEach((track) => track.stop())
    this.stream = undefined
    this.recorder = undefined
    await this.context?.close()
    this.context = undefined
    this.analyserNode = undefined

    return blob.arrayBuffer()
  }
}
