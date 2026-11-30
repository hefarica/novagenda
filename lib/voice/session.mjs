/**
 * Sesión de voz: traduce eventos WebSocket al turn manager y al agente.
 * El audio se mantiene en memoria; solo el commit llama al worker Whisper.
 */
import { VoiceTurnManager, TurnError } from './turnManager.mjs';
import { parseClientEvent, ProtocolError } from './protocol.mjs';
import { createAsr } from './asr.mjs';
import { pcm16ToWav } from './audio.mjs';
import { warmTranscription } from '../channel/transcribe.mjs';
import { streamAgentReply, VoiceAbortError } from './llmStream.mjs';
import { voiceMetrics } from './metrics.mjs';

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_AUDIO_MS = 300_000;

export class VoiceSession {
  constructor({ send, close = null, mode = 'off', channel = 'web', userId = 'local', asr = null, stream = null, now = () => Date.now() } = {}) {
    this.send = typeof send === 'function' ? send : () => {};
    this.close = typeof close === 'function' ? close : () => {};
    this.mode = mode;
    this.channel = channel;
    this.userId = userId;
    this.now = now;
    this.asr = asr || createAsr();
    this.stream = stream || streamAgentReply;
    this.started = false;
    this.closed = false;
    this.audio = [];
    this.audioBytes = 0;
    this.abort = null;
    this.utteranceId = null;
    this.turnId = null;
    this.manager = new VoiceTurnManager({
      sessionId: 'pending',
      channel,
      userId,
      now,
      onCommit: (payload) => { void this.processTurn(payload); },
      onInterrupt: () => { this.abort?.abort(); }
    });
  }

  fail(code, message, { recoverable = true, close = false } = {}) {
    this.send({ type: 'error', code, message: String(message || code).slice(0, 500), recoverable });
    if (close) this.close(1008, code);
  }

  handleRaw(raw) {
    let data;
    try { data = JSON.parse(String(raw)); } catch { return this.fail('INVALID_JSON', 'El evento no es JSON.', { recoverable: true }); }
    return this.handle(data);
  }

  handle(raw) {
    let event;
    try { event = parseClientEvent(raw); } catch (error) {
      if (error instanceof ProtocolError) return this.fail(error.code, error.message);
      throw error;
    }
    try {
      switch (event.type) {
        case 'session.start': return this.start(event);
        case 'audio.start': return this.audioStart(event);
        case 'audio.chunk': return this.audioChunk(event);
        case 'audio.end': return this.audioEnd(event);
        case 'barge_in': return this.bargeIn(event);
        case 'tts.cancel': return this.cancelTts(event);
        case 'session.stop': return this.stop();
        default: return this.fail('UNKNOWN_EVENT', `Evento no manejado: ${event.type}`);
      }
    } catch (error) {
      if (error instanceof TurnError || error instanceof ProtocolError) return this.fail(error.code, error.message);
      return this.fail('VOICE_ERROR', error.message || 'Error de voz.', { recoverable: true });
    }
  }

  start(event) {
    if (this.mode === 'off') return this.fail('FEATURE_OFF', 'La voz en tiempo real está desactivada.', { recoverable: false });
    void warmTranscription().catch(() => {});
    if (this.started) return this.fail('SESSION_ACTIVE', 'La sesión ya está iniciada.', { recoverable: false });
    this.started = true;
    this.manager.sessionId = event.sessionId;
    this.manager.start();
    this.send({
      type: 'session.ready',
      sessionId: event.sessionId,
      capabilities: { stt: 'whisper', tts: 'browser', vad: 'audio-worklet', transport: 'websocket' }
    });
    return { ok: true };
  }

  audioStart(event) {
    if (!this.started) return this.fail('SESSION_REQUIRED', 'Primero session.start.', { recoverable: false });
    this.audio = [];
    this.audioBytes = 0;
    this.turnId = event.turnId;
    this.manager.audioStart(event.turnId);
    return { ok: true };
  }

  audioChunk(event) {
    if (!this.started) return this.fail('SESSION_REQUIRED', 'Primero session.start.', { recoverable: false });
    if (this.manager.state !== 'LISTENING' && this.manager.state !== 'PARTIAL') {
      return this.fail('NOT_LISTENING', 'El turno no está escuchando.', { recoverable: true });
    }
    const chunk = Buffer.from(event.pcm16Base64, 'base64');
    if (this.audioBytes + chunk.length > MAX_AUDIO_BYTES) return this.fail('AUDIO_TOO_LARGE', 'El turno supera 20 MB.', { recoverable: false });
    if ((event.seq + 1) * 20 > MAX_AUDIO_MS) return this.fail('AUDIO_TOO_LONG', 'El turno supera 300 s.', { recoverable: false });
    this.audio.push(chunk);
    this.audioBytes += chunk.length;
    this.manager.audioChunk(event);
    return { ok: true };
  }

  audioEnd(event) {
    if (!this.started) return this.fail('SESSION_REQUIRED', 'Primero session.start.', { recoverable: false });
    this.manager.audioEnd(event);
    return { ok: true, committed: true };
  }

  async processTurn({ turnId, channel, userId }) {
    if (this.closed) return;
    const controller = new AbortController();
    this.abort = controller;
    this.utteranceId = `utt-${turnId}`;
    voiceMetrics.begin(turnId, { mode: this.mode, channel });
    this.send({ type: 'agent.thinking', turnId });
    try {
      if (!this.audio.length) throw Object.assign(new Error('No hay audio.'), { code: 'ASR_EMPTY_AUDIO' });
      const wav = pcm16ToWav(Buffer.concat(this.audio));
      this.audio = [];
      const asr = await this.asr.finalize(wav, { mimeType: 'audio/wav', language: 'es' });
      voiceMetrics.mark(turnId, 'asr');
      if (controller.signal.aborted) throw new VoiceAbortError();
      this.send({ type: 'asr.final', turnId, text: asr.text });
      let ttsStarted = false;
      await this.stream(asr.text, {
        channel,
        userId,
        dryRun: this.mode !== 'on',
        signal: controller.signal,
        onThinking: null,
        onToken: (delta, result) => {
          if (!ttsStarted) {
            ttsStarted = true;
            voiceMetrics.mark(turnId, 'ttft');
            this.manager.ttsStart(this.utteranceId, turnId);
            voiceMetrics.mark(turnId, 'tts');
            this.send({ type: 'tts.start', utteranceId: this.utteranceId, turnId });
          }
          this.send({ type: 'agent.token', turnId, delta });
          return result;
        },
        onPending: (pending) => this.send({ type: 'agent.pending', pending })
      });
      if (controller.signal.aborted) throw new VoiceAbortError();
      if (ttsStarted) {
        this.manager.ttsEnd(this.utteranceId);
        this.send({ type: 'tts.end', utteranceId: this.utteranceId, interrupted: false });
      } else {
        this.manager.stop('complete_without_tts');
      }
      this.send({ type: 'turn.end', turnId, reason: 'complete' });
      voiceMetrics.end(turnId, { reason: 'complete' });
    } catch (error) {
      if (error instanceof VoiceAbortError || controller.signal.aborted) {
        voiceMetrics.bargeIn(turnId);
        this.send({ type: 'tts.end', utteranceId: this.utteranceId, interrupted: true });
        this.send({ type: 'turn.end', turnId, reason: 'barge_in' });
        voiceMetrics.end(turnId, { reason: 'barge_in' });
      } else {
        this.fail(error.code || 'VOICE_TURN_ERROR', error.message || 'No se pudo procesar el turno.', { recoverable: true });
        this.send({ type: 'turn.end', turnId, reason: 'error' });
        voiceMetrics.end(turnId, { reason: 'error' });
        try { this.manager.interrupt('error'); } catch { /* estado ya cerrado */ }
      }
    } finally {
      this.abort = null;
    }
  }

  bargeIn(event) {
    if (!this.started) return { ok: false };
    this.abort?.abort();
    const result = this.manager.bargeIn(event);
    if (result.turnId) voiceMetrics.bargeIn(result.turnId);
    if (this.utteranceId) this.send({ type: 'tts.end', utteranceId: this.utteranceId, interrupted: true });
    if (result.turnId) this.send({ type: 'turn.end', turnId: result.turnId, reason: 'barge_in' });
    this.audio = [];
    this.audioBytes = 0;
    return result;
  }

  cancelTts() {
    this.abort?.abort();
    if (this.utteranceId) this.send({ type: 'tts.end', utteranceId: this.utteranceId, interrupted: true });
    try { this.manager.interrupt('tts_cancel'); } catch { /* noop */ }
    return { ok: true };
  }

  stop() {
    this.closed = true;
    this.abort?.abort();
    this.manager.stop('session_stop');
    this.audio = [];
    this.audioBytes = 0;
    this.close(1000, 'session_stop');
    return { ok: true };
  }
}

export default { VoiceSession };
