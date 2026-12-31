// «Клипы на потом»: стример голосом или в чате просит клип — панель ставит маркер
// на таймлайне VOD и запоминает момент, чтобы после стрима нарезать клип и отметить «готово».
// Список хранится только в памяти: переживает конец эфира, но очищается при закрытии приложения.
import crypto from 'node:crypto';

const MAX = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Что делать, когда стример просит клип (отдельно от автомоментов анализатора).
// Маркер ставится всегда; повтор OBS и клип Twitch — по желанию.
export const DEFAULTS = {
  replay: false, clip: false, clipDuration: 30, liveFallback: false,
  // команда чата !!клип: кто может, на сколько секунд сдвигать назад (зрители видят эфир с задержкой), отвечать ли в чат
  chatCommand: true, chatWho: 'mods', chatDelay: 5, chatReply: true,
};
const CHAT_WHO = ['streamer', 'mods', 'vip', 'all'];

// ---------- Команда чата !!клип ----------

/** «!!клип», «!!клип 20», «!!clip смешной момент» → { seconds, note }; иначе null */
export function parseChatCommand(text) {
  const m = String(text || '').trim().match(/^!!\s*(клип|clip)(?=\s|$)(.*)$/iu);
  if (!m) return null;
  const rest = m[2].trim();
  const num = rest.match(/^(\d+)\s*(?:с|сек\S*|s|sec\S*)?(?=\s|$)/iu);
  const len = num ? parseClipDuration(`клип ${num[1]} секунд`) : parseClipDuration(`клип ${rest}`);
  const note = (num ? rest.slice(num[0].length) : rest).trim().slice(0, 100);
  return { seconds: len?.seconds ?? null, note };
}

/** Может ли автор сообщения пользоваться командой: стример — всегда */
export function canUseChatCommand(m, who, broadcasterId) {
  if (broadcasterId && m.userId === broadcasterId) return true;
  const b = m.badges || [];
  if (b.includes('broadcaster')) return true;
  if (who === 'streamer') return false;
  if (who === 'all') return true;
  if (b.includes('moderator') || b.includes('lead_moderator')) return true;
  return who === 'vip' && b.includes('vip');
}

// ---------- Длина клипа из фразы стримера ----------

const UNITS = { ноль: 0, один: 1, одну: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9 };
const TEENS = { десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18, девятнадцать: 19 };
const TENS = { двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60 };

// «сорок пять» → «45», «двадцать» → «20»: речь иногда приходит словами, а не цифрами
function wordsToDigits(text) {
  const words = text.split(/\s+/);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w in TENS) {
      const next = words[i + 1];
      if (next in UNITS && UNITS[next] > 0) { out.push(String(TENS[w] + UNITS[next])); i++; } else out.push(String(TENS[w]));
    } else if (w in TEENS) out.push(String(TEENS[w]));
    else if (w in UNITS && /^(сек|с$)/.test(words[i + 1] || '')) out.push(String(UNITS[w]));
    else out.push(w);
  }
  return out.join(' ');
}

const MIN_LEN = 5;
const MAX_LEN = 60;

/**
 * Длина клипа, названная в просьбе: «клип 15 секунд», «заклипай последние 45», «клип на минуту»,
 * «клип полминуты». null — длина не названа (тогда берётся значение из настроек).
 * Возвращает { seconds, asked } — asked: что назвал стример (до ограничения 5–60 с).
 */
export function parseClipDuration(text) {
  const t = wordsToDigits(String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[,.!?]/g, ' ').trim());
  if (!t) return null;
  const pick = (n) => (Number.isFinite(n) && n > 0 ? { seconds: Math.min(MAX_LEN, Math.max(MIN_LEN, Math.round(n))), asked: n } : null);
  let m;
  if (/пол\s*-?\s*минут/.test(t)) return pick(30);
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:сек\S*|с\b|seconds?\b|secs?\b|s\b)/))) return pick(Number(m[1]));
  if ((m = t.match(/(\d+)\s*минут/))) return pick(Number(m[1]) * 60);
  if (/(?:^|\s)(?:на\s+|одну\s+|1\s+)?минут[уаы]?(?!\s+назад)(?:\s|$)|(?:^|\s)minute\b/.test(t)) return pick(60);
  if ((m = t.match(/последни[еих]\s+(\d+)/))) return pick(Number(m[1]));
  if ((m = t.match(/(?:клип\S*|clip\S*)\s+(?:на\s+|в\s+)?(\d+)\b/))) return pick(Number(m[1]));
  return null;
}

export function sanitizeSettings(s = {}, base = DEFAULTS) {
  const out = { ...base };
  for (const k of ['replay', 'clip', 'liveFallback', 'chatCommand', 'chatReply']) if (typeof s?.[k] === 'boolean') out[k] = s[k];
  if (CHAT_WHO.includes(s?.chatWho)) out.chatWho = s.chatWho;
  if (s?.chatDelay != null) out.chatDelay = Math.min(30, Math.max(0, Math.round(Number(s.chatDelay) || 0)));
  if (s?.clipDuration != null) out.clipDuration = Math.min(60, Math.max(5, Math.round(Number(s.clipDuration) || 30)));
  return out;
}

// Время в формате Twitch для ссылки на VOD: 1h02m03s
export const vodStamp = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`;
};

export class ClipRequests {
  constructor({ obs, twitch, onChange, onClip, settings, cooldown = 15, now = () => Date.now(), pollMs = 4000 }) {
    this.onClip = onClip || (() => {}); // (просьба, 'ready' | 'failed', причина) — для ответа в чат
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

  // agoMs — сколько прошло с момента, когда прозвучало слово «клип» (распознавание речи отдаёт текст с задержкой):
  // на столько сдвигаем момент просьбы назад — клип заканчивается на самом слове, а не через несколько секунд
  // duration — длина, названная в команде; forceClip — клип Twitch, даже если «🎬 Клип Twitch» выключен (команда !!клип)
  async add({ phrase = '', source = 'voice', user = '', agoMs = 0, duration = null, forceClip = false, replyTo = '' } = {}) {
    const back = Math.min(60_000, Math.max(0, Math.round(Number(agoMs) || 0)));
    const at = this.now() - back;
    const last = this.list[0];
    if (last && at - last.at < this.cooldown * 1000) return null;
    const [stream, record] = await Promise.all([
      this.obs.connected ? this.obs.call('GetStreamStatus').catch(() => null) : null,
      this.obs.connected ? this.obs.call('GetRecordStatus').catch(() => null) : null,
    ]);
    const tw = this.twitch.stream?.live;
    const live = !!stream?.outputActive || !!tw;
    const streamTime = stream?.outputActive ? stream.outputDuration - back
      : tw && this.twitch.stream.startedAt ? at - Date.parse(this.twitch.stream.startedAt) : null;
    const r = {
      requestId: crypto.randomUUID(),
      at,
      phrase: String(phrase || '').trim().slice(0, 200),
      source: source === 'chat' ? 'chat' : 'voice',
      user: String(user || '').slice(0, 50),
      replyTo: String(replyTo || '').slice(0, 50),
      streamTime: live && streamTime != null ? Math.max(0, streamTime) : null,
      recordTime: record?.outputActive ? Math.max(0, record.outputDuration - back) : null,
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
    // клип Twitch: из последних N секунд эфира, сразу после просьбы.
    // Длину можно назвать во фразе («клип 15 секунд»), иначе — из настроек.
    const said = duration ? { seconds: Math.min(MAX_LEN, Math.max(MIN_LEN, Math.round(duration))), asked: duration } : parseClipDuration(r.phrase);
    if (said) { r.askedDuration = said.seconds; r.askedRaw = said.asked; }
    // маркер ставим первым: его позиция в записи — точная точка конца клипа
    const marker = live && loggedIn
      ? this.twitch.action('marker', { description: `Клип: ${r.phrase || 'просьба стримера'}`.slice(0, 140) })
        .then((m) => { r.vodTime = m?.position_seconds != null ? Math.max(0, m.position_seconds - back / 1000) : null; })
        .catch((e) => { r.warnings.push(`Маркер Twitch: ${e.message}`); })
      : Promise.resolve();
    if (st.clip || forceClip) {
      const no = !loggedIn ? 'не выполнен вход в Twitch' : !live ? 'эфир не идёт' : '';
      if (no) { r.warnings.push(`Клип: ${no}`); this.onClip(r, 'failed', no); }
      else tasks.push(marker.then(() => this.#clip(r, said?.seconds ?? st.clipDuration)));
    }
    if (live && loggedIn) tasks.push((async () => {
      await marker;
      const t = r.vodTime ?? (r.streamTime != null ? Math.round(r.streamTime / 1000) : null);
      if (t != null) {
        try {
          const v = await this.twitch.action('currentVod');
          if (v?.url) r.vodUrl = `${v.url}?t=${vodStamp(Math.max(0, t - 30))}`; // с запасом в 30 с до просьбы
        } catch { /* VOD не сохраняются — останется время */ }
      }
      this.#changed();
    })());
    if (tasks.length) await Promise.all(tasks);
    this.#changed();
    return r;
  }

  async #clip(r, duration) {
    try {
      // клип заканчивается на моменте просьбы — в него попадает то, что было ДО слова «клип»
      const c = await this.twitch.action('createClip', { duration, endAt: r.at, streamTime: r.streamTime, vodOffset: r.vodTime ?? undefined, liveFallback: this.settings.liveFallback });
      r.clip = { id: c.id, editUrl: c.editUrl, duration: c.duration, source: c.source, url: null, status: 'processing',
        vod: c.source === 'vod' && c.vodId ? { end: c.vodOffset, sentOffset: c.sentOffset, vodId: c.vodId, mode: c.mode } : null };
      if (c.fallback) r.warnings.push(`Клип снят с момента просьбы, а не до неё: ${c.fallback}. Нужный кусок можно выбрать по ссылке «Обрезать / название» или нарезать из записи по маркеру`);
    } catch (e) {
      r.warnings.push(`Клип: ${e.message}`);
      this.onClip(r, 'failed', e.message);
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
          // клип из записи: проверяем, что он закончился на просьбе, а не начался с неё
          if (r.clip.vod && !r.clip.checked) {
            r.clip.checked = true;
            const again = await this.twitch.action('checkVodClip', { clip: c, ...r.clip.vod, duration: r.clip.duration, title: undefined }).catch(() => null);
            if (again?.id) {
              r.warnings.push('Twitch отсчитал первый клип не с той стороны (вышло то, что было после просьбы) — клип нарезан заново, из того, что было до. Первый клип можно удалить на Twitch');
              r.clip = { id: again.id, editUrl: again.editUrl, duration: again.duration, source: 'vod', url: null, status: 'processing', checked: true, wrongUrl: c.url };
              this.#changed();
              i = -1;
              continue;
            }
          }
          Object.assign(r.clip, { url: c.url, status: 'ready' });
          r.done = true; // клип готов — просьба выполнена (галочку можно снять)
          this.#changed();
          this.onClip(r, 'ready');
          return;
        }
      } catch { /* попробуем ещё */ }
    }
    r.clip.status = 'failed';
    r.warnings.push('Клип: Twitch не смог его обработать');
    this.#changed();
    this.onClip(r, 'failed', 'Twitch не смог его обработать');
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
