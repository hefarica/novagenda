/**
 * WebSocket mínimo (RFC 6455) para el carril de voz.
 * Sin dependencias: handshake, frames de texto, ping/pong y cierre.
 */
import crypto from 'node:crypto';
import { getMode } from '../features/registry.mjs';
import { requestAuth } from '../security/session.mjs';
import { VoiceSession } from './session.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 1024 * 1024;

export function websocketAccept(key) {
  return crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

export function encodeFrame(payload, { opcode = 0x1, fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''));
  if (data.length > MAX_FRAME_BYTES) throw new Error('Frame demasiado grande.');
  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let header;
  if (data.length < 126) {
    header = Buffer.from([first, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = first;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function unmask(payload, mask) {
  const out = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) out[i] = payload[i] ^ mask[i % 4];
  return out;
}

export function decodeFrames(buffer, { maxPayload = MAX_FRAME_BYTES } = {}) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      const big = buffer.readBigUInt64BE(offset + 2);
      if (big > BigInt(maxPayload)) throw Object.assign(new Error('Frame demasiado grande.'), { code: 'FRAME_TOO_LARGE' });
      length = Number(big);
      header = 10;
    }
    if (length > maxPayload) throw Object.assign(new Error('Frame demasiado grande.'), { code: 'FRAME_TOO_LARGE' });
    const maskOffset = offset + header;
    if (masked && maskOffset + 4 > buffer.length) break;
    const payloadOffset = maskOffset + (masked ? 4 : 0);
    if (payloadOffset + length > buffer.length) break;
    let payload = buffer.subarray(payloadOffset, payloadOffset + length);
    if (masked) payload = unmask(payload, buffer.subarray(maskOffset, maskOffset + 4));
    frames.push({ fin, opcode, masked, payload, consumed: payloadOffset + length });
    offset = payloadOffset + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export function attachVoiceSocket(server, { log = () => {} } = {}) {
  const activeByUser = new Map();
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url || '/', 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/api/voice/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = requestAuth(req);
    if (!auth.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const mode = getMode('voice_realtime');
    if (mode === 'off') {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const version = String(req.headers['sec-websocket-version'] || '');
    if (!key || version !== '13') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = websocketAccept(key);
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ].join('\r\n'));

    let buffer = Buffer.alloc(0);
    let closed = false;
    let fragmented = null;
    const send = (obj) => {
      if (closed) return;
      try { socket.write(encodeFrame(JSON.stringify(obj), { opcode: 0x1 })); } catch { /* socket cerrado */ }
    };
    const close = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      try {
        const reasonBytes = Buffer.from(String(reason || '').slice(0, 100));
        const payload = Buffer.alloc(2 + reasonBytes.length);
        payload.writeUInt16BE(code, 0);
        reasonBytes.copy(payload, 2);
        socket.write(encodeFrame(payload, { opcode: 0x8 }));
      } catch { /* ignore */ }
      try { socket.end(); } catch { /* ignore */ }
    };
    const session = new VoiceSession({
      send,
      close,
      mode,
      channel: url.searchParams.get('channel') || 'web',
      userId: auth.user || 'local',
      asr: undefined
    });
    const userKey = auth.user || 'local';
    const previous = activeByUser.get(userKey);
    if (previous) previous(1008, 'session_replaced');
    activeByUser.set(userKey, close);
    const cleanup = () => {
      if (activeByUser.get(userKey) === close) activeByUser.delete(userKey);
    };
    const onData = (chunk) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      let decoded;
      try { decoded = decodeFrames(buffer); } catch (error) {
        send({ type: 'error', code: error.code || 'FRAME_ERROR', message: error.message, recoverable: false });
        close(1009, 'frame_too_large');
        return;
      }
      buffer = decoded.rest;
      for (const frame of decoded.frames) {
        if (frame.opcode === 0x8) { close(1000, 'peer_close'); return; }
        if (frame.opcode === 0x9) { try { socket.write(encodeFrame(frame.payload, { opcode: 0xA })); } catch { /* ignore */ } continue; }
        if (frame.opcode === 0xA) continue;
        if (frame.opcode !== 0x1 && frame.opcode !== 0x0) {
          send({ type: 'error', code: 'UNSUPPORTED_FRAME', message: 'Solo se aceptan frames de texto.', recoverable: false });
          continue;
        }
        if (frame.opcode === 0x1 && !frame.fin) {
          fragmented = { payload: frame.payload };
          continue;
        }
        if (frame.opcode === 0x0 && fragmented) {
          fragmented.payload = Buffer.concat([fragmented.payload, frame.payload]);
          if (!frame.fin) continue;
          const text = fragmented.payload.toString('utf8');
          fragmented = null;
          session.handleRaw(text);
          continue;
        }
        session.handleRaw(frame.payload.toString('utf8'));
      }
    };
    socket.on('data', onData);
    socket.on('end', () => { if (!closed) { session.closed = true; closed = true; } cleanup(); });
    socket.on('close', cleanup);
    socket.on('error', (error) => { log('warn', `voz socket: ${error.message}`); cleanup(); if (!closed) { closed = true; try { socket.destroy(); } catch { /* ignore */ } } });
    if (head?.length) onData(head);
    log('info', `voz sesión abierta user=${auth.user || 'local'} mode=${mode}`);
  });
}

export default { attachVoiceSocket, websocketAccept, encodeFrame, decodeFrames };
