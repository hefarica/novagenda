import test from 'node:test';
import assert from 'node:assert/strict';
import { parseClientEvent, ProtocolError } from '../../lib/voice/protocol.mjs';
import { VoiceTurnManager, TurnError } from '../../lib/voice/turnManager.mjs';

test('protocolo: session.start válido y campo desconocido rechazado', () => {
  const event = parseClientEvent({ type: 'session.start', sessionId: 's1', channel: 'web', userId: 'u1' });
  assert.equal(event.sampleRate, 16000);
  assert.throws(() => parseClientEvent({ type: 'session.start', sessionId: 's1', channel: 'web', userId: 'u1', extra: 1 }), (error) => error instanceof ProtocolError && error.code === 'UNKNOWN_FIELD');
});

test('protocolo: audio.chunk exige base64 PCM16 y seq entero', () => {
  const pcm = Buffer.alloc(320).toString('base64');
  const event = parseClientEvent({ type: 'audio.chunk', turnId: 't1', seq: 0, pcm16Base64: pcm });
  assert.equal(event.seq, 0);
  assert.throws(() => parseClientEvent({ type: 'audio.chunk', turnId: 't1', seq: 1.5, pcm16Base64: pcm }), ProtocolError);
  assert.throws(() => parseClientEvent({ type: 'audio.chunk', turnId: 't1', seq: 0, pcm16Base64: 'no-base64' }), ProtocolError);
});

test('turn manager: recorrido feliz LISTENING → THINKING → SPEAKING → IDLE', () => {
  let now = 1_000;
  const commits = [];
  const manager = new VoiceTurnManager({ now: () => now, onCommit: (payload) => commits.push(payload) });
  manager.start();
  manager.audioStart('t1');
  manager.audioChunk({ turnId: 't1', seq: 0 });
  const committed = manager.audioEnd({ turnId: 't1' });
  assert.equal(committed.committed, true);
  assert.equal(manager.state, 'THINKING');
  manager.ttsStart('u1', 't1');
  assert.equal(manager.state, 'SPEAKING');
  manager.ttsEnd('u1');
  assert.equal(manager.state, 'IDLE');
  assert.equal(commits.length, 1);
});

test('turn manager: barge-in durante SPEAKING cancela y vuelve a LISTENING', () => {
  let now = 2_000;
  const interrupts = [];
  const manager = new VoiceTurnManager({ now: () => now, onInterrupt: (payload) => interrupts.push(payload) });
  manager.start();
  manager.audioStart('t1');
  manager.audioEnd({ turnId: 't1' });
  manager.ttsStart('u1', 't1');
  const result = manager.bargeIn({ confidence: 0.9 });
  assert.equal(result.interrupted, true);
  assert.equal(manager.state, 'LISTENING');
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].reason, 'barge_in');
});

test('turn manager: transición ilegal y turno ajeno son rechazados', () => {
  const manager = new VoiceTurnManager({ now: () => 3_000 });
  assert.throws(() => manager.ttsStart('u1', 't1'), (error) => error instanceof TurnError && error.code === 'NOT_THINKING');
  manager.start();
  manager.audioStart('t1');
  assert.throws(() => manager.audioEnd({ turnId: 'otro' }), (error) => error.code === 'TURN_MISMATCH');
});

test('turn manager: timeout de audio fuerza commit', () => {
  let now = 10_000;
  const commits = [];
  const manager = new VoiceTurnManager({ now: () => now, turnTimeoutMs: 1_000, onCommit: (payload) => commits.push(payload) });
  manager.start();
  manager.audioStart('t1');
  now += 1_100;
  const tick = manager.tick(now);
  assert.equal(tick.forced, true);
  assert.equal(manager.state, 'THINKING');
  assert.equal(commits.length, 1);
});
