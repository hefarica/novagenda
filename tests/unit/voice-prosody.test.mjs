import test from 'node:test';
import assert from 'node:assert/strict';
import { toSpeechSsml, toSpeechChunks, normalizeSpeechText } from '../../lib/voice/prosody.mjs';

test('fechas: 1 de noviembre se lee primero, nunca uno', () => {
  const spoken = normalizeSpeechText('Reunión el 1 de noviembre.');
  assert.match(spoken, /primero de noviembre/);
  assert.doesNotMatch(spoken, /\buno de noviembre/i);
});

test('fechas con año y números: no se deletrean', () => {
  const spoken = normalizeSpeechText('El 1 de noviembre de 2026 a las 10:30; presupuesto 2.500 y 20%.');
  assert.match(spoken, /primero de noviembre de dos mil veintiséis/);
  assert.match(spoken, /dos mil quinientos/);
  assert.match(spoken, /veinte por ciento/);
  assert.doesNotMatch(spoken, /\b2026\b|\b2\.500\b/);
});

test('SSML inserta pausas de coma, punto y coma y punto', () => {
  const ssml = toSpeechSsml('Hola, Héctor; revisemos el punto. Después seguimos.');
  assert.match(ssml, /Hola, <break time="0\.16s" \/>/);
  assert.match(ssml, /Héctor; <break time="0\.30s" \/>/);
  assert.match(ssml, /punto\. <break time="0\.52s" \/>/);
});

test('chunks del navegador parten frases y conservan pausa', () => {
  const chunks = toSpeechChunks('Primero de noviembre. Revisar; luego seguimos.');
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].pauseMs, 520);
  assert.equal(chunks[1].pauseMs, 520);
});
