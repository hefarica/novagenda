import test from 'node:test';
import assert from 'node:assert/strict';
import { createAsr, partialDivergence, ASR_LIMITS } from '../../lib/voice/asr.mjs';

test('ASR: commit usa el transcriptor canónico y devuelve texto', async () => {
  let called = 0;
  const asr = createAsr({ transcribe: async (buffer, options) => { called += 1; assert.equal(options.language, 'es'); return { text: 'Hola Héctor', language: 'es' }; } });
  const result = await asr.finalize(Buffer.from('RIFF....WAVE'), { language: 'es' });
  assert.equal(result.text, 'Hola Héctor');
  assert.equal(result.engine, 'whisper');
  assert.equal(called, 1);
});

test('ASR: rechaza audio vacío, demasiado grande y silencio', async () => {
  const asr = createAsr({ transcribe: async () => ({ text: '' }) });
  await assert.rejects(() => asr.finalize(Buffer.alloc(0)), (error) => error.code === 'ASR_EMPTY_AUDIO');
  await assert.rejects(() => asr.finalize(Buffer.alloc(ASR_LIMITS.maxBytes + 1)), (error) => error.code === 'ASR_TOO_LARGE');
  await assert.rejects(() => asr.finalize(Buffer.from('x')), (error) => error.code === 'ASR_EMPTY_TEXT');
});

test('ASR: divergencia entre parcial y final es medible', () => {
  assert.equal(partialDivergence('hola mundo', 'hola mundo'), 0);
  assert.ok(partialDivergence('hola', 'hola mundo') > 0);
  assert.equal(partialDivergence('', 'hola'), null);
});
