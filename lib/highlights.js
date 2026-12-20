// Анализатор стрима: сам находит яркие моменты и отмечает их (маркер, повтор OBS, клип Twitch).
//
// Каждую секунду считается «оценка момента» 0–100 из нескольких сигналов за последние 12 секунд:
//   • всплеск чата — во сколько раз сообщений больше, чем обычно на этом стриме;
//   • реакции зрителей — смех (KEKW, ахах, ору), восторг (Pog, вау, имба), испуг (monkaS, аааа),
//     грусть (F, Sadge, нееет) — считаются разные зрители, а не сообщения;
//   • просьбы «клип», «клипани»;
//   • громкий звук в микрофоне (смех или крик стримера) относительно обычной громкости;
//   • события: рейд, пачка подарочных подписок, крупные битсы.
// Если оценка выше порога (ползунок «чувствительность»), через 3 секунды — когда всплеск
// наберёт силу — создаётся момент. Время момента сдвигается назад: зрители видят эфир
// с задержкой и реагируют ещё через несколько секунд.

const WINDOW = 12; // секунд — окно оценки
const KEEP = 6 * 60; // секунд истории — для «обычного уровня»
const SETTLE_MS = 3000; // ждём, пока всплеск наберёт силу
const REWIND = 8; // секунд: задержка эфира + время на реакцию зрителей

export const KINDS = {
  funny: { emoji: '😂', title: 'Смешной момент' },
  epic: { emoji: '🔥', title: 'Эпичный момент' },
  scary: { emoji: '😱', title: 'Неожиданный момент' },
  sad: { emoji: '😢', title: 'Грустный момент' },
  hype: { emoji: '💬', title: 'Чат взорвался' },
  loud: { emoji: '🎙', title: 'Громкий момент' },
  event: { emoji: '🎉', title: 'Событие' },
};

// Смайлы и слова реакций. Сравнение без учёта регистра, по словам целиком;
// регулярные выражения ловят «ахахахах», «ору», «аааа», «))))».
const WORDS = {
  funny: ['kekw', 'kekl', 'lul', 'lulw', 'omegalul', 'icant', 'pepelaugh', 'lmao', 'lmfao', 'xd', 'хд', 'lol', 'лол', 'ржу', 'ржака', 'угар', 'угарно', 'смешно', 'кек', 'кекв', 'пхпх'],
  epic: ['pog', 'pogu', 'pogchamp', 'poggers', 'pogo', 'ez', 'wow', 'вау', 'имба', 'жесть', 'мощно', 'красава', 'красавчик', 'легенда', 'гений', 'клатч', 'clutch', 'нифига', 'офигеть', 'ого', 'вот это да', 'gg', 'гг', 'топ'],
  scary: ['monkas', 'monkaw', 'wutface', 'd:', 'страшно', 'жуть', 'жутко', 'испугался', 'скример', 'крипово', 'капец', 'боже'],
  sad: ['f', 'ф', 'sadge', 'biblethump', 'pepehands', 'sadcat', 'жаль', 'обидно', 'грустно', 'rip', 'рип', 'press f'],
  clip: ['клип', 'клипани', 'клипните', 'клипай', 'клипнуть', 'clip', 'clipit', 'clip it', 'в клип'],
};
const PATTERNS = {
  funny: [/^(?:а?ха){2,}х?$/u, /^(?:х[аеы]){2,}$/u, /^(?:ха|ah|ha){2,}h?$/u, /^ору+$/u, /^ор{2,}$/u, /\){3,}/u, /^пх{2,}/u],
  epic: [/^в+а+у+$/u, /^ого+$/u, /^w+o+w+$/u, /!{3,}/u, /^нифига+$/u],
  scary: [/^а{4,}!*$/u, /^a{4,}!*$/u, /^ой+$/u],
  sad: [/^н+е+т+$/u, /^н(?:е{3,})т+$/u, /\({3,}/u, /^f+$/u],
  clip: [/^клип\S*$/u, /^заклип\S*$/u, /^clip\S*$/u],
};

const median = (arr) => {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dB = (mul) => (mul > 0 ? 20 * Math.log10(mul) : -100);

export const DEFAULTS = {
  enabled: true,
  sensitivity: 5, // 1 — только самое яркое, 10 — побольше
  marker: true, // маркер Twitch + отметка в панели
  replay: false, // сохранить повтор OBS (файл на компьютере)
  clip: false, // клип Twitch — публичный!
  clipDuration: 30,
  cooldown: 90, // секунд между автомоментами
  maxPerStream: 30,
  kinds: { funny: true, epic: true, scary: true, sad: true, hype: true, loud: true, event: true },
  mic: '', // источник звука OBS с микрофоном; пусто — найти по названию
  useMic: true,
  words: { funny: [], epic: [], scary: [], sad: [], clip: [] }, // свои слова и смайлы канала
};

export function sanitizeSettings(s = {}, base = DEFAULTS) {
  const out = { ...base, kinds: { ...base.kinds }, words: { ...base.words } };
  for (const k of ['enabled', 'marker', 'replay', 'clip', 'useMic']) if (typeof s[k] === 'boolean') out[k] = s[k];
  if (s.sensitivity != null) out.sensitivity = clamp(Math.round(Number(s.sensitivity) || 5), 1, 10);
  if (s.clipDuration != null) out.clipDuration = clamp(Math.round(Number(s.clipDuration) || 30), 5, 60);
  if (s.cooldown != null) out.cooldown = clamp(Math.round(Number(s.cooldown) || 0), 20, 3600);
  if (s.maxPerStream != null) out.maxPerStream = clamp(Math.round(Number(s.maxPerStream) || 0), 1, 500);
  if (typeof s.mic === 'string') out.mic = s.mic.slice(0, 200);
  if (s.kinds && typeof s.kinds === 'object') for (const k of Object.keys(DEFAULTS.kinds)) if (typeof s.kinds[k] === 'boolean') out.kinds[k] = s.kinds[k];
  if (s.words && typeof s.words === 'object') {
    for (const k of Object.keys(DEFAULTS.words)) {
      const v = s.words[k];
      if (v == null) continue;
      const list = Array.isArray(v) ? v : String(v).split(/[,\n]/);
      out.words[k] = [...new Set(list.map((w) => String(w).trim().toLowerCase()).filter(Boolean))].slice(0, 100).map((w) => w.slice(0, 40));
    }
  }
  return out;
}

export const threshold = (sensitivity) => 88 - sensitivity * 6; // 1 → 82, 5 → 58, 10 → 28

// Какие реакции есть в сообщении (каждая — не больше одного раза)
export function reactions(text, custom = DEFAULTS.words) {
  const t = String(text || '').toLowerCase().trim();
  if (!t) return [];
  const tokens = t.split(/[\s,.?]+/u).filter(Boolean);
  const found = [];
  for (const kind of Object.keys(WORDS)) {
    const words = [...WORDS[kind], ...(custom[kind] || [])];
    const hit = words.some((w) => (w.includes(' ') ? t.includes(w) : tokens.includes(w)))
      || PATTERNS[kind].some((re) => re.test(t) || tokens.some((tok) => re.test(tok)));
    if (hit) found.push(kind);
  }
  return found;
}

// Просит ли текст клип: «клип», «заклипай», «это в клип», «clip it» и свои фразы канала
export const isClipRequest = (text, custom) => reactions(String(text || ''), custom).includes('clip');

export class Highlights {
  /**
   * fire({ kind, score, reason, rewind }) — создать момент; isLive() — идёт ли эфир;
   * onStatus(status) — текущая оценка для индикатора в панели.
   */
  constructor({ settings, fire, isLive, onStatus, now = () => Date.now() }) {
    this.settings = sanitizeSettings(settings);
    this.fire = fire;
    this.isLive = isLive || (() => true);
    this.onStatus = onStatus || (() => {});
    this.now = now;
    this.secs = new Map(); // секунда → { msgs, users, kinds: { kind: Set(users) }, mic, events }
    this.pending = null;
    this.lastFire = 0;
    this.count = 0;
    this.wasLive = false;
    this.last = { score: 0, kind: null, reason: '' };
    this.history = []; // последние автомоменты
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  setSettings(patch) {
    this.settings = sanitizeSettings(patch, this.settings);
    return this.settings;
  }

  #sec(t = this.now()) {
    const k = Math.floor(t / 1000);
    let s = this.secs.get(k);
    if (!s) {
      s = { msgs: 0, users: new Set(), kinds: {}, mic: -100, events: 0, eventText: '' };
      this.secs.set(k, s);
      const old = k - KEEP;
      for (const key of this.secs.keys()) if (key < old) this.secs.delete(key); else break;
    }
    return s;
  }

  onChat(m) {
    if (!m || !m.text) return;
    const s = this.#sec();
    const who = m.login || m.user || '?';
    s.msgs += 1;
    s.users.add(who);
    for (const kind of reactions(m.text, this.settings.words)) (s.kinds[kind] ||= new Set()).add(who);
  }

  onEvent(ev) {
    let pts = 0;
    // крупные события (рейд от 20 зрителей, 10+ подарочных подписок, 1000+ битс) — момент сами по себе
    const n = ev.amount || 0;
    if (ev.kind === 'raid') pts = n >= 20 ? 65 : n >= 5 ? 45 : 0;
    else if (ev.kind === 'gift') pts = n >= 10 ? 65 : n >= 5 ? 45 : 15;
    else if (ev.kind === 'cheer') pts = n >= 1000 ? 65 : n >= 300 ? 30 : 0;
    else if (ev.kind === 'sub' || ev.kind === 'resub') pts = 10;
    if (!pts) return;
    const s = this.#sec();
    if (pts > s.events) {
      s.events = pts;
      s.eventText = ev.kind === 'raid' ? `рейд от ${ev.user} (${ev.amount})`
        : ev.kind === 'gift' ? `${ev.user} подарил ${ev.amount} подп.`
          : ev.kind === 'cheer' ? `${ev.user}: ${ev.amount} битс` : `подписка ${ev.user}`;
    }
  }

  // Уровни звука из OBS (InputVolumeMeters, ~20 раз в секунду)
  onMeters(inputs) {
    if (!this.settings.useMic || !Array.isArray(inputs)) return;
    const want = this.settings.mic;
    const input = want ? inputs.find((i) => i.inputName === want)
      : inputs.find((i) => /mic|микро|мик\b|голос|voice/i.test(i.inputName));
    if (!input) return;
    const peak = Math.max(0, ...(input.inputLevelsMul || []).map((ch) => ch[1] || 0));
    const s = this.#sec();
    s.mic = Math.max(s.mic, dB(peak));
  }

  // Оценка момента за последние WINDOW секунд
  evaluate() {
    const nowSec = Math.floor(this.now() / 1000);
    const win = [];
    for (let k = nowSec - WINDOW + 1; k <= nowSec; k++) win.push(this.secs.get(k));
    const msgs = win.reduce((n, s) => n + (s?.msgs || 0), 0);
    const users = new Set();
    const kindUsers = {};
    let events = 0;
    let eventText = '';
    for (const s of win) {
      if (!s) continue;
      s.users.forEach((u) => users.add(u));
      for (const [k, set] of Object.entries(s.kinds)) set.forEach((u) => (kindUsers[k] ||= new Set()).add(u));
      if (s.events > events) { events = s.events; eventText = s.eventText; }
    }

    // обычный уровень чата: медиана по 12-секундным окнам за прошлые ~5 минут
    const windows = [];
    for (let end = nowSec - WINDOW - 30; end > nowSec - KEEP + WINDOW; end -= WINDOW) {
      let n = 0;
      for (let k = end - WINDOW + 1; k <= end; k++) n += this.secs.get(k)?.msgs || 0;
      windows.push(n);
    }
    const base = Math.max(2, median(windows));
    const ratio = msgs / base;
    const chatPts = msgs >= 4 && ratio >= 1.5 ? Math.min(45, 15 * Math.log2(ratio)) : 0;

    const reactKinds = ['funny', 'epic', 'scary', 'sad'];
    let best = null;
    for (const k of reactKinds) {
      const n = kindUsers[k]?.size || 0;
      if (n >= 2 && (!best || n > best.n)) best = { kind: k, n };
    }
    const reactPts = best ? Math.min(40, best.n * 7) : 0;
    const clipUsers = kindUsers.clip?.size || 0;
    const clipPts = Math.min(30, clipUsers * 12);

    // микрофон: громче обычного на 8+ дБ и не тише −15 дБ
    let micPts = 0;
    let micText = '';
    if (this.settings.useMic) {
      const recent = Math.max(-100, ...[0, 1, 2].map((i) => this.secs.get(nowSec - i)?.mic ?? -100));
      const levels = [];
      for (let k = nowSec - 120; k < nowSec - 3; k++) { const v = this.secs.get(k)?.mic; if (v != null && v > -60) levels.push(v); }
      if (levels.length >= 20) {
        const usual = median(levels);
        const over = recent - usual;
        if (recent > -15 && over >= 8) { micPts = Math.min(25, 10 + (over - 8) * 2.5); micText = `голос громче обычного на ${Math.round(over)} дБ`; }
      }
    }
    const eventPts = Math.min(70, events);

    const score = Math.round(Math.min(100, chatPts + reactPts + clipPts + micPts + eventPts));
    let kind = 'hype';
    if (eventPts && eventPts >= chatPts + reactPts) kind = 'event';
    else if (best) kind = best.kind;
    else if (!clipPts && micPts > chatPts) kind = 'loud';

    const reason = [
      best && `${best.n} ${best.n < 5 ? 'зрителя' : 'зрителей'}: ${{ funny: 'смех', epic: 'восторг', scary: 'испуг', sad: 'грусть' }[best.kind]}`,
      chatPts && `чат ×${ratio.toFixed(1)}`,
      clipPts && `просят клип: ${clipUsers}`,
      micText,
      eventText,
    ].filter(Boolean).join(', ');
    return { score, kind, reason, msgs, base, parts: { chatPts, reactPts, clipPts, micPts, eventPts } };
  }

  tick() {
    const live = !!this.isLive();
    if (live && !this.wasLive) this.count = 0; // новый эфир — счёт автомоментов заново
    this.wasLive = live;
    const r = this.evaluate();
    const thr = threshold(this.settings.sensitivity);
    this.last = { score: r.score, kind: r.kind, reason: r.reason, threshold: thr, live, count: this.count };
    this.onStatus(this.status());

    const st = this.settings;
    if (!st.enabled || !live) { this.pending = null; return; }
    const now = this.now();
    if (this.pending) {
      if (r.score > this.pending.score) Object.assign(this.pending, r);
      if (now - this.pending.at >= SETTLE_MS) {
        const p = this.pending;
        this.pending = null;
        this.#fire(p, now);
      }
      return;
    }
    if (r.score < thr || !st.kinds[r.kind]) return;
    if (now - this.lastFire < st.cooldown * 1000 || this.count >= st.maxPerStream) return;
    this.pending = { ...r, at: now };
  }

  #fire(p, now) {
    if (!this.settings.kinds[p.kind]) return;
    this.lastFire = now;
    this.count += 1;
    const rewind = Math.round((now - p.at) / 1000) + REWIND;
    const item = { at: now, kind: p.kind, score: p.score, reason: p.reason, rewind };
    this.history.unshift(item);
    this.history.length = Math.min(this.history.length, 50);
    Promise.resolve(this.fire(item)).catch(() => {});
  }

  // для кнопки «Проверить» и тестов
  test() {
    const item = { at: this.now(), kind: 'test', score: 100, reason: 'проверка анализатора', rewind: 0 };
    return this.fire(item);
  }

  status() {
    return { ...this.last, enabled: this.settings.enabled };
  }
}
