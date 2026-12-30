// Отметки моментов стрима: точное время эфира, записи и VOD на Twitch.
// После стрима по ним легко найти место в записи и нарезать клип.
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_STORED = 2000;
const MAX_SENT = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Moments {
  constructor({ path, obs, twitch, onChange }) {
    this.path = path;
    this.obs = obs;
    this.twitch = twitch;
    this.onChange = onChange;
    try { this.list = JSON.parse(fs.readFileSync(path, 'utf8')); } catch { this.list = []; }
    this.saveTimer = null;
  }

  recent() {
    return this.list.slice(0, MAX_SENT);
  }

  #changed() {
    // Запись на диск не чаще раза в секунду, панели узнают сразу.
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => fs.writeFile(this.path, JSON.stringify(this.list, null, 1), () => {}), 1000);
    this.onChange(this.recent());
  }

  // auto — момент нашёл анализатор: { kind, score, reason }; rewind — на сколько секунд он случился раньше
  async add({ note = '', marker = true, replay = false, clip = false, clipDuration = 30, auto = null, rewind = 0 } = {}) {
    const at = Date.now();
    const [stream, record] = await Promise.all([
      this.obs.connected ? this.obs.call('GetStreamStatus').catch(() => null) : null,
      this.obs.connected ? this.obs.call('GetRecordStatus').catch(() => null) : null,
    ]);
    const live = !!stream?.outputActive;
    const back = Math.max(0, Number(rewind) || 0) * 1000;
    const m = {
      id: crypto.randomUUID(),
      at,
      note: String(note || '').slice(0, 200),
      streamTime: live ? Math.max(0, stream.outputDuration - back) : null,
      recordTime: record?.outputActive ? Math.max(0, record.outputDuration - back) : null,
      sessionStart: live ? at - stream.outputDuration : null,
      vodTime: null,
      clip: null,
      replaySaved: false,
      warnings: [],
      rewindMs: back,
      ...(auto ? { auto } : {}),
    };
    this.list.unshift(m);
    if (this.list.length > MAX_STORED) this.list.length = MAX_STORED;
    this.#changed();

    const twitchReady = this.twitch.publicState().loggedIn;
    const tasks = [];
    const markerDone = marker && twitchReady && live
      ? this.twitch.action('marker', { description: m.note || 'Момент' })
        .then((r) => { m.vodTime = r?.position_seconds != null ? Math.max(0, r.position_seconds - back / 1000) : null; })
        .catch((e) => m.warnings.push(`Маркер Twitch: ${e.message}`))
      : Promise.resolve();
    tasks.push(markerDone);
    if (clip) {
      if (!twitchReady) m.warnings.push('Клип: не выполнен вход в Twitch');
      // после маркера: его позиция в записи — точная точка конца клипа
      else tasks.push(markerDone.then(() => this.#clip(m, clipDuration)));
    }
    if (replay) {
      tasks.push((async () => {
        const st = await this.obs.call('GetReplayBufferStatus').catch(() => null);
        if (!st?.outputActive) { m.warnings.push('Повтор: буфер повтора в OBS выключен'); return; }
        await this.obs.call('SaveReplayBuffer');
        m.replaySaved = true;
      })().catch((e) => m.warnings.push(`Повтор: ${e.message}`)));
    }
    if (tasks.length) {
      await Promise.all(tasks);
      this.#changed();
    }
    return m;
  }

  async #clip(m, duration) {
    try {
      // клип заканчивается на моменте нажатия (или срабатывания анализатора), а не начинается с него
      const c = await this.twitch.action('createClip', { duration, title: m.note, endAt: m.at, streamTime: m.streamTime != null ? m.streamTime + (m.rewindMs || 0) : null, vodOffset: m.vodTime != null ? m.vodTime + (m.rewindMs || 0) / 1000 : undefined });
      m.clip = { id: c.id, editUrl: c.editUrl, duration: c.duration, source: c.source, url: null, status: 'processing',
        vod: c.source === 'vod' && c.vodId ? { end: c.vodOffset, sentOffset: c.sentOffset, vodId: c.vodId, mode: c.mode } : null };
      if (c.fallback) m.warnings.push(`Клип снят с момента нажатия, а не до него: ${c.fallback}. Нужный кусок можно выбрать по ссылке «Обрезать / название» или нарезать из записи по маркеру`);
    } catch (e) {
      m.warnings.push(`Клип: ${e.message}`);
      return;
    }
    this.#waitClip(m); // ждём обработку в фоне
  }

  async #waitClip(m) {
    // Twitch советует ждать появления клипа в Get Clips; если его нет через минуту — создание не удалось.
    for (let i = 0; i < 15; i++) {
      await sleep(4000);
      try {
        const c = await this.twitch.action('getClip', { id: m.clip.id });
        if (c) {
          // клип из записи: проверяем, что он закончился на просьбе, а не начался с неё
          if (m.clip.vod && !m.clip.checked) {
            m.clip.checked = true;
            const again = await this.twitch.action('checkVodClip', { clip: c, ...m.clip.vod, duration: m.clip.duration, title: m.note || undefined }).catch(() => null);
            if (again?.id) {
              m.warnings.push('Twitch отсчитал первый клип не с той стороны (вышло то, что было после просьбы) — клип нарезан заново, из того, что было до. Первый клип можно удалить на Twitch');
              m.clip = { id: again.id, editUrl: again.editUrl, duration: again.duration, source: 'vod', url: null, status: 'processing', checked: true, wrongUrl: c.url };
              this.#changed();
              i = -1;
              continue;
            }
          }
          Object.assign(m.clip, { url: c.url, thumbnail: c.thumbnail, status: 'ready' });
          this.#changed();
          return;
        }
      } catch { /* попробуем ещё */ }
    }
    m.clip.status = 'failed';
    m.warnings.push('Клип: Twitch не смог его обработать');
    this.#changed();
  }

  update(id, { note }) {
    const m = this.list.find((x) => x.id === id);
    if (!m) throw new Error('Отметка не найдена');
    if (typeof note === 'string') m.note = note.slice(0, 200);
    this.#changed();
  }

  remove(id) {
    this.list = this.list.filter((x) => x.id !== id);
    this.#changed();
  }

  clear() {
    this.list = [];
    this.#changed();
  }
}
