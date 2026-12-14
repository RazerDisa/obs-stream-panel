// Кнопки-макросы в стиле Stream Deck: одна кнопка запускает цепочку действий.
// Выполняются на сервере, поэтому паузы и длинные цепочки доработают, даже если телефон уснёт.
import fs from 'node:fs';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_MACROS = 120;
const MAX_ACTIONS = 40;

export class Macros {
  constructor({ path, obs, twitch, moments, onChange, onRun }) {
    this.path = path;
    this.moments = moments;
    this.obs = obs;
    this.twitch = twitch;
    this.onChange = onChange;
    this.onRun = onRun;
    this.running = new Set();
    try { this.list = JSON.parse(fs.readFileSync(path, 'utf8')); } catch { this.list = []; }
  }

  save(list) {
    if (!Array.isArray(list)) throw new Error('Неверный формат кнопок');
    const clean = list.slice(0, MAX_MACROS).map((m) => ({
      id: typeof m.id === 'string' && m.id ? m.id.slice(0, 40) : crypto.randomUUID(),
      name: String(m.name || '').slice(0, 40),
      icon: String(m.icon || '').slice(0, 8),
      color: /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : '#2a2a30',
      confirm: !!m.confirm,
      actions: (Array.isArray(m.actions) ? m.actions : []).slice(0, MAX_ACTIONS)
        .filter((a) => a && typeof a.type === 'string')
        .map((a) => Object.fromEntries(Object.entries(a)
          .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
          .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 500) : v]))),
    }));
    this.list = clean;
    fs.writeFileSync(this.path, JSON.stringify(clean, null, 2));
    this.onChange(clean);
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

      case 'chat': return tw('chat', { message: a.text });
      case 'marker': return tw('marker', { description: a.text });
      case 'title': return tw('updateChannel', { title: a.text });
      case 'ad': return tw('ad', { length: Number(a.length) || 30 });

      default:
        throw new Error(`неизвестное действие «${a.type}»`);
    }
  }
}
