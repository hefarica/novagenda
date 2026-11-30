/**
 * Puente de streaming sobre handleAgentChat. El agente sigue siendo la única
 * fuente de intención y ejecución; este módulo solo reparte la respuesta en
 * deltas para el transporte de voz.
 */
import { handleAgentChat } from '../agent/agent.mjs';

export class VoiceAbortError extends Error {
  constructor(message = 'Turno interrumpido.') {
    super(message);
    this.name = 'VoiceAbortError';
    this.code = 'VOICE_ABORTED';
  }
}

export function replyChunks(text, { maxChars = 90 } = {}) {
  const value = String(text || '').trim();
  if (!value) return [];
  const chunks = [];
  let rest = value;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(' ', maxChars);
    if (cut < Math.floor(maxChars * 0.5)) cut = maxChars;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

export async function streamAgentReply(text, {
  channel = 'web', userId = 'local', dryRun = false,
  onThinking = null, onToken = null, onPending = null,
  signal = null, maxChars = 90
} = {}) {
  if (signal?.aborted) throw new VoiceAbortError();
  if (onThinking) await onThinking();
  const result = await handleAgentChat({ text, channel, userId, dryRun });
  if (signal?.aborted) throw new VoiceAbortError();
  for (const chunk of replyChunks(result.reply, { maxChars })) {
    if (signal?.aborted) throw new VoiceAbortError();
    if (onToken) await onToken(chunk, result);
  }
  if (result.pending && onPending) await onPending(result.pending, result);
  return result;
}
