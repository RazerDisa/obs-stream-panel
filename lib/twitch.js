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
  'channel:manage:clips',       // клип из записи эфира: заканчивается на моменте просьбы
  'moderator:manage:shoutouts',     // шаут-ауты
  'moderator:manage:announcements', // объявления в чате
  'moderator:manage:banned_users',  // баны и таймауты
  'moderator:manage:chat_messages', // удаление сообщений, очистка чата
  'moderator:manage:chat_settings', // медленный режим, только фолловеры и т. п.
  'channel:manage:redemptions',     // награды за баллы канала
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

// Понятные сообщения вместо ответов Twitch на английском.
function translateError(msg) {
  const m = String(msg || '');
  if (/shoutout.*(cooldown|wait)|too many|rate limit/i.test(m)) return 'Слишком часто: шаут-аут можно делать раз в 2 минуты, одному каналу — раз в час';
  if (/not live|is not streaming|must be live/i.test(m)) return 'Шаут-аут работает только во время эфира';
  if (/already banned/i.test(m)) return 'Зритель уже забанен';
  if (/not banned/i.test(m)) return 'Зритель не забанен';
  if (/cannot be banned|may not be banned|is a moderator|broadcaster/i.test(m) && /ban/i.test(m)) return 'Этого пользователя нельзя забанить (модератор или сам стример)';
  if (/missing scope|scope/i.test(m)) return 'Нет разрешения — войдите в Twitch заново (вкладка Twitch)';
  return m;
}
function rewardError(msg) {
  const m = String(msg || '');
  if (/client.id|not.*(own|created)|forbidden/i.test(m)) return 'Эту награду создали не в панели — Twitch разрешает менять её только на сайте Twitch';
  if (/duplicate/i.test(m)) return 'Награда с таким названием уже есть';
  if (/affiliate|partner/i.test(m)) return 'Награды за баллы есть только у компаньонов и партнёров Twitch';
  return translateError(m);
}
const fillShoutout = (tpl, v) => String(tpl).replace(/\{(\w+)\}/g, (x, k) => (k in v ? v[k] : x));

// Опросы и прогнозы приходят из Helix API и из EventSub в разном виде — приводим к одному.
function normPoll(p, status) {
  return {
    id: p.id,
    title: p.title,
    status: (status || p.status || 'ACTIVE').toUpperCase(),
    choices: (p.choices || []).map((c) => ({ id: c.id, title: c.title, votes: c.votes ?? 0, pointsVotes: c.channel_points_votes ?? 0 })),
    startedAt: ts(p.started_at),
    endsAt: ts(p.ends_at) ?? (p.started_at && p.duration ? ts(p.started_at) + p.duration * 1000 : null),
    // голосование за баллы: Helix — channel_points_voting_enabled/per_vote, EventSub — channel_points_voting{}
    pointsPerVote: (p.channel_points_voting_enabled ?? p.channel_points_voting?.is_enabled)
      ? (p.channel_points_per_vote ?? p.channel_points_voting?.amount_per_vote ?? 0) : 0,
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
    startedAt: ts(p.created_at ?? p.started_at),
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
    // Как Twitch понимает vod_offset в «клипе из записи»: 'end' — точка конца клипа (так в описании API),
    // 'start' — точка начала. Узнаём по первому клипу (Get Clips отдаёт, откуда клип начался) и запоминаем.
    this.clipModePath = tokenPath ? tokenPath.replace(/[^\/\\]+$/, 'twitch-clip-mode.json') : null;
    this.vodOffsetMode = null;
    try { this.vodOffsetMode = JSON.parse(fs.readFileSync(this.clipModePath, 'utf8')).mode || null; } catch { /* ещё не знаем */ }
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
    this.topics = new Set(); // события EventSub, на которые удалось подписаться
  }

  hasTopic(type) { return this.topics.has(type); }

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
      case 'checkVodClip': return this.#checkVodClip(p);
      // цели и статистика
      case 'followersTotal': return this.#followersTotal();
      case 'followedAt': return this.#followedAt(p);
      case 'subscribersTotal': return this.#subscribersTotal();
      case 'allFollowers': return this.#allFollowers(p.limit);
      case 'clipsBetween': return this.#clipsBetween(p.from, p.to);
      case 'currentVod': return this.#currentVod();
      // модерация и шаут-ауты
      case 'shoutout': return this.#shoutout(p);
      case 'announce': return this.#announce(p.message, p.color);
      case 'deleteMessage': return this.#mod('DELETE', '/moderation/chat', { message_id: p.messageId });
      case 'clearChat': return this.#mod('DELETE', '/moderation/chat');
      case 'ban': return this.#ban(p);
      case 'unban': return this.#unban(p);
      case 'getChatSettings': return this.#chatSettings();
      case 'updateChatSettings': return this.#chatSettings(p.settings);
      // награды за баллы канала
      case 'listRewards': return this.#listRewards();
      case 'createReward': return this.#saveReward(null, p);
      case 'updateReward': return this.#saveReward(p.rewardId, p);
      case 'deleteReward': return this.#deleteReward(p.rewardId);
      case 'redemption': return this.#redemption(p);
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
    // Голосование за баллы канала: первый голос бесплатный, каждый следующий стоит pointsPerVote баллов
    const pts = Number(pointsPerVote) || 0;
    if (pts) {
      if (!Number.isInteger(pts) || pts < 1 || pts > 1_000_000) throw new Error('Цена голоса — целое число баллов от 1 до 1 000 000');
      body.channel_points_voting_enabled = true;
      body.channel_points_per_vote = pts;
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

  // ---------- Модерация и шаут-ауты ----------

  #needUser() { if (!this.user) throw new Error('Войдите в Twitch'); }

  // Запрос от имени модератора (стример — модератор своего канала).
  async #mod(method, apiPath, query = {}, body) {
    this.#needUser();
    try {
      return await this.api(method, apiPath, { query: { broadcaster_id: this.user.id, moderator_id: this.user.id, ...query }, body });
    } catch (e) {
      throw new Error(translateError(e.message));
    }
  }

  async userByLogin(login) {
    const l = String(login || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(l)) throw new Error('Неверный ник: только латиница, цифры и «_»');
    const r = await this.api('GET', '/users', { query: { login: l } });
    const u = r.data?.[0];
    if (!u) throw new Error(`Канал ${l} не найден`);
    return { id: u.id, login: u.login, name: u.display_name };
  }

  // Шаут-аут: карточка канала в чате Twitch. Можно добавить объявление со ссылкой и игрой.
  async #shoutout({ userId, login, announce, text }) {
    this.#needUser();
    const u = userId ? { id: userId, login, name: login } : await this.userByLogin(login);
    if (u.id === this.user.id) throw new Error('Нельзя сделать шаут-аут самому себе');
    let shoutError = null;
    try {
      await this.#mod('POST', '/chat/shoutouts', { from_broadcaster_id: this.user.id, to_broadcaster_id: u.id, broadcaster_id: undefined });
    } catch (e) { shoutError = e; }
    if (announce) {
      const ch = (await this.api('GET', '/channels', { query: { broadcaster_id: u.id } }).catch(() => null))?.data?.[0] || {};
      const msg = fillShoutout(text || 'Заходите к {name}: twitch.tv/{login}. Последняя игра — {game}', {
        name: ch.broadcaster_name || u.name || u.login, login: ch.broadcaster_login || u.login, game: ch.game_name || 'неизвестно',
      });
      await this.#announce(msg, 'purple');
    }
    // Объявление ушло, а сам шаут-аут нет — сообщаем об этом.
    if (shoutError) throw shoutError;
    return u;
  }

  async #announce(message, color = 'primary') {
    const text = String(message || '').trim().slice(0, 500);
    if (!text) throw new Error('Пустое объявление');
    return this.#mod('POST', '/chat/announcements', {}, { message: text, color });
  }

  async #ban({ userId, login, duration, reason }) {
    const id = userId || (await this.userByLogin(login)).id;
    const data = { user_id: id, reason: String(reason || '').slice(0, 500) };
    if (Number(duration) > 0) data.duration = Math.min(1209600, Math.round(Number(duration)));
    return this.#mod('POST', '/moderation/bans', {}, { data });
  }

  async #unban({ userId, login }) {
    const id = userId || (await this.userByLogin(login)).id;
    return this.#mod('DELETE', '/moderation/bans', { user_id: id });
  }

  async #chatSettings(patch) {
    const keys = ['slow_mode', 'slow_mode_wait_time', 'follower_mode', 'follower_mode_duration', 'subscriber_mode', 'emote_mode', 'unique_chat_mode'];
    let body;
    if (patch) body = Object.fromEntries(Object.entries(patch).filter(([k]) => keys.includes(k)));
    const r = await this.#mod(patch ? 'PATCH' : 'GET', '/chat/settings', {}, body);
    const d = r?.data?.[0] || {};
    return Object.fromEntries(keys.map((k) => [k, d[k] ?? null]));
  }

  // ---------- Награды за баллы канала ----------
  // Менять и отмечать выполненными Twitch даёт только награды, созданные этой панелью.

  async #listRewards() {
    this.#needUser();
    const q = { broadcaster_id: this.user.id };
    let all;
    let own = [];
    try {
      [all, own] = await Promise.all([
        this.api('GET', '/channel_points/custom_rewards', { query: q }),
        this.api('GET', '/channel_points/custom_rewards', { query: { ...q, only_manageable_rewards: 'true' } }).catch(() => ({ data: [] })),
      ]);
    } catch (e) {
      throw new Error(/affiliate|partner/i.test(e.message) ? 'Награды за баллы есть только у компаньонов и партнёров Twitch' : translateError(e.message));
    }
    const mine = new Set((own.data || []).map((r) => r.id));
    return (all.data || []).map((r) => ({
      id: r.id, title: r.title, cost: r.cost, prompt: r.prompt || '', inputRequired: r.is_user_input_required,
      enabled: r.is_enabled, paused: r.is_paused, color: r.background_color,
      image: r.image?.url_2x || r.default_image?.url_2x || '', manageable: mine.has(r.id),
      cooldown: r.global_cooldown_setting?.is_enabled ? r.global_cooldown_setting.global_cooldown_seconds : 0,
      skipQueue: r.should_redemptions_skip_request_queue,
    })).sort((a, b) => a.cost - b.cost);
  }

  async #saveReward(rewardId, p) {
    this.#needUser();
    const body = {};
    if (p.title != null) body.title = String(p.title).trim().slice(0, 45);
    if (p.cost != null) body.cost = Math.max(1, Math.round(Number(p.cost) || 1));
    if (p.prompt != null) body.prompt = String(p.prompt).slice(0, 200);
    if (p.inputRequired != null) body.is_user_input_required = !!p.inputRequired;
    if (p.enabled != null) body.is_enabled = !!p.enabled;
    if (p.paused != null) body.is_paused = !!p.paused;
    if (p.color && /^#[0-9a-f]{6}$/i.test(p.color)) body.background_color = p.color;
    if (p.cooldown != null) {
      const c = Math.round(Number(p.cooldown) || 0);
      body.is_global_cooldown_enabled = c > 0;
      if (c > 0) body.global_cooldown_seconds = Math.min(604800, c);
    }
    if (p.skipQueue != null) body.should_redemptions_skip_request_queue = !!p.skipQueue;
    if (!rewardId && !body.title) throw new Error('Введите название награды');
    try {
      const r = rewardId
        ? await this.api('PATCH', '/channel_points/custom_rewards', { query: { broadcaster_id: this.user.id, id: rewardId }, body })
        : await this.api('POST', '/channel_points/custom_rewards', { query: { broadcaster_id: this.user.id }, body });
      return r?.data?.[0]?.id || rewardId;
    } catch (e) {
      throw new Error(rewardError(e.message));
    }
  }

  async #deleteReward(rewardId) {
    this.#needUser();
    try {
      await this.api('DELETE', '/channel_points/custom_rewards', { query: { broadcaster_id: this.user.id, id: rewardId } });
    } catch (e) { throw new Error(rewardError(e.message)); }
    return null;
  }

  // Отметить активацию выполненной или вернуть баллы зрителю.
  async #redemption({ rewardId, redemptionId, status }) {
    this.#needUser();
    if (!['FULFILLED', 'CANCELED'].includes(status)) throw new Error('Неверный статус');
    try {
      await this.api('PATCH', '/channel_points/custom_rewards/redemptions', {
        query: { broadcaster_id: this.user.id, reward_id: rewardId, id: redemptionId }, body: { status },
      });
    } catch (e) { throw new Error(rewardError(e.message)); }
    const ev = this.eventHistory.find((x) => x.redemptionId === redemptionId);
    if (ev) { ev.status = status; this.emit('redemptionStatus', { redemptionId, status }); }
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

  // Клип из `duration` секунд эфира (Twitch: от 5 до 60 с, шаг 0,1, по умолчанию 30).
  // endAt — момент, на котором клип должен закончиться (просьба стримера, кнопка).
  // Обычный клип Twitch (POST /clips) снимается с момента запроса — туда попадает то, что было ПОСЛЕ просьбы.
  // Поэтому сначала режем клип из записи эфира (POST /videos/clips): там задаётся точка конца клипа.
  // Если запись недоступна (VOD выключены, нет разрешения, Twitch отказал): по умолчанию — ошибка с причиной,
  // а обычный клип (то, что ПОСЛЕ просьбы) — только если стример это разрешил (liveFallback).
  // vodOffset — точка конца клипа в записи (позиция маркера Twitch — самая точная);
  // иначе streamTime — сколько мс эфир шёл к этому моменту по OBS.
  clipLiveFallback = false;

  async #createClip({ duration, title, endAt, streamTime, vodOffset, liveFallback } = {}) {
    if (!this.user) throw new Error('Не выполнен вход в Twitch');
    const d = clipDuration(Number(duration) > 0 ? Number(duration) : 30);
    const name = title?.trim() ? title.trim().slice(0, 100) : undefined;
    let fallback = null;
    if (endAt) {
      try {
        return await this.#clipFromVod({ duration: d, title: name, endAt: Number(endAt), streamTime, vodOffset });
      } catch (e) {
        fallback = e.message;
        if (!(liveFallback ?? this.clipLiveFallback)) throw new Error(`клип из записи эфира не создан — ${e.message}`);
      }
    }
    const query = { broadcaster_id: this.user.id, duration: d };
    if (name) query.title = name;
    const r = await this.api('POST', '/clips', { query });
    const c = r.data[0];
    return { id: c.id, editUrl: c.edit_url, duration: d, source: 'live', fallback };
  }

  // Конец записи появляется на Twitch с задержкой — пробуем несколько раз.
  vodClipDelays = [3000, 10000, 20000, 30000];

  async #clipFromVod({ duration, title, endAt, streamTime, vodOffset }) {
    if (this.missingScopes.includes('channel:manage:clips')) {
      throw new Error('нужно новое разрешение Twitch на клипы: вкладка «Twitch» → «Выйти» и войдите снова');
    }
    const vod = await this.#currentVod();
    const start = vod?.createdAt ? Date.parse(vod.createdAt) : NaN;
    if (!vod || !(start <= endAt) || !this.stream?.live) {
      throw new Error('запись эфира недоступна (включите «Сохранять прошедшие трансляции» в настройках канала Twitch)');
    }
    const offset = Number.isFinite(vodOffset) && vodOffset > 0 ? Math.floor(vodOffset)
      : Math.floor((Number.isFinite(streamTime) && streamTime > 0 ? streamTime : endAt - start) / 1000);
    if (offset <= duration) throw new Error('эфир идёт меньше, чем длина клипа');
    return this.#vodClipAt({ vodId: vod.id, end: offset, duration, title });
  }

  async #vodClipAt({ vodId, end, duration, title }) {
    const sent = this.vodOffsetMode === 'start' ? Math.max(0, end - Math.ceil(duration)) : end;
    const query = { broadcaster_id: this.user.id, editor_id: this.user.id, vod_id: vodId, vod_offset: sent, duration };
    if (title) query.title = title;
    let last;
    for (const wait of this.vodClipDelays) {
      await new Promise((r) => setTimeout(r, wait));
      try {
        const r = await this.api('POST', '/videos/clips', { query });
        const c = r?.data?.[0];
        if (!c?.id) throw new Error('Twitch не вернул клип');
        return { id: c.id, editUrl: c.edit_url || null, duration, source: 'vod', vodOffset: end, vodId, sentOffset: sent, mode: this.vodOffsetMode || 'end' };
      } catch (e) {
        last = e;
        if (/scope|permission|authori[sz]|forbidden|not allowed/i.test(e.message)) break; // ждать бесполезно
      }
    }
    throw new Error(`клип из записи не создан: ${last?.message || 'нет ответа'}`);
  }

  // Когда зритель зафолловил канал: время в мс или null, если не фолловит
  async #followedAt({ userId, login } = {}) {
    this.#needUser();
    let id = userId;
    if (!id && login) id = (await this.api('GET', '/users', { query: { login } })).data?.[0]?.id;
    if (!id) return null;
    const r = await this.api('GET', '/channels/followers', { query: { broadcaster_id: this.user.id, user_id: id } });
    const at = r.data?.[0]?.followed_at;
    return at ? Date.parse(at) : null;
  }

  // Число фолловеров канала (без списка)
  async #followersTotal() {
    this.#needUser();
    const r = await this.api('GET', '/channels/followers', { query: { broadcaster_id: this.user.id, first: 1 } });
    return r.total ?? 0;
  }

  // Число платных подписчиков (с подарочными); points — «очки сабов» для целей Twitch
  async #subscribersTotal() {
    this.#needUser();
    const r = await this.api('GET', '/subscriptions', { query: { broadcaster_id: this.user.id, first: 1 } });
    // сам стример тоже считается подписчиком своего канала — Twitch так и показывает в цели
    return { total: r.total ?? 0, points: r.points ?? 0 };
  }

  // Полный список фолловеров (для поиска отписавшихся). Twitch отдаёт по 100 за запрос.
  async #allFollowers(limit = 50000) {
    this.#needUser();
    const out = [];
    let after;
    do {
      const r = await this.api('GET', '/channels/followers', { query: { broadcaster_id: this.user.id, first: 100, after } });
      for (const f of r.data || []) out.push({ id: f.user_id, login: f.user_login, name: f.user_name, followedAt: Date.parse(f.followed_at) || null });
      after = r.pagination?.cursor;
      if (out.length >= limit) return { list: out, complete: false };
    } while (after);
    return { list: out, complete: true };
  }

  // Клипы канала за время эфира (кто угодно мог их сделать)
  // Последняя запись эфира (во время стрима — текущая), если на канале сохраняются VOD
  async #currentVod() {
    this.#needUser();
    const r = await this.api('GET', '/videos', { query: { user_id: this.user.id, type: 'archive', first: 1 } });
    const v = r.data?.[0];
    return v ? { id: v.id, url: v.url, createdAt: v.created_at } : null;
  }

  async #clipsBetween(from, to) {
    this.#needUser();
    const r = await this.api('GET', '/clips', {
      query: { broadcaster_id: this.user.id, started_at: new Date(from).toISOString(), ended_at: new Date(to || Date.now()).toISOString(), first: 100 },
    });
    return (r.data || []).map((c) => ({ id: c.id, url: c.url, title: c.title, creator: c.creator_name, views: c.view_count, duration: c.duration, thumbnail: c.thumbnail_url, at: Date.parse(c.created_at) }));
  }

  // Готовый клип из записи: проверяем, где он на самом деле начался. Если Twitch принял vod_offset
  // за НАЧАЛО (клип вышел из того, что было ПОСЛЕ просьбы) — запоминаем это и режем клип заново, правильно.
  // Возвращает новый клип или null, если всё в порядке (или проверить нельзя).
  async #checkVodClip({ clip, end, sentOffset, duration, vodId, title, mode } = {}) {
    const start = Number(clip?.vodOffset);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !vodId || mode === 'start') return null;
    const d = Number(clip.duration) || Number(duration) || 30;
    const asEnd = Math.abs(start - (end - d)); // клип закончился на просьбе — правильно
    const asStart = Math.abs(start - sentOffset); // клип начался на просьбе — неправильно
    if (asEnd <= 3 && asEnd < asStart) { this.#saveClipMode('end'); return null; }
    if (!(asStart <= 3 && asStart < asEnd)) return null;
    this.#saveClipMode('start');
    return this.#vodClipAt({ vodId, end, duration: Number(duration) || d, title });
  }

  #saveClipMode(mode) {
    if (this.vodOffsetMode === mode) return;
    this.vodOffsetMode = mode;
    try { if (this.clipModePath) fs.writeFileSync(this.clipModePath, JSON.stringify({ mode })); } catch { /* не страшно */ }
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
    // запоминаем, чтобы отличить сообщения панели от того, что стример пишет сам
    (this.panelSent ||= []).push(message.trim());
    if (this.panelSent.length > 30) this.panelSent.shift();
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
      ['channel.channel_points_custom_reward_redemption.add', '1', { broadcaster_user_id: uid }],
      ['channel.chat.message_delete', '1', { broadcaster_user_id: uid, user_id: uid }],
      ['channel.chat.clear_user_messages', '1', { broadcaster_user_id: uid, user_id: uid }],
      ['channel.chat.clear', '1', { broadcaster_user_id: uid, user_id: uid }],
    ];
    const failed = [];
    this.topics = new Set();
    await Promise.all(subs.map(async ([type, version, condition]) => {
      try {
        await this.api('POST', '/eventsub/subscriptions', {
          body: { type, version, condition, transport: { method: 'websocket', session_id: sessionId } },
        });
        this.topics.add(type);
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

  #markDeleted(match, info) {
    for (const m of this.chatHistory) if (match(m)) m.deleted = true;
    this.emit('chatDelete', info);
  }

  #onNotification(type, e) {
    const who = (anon, name) => (anon ? 'Аноним' : name);
    switch (type) {
      case 'channel.chat.message': {
        const m = {
          id: e.message_id,
          user: e.chatter_user_name,
          login: e.chatter_user_login,
          userId: e.chatter_user_id,
          text: e.message?.text || '',
          color: e.color,
          badges: (e.badges || []).map((b) => b.set_id),
          fragments: e.message.fragments,
          at: Date.now(),
        };
        const own = this.user && m.userId === this.user.id ? (this.panelSent || []).indexOf(m.text.trim()) : -1;
        if (own >= 0) { this.panelSent.splice(own, 1); m.fromPanel = true; }
        this.chatHistory.push(m);
        if (this.chatHistory.length > CHAT_HISTORY) this.chatHistory.shift();
        this.emit('chat', m);
        break;
      }
      // Модерация: удалённые сообщения скрываются во всех панелях.
      case 'channel.chat.message_delete':
        this.#markDeleted((m) => m.id === e.message_id, { ids: [e.message_id] });
        break;
      case 'channel.chat.clear_user_messages':
        this.#markDeleted((m) => m.userId === e.target_user_id, { userId: e.target_user_id });
        break;
      case 'channel.chat.clear':
        this.#markDeleted(() => true, { all: true });
        break;
      case 'channel.channel_points_custom_reward_redemption.add':
        this.#pushEvent('reward', `${e.user_name}: «${e.reward.title}» (${e.reward.cost})${e.user_input ? ` — «${e.user_input}»` : ''}`, {
          user: e.user_name, login: e.user_login, userId: e.user_id, amount: e.reward.cost, message: e.user_input || '',
          rewardId: e.reward.id, rewardTitle: e.reward.title, redemptionId: e.id, status: String(e.status || '').toUpperCase(),
        });
        break;
      case 'channel.follow':
        this.#pushEvent('follow', `${e.user_name} теперь фолловер`, { user: e.user_name, login: e.user_login, userId: e.user_id });
        break;
      case 'channel.subscribe':
        if (!e.is_gift) this.#pushEvent('sub', `${e.user_name} оформил подписку (тир ${e.tier / 1000})`, { user: e.user_name, login: e.user_login, userId: e.user_id, tier: e.tier / 1000 });
        break;
      case 'channel.subscription.message':
        this.#pushEvent('resub', `${e.user_name} продлил подписку: ${e.cumulative_months} мес.${e.message?.text ? ` — «${e.message.text}»` : ''}`,
          { user: e.user_name, login: e.user_login, userId: e.user_id, amount: e.cumulative_months, message: e.message?.text, tier: e.tier / 1000 });
        break;
      case 'channel.subscription.gift':
        this.#pushEvent('gift', `${who(e.is_anonymous, e.user_name)} подарил ${e.total} подпис${e.total === 1 ? 'ку' : 'ок'}`,
          { user: who(e.is_anonymous, e.user_name), login: e.is_anonymous ? '' : e.user_login, amount: e.total, tier: e.tier / 1000 });
        break;
      case 'channel.cheer':
        this.#pushEvent('cheer', `${who(e.is_anonymous, e.user_name)}: ${e.bits} битс${e.message ? ` — «${e.message}»` : ''}`,
          { user: who(e.is_anonymous, e.user_name), login: e.is_anonymous ? '' : e.user_login, amount: e.bits, message: e.message });
        break;
      case 'channel.raid':
        this.#pushEvent('raid', `Рейд от ${e.from_broadcaster_user_name}: ${e.viewers} зрителей`,
          { user: e.from_broadcaster_user_name, login: e.from_broadcaster_user_login, userId: e.from_broadcaster_user_id, amount: e.viewers });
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
