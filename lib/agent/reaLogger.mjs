/**
 * Traza REA acotada para el equipo multiagente.
 * Nunca persiste secretos; los valores sensibles se redactan.
 */
const SECRET_KEYS = /token|secret|password|authorization|apiKey|access_token|refresh_token/i;

function sanitize(value, depth = 0) {
  if (value == null || depth > 4) return value;
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEYS.test(key)) out[key] = '[redactado]';
    else if (key === 'ctx' || key === 'data') out[key] = '[contexto]';
    else out[key] = sanitize(item, depth + 1);
  }
  return out;
}

export class REALogger {
  constructor({ maxEntries = 40 } = {}) {
    this.logs = [];
    this.maxEntries = maxEntries;
    this.startedAt = Date.now();
  }

  logPhase({ phase, agent, input = null, output = null, assessment = null } = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      phase: String(phase || ''),
      agent: String(agent || ''),
      input: sanitize(input),
      output: sanitize(output),
      assessment: assessment ? sanitize(assessment) : null
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxEntries) this.logs.splice(0, this.logs.length - this.maxEntries);
    return entry;
  }

  getTrace() {
    return this.logs.slice();
  }

  getReadableTrace() {
    return this.logs.map((entry) => {
      const mark = entry.assessment?.passed === true ? '✓' : entry.assessment?.passed === false ? '✗' : '·';
      return `[${entry.phase}] ${entry.agent}: ${mark} ${entry.output?.message || ''}`.trim();
    });
  }

  get durationMs() {
    return Date.now() - this.startedAt;
  }
}

export { sanitize as sanitizeTrace };
