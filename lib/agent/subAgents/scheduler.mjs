/**
 * Subagente Scheduler: consulta disponibilidad antes de ejecutar una cita.
 * No escribe ni crea eventos; la ejecución sigue siendo del Executor.
 */
import { findSlotsDetailed } from '../../agenda/conflicts.mjs';
import { isoAtLocal } from '../../agenda/time.mjs';

export const role = 'scheduler';

export async function optimizeSchedule(intent, context = {}) {
  const action = String(intent?.action || '');
  if (!['crear_cita', 'mover_cita', 'crear_meet', 'buscar_huecos'].includes(action)) {
    return { ok: true, skipped: true, reason: 'accion_sin_horario', slots: [], alternatives: [] };
  }
  const args = intent?.args || {};
  const date = String(args.date || '').trim();
  const time = String(args.time || '').trim();
  if (!date || !time) {
    return { ok: true, skipped: true, reason: 'faltan_fecha_hora', slots: [], alternatives: [] };
  }
  try {
    const fromIso = isoAtLocal(date, time, context.timezone);
    const result = await findSlotsDetailed({
      durationMin: Number(args.durationMin) || 30,
      fromIso,
      days: 3,
      count: 3,
      data: context.data,
      settings: context.settings,
      ignoreIds: args.id ? [args.id] : [],
      includeGoogle: context.includeGoogle !== false
    });
    return {
      ok: (result.errors || []).length === 0,
      skipped: false,
      slots: result.slots || [],
      alternatives: [],
      recommendation: result.slots?.[0] || null,
      errors: result.errors || [],
      unknown: result.unknown === true,
      horizon: result.horizon || null
    };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      slots: [],
      alternatives: [],
      errors: [{ code: error?.code || 'SCHEDULER_ERROR', error: String(error?.message || error).slice(0, 300) }]
    };
  }
}

export default { role, optimizeSchedule };
