/**
 * Subagente Parser: interpretación determinista de la instrucción.
 * No llama a red ni modifica datos.
 */
import { parseLocalIntent } from '../fallback.mjs';

export const role = 'parser';

export async function parseIntent(message, context = {}) {
  const text = String(message || '').trim();
  if (!text) {
    return {
      ok: false,
      intent: { action: 'preguntar', args: { question: '¿Qué quieres que haga?' }, confidence: 0 },
      confidence: 0,
      source: 'deterministic'
    };
  }
  const intent = parseLocalIntent(text, {
    todayKey: context.todayKey,
    timezone: context.timezone,
    settings: context.settings
  });
  return {
    ok: true,
    intent,
    confidence: Number(intent?.confidence) || 0,
    source: intent?.source || 'deterministic'
  };
}

export default { role, parseIntent };
