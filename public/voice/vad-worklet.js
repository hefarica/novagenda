/**
 * AudioWorkletProcessor de VAD. No decide el turno: solo publica nivel y
 * eventos de voz al hilo principal.
 */
class NovaVadProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);
    const opts = options?.processorOptions || {};
    this.threshold = Number(opts.threshold) || 0.018;
    this.agentSpeaking = false;
    this.frameMs = 20;
    this.frameSamples = Math.max(1, Math.round(sampleRate * (this.frameMs / 1000)));
    this.buffer = new Float32Array(this.frameSamples);
    this.offset = 0;
    this.speaking = false;
    this.silenceFrames = 0;
    this.hangoverFrames = 15;
    this.calibrationFrames = 40;
    this.frameCount = 0;
    this.noise = 0;
    this.loudFrames = 0;
    this.bargeFrames = 6;
    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (data.type === 'config') {
        if (Number.isFinite(Number(data.threshold))) this.threshold = Number(data.threshold);
        if (typeof data.agentSpeaking === 'boolean') this.agentSpeaking = data.agentSpeaking;
        if (data.type === 'reset') {
          this.speaking = false;
          this.silenceFrames = 0;
          this.loudFrames = 0;
        }
      }
      if (data.type === 'reset') {
        this.speaking = false;
        this.silenceFrames = 0;
        this.loudFrames = 0;
      }
    };
  }

  emit(type, extra = {}) {
    this.port.postMessage({ type, at: currentTime * 1000, ...extra });
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i += 1) {
      this.buffer[this.offset] = input[i];
      this.offset += 1;
      if (this.offset < this.frameSamples) continue;
      this.offset = 0;
      let sum = 0;
      for (let j = 0; j < this.buffer.length; j += 1) sum += this.buffer[j] * this.buffer[j];
      const level = Math.sqrt(sum / this.buffer.length);
      const pcm = new Int16Array(this.buffer.length);
      for (let j = 0; j < this.buffer.length; j += 1) {
        const value = Math.max(-1, Math.min(1, this.buffer[j]));
        pcm[j] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
      }
      this.port.postMessage({ type: 'vad.frame', pcm: pcm.buffer }, [pcm.buffer]);
      this.frameCount += 1;
      if (this.frameCount <= this.calibrationFrames) {
        this.noise = this.noise ? this.noise * 0.9 + level * 0.1 : level;
        this.emit('vad.level', { level, calibrated: false });
        continue;
      }
      const active = level >= Math.max(this.threshold, this.noise * 2.5);
      this.emit('vad.level', { level, calibrated: true, active });
      if (this.agentSpeaking) {
        if (level >= this.threshold * 1.8) {
          this.loudFrames += 1;
          if (this.loudFrames >= this.bargeFrames) {
            this.emit('vad.barge_in', { level });
            this.loudFrames = 0;
          }
        } else {
          this.loudFrames = 0;
        }
        continue;
      }
      if (active) {
        this.silenceFrames = 0;
        if (!this.speaking) {
          this.speaking = true;
          this.emit('vad.speech_start', { level });
        }
      } else if (this.speaking) {
        this.silenceFrames += 1;
        if (this.silenceFrames >= this.hangoverFrames) {
          this.speaking = false;
          this.emit('vad.speech_end', { level });
        }
      }
    }
    return true;
  }
}

registerProcessor('nova-vad', NovaVadProcessor);
