/**
 * Métricas de voz en memoria. No guarda audio ni texto; solo latencias y
 * motivos de fin. Se expone por GET /api/voice/metrics.
 */
const MAX_TURNS = 500;

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export class VoiceMetrics {
  constructor({ now = () => Date.now(), maxTurns = MAX_TURNS } = {}) {
    this.now = now;
    this.maxTurns = maxTurns;
    this.turns = [];
    this.bargeIns = 0;
    this.echoFalsePositives = 0;
  }

  begin(turnId, metadata = {}) {
    const turn = {
      turnId,
      startedAt: this.now(),
      marks: {},
      ...metadata
    };
    this.turns.push(turn);
    if (this.turns.length > this.maxTurns) this.turns.shift();
    return turn;
  }

  mark(turnId, field, at = null) {
    const turn = this.turns.find((item) => item.turnId === turnId);
    if (!turn) return null;
    const value = at ?? this.now();
    turn.marks[field] = value;
    return value;
  }

  bargeIn(turnId = null) {
    this.bargeIns += 1;
    if (turnId) this.mark(turnId, 'bargeIn');
  }

  echoFalsePositive() {
    this.echoFalsePositives += 1;
  }

  end(turnId, { reason = 'complete', engine = 'whisper', tts = 'browser' } = {}) {
    const turn = this.turns.find((item) => item.turnId === turnId);
    if (!turn) return null;
    const end = this.now();
    turn.endedAt = end;
    turn.reason = reason;
    turn.engine = engine;
    turn.tts = tts;
    return this.turnStats(turn);
  }

  turnStats(turn) {
    const marks = turn.marks || {};
    return {
      turnId: turn.turnId,
      engine: turn.engine || 'whisper',
      tts: turn.tts || 'browser',
      reason: turn.reason || 'open',
      ttfaMs: marks.asr && turn.startedAt ? marks.asr - turn.startedAt : null,
      ttftMs: marks.ttft && turn.startedAt ? marks.ttft - turn.startedAt : null,
      ttsMs: marks.tts && turn.startedAt ? marks.tts - turn.startedAt : null,
      totalMs: turn.endedAt && turn.startedAt ? turn.endedAt - turn.startedAt : null,
      bargeIn: Boolean(marks.bargeIn)
    };
  }

  snapshot() {
    const finished = this.turns.filter((turn) => turn.endedAt);
    const stats = finished.map((turn) => this.turnStats(turn));
    const value = (key) => stats.map((row) => row[key]).filter((number) => Number.isFinite(number));
    return {
      turns: stats.length,
      bargeIns: this.bargeIns,
      echoFalsePositives: this.echoFalsePositives,
      ttfaP50: percentile(value('ttfaMs'), 50),
      ttfaP95: percentile(value('ttfaMs'), 95),
      ttftP50: percentile(value('ttftMs'), 50),
      ttftP95: percentile(value('ttftMs'), 95),
      totalP50: percentile(value('totalMs'), 50),
      totalP95: percentile(value('totalMs'), 95),
      recent: stats.slice(-10)
    };
  }

  reset() {
    this.turns = [];
    this.bargeIns = 0;
    this.echoFalsePositives = 0;
  }
}

export const voiceMetrics = new VoiceMetrics();
export { percentile };
