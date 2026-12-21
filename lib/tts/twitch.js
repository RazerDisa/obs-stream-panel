'use strict';
// Минимальный клиент Twitch IRC поверх WebSocket.
// Без токена подключается анонимно (только чтение чата).
const WebSocket = require('ws');
const { EventEmitter } = require('events');

const URL = process.env.TWITCH_IRC_URL || 'wss://irc-ws.chat.twitch.tv:443';

function unescapeTag(v) {
  return v.replace(/\\(.)/g, (_, c) => ({ s: ' ', n: '\n', r: '\r', ':': ';', '\\': '\\' }[c] ?? c));
}

/** Разбор строки IRC: @tags :prefix COMMAND params :trailing */
function parseLine(line) {
  const msg = { tags: {}, prefix: '', command: '', params: [] };
  let i = 0;
  if (line[0] === '@') {
    const end = line.indexOf(' ');
    for (const pair of line.slice(1, end).split(';')) {
      const eq = pair.indexOf('=');
      const k = eq === -1 ? pair : pair.slice(0, eq);
      msg.tags[k] = eq === -1 ? '' : unescapeTag(pair.slice(eq + 1));
    }
    i = end + 1;
  }
  if (line[i] === ':') {
    const end = line.indexOf(' ', i);
    msg.prefix = line.slice(i + 1, end);
    i = end + 1;
  }
  const rest = line.slice(i);
  const trailIdx = rest.indexOf(' :');
  const head = trailIdx === -1 ? rest : rest.slice(0, trailIdx);
  const parts = head.split(' ').filter(Boolean);
  msg.command = parts.shift() || '';
  msg.params = parts;
  if (trailIdx !== -1) msg.params.push(rest.slice(trailIdx + 2));
  return msg;
}

function parseBadges(str) {
  const b = {};
  for (const part of (str || '').split(',')) {
    if (!part) continue;
    const [k, v] = part.split('/');
    b[k] = v || '1';
  }
  return b;
}

class TwitchChat extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.channel = '';
    this.username = '';
    this.token = '';
    this.status = 'disconnected';
    this.reconnectDelay = 1000;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastSay = 0;
    this.closing = false;
  }

  get canSend() { return Boolean(this.token && this.username) && this.status === 'connected'; }

  connect({ channel, username, token }) {
    this.disconnect();
    this.channel = String(channel || '').replace(/^#/, '').trim().toLowerCase();
    this.username = String(username || '').trim().toLowerCase();
    this.token = String(token || '').trim();
    if (this.token && !this.token.startsWith('oauth:')) this.token = 'oauth:' + this.token;
    if (!this.channel) { this._setStatus('disconnected', 'канал не указан'); return; }
    this.closing = false;
    this._open();
  }

  disconnect() {
    this.closing = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.ws) { try { this.ws.terminate(); } catch (_) {} this.ws = null; }
    this._setStatus('disconnected');
  }

  _setStatus(status, detail = '') {
    this.status = status;
    this.emit('status', { status, detail, channel: this.channel, canSend: this.canSend });
  }

  _open() {
    this._setStatus('connecting');
    const ws = new WebSocket(URL);
    this.ws = ws;
    let lastMessageAt = Date.now();

    ws.on('open', () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      const anon = !(this.token && this.username);
      ws.send(`PASS ${anon ? 'SCHMOOPIIE' : this.token}`);
      ws.send(`NICK ${anon ? 'justinfan' + Math.floor(10000 + Math.random() * 80000) : this.username}`);
      ws.send(`JOIN #${this.channel}`);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (Date.now() - lastMessageAt > 6 * 60 * 1000) { ws.terminate(); return; }
        if (ws.readyState === WebSocket.OPEN) ws.send('PING :tmi.twitch.tv');
      }, 60 * 1000);
    });

    ws.on('message', (raw) => {
      lastMessageAt = Date.now();
      for (const line of raw.toString().split('\r\n')) {
        if (line) this._handle(parseLine(line));
      }
    });

    ws.on('close', () => {
      clearInterval(this.pingTimer);
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closing) return;
      this._setStatus('reconnecting', `через ${Math.round(this.reconnectDelay / 1000)} с`);
      this.reconnectTimer = setTimeout(() => this._open(), this.reconnectDelay);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
    });

    ws.on('error', (err) => this.emit('log', `Ошибка соединения с Twitch: ${err.message}`));
  }

  _handle(m) {
    switch (m.command) {
      case 'PING':
        this.ws?.send(`PONG :${m.params[0] || 'tmi.twitch.tv'}`);
        break;
      case 'RECONNECT':
        this.ws?.terminate();
        break;
      case 'NOTICE':
        if (/authentication failed|improperly formatted auth/i.test(m.params[1] || '')) {
          this.emit('log', 'Twitch отклонил токен бота — проверьте OAuth-токен. Переподключаюсь анонимно.');
          this.token = '';
          this.ws?.terminate();
        } else {
          this.emit('log', `Twitch: ${m.params[1]}`);
        }
        break;
      case 'JOIN': {
        const nick = m.prefix.split('!')[0];
        if (nick === this.username || nick.startsWith('justinfan')) {
          this.reconnectDelay = 1000;
          this._setStatus('connected');
        }
        break;
      }
      case 'PRIVMSG': {
        const t = m.tags;
        const badges = parseBadges(t.badges);
        const login = m.prefix.split('!')[0];
        let text = m.params[1] || '';
        // /me сообщения приходят как \x01ACTION текст\x01
        const action = text.match(/^\x01ACTION (.*)\x01$/);
        if (action) text = action[1];
        this.emit('message', {
          id: t.id,
          login,
          userId: t['user-id'] || '',
          displayName: t['display-name'] || login,
          text,
          emotes: t.emotes || '',
          bits: Number(t.bits || 0),
          rewardId: t['custom-reward-id'] || '',
          badges,
          isBroadcaster: 'broadcaster' in badges,
          isMod: t.mod === '1' || 'broadcaster' in badges,
          isVip: 'vip' in badges || t.vip === '1',
          isSub: t.subscriber === '1' || 'subscriber' in badges || 'founder' in badges,
        });
        break;
      }
      case 'USERNOTICE': {
        // подписки, подарки, рейды
        const t = m.tags;
        const p = (k) => t['msg-param-' + k] || '';
        const plan = p('sub-plan');
        this.emit('usernotice', {
          kind: t['msg-id'],                       // sub | resub | subgift | submysterygift | raid | ...
          id: t.id,
          login: (t.login || '').toLowerCase(),
          displayName: t['display-name'] || t.login || '',
          text: m.params[1] || '',                 // сообщение, приложенное к переподписке
          emotes: t.emotes || '',
          months: Number(p('cumulative-months') || p('months') || 0),
          streak: Number(p('streak-months') || 0),
          tier: plan === 'Prime' ? 'Prime' : plan ? String(Number(plan) / 1000) : '',
          recipient: p('recipient-display-name') || p('recipient-user-name'),
          giftCount: Number(p('mass-gift-count') || 0),
          // подарок, входящий в «пачку» (submysterygift) — объявлять отдельно не нужно
          partOfMassGift: Boolean(p('community-gift-id')),
          viewers: Number(p('viewerCount') || 0),
          raider: p('displayName') || t['display-name'] || '',
        });
        break;
      }
      case 'CLEARMSG':
        // модератор удалил сообщение
        this.emit('deleted', { msgId: m.tags['target-msg-id'], login: m.tags.login });
        break;
      case 'CLEARCHAT':
        // таймаут/бан пользователя (или очистка всего чата, если без параметра)
        this.emit('cleared', { login: m.params[1] || null });
        break;
      default:
        break;
    }
  }

  say(text) {
    if (!this.canSend || !text) return false;
    // очередь исходящих: не чаще одного сообщения в 1.5 с, чтобы не словить лимиты Twitch
    this.outbox = this.outbox || [];
    if (this.outbox.length >= 5) return false;
    this.outbox.push(String(text).replace(/[\r\n]+/g, ' ').slice(0, 450));
    this._flush();
    return true;
  }

  _flush() {
    if (this._flushTimer || !this.outbox.length) return;
    const wait = Math.max(0, this.lastSay + 1500 - Date.now());
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      const msg = this.outbox.shift();
      if (msg && this.canSend) {
        this.ws.send(`PRIVMSG #${this.channel} :${msg}`);
        this.lastSay = Date.now();
      }
      this._flush();
    }, wait);
  }
}

module.exports = { TwitchChat, parseLine, parseBadges };
