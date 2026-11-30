import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeForSpeech, splitForSpeech } from '../../lib/voice/tts.mjs';

test('TTS: quita markdown, enlaces e IDs', () => {
  const clean = sanitizeForSpeech('**Listo**. Ver [el informe](https://x.test) y la tarea TK-0012. 😊');
  assert.doesNotMatch(clean, /\*|https?:|TK-0012|😊/);
  assert.match(clean, /Listo/);
  assert.match(clean, /el informe/);
});

test('TTS: parte por frases y respeta el límite', () => {
  const chunks = splitForSpeech('Primero. Segundo; tercero: cuarto. ' + 'palabra '.repeat(40), { maxChars: 40 });
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 40));
});
