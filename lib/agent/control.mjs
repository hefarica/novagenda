/** Turn ordering and explicit interruption; no provider or business effects. */
const conversations = new Map();

export function isStopCommand(value) {
  const text = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/[.!¡¿?]+$/g, '').trim();
  return /^(?:(?:por favor|porfa)[,\s]+)?(?:para|pare|alto|stop|detente|deten|no sigas|deja de continuar|cancela eso|cancela lo anterior|cancela la operacion)(?:[,\s]+(?:por favor|porfa))?$/.test(text);
}

/**
 * Serialize mutable turns for a conversation. A stop aborts the active model
 * call immediately on receipt and invalidates older queued turns. Completed
 * effects are not rolled back. The Telegram transport must deliver the stop
 * before it can be observed here (the current polling adapter is sequential).
 */
export async function runConversationTurn(key, options, run) {
  if (options.dryRun === true) return run(options);
  let state = conversations.get(key);
  if (!state) {
    state = { tail: Promise.resolve(), controller: null, generation: 0 };
    conversations.set(key, state);
  }
  const stopping = isStopCommand(options.text);
  if (stopping) {
    state.generation += 1;
    state.controller?.abort(new Error('AGENT_STOP_REQUESTED'));
  }
  const generation = state.generation;
  const previous = state.tail.catch(() => {});
  const turn = previous.then(async () => {
    const controller = new AbortController();
    state.controller = controller;
    if (!stopping && generation !== state.generation) {
      controller.abort(new Error('AGENT_STOP_REQUESTED'));
    }
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      return await run({ ...options, signal });
    } finally {
      if (state.controller === controller) state.controller = null;
    }
  });
  state.tail = turn;
  try {
    return await turn;
  } finally {
    if (state.tail === turn && conversations.get(key) === state) conversations.delete(key);
  }
}
