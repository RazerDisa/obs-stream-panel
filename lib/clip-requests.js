// «Клипы на потом»: стример голосом или в чате просит клип — панель ставит маркер
// на таймлайне VOD и запоминает момент, чтобы после стрима нарезать клип и отметить «готово».
// Список хранится только в памяти: переживает конец эфира, но очищается при закрытии приложения.
import crypto from 'node:crypto';

const MAX = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Что делать, когда стример просит клип (отдельно от автомоментов анализатора).
// Маркер ставится всегда; повтор OBS и клип Twitch — по желанию.
export const DEFAULTS = { replay: false, clip: false, clipDuration: 30 };

export function sanitizeSettings(s = {}, base = DEFAULTS) {
  const out = { ...base };
  for (const k of ['replay', 'clip']) if (typeof s?.[k] === 'boolean') out[k] = s[k];
  if (s?.clipDuration != null) out.clipDuration = Math.min(60, Math.max(5, Math.round(Number(s.clipDuration) || 30)));
  return out;
}

// Время в формате Twitch для ссылки на VOD: 1h02m03s
export const vodStamp = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`;
};

export class ClipRequests {
  constructor({ obs, twitch, onChange, settings, cooldown = 15, now = () => Date.now(), pollMs = 4000 }) {
    this.settings = sanitizeSettings(settings);
    this.pollMs = pollMs;
    this.obs = obs;
    this.twitch = twitch;
    this.onChange = onChange || (() => {});
    this.cooldown = cooldown; // секунд: повтор той же просьбы (голос + чат, два устройства) не дублируем
    this.now = now;
    this.list = [];
  }

  public() { return this.list; }

  setSettings(patch) {
    this.settings = sanitizeSettings(patch, this.settings);
    return this.settings;
  }

  #changed() { this.onChange(this.list); }

  async add({ phrase = '', source = 'voice', user = '' } = {}) {
    const at = this.now();
    const last = this.list[0];
    if (last && at - last.at < this.cooldown * 1000) return null;
    const [stream, record] = await Promise.all([
      this.obs.connected ? this.obs.call('GetStreamStatus').catch(() => null) : null,
      this.obs.connected ? this.obs.call('GetRecordStatus').catch(() => null) : null,
    ]);
    const tw = this.twitch.stream?.live;
    const live = !!stream?.outputActive || !!tw;
    const streamTime = stream?.outputActive ? stream.outputDuration
      : tw && this.twitch.stream.startedAt ? at - Date.parse(this.twitch.stream.startedAt) : null;
    const r = {
      requestId: crypto.randomUUID(),
      at,
      phrase: String(phrase || '').trim().slice(0, 200),
      source: source === 'chat' ? 'chat' : 'voice',
      user: String(user || '').slice(0, 50),
      streamTime: live && streamTime != null ? Math.max(0, streamTime) : null,
      recordTime: record?.outputActive ? record.outputDuration : null,
      sessionStart: live && streamTime != null ? at - streamTime : null,
      vodTime: null,
      vodUrl: null,
      clip: null,
      replaySaved: false,
      done: false,
      warnings: [],
    };
    this.list.unshift(r);
    if (this.list.length > MAX) this.list.length = MAX;
    this.#changed();

    const st = this.settings;
    const loggedIn = this.twitch.publicState().loggedIn;
    const tasks = [];
    // повтор OBS: в буфере как раз последние секунды — сохраняем сразу
    if (st.replay) {
      tasks.push((async () => {
        const rb = this.obs.connected ? await this.obs.call('GetReplayBufferStatus').catch(() => null) : null;
        if (!rb?.outputActive) { r.warnings.push('Повтор: буфер повтора в OBS выключен'); return; }
        await this.obs.call('SaveReplayBuffer');
        r.replaySaved = true;
      })().catch((e) => r.warnings.push(`Повтор: ${e.message}`)));
    }
    // клип Twitch: из последних N секунд эфира, сразу после просьбы
    if (st.clip) {
      if (!loggedIn) r.warnings.push('Клип: не выполнен вход в Twitch');
      else if (!live) r.warnings.push('Клип: эфир не идёт');
      else tasks.push(this.#clip(r, st.clipDuration));
    }
    if (tasks.length) await Promise.all(tasks);

    if (live && loggedIn) {
      try {
        const m = await this.twitch.action('marker', { description: `Клип: ${r.phrase || 'просьба стримера'}`.slice(0, 140) });
        r.vodTime = m?.position_seconds ?? null;
      } catch (e) { r.warnings.push(`Маркер Twitch: ${e.message}`); }
      const t = r.vodTime ?? (r.streamTime != null ? Math.round(r.streamTime / 1000) : null);
      if (t != null) {
        try {
          const v = await this.twitch.action('currentVod');
          if (v?.url) r.vodUrl = `${v.url}?t=${vodStamp(Math.max(0, t - 30))}`; // с запасом в 30 с до просьбы
        } catch { /* VOD не сохраняются — останется время */ }
      }
    }
    this.#changed();
    return r;
  }

  async #clip(r, duration) {
    try {
      const c = await this.twitch.action('createClip', { duration });
      r.clip = { id: c.id, editUrl: c.editUrl, duration: c.duration, url: null, status: 'processing' };
    } catch (e) {
      r.warnings.push(`Клип: ${e.message}`);
      return;
    }
    this.#waitClip(r); // ждём обработку в фоне
  }

  async #waitClip(r) {
    for (let i = 0; i < 15; i++) {
      await sleep(this.pollMs);
      try {
        const c = await this.twitch.action('getClip', { id: r.clip.id });
        if (c) {
          Object.assign(r.clip, { url: c.url, status: 'ready' });
          r.done = true; // клип готов — просьба выполнена (галочку можно снять)
          this.#changed();
          return;
        }
      } catch { /* попробуем ещё */ }
    }
    r.clip.status = 'failed';
    r.warnings.push('Клип: Twitch не смог его обработать');
    this.#changed();
  }

  setDone(requestId, done) {
    const r = this.#find(requestId);
    r.done = !!done;
    this.#changed();
    return r;
  }

  remove(requestId) {
    this.list = this.list.filter((x) => x.requestId !== requestId);
    this.#changed();
  }

  clearDone() {
    this.list = this.list.filter((x) => !x.done);
    this.#changed();
  }

  #find(id) {
    const r = this.list.find((x) => x.requestId === id);
    if (!r) throw new Error('Просьба не найдена');
    return r;
  }
}
