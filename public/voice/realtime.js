/**
 * Cliente de voz bidireccional del carril nativo.
 * Micrófono → VAD AudioWorklet → PCM base64 → WebSocket → Jarvis.
 * Reproduce los deltas con speechSynthesis y permite barge-in.
 */
function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function cleanForSpeech(text) {
  let out = String(text || '');
  out = out.replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]+)`/g, '$1');
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  out = out.replace(/[*_~#>]+/g, ' ').replace(/https?:\/\/\S+/gi, ' ');
  out = out.replace(/\b(?:AG|IN|R|MT|TK|DOC|OF|CTX)-[A-Z0-9-]{2,}\b/gi, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

export class RealtimeVoiceClient {
  constructor({ onState = null, onPartial = null, onReply = null, onPending = null, onError = null, onTurnEnd = null } = {}) {
    this.onState = onState;
    this.onPartial = onPartial;
    this.onReply = onReply;
    this.onPending = onPending;
    this.onError = onError;
    this.onTurnEnd = onTurnEnd;
    this.ws = null;
    this.audioContext = null;
    this.stream = null;
    this.source = null;
    this.worklet = null;
    this.ready = false;
    this.active = false;
    this.turnId = null;
    this.seq = 0;
    this.preRoll = [];
    this.agentSpeaking = false;
    this.speechBuffer = '';
    this.speechQueue = [];
    this.speaking = false;
    this.counter = 0;
    this.sessionId = `web-${Date.now()}`;
  }

  state(value) {
    try { this.onState?.(value); } catch { /* la UI no bloquea el audio */ }
  }

  error(error) {
    try { this.onError?.(error); } catch { /* noop */ }
  }

  async start() {
    if (this.active) return;
    const caps = await fetch('/api/voice/capabilities', { credentials: 'same-origin' }).then((res) => res.json());
    if (caps.feature === 'off') throw new Error('La voz en tiempo real está desactivada en esta instalación.');
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Este navegador no permite acceder al micrófono.');
    if (!window.AudioWorkletNode) throw new Error('Este navegador no soporta AudioWorklet para la voz en tiempo real.');
    this.active = true;
    this.state('starting');
    await this.openSocket();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
    await this.audioContext.audioWorklet.addModule('/voice/vad-worklet.js');
    this.worklet = new AudioWorkletNode(this.audioContext, 'nova-vad', { processorOptions: { threshold: 0.018 } });
    this.worklet.port.onmessage = (event) => this.onWorklet(event.data);
    this.source = this.audioContext.createMediaStreamSource(this.stream);
    const sink = this.audioContext.createGain();
    sink.gain.value = 0;
    this.source.connect(this.worklet);
    this.worklet.connect(sink);
    sink.connect(this.audioContext.destination);
    await this.audioContext.resume();
    this.state('listening');
  }

  async openSocket() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/api/voice/ws?channel=web`);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('La sesión de voz no respondió.')), 8_000);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'session.start', sessionId: this.sessionId, channel: 'web', userId: 'local', sampleRate: 16_000 }));
      });
      ws.addEventListener('message', (event) => {
        let data;
        try { data = JSON.parse(String(event.data)); } catch { return; }
        if (data.type === 'session.ready') {
          clearTimeout(timer);
          this.ready = true;
          resolve();
        }
        this.onServerEvent(data);
      });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('No se pudo abrir el WebSocket de voz.')); });
      ws.addEventListener('close', () => { this.ready = false; this.active = false; });
    });
  }

  onServeEvent() { /* compatibilidad */ }

  onServerEvent(data) {
    const turnBound = ['asr.final', 'agent.thinking', 'agent.token', 'tts.start', 'tts.end', 'turn.end'].includes(data.type);
    if (turnBound && data.turnId && this.turnId && String(data.turnId) !== String(this.turnId)) return;
    if (data.type === 'turn.end' && !data.turnId) return;
    if (data.type === 'asr.final') { this.onPartial?.(data.text, true); return; }
    if (data.type === 'agent.token') {
      this.onReply?.(data.delta, false);
      this.appendSpeech(data.delta);
      return;
    }
    if (data.type === 'tts.start') {
      this.agentSpeaking = true;
      this.speechBuffer = '';
      this.worklet?.port.postMessage({ type: 'config', agentSpeaking: true });
      return;
    }
    if (data.type === 'tts.end') {
      this.flushSpeech();
      this.agentSpeaking = false;
      this.worklet?.port.postMessage({ type: 'config', agentSpeaking: false });
      return;
    }
    if (data.type === 'agent.pending') { this.onPending?.(data.pending); return; }
    if (data.type === 'turn.end') {
      this.turnId = null;
      this.seq = 0;
      try { this.onTurnEnd?.(data.reason || 'complete'); } catch { /* noop */ }
      if (this.speechQueue.length === 0) this.state('listening');
      return;
    }
    if (data.type === 'error') this.error(new Error(data.message || data.code));
  }

  onWorklet(data) {
    if (data.type === 'vad.frame') {
      const bytes = new Uint8Array(data.pcm);
      if (this.turnId) this.sendAudio(bytes);
      else {
        this.preRoll.push(bytes);
        if (this.preRoll.length > 12) this.preRoll.shift();
      }
      return;
    }
    if (data.type === 'vad.speech_start') {
      if (!this.turnId) this.beginTurn();
      this.state('listening');
      return;
    }
    if (data.type === 'vad.speech_end' && this.turnId) {
      this.ws?.send(JSON.stringify({ type: 'audio.end', turnId: this.turnId }));
      this.state('thinking');
      return;
    }
    if (data.type === 'vad.barge_in') {
      this.bargeIn();
    }
  }

  beginTurn() {
    this.counter += 1;
    this.turnId = `turn-${Date.now()}-${this.counter}`;
    this.seq = 0;
    this.ws?.send(JSON.stringify({ type: 'audio.start', turnId: this.turnId }));
    for (const frame of this.preRoll) this.sendAudio(frame);
    this.preRoll = [];
  }

  sendAudio(bytes) {
    if (!this.turnId || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: 'audio.chunk',
      turnId: this.turnId,
      seq: this.seq++,
      pcm16Base64: bytesToBase64(bytes)
    }));
  }

  bargeIn() {
    if (this.ws?.readyState === WebSocket.OPEN && this.turnId) {
      this.ws.send(JSON.stringify({ type: 'barge_in', atMs: performance.now(), confidence: 0.9 }));
    }
    this.cancelSpeech();
    this.state('listening');
  }

  appendSpeech(delta) {
    this.speechBuffer += String(delta || '');
    const match = this.speechBuffer.match(/^([\s\S]*?[.!?;:])\s+/);
    if (match) {
      this.speechBuffer = this.speechBuffer.slice(match[0].length);
      this.enqueueSpeech(match[1]);
    }
  }

  flushSpeech() {
    if (this.speechBuffer.trim()) this.enqueueSpeech(this.speechBuffer);
    this.speechBuffer = '';
  }

  enqueueSpeech(text) {
    const clean = cleanForSpeech(text);
    if (!clean) return;
    this.speechQueue.push(clean);
    this.speakNext();
  }

  speakNext() {
    if (this.speaking || !this.speechQueue.length || !window.speechSynthesis) return;
    const text = this.speechQueue.shift();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'es-CO';
    utterance.onend = () => { this.speaking = false; this.speakNext(); if (!this.speechQueue.length) this.state('listening'); };
    utterance.onerror = () => { this.speaking = false; this.speakNext(); };
    this.speaking = true;
    this.state('speaking');
    window.speechSynthesis.speak(utterance);
  }

  cancelSpeech() {
    this.speechQueue = [];
    this.speechBuffer = '';
    this.speaking = false;
    try { window.speechSynthesis?.cancel(); } catch { /* noop */ }
  }

  stop() {
    this.active = false;
    this.cancelSpeech();
    try { this.ws?.send(JSON.stringify({ type: 'session.stop' })); } catch { /* noop */ }
    try { this.ws?.close(); } catch { /* noop */ }
    try { this.source?.disconnect(); } catch { /* noop */ }
    try { this.worklet?.disconnect(); } catch { /* noop */ }
    try { this.stream?.getTracks().forEach((track) => track.stop()); } catch { /* noop */ }
    try { this.audioContext?.close(); } catch { /* noop */ }
    this.ws = null; this.stream = null; this.worklet = null; this.audioContext = null; this.turnId = null;
    this.state('idle');
  }
}

export default { RealtimeVoiceClient, cleanForSpeech };
