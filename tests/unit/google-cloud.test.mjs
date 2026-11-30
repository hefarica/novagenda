import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

createTempDataDir('agenda-google-cloud-');
const { translateText, geminiGenerate } = await import('../../lib/google/cloud.mjs');

test('Translate sin API key falla explícitamente', async () => {
  await assert.rejects(() => translateText({ text: 'Hola', target: 'en' }), (error) => error.code === 'GOOGLE_TRANSLATE_KEY_REQUIRED' && error.status === 503);
});

test('Gemini sin API key falla explícitamente', async () => {
  await assert.rejects(() => geminiGenerate({ prompt: 'Hola' }), (error) => error.code === 'GEMINI_KEY_REQUIRED' && error.status === 503);
});
