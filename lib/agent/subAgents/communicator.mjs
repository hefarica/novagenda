/**
 * Subagente Communicator: convierte el resultado de la acción en una respuesta
 * breve y verificable. No inventa información que el resultado no contenga.
 */
export const role = 'communicator';

export async function formulateReply({ action, result, intent, schedule, dryRun } = {}) {
  if (!result) return { ok: false, reply: 'No pude completar la acción.' };
  if (result.ok === false) {
    const message = result.message || result.error || 'La acción no se pudo completar.';
    return { ok: false, reply: String(message).slice(0, 600) };
  }
  let reply = String(result.message || '').trim();
  if (!reply) {
    if (action === 'crear_tarea') reply = `Tarea creada: ${intent?.args?.title || 'sin título'}.`;
    else if (action === 'crear_cita') reply = `Cita creada: ${intent?.args?.title || 'sin título'}.`;
    else reply = 'Acción completada.';
  }
  if (dryRun) reply = `Simulación (no se guardó): ${reply}`;
  if (schedule?.unknown) reply += '\n\nNo pude verificar todos los conflictos de Google; revisa la agenda antes de confirmar.';
  return { ok: true, reply: reply.slice(0, 1200) };
}

export default { role, formulateReply };
