// Озвучка (бывший Kr4v3r TTS) внутри панели: чат Twitch → очередь → синтез → плеер в OBS.
// Ядро озвучки (lib/tts/*) осталось прежним; здесь оно подключается к серверу панели:
// общий вход в Twitch, общий пароль панели, общий адрес и одна страница-оверлей для OBS.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Перенос данных из отдельной программы Kr4v3r TTS (если она стояла на этом компьютере).
function oldTtsDirs() {
  const dirs = [];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Kr4v3r TTS', 'data'));
  dirs.push(path.join(os.homedir(), '.config', 'Kr4v3r TTS', 'data'));
  return dirs;
}

export function importOldTts(target) {
  if (fs.existsSync(path.join(target, 'settings.json'))) return null;
  for (const dir of oldTtsDirs()) {
    if (!fs.existsSync(path.join(dir, 'settings.json'))) continue;
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(dir, target, { recursive: true });
    return dir;
  }
  return null;
}

// Старые настройки алертов панели → уведомления озвучки (один раз, при первом запуске).
function migratePanelAlerts(settings, a) {
  if (!a) return;
  const al = JSON.parse(JSON.stringify(settings.get('alerts')));
  const on = (k, v) => { if (typeof v === 'boolean' && al[k]) al[k].enabled = v; };
  on('follow', a.follow);
  on('sub', a.sub); on('resub', a.sub);
  on('subgift', a.gift); on('submysterygift', a.gift);
  on('cheer', a.cheer);
  on('raid', a.raid);
  if (a.minBits) al.cheer.minBits = a.minBits;
  if (a.minRaid) al.raid.minViewers = a.minRaid;
  settings.update({ alerts: al });
}

/**
 * @param {object} o
 * @param {string} o.dataDir  папка данных озвучки
 * @param {import('./twitch.js').Twitch} o.twitch  вход в Twitch панели
 * @param {object} [o.oldAlerts]  настройки алертов старой панели (для переноса)
 */
export function createTts({ dataDir, twitch, oldAlerts }) {
  // Ядро читает папку данных из переменной окружения при загрузке модулей.
  const imported = importOldTts(dataDir);
  const fresh = !fs.existsSync(path.join(dataDir, 'settings.json'));
  process.env.TTS_DATA_DIR = dataDir;
  fs.mkdirSync(dataDir, { recursive: true });

  const { Settings } = require('./tts/settings.js');
  const { App, fillTemplate, plural, tierName } = require('./tts/app.js');
  const { listEdgeVoices, listAzureVoices, configureAzure, configureEdgeFallback, synthesize, plan } = require('./tts/tts.js');
  configureAzure(() => ({ key: settings.get('azureKey'), region: settings.get('azureRegion') }));
  configureEdgeFallback(() => settings.get('edgeFallback'));
  const { EFFECTS } = require('./tts/effects.js');
  const { cleanMessage } = require('./tts/textfilter.js');
  const piper = require('./tts/piper.js');
  const media = require('./tts/media.js');

  const settings = new Settings();
  const app = new App(settings);
  if (imported) app.log('system', `Настройки, голоса и медиатека перенесены из Kr4v3r TTS (${imported})`);
  else if (fresh) migratePanelAlerts(settings, oldAlerts);

  const panels = new Set();
  const players = new Set();
  let browserVoices = [];
  const previewCache = new Map();
  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const toPanels = (msg) => panels.forEach((ws) => send(ws, msg));
  const toPlayers = (msg) => players.forEach((ws) => send(ws, msg));
  const summaryListeners = new Set();
  const notifySummary = () => { const s = summary(); summaryListeners.forEach((fn) => fn(s)); };

  // ---------- Чат Twitch ----------
  // Канал — из настроек озвучки, а если там пусто — канал, в который вошли в панели.
  const channel = () => (settings.get('channel') || twitch.user?.login || '').toLowerCase();
  app.connectChat = () => {
    const s = settings.data;
    app.chat.connect({ channel: channel(), username: s.botUsername, token: s.botToken });
  };
  let lastLogin = twitch.user?.login || '';
  twitch.on('state', () => {
    const login = twitch.user?.login || '';
    if (login !== lastLogin) {
      lastLogin = login;
      if (!settings.get('channel')) app.connectChat();
      toPanels({ type: 'settings', settings: publicSettings() });
    }
  });

  // Ответы в чат: от бота, если задан его токен, иначе от аккаунта, которым вошли в панели.
  app.reply = (text) => {
    if (!settings.get('replyInChat') || !text) return;
    if (app.chat.canSend) { app.chat.say(text); return; }
    if (twitch.user) twitch.action('chat', { message: text }).catch((e) => app.log('error', `Ответ в чат: ${e.message}`));
  };

  // Уровень доступа «фолловеры»: спрашиваем Twitch, когда зритель зафолловил канал.
  app.followCheck = async (m) => {
    if (!twitch.user) throw new Error('войдите в Twitch в панели (вкладка Twitch)');
    if (channel() !== twitch.user.login.toLowerCase()) {
      throw new Error(`фоллов проверяется только на своём канале (${twitch.user.login}), а озвучка подключена к #${channel()}`);
    }
    return twitch.action('followedAt', { userId: m.userId, login: m.login });
  };

  // События из EventSub панели: фолловы, битсы, награды за баллы.
  twitch.on('event', (ev) => {
    // новый фолловер: сразу запоминаем время фоллова, чтобы уровень «фолловеры» учёл его без запроса
    if (ev.kind === 'follow' && ev.login) app.follows.set(String(ev.login).toLowerCase(), { at: Date.now(), checked: Date.now() });
    if (ev.kind === 'follow') app.onFollow({ login: ev.login || String(ev.user || '').toLowerCase(), displayName: ev.user });
    else if (ev.kind === 'cheer') onCheer(ev);
    else if (ev.kind === 'reward') {
      app.onRedemption({ login: ev.login, displayName: ev.user, rewardId: ev.rewardId, rewardTitle: ev.rewardTitle, input: ev.message || '', cost: ev.amount });
    }
  });
  const syncRewardsSource = () => { app.rewardsViaEventSub = twitch.hasTopic?.('channel.channel_points_custom_reward_redemption.add') || false; };
  twitch.on('state', syncRewardsSource);

  function onCheer(ev) {
    const s = settings.data;
    const conf = s.alerts.cheer;
    if (!conf?.enabled || ev.amount < (conf.minBits || 1)) return;
    if (ev.login && s.bannedUsers.includes(ev.login)) return;
    let message = '';
    if (conf.readMessage && ev.message) {
      const c = cleanMessage(ev.message, { bits: ev.amount }, s);
      if (!c.blocked) message = c.text;
    }
    const user = ev.user || 'Аноним';
    const text = fillTemplate(conf.text, { user, amount: ev.amount, bits: ev.amount, bitsText: plural(ev.amount, 'битс', 'битса', 'битс'), message });
    app.enqueueAlert({ kind: 'cheer', conf, text, displayName: user, login: ev.login || '' });
  }

  // ---------- Состояние для панелей ----------
  function publicSettings() {
    const p = settings.public();
    return { ...p, panelChannel: twitch.user?.login || '', effectiveChannel: channel() };
  }
  function playerSettings() {
    const s = settings.data;
    return { volume: s.volume, chime: s.chime, alertChime: s.alertChime, showSubtitles: s.showSubtitles, maxDuration: s.maxDuration };
  }
  function summary() {
    const st = app.state();
    const s = settings.data;
    return {
      enabled: s.enabled, paused: s.paused, volume: s.volume,
      players: st.players, chat: st.chat,
      current: st.current ? { id: st.current.id, displayName: st.current.displayName, text: st.current.text, source: st.current.source } : null,
      queue: st.queue.length,
    };
  }

  app.on('state', () => { toPanels({ type: 'state', state: app.state() }); notifySummary(); });
  app.on('log', (entry) => toPanels({ type: 'log', entry }));
  app.on('settings', () => {
    toPanels({ type: 'settings', settings: publicSettings() });
    toPlayers({ type: 'settings', settings: playerSettings() });
    notifySummary();
  });
  app.on('player', (msg) => toPlayers(msg));

  // ---------- Piper: установка и скачивание голосов с прогрессом ----------
  let piperTask = null;
  const broadcastPiper = () => toPanels({ type: 'piper', status: piper.status(), task: piperTask });
  async function runPiperTask(label, fn) {
    if (piperTask && !piperTask.done) return;
    piperTask = { label, progress: 0, done: false, error: null };
    broadcastPiper();
    let last = 0;
    try {
      await fn((frac) => {
        piperTask.progress = frac;
        if (Date.now() - last > 400) { last = Date.now(); broadcastPiper(); }
      });
      piperTask = { label, progress: 1, done: true, error: null };
      app.log('system', `Piper: ${label} — готово`);
    } catch (e) {
      piperTask = { label, progress: 0, done: true, error: e.message };
      app.log('error', `Piper: ${label} — ошибка: ${e.message}`);
    }
    broadcastPiper();
  }

  // ---------- HTTP ----------
  const sendJson = (res, code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  /**
   * Запросы озвучки. Возвращает true, если запрос обработан.
   * canWrite — запрос можно выполнять (вход выполнен и он пришёл со страницы панели).
   */
  async function handleHttp(req, res, url, { allowed, sameOrigin }) {
    const p = url.pathname;
    const audioMatch = p.match(/^\/audio\/([\w-]+)\.mp3$/);
    const mediaMatch = p.match(/^\/media\/([^/]+)$/);
    const api = p.startsWith('/api/tts/');
    if (!audioMatch && !mediaMatch && !api) return false;
    if (!allowed) { sendJson(res, 401, { error: 'Нужно войти в панель' }); return true; }

    if (audioMatch) {
      const buf = app.audio.get(audioMatch[1]) || previewCache.get(audioMatch[1]);
      if (!buf) { res.writeHead(404).end(); return true; }
      const type = buf.toString('ascii', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      res.end(buf);
      return true;
    }
    if (mediaMatch) { media.serve(req, res, decodeURIComponent(mediaMatch[1])); return true; }

    const route = p.slice('/api/tts'.length);
    const post = req.method === 'POST';
    if (post && !sameOrigin) { sendJson(res, 403, { error: 'запрещено' }); return true; }
    try {
      if (route === '/media') return sendJson(res, 200, media.list()), true;
      if (route === '/media/upload' && post) {
        const r = await media.saveStream(url.searchParams.get('name'), req);
        toPanels({ type: 'media', list: media.list() });
        sendJson(res, 200, r);
        return true;
      }
      if (route === '/piper/status') return sendJson(res, 200, piper.status()), true;
      if (route === '/piper/catalog') return sendJson(res, 200, await piper.catalog()), true;
      if (route === '/piper/install-upload' && post) {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 200 * 1048576) return sendJson(res, 413, { error: 'файл больше 200 МБ' }), true;
          chunks.push(c);
        }
        await piper.installFromUpload(Buffer.concat(chunks));
        broadcastPiper();
        return sendJson(res, 200, { ok: true }), true;
      }
      if (route === '/piper/upload' && post) {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 400 * 1048576) return sendJson(res, 413, { error: 'файл больше 400 МБ' }), true;
          chunks.push(c);
        }
        const r = piper.saveUpload(url.searchParams.get('name') || '', Buffer.concat(chunks));
        broadcastPiper();
        sendJson(res, 200, r);
        return true;
      }
      if (route === '/edge-voices') {
        // список голосов Microsoft: из Edge, а если он недоступен и есть ключ Azure — из Azure (имена одинаковые)
        try { return sendJson(res, 200, await listEdgeVoices()), true; } catch (e) {
          if (!settings.get('azureKey')) throw e;
          return sendJson(res, 200, await listAzureVoices()), true;
        }
      }
      if (route === '/azure-voices') return sendJson(res, 200, await listAzureVoices()), true;
      if (route === '/rewards') {
        if (!twitch.user) return sendJson(res, 401, { error: 'Войдите в Twitch в панели (вкладка Twitch)' }), true;
        return sendJson(res, 200, await twitch.action('listRewards', {})), true;
      }
      if (route === '/rewards/action' && post) {
        if (!twitch.user) return sendJson(res, 401, { error: 'Войдите в Twitch в панели (вкладка Twitch)' }), true;
        const chunks = [];
        for await (const c of req) { chunks.push(c); if (chunks.length > 64) break; }
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* пустое тело */ }
        if (!['createReward', 'updateReward', 'deleteReward'].includes(body.op)) return sendJson(res, 400, { error: 'неизвестное действие' }), true;
        const { op, ...params } = body;
        return sendJson(res, 200, { ok: true, rewardId: await twitch.action(op, params) }), true;
      }
      if (route === '/preview') {
        // прослушивание голоса только у себя: не попадает в очередь и на стрим
        const v = settings.findVoice(url.searchParams.get('voice')) || settings.defaultVoice();
        const text = (url.searchParams.get('text') || 'Привет! Так звучит этот голос. And this is how it sounds in English.').slice(0, 300);
        if (!v) return sendJson(res, 400, { error: 'нет голоса' }), true;
        const detect = settings.get('detectLanguage');
        const rate = settings.get('rate') + v.rate;
        const pitch = settings.get('pitch') + v.pitch;
        if (v.engine === 'browser') return sendJson(res, 200, { browser: { rate, pitch, segments: plan(text, v, detect) }, effect: v.effect }), true;
        const buf = await synthesize(text, v, { rate, pitch, detect });
        const id = 'preview-' + Date.now();
        previewCache.set(id, buf);
        setTimeout(() => previewCache.delete(id), 120000).unref?.();
        return sendJson(res, 200, { audioUrl: `/audio/${id}.mp3`, effect: v.effect }), true;
      }
    } catch (e) {
      sendJson(res, e.status === 401 ? 401 : 502, { error: e.message });
      return true;
    }
    sendJson(res, 404, { error: 'нет такого адреса' });
    return true;
  }

  // ---------- Плеер (источник «Браузер» в OBS) ----------
  function addPlayer(ws) {
    players.add(ws);
    send(ws, { type: 'settings', settings: playerSettings() });
    app.setPlayers(players.size);
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'ended') app.finish(m.id);
      if (m.type === 'error') app.log('error', `Плеер: ${String(m.message).slice(0, 300)}`);
      // плеер сообщает, какие голоса есть в его браузере (для движка browser)
      if (m.type === 'browserVoices' && Array.isArray(m.voices)) {
        browserVoices = m.voices.slice(0, 500).map((v) => ({ name: String(v.name).slice(0, 200), lang: String(v.lang).slice(0, 20) }));
        toPanels({ type: 'browserVoices', voices: browserVoices });
      }
    });
    ws.on('close', () => { players.delete(ws); app.setPlayers(players.size); });
  }

  // ---------- Страница озвучки (/tts) ----------
  function addPanel(ws) {
    panels.add(ws);
    send(ws, {
      type: 'init', settings: publicSettings(), state: app.state(), logs: app.logs, effects: EFFECTS, browserVoices,
      media: media.list(),
    });
    ws.on('close', () => panels.delete(ws));
  }

  function testAlert(kind, viewers) {
    // имитация события Twitch: проходит тот же путь, что и настоящее
    const samples = {
      sub: { kind: 'sub', login: 'test', displayName: 'Тест', tier: '1' },
      resub: { kind: 'resub', login: 'test', displayName: 'Тест', months: 12, tier: '1', text: 'Год с вами, спасибо за стримы!' },
      subgift: { kind: 'subgift', login: 'test', displayName: 'Тест', recipient: 'Счастливчик' },
      submysterygift: { kind: 'submysterygift', login: 'test', displayName: 'Тест', giftCount: 5 },
      raid: { kind: 'raid', login: 'test', displayName: 'Тест', raider: 'Тест', viewers: Number(viewers) || 42 },
    };
    if (kind === 'follow') { app.followed?.delete('test'); app.onFollow({ login: 'test', displayName: 'Тест' }); }
    else if (kind === 'cheer') onCheer({ user: 'Тест', login: 'test', amount: Math.max(100, settings.get('alerts').cheer?.minBits || 1), message: 'Держи битсы!' });
    else if (samples[kind]) app.onUserNotice({ emotes: '', text: '', ...samples[kind] });
  }

  function onPanelMessage(ws, m) {
    const toast = (text) => send(ws, { type: 'toast', text });
    switch (m.type) {
      case 'update': {
        // секреты и служебные ключи через обычное обновление не меняются
        const { remotePassword, remoteSessions, twitchAuth, twitchClientId, remoteAccess, ...patch } = m.patch || {};
        settings.update(patch);
        break;
      }
      case 'reset': settings.reset(); break;
      case 'piperInstall': runPiperTask('установка Piper', (pr) => piper.installBinary(pr)); break;
      case 'piperDownload': {
        const key = piper.safeName(m.key);
        if (key) runPiperTask(`скачивание голоса ${key}`, (pr) => piper.downloadVoice(key, pr));
        break;
      }
      case 'piperDelete': piper.deleteVoice(m.name); broadcastPiper(); break;
      case 'piperStatus': send(ws, { type: 'piper', status: piper.status(), task: piperTask }); break;
      case 'addDefaultVoices': {
        const n = settings.addMissingDefaultVoices();
        toast(n ? `Добавлено голосов: ${n}` : 'Все стандартные голоса уже есть');
        break;
      }
      case 'setUserVoice': {
        const voiceId = m.voiceId ? settings.findVoice(m.voiceId, { allowEffect: true })?.id : null;
        if (m.voiceId && !voiceId) { toast('Нет такого голоса'); break; }
        const lock = typeof m.lock === 'boolean' ? m.lock : undefined;
        if (!settings.setUserVoice(m.login, voiceId, { lock })) toast('Неверный ник: только латиница, цифры и «_»');
        app.emit('settings');
        break;
      }
      case 'mediaDelete': media.remove(m.name); toPanels({ type: 'media', list: media.list() }); break;
      case 'testReward': {
        const r = settings.get('rewards').find((x) => x.id === m.id);
        if (r) {
          app.enqueueAlert({
            kind: 'reward', conf: r, title: r.title, displayName: 'Тест', login: 'test',
            text: fillTemplate(r.text, { user: 'Тест', reward: r.title || 'Награда', input: r.readInput ? 'Привет, это проверка награды!' : '', cost: 100 }),
          });
        }
        break;
      }
      case 'testAlert': testAlert(m.kind, m.viewers); break;
      default: control(m.type, m);
    }
  }

  // Управление очередью: со страницы озвучки, из карточки на главной, из кнопок-макросов.
  function control(op, m = {}) {
    switch (op) {
      case 'skip': app.skip(); return true;
      case 'clear': app.clearQueue(); return true;
      case 'remove': app.removeItem(m.id); return true;
      case 'front': app.moveToFront(m.id); return true;
      case 'replay': app.replay(m.id); return true;
      case 'ban': app.banUser(String(m.login || '').toLowerCase()); return true;
      case 'reconnect': app.connectChat(); return true;
      case 'enable': settings.update({ enabled: true }); return true;
      case 'disable': settings.update({ enabled: false }); return true;
      case 'toggle': settings.update({ enabled: !settings.get('enabled') }); return true;
      case 'pause': settings.update({ paused: true }); return true;
      case 'resume': settings.update({ paused: false }); return true;
      case 'togglePause': settings.update({ paused: !settings.get('paused') }); return true;
      case 'volume': settings.update({ volume: Number(m.volume) }); return true;
      case 'test': case 'say': {
        const r = app.enqueue({
          text: String(m.text || ''), login: 'test', displayName: m.displayName || 'Тест',
          voiceId: m.voiceId || null, source: 'test', bypassLimit: true,
        });
        if (!r.ok) throw new Error(`Не добавлено: ${r.reason}`);
        return true;
      }
      default: return false;
    }
  }

  function start() { app.connectChat(); syncRewardsSource(); }
  function stop() {
    app.chat.disconnect();
    clearInterval(app.tickTimer);
    if (settings._saveTimer) settings.flush();
  }

  return {
    app, settings, handleHttp, addPlayer, addPanel, onPanelMessage, control, summary, testAlert, start, stop,
    onMeters: (inputs) => app.onMeters(inputs),
    onSummary: (fn) => summaryListeners.add(fn),
    tierName,
  };
}
