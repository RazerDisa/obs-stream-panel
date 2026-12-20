// Цели (сабы, фолловы, битсы) и счётчики на экране стрима.
// Значения считает сервер: события Twitch прибавляют сами, ручные — кнопками и макросами.
// Оверлей для OBS — public/goal.html?name=… (источник «Браузер»).
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_GOALS = 50;
export const SOURCES = {
  manual: 'Вручную',
  follows: 'Новые фолловеры',
  subs: 'Новые сабы (с продлениями и подарками)',
  bits: 'Битсы',
  followers: 'Всего фолловеров',
  subscribers: 'Всего сабов',
};
const TOTALS = new Set(['followers', 'subscribers']);

const num = (v, def = 0) => {
  const n = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : def;
};
const clean = (s, max = 60) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export class Goals {
  constructor({ path, onChange, onReached }) {
    this.path = path;
    this.onChange = onChange;
    this.onReached = onReached || (() => {});
    this.list = [];
    try {
      const saved = JSON.parse(fs.readFileSync(path, 'utf8'));
      if (Array.isArray(saved)) this.list = saved.filter((g) => g && g.id && g.name);
    } catch { /* целей ещё нет */ }
  }

  public() {
    return this.list.map((g) => ({ ...g }));
  }

  #save() {
    fs.writeFile(this.path, JSON.stringify(this.list, null, 1), () => {});
    this.onChange(this.public());
  }

  #find({ goalId, name }) {
    const g = goalId ? this.list.find((x) => x.id === goalId)
      : this.list.find((x) => x.name.toLowerCase() === clean(name).toLowerCase());
    if (!g) throw new Error(`Нет цели или счётчика «${name || goalId}»`);
    return g;
  }

  #setValue(g, value) {
    const before = g.value;
    g.value = Math.max(-1e9, Math.min(1e9, Math.round(value * 100) / 100));
    if (g.kind === 'goal' && g.target > 0 && before < g.target && g.value >= g.target) this.onReached(g);
  }

  action(op, p = {}) {
    switch (op) {
      case 'create': {
        if (this.list.length >= MAX_GOALS) throw new Error(`Не больше ${MAX_GOALS} целей и счётчиков`);
        const name = clean(p.name);
        if (!name) throw new Error('Введите название');
        if (this.list.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new Error(`«${name}» уже есть`);
        const g = {
          id: crypto.randomUUID().slice(0, 8),
          name,
          kind: p.kind === 'goal' ? 'goal' : 'counter',
          source: p.source in SOURCES ? p.source : 'manual',
          value: num(p.value),
          target: Math.max(0, num(p.target)),
          createdAt: Date.now(),
        };
        if (g.kind === 'goal' && !g.target) throw new Error('Укажите, сколько нужно набрать');
        this.list.push(g);
        this.#save();
        return g;
      }
      case 'update': {
        const g = this.#find(p);
        const patch = p.patch || {};
        if ('name' in patch) {
          const name = clean(patch.name);
          if (!name) throw new Error('Введите название');
          if (this.list.some((x) => x !== g && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`«${name}» уже есть`);
          g.name = name;
        }
        if ('kind' in patch) g.kind = patch.kind === 'goal' ? 'goal' : 'counter';
        if ('source' in patch && patch.source in SOURCES) g.source = patch.source;
        if ('target' in patch) g.target = Math.max(0, num(patch.target));
        if ('value' in patch) this.#setValue(g, num(patch.value));
        if (g.kind === 'goal' && !g.target) throw new Error('Укажите, сколько нужно набрать');
        this.#save();
        return g;
      }
      case 'delete': {
        const g = this.#find(p);
        this.list = this.list.filter((x) => x !== g);
        this.#save();
        return null;
      }
      case 'add': {
        const g = this.#find(p);
        this.#setValue(g, g.value + num(p.step, 1));
        this.#save();
        return g.value;
      }
      case 'set': {
        const g = this.#find(p);
        this.#setValue(g, num(p.value));
        this.#save();
        return g.value;
      }
      case 'reset': {
        const g = this.#find(p);
        g.value = 0;
        this.#save();
        return 0;
      }
      case 'move': {
        const g = this.#find(p);
        const i = this.list.indexOf(g);
        const j = Math.max(0, Math.min(this.list.length - 1, i + (p.dir < 0 ? -1 : 1)));
        this.list.splice(i, 1);
        this.list.splice(j, 0, g);
        this.#save();
        return null;
      }
      default: throw new Error(`Неизвестное действие с целью: ${op}`);
    }
  }

  // Событие Twitch → прибавить к целям с подходящим источником
  onEvent(ev) {
    const inc = {
      follow: { follows: 1, followers: 1 },
      sub: { subs: 1, subscribers: 1 },
      resub: { subs: 1 },
      gift: { subs: ev.amount || 1, subscribers: ev.amount || 1 },
      cheer: { bits: ev.amount || 0 },
    }[ev.kind];
    if (!inc) return;
    let changed = false;
    for (const g of this.list) {
      if (!inc[g.source]) continue;
      this.#setValue(g, g.value + inc[g.source]);
      changed = true;
    }
    if (changed) this.#save();
  }

  needsTotals() {
    return this.list.some((g) => TOTALS.has(g.source));
  }

  // Точные «всего фолловеров / сабов» с Twitch (события иногда теряются, отписки не приходят)
  applyTotals({ followers, subscribers }) {
    let changed = false;
    for (const g of this.list) {
      const v = g.source === 'followers' ? followers : g.source === 'subscribers' ? subscribers : null;
      if (v == null || v === g.value) continue;
      this.#setValue(g, v);
      changed = true;
    }
    if (changed) this.#save();
  }
}
