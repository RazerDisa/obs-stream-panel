// Кнопки-макросы в стиле Stream Deck: одна кнопка запускает цепочку действий.
// Выполняются на сервере, поэтому паузы и длинные цепочки доработают, даже если телефон уснёт.
import fs from 'node:fs';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_MACROS = 120;
const MAX_ACTIONS = 40;

// События OBS, после которых подсветка кнопок могла измениться.
const STATE_EVENTS = new Set([
  'InputMuteStateChanged', 'SceneItemEnableStateChanged', 'SourceFilterEnableStateChanged',
  'CurrentProgramSceneChanged', 'StreamStateChanged', 'RecordStateChanged', 'ReplayBufferStateChanged',
  'VirtualcamStateChanged', 'SceneItemCreated', 'SceneItemRemoved', 'InputNameChanged', 'SceneNameChanged',
  'SourceFilterCreated', 'SourceFilterRemoved', 'SourceFilterNameChanged', 'InputCreated', 'InputRemoved',
]);

async function evalState(s, q, tts) {
  switch (s.type) {
    case 'ttsOff': return !tts.summary().enabled;
    case 'ttsPaused': return tts.summary().paused;
    case 'muted': return (await q('GetInputMute', { inputName: s.input })).inputMuted;
    case 'sourceVisible': {
      const { sceneItemId } = await q('GetSceneItemId', { sceneName: s.scene, sourceName: s.source });
      return (await q('GetSceneItemEnabled', { sceneName: s.scene, sceneItemId })).sceneItemEnabled;
    }
    case 'filterOn': return (await q('GetSourceFilter', { sourceName: s.source, filterName: s.filter })).filterEnabled;
    case 'scene': return (await q('GetCurrentProgramScene')).currentProgramSceneName === s.scene;
    case 'streaming': return (await q('GetStreamStatus')).outputActive;
    case 'recording': return (await q('GetRecordStatus')).outputActive;
    case 'replay': return (await q('GetReplayBufferStatus')).outputActive;
    case 'vcam': return (await q('GetVirtualCamStatus')).outputActive;
    default: return undefined;
  }
}

export class Macros {
  constructor({ path, obs, twitch, moments, timers, tts, goals, shoutout, onChange, onRun, onStates }) {
    this.path = path;
    this.shoutout = shoutout;
    this.goals = goals;
    this.moments = moments;
    this.timers = timers;
    this.tts = tts;
    this.obs = obs;
    this.twitch = twitch;
    this.onChange = onChange;
    this.onRun = onRun;
    this.onStates = onStates;
    this.running = new Set();
    this.states = {};
    this.stateTimer = null;
    let data = null;
    try { data = JSON.parse(fs.readFileSync(path, 'utf8')); } catch { /* нет файла */ }
    // Старый формат — просто массив кнопок без страниц.
    if (Array.isArray(data)) data = { pages: [], macros: data };
    this.pages = data?.pages?.length ? data.pages : [{ id: 'main', name: 'Основные' }];
    this.list = (data?.macros || []).map((m) => ({ ...m, page: this.pages.some((p) => p.id === m.page) ? m.page : this.pages[0].id }));
  }

  save({ pages, macros }) {
    if (!Array.isArray(macros)) throw new Error('Неверный формат кнопок');
    const str = (v, n) => String(v ?? '').slice(0, n);
    const cleanPages = (Array.isArray(pages) ? pages : this.pages).slice(0, 30)
      .map((p) => ({ id: str(p.id, 40) || crypto.randomUUID(), name: str(p.name, 30) || 'Страница' }));
    if (!cleanPages.length) cleanPages.push({ id: 'main', name: 'Основные' });
    const pageIds = new Set(cleanPages.map((p) => p.id));
    const flat = (o) => Object.fromEntries(Object.entries(o || {})
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 500) : v]));
    const clean = macros.slice(0, MAX_MACROS).map((m) => ({
      id: typeof m.id === 'string' && m.id ? m.id.slice(0, 40) : crypto.randomUUID(),
      page: pageIds.has(m.page) ? m.page : cleanPages[0].id,
      name: str(m.name, 40),
      icon: str(m.icon, 8),
      color: /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : '#2a2a30',
      activeColor: /^#[0-9a-f]{6}$/i.test(m.activeColor) ? m.activeColor : '',
      confirm: !!m.confirm,
      key: str(m.key, 40),
      global: !!m.global,
      state: m.state && typeof m.state === 'object' ? flat(m.state) : { type: 'auto' },
      actions: (Array.isArray(m.actions) ? m.actions : []).slice(0, MAX_ACTIONS)
        .filter((a) => a && typeof a.type === 'string')
        .map(flat),
    }));
    this.pages = cleanPages;
    this.list = clean;
    fs.writeFileSync(this.path, JSON.stringify({ pages: this.pages, macros: this.list }, null, 2));
    this.onChange({ pages: this.pages, macros: this.list });
    this.refreshStates();
  }

  // ---------- Подсветка кнопок (как индикаторы на Stream Deck) ----------

  // Что показывает кнопка. «Авто» — по первому действию цепочки.
  static stateSpec(m) {
    const st = m.state || { type: 'auto' };
    if (st.type === 'none') return null;
    if (st.type && st.type !== 'auto') return st;
    const a = m.actions?.[0];
    switch (a?.type) {
      case 'mute': return { type: 'muted', input: a.input };
      case 'source': return { type: 'sourceVisible', scene: a.scene, source: a.source };
      case 'filter': return { type: 'filterOn', source: a.source, filter: a.filter };
      case 'scene': return { type: 'scene', scene: a.scene };
      case 'stream': return { type: 'streaming' };
      case 'record': return { type: 'recording' };
      case 'replay': return a.mode === 'toggle' ? { type: 'replay' } : null;
      case 'vcam': return { type: 'vcam' };
      case 'tts': return ['pause', 'resume', 'togglePause'].includes(a.op || 'togglePause') ? { type: 'ttsPaused' }
        : ['enable', 'disable', 'toggle'].includes(a.op) ? { type: 'ttsOff' } : null;
      default: return null;
    }
  }

  // Вызывается на каждое событие OBS: пересчитываем подсветку, если событие может её изменить.
  onObsEvent(type) {
    if (STATE_EVENTS.has(type)) this.refreshStates();
  }

  refreshStates() {
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => this.#computeStates().catch(() => {}), 120);
  }

  async #computeStates() {
    const memo = new Map();
    const q = (t, d) => {
      if (!this.obs.connected) return Promise.reject(new Error('OBS не подключён'));
      const k = t + JSON.stringify(d || {});
      if (!memo.has(k)) memo.set(k, this.obs.call(t, d));
      return memo.get(k);
    };
    const next = {};
    await Promise.all(this.list.map(async (m) => {
      const spec = Macros.stateSpec(m);
      if (!spec) return;
      try {
        next[m.id] = await evalState(spec, q, this.tts);
      } catch { /* источник не найден — без подсветки */ }
    }));
    if (JSON.stringify(next) !== JSON.stringify(this.states)) {
      this.states = next;
      this.onStates(next);
    }
  }

  async run(id) {
    const macro = this.list.find((m) => m.id === id);
    if (!macro) throw new Error('Кнопка не найдена');
    if (this.running.has(id)) return;
    this.running.add(id);
    this.onRun({ id, state: 'running' });
    try {
      for (const [i, a] of macro.actions.entries()) {
        try {
          await this.#runAction(a);
        } catch (e) {
          throw new Error(`Шаг ${i + 1}: ${e.message}`);
        }
      }
      this.onRun({ id, state: 'done' });
    } catch (e) {
      this.onRun({ id, state: 'error', error: e.message });
      throw e;
    } finally {
      this.running.delete(id);
    }
  }

  async #runAction(a) {
    const obs = (t, d) => this.obs.call(t, d);
    const tw = (action, p) => this.twitch.action(action, p);
    const pick = (mode, on, off, toggle) => (mode === on ? true : mode === off ? false : toggle);

    switch (a.type) {
      case 'scene': return obs('SetCurrentProgramScene', { sceneName: a.scene });
      case 'preview': return obs('SetCurrentPreviewScene', { sceneName: a.scene });
      case 'transition': return obs('TriggerStudioModeTransition');

      case 'source': {
        const { sceneItemId } = await obs('GetSceneItemId', { sceneName: a.scene, sourceName: a.source });
        let enabled = pick(a.mode, 'show', 'hide', null);
        if (enabled === null) {
          enabled = !(await obs('GetSceneItemEnabled', { sceneName: a.scene, sceneItemId })).sceneItemEnabled;
        }
        return obs('SetSceneItemEnabled', { sceneName: a.scene, sceneItemId, sceneItemEnabled: enabled });
      }

      case 'mute':
        if (a.mode === 'mute' || a.mode === 'unmute') return obs('SetInputMute', { inputName: a.input, inputMuted: a.mode === 'mute' });
        return obs('ToggleInputMute', { inputName: a.input });

      case 'volume':
        return obs('SetInputVolume', { inputName: a.input, inputVolumeDb: Math.max(-100, Math.min(26, Number(a.db) || 0)) });

      case 'filter': {
        let enabled = pick(a.mode, 'on', 'off', null);
        if (enabled === null) {
          enabled = !(await obs('GetSourceFilter', { sourceName: a.source, filterName: a.filter })).filterEnabled;
        }
        return obs('SetSourceFilterEnabled', { sourceName: a.source, filterName: a.filter, filterEnabled: enabled });
      }

      case 'text':
        return obs('SetInputSettings', { inputName: a.input, inputSettings: { text: a.text ?? '' } });

      case 'counter': {
        // Меняет последнее число в тексте: «Смерти: 5» → «Смерти: 6». Шаг 0 — сброс.
        const { inputSettings } = await obs('GetInputSettings', { inputName: a.input });
        const text = String(inputSettings.text ?? '');
        const step = Number(a.step) || 0;
        const m = text.match(/-?\d+(?!.*\d)/s);
        let next;
        if (m) {
          const n = step === 0 ? 0 : Number(m[0]) + step;
          next = text.slice(0, m.index) + n + text.slice(m.index + m[0].length);
        } else {
          next = `${text}${text ? ' ' : ''}${step === 0 ? 0 : step}`;
        }
        return obs('SetInputSettings', { inputName: a.input, inputSettings: { text: next } });
      }

      case 'media':
        return obs('TriggerMediaInputAction', { inputName: a.input, mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${a.action || 'RESTART'}` });

      case 'stream':
        return obs({ start: 'StartStream', stop: 'StopStream' }[a.mode] || 'ToggleStream');
      case 'record':
        return obs({ start: 'StartRecord', stop: 'StopRecord', pause: 'ToggleRecordPause' }[a.mode] || 'ToggleRecord');
      case 'replay':
        return obs(a.mode === 'toggle' ? 'ToggleReplayBuffer' : 'SaveReplayBuffer');
      case 'vcam':
        return obs('ToggleVirtualCam');
      case 'hotkey':
        return obs('TriggerHotkeyByName', { hotkeyName: a.hotkey });

      case 'delay':
        return sleep(Math.max(0, Math.min(60_000, Number(a.ms) || 0)));

      case 'moment':
        return this.moments.add({ note: a.text, marker: a.marker !== 'no', replay: a.replay === 'yes' });
      case 'clip':
        return this.moments.add({ note: a.text, marker: true, clip: true, clipDuration: Number(a.duration) || 30 });

      case 'timer': {
        // Таймер ищется по названию. Если его нет, «Запустить» создаёт новый.
        const t = this.timers.findByName(a.name);
        const op = a.op || 'start';
        if (!t) {
          if (op !== 'start' && op !== 'restart' && op !== 'toggle') throw new Error(`Таймер «${a.name}» не найден`);
          return this.timers.add({ name: a.name, minutes: a.minutes || 5, start: true });
        }
        if (op === 'restart') {
          if (a.minutes) this.timers.update(t.id, { minutes: a.minutes });
          this.timers.reset(t.id);
          return this.timers.start(t.id);
        }
        if (op === 'adjust') return this.timers.adjust(t.id, Number(a.minutes) || 1);
        return this.timers.action(op, { timerId: t.id });
      }

      case 'goal': {
        // Цель или счётчик на экране: +1, −1, задать, сбросить
        const op = a.op || 'add';
        if (op === 'reset') return this.goals.action('reset', { name: a.name });
        if (op === 'set') return this.goals.action('set', { name: a.name, value: a.value });
        return this.goals.action('add', { name: a.name, step: op === 'sub' ? -Math.abs(Number(a.step) || 1) : Number(a.step) || 1 });
      }

      case 'tts': {
        // Озвучка: вкл/выкл, пауза, пропуск, очистка очереди, громкость, произнести текст
        const op = a.op || 'togglePause';
        if (op === 'say') return this.tts.control('say', { text: a.text, voiceId: a.voice || null, displayName: 'Кнопка' });
        if (op === 'volume') return this.tts.control('volume', { volume: Number(a.volume) });
        if (!this.tts.control(op)) throw new Error('Неизвестная команда озвучки');
        return null;
      }

      case 'chat': return tw('chat', { message: a.text });
      case 'marker': return tw('marker', { description: a.text });
      case 'title': return tw('updateChannel', { title: a.text });
      case 'ad': return tw('ad', { length: Number(a.length) || 30 });
      case 'shoutout': return this.shoutout({ login: String(a.login || '').replace(/^@/, '').trim() });
      case 'announce': return tw('announce', { message: a.text, color: a.color || 'primary' });
      case 'chatMode': {
        // Режимы чата: только смайлы, только фолловеры, медленный, только сабы, уникальные
        const key = { emote: 'emote_mode', followers: 'follower_mode', slow: 'slow_mode', subs: 'subscriber_mode', unique: 'unique_chat_mode' }[a.mode];
        if (!key) throw new Error('не выбран режим чата');
        const cur = await tw('getChatSettings', {});
        const on = pick(a.op, 'on', 'off', !cur[key]);
        const patch = { [key]: on };
        if (key === 'slow_mode' && on) patch.slow_mode_wait_time = Math.max(3, Math.min(120, Number(a.seconds) || 30));
        if (key === 'follower_mode' && on) patch.follower_mode_duration = Math.max(0, Number(a.minutes) || 0);
        return tw('updateChatSettings', { settings: patch });
      }
      case 'clearChat': return tw('clearChat', {});
      case 'reward': {
        // Награда за баллы: включить/выключить или пауза (только созданные через панель)
        const list = await tw('listRewards', {});
        const r = list.find((x) => x.id === a.rewardId || x.title.toLowerCase() === String(a.reward || '').toLowerCase());
        if (!r) throw new Error(`нет награды «${a.reward || a.rewardId}»`);
        if (a.op === 'pause' || a.op === 'unpause' || a.op === 'togglePause') {
          return tw('updateReward', { rewardId: r.id, paused: pick(a.op, 'pause', 'unpause', !r.paused) });
        }
        return tw('updateReward', { rewardId: r.id, enabled: pick(a.op, 'on', 'off', !r.enabled) });
      }

      default:
        throw new Error(`неизвестное действие «${a.type}»`);
    }
  }
}
