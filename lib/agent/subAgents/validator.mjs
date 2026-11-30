/**
 * Subagente Validator: aplica el contrato de schema y conserva datos parciales.
 */
import { validateIntent } from '../schema.mjs';

export const role = 'validator';

export async function validateParsedIntent(rawIntent, context = {}) {
  const text = String(context.text || '').trim();
  const validated = validateIntent(rawIntent, {
    text,
    todayKey: context.todayKey,
    timezone: context.timezone,
    settings: context.settings
  });
  if (validated?.action === 'preguntar') {
    return {
      ok: false,
      valid: false,
      question: validated.question || validated.args?.question || '¿Me das ese dato?',
      missingField: validated.missingField || null,
      partialArgs: validated.partialArgs || {},
      originalAction: validated.originalAction || null,
      intent: validated
    };
  }
  return { ok: true, valid: true, intent: validated, missingField: null };
}

export default { role, validateParsedIntent };
