import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceActivityDetector, rms } from '../../lib/voice/vad.mjs';

function frame(value, size = 320) {
  return new Float32Array(size).fill(value);
}

test('VAD: calibración, inicio y fin de voz por hangover', () => {
  const vad = new VoiceActivityDetector({ calibrationMs: 100, hangoverMs: 60 });
  let now = 0;
  for (let i = 0; i < 6; i += 1) {
    now += 20;
    vad.push(frame(0.003), { nowMs: now });
  }
  const start = vad.push(frame(0.12), { nowMs: now + 20 });
  assert.ok(start.events.some((event) => event.type === 'speech_start'));
  let end = null;
  for (let i = 0; i < 5; i += 1) {
    const result = vad.push(frame(0.003), { nowMs: now + 40 + i * 20 });
    end = result.events.find((event) => event.type === 'speech_end') || end;
  }
  assert.ok(end, 'debe emitir speech_end tras hangover');
  assert.equal(vad.speaking, false);
});

test('VAD: barge-in exige voz sostenida durante TTS', () => {
  const vad = new VoiceActivityDetector({ calibrationMs: 20, bargeInMs: 60 });
  vad.push(frame(0.003), { nowMs: 20 });
  let event = null;
  for (let i = 0; i < 5; i += 1) {
    const result = vad.push(frame(0.2), { nowMs: 40 + i * 20, agentSpeaking: true });
    event = result.events.find((item) => item.type === 'barge_in') || event;
  }
  assert.ok(event, 'debe emitir barge_in');
  assert.equal(vad.bargeIn, true);
  vad.resetBargeIn();
  assert.equal(vad.snapshot().bargeIn, false);
});

test('VAD: RMS y pre-roll acotado', () => {
  assert.ok(rms(frame(0.1)) > 0.09);
  const vad = new VoiceActivityDetector({ preRollMs: 60, calibrationMs: 0 });
  for (let i = 0; i < 10; i += 1) vad.push(frame(0.001), { nowMs: i * 20 });
  assert.ok(vad.getPreRoll().length <= 4);
});

test('VAD: tres falsos positivos activan half-duplex', () => {
  const vad = new VoiceActivityDetector({ calibrationMs: 0 });
  for (let i = 0; i < 3; i += 1) vad.markEchoFalsePositive();
  assert.equal(vad.snapshot().halfDuplex, true);
  const result = vad.push(frame(0.5), { nowMs: 100, agentSpeaking: true });
  assert.equal(result.events.length, 0);
});
