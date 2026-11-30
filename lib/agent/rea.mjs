/**
 * Núcleo REA nativo (Reason → Execute → Assess).
 *
 * No es un bucle LLM sin límites: el motor determinista de agenda ya hace el
 * razonamiento y la ejecución; aquí se añade una evaluación explícita para no
 * confirmar una acción que no produjo el artefacto esperado.
 */
export function assessToolResult({ action, args = {}, result = null } = {}) {
  if (!result || result.ok === false) {
    return {
      ok: false,
      action,
      issues: [result?.message || result?.error || 'La herramienta no confirmó la acción.'],
      result
    };
  }
  const issues = [];
  if (action === 'crear_tarea') {
    if (!result.task?.id) issues.push('La tarea no devolvió id.');
    if (!String(result.task?.title || '').trim()) issues.push('La tarea no tiene título.');
    if (args.due && /^\d{4}-\d{2}-\d{2}$/.test(String(args.due)) && result.task?.due !== args.due) {
      issues.push('El vencimiento de la tarea no coincide con el solicitado.');
    }
  }
  if (action === 'crear_cita') {
    if (!result.event?.id) issues.push('La cita no devolvió id.');
    if (!result.event?.start || !result.event?.end) issues.push('La cita no tiene inicio/fin.');
  }
  if (action === 'mover_cita' && !result.event?.id && !result.actions?.length) {
    issues.push('El movimiento no devolvió evento ni acción.');
  }
  return { ok: issues.length === 0, action, issues, result };
}

export function reaSummary({ action, assessment } = {}) {
  return {
    loop: 'reason-execute-assess',
    action: action || null,
    assessed: Boolean(assessment),
    ok: assessment?.ok === true,
    issues: assessment?.issues || []
  };
}
