/**
 * ASR de voz: el parcial lo produce el navegador; el texto canónico siempre
 * sale del worker Whisper existente. No duplica el motor de transcripción.
 */
import { transcribeAudioBuffer } from '../channel/transcribe.mjs';

export const ASR_LIMITS = Object.freeze({ maxBytes: 20 * 1024 * 1024, maxDurationMs: 300_000 });

export class AsrError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AsrError';
    this.code = code;
    this.status = status;
  }
}

export function createAsr({ transcribe = transcribeAudioBuffer } = {}) {
  return {
    async finalize(pcm, { mimeType = 'audio/wav', language = 'es', durationMs = null } = {}) {
      const buffer = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
      if (!buffer.length) throw new AsrError('ASR_EMPTY_AUDIO', 'No hay audio para transcribir.');
      if (buffer.length > ASR_LIMITS.maxBytes) throw new AsrError('ASR_TOO_LARGE', 'El audio supera 20 MB.');
      if (Number.isFinite(durationMs) && durationMs > ASR_LIMITS.maxDurationMs) {
        throw new AsrError('ASR_TOO_LONG', 'El audio supera 300 s.');
      }
      const started = Date.now();
      const result = await transcribe(buffer, { mimeType, language });
      const text = String(result?.text || result?.transcript || '').trim();
      if (!text) throw new AsrError('ASR_EMPTY_TEXT', 'No se detectó voz en el audio.', 422);
      return {
        text,
        engine: 'whisper',
        language: result?.language || language,
        latencyMs: Date.now() - started,
        bytes: buffer.length
      };
    }
  };
}

export function partialDivergence(partial, finalText) {
  const a = String(partial || '').trim().toLowerCase();
  const b = String(finalText || '').trim().toLowerCase();
  if (!a || !b) return null;
  if (a === b) return 0;
  const wordsA = a.split(/\s+/);
  const wordsB = b.split(/\s+/);
  const setB = new Set(wordsB);
  const common = wordsA.filter((word) => setB.has(word)).length;
  return Number((1 - common / Math.max(wordsA.length, wordsB.length)).toFixed(3));
}
