// Подключение к OBS через obs-websocket v5 (встроен в OBS 28+).
// Сервер держит одно соединение с OBS, а панели (браузер, телефон) общаются с сервером.
import WebSocket from 'ws';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// Все обычные события; InputVolumeMeters (уровни звука) — только пока они кому-то нужны:
// OBS шлёт их 20 раз в секунду по всем источникам, это лишняя работа и для OBS, и для панели.
const BASE_EVENTS = 0x7ff;
const METERS_EVENT = 1 << 16;
const REQUEST_TIMEOUT = 10_000;
const RETRY_DELAY = 3_000;

const sha256b64 = (s) => crypto.createHash('sha256').update(s).digest('base64');

export class ObsClient extends EventEmitter {
  constructor({ url, password }) {
    super();
    this.url = url;
    this.password = password;
    this.ws = null;
    this.connected = false;
    this.error = null;
    this.pending = new Map();
    this.seq = 0;
    this.retryTimer = null;
    this.meters = true;
  }

  /** Включить или выключить уровни звука (InputVolumeMeters) без переподключения */
  setMeters(on) {
    on = !!on;
    if (on === this.meters) return;
    this.meters = on;
    if (this.connected && this.ws) this.ws.send(JSON.stringify({ op: 3, d: { eventSubscriptions: this.#events() } }));
  }

  #events() { return BASE_EVENTS | (this.meters ? METERS_EVENT : 0); }

  status() {
    return { connected: this.connected, error: this.error, url: this.url };
  }

  start() {
    this.#connect();
  }

  stop() {
    clearTimeout(this.retryTimer);
    const old = this.ws;
    this.ws = null;
    old?.removeAllListeners();
    old?.on('error', () => {});
    old?.terminate();
    this.connected = false;
  }

  reconfigure({ url, password }) {
    this.url = url;
    this.password = password;
    this.error = null;
    const old = this.ws;
    this.ws = null;
    old?.removeAllListeners();
    old?.on('error', () => {});
    old?.terminate();
    this.#setConnected(false);
    this.#connect();
  }

  call(requestType, requestData) {
    return new Promise((resolve, reject) => {
      if (!this.connected || !this.ws) return reject(new Error('OBS не подключён'));
      const requestId = String(++this.seq);
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS не ответил на ${requestType}`));
      }, REQUEST_TIMEOUT);
      this.pending.set(requestId, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  #connect() {
    clearTimeout(this.retryTimer);
    let ws;
    try {
      ws = new WebSocket(this.url, 'obswebsocket.json');
    } catch (e) {
      this.error = `Неверный адрес OBS: ${e.message}`;
      this.emit('status');
      return;
    }
    this.ws = ws;

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      this.#onMessage(ws, msg);
    });
    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.error = err.code === 'ECONNREFUSED'
        ? 'OBS не запущен или WebSocket-сервер выключен'
        : err.message;
    });
    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      if (code === 4009) this.error = 'Неверный пароль OBS WebSocket';
      else if (code === 4007) this.error = 'Несовместимая версия obs-websocket (нужен OBS 28+)';
      else if (reason?.length) this.error = reason.toString();
      this.#setConnected(false);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Соединение с OBS потеряно'));
      }
      this.pending.clear();
      this.retryTimer = setTimeout(() => this.#connect(), RETRY_DELAY);
    });
  }

  #onMessage(ws, { op, d }) {
    switch (op) {
      case 0: { // Hello
        const identify = { rpcVersion: 1, eventSubscriptions: this.#events() };
        if (d.authentication) {
          const secret = sha256b64(this.password + d.authentication.salt);
          identify.authentication = sha256b64(secret + d.authentication.challenge);
        }
        ws.send(JSON.stringify({ op: 1, d: identify }));
        break;
      }
      case 2: // Identified
        this.error = null;
        this.#setConnected(true);
        break;
      case 5: // Event
        this.emit('event', d.eventType, d.eventData || {});
        break;
      case 7: { // RequestResponse
        const p = this.pending.get(d.requestId);
        if (!p) return;
        this.pending.delete(d.requestId);
        clearTimeout(p.timer);
        if (d.requestStatus.result) p.resolve(d.responseData || {});
        else p.reject(new Error(d.requestStatus.comment || `Ошибка OBS (код ${d.requestStatus.code})`));
        break;
      }
    }
  }

  #setConnected(v) {
    this.connected = v;
    this.emit('status');
  }
}
