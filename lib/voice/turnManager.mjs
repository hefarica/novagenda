/**
 * Máquina de estados del turno de voz.
 *
 * IDLE → LISTENING → PARTIAL → COMMITTED → THINKING → SPEAKING
 *                                      ↘ INTERRUPTED → LISTENING
 *
 * No ejecuta herramientas: solo decide transiciones y emite el commit al
 * orquestador. La sesión real (WebSocket) vive en lib/voice/session.mjs.
 */
export const VOICE_STATES = Object.freeze([
  'IDLE', 'LISTENING', 'PARTIAL', 'COMMITTED', 'THINKING', 'SPEAKING', 'INTERRUPTED'
]);

export class TurnError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TurnError';
    this.code = code;
    this.status = 400;
    this.details = details;
  }
}

const TRANSITIONS = Object.freeze({
  IDLE: ['LISTENING'],
  LISTENING: ['PARTIAL', 'COMMITTED', 'IDLE', 'INTERRUPTED'],
  PARTIAL: ['COMMITTED', 'LISTENING', 'INTERRUPTED', 'IDLE'],
  COMMITTED: ['THINKING', 'INTERRUPTED'],
  THINKING: ['SPEAKING', 'IDLE', 'INTERRUPTED'],
  SPEAKING: ['IDLE', 'INTERRUPTED'],
  INTERRUPTED: ['LISTENING', 'IDLE']
});

export class VoiceTurnManager {
  constructor({
    sessionId = 'local', channel = 'web', userId = 'local',
    now = () => Date.now(), onCommit = null, onInterrupt = null,
    onEvent = null, audit = null,
    turnTimeoutMs = 15_000, silenceTimeoutMs = 8_000, hangoverMs = 300
  } = {}) {
    this.sessionId = sessionId;
    this.channel = channel;
    this.userId = userId;
    this.now = now;
    this.onCommit = onCommit;
    this.onInterrupt = onInterrupt;
    this.onEvent = onEvent;
    this.audit = audit || (() => {});
    this.turnTimeoutMs = turnTimeoutMs;
    this.silenceTimeoutMs = silenceTimeoutMs;
    this.hangoverMs = hangoverMs;
    this.state = 'IDLE';
    this.activeTurn = null;
    this.lastVoiceAt = null;
    this.startedAt = now();
    this.transitions = [];
  }

  transition(next, reason, extra = {}) {
    const allowed = TRANSITIONS[this.state] || [];
    if (!allowed.includes(next)) {
      throw new TurnError('ILLEGAL_TRANSITION', `Transición ilegal: ${this.state} → ${next}.`, {
        from: this.state, to: next, reason
      });
    }
    const from = this.state;
    this.state = next;
    const record = {
      at: new Date(this.now()).toISOString(),
      sessionId: this.sessionId,
      turnId: this.activeTurn?.turnId || extra.turnId || null,
      from,
      to: next,
      reason
    };
    this.transitions.push(record);
    if (this.transitions.length > 40) this.transitions.shift();
    try { this.audit(record); } catch { /* auditoría no bloquea el audio */ }
    if (this.onEvent) {
      try { this.onEvent({ type: 'state', ...record }); } catch { /* no bloquea */ }
    }
    return record;
  }

  start() {
    if (this.state === 'IDLE') this.transition('LISTENING', 'session_start');
    return this.snapshot();
  }

  audioStart(turnId) {
    if (!turnId) throw new TurnError('TURN_ID_REQUIRED', 'turnId es obligatorio.');
    if (this.state === 'SPEAKING' || this.state === 'THINKING') this.interrupt('audio_start');
    if (this.state === 'IDLE') this.transition('LISTENING', 'first_audio');
    if (this.activeTurn && this.activeTurn.turnId !== turnId) {
      throw new TurnError('TURN_ACTIVE', 'Ya hay un turno activo.', { active: this.activeTurn.turnId });
    }
    this.activeTurn = { turnId, seq: -1, startedAt: this.now(), lastAudioAt: this.now(), committed: false };
    this.lastVoiceAt = this.now();
    if (this.state === 'LISTENING') this.transition('PARTIAL', 'audio_start');
    return this.snapshot();
  }

  audioChunk({ turnId, seq, receivedAt = null } = {}) {
    this.assertTurn(turnId);
    if (this.state !== 'LISTENING' && this.state !== 'PARTIAL') {
      throw new TurnError('NOT_LISTENING', `No se recibe audio en ${this.state}.`);
    }
    if (!Number.isInteger(seq) || seq < 0) throw new TurnError('INVALID_SEQ', 'seq inválido.');
    if (seq <= this.activeTurn.seq) throw new TurnError('STALE_CHUNK', 'seq repetido o fuera de orden.');
    this.activeTurn.seq = seq;
    this.activeTurn.lastAudioAt = receivedAt ?? this.now();
    this.lastVoiceAt = this.activeTurn.lastAudioAt;
    return this.snapshot();
  }

  speechEnd({ turnId, at = null } = {}) {
    this.assertTurn(turnId);
    if (!['LISTENING', 'PARTIAL'].includes(this.state)) {
      throw new TurnError('NOT_LISTENING', `No se cierra voz en ${this.state}.`);
    }
    const lastVoice = at ?? this.lastVoiceAt ?? this.now();
    if (this.now() - lastVoice < this.hangoverMs) {
      return { ...this.snapshot(), pendingHangover: true };
    }
    return this.commit(turnId, 'vad_end');
  }

  audioEnd({ turnId } = {}) {
    this.assertTurn(turnId);
    return this.commit(turnId, 'audio_end');
  }

  commit(turnId, reason = 'audio_end') {
    this.assertTurn(turnId);
    if (!['LISTENING', 'PARTIAL'].includes(this.state)) {
      throw new TurnError('NOT_LISTENING', `No se puede commit en ${this.state}.`);
    }
    this.activeTurn.committed = true;
    this.transition('COMMITTED', reason);
    this.transition('THINKING', 'agent_thinking');
    const payload = {
      sessionId: this.sessionId,
      channel: this.channel,
      userId: this.userId,
      turnId,
      reason
    };
    if (this.onCommit) {
      try { this.onCommit(payload); } catch { /* el handler reporta por su canal */ }
    }
    return { ...this.snapshot(), committed: true, reason };
  }

  ttsStart(utteranceId, turnId = null) {
    if (!utteranceId) throw new TurnError('UTTERANCE_REQUIRED', 'utteranceId es obligatorio.');
    if (this.state !== 'THINKING') throw new TurnError('NOT_THINKING', `No se puede hablar en ${this.state}.`);
    this.transition('SPEAKING', 'tts_start', { turnId });
    return { ...this.snapshot(), utteranceId };
  }

  ttsEnd(utteranceId, { interrupted = false } = {}) {
    if (this.state === 'SPEAKING') {
      this.transition(interrupted ? 'INTERRUPTED' : 'IDLE', interrupted ? 'tts_interrupted' : 'tts_end');
      if (interrupted) this.activeTurn = null;
      return { ...this.snapshot(), utteranceId, interrupted };
    }
    return { ...this.snapshot(), utteranceId, ignored: true };
  }

  interrupt(reason = 'barge_in') {
    if (!['THINKING', 'SPEAKING', 'PARTIAL', 'LISTENING'].includes(this.state)) {
      return { ...this.snapshot(), ignored: true };
    }
    if (this.activeTurn) this.activeTurn.committed = false;
    const turnId = this.activeTurn?.turnId || null;
    this.transition('INTERRUPTED', reason, { turnId });
    if (this.onInterrupt) {
      try { this.onInterrupt({ sessionId: this.sessionId, turnId, reason }); } catch { /* no bloquea */ }
    }
    this.transition('LISTENING', 'after_interrupt', { turnId });
    this.activeTurn = null;
    this.lastVoiceAt = this.now();
    return { ...this.snapshot(), interrupted: true, turnId };
  }

  bargeIn({ atMs = null, confidence = null } = {}) {
    const result = this.interrupt('barge_in');
    return { ...result, atMs, confidence };
  }

  tick(now = this.now()) {
    if (!this.activeTurn) {
      if (this.state === 'LISTENING' && now - this.startedAt >= this.silenceTimeoutMs) {
        this.transition('IDLE', 'silence');
        return { ...this.snapshot(), ended: true, reason: 'silence' };
      }
      return this.snapshot();
    }
    if (['LISTENING', 'PARTIAL'].includes(this.state) && now - this.activeTurn.startedAt >= this.turnTimeoutMs) {
      return { ...this.commit(this.activeTurn.turnId, 'turn_timeout'), forced: true };
    }
    if (this.state === 'LISTENING' && now - (this.lastVoiceAt || this.activeTurn.startedAt) >= this.silenceTimeoutMs) {
      const turnId = this.activeTurn.turnId;
      this.transition('IDLE', 'silence');
      this.activeTurn = null;
      return { ...this.snapshot(), ended: true, turnId, reason: 'silence' };
    }
    return this.snapshot();
  }

  stop(reason = 'session_stop') {
    if (this.state !== 'IDLE') {
      const allowed = TRANSITIONS[this.state] || [];
      if (allowed.includes('IDLE')) this.transition('IDLE', reason);
      else this.state = 'IDLE';
    }
    this.activeTurn = null;
    return this.snapshot();
  }

  assertTurn(turnId) {
    if (!turnId || !this.activeTurn || this.activeTurn.turnId !== turnId) {
      throw new TurnError('TURN_MISMATCH', 'turnId no coincide con el turno activo.', { turnId, active: this.activeTurn?.turnId || null });
    }
  }

  snapshot() {
    return {
      sessionId: this.sessionId,
      channel: this.channel,
      userId: this.userId,
      state: this.state,
      turnId: this.activeTurn?.turnId || null,
      seq: this.activeTurn?.seq ?? null,
      transitions: this.transitions.slice(-10)
    };
  }
}

export default { VoiceTurnManager, VOICE_STATES, TurnError };
