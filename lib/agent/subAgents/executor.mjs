/**
 * Subagente Executor: única fase con permiso para ejecutar herramientas.
 * El orquestador decide antes si la acción requiere confirmación.
 */
import { runTool } from '../tools.mjs';

export const role = 'executor';

export async function executeIntent(intent, context = {}) {
  const action = String(intent?.action || '');
  const args = intent?.args && typeof intent.args === 'object' ? intent.args : {};
  if (!action || action === 'preguntar') {
    return { ok: false, code: 'NO_ACTION', message: 'No hay una acción ejecutable.' };
  }
  const ctx = {
    ...(context.ctx || {}),
    data: context.data,
    settings: context.settings,
    timezone: context.timezone,
    dryRun: context.dryRun === true
  };
  const result = await runTool(action, args, ctx);
  const actions = Array.isArray(result?.actions) && result.actions.length
    ? result.actions
    : [{ type: action, status: result?.ok === false ? 'error' : 'ok' }];
  return { ...result, actions };
}

export default { role, executeIntent };
