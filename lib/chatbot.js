// Свои команды чата (!дс, !соцсети…) и сообщения по таймеру.
// Отвечает аккаунт, которым вошли в панели. Настройки — data/chatbot.json.
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_COMMANDS = 200;
const MAX_TIMERS = 30;
export const ACCESS = { all: 'Все', sub: 'Сабы и выше', vip: 'VIP и выше', mod: 'Модераторы' };
const RANK = { all: 0, sub: 1, vip: 2, mod: 3 };

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, min, max, def) => {
  const n = Math.round(Number(String(v ?? '').replace(',', '.')));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const normTrigger = (t) => {
  const s = clean(t, 30).toLowerCase().split(' ')[0];
  if (!s) return '';
  return /^[!?.#]/.test(s) ? s : `!${s}`;
};

export function userRank(badges = []) {
  if (badges.includes('broadcaster') || badges.includes('moderator')) return 3;
  if (badges.includes('vip')) return 2;
  if (badges.includes('subscriber') || badges.includes('founder')) return 1;
  return 0;
}

export function fmtUptime(ms) {
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  return h ? `${h} ч ${m % 60} мин` : `${m} мин`;
}

export class ChatBot {
  /**
   * send(text) — отправить в чат; context() — { live, startedAt, viewers, title, game };
   * goal(name) — «12/50» для {goal:Название}.
   */
  constructor({ path, send, context, goal, onChange, now = () => Date.now() }) {
    this.path = path;
    this.send = send;
    this.context = context || (() => ({}));
    this.goal = goal || (() => null);
    this.onChange = onChange || (() => {});
    this.now = now;
    this.data = { commands: [], timers: [] };
    try {
      const saved = JSON.parse(fs.readFileSync(path, 'utf8'));
      if (Array.isArray(saved.commands)) this.data.commands = saved.commands.filter((c) => c && c.id && c.trigger);
      if (Array.isArray(saved.timers)) this.data.timers = saved.timers.filter((t) => t && t.id && t.text);
    } catch { /* ещё ничего не настроено */ }
    this.lastUsed = new Map(); // id команды → время ответа (кулдаун)
    this.lines = new Map(); // id таймера → сообщений чата с прошлого раза
    this.timerAt = new Map(); // id таймера → когда отправлен (после запуска — отсчёт заново)
    this.lastTimedAt = 0;
    this.recentSent = [];
    for (const t of this.data.timers) this.timerAt.set(t.id, this.now());
    this.tick = setInterval(() => this.#tickTimers(), 15_000);
    this.tick.unref?.();
  }

  stop() { clearInterval(this.tick); }

  public() {
    return {
      commands: this.data.commands.map((c) => ({ ...c })),
      timers: this.data.timers.map((t) => ({ ...t, nextAt: (this.timerAt.get(t.id) || this.now()) + t.interval * 60000, lines: this.lines.get(t.id) || 0 })),
    };
  }

  #save() {
    fs.writeFile(this.path, JSON.stringify(this.data, null, 1), () => {});
    this.onChange(this.public());
  }

  #command(p, old) {
    const trigger = normTrigger(p.trigger ?? old?.trigger);
    if (!trigger || trigger.length < 2) throw new Error('Введите команду, например !дс');
    const aliases = [...new Set(String(p.aliases ?? (old?.aliases || []).join(' ')).split(/[\s,]+/).map(normTrigger).filter((a) => a && a !== trigger))].slice(0, 10);
    const response = clean(p.response ?? old?.response, 450);
    if (!response) throw new Error('Введите ответ бота');
    for (const t of [trigger, ...aliases]) {
      const dup = this.data.commands.find((c) => c !== old && (c.trigger === t || c.aliases.includes(t)));
      if (dup) throw new Error(`Команда ${t} уже есть`);
    }
    return {
      id: old?.id || crypto.randomUUID().slice(0, 8),
      trigger,
      aliases,
      response,
      access: (p.access ?? old?.access) in ACCESS ? (p.access ?? old?.access) : 'all',
      cooldown: int(p.cooldown ?? old?.cooldown, 0, 3600, 10),
      enabled: p.enabled ?? old?.enabled ?? true,
      uses: old?.uses || 0,
    };
  }

  #timer(p, old) {
    const text = clean(p.text ?? old?.text, 450);
    if (!text) throw new Error('Введите текст сообщения');
    return {
      id: old?.id || crypto.randomUUID().slice(0, 8),
      text,
      interval: int(p.interval ?? old?.interval, 1, 720, 15),
      minLines: int(p.minLines ?? old?.minLines, 0, 1000, 5),
      onlyLive: p.onlyLive ?? old?.onlyLive ?? true,
      enabled: p.enabled ?? old?.enabled ?? true,
    };
  }

  action(op, p = {}) {
    const findCmd = () => {
      const c = this.data.commands.find((x) => x.id === p.commandId);
      if (!c) throw new Error('Команда не найдена');
      return c;
    };
    const findTimer = () => {
      const t = this.data.timers.find((x) => x.id === p.timerId);
      if (!t) throw new Error('Сообщение не найдено');
      return t;
    };
    switch (op) {
      case 'saveCommand': {
        if (p.commandId) {
          const old = findCmd();
          const c = this.#command(p, old);
          this.data.commands[this.data.commands.indexOf(old)] = c;
        } else {
          if (this.data.commands.length >= MAX_COMMANDS) throw new Error(`Не больше ${MAX_COMMANDS} команд`);
          this.data.commands.push(this.#command(p));
        }
        this.#save();
        return null;
      }
      case 'toggleCommand': { const c = findCmd(); c.enabled = !c.enabled; this.#save(); return c.enabled; }
      case 'deleteCommand': { const c = findCmd(); this.data.commands = this.data.commands.filter((x) => x !== c); this.#save(); return null; }
      case 'saveTimer': {
        if (p.timerId) {
          const old = findTimer();
          this.data.timers[this.data.timers.indexOf(old)] = this.#timer(p, old);
        } else {
          if (this.data.timers.length >= MAX_TIMERS) throw new Error(`Не больше ${MAX_TIMERS} сообщений`);
          const t = this.#timer(p);
          this.data.timers.push(t);
          this.timerAt.set(t.id, this.now());
        }
        this.#save();
        return null;
      }
      case 'toggleTimer': {
        const t = findTimer();
        t.enabled = !t.enabled;
        if (t.enabled) { this.timerAt.set(t.id, this.now()); this.lines.set(t.id, 0); }
        this.#save();
        return t.enabled;
      }
      case 'deleteTimer': { const t = findTimer(); this.data.timers = this.data.timers.filter((x) => x !== t); this.#save(); return null; }
      case 'sendTimer': { const t = findTimer(); return this.#sendTimed(t); }
      case 'preview': return this.render(clean(p.response, 450), { user: 'Зритель', args: ['Друг'], count: 1 });
      default: throw new Error(`Неизвестное действие: ${op}`);
    }
  }

  // Подстановка переменных в ответ
  render(text, { user, args = [], count = 0 }) {
    const ctx = this.context() || {};
    const vars = {
      user: user || '',
      touser: (args[0] || user || '').replace(/^@/, ''),
      args: args.join(' '),
      count: String(count),
      uptime: ctx.live && ctx.startedAt ? fmtUptime(this.now() - Date.parse(ctx.startedAt)) : 'стрим не идёт',
      viewers: String(ctx.viewers ?? 0),
      title: ctx.title || '',
      game: ctx.game || '',
      commands: this.data.commands.filter((c) => c.enabled && c.access === 'all').map((c) => c.trigger).join(' '),
      random: String(1 + Math.floor(Math.random() * 100)),
    };
    return text
      .replace(/\{goal:([^}]+)\}/gi, (_, name) => this.goal(name.trim()) ?? '?')
      .replace(/\{(\w+)\}/g, (m, k) => (k.toLowerCase() in vars ? vars[k.toLowerCase()] : m))
      .slice(0, 500);
  }

  #sendText(text) {
    this.recentSent.push(text);
    if (this.recentSent.length > 20) this.recentSent.shift();
    return this.send(text);
  }

  // Сообщение из чата: команда? + счётчик сообщений для таймеров
  onChat(m) {
    const text = String(m.text || '').trim();
    if (!text) return null;
    // свои же ответы бота не считаем и не обрабатываем
    const own = this.recentSent.indexOf(text);
    if (own >= 0) { this.recentSent.splice(own, 1); return null; }
    for (const t of this.data.timers) this.lines.set(t.id, (this.lines.get(t.id) || 0) + 1);

    const [first, ...args] = text.split(/\s+/);
    const word = first.toLowerCase();
    const c = this.data.commands.find((x) => x.enabled && (x.trigger === word || x.aliases.includes(word)));
    if (!c) return null;
    const rank = userRank(m.badges);
    if (rank < RANK[c.access]) return null;
    const now = this.now();
    if (rank < 3 && c.cooldown && now - (this.lastUsed.get(c.id) || 0) < c.cooldown * 1000) return null;
    this.lastUsed.set(c.id, now);
    c.uses = (c.uses || 0) + 1;
    const reply = this.render(c.response, { user: m.user, args, count: c.uses });
    this.#save();
    return Promise.resolve(this.#sendText(reply)).then(() => reply);
  }

  #sendTimed(t) {
    this.timerAt.set(t.id, this.now());
    this.lines.set(t.id, 0);
    this.lastTimedAt = this.now();
    return Promise.resolve(this.#sendText(this.render(t.text, {}))).then(() => { this.onChange(this.public()); return null; });
  }

  #tickTimers() {
    const now = this.now();
    if (now - this.lastTimedAt < 60_000) return; // не чаще раза в минуту, чтобы не засорять чат
    const live = !!this.context()?.live;
    for (const t of this.data.timers) {
      if (!t.enabled || (t.onlyLive && !live)) continue;
      if (now - (this.timerAt.get(t.id) || now) < t.interval * 60000) continue;
      if ((this.lines.get(t.id) || 0) < t.minLines) continue;
      this.#sendTimed(t).catch(() => {});
      return; // по одному за раз
    }
  }

  // для тестов
  tickNow() { this.#tickTimers(); }
}
