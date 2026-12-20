// «Клипы на потом»: стример голосом или в чате просит клип — панель ставит маркер
// на таймлайне VOD и запоминает момент, чтобы после стрима нарезать клип и отметить «готово».
// Список хранится только в памяти: переживает конец эфира, но очищается при закрытии приложения.
import crypto from 'node:crypto';

const MAX = 300;

// Время в формате Twitch для ссылки на VOD: 1h02m03s
export const vodStamp = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`;
};

export class ClipRequests {
  constructor({ obs, twitch, onChange, cooldown = 15, now = () => Date.now() }) {
    this.obs = obs;
    this.twitch = twitch;
    this.onChange = onChange || (() => {});
    this.cooldown = cooldown; // секунд: повтор той же просьбы (голос + чат, два устройства) не дублируем
    this.now = now;
    this.list = [];
  }

  public() { return this.list; }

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
      done: false,
      warnings: [],
    };
    this.list.unshift(r);
    if (this.list.length > MAX) this.list.length = MAX;
    this.#changed();

    if (live && this.twitch.publicState().loggedIn) {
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
      this.#changed();
    }
    return r;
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
