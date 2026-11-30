/**
 * VAD determinista para el carril nativo. No depende del navegador: recibe
 * frames Float32 y devuelve eventos de voz. El AudioWorklet es solo un puente.
 */
export const DEFAULT_VAD = Object.freeze({
  sampleRate: 16_000,
  frameMs: 20,
  threshold: 0.018,
  calibrationMs: 800,
  preRollMs: 250,
  hangoverMs: 300,
  bargeInMs: 120
});

export function rms(samples) {
  if (!samples || !samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Number(samples[i]) || 0;
    sum += value * value;
  }
  return Math.sqrt(sum / samples.length);
}

export class VoiceActivityDetector {
  constructor(options = {}) {
    const merged = { ...DEFAULT_VAD, ...options };
    this.sampleRate = merged.sampleRate;
    this.frameMs = merged.frameMs;
    this.baseThreshold = merged.threshold;
    this.threshold = merged.threshold;
    this.calibrationMs = merged.calibrationMs;
    this.preRollMs = merged.preRollMs;
    this.hangoverMs = merged.hangoverMs;
    this.bargeInMs = merged.bargeInMs;
    this.elapsedMs = 0;
    this.processedMs = 0;
    this.noiseRms = 0;
    this.calibrated = false;
    this.speaking = false;
    this.speechStartedAt = null;
    this.lastVoiceAt = null;
    this.silenceStartedAt = null;
    this.loudSince = null;
    this.preRoll = [];
    this.preRollLimit = Math.max(1, Math.ceil(this.preRollMs / this.frameMs));
    this.bargeIn = false;
    this.falsePositives = 0;
    this.halfDuplex = false;
  }

  calibrate(level) {
    this.noiseRms = this.noiseRms ? this.noiseRms * 0.9 + level * 0.1 : level;
    if (this.processedMs >= this.calibrationMs) {
      this.calibrated = true;
      this.threshold = Math.max(this.baseThreshold, this.noiseRms * 2.5);
    }
  }

  push(samples, { nowMs = null, agentSpeaking = false } = {}) {
    const now = Number.isFinite(nowMs) ? nowMs : this.processedMs + this.frameMs;
    this.processedMs += this.frameMs;
    this.elapsedMs = this.processedMs;
    const level = rms(samples);
    if (!this.calibrated) this.calibrate(level);

    const active = level >= this.threshold;
    const events = [];
    this.preRoll.push({ level, at: now });
    while (this.preRoll.length > this.preRollLimit) this.preRoll.shift();

    if (agentSpeaking) {
      if (this.halfDuplex) {
        return { level, active, calibrated: this.calibrated, events, threshold: this.threshold, bargeIn: false, halfDuplex: true };
      }
      const loud = level >= this.threshold * 1.8;
      if (loud) {
        if (this.loudSince == null) this.loudSince = now;
        if (!this.bargeIn && now - this.loudSince >= this.bargeInMs) {
          this.bargeIn = true;
          events.push({ type: 'barge_in', at: now, level, confidence: Math.min(1, level / (this.threshold * 3)) });
        }
      } else {
        this.loudSince = null;
      }
      // Durante TTS el VAD no declara fin de habla del usuario.
      return { level, active, calibrated: this.calibrated, events, threshold: this.threshold, bargeIn: this.bargeIn };
    }
    this.loudSince = null;

    if (active) {
      this.silenceStartedAt = null;
      if (!this.speaking) {
        this.speaking = true;
        this.speechStartedAt = now;
        this.lastVoiceAt = now;
        events.push({ type: 'speech_start', at: now, level });
      } else {
        this.lastVoiceAt = now;
      }
    } else if (this.speaking) {
      if (this.silenceStartedAt == null) this.silenceStartedAt = now;
      if (now - this.silenceStartedAt >= this.hangoverMs) {
        this.speaking = false;
        events.push({
          type: 'speech_end',
          at: now,
          level,
          durationMs: this.lastVoiceAt ? now - this.speechStartedAt : 0
        });
        this.silenceStartedAt = null;
      }
    }
    return { level, active, calibrated: this.calibrated, events, threshold: this.threshold, bargeIn: this.bargeIn };
  }

  resetBargeIn() {
    this.bargeIn = false;
    this.loudSince = null;
  }

  markEchoFalsePositive() {
    this.falsePositives += 1;
    if (this.falsePositives >= 3) this.halfDuplex = true;
    this.resetBargeIn();
    return { falsePositives: this.falsePositives, halfDuplex: this.halfDuplex };
  }

  getPreRoll() {
    return this.preRoll.slice();
  }

  snapshot() {
    return {
      calibrated: this.calibrated,
      threshold: this.threshold,
      noiseRms: this.noiseRms,
      speaking: this.speaking,
      bargeIn: this.bargeIn,
      halfDuplex: this.halfDuplex,
      preRollFrames: this.preRoll.length
    };
  }
}

export default { VoiceActivityDetector, DEFAULT_VAD, rms };
