import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

process.env.STT_WORKER = '0';
process.env.NODE_ENV = 'test';
createTempDataDir('agenda-voice-session-');
const { VoiceSession } = await import('../../lib/voice/session.mjs');

function waitFor(events, type, timeout = 1_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = events.filter((event) => event.type === type);
      if (found.length) { clearInterval(timer); resolve(found[found.length - 1]); }
      else if (Date.now() - started > timeout) { clearInterval(timer); reject(new Error(`No llegó ${type}`)); }
    }, 5);
  });
}

const pcm = Buffer.alloc(320).toString('base64');

test('sesión de voz: un turno, asr final, tokens y cierre', async () => {
  const events = [];
  const session = new VoiceSession({
    mode: 'on',
    send: (event) => events.push(event),
    asr: { finalize: async () => ({ text: 'revisar contrato' }) },
    stream: async (text, options) => {
      assert.equal(text, 'revisar contrato');
      options.onToken('Listo, reviso el contrato.');
      return { intent: { action: 'crear_tarea', args: { title: 'revisar contrato' } }, pending: null };
    }
  });
  session.handle({ type: 'session.start', sessionId: 's1', channel: 'web', userId: 'u1' });
  session.handle({ type: 'audio.start', turnId: 't1' });
  session.handle({ type: 'audio.chunk', turnId: 't1', seq: 0, pcm16Base64: pcm });
  session.handle({ type: 'audio.end', turnId: 't1' });
  const final = await waitFor(events, 'asr.final');
  assert.equal(final.text, 'revisar contrato');
  const token = await waitFor(events, 'agent.token');
  assert.match(token.delta, /Listo/);
  const end = await waitFor(events, 'turn.end');
  assert.equal(end.reason, 'complete');
  assert.ok(events.some((event) => event.type === 'tts.start'));
  assert.ok(events.some((event) => event.type === 'tts.end' && event.interrupted === false));
});

test('sesión de voz: barge-in aborta y no ejecuta un segundo turno', async () => {
  const events = [];
  let streamStarted = 0;
  const session = new VoiceSession({
    mode: 'on',
    send: (event) => events.push(event),
    asr: { finalize: async () => ({ text: 'consulta' }) },
    stream: async (text, options) => {
      streamStarted += 1;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2_000);
        options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('abort'), { name: 'AbortError' })); }, { once: true });
      });
      return { intent: null, pending: null };
    }
  });
  session.handle({ type: 'session.start', sessionId: 's2', channel: 'web', userId: 'u2' });
  session.handle({ type: 'audio.start', turnId: 't2' });
  session.handle({ type: 'audio.chunk', turnId: 't2', seq: 0, pcm16Base64: pcm });
  session.handle({ type: 'audio.end', turnId: 't2' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  session.handle({ type: 'barge_in', atMs: 1, confidence: 0.9 });
  const end = await waitFor(events, 'turn.end');
  assert.equal(end.reason, 'barge_in');
  assert.equal(streamStarted, 1);
  assert.equal(session.manager.state, 'LISTENING');
});
