'use strict';
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { TwitchChat } = require('./twitch');
const { synthesize, plan } = require('./tts');
const { EFFECTS } = require('./effects');
const media = require('./media');
const { cleanMessage, removeEmotes } = require('./textfilter');

const ACCESS_RANK = { everyone: 0, followers: 1, subscribers: 2, vip: 3, moderators: 4 };
const FOLLOW_NO_CACHE_MS = 30_000; // «не фолловит» перепроверяем через 30 с — зритель мог только что зафолловить
const HISTORY_SIZE = 50;
const LOG_SIZE = 200;

const ALERT_TITLES = { cheer: 'Битсы', follow: 'Фоллов', sub: 'Подписка', resub: 'Переподписка', subgift: 'Подарок', submysterygift: 'Подарки', raid: 'Рейд', reward: 'Награда' };

function tierName(tier) {
  return { Prime: 'Prime', 1: 'первого уровня', 2: 'второго уровня', 3: 'третьего уровня' }[tier || '1'] || 'первого уровня';
}

/** 1 месяц, 2 месяца, 5 месяцев */
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  const w = a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
  return `${n} ${w}`;
}

function fillTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)).replace(/\s+/g, ' ').trim();
}

function userRank(m) {
  if (m.isMod || m.isBroadcaster) return 4;
  if (m.isVip) return 3;
  if (m.isSub) return 2;
  return 0;
}

class App extends EventEmitter {
  constructor(settings) {
    super();
    this.settings = settings;
    this.chat = new TwitchChat();
    this.queue = [];
    this.current = null;
    this.history = [];
    this.logs = [];
    this.audio = new Map();        // id -> Buffer mp3
    this.lastByUser = new Map();   // login -> timestamp
    this.follows = new Map();      // login -> { at: время фоллова | null, checked }
    this.followCheck = null;       // async (m) => время фоллова (мс) или null; задаёт сервер
    this.lastFinishedAt = 0;
    // микрофон стримера (уровни из OBS): когда последний раз говорил и когда пришли данные
    this.mic = { name: '', lastLoudAt: 0, seenAt: 0, inputs: [], waiting: false };
    this.players = 0;
    this.chatStatus = { status: 'disconnected', detail: '', channel: '' };
    this.safetyTimer = null;
    this.tickTimer = null;

    this.chat.on('status', (s) => {
      this.chatStatus = s;
      this.log('system', `Twitch: ${{ connected: 'подключено к #' + s.channel, connecting: 'подключение…', reconnecting: 'переподключение ' + s.detail, disconnected: 'отключено' + (s.detail ? ` (${s.detail})` : '') }[s.status]}`);
      this.emit('state');
    });
    this.chat.on('log', (t) => this.log('system', t));
    this.chat.on('message', (m) => this.onChatMessage(m));
    this.chat.on('usernotice', (n) => this.onUserNotice(n));
    this.chat.on('deleted', ({ msgId }) => this.settings.get('syncModeration') && this.removeWhere((i) => i.msgId === msgId, 'сообщение удалено модератором'));
    this.chat.on('cleared', ({ login }) => {
      if (!this.settings.get('syncModeration')) return;
      if (login) this.removeWhere((i) => i.login === login, `${login} получил таймаут/бан`);
      else this.removeWhere(() => true, 'чат очищен модератором');
    });

    settings.onChange((keys) => {
      if (keys.some((k) => ['channel', 'botUsername', 'botToken'].includes(k))) this.connectChat();
      if (keys.includes('paused') && !settings.get('paused')) this.tick();
      this.emit('settings');
    });

    // периодическая проверка очереди (задержка, кулдаун)
    this.tickTimer = setInterval(() => this.tick(), 500);
  }

  connectChat() {
    const s = this.settings.data;
    this.chat.connect({ channel: s.channel, username: s.botUsername, token: s.botToken });
  }

  log(type, text) {
    const entry = { time: Date.now(), type, text };
    this.logs.push(entry);
    if (this.logs.length > LOG_SIZE) this.logs.shift();
    this.emit('log', entry);
  }

  reply(text) {
    if (this.settings.get('replyInChat')) this.chat.say(text);
  }

  // ---------------- Обработка чата ----------------

  onChatMessage(m) {
    const s = this.settings.data;
    const login = m.login.toLowerCase();
    if (s.bannedUsers.includes(login)) return;

    const raw = m.text;
    const trimmed = raw.trim();
    const [first, ...restWords] = trimmed.split(/\s+/);
    const cmd = (first || '').toLowerCase();
    const args = restWords;

    if (m.isMod && cmd === s.modCommand.toLowerCase()) return this.modCommand(m, args);
    if (cmd === s.voicesCommand.toLowerCase()) return this.cmdVoices(m);
    if (cmd === s.voiceCommand.toLowerCase()) return this.cmdVoice(m, args);

    // --- определяем, нужно ли озвучивать ---
    const isReward = Boolean(s.rewardId) && m.rewardId === s.rewardId;
    const isBits = s.minBits > 0 && m.bits >= s.minBits;
    const paid = isReward || isBits;
    if (m.rewardId && !isReward) this.log('system', `Награда с текстом от ${m.displayName}, ID: ${m.rewardId}`);
    // награды из вкладки «Награды»: если EventSub не подключён, награды с текстом ловим через чат
    if (m.rewardId && !this.rewardsViaEventSub) {
      const r = this.findReward(m.rewardId, '');
      if (r) this.onRedemption({ login, displayName: m.displayName, rewardId: m.rewardId, rewardTitle: r.title, input: m.text });
    }

    // смайлы удаляем по исходному тексту — позиции в теге emotes относятся к нему
    let text = s.removeEmotes && m.emotes ? removeEmotes(raw, m.emotes) : raw;
    text = text.trim();
    const hasPrefix = s.prefix && text.startsWith(s.prefix);
    if (hasPrefix) text = text.slice(s.prefix.length);
    else if (!paid) return;
    if (!paid && !s.prefixEnabled) return;

    if (!s.enabled) return this.log('reject', `${m.displayName}: озвучка выключена`);

    const need = ACCESS_RANK[s.accessLevel] ?? 0;
    const rank = userRank(m);
    const ctx = { text, login, paid, isReward, isBits };
    if (!(paid && s.paidBypassAccess) && rank < need) {
      // уровень «фолловеры»: подписчики, VIP и модераторы проходят сразу, остальных проверяем через Twitch
      if (s.accessLevel !== 'followers') return this.log('reject', `${m.displayName}: нет доступа (${s.accessLevel})`);
      return this.checkFollower(m).then((ok) => { if (ok) this.admitChat(m, ctx); });
    }
    return this.admitChat(m, ctx);
  }

  /** Фолловит ли зритель канал (и достаточно ли давно). Отказ пишет в журнал. */
  async checkFollower(m) {
    const s = this.settings.data;
    const login = m.login.toLowerCase();
    const now = Date.now();
    let c = this.follows.get(login);
    if (!c || (c.at == null && now - c.checked > FOLLOW_NO_CACHE_MS)) {
      if (!this.followCheck) { this.log('reject', `${m.displayName}: не удалось проверить фоллов (нет входа в Twitch)`); return false; }
      try {
        c = { at: await this.followCheck(m), checked: now };
        this.follows.set(login, c);
      } catch (e) {
        this.log('error', `Проверка фоллова ${m.displayName}: ${e.message}`);
        return false;
      }
    }
    if (c.at == null) { this.log('reject', `${m.displayName}: не фолловит канал`); return false; }
    const minMs = (s.followMinutes || 0) * 60_000;
    const age = Date.now() - c.at;
    if (age < minMs) {
      const left = Math.ceil((minMs - age) / 60_000);
      this.log('reject', `${m.displayName}: фолловит меньше ${s.followMinutes} мин (ещё ${left} мин)`);
      return false;
    }
    return true;
  }

  /** Зритель прошёл проверку доступа: кулдаун и в очередь */
  admitChat(m, { text, login, paid, isReward, isBits }) {
    const s = this.settings.data;
    const now = Date.now();
    const skipCooldown = paid || (m.isMod && s.modsBypassCooldown);
    if (!skipCooldown && s.userCooldown > 0) {
      const last = this.lastByUser.get(login) || 0;
      const left = Math.ceil((last + s.userCooldown * 1000 - now) / 1000);
      if (left > 0) return this.log('reject', `${m.displayName}: кулдаун ещё ${left} с`);
    }

    const source = isReward ? 'reward' : isBits ? 'bits' : 'chat';
    const res = this.enqueue({
      text, login, displayName: m.displayName, msgId: m.id, bits: m.bits, source, bypassLimit: paid,
      allowInline: s.allowInlineVoice,
    });
    if (res.ok) this.lastByUser.set(login, now);
  }

  // ---------------- Уведомления: фолловы, подписки, рейды, награды ----------------

  onUserNotice(n) {
    const s = this.settings.data;
    const kind = n.kind;
    const conf = s.alerts[kind];
    if (!conf || !conf.enabled) return;
    if (kind === 'subgift' && n.partOfMassGift) return; // подарок из «пачки» объявляется одной фразой
    if (kind === 'raid' && n.viewers < conf.minViewers) return;
    const anon = !n.login || n.login === 'ananonymousgifter';
    const user = kind === 'raid' ? (n.raider || n.displayName) : anon ? 'Аноним' : n.displayName;
    let message = '';
    if (kind === 'resub' && conf.readMessage && n.text && !s.bannedUsers.includes(n.login)) {
      const raw = s.removeEmotes && n.emotes ? removeEmotes(n.text, n.emotes) : n.text;
      const c = cleanMessage(raw, {}, s);
      if (!c.blocked) message = c.text;
    }
    const months = n.months || 1;
    const vars = {
      user, tier: n.tier || '1', tierName: tierName(n.tier), months, monthsText: plural(months, 'месяц', 'месяца', 'месяцев'),
      streak: n.streak || months, recipient: n.recipient || 'зрителю',
      count: n.giftCount || 1, countText: plural(n.giftCount || 1, 'подписку', 'подписки', 'подписок'),
      viewers: n.viewers || 0, viewersText: plural(n.viewers || 0, 'зритель', 'зрителя', 'зрителей'), message,
    };
    // большой рейд — свои видео и звук
    let media = { media: conf.media, sound: conf.sound };
    if (kind === 'raid' && conf.bigViewers > 0 && n.viewers >= conf.bigViewers && (conf.bigMedia || conf.bigSound)) {
      media = { media: conf.bigMedia || conf.media, sound: conf.bigSound || conf.sound };
    }
    this.enqueueAlert({ kind, conf: { ...conf, ...media }, text: fillTemplate(conf.text, vars), displayName: user, login: n.login, msgId: n.id });
  }

  onFollow(f) {
    const conf = this.settings.data.alerts.follow;
    if (!conf.enabled || this.settings.data.bannedUsers.includes(f.login)) return;
    // Twitch иногда присылает повтор, если зритель отписался и подписался снова — объявляем один раз за сессию
    this.followed = this.followed || new Set();
    if (this.followed.has(f.login)) return;
    this.followed.add(f.login);
    this.enqueueAlert({ kind: 'follow', conf, text: fillTemplate(conf.text, { user: f.displayName }), displayName: f.displayName, login: f.login });
  }

  /** Найти настроенную награду: по ID, иначе по названию */
  findReward(rewardId, title) {
    const list = this.settings.data.rewards.filter((r) => r.enabled);
    return list.find((r) => r.rewardId && r.rewardId === rewardId)
      || list.find((r) => !r.rewardId && r.title && r.title.toLowerCase() === String(title || '').toLowerCase()) || null;
  }

  onRedemption(r) {
    const conf = this.findReward(r.rewardId, r.rewardTitle);
    if (!conf) return;
    const s = this.settings.data;
    let input = '';
    if (conf.readInput && r.input && !s.bannedUsers.includes(r.login)) {
      const c = cleanMessage(r.input, {}, s);
      if (!c.blocked) input = c.text;
    }
    const text = fillTemplate(conf.text, { user: r.displayName, reward: r.rewardTitle || conf.title, input, cost: r.cost || '' });
    this.enqueueAlert({ kind: 'reward', conf, text, displayName: r.displayName, login: r.login, title: r.rewardTitle || conf.title });
  }

  /** Уведомление в очередь: без фильтров, кулдаунов и задержки */
  enqueueAlert({ kind, conf, text, displayName, login = '', msgId = null, title = '' }) {
    const s = this.settings.data;
    const voice = this.settings.findVoice(s.alertVoice) || this.settings.defaultVoice();
    if (!voice && conf.speak) return this.reject(displayName, 'нет ни одного включённого голоса');
    const item = {
      id: crypto.randomUUID(), msgId, login, displayName, source: kind, alert: true, title,
      text: Array.from(text).slice(0, 400).join(''),
      voiceId: voice?.id || '', createdAt: Date.now(), readyAt: Date.now(),
      alertCfg: { media: conf.media || '', sound: conf.sound || '', volume: conf.volume ?? 80, duration: conf.duration || 8, speak: conf.speak !== false },
    };
    if (!item.text && !item.alertCfg.media && !item.alertCfg.sound) return { ok: false };
    if (s.alertsFirst) {
      // после других уведомлений, но раньше обычных сообщений
      const idx = this.queue.findIndex((i) => !i.alert);
      this.queue.splice(idx === -1 ? this.queue.length : idx, 0, item);
    } else this.queue.push(item);
    this.log('accept', `${ALERT_TITLES[kind] || 'Уведомление'}: ${item.text || title || '(видео)'}`);
    this.emit('state');
    this.prefetch();
    this.tick();
    return { ok: true, item };
  }

  /**
   * Добавить сообщение в очередь.
   * @returns {{ok: boolean, reason?: string, item?: object}}
   */
  enqueue({ text, login, displayName, msgId = null, bits = 0, source = 'chat', voiceId = null, bypassLimit = false, allowInline = true }) {
    const s = this.settings.data;
    let voice = voiceId ? this.settings.findVoice(voiceId) : null;

    // "!!! [бурундук] текст" — голос только для этого сообщения
    const inline = allowInline && text.match(/^\s*\[([^\]]{1,30})\]\s*/);
    if (inline) {
      const v = this.settings.findVoice(inline[1]);
      if (v) {
        text = text.slice(inline[0].length);
        // у зрителя с закреплённым голосом голос на одно сообщение не меняется
        if (!this.settings.isLocked(login)) voice = v;
      }
    }
    if (!voice) voice = this.settings.voiceForUser(login);
    if (!voice) return this.reject(displayName, 'нет ни одного включённого голоса');

    const cleaned = cleanMessage(text, { bits }, s);
    if (cleaned.blocked) return this.reject(displayName, cleaned.reason);

    if (!bypassLimit && this.queue.length >= s.maxQueue) return this.reject(displayName, 'очередь заполнена');

    const item = {
      id: crypto.randomUUID(),
      msgId, login, displayName, source,
      text: cleaned.text,
      voiceId: voice.id,
      createdAt: Date.now(),
      readyAt: Date.now() + s.delaySeconds * 1000,
    };
    this.queue.push(item);
    this.log('accept', `${displayName} [${voice.id}]: ${item.text}`);
    this.emit('state');
    this.prefetch();
    this.tick();
    return { ok: true, item };
  }

  reject(who, reason) {
    this.log('reject', `${who}: ${reason}`);
    return { ok: false, reason };
  }

  // ---------------- Команды зрителей ----------------

  voiceList() {
    return this.settings.data.voices.filter((v) => v.enabled).map((v) => v.id);
  }

  cmdVoices(m) {
    const s = this.settings.data;
    this.reply(`@${m.displayName} голоса: ${this.voiceList().join(', ')}.`);
    if (s.allowEffects) {
      const fx = Object.entries(EFFECTS).filter(([k]) => k !== 'none').map(([, e]) => e.names[0]);
      this.reply(`Эффекты: ${fx.join(', ')} — добавляются через плюс: ${s.voiceCommand} дмитрий+эхо`);
    }
    this.reply(`Выбрать: ${s.voiceCommand} имя` + (s.allowInlineVoice ? `, или на одно сообщение: ${s.prefix} [имя] текст` : ''));
  }

  cmdVoice(m, args) {
    const s = this.settings.data;
    const login = m.login.toLowerCase();
    const arg = args.join(' ').trim().toLowerCase();
    if (!arg) {
      const v = this.settings.voiceForUser(login);
      return this.reply(`@${m.displayName} твой голос: ${v ? v.id : '—'}. Список: ${s.voicesCommand}`);
    }
    if (!s.allowViewerVoice && !m.isMod) return this.reply(`@${m.displayName} выбор голоса сейчас отключён`);
    if (this.settings.isLocked(login) && !m.isMod) {
      const cur = this.settings.voiceForUser(login);
      return this.reply(`@${m.displayName} твой голос (${cur ? cur.id : '—'}) закреплён стримером`);
    }
    if (['сброс', 'reset', 'стандарт', 'default'].includes(arg)) {
      this.settings.setUserVoice(login, null);
      this.log('system', `${m.displayName} сбросил голос`);
      return this.reply(`@${m.displayName} голос сброшен на стандартный`);
    }
    let v = this.settings.findVoice(arg);
    if (!v && ['случайный', 'random', 'рандом'].includes(arg)) {
      const list = this.settings.data.voices.filter((x) => x.enabled);
      v = list[Math.floor(Math.random() * list.length)];
    }
    if (!v) return this.reply(`@${m.displayName} нет такого голоса${arg.includes('+') ? ' или эффекта' : ''}. Список: ${s.voicesCommand}`);
    this.settings.setUserVoice(login, v.id);
    this.log('system', `${m.displayName} выбрал голос «${v.id}»`);
    this.emit('settings');
    this.reply(`@${m.displayName} теперь твой голос: ${v.id}`);
  }

  // ---------------- Команды модераторов ----------------

  modCommand(m, args) {
    const sub = (args[0] || '').toLowerCase();
    const val = args.slice(1).join(' ').trim();
    const st = this.settings;
    const ok = (text) => { this.log('system', `${m.displayName}: ${text}`); this.reply(`@${m.displayName} ${text}`); };
    switch (sub) {
      case 'on': case 'вкл': st.update({ enabled: true }); return ok('озвучка включена');
      case 'off': case 'выкл': st.update({ enabled: false }); return ok('озвучка выключена');
      case 'pause': case 'пауза': st.update({ paused: true }); return ok('пауза');
      case 'resume': case 'play': case 'продолжить': st.update({ paused: false }); return ok('воспроизведение продолжено');
      case 'skip': case 'скип': this.skip(); return ok('сообщение пропущено');
      case 'clear': case 'очистить': this.clearQueue(); return ok('очередь очищена');
      case 'vol': case 'volume': case 'громкость': {
        if (!val) return ok(`громкость ${st.get('volume')}%`);
        const cur = st.get('volume');
        const n = /^[+-]/.test(val) ? cur + Number(val) : Number(val);
        if (!Number.isFinite(n)) return ok('пример: !tts vol 50');
        st.update({ volume: n }); return ok(`громкость ${st.get('volume')}%`);
      }
      case 'speed': case 'скорость': {
        const n = Number(val);
        if (!Number.isFinite(n)) return ok('пример: !tts speed 20 (от -50 до 100)');
        st.update({ rate: n }); return ok(`скорость ${st.get('rate')}%`);
      }
      case 'ban': case 'бан': {
        const u = val.replace(/^@/, '').toLowerCase();
        if (!u) return ok('пример: !tts ban ник');
        this.banUser(u); return ok(`${u} больше не может пользоваться озвучкой`);
      }
      case 'unban': case 'разбан': {
        const u = val.replace(/^@/, '').toLowerCase();
        st.update({ bannedUsers: st.get('bannedUsers').filter((x) => x !== u) }); return ok(`${u} снова может пользоваться озвучкой`);
      }
      case 'voice': case 'голос': {
        const [u, name] = args.slice(1);
        const v = st.findVoice(name, { allowEffect: true });
        if (!u || !v) return ok('пример: !tts voice ник бурундук');
        if (!st.setUserVoice(u, v.id, { lock: true })) return ok('неверный ник');
        this.emit('settings');
        return ok(`голос ${u.replace(/^@/, '')} → ${v.id} (закреплён)`);
      }
      case 'unlock': case 'открепить': {
        const u = val.replace(/^@/, '').toLowerCase();
        if (!u) return ok('пример: !tts unlock ник');
        st.setUserVoice(u, st.data.userVoices[u] || null, { lock: false }); this.emit('settings');
        return ok(`${u} снова может выбирать голос сам`);
      }
      case 'cooldown': case 'кд': {
        const n = Number(val);
        if (!Number.isFinite(n)) return ok('пример: !tts cooldown 30');
        st.update({ userCooldown: n }); return ok(`кулдаун ${st.get('userCooldown')} с`);
      }
      case 'access': case 'доступ': {
        if (!(val in ACCESS_RANK)) return ok('варианты: everyone, followers, subscribers, vip, moderators');
        st.update({ accessLevel: val }); return ok(`доступ: ${val}`);
      }
      default: {
        const s = st.data;
        return this.reply(`@${m.displayName} озвучка ${s.enabled ? 'вкл' : 'выкл'}${s.paused ? ' (пауза)' : ''}, громкость ${s.volume}%, в очереди ${this.queue.length}. ` +
          `Команды: on/off, pause/resume, skip, clear, vol N, speed N, cooldown N, access, ban/unban ник, voice ник голос, unlock ник`);
      }
    }
  }

  // ---------------- Управление очередью ----------------

  banUser(login) {
    const list = this.settings.get('bannedUsers');
    if (!list.includes(login)) this.settings.update({ bannedUsers: [...list, login] });
    this.removeWhere((i) => i.login === login, `${login} заблокирован`);
  }

  removeWhere(pred, reason) {
    const before = this.queue.length;
    this.queue = this.queue.filter((i) => {
      if (pred(i)) { this.audio.delete(i.id); return false; }
      return true;
    });
    const removed = before - this.queue.length;
    let skipped = false;
    if (this.current && pred(this.current)) { this.skip(); skipped = true; }
    if (removed || skipped) {
      this.log('system', `Убрано из очереди: ${removed + (skipped ? 1 : 0)} (${reason})`);
      this.emit('state');
    }
  }

  removeItem(id) { this.removeWhere((i) => i.id === id, 'удалено вручную'); }

  clearQueue() {
    for (const i of this.queue) this.audio.delete(i.id);
    this.queue = [];
    this.emit('state');
  }

  moveToFront(id) {
    const idx = this.queue.findIndex((i) => i.id === id);
    if (idx > 0) {
      const [it] = this.queue.splice(idx, 1);
      it.readyAt = Math.min(it.readyAt, Date.now());
      this.queue.unshift(it);
      this.prefetch();
      this.emit('state');
    }
  }

  skip() {
    if (!this.current) return;
    this.emit('player', { type: 'stop', id: this.current.id });
    this.finish(this.current.id, true);
  }

  replay(historyId) {
    const h = this.history.find((i) => i.id === historyId);
    if (!h) return;
    if (h.alert) return this.enqueueAlert({ kind: h.source, conf: h.alertCfg || {}, text: h.text, displayName: h.displayName, login: h.login, title: h.title });
    this.enqueue({ text: h.text, login: h.login, displayName: h.displayName, voiceId: h.voiceId, source: 'replay', bypassLimit: true, allowInline: false });
  }

  // ---------------- Воспроизведение ----------------

  setPlayers(n) {
    this.players = n;
    this.emit('state');
    // если плеер отключился посреди сообщения — вернём его в начало очереди
    if (n === 0 && this.current) {
      const it = this.current;
      this.current = null;
      clearTimeout(this.safetyTimer);
      this.queue.unshift(it);
      this.emit('state');
    }
    this.tick();
  }

  speechText(item) {
    const s = this.settings.data;
    if (!s.readUsername || item.alert) return item.text;
    const name = String(item.displayName).replace(/_+/g, ' ').trim();
    return (s.usernameTemplate || '{text}').replace('{user}', name).replace('{text}', item.text);
  }

  voiceParams(item) {
    const s = this.settings.data;
    const v = this.settings.findVoice(item.voiceId) || this.settings.defaultVoice();
    return { voice: v, rate: s.rate + (v?.rate || 0), pitch: s.pitch + (v?.pitch || 0) };
  }

  /** Заранее синтезировать первые сообщения очереди, чтобы не было паузы */
  prefetch() {
    for (const item of this.queue.slice(0, 2)) this.prepare(item);
  }

  prepare(item) {
    if (item._prep) return item._prep;
    if (item.alert && (!item.alertCfg?.speak || !item.text)) { item._prep = Promise.resolve(null); return item._prep; }
    const { voice, rate, pitch } = this.voiceParams(item);
    if (!voice || voice.engine === 'browser') { item._prep = Promise.resolve(null); return item._prep; }
    item._prep = synthesize(this.speechText(item), voice, { rate, pitch, detect: this.settings.get('detectLanguage') })
      .then((buf) => {
        if (buf?.fallback) this.log('error', `Edge не ответил (${buf.fallback.reason}) — «${voice.id}» прочитан голосом ${buf.fallback.engine === 'azure' ? 'Azure' : 'Google'}`);
        this.audio.set(item.id, buf);
        return true;
      })
      .catch((e) => { this.log('error', `Синтез «${voice.id}» (${voice.engine}) не удался: ${e.message}. Использую голос браузера.`); return false; });
    return item._prep;
  }

  tick() {
    const s = this.settings.data;
    if (this.current || s.paused || this.players === 0 || !this.queue.length) return;
    const now = Date.now();
    if (now - this.lastFinishedAt < s.globalCooldown * 1000) return;
    const idx = this.queue.findIndex((i) => i.readyAt <= now);
    if (idx === -1) return;
    // стример говорит — не перебиваем, ждём паузы
    const waiting = this.streamerTalking(now);
    if (waiting !== this.mic.waiting) { this.mic.waiting = waiting; this.emit('state'); }
    if (waiting) return;
    const [item] = this.queue.splice(idx, 1);
    this.current = item;
    item.startedAt = now;
    this.emit('state');
    this.play(item);
  }

  async play(item) {
    const s = this.settings.data;
    const ok = await this.prepare(item);
    if (this.current !== item) return; // пропущено, пока синтезировалось
    const { voice, rate, pitch } = this.voiceParams(item);
    const msg = {
      type: 'play',
      id: item.id,
      text: item.text,
      displayName: item.displayName,
      speech: this.speechText(item),
      voiceId: item.voiceId,
      maxDuration: s.maxDuration,
      alert: item.alert ? item.source : null,
      effect: voice?.effect || 'none',
    };
    const MEDIA_MAX = 60;
    if (item.alert) {
      const c = item.alertCfg || {};
      const url = (f) => (f && media.resolve(f) ? `/media/${encodeURIComponent(f)}` : '');
      msg.alertMedia = {
        media: url(c.media), mediaKind: c.media ? (media.typeOf(c.media) || [''])[0] : '',
        sound: url(c.sound), volume: c.volume ?? 80, duration: c.duration || 8,
        position: s.alertPosition, speakMode: s.alertSpeakMode, title: item.title || '',
        chime: s.alertChime && !c.media && !c.sound,
      };
      if (c.media && !msg.alertMedia.media) this.log('error', `Файл уведомления не найден: ${c.media}`);
      if (c.sound && !msg.alertMedia.sound) this.log('error', `Файл звука не найден: ${c.sound}`);
      msg.maxDuration = s.maxDuration + MEDIA_MAX;
    }
    if (item.alert && (!item.alertCfg?.speak || !item.text)) msg.noSpeech = true;
    else if (ok) msg.audioUrl = `/audio/${item.id}.mp3`;
    else {
      // голос браузера (или запасной вариант, если синтез на сервере не удался):
      // плеер читает куски по очереди, каждый голосом своего языка
      const bv = voice?.engine === 'browser' ? voice : { engine: 'browser', voice: '', voiceEn: '' };
      msg.browser = { rate, pitch, segments: plan(msg.speech, bv, s.detectLanguage) };
    }
    this.emit('player', msg);
    this.prefetch();
    clearTimeout(this.safetyTimer);
    // страховка: если плеер не сообщил о завершении — идём дальше
    this.safetyTimer = setTimeout(() => {
      if (this.current === item) { this.log('error', 'Плеер не ответил — пропускаю сообщение'); this.skip(); }
    }, ((msg.maxDuration || s.maxDuration) + 10) * 1000);
  }

  /**
   * Уровни звука из OBS (InputVolumeMeters, ~20 раз в секунду).
   * Запоминаем, когда микрофон стримера последний раз был громче порога.
   */
  onMeters(inputs, now = Date.now()) {
    if (!Array.isArray(inputs)) return;
    const s = this.settings.data;
    const names = inputs.map((i) => i.inputName).filter(Boolean);
    if (names.join('\n') !== this.mic.inputs.join('\n')) { this.mic.inputs = names; this.emit('state'); }
    const want = s.silenceMic;
    const input = want ? inputs.find((i) => i.inputName === want)
      : inputs.find((i) => /mic|микро|мик\b|голос|voice|rode|shure|blue yeti|fifine|hyperx/i.test(i.inputName));
    this.mic.name = input ? input.inputName : '';
    if (!input) return;
    this.mic.seenAt = now;
    const peak = Math.max(0, ...(input.inputLevelsMul || []).map((ch) => ch[1] || 0));
    const db = peak > 0 ? 20 * Math.log10(peak) : -100;
    if (db > s.silenceDb) this.mic.lastLoudAt = now;
  }

  /** Стример говорит (или замолчал меньше silenceSeconds назад). Нет данных микрофона — не ждём. */
  streamerTalking(now = Date.now()) {
    const s = this.settings.data;
    if (!s.waitSilence || now - this.mic.seenAt > 3000) return false;
    return now - this.mic.lastLoudAt < s.silenceSeconds * 1000;
  }

  /** Плеер закончил сообщение */
  finish(id, skipped = false) {
    if (!this.current || this.current.id !== id) return;
    const it = this.current;
    clearTimeout(this.safetyTimer);
    this.current = null;
    this.lastFinishedAt = Date.now();
    const { _prep, ...clean } = it;
    this.history.unshift({ ...clean, finishedAt: Date.now(), skipped });
    if (this.history.length > HISTORY_SIZE) this.history.pop();
    // аудио оставим немного — вдруг плеер ещё докачивает
    setTimeout(() => this.audio.delete(id), 60000).unref();
    this.emit('state');
    setTimeout(() => this.tick(), 300);
  }

  state() {
    const strip = ({ _prep, ...rest }) => rest;
    return {
      chat: this.chatStatus,
      players: this.players,
      current: this.current && strip(this.current),
      queue: this.queue.map(strip),
      history: this.history,
      mic: { name: this.mic.name, inputs: this.mic.inputs, active: Date.now() - this.mic.seenAt < 3000, waiting: this.mic.waiting },
    };
  }
}

module.exports = { App, fillTemplate, plural, tierName };
