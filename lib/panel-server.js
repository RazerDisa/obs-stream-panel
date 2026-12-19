// Сервер панели как модуль: его запускает и server.js (браузерный режим),
// и приложение для Windows (electron/main.js).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { ObsClient } from './obs.js';
import { Twitch, clipDuration, CLIP_MIN, CLIP_MAX } from './twitch.js';
import { Macros } from './macros.js';
import { Moments } from './moments.js';
import { Timers } from './timers.js';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * Запускает панель. Возвращает Promise, который выполняется, когда порт открыт.
 * @param {object} o
 * @param {string} o.dataDir     папка для кнопок, моментов и токенов Twitch
 * @param {string} o.configPath  путь к config.json
 * @param {string} [o.localToken] секрет окна приложения: входит без пароля панели
 */
export function startPanel({ dataDir, configPath, localToken = '' }) {
  const DATA = dataDir;
  const CONFIG_PATH = configPath;
  const bus = new EventEmitter();

  // ---------- Настройки ----------

  const DEFAULTS = {
    port: 3000,
    panelPassword: '',
    obs: { url: 'ws://127.0.0.1:4455', password: '' },
    twitch: { clientId: '' },
    clipDuration: 30,
    alerts: {
      follow: true, sub: true, gift: true, cheer: true, raid: true,
      duration: 7, volume: 0.5, minBits: 1, minRaid: 1,
    },
  };

  function loadConfig() {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* создадим */ }
    const merged = {
      ...DEFAULTS, ...cfg,
      obs: { ...DEFAULTS.obs, ...cfg.obs },
      twitch: { ...DEFAULTS.twitch, ...cfg.twitch },
      alerts: { ...DEFAULTS.alerts, ...cfg.alerts },
    };
    if (process.env.PORT) merged.port = Number(process.env.PORT);
    return merged;
  }
  const saveConfig = () => fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });

  fs.mkdirSync(DATA, { recursive: true });
  const config = loadConfig();
  if (!fs.existsSync(CONFIG_PATH)) saveConfig();

  function lanUrls() {
    const urls = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal) urls.push(`http://${a.address}:${config.port}`);
      }
    }
    return urls;
  }

  // ---------- HTTP (статика) ----------

  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json',
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/qr.svg') {
      const target = url.searchParams.get('u') || lanUrls()[0] || `http://localhost:${config.port}`;
      const svg = await QRCode.toString(target, { type: 'svg', margin: 1 });
      res.writeHead(200, { 'Content-Type': MIME['.svg'] }).end(svg);
      return;
    }
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
    if (p === '/') p = '/index.html';
    const file = path.join(PUBLIC, path.normalize(p));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404).end('Not found'); return; }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(buf);
    });
  });

  // ---------- OBS и Twitch ----------

  const obs = new ObsClient(config.obs);
  const twitch = new Twitch({ clientId: config.twitch.clientId, tokenPath: path.join(DATA, 'twitch-tokens.json') });

  // ---------- WebSocket для панелей и оверлеев ----------

  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Set();

  const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
  function broadcast(msg) {
    const s = JSON.stringify(msg);
    for (const c of clients) if (c.authed && !c.overlay && c.ws.readyState === 1) c.ws.send(s);
  }
  function broadcastOverlay(msg) {
    const s = JSON.stringify(msg);
    for (const c of clients) if (c.overlay && c.ws.readyState === 1) c.ws.send(s);
  }

  // ---------- Отметки моментов и клипы ----------

  const moments = new Moments({
    path: path.join(DATA, 'moments.json'),
    obs,
    twitch,
    onChange: (list) => broadcast({ type: 'moments', moments: list }),
  });

  // ---------- Таймеры ----------

  const timersMsg = (list) => ({ type: 'timers', timers: list, now: Date.now() });
  const timers = new Timers({
    path: path.join(DATA, 'timers.json'),
    onChange: (list) => { broadcast(timersMsg(list)); broadcastOverlay(timersMsg(list)); },
    onDone: (t) => { broadcast({ type: 'timerDone', timer: t }); broadcastOverlay({ type: 'timerDone', timer: t }); },
  });

  // ---------- Кнопки-макросы ----------

  const macros = new Macros({
    moments,
    timers,
    path: path.join(DATA, 'macros.json'),
    obs,
    twitch,
    onChange: ({ pages, macros: list }) => { broadcast({ type: 'macros', macros: list, pages }); bus.emit('macros', list); },
    onRun: (r) => broadcast({ type: 'macroRun', ...r }),
    onStates: (states) => broadcast({ type: 'macroStates', states }),
  });

  // ---------- Алерты для источника «Браузер» ----------

  const ALERT_FLAG = { follow: 'follow', sub: 'sub', resub: 'sub', gift: 'gift', cheer: 'cheer', raid: 'raid' };
  const alertSettings = () => ({ duration: config.alerts.duration, volume: config.alerts.volume });

  function sendAlert(ev) {
    broadcastOverlay({ type: 'alert', alert: { kind: ev.kind, user: ev.user, amount: ev.amount, message: ev.message, tier: ev.tier }, settings: alertSettings() });
  }

  function maybeAlert(ev) {
    const flag = ALERT_FLAG[ev.kind];
    if (!flag || !config.alerts[flag]) return;
    if (ev.kind === 'cheer' && ev.amount < config.alerts.minBits) return;
    if (ev.kind === 'raid' && ev.amount < config.alerts.minRaid) return;
    sendAlert(ev);
  }

  const TEST_ALERTS = {
    follow: { kind: 'follow', user: 'ТестовыйЗритель' },
    sub: { kind: 'sub', user: 'ТестовыйЗритель', tier: 1 },
    resub: { kind: 'resub', user: 'ТестовыйЗритель', amount: 12, message: 'Год с вами!', tier: 1 },
    gift: { kind: 'gift', user: 'ЩедрыйЗритель', amount: 5 },
    cheer: { kind: 'cheer', user: 'ТестовыйЗритель', amount: 500, message: 'Держи битсы!' },
    raid: { kind: 'raid', user: 'ДругойСтример', amount: 42 },
  };

  function saveAlerts(a) {
    const num = (v, min, max, def) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : def);
    for (const k of ['follow', 'sub', 'gift', 'cheer', 'raid']) if (k in a) config.alerts[k] = !!a[k];
    config.alerts.duration = num(a.duration, 2, 30, config.alerts.duration);
    config.alerts.volume = num(a.volume, 0, 1, config.alerts.volume);
    config.alerts.minBits = num(a.minBits, 1, 1e6, config.alerts.minBits);
    config.alerts.minRaid = num(a.minRaid, 1, 1e6, config.alerts.minRaid);
    saveConfig();
    broadcast(fullState());
  }

  function fullState() {
    return {
      type: 'state',
      obs: obs.status(),
      twitch: twitch.publicState(),
      settings: {
        obsUrl: config.obs.url,
        obsPasswordSet: !!config.obs.password,
        twitchClientId: config.twitch.clientId,
        panelPasswordSet: !!config.panelPassword,
        lanUrls: lanUrls(),
        port: config.port,
      },
      alerts: config.alerts,
      macros: macros.list,
      pages: macros.pages,
      macroStates: macros.states,
      moments: moments.recent(),
      timers: timers.public(),
      now: Date.now(),
      clip: { duration: config.clipDuration, min: CLIP_MIN, max: CLIP_MAX },
    };
  }

  function onAuthed(c) {
    send(c.ws, { type: 'authOk' });
    send(c.ws, fullState());
    send(c.ws, { type: 'twitchHistory', chat: twitch.chatHistory, events: twitch.eventHistory });
  }

  function applySettings(s) {
    let obsChanged = false;
    if (typeof s.obsUrl === 'string' && s.obsUrl.trim() && s.obsUrl.trim() !== config.obs.url) {
      config.obs.url = s.obsUrl.trim();
      obsChanged = true;
    }
    if (typeof s.obsPassword === 'string' && s.obsPassword !== '') { config.obs.password = s.obsPassword; obsChanged = true; }
    if (s.clearObsPassword) { config.obs.password = ''; obsChanged = true; }
    if (typeof s.twitchClientId === 'string' && s.twitchClientId.trim() !== config.twitch.clientId) {
      config.twitch.clientId = s.twitchClientId.trim();
      twitch.setClientId(config.twitch.clientId);
    }
    if (typeof s.panelPassword === 'string' && s.panelPassword !== '') config.panelPassword = s.panelPassword;
    if (s.clearPanelPassword) config.panelPassword = '';
    saveConfig();
    if (obsChanged) obs.reconfigure(config.obs);
    broadcast(fullState());
  }

  wss.on('connection', (ws, req) => {
    // Оверлей (страница алертов в OBS) только получает алерты и ничем не управляет.
    if (new URL(req.url, 'http://localhost').searchParams.get('role') === 'overlay') {
      const client = { ws, overlay: true };
      clients.add(client);
      send(ws, { type: 'hello', settings: alertSettings() });
      send(ws, timersMsg(timers.public()));
      ws.on('close', () => clients.delete(client));
      return;
    }
    const client = { ws, authed: !config.panelPassword };
    clients.add(client);
    if (client.authed) onAuthed(client);
    else send(ws, { type: 'authRequired' });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      if (msg.type === 'auth') {
        const appWindow = localToken && typeof msg.token === 'string' && msg.token === localToken;
        if (!config.panelPassword || appWindow || msg.password === config.panelPassword) {
          client.authed = true;
          onAuthed(client);
        } else {
          send(ws, { type: 'authFailed' });
        }
        return;
      }
      if (!client.authed) return;

      const reply = (ok, data, error) => send(ws, { type: 'response', id: msg.id, ok, data, error });
      try {
        if (msg.type === 'obs') reply(true, await obs.call(msg.requestType, msg.requestData));
        else if (msg.type === 'twitch') reply(true, await twitch.action(msg.action, msg.params || {}));
        else if (msg.type === 'settings') { applySettings(msg.settings || {}); reply(true, null); }
        else if (msg.type === 'macrosSave') { macros.save({ pages: msg.pages, macros: msg.macros }); reply(true, null); }
        else if (msg.type === 'macroRun') reply(true, await macros.run(msg.macroId));
        else if (msg.type === 'moment') reply(true, await moments.add(msg.params || {}));
        else if (msg.type === 'clipDefault') {
          config.clipDuration = clipDuration(Number(msg.duration) || 30);
          saveConfig();
          broadcast({ type: 'clipDefault', duration: config.clipDuration });
          reply(true, config.clipDuration);
        }
        else if (msg.type === 'momentUpdate') { moments.update(msg.momentId, msg.patch || {}); reply(true, null); }
        else if (msg.type === 'momentDelete') { moments.remove(msg.momentId); reply(true, null); }
        else if (msg.type === 'timer') reply(true, timers.action(msg.op, msg.params || {}) ?? null);
        else if (msg.type === 'momentsClear') { moments.clear(); reply(true, null); }
        else if (msg.type === 'alertsSave') { saveAlerts(msg.alerts || {}); reply(true, null); }
        else if (msg.type === 'testAlert') {
          if (!TEST_ALERTS[msg.kind]) throw new Error('Неизвестный тип алерта');
          sendAlert(TEST_ALERTS[msg.kind]);
          reply(true, [...clients].filter((c) => c.overlay).length);
        }
        else reply(false, null, 'Неизвестный запрос');
      } catch (e) {
        reply(false, null, e.message);
      }
    });
    ws.on('close', () => clients.delete(client));
  });

  // События OBS → все панели. Уровни звука приходят ~20 раз в секунду, отправляем не чаще 10.
  let pendingMeters = null;
  obs.on('status', () => { bus.emit('obsStatus', obs.status()); broadcast({ type: 'obsStatus', ...obs.status() }); macros.refreshStates(); });
  obs.on('event', (eventType, eventData) => {
    macros.onObsEvent(eventType);
    if (eventType === 'InputVolumeMeters') pendingMeters = eventData.inputs;
    else broadcast({ type: 'obsEvent', eventType, eventData });
  });
  const metersTimer = setInterval(() => {
    if (!pendingMeters) return;
    broadcast({
      type: 'meters',
      inputs: pendingMeters.map((i) => ({
        name: i.inputName,
        peak: Math.max(0, ...(i.inputLevelsMul || []).map((ch) => ch[1] || 0)),
      })),
    });
    pendingMeters = null;
  }, 100);

  twitch.on('state', () => broadcast({ type: 'twitchState', state: twitch.publicState() }));
  twitch.on('chat', (message) => broadcast({ type: 'chat', message }));
  twitch.on('event', (event) => { broadcast({ type: 'twitchEvent', event }); maybeAlert(event); });

  // ---------- Запуск ----------

  return new Promise((resolve, reject) => {
    server.once('error', (e) => {
      clearInterval(metersTimer);
      if (e.code === 'EADDRINUSE') e.message = `Порт ${config.port} занят: возможно, панель уже запущена. Измените "port" в config.json.`;
      reject(e);
    });
    server.listen(config.port, '0.0.0.0', () => {
      obs.start();
      twitch.start();
      resolve({
        bus, config, obs, macros, lanUrls,
        port: config.port,
        runMacro: (id) => macros.run(id),
        close: () => new Promise((done) => {
          clearInterval(metersTimer);
          timers.stop();
          for (const c of clients) c.ws.terminate();
          wss.close();
          server.close(() => done());
          obs.stop?.();
          twitch.stop?.();
        }),
      });
    });
  });
}
