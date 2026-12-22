'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const defaults = require('./defaults');
const { EFFECTS, findEffect } = require('./effects');

const DATA_DIR = process.env.TTS_DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'settings.json');

const clone = (o) => JSON.parse(JSON.stringify(o));

// Ограничения для числовых настроек: [min, max]
const NUMBER_LIMITS = {
  volume: [0, 100], rate: [-50, 100], pitch: [-50, 50], minBits: [0, 1e6],
  maxLength: [10, 500], maxQueue: [1, 200], userCooldown: [0, 3600], followMinutes: [0, 525600], globalCooldown: [0, 600],
  delaySeconds: [0, 120], maxDuration: [3, 120], silenceSeconds: [0.5, 30], silenceDb: [-80, -5], maxRepeatChars: [0, 50], maxRepeatWords: [0, 50],
};

function sanitize(key, value) {
  const def = defaults[key];
  if (def === undefined) return undefined; // неизвестный ключ — игнорируем
  if (typeof def === 'number') {
    let n = Number(value);
    if (!Number.isFinite(n)) return undefined;
    const lim = NUMBER_LIMITS[key];
    if (lim) n = Math.min(lim[1], Math.max(lim[0], n));
    return n;
  }
  if (typeof def === 'boolean') return value === true || value === 'true' || value === 1;
  if (key === 'edgeFallback') return ['auto', 'google', 'azure', 'none'].includes(value) ? value : undefined;
  if (typeof def === 'string') return String(value ?? '').trim();
  if (Array.isArray(def)) {
    if (!Array.isArray(value)) return undefined;
    if (key === 'voices') return value.map(sanitizeVoice).filter(Boolean);
    if (key === 'rewards') return value.map(sanitizeReward).filter(Boolean).slice(0, 100);
    if (key === 'remoteSessions') {
      return value.filter((x) => x && /^[0-9a-f]{64}$/.test(x.h) && Number.isFinite(x.exp))
        .map((x) => ({ h: x.h, exp: x.exp, created: Number(x.created) || 0, device: str(x.device, 80) })).slice(-20);
    }
    return value.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  }
  if (key === 'alerts') return sanitizeAlerts(value);
  if (key === 'remotePassword') {
    if (value && typeof value === 'object' && Object.keys(value).length === 0) return {};
    return value && /^[0-9a-f]{32}$/.test(value.salt) && /^[0-9a-f]{64}$/.test(value.hash) ? { salt: value.salt, hash: value.hash } : undefined;
  }
  if (key === 'twitchAuth') return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  if (typeof def === 'object') return value && typeof value === 'object' ? value : undefined;
  return undefined;
}

const MEDIA_RE = /^[\w.-]{1,120}$/;
const mediaName = (m) => (typeof m === 'string' && MEDIA_RE.test(m) ? m : '');
const num = (n, a, b, d) => { const x = Number(n); return Number.isFinite(x) ? Math.min(b, Math.max(a, x)) : d; };
const str = (v, max = 300) => String(v ?? '').slice(0, max);

/** Общие поля уведомления/награды: текст, озвучка, медиа, громкость, длительность */
function sanitizeAlertFields(a, d) {
  return {
    enabled: a.enabled === undefined ? d.enabled : a.enabled === true,
    text: a.text === undefined ? d.text : str(a.text),
    speak: a.speak === undefined ? d.speak : a.speak === true,
    media: a.media === undefined ? d.media : mediaName(a.media),
    sound: a.sound === undefined ? d.sound : mediaName(a.sound),
    volume: num(a.volume, 0, 100, d.volume),
    duration: num(a.duration, 1, 60, d.duration),
  };
}

function sanitizeAlerts(value) {
  if (!value || typeof value !== 'object') return undefined;
  const out = {};
  for (const [kind, d] of Object.entries(defaults.alerts)) {
    const a = value[kind] && typeof value[kind] === 'object' ? value[kind] : {};
    out[kind] = { ...sanitizeAlertFields(a, d) };
    if ('readMessage' in d) out[kind].readMessage = a.readMessage === undefined ? d.readMessage : a.readMessage === true;
    if (kind === 'cheer') out[kind].minBits = num(a.minBits, 1, 1e6, d.minBits);
    if (kind === 'raid') {
      out[kind].minViewers = num(a.minViewers, 0, 1e6, d.minViewers);
      out[kind].bigViewers = num(a.bigViewers, 0, 1e6, d.bigViewers);
      out[kind].bigMedia = a.bigMedia === undefined ? d.bigMedia : mediaName(a.bigMedia);
      out[kind].bigSound = a.bigSound === undefined ? d.bigSound : mediaName(a.bigSound);
    }
  }
  return out;
}

const REWARD_DEFAULT = { enabled: true, text: '{user} активирует «{reward}»! {input}', speak: true, media: '', sound: '', volume: 80, duration: 6 };
function sanitizeReward(r) {
  if (!r || typeof r !== 'object') return null;
  const title = str(r.title, 100).trim();
  const rewardId = str(r.rewardId, 64).trim();
  if (!title && !rewardId) return null;
  return {
    id: /^[\w-]{1,64}$/.test(r.id) ? r.id : crypto.randomUUID(),
    rewardId,              // ID награды на Twitch (точное совпадение)
    title,                 // название — если ID нет, награда ищется по названию
    readInput: r.readInput === undefined ? true : r.readInput === true,
    ...sanitizeAlertFields(r, REWARD_DEFAULT),
  };
}

function sanitizeVoice(v) {
  if (!v || !v.id) return null;
  const clamp = (n, a, b) => Math.min(b, Math.max(a, Number(n) || 0));
  return {
    id: String(v.id).replace(/[+\s\[\]]/g, '').toLowerCase(),
    aliases: (Array.isArray(v.aliases) ? v.aliases : String(v.aliases || '').split(','))
      .map((a) => String(a).trim().toLowerCase()).filter(Boolean),
    engine: ['edge', 'azure', 'google', 'piper', 'browser'].includes(v.engine) ? v.engine : 'edge',
    voice: String(v.voice || '').trim(),
    voiceEn: String(v.voiceEn || '').trim(), // голос для английского (пусто = подобрать автоматически)
    rate: clamp(v.rate, -90, 200),
    pitch: clamp(v.pitch, -90, 90),
    effect: v.effect in EFFECTS ? v.effect : 'none',
    speaker: clamp(v.speaker, 0, 10000) | 0,   // номер диктора в многоголосых моделях Piper
    enabled: v.enabled !== false,
  };
}

// Перенос настроек из версий 1.0.x: подписки и рейды были отдельными ключами
const OLD_TEMPLATES = {
  subTemplate: '{user} оформил подписку! Спасибо!',
  resubTemplate: '{user} подписан уже {months} мес.! {message}',
  giftTemplate: '{user} дарит подписку зрителю {recipient}!',
  massGiftTemplate: '{user} дарит {count} подписок чату! Вот это щедрость!',
  raidTemplate: 'Рейд! {user} приводит {viewers} зрителей! Добро пожаловать!',
};
function migrate(saved) {
  if (!saved || saved.alerts || !('announceSubs' in saved || 'raidTemplate' in saved)) return saved;
  const a = JSON.parse(JSON.stringify(defaults.alerts));
  // свой текст сохраняем, стандартный заменяем новым (с уровнем и сроком подписки)
  const custom = (k) => (saved[k] && saved[k] !== OLD_TEMPLATES[k] ? saved[k] : null);
  const map = { sub: 'subTemplate', resub: 'resubTemplate', subgift: 'giftTemplate', submysterygift: 'massGiftTemplate', raid: 'raidTemplate' };
  for (const [kind, key] of Object.entries(map)) if (custom(key)) a[kind].text = custom(key);
  if ('announceSubs' in saved) a.sub.enabled = saved.announceSubs !== false;
  if ('announceResubs' in saved) a.resub.enabled = saved.announceResubs !== false;
  if ('announceGifts' in saved) a.subgift.enabled = a.submysterygift.enabled = saved.announceGifts !== false;
  if ('announceRaids' in saved) a.raid.enabled = saved.announceRaids !== false;
  if ('readResubMessage' in saved) a.resub.readMessage = saved.readResubMessage !== false;
  if ('raidMinViewers' in saved) a.raid.minViewers = Number(saved.raidMinViewers) || 0;
  return { ...saved, alerts: a };
}

class Settings {
  constructor() {
    this.data = clone(defaults);
    this.listeners = [];
    this._saveTimer = null;
    this.load();
  }

  load() {
    try {
      const saved = migrate(JSON.parse(fs.readFileSync(FILE, 'utf8')));
      for (const [k, v] of Object.entries(saved)) {
        const s = sanitize(k, v);
        if (s !== undefined) this.data[k] = s;
      }
      // 1.5.4: текст сообщений на экране теперь выключен по умолчанию — выключаем один раз и у старых настроек.
      // Включить обратно можно в настройках озвучки («Текст сообщения на экране»).
      if (saved && saved.subtitlesOffV153 !== true) {
        this.data.showSubtitles = false;
        this.data.subtitlesOffV153 = true;
        this.save();
      }
      // 1.5.7: ник зрителя больше не читается по умолчанию — выключаем один раз и у старых настроек.
      // Включить обратно: настройки озвучки → «Чтение» → «Читать ник».
      if (saved && saved.nickOffV157 !== true) {
        this.data.readUsername = false;
        this.data.nickOffV157 = true;
        this.save();
      }
      // 1.6.3: короткий звук перед сообщением больше не играет — выключаем один раз и у старых настроек.
      // Включить обратно: настройки озвучки → «Чтение» → «Звук перед сообщением».
      if (saved && saved.chimeOffV163 !== true) {
        this.data.chime = false;
        this.data.chimeOffV163 = true;
        this.save();
      }
    } catch (e) {
      if (e.code !== 'ENOENT') console.error('[settings] не удалось прочитать settings.json:', e.message);
    }
    // Канал можно задать через переменную окружения
    if (process.env.TWITCH_CHANNEL) this.data.channel = process.env.TWITCH_CHANNEL;
  }

  save() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flush(), 300);
  }

  /** Записать сразу (при выходе из программы), не дожидаясь отложенного сохранения. */
  flush() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, FILE);
  }

  get(key) { return this.data[key]; }

  /** Обновить несколько настроек. Возвращает список реально изменённых ключей. */
  update(patch) {
    const changed = [];
    for (const [k, v] of Object.entries(patch || {})) {
      const s = sanitize(k, v);
      if (s === undefined) continue;
      if (JSON.stringify(this.data[k]) !== JSON.stringify(s)) {
        this.data[k] = s;
        changed.push(k);
      }
    }
    if (changed.length) {
      this.save();
      for (const fn of this.listeners) fn(changed);
    }
    return changed;
  }

  onChange(fn) { this.listeners.push(fn); }

  /** Настройки без секретов — для отправки в браузер */
  public() {
    const { botToken, azureKey, twitchAuth, remotePassword, remoteSessions, ...rest } = this.data;
    const auth = twitchAuth || {};
    return {
      ...rest,
      botTokenSet: Boolean(botToken),
      azureKeySet: Boolean(azureKey),
      remotePasswordSet: Boolean(remotePassword && remotePassword.hash),
      remoteDevices: (remoteSessions || []).filter((x) => x.exp > Date.now()).length,
      twitch: { loggedIn: Boolean(auth.token), login: auth.login || '', scopes: auth.scopes || [], expiresAt: auth.expiresAt || 0 },
    };
  }

  reset() {
    const keep = {
      channel: this.data.channel, botUsername: this.data.botUsername, botToken: this.data.botToken,
      azureKey: this.data.azureKey, azureRegion: this.data.azureRegion,
      userVoices: this.data.userVoices, lockedUsers: this.data.lockedUsers,
      twitchClientId: this.data.twitchClientId, twitchAuth: this.data.twitchAuth, rewards: this.data.rewards,
      remoteAccess: this.data.remoteAccess, remotePassword: this.data.remotePassword, remoteSessions: this.data.remoteSessions,
    };
    this.data = { ...clone(defaults), ...keep };
    this.save();
    for (const fn of this.listeners) fn(Object.keys(this.data));
  }

  // --- Голоса ---
  /**
   * Найти голос по имени или синониму. Поддерживает «голос+эффект» (например «дмитрий+эхо»):
   * тогда возвращается копия голоса с другим эффектом и составным id.
   */
  findVoice(name, { allowEffect = this.data.allowEffects } = {}) {
    if (!name) return null;
    const [base, fx] = String(name).trim().toLowerCase().split('+').map((x) => x.trim());
    const v = this.data.voices.find((x) => x.enabled && (x.id === base || x.aliases.includes(base)));
    if (!v) return null;
    if (fx === undefined) return v;
    const effect = findEffect(fx);
    if (!effect || !allowEffect) return null;
    return effect === v.effect ? v : { ...v, id: `${v.id}+${EFFECTS[effect].names[0]}`, effect };
  }

  /** Добавить стандартные голоса, которых нет в списке (после обновления программы) */
  addMissingDefaultVoices() {
    const have = new Set(this.data.voices.map((v) => v.id));
    const add = defaults.voices.filter((v) => !have.has(v.id));
    if (add.length) this.update({ voices: [...this.data.voices, ...add] });
    return add.length;
  }

  defaultVoice() {
    return this.findVoice(this.data.defaultVoice) || this.data.voices.find((v) => v.enabled) || null;
  }

  voiceForUser(login) {
    return this.findVoice(this.data.userVoices[login]) || this.defaultVoice();
  }

  /**
   * Задать голос зрителю. lock: true — закрепить (зритель не сможет сменить), false — открепить,
   * undefined — не менять закрепление. voiceId = null — сбросить на голос по умолчанию.
   */
  setUserVoice(login, voiceId, { lock } = {}) {
    login = String(login || '').replace(/^@/, '').trim().toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(login)) return false;
    const uv = { ...this.data.userVoices };
    if (voiceId) uv[login] = voiceId; else delete uv[login];
    this.data.userVoices = uv;
    let locked = this.data.lockedUsers.filter((x) => x !== login);
    if (lock === true || (lock === undefined && this.isLocked(login))) locked.push(login);
    if (!voiceId && lock !== true) locked = locked.filter((x) => x !== login);
    this.data.lockedUsers = locked;
    this.save();
    return true;
  }

  isLocked(login) { return this.data.lockedUsers.includes(String(login).toLowerCase()); }
}

module.exports = { Settings, defaults, migrate, REWARD_DEFAULT };
