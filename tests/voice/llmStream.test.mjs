import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

createTempDataDir('agenda-voice-stream-');
const { streamAgentReply, replyChunks, VoiceAbortError } = await import('../../lib/voice/llmStream.mjs');
const { handleAgentChat } = await import('../../lib/agent/agent.mjs');

test('stream: una sola ejecución, deltas y resultado final', async () => {
  const tokens = [];
  let thinking = 0;
  const result = await streamAgentReply('Programar como tarea revisar contrato de voz', {
    dryRun: true,
    onThinking: () => { thinking += 1; },
    onToken: (chunk) => tokens.push(chunk)
  });
  assert.equal(thinking, 1);
  assert.ok(tokens.length >= 1);
  assert.equal(tokens.join(' ').replace(/\s+/g, ' ').trim().length > 0, true);
  assert.equal(result.intent.action, 'crear_tarea');
});

test('stream: aborta antes de empezar y no ejecuta', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => streamAgentReply('cualquier cosa', { dryRun: true, signal: controller.signal }), (error) => error instanceof VoiceAbortError);
});

test('chunks respeta el tamaño y no corta palabras cuando puede', () => {
  const chunks = replyChunks('uno dos tres cuatro cinco seis siete ocho', { maxChars: 12 });
  assert.ok(chunks.every((chunk) => chunk.length <= 12));
  assert.equal(chunks.join(' '), 'uno dos tres cuatro cinco seis siete ocho');
});

test('paridad voz/texto: misma frase produce la misma acción y args', async () => {
  const text = 'Programar como tarea revisar el contrato de voz';
  const direct = await handleAgentChat({ text, channel: 'web', userId: 'parity', dryRun: true });
  const voice = await streamAgentReply(text, { channel: 'web', userId: 'parity', dryRun: true });
  assert.equal(voice.intent.action, direct.intent.action);
  assert.deepEqual(voice.intent.args, direct.intent.args);
});
