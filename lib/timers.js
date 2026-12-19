// Таймеры обратного отсчёта: стример сам задаёт название и время в минутах.
// Отсчёт ведёт сервер, поэтому таймер идёт одинаково на всех устройствах,
// даже если панель на телефоне закрыта, и не сбивается при перезапуске.
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_TIMERS = 50;
const MIN_MINUTES = 0.05; // 3 секунды — для проверки
const MAX_MINUTES = 24 * 60;

export const timerMinutes = (v) => {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n));
};

export class Timers {
  constructor({ path, onChange, onDone }) {
    this.path = path;
    this.onChange = onChange;
    this.onDone = onDone;
    this.list = [];
    try {
      const saved = JSON.parse(fs.readFileSync(path, 'utf8'));
      if (Array.isArray(saved)) this.list = saved.filter((t) => t && t.id && t.duration > 0);
    } catch { /* таймеров ещё нет */ }
    // Таймер, который закончился, пока панель была выключена, считается завершённым.
    this.#check(false);
    this.tick = setInterval(() => this.#check(true), 250);
  }

  stop() { clearInterval(this.tick); }

  // Состояние для панелей: оставшееся время считается на сервере.
  public() {
    const now = Date.now();
    return this.list.map((t) => ({
      id: t.id,
      name: t.name,
      duration: t.duration,
      status: t.status,
      endsAt: t.status === 'running' ? t.endsAt : null,
      left: t.status === 'running' ? Math.max(0, t.endsAt - now) : t.status === 'done' ? 0 : t.left,
      doneAt: t.doneAt || null,
    }));
  }

  #changed() {
    fs.writeFile(this.path, JSON.stringify(this.list, null, 1), () => {});
    this.onChange(this.public());
  }

  #check(notify) {
    const now = Date.now();
    let changed = false;
    for (const t of this.list) {
      if (t.status === 'running' && now >= t.endsAt) {
        t.status = 'done';
        t.left = 0;
        t.doneAt = t.endsAt;
        changed = true;
        if (notify) this.onDone({ id: t.id, name: t.name, duration: t.duration });
      }
    }
    if (changed) this.#changed();
  }

  #get(id) {
    const t = this.list.find((x) => x.id === id);
    if (!t) throw new Error('Таймер не найден');
    return t;
  }

  findByName(name) {
    const n = String(name || '').trim().toLowerCase();
    return n ? this.list.find((t) => t.name.toLowerCase() === n) : null;
  }

  add({ name, minutes, start = true }) {
    const min = timerMinutes(minutes);
    if (!min) throw new Error('Укажите время в минутах, например 5 или 0.5');
    if (this.list.length >= MAX_TIMERS) throw new Error(`Не больше ${MAX_TIMERS} таймеров`);
    const duration = Math.round(min * 60_000);
    const t = {
      id: crypto.randomUUID(),
      name: String(name || '').trim().slice(0, 40) || `Таймер ${this.list.length + 1}`,
      duration,
      status: 'idle',
      left: duration,
      endsAt: null,
      doneAt: null,
    };
    this.list.push(t);
    if (start) this.#start(t);
    this.#changed();
    return t.id;
  }

  update(id, { name, minutes }) {
    const t = this.#get(id);
    if (typeof name === 'string' && name.trim()) t.name = name.trim().slice(0, 40);
    if (minutes != null) {
      const min = timerMinutes(minutes);
      if (!min) throw new Error('Укажите время в минутах, например 5 или 0.5');
      t.duration = Math.round(min * 60_000);
      // Новое время применяется сразу: таймер начинает отсчёт заново с этой длины.
      if (t.status === 'running') t.endsAt = Date.now() + t.duration;
      else { t.status = 'idle'; t.left = t.duration; t.doneAt = null; }
    }
    this.#changed();
  }

  #start(t) {
    if (t.status === 'running') return;
    const left = t.status === 'done' || !(t.left > 0) ? t.duration : t.left;
    t.status = 'running';
    t.endsAt = Date.now() + left;
    t.doneAt = null;
  }

  start(id) { this.#start(this.#get(id)); this.#changed(); }

  pause(id) {
    const t = this.#get(id);
    if (t.status !== 'running') return;
    t.left = Math.max(0, t.endsAt - Date.now());
    t.status = 'paused';
    t.endsAt = null;
    this.#changed();
  }

  toggle(id) {
    const t = this.#get(id);
    if (t.status === 'running') this.pause(id);
    else this.start(id);
  }

  reset(id) {
    const t = this.#get(id);
    t.status = 'idle';
    t.left = t.duration;
    t.endsAt = null;
    t.doneAt = null;
    this.#changed();
  }

  // ±минуты к идущему или стоящему таймеру.
  adjust(id, deltaMinutes) {
    const t = this.#get(id);
    const d = Math.round((Number(deltaMinutes) || 0) * 60_000);
    if (!d) return;
    if (t.status === 'running') {
      t.endsAt = Math.max(Date.now() + 1000, t.endsAt + d);
    } else if (t.status === 'done') {
      if (d < 0) return;
      t.status = 'running';
      t.endsAt = Date.now() + d;
      t.doneAt = null;
    } else {
      t.left = Math.max(1000, (t.left || 0) + d);
    }
    this.#changed();
  }

  remove(id) {
    this.list = this.list.filter((t) => t.id !== id);
    this.#changed();
  }

  move(id, dir) {
    const i = this.list.findIndex((t) => t.id === id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= this.list.length) return;
    [this.list[i], this.list[j]] = [this.list[j], this.list[i]];
    this.#changed();
  }

  // Одна точка входа для панели и кнопок-макросов.
  action(op, p = {}) {
    switch (op) {
      case 'add': return this.add(p);
      case 'update': return this.update(p.timerId, p);
      case 'start': return this.start(p.timerId);
      case 'pause': return this.pause(p.timerId);
      case 'toggle': return this.toggle(p.timerId);
      case 'reset': return this.reset(p.timerId);
      case 'adjust': return this.adjust(p.timerId, p.delta);
      case 'remove': return this.remove(p.timerId);
      case 'move': return this.move(p.timerId, p.dir);
      default: throw new Error('Неизвестное действие с таймером');
    }
  }
}
