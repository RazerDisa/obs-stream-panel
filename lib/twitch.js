// Интеграция с Twitch: вход (Device Code Flow), Helix API и EventSub (чат и события).
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const SCOPES = [
  'channel:manage:broadcast',   // название, категория, маркеры
  'channel:edit:commercial',    // запуск рекламы
  'user:read:chat',             // чтение чата
  'user:write:chat',            // отправка сообщений
  'moderator:read:followers',   // новые фолловеры
  'channel:read:subscriptions', // подписки
  'bits:read',                  // битсы
  'channel:manage:polls',       // опросы
  'channel:manage:predictions', // прогнозы (ставки на баллы канала)
  'clips:edit',                 // создание клипов
];
const HELIX = 'https://api.twitch.tv/helix';
const ID = 'https://id.twitch.tv/oauth2';
const EVENTSUB_URL = 'wss://eventsub.wss.twitch.tv/ws';
const CHAT_HISTORY = 150;
const EVENT_HISTORY = 60;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = (s) => (s ? Date.parse(s) : null);
export const CLIP_MIN = 5;
export const CLIP_MAX = 60;
export const clipDuration = (d) => Math.round(Math.min(CLIP_MAX, Math.max(CLIP_MIN, d)) * 10) / 10;

// Опросы и прогнозы приходят из Helix API и из EventSub в разном виде — приводим к одному.
function normPoll(p, status) {
  return {
    id: p.id,
    title: p.title,
    status: (status || p.status || 'ACTIVE').toUpperCase(),
    choices: (p.choices || []).map((c) => ({ id: c.id, title: c.title, votes: c.votes ?? 0 })),
    endsAt: ts(p.ends_at) ?? (p.started_at && p.duration ? ts(p.started_at) + p.duration * 1000 : null),
  };
}
function normPrediction(p, status) {
  return {
    id: p.id,
    title: p.title,
    status: (status || p.status || 'ACTIVE').toUpperCase(),
    outcomes: (p.outcomes || []).map((o) => ({
      id: o.id, title: o.title, color: (o.color || '').toUpperCase(), users: o.users ?? 0, points: o.channel_points ?? 0,
    })),
    locksAt: ts(p.locks_at) ?? (p.created_at && p.prediction_window ? ts(p.created_at) + p.prediction_window * 1000 : null),
    winningOutcomeId: p.winning_outcome_id || null,
  };
}

export class Twitch extends EventEmitter {
  #refreshing = null;

  constructor({ clientId, tokenPath }) {
    super();
    this.clientId = clientId;
    this.tokenPath = tokenPath;
    this.tokens = null;
    this.user = null;
    this.device = null;
    this.channel = null;
    this.stream = null;
    this.error = null;
    this.missingScopes = [];
    this.poll = null;
    this.prediction = null;
    this.interactiveError = null;
    this.eventsubStatus = 'off';
    this.esWs = null;
    this.esRetry = null;
    this.esWatchdog = null;
    this.esKeepalive = 10;
    this.chatHistory = [];
    this.eventHistory = [];
  }

  async start() {
    try { this.tokens = JSON.parse(fs.readFileSync(this.tokenPath, 'utf8')); } catch { /* нет сохранённого входа */ }
    if (this.tokens && this.clientId) {
      await this.#afterLogin().catch((e) => this.#fail(e));
    }
    setInterval(() => this.#validate(), 3600_000).unref();
    setInterval(() => this.#refreshStream().catch(() => {}), 30_000).unref();
  }

  setClientId(clientId) {
    this.#logoutLocal(null);
    this.device = null;
    this.clientId = clientId;
    this.emit('state');
  }

  publicState() {
    return {
      configured: !!this.clientId,
      loggedIn: !!(this.tokens && this.user),
      user: this.user && {
        id: this.user.id,
        login: this.user.login,
        displayName: this.user.display_name,
        avatar: this.user.profile_image_url,
        type: this.user.broadcaster_type,
      },
      device: this.device && {
        userCode: this.device.userCode,
        verificationUri: this.device.verificationUri,
        expiresAt: this.device.expiresAt,
      },
      eventsub: this.eventsubStatus,
      channel: this.channel,
      stream: this.stream,
      poll: this.poll,
      prediction: this.prediction,
      interactiveError: this.interactiveError,
      needReauth: this.missingScopes.length > 0,
      error: this.error,
    };
  }

  // Действия, которые вызывает панель.
  async action(name, p) {
    switch (name) {
      case 'login': return this.#startLogin();
      case 'cancelLogin': this.device = null; this.emit('state'); return null;
      case 'logout': return this.#logout();
      case 'refresh': await this.#refreshInfo(); this.emit('state'); return null;
      case 'updateChannel': return this.#updateChannel(p);
      case 'searchCategories': return this.#searchCategories(p.query);
      case 'marker': return this.#marker(p.description);
      case 'ad': return this.#ad(Number(p.length));
      case 'chat': return this.#sendChat(p.message);
      case 'createPoll': return this.#createPoll(p);
      case 'endPoll': return this.#endPoll(p.status);
      case 'dismissPoll': this.poll = null; this.emit('state'); return null;
      case 'createPrediction': return this.#createPrediction(p);
      case 'endPrediction': return this.#endPrediction(p.status, p.winningOutcomeId);
      case 'dismissPrediction': this.prediction = null; this.emit('state'); return null;
      case 'createClip': return this.#createClip(p);
      case 'getClip': return this.#getClip(p.id);
      default: throw new Error(`Неизвестное действие: ${name}`);
    }
  }

  // ---------- Вход ----------

  async #startLogin() {
    if (!this.clientId) throw new Error('Укажите Twitch Client ID в настройках');
    const r = await this.#form(`${ID}/device`, { client_id: this.clientId, scopes: SCOPES.join(' ') });
    const dev = {
      deviceCode: r.device_code,
      userCode: r.user_code,
      verificationUri: r.verification_uri,
      expiresAt: Date.now() + r.expires_in * 1000,
      interval: r.interval || 5,
    };
    this.device = dev;
    this.error = null;
    this.emit('state');
    this.#pollDevice(dev);
    return { userCode: dev.userCode, verificationUri: dev.verificationUri };
  }

  async #pollDevice(dev) {
    while (this.device === dev && Date.now() < dev.expiresAt) {
      await sleep(dev.interval * 1000);
      if (this.device !== dev) return;
      try {
        const r = await this.#form(`${ID}/token`, {
          client_id: this.clientId,
          scopes: SCOPES.join(' '),
          device_code: dev.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        });
        this.#saveTokens(r);
        this.device = null;
        await this.#afterLogin();
        return;
      } catch (e) {
        if (e.message === 'authorization_pending') continue;
        if (e.message === 'slow_down') { dev.interval += 5; continue; }
        if (this.device !== dev) return;
        this.device = null;
        this.#fail(e.message === 'access_denied' ? 'Вход отменён' : e);
        return;
      }
    }
    if (this.device === dev) {
      this.device = null;
      this.error = 'Код входа истёк, попробуйте ещё раз';
      this.emit('state');
    }
  }

  async #afterLogin() {
    const u = await this.api('GET', '/users');
    this.user = u.data[0];
    this.error = null;
    await this.#checkScopes();
    await this.#refreshInfo();
    await this.#refreshInteractive();
    this.#connectEventSub();
    this.emit('state');
  }

  async #checkScopes() {
    try {
      const res = await fetch(`${ID}/validate`, { headers: { Authorization: `OAuth ${this.tokens.access_token}` } });
      const v = await res.json();
      this.missingScopes = SCOPES.filter((sc) => !(v.scopes || []).includes(sc));
    } catch { this.missingScopes = []; }
  }

  async #logout() {
    const token = this.tokens?.access_token;
    this.#logoutLocal(null);
    if (token) {
      this.#form(`${ID}/revoke`, { client_id: this.clientId, token }).catch(() => {});
    }
    return null;
  }

  #logoutLocal(error) {
    this.tokens = null;
    this.user = null;
    this.channel = null;
    this.stream = null;
    this.poll = null;
    this.prediction = null;
    this.missingScopes = [];
    this.error = error;
    try { fs.unlinkSync(this.tokenPath); } catch { /* уже удалён */ }
    this.#closeEventSub();
    this.eventsubStatus = 'off';
    this.emit('state');
  }

  #saveTokens(r) {
    this.tokens = {
      access_token: r.access_token,
      refresh_token: r.refresh_token,
      expires_at: Date.now() + (r.expires_in || 0) * 1000,
    };
    fs.writeFileSync(this.tokenPath, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
  }

  #refresh() {
    if (!this.#refreshing) {
      this.#refreshing = (async () => {
        try {
          const r = await this.#form(`${ID}/token`, {
            client_id: this.clientId,
            grant_type: 'refresh_token',
            refresh_token: this.tokens.refresh_token,
          });
          this.#saveTokens(r);
        } catch (e) {
          this.#logoutLocal('Сессия Twitch истекла, войдите снова');
          throw e;
        } finally {
          this.#refreshing = null;
        }
      })();
    }
    return this.#refreshing;
  }

  async #validate() {
    if (!this.tokens) return;
    try {
      const res = await fetch(`${ID}/validate`, { headers: { Authorization: `OAuth ${this.tokens.access_token}` } });
      if (res.status === 401) await this.#refresh();
    } catch { /* сеть недоступна, проверим позже */ }
  }

  #fail(e) {
    this.error = typeof e === 'string' ? e : e.message;
    console.error('[twitch]', this.error);
    this.emit('state');
  }

  // ---------- HTTP ----------

  async #form(url, params) {
    const res = await fetch(url, { method: 'POST', body: new URLSearchParams(params) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    return data;
  }

  async api(method, path, { query, body } = {}, retry = true) {
    if (!this.tokens) throw new Error('Не выполнен вход в Twitch');
    if (this.tokens.expires_at && Date.now() > this.tokens.expires_at - 60_000) await this.#refresh();
    const url = new URL(HELIX + path);
    for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: {
        'Client-Id': this.clientId,
        Authorization: `Bearer ${this.tokens.access_token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && retry) {
      await this.#refresh();
      return this.api(method, path, { query, body }, false);
    }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.message || `Twitch API: HTTP ${res.status}`);
    return data;
  }

  // ---------- Канал и эфир ----------

  // Опросы и прогнозы доступны только компаньонам и партнёрам Twitch.
  async #refreshInteractive() {
    if (!this.user) return;
    try {
      const [polls, preds] = await Promise.all([
        this.api('GET', '/polls', { query: { broadcaster_id: this.user.id, first: 1 } }),
        this.api('GET', '/predictions', { query: { broadcaster_id: this.user.id, first: 1 } }),
      ]);
      const p = polls.data[0];
      this.poll = p && p.status === 'ACTIVE' ? normPoll(p) : null;
      const pr = preds.data[0];
      this.prediction = pr && (pr.status === 'ACTIVE' || pr.status === 'LOCKED') ? normPrediction(pr) : null;
      this.interactiveError = null;
    } catch (e) {
      this.interactiveError = e.message;
    }
  }

  async #createPoll({ title, choices, duration, pointsPerVote }) {
    const list = (choices || []).map((c) => String(c).trim()).filter(Boolean);
    if (!title?.trim()) throw new Error('Введите вопрос');
    if (list.length < 2) throw new Error('Нужно минимум 2 варианта');
    const body = {
      broadcaster_id: this.user.id,
      title: title.trim(),
      choices: list.map((t) => ({ title: t })),
      duration: Number(duration) || 120,
    };
    if (Number(pointsPerVote) > 0) {
      body.channel_points_voting_enabled = true;
      body.channel_points_per_vote = Number(pointsPerVote);
    }
    const r = await this.api('POST', '/polls', { body });
    this.poll = normPoll(r.data[0]);
    this.emit('state');
    return this.poll;
  }

  async #endPoll(status) {
    if (!this.poll) throw new Error('Нет активного опроса');
    const r = await this.api('PATCH', '/polls', { body: { broadcaster_id: this.user.id, id: this.poll.id, status } });
    this.poll = status === 'ARCHIVED' ? null : normPoll(r.data[0]);
    this.emit('state');
    return null;
  }

  async #createPrediction({ title, outcomes, window }) {
    const list = (outcomes || []).map((c) => String(c).trim()).filter(Boolean);
    if (!title?.trim()) throw new Error('Введите вопрос');
    if (list.length < 2) throw new Error('Нужно минимум 2 исхода');
    const r = await this.api('POST', '/predictions', {
      body: {
        broadcaster_id: this.user.id,
        title: title.trim(),
        outcomes: list.map((t) => ({ title: t })),
        prediction_window: Number(window) || 120,
      },
    });
    this.prediction = normPrediction(r.data[0]);
    this.emit('state');
    return this.prediction;
  }

  async #endPrediction(status, winningOutcomeId) {
    if (!this.prediction) throw new Error('Нет активного прогноза');
    const body = { broadcaster_id: this.user.id, id: this.prediction.id, status };
    if (status === 'RESOLVED') body.winning_outcome_id = winningOutcomeId;
    const r = await this.api('PATCH', '/predictions', { body });
    this.prediction = normPrediction(r.data[0]);
    this.emit('state');
    return null;
  }

  async #refreshInfo() {
    if (!this.user) return;
    const c = await this.api('GET', '/channels', { query: { broadcaster_id: this.user.id } });
    const ch = c.data[0] || {};
    this.channel = { title: ch.title, gameId: ch.game_id, gameName: ch.game_name, tags: ch.tags || [] };
    await this.#refreshStream(false);
  }

  async #refreshStream(emit = true) {
    if (!this.user) return;
    const s = await this.api('GET', '/streams', { query: { user_id: this.user.id } });
    const d = s.data[0];
    const next = d
      ? { live: true, viewers: d.viewer_count, startedAt: d.started_at }
      : { live: false };
    const changed = JSON.stringify(next) !== JSON.stringify(this.stream);
    this.stream = next;
    if (changed && emit) this.emit('state');
  }

  async #updateChannel({ title, gameId }) {
    const body = {};
    if (typeof title === 'string') body.title = title;
    if (gameId) body.game_id = gameId;
    await this.api('PATCH', '/channels', { query: { broadcaster_id: this.user.id }, body });
    await this.#refreshInfo();
    this.emit('state');
    return this.channel;
  }

  async #searchCategories(query) {
    if (!query?.trim()) return [];
    const r = await this.api('GET', '/search/categories', { query: { query, first: 10 } });
    return r.data.map((g) => ({ id: g.id, name: g.name, art: g.box_art_url }));
  }

  // Клип из последних `duration` секунд эфира (Twitch: от 5 до 60 с, шаг 0,1, по умолчанию 30).
  // Twitch обрабатывает клип несколько секунд.
  async #createClip({ duration, title } = {}) {
    if (!this.user) throw new Error('Не выполнен вход в Twitch');
    const query = { broadcaster_id: this.user.id };
    const d = Number(duration);
    if (Number.isFinite(d) && d > 0) query.duration = clipDuration(d);
    if (title?.trim()) query.title = title.trim().slice(0, 100);
    const r = await this.api('POST', '/clips', { query });
    const c = r.data[0];
    return { id: c.id, editUrl: c.edit_url, duration: query.duration ?? 30 };
  }

  async #getClip(id) {
    const r = await this.api('GET', '/clips', { query: { id } });
    const c = r.data[0];
    return c ? { id: c.id, url: c.url, thumbnail: c.thumbnail_url, title: c.title, duration: c.duration, vodOffset: c.vod_offset } : null;
  }

  async #marker(description) {
    const r = await this.api('POST', '/streams/markers', {
      body: { user_id: this.user.id, description: description || undefined },
    });
    return r.data[0];
  }

  async #ad(length) {
    const r = await this.api('POST', '/channels/commercial', { body: { broadcaster_id: this.user.id, length } });
    return r.data[0];
  }

  async #sendChat(message) {
    if (!message?.trim()) return null;
    const r = await this.api('POST', '/chat/messages', {
      body: { broadcaster_id: this.user.id, sender_id: this.user.id, message },
    });
    const d = r.data[0];
    if (!d.is_sent) throw new Error(d.drop_reason?.message || 'Сообщение не отправлено');
    return d;
  }

  // ---------- EventSub (чат и события в реальном времени) ----------

  #connectEventSub(url = EVENTSUB_URL, isReconnect = false) {
    if (!isReconnect) {
      this.#closeEventSub();
      this.eventsubStatus = 'connecting';
    }
    const ws = new WebSocket(url);
    if (!isReconnect) this.esWs = ws;

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      this.#onEventSub(ws, msg, isReconnect).catch((e) => this.#fail(e));
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (ws !== this.esWs) return; // заменён новым соединением
      this.esWs = null;
      clearTimeout(this.esWatchdog);
      if (!this.user) return;
      this.eventsubStatus = 'disconnected';
      this.emit('state');
      this.esRetry = setTimeout(() => this.#connectEventSub(), 5000);
    });
  }

  #closeEventSub() {
    clearTimeout(this.esRetry);
    clearTimeout(this.esWatchdog);
    const ws = this.esWs;
    this.esWs = null;
    ws?.terminate();
  }

  #touchWatchdog(ws) {
    if (ws !== this.esWs) return;
    clearTimeout(this.esWatchdog);
    // Если Twitch молчит дольше keepalive — соединение мертво, переподключаемся.
    this.esWatchdog = setTimeout(() => ws.terminate(), (this.esKeepalive + 10) * 1000);
  }

  async #onEventSub(ws, msg, isReconnect) {
    const type = msg.metadata?.message_type;
    if (type === 'session_welcome') {
      this.esKeepalive = msg.payload.session.keepalive_timeout_seconds || 10;
      if (isReconnect) {
        const old = this.esWs;
        this.esWs = ws;
        old?.terminate();
      } else {
        await this.#subscribeAll(msg.payload.session.id);
      }
      this.eventsubStatus = 'connected';
      this.emit('state');
    } else if (type === 'session_reconnect') {
      this.#connectEventSub(msg.payload.session.reconnect_url, true);
    } else if (type === 'notification') {
      this.#onNotification(msg.payload.subscription.type, msg.payload.event);
    } else if (type === 'revocation') {
      console.warn('[twitch] подписка отозвана:', msg.payload.subscription.type, msg.payload.subscription.status);
    }
    this.#touchWatchdog(ws);
  }

  async #subscribeAll(sessionId) {
    const uid = this.user.id;
    const subs = [
      ['channel.chat.message', '1', { broadcaster_user_id: uid, user_id: uid }],
      ['channel.follow', '2', { broadcaster_user_id: uid, moderator_user_id: uid }],
      ['channel.subscribe', '1', { broadcaster_user_id: uid }],
      ['channel.subscription.message', '1', { broadcaster_user_id: uid }],
      ['channel.subscription.gift', '1', { broadcaster_user_id: uid }],
      ['channel.cheer', '1', { broadcaster_user_id: uid }],
      ['channel.raid', '1', { to_broadcaster_user_id: uid }],
      ['stream.online', '1', { broadcaster_user_id: uid }],
      ['stream.offline', '1', { broadcaster_user_id: uid }],
      ['channel.update', '2', { broadcaster_user_id: uid }],
      ['channel.poll.begin', '1', { broadcaster_user_id: uid }],
      ['channel.poll.progress', '1', { broadcaster_user_id: uid }],
      ['channel.poll.end', '1', { broadcaster_user_id: uid }],
      ['channel.prediction.begin', '1', { broadcaster_user_id: uid }],
      ['channel.prediction.progress', '1', { broadcaster_user_id: uid }],
      ['channel.prediction.lock', '1', { broadcaster_user_id: uid }],
      ['channel.prediction.end', '1', { broadcaster_user_id: uid }],
    ];
    const failed = [];
    await Promise.all(subs.map(async ([type, version, condition]) => {
      try {
        await this.api('POST', '/eventsub/subscriptions', {
          body: { type, version, condition, transport: { method: 'websocket', session_id: sessionId } },
        });
      } catch (e) {
        failed.push(`${type}: ${e.message}`);
      }
    }));
    if (failed.length) {
      console.warn('[twitch] не удалось подписаться:\n  ' + failed.join('\n  '));
      this.error = `Часть событий недоступна (${failed.length})`;
    }
  }

  // data: { user, amount, message, tier } — нужно для алертов на экране стрима
  #pushEvent(kind, text, data = {}) {
    const ev = { kind, text, at: Date.now(), ...data };
    this.eventHistory.push(ev);
    if (this.eventHistory.length > EVENT_HISTORY) this.eventHistory.shift();
    this.emit('event', ev);
  }

  #onNotification(type, e) {
    const who = (anon, name) => (anon ? 'Аноним' : name);
    switch (type) {
      case 'channel.chat.message': {
        const m = {
          id: e.message_id,
          user: e.chatter_user_name,
          color: e.color,
          badges: (e.badges || []).map((b) => b.set_id),
          fragments: e.message.fragments,
          at: Date.now(),
        };
        this.chatHistory.push(m);
        if (this.chatHistory.length > CHAT_HISTORY) this.chatHistory.shift();
        this.emit('chat', m);
        break;
      }
      case 'channel.follow':
        this.#pushEvent('follow', `${e.user_name} теперь фолловер`, { user: e.user_name });
        break;
      case 'channel.subscribe':
        if (!e.is_gift) this.#pushEvent('sub', `${e.user_name} оформил подписку (тир ${e.tier / 1000})`, { user: e.user_name, tier: e.tier / 1000 });
        break;
      case 'channel.subscription.message':
        this.#pushEvent('resub', `${e.user_name} продлил подписку: ${e.cumulative_months} мес.${e.message?.text ? ` — «${e.message.text}»` : ''}`,
          { user: e.user_name, amount: e.cumulative_months, message: e.message?.text, tier: e.tier / 1000 });
        break;
      case 'channel.subscription.gift':
        this.#pushEvent('gift', `${who(e.is_anonymous, e.user_name)} подарил ${e.total} подпис${e.total === 1 ? 'ку' : 'ок'}`,
          { user: who(e.is_anonymous, e.user_name), amount: e.total });
        break;
      case 'channel.cheer':
        this.#pushEvent('cheer', `${who(e.is_anonymous, e.user_name)}: ${e.bits} битс${e.message ? ` — «${e.message}»` : ''}`,
          { user: who(e.is_anonymous, e.user_name), amount: e.bits, message: e.message });
        break;
      case 'channel.raid':
        this.#pushEvent('raid', `Рейд от ${e.from_broadcaster_user_name}: ${e.viewers} зрителей`,
          { user: e.from_broadcaster_user_name, amount: e.viewers });
        break;
      case 'stream.online':
        this.#pushEvent('online', 'Twitch: эфир начался');
        setTimeout(() => this.#refreshStream().catch(() => {}), 5000);
        break;
      case 'stream.offline':
        this.#pushEvent('offline', 'Twitch: эфир завершён');
        this.stream = { live: false };
        this.emit('state');
        break;
      case 'channel.poll.begin':
      case 'channel.poll.progress':
        this.poll = normPoll(e);
        this.emit('state');
        break;
      case 'channel.poll.end':
        this.poll = e.status === 'archived' ? null : normPoll(e, e.status);
        this.emit('state');
        break;
      case 'channel.prediction.begin':
      case 'channel.prediction.progress':
        this.prediction = normPrediction(e);
        this.emit('state');
        break;
      case 'channel.prediction.lock':
        this.prediction = normPrediction(e, 'LOCKED');
        this.emit('state');
        break;
      case 'channel.prediction.end':
        this.prediction = normPrediction(e, e.status);
        this.emit('state');
        break;
      case 'channel.update':
        this.channel = { ...this.channel, title: e.title, gameId: e.category_id, gameName: e.category_name };
        this.emit('state');
        break;
    }
  }
}
