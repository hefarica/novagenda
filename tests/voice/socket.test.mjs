import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

createTempDataDir('agenda-voice-socket-');
const { encodeFrame, decodeFrames, websocketAccept } = await import('../../lib/voice/socket.mjs');
const { pcm16ToWav } = await import('../../lib/voice/audio.mjs');

test('websocket: accept RFC 6455 conocido', () => {
  assert.equal(websocketAccept('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('websocket: frame de texto y frame parcial', () => {
  const frame = encodeFrame('{"type":"session.stop"}');
  const first = decodeFrames(frame.subarray(0, 3));
  assert.equal(first.frames.length, 0);
  assert.ok(first.rest.length);
  const decoded = decodeFrames(frame);
  assert.equal(decoded.frames.length, 1);
  assert.equal(decoded.frames[0].opcode, 1);
  assert.equal(decoded.frames[0].payload.toString(), '{"type":"session.stop"}');
});

test('websocket: frame enmascarado de cliente se desenmascara', () => {
  const payload = Buffer.from('hola');
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i % 4];
  const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
  const decoded = decodeFrames(frame);
  assert.equal(decoded.frames[0].payload.toString(), 'hola');
});

test('audio: PCM16 a WAV conserva datos y cabecera', () => {
  const pcm = Buffer.from([0, 0, 1, 0, 2, 0]);
  const wav = pcm16ToWav(pcm, { sampleRate: 16_000 });
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.equal(wav.length, 44 + pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});
