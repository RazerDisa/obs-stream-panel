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
import { createTts } from './tts-server.js';
import { Goals } from './goals.js';
import { ChatBot } from './chatbot.js';
import { Stats } from './stats.js';
import { AutoCategory } from './auto-category.js';
import { ClipRequests, DEFAULTS as CR_DEFAULTS, sanitizeSettings as crSettings, parseChatCommand, canUseChatCommand } from './clip-requests.js';
import { Highlights, isClipRequest, KINDS as HL_KINDS, DEFAULTS as HL_DEFAULTS, sanitizeSettings as hlSettings } from './highlights.js';
import crypto from 'node:crypto';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * Запускает панель. Возвращает Promise, который выполняется, когда порт открыт.
 * @param {object} o
 * @param {string} o.dataDir     папка для кнопок, моментов и токенов Twitch
 * @param {string} o.configPath  путь к config.json
 * @param {string} [o.localToken] секрет окна приложения: входит без пароля панели
 */
// Вид оверлея опросов и прогнозов (public/poll.html), настраивается в панели
export const POLL_OVERLAY = { show: 'both', size: 22, width: 520, hold: 15, bar: '9147ff', color: 'ffffff', bg: true, align: 'left', valign: 'top', layout: 'column' };
export function sanitizePollOverlay(s = {}, base = POLL_OVERLAY) {
  const o = { ...POLL_OVERLAY, ...base };
  if (!s || typeof s !== 'object') return o;
  const num = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
  const hex = (v) => (typeof v === 'string' && /^#?[0-9a-f]{6}$/i.test(v) ? v.replace('#', '').toLowerCase() : null);
  if (['both', 'poll', 'prediction'].includes(s.show)) o.show = s.show;
  if (num(s.size, 10, 120) != null) o.size = num(s.size, 10, 120);
  if (num(s.width, 200, 3000) != null) o.width = num(s.width, 200, 3000);
  if (num(s.hold, 0, 600) != null) o.hold = num(s.hold, 0, 600);
  if (hex(s.bar)) o.bar = hex(s.bar);
  if (hex(s.color)) o.color = hex(s.color);
  if (typeof s.bg === 'boolean') o.bg = s.bg;
  if (['left', 'right'].includes(s.align)) o.align = s.align;
  if (['top', 'bottom'].includes(s.valign)) o.valign = s.valign;
  if (['column', 'row'].includes(s.layout)) o.layout = s.layout;
  return o;
}

export function startPanel({ dataDir, configPath, localToken = '', defaultPort = 3000 }) {
  const DATA = dataDir;
  const CONFIG_PATH = configPath;
  const bus = new EventEmitter();

  // ---------- Настройки ----------

  const DEFAULTS = {
    port: defaultPort,
    panelPassword: '',
    obs: { url: 'ws://127.0.0.1:4455', password: '' },
    twitch: { clientId: '' },
    clipDuration: 30,
    // Шаут-ауты: автоматически на рейд и по команде модераторов в чате
    // Анализатор стрима: по умолчанию только отметки, повтор OBS и клипы Twitch — по желанию
    highlights: HL_DEFAULTS,
    // Просьба стримера «клип»: маркер всегда, повтор OBS и клип Twitch — по желанию
    clipRequests: CR_DEFAULTS,
    shoutout: { autoRaid: false, command: '!so', announce: true, text: 'Заходите к {name}: twitch.tv/{login}. Последняя игра — {game}' },
  };

  function loadConfig() {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* создадим */ }
    const merged = {
      ...DEFAULTS, ...cfg,
      obs: { ...DEFAULTS.obs, ...cfg.obs },
      twitch: { ...DEFAULTS.twitch, ...cfg.twitch },
      shoutout: { ...DEFAULTS.shoutout, ...cfg.shoutout },
      highlights: hlSettings(cfg.highlights),
      clipRequests: crSettings(cfg.clipRequests),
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

  // ---------- Вход для HTTP-запросов ----------
  // После входа по WebSocket страница получает ключ сессии: им подписаны загрузки файлов,
  // прослушивание голосов и прочие запросы озвучки с телефона.
  const sessions = new Set();
  const newSession = () => {
    const t = crypto.randomBytes(24).toString('hex');
    sessions.add(t);
    if (sessions.size > 500) sessions.delete(sessions.values().next().value);
    return t;
  };
  const isLoopback = (req) => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
  // Запрос со страницы этого же сервера (защита от чужих сайтов, открытых в браузере стримера).
  const sameOrigin = (req) => {
    const o = req.headers.origin;
    if (!o) return true;
    try { return new URL(o).host === req.headers.host; } catch { return false; }
  };
  const httpAllowed = (req, url) => {
    if (!config.panelPassword || isLoopback(req)) return true;
    const t = req.headers['x-session'] || url.searchParams.get('s');
    return !!t && sessions.has(t);
  };

  // Страницы с короткими адресами: озвучка и оверлей для OBS (плеер, алерты, субтитры).
  const ALIASES = { '/tts': '/tts/index.html', '/tts/': '/tts/index.html', '/player': '/tts/player.html', '/overlay': '/tts/player.html', '/alerts.html': '/tts/player.html', '/lite': '/index.html', '/lite/': '/index.html' };

  let tts = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (tts && await tts.handleHttp(req, res, url, { allowed: httpAllowed(req, url), sameOrigin: sameOrigin(req) })) return;
    if (url.pathname === '/qr.svg') {
      const target = url.searchParams.get('u') || lanUrls()[0] || `http://localhost:${config.port}`;
      const svg = await QRCode.toString(target, { type: 'svg', margin: 1 });
      res.writeHead(200, { 'Content-Type': MIME['.svg'] }).end(svg);
      return;
    }
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
    if (p === '/') p = '/index.html';
    p = ALIASES[p] || p;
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
  tts = createTts({ dataDir: path.join(DATA, 'tts'), twitch, oldAlerts: config.alerts });

  // ---------- WebSocket для панелей и оверлеев ----------

  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Set();

  const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
  function broadcast(msg) {
    const s = JSON.stringify(msg);
    for (const c of clients) if (c.authed && !c.overlay && !c.tts && c.ws.readyState === 1) c.ws.send(s);
  }
  // опрос и прогноз Twitch для оверлея; now — часы сервера, чтобы отсчёт на экране не уплывал;
  // style — вид оверлея из настроек панели (параметры в адресе источника важнее)
  config.pollOverlay = sanitizePollOverlay(config.pollOverlay);
  // Опрос и прогноз независимы: каждый показывается, только пока идёт, и ещё hold секунд после итогов.
  // endedAt запоминаем на сервере — иначе после перезагрузки источника в OBS старые итоги всплыли бы снова.
  const endedAt = new Map();
  function overlayItem(x, active) {
    if (!x) return null;
    if (active) return { ...x, endedAt: null };
    if (!endedAt.has(x.id)) { endedAt.set(x.id, Date.now()); if (endedAt.size > 50) endedAt.delete(endedAt.keys().next().value); }
    const at = endedAt.get(x.id);
    const hold = config.pollOverlay?.hold ?? 15;
    if (hold > 0 && Date.now() - at >= hold * 1000) return null; // итоги уже показали
    return { ...x, endedAt: at };
  }
  function pollMsg(extra) {
    return {
      type: 'twitchPoll',
      poll: overlayItem(twitch.poll, twitch.poll?.status === 'ACTIVE'),
      prediction: overlayItem(twitch.prediction, ['ACTIVE', 'LOCKED'].includes(twitch.prediction?.status)),
      now: Date.now(), style: config.pollOverlay, ...extra,
    };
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

  // ---------- Цели и счётчики ----------

  const goalsMsg = (list) => ({ type: 'goals', goals: list });
  const goals = new Goals({
    path: path.join(DATA, 'goals.json'),
    onChange: (list) => { broadcast(goalsMsg(list)); broadcastOverlay(goalsMsg(list)); },
    onReached: (g) => {
      notice(`🎉 Цель «${g.name}» выполнена: ${g.value} из ${g.target}!`);
      broadcastOverlay({ type: 'goalReached', goalId: g.id });
    },
  });
  twitch.on('event', (ev) => goals.onEvent(ev));
  // «Всего фолловеров / сабов» — сверяем с Twitch: при входе и каждые 10 минут
  async function syncGoalTotals() {
    if (!twitch.user || !goals.needsTotals()) return;
    const [followers, subs] = await Promise.all([
      twitch.action('followersTotal', {}).catch(() => null),
      twitch.action('subscribersTotal', {}).catch(() => null),
    ]);
    goals.applyTotals({ followers, subscribers: subs ? subs.total : null });
  }
  const goalsSyncTimer = setInterval(() => syncGoalTotals().catch(() => {}), 10 * 60_000);
  goalsSyncTimer.unref();
  let lastTwitchUser = null;
  twitch.on('state', () => {
    const id = twitch.user?.id || null;
    if (id && id !== lastTwitchUser) syncGoalTotals().catch(() => {});
    lastTwitchUser = id;
  });

  // ---------- Свои команды чата и сообщения по таймеру ----------

  const chatbot = new ChatBot({
    path: path.join(DATA, 'chatbot.json'),
    send: (text) => twitch.action('chat', { message: text }),
    context: () => ({
      live: !!twitch.stream?.live,
      startedAt: twitch.stream?.startedAt,
      viewers: twitch.stream?.viewers,
      title: twitch.channel?.title,
      game: twitch.channel?.gameName,
    }),
    goal: (name) => {
      const g = goals.list.find((x) => x.name.toLowerCase() === name.toLowerCase());
      return g ? (g.kind === 'goal' ? `${g.value}/${g.target}` : String(g.value)) : null;
    },
    onChange: (data) => broadcast({ type: 'chatbot', chatbot: data }),
  });
  twitch.on('chat', (m) => {
    const r = chatbot.onChat(m);
    if (r) r.catch((e) => notice(`Команда ${m.text.split(' ')[0]}: ${e.message}`));
  });

  // ---------- Статистика эфиров ----------

  const stats = new Stats({
    dir: DATA,
    twitch,
    onChange: (summary) => broadcast({ type: 'streamStats', stats: summary }),
  });

  // ---------- Авто-категория: игра на стриме → категория Twitch ----------

  // эфир идёт: Twitch сообщает об этом с задержкой до пары минут, OBS — сразу
  let obsStreaming = false;
  const autoCategory = new AutoCategory({
    path: path.join(DATA, 'auto-category.json'),
    obs,
    twitch,
    isLive: () => !!twitch.stream?.live || obsStreaming,
    onChange: (state) => broadcast({ type: 'autoCategory', state }),
    notice: (text) => notice(text),
  });

  // ---------- Анализатор стрима: автоматические моменты ----------

  const hlStatus = { last: '', at: 0 };
  const highlights = new Highlights({
    settings: config.highlights,
    isLive: () => !!twitch.stream?.live || obsStreaming,
    onStatus: (st) => {
      // индикатор в панели: при изменении, но не чаще раза в секунду, и раз в 5 с для живости
      const key = `${st.score}|${st.kind}|${st.live}|${st.enabled}|${st.count}`;
      const now = Date.now();
      if (key === hlStatus.last && now - hlStatus.at < 5000) return;
      hlStatus.last = key;
      hlStatus.at = now;
      broadcast({ type: 'highlightsStatus', status: st });
    },
    fire: async ({ kind, score, reason, rewind }) => {
      const st = highlights.settings;
      const k = HL_KINDS[kind] || { emoji: '🧪', title: 'Проверка анализатора' };
      const m = await moments.add({
        note: `${k.emoji} ${k.title}`,
        marker: st.marker,
        replay: st.replay,
        clip: st.clip,
        clipDuration: st.clipDuration,
        auto: { kind, score, reason },
        rewind,
      });
      notice(`${k.emoji} ${k.title}${reason ? ` — ${reason}` : ''}`);
      return m;
    },
  });
  twitch.on('chat', (m) => highlights.onChat(m));

  const fmtClock = (ms) => {
    const t = Math.floor(ms / 1000);
    const hh = Math.floor(t / 3600);
    const mm = String(Math.floor((t % 3600) / 60)).padStart(hh ? 2 : 1, '0');
    return `${hh ? `${hh}:` : ''}${mm}:${String(t % 60).padStart(2, '0')}`;
  };

  // ---------- «Клипы на потом»: стример просит клип голосом или в чате ----------

  const clipRequests = new ClipRequests({
    obs, twitch,
    settings: config.clipRequests,
    onChange: (list) => broadcast({ type: 'clipRequests', list }),
    // команда !!клип: отвечаем в чат тому, кто просил
    onClip: (r, status, why) => {
      if (!r.replyTo || !clipRequests.settings.chatReply) return;
      const text = status === 'ready'
        ? `@${r.replyTo} клип готов: ${r.clip.url}`
        : `@${r.replyTo} клип не вышел: ${why}`;
      twitch.action('chat', { message: text.slice(0, 450) }).catch(() => {});
    },
  });
  twitch.clipLiveFallback = !!clipRequests.settings.liveFallback;
  const addClipRequest = async (p) => {
    const r = await clipRequests.add(p);
    if (r) {
      const did = [r.clip && `клип Twitch ${r.clip.duration} с создаётся`, r.replaySaved && 'повтор OBS сохранён'].filter(Boolean).join(', ');
      notice(`🎬 Просьба клипа${r.streamTime != null ? ` — ${fmtClock(r.streamTime)} эфира` : ''}: «${r.phrase || 'вручную'}»${did ? ` · ${did}` : ''}`);
    }
    return r;
  };
  // Команда чата !!клип [секунды] [заметка] — для стримера и тех, кому разрешено в настройках
  const chatClip = async (m, cmd) => {
    const st = clipRequests.settings;
    if (!st.chatCommand || !canUseChatCommand(m, st.chatWho, twitch.user?.id)) return;
    const own = m.userId === twitch.user?.id;
    const r = await addClipRequest({
      phrase: cmd.note || m.text.trim(), source: 'chat', user: own ? '' : m.user,
      // зрители и модераторы видят эфир с задержкой — их «!!клип» про то, что было несколько секунд назад
      agoMs: own ? 0 : st.chatDelay * 1000,
      duration: cmd.seconds, forceClip: true, replyTo: m.user,
    });
    if (!r && st.chatReply) twitch.action('chat', { message: `@${m.user} клип уже делается — только что попросили` }).catch(() => {});
  };
  twitch.on('chat', (m) => {
    if (m.fromPanel) return;
    const cmd = parseChatCommand(m.text);
    if (cmd && clipRequests.settings.chatCommand) { chatClip(m, cmd).catch(() => {}); return; }
    // только сам стример (не зрители и не ответы панели)
    if (!twitch.user || m.userId !== twitch.user.id || m.fromPanel) return;
    if (isClipRequest(m.text, highlights.settings.words)) addClipRequest({ phrase: m.text, source: 'chat' }).catch(() => {});
  });
  twitch.on('event', (ev) => highlights.onEvent(ev));

  // ---------- Кнопки-макросы ----------

  const macros = new Macros({
    moments,
    tts,
    timers,
    goals,
    shoutout: (p) => shoutout(p),
    path: path.join(DATA, 'macros.json'),
    obs,
    twitch,
    onChange: ({ pages, macros: list }) => { broadcast({ type: 'macros', macros: list, pages }); bus.emit('macros', list); },
    onRun: (r) => broadcast({ type: 'macroRun', ...r }),
    onStates: (states) => broadcast({ type: 'macroStates', states }),
  });

  // ---------- Озвучка, уведомления и награды ----------
  // Алерты на экране стрима теперь показывает плеер озвучки (/player): свои видео, картинки, звуки и текст.

  tts.onSummary((summary) => { broadcast({ type: 'tts', tts: summary }); macros.refreshStates(); });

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
        shoutout: config.shoutout,
      },
      tts: tts.summary(),
      macros: macros.list,
      pages: macros.pages,
      macroStates: macros.states,
      moments: moments.recent(),
      timers: timers.public(),
      goals: goals.public(),
      highlights: { settings: highlights.settings, status: highlights.status() },
      clipRequests: clipRequests.public(),
      clipRequestsSettings: clipRequests.settings,
      pollOverlay: config.pollOverlay,
      chatbot: chatbot.public(),
      streamStats: stats.summary(),
      autoCategory: autoCategory.public(),
      now: Date.now(),
      clip: { duration: config.clipDuration, min: CLIP_MIN, max: CLIP_MAX },
    };
  }

  function onAuthed(c) {
    send(c.ws, { type: 'authOk', session: config.panelPassword ? newSession() : '' });
    if (c.tts) { tts.addPanel(c.ws); return; }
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
    // Подключаться можно только со страниц этого сервера, а не с чужих сайтов.
    if (!sameOrigin(req)) { ws.close(4003, 'origin'); return; }
    const role = new URL(req.url, 'http://localhost').searchParams.get('role');
    // Оверлеи в OBS (таймер, плеер озвучки с алертами) только получают события и ничем не управляют.
    if (role === 'overlay') {
      const client = { ws, overlay: true };
      clients.add(client);
      send(ws, timersMsg(timers.public()));
      send(ws, goalsMsg(goals.public()));
      send(ws, pollMsg());
      ws.on('close', () => { clients.delete(client); updateMeterSub(); });
      return;
    }
    if (role === 'player') { tts.addPlayer(ws); return; }
    // Страница озвучки (/tts) входит так же, как панель, а дальше говорит на своём языке.
    const client = { ws, authed: !config.panelPassword, tts: role === 'tts' };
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
      // Панель сообщает, виден ли у неё сейчас микшер: уровни звука шлём только туда, где их видно
      if (msg.type === 'wantMeters') { client.noMeters = !msg.on; updateMeterSub(); return; }
      if (client.tts) { try { tts.onPanelMessage(ws, msg); } catch (e) { send(ws, { type: 'toast', text: e.message }); } return; }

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
        else if (msg.type === 'highlightsSettings') {
          config.highlights = highlights.setSettings(msg.settings || {});
          saveConfig();
          broadcast({ type: 'highlights', settings: config.highlights, status: highlights.status() });
          reply(true, null);
        }
        else if (msg.type === 'clipRequest') {
          const p = msg.params || {};
          const phrase = String(p.phrase || '');
          // голос: проверяем фразу и на сервере (свои слова канала из настроек анализатора)
          if (p.source === 'voice' && !p.force && !isClipRequest(phrase, highlights.settings.words)) reply(true, null);
          else reply(true, await addClipRequest({ phrase, source: p.source === 'chat' ? 'chat' : 'voice', agoMs: p.source === 'chat' ? 0 : p.agoMs }));
        }
        else if (msg.type === 'pollOverlay') {
          if (msg.op === 'test') {
            // пример на экране: опрос и прогноз на 12 секунд, чтобы настроить вид
            const t = Date.now();
            const kind = ['poll', 'prediction'].includes(msg.kind) ? msg.kind : 'both';
            const demo = {
              poll: { id: `test-${t}`, title: 'Пример опроса: во что играем?', status: 'ACTIVE', startedAt: t, endsAt: t + 60_000, pointsPerVote: 0,
                choices: [{ id: 'a', title: 'Вариант 1', votes: 12, pointsVotes: 0 }, { id: 'b', title: 'Вариант 2', votes: 30, pointsVotes: 0 }, { id: 'c', title: 'Вариант 3', votes: 6, pointsVotes: 0 }] },
              prediction: { id: `test-${t}`, title: 'Пример прогноза: победим?', status: 'ACTIVE', startedAt: t, locksAt: t + 60_000, winningOutcomeId: null,
                outcomes: [{ id: 'y', title: 'Да', color: 'BLUE', users: 14, points: 5200 }, { id: 'n', title: 'Нет', color: 'PINK', users: 9, points: 3100 }] } };
            broadcastOverlay(pollMsg({ test: true, poll: kind === 'prediction' ? null : demo.poll, prediction: kind === 'poll' ? null : demo.prediction }));
            clearTimeout(pollTestTimer);
            pollTestTimer = setTimeout(() => broadcastOverlay(pollMsg()), 12_000);
            reply(true, null);
          } else {
            config.pollOverlay = sanitizePollOverlay(msg.settings || {}, config.pollOverlay);
            saveConfig();
            broadcastOverlay({ type: 'pollOverlayStyle', style: config.pollOverlay });
            broadcast({ type: 'pollOverlay', settings: config.pollOverlay });
            reply(true, config.pollOverlay);
          }
        }
        else if (msg.type === 'clipRequestsSettings') {
          config.clipRequests = clipRequests.setSettings(msg.settings || {});
          twitch.clipLiveFallback = !!config.clipRequests.liveFallback;
          saveConfig();
          broadcast({ type: 'clipRequestsSettings', settings: config.clipRequests });
          reply(true, config.clipRequests);
        }
        else if (msg.type === 'clipRequestDone') reply(true, clipRequests.setDone(msg.requestId, msg.done));
        else if (msg.type === 'clipRequestDelete') { clipRequests.remove(msg.requestId); reply(true, null); }
        else if (msg.type === 'clipRequestsClearDone') { clipRequests.clearDone(); reply(true, null); }
        else if (msg.type === 'highlightsTest') reply(true, (await highlights.test())?.id ?? null);
        else if (msg.type === 'goal') reply(true, goals.action(msg.op, msg.params || {}) ?? null);
        else if (msg.type === 'autoCategory') {
          const p = msg.params || {};
          const op = msg.op;
          if (op === 'settings') reply(true, autoCategory.setSettings(p.settings || {}));
          else if (op === 'confirm') reply(true, await autoCategory.confirm(p));
          else if (op === 'dismiss') { autoCategory.dismiss(); reply(true, null); }
          else if (op === 'remove') { autoCategory.removeMapping(p.exe); reply(true, null); }
          else if (op === 'undo') { await autoCategory.undo(); reply(true, null); }
          else if (op === 'windows') reply(true, await autoCategory.runningWindows());
          else if (op === 'check') { await autoCategory.tick(); reply(true, autoCategory.public()); }
          else throw new Error('Неизвестное действие');
        }
        else if (msg.type === 'chatbot') reply(true, (await chatbot.action(msg.op, msg.params || {})) ?? null);
        else if (msg.type === 'stats') {
          const p = msg.params || {};
          if (msg.op === 'session') reply(true, stats.session(p.sessionId));
          else if (msg.op === 'clips') reply(true, await stats.refreshClips(p.sessionId));
          else if (msg.op === 'checkFollowers') reply(true, (await stats.checkFollowers()) || []);
          else if (msg.op === 'clearUnfollows') { stats.clearUnfollows(); reply(true, null); }
          else throw new Error('Неизвестный запрос статистики');
        }
        else if (msg.type === 'shoutoutSettings') {
          const o = msg.shoutout || {};
          if (typeof o.autoRaid === 'boolean') config.shoutout.autoRaid = o.autoRaid;
          if (typeof o.announce === 'boolean') config.shoutout.announce = o.announce;
          if (typeof o.text === 'string') config.shoutout.text = o.text.slice(0, 400);
          if (typeof o.command === 'string') config.shoutout.command = o.command.trim().slice(0, 20);
          saveConfig();
          broadcast(fullState());
          reply(true, null);
        }
        else if (msg.type === 'shoutout') reply(true, await shoutout(msg.params || {}));
        else if (msg.type === 'ttsControl') {
          if (!tts.control(msg.op, msg)) throw new Error('Неизвестная команда озвучки');
          reply(true, null);
        }
        else if (msg.type === 'testAlert') { tts.testAlert(msg.kind); reply(true, tts.summary().players); }
        else reply(false, null, 'Неизвестный запрос');
      } catch (e) {
        reply(false, null, e.message);
      }
    });
    ws.on('close', () => { clients.delete(client); updateMeterSub(); });
  });

  // События OBS → все панели. Уровни звука приходят ~20 раз в секунду, отправляем не чаще 10.
  // события OBS, после которых авто-категория проверяет сцену сразу
  const AUTOCAT_EVENTS = new Set(['CurrentProgramSceneChanged', 'SceneItemEnableStateChanged', 'SceneItemCreated', 'SceneItemRemoved', 'InputSettingsChanged', 'InputCreated', 'InputRemoved', 'SceneTransitionEnded']);
  let pendingMeters = null;
  obs.on('status', () => {
    bus.emit('obsStatus', obs.status());
    broadcast({ type: 'obsStatus', ...obs.status() });
    macros.refreshStates();
    if (!obs.connected) obsStreaming = false;
    else obs.call('GetStreamStatus').then((r) => { obsStreaming = !!r?.outputActive; }).catch(() => {});
  });
  obs.on('event', (eventType, eventData) => {
    macros.onObsEvent(eventType);
    if (AUTOCAT_EVENTS.has(eventType)) autoCategory.poke();
    if (eventType === 'InputVolumeMeters') { pendingMeters = eventData.inputs; highlights.onMeters(eventData.inputs); tts.onMeters(eventData.inputs); }
    if (eventType === 'StreamStateChanged') obsStreaming = !!eventData.outputActive;
    else broadcast({ type: 'obsEvent', eventType, eventData });
  });
  const meterClients = () => [...clients].filter((c) => c.authed && !c.overlay && !c.tts && !c.noMeters && c.ws.readyState === 1);
  const metersTimer = setInterval(() => {
    if (!pendingMeters) return;
    const to = meterClients();
    if (to.length) {
      const s = JSON.stringify({
        type: 'meters',
        inputs: pendingMeters.map((i) => ({
          name: i.inputName,
          peak: Math.round(Math.max(0, ...(i.inputLevelsMul || []).map((ch) => ch[1] || 0)) * 1000) / 1000,
        })),
      });
      for (const c of to) c.ws.send(s);
    }
    pendingMeters = null;
  }, 100);
  // Уровни звука нужны: открытому микшеру, озвучке (ждёт, пока стример замолчит) и автомоментам (крик, смех)
  function updateMeterSub() {
    const ts = tts.settings;
    const ttsNeeds = ts.get('enabled') !== false && ts.get('waitSilence') !== false;
    const hlNeeds = !!(highlights.settings.enabled && highlights.settings.useMic);
    obs.setMeters(meterClients().length > 0 || ttsNeeds || hlNeeds);
  }
  const meterSubTimer = setInterval(updateMeterSub, 5000);

  twitch.on('state', () => broadcast({ type: 'twitchState', state: twitch.publicState() }));
  // Оверлей опросов и прогнозов (public/poll.html): только когда они поменялись
  let lastPollKey = '';
  let pollTestTimer = null;
  twitch.on('state', () => {
    const m = pollMsg();
    const key = JSON.stringify([m.poll, m.prediction]);
    if (key === lastPollKey) return;
    lastPollKey = key;
    broadcastOverlay(m);
  });
  twitch.on('chat', (message) => broadcast({ type: 'chat', message }));
  twitch.on('event', (event) => {
    broadcast({ type: 'twitchEvent', event });
    if (event.kind === 'raid' && config.shoutout.autoRaid && event.userId) {
      // Twitch не даёт делать шаут-аут сразу при рейде — даём каналу «осесть» в чате
      setTimeout(() => shoutout({ userId: event.userId, login: event.login }).catch((e) => notice(`Авто-шаут-аут ${event.user}: ${e.message}`)), 5000);
    }
  });
  twitch.on('chatDelete', (info) => broadcast({ type: 'chatDelete', ...info }));
  twitch.on('redemptionStatus', (r) => broadcast({ type: 'redemptionStatus', ...r }));
  // Команда модераторов «!so ник» в чате
  twitch.on('chat', (m) => {
    const cmd = config.shoutout.command;
    if (!cmd || !m.text) return;
    const [first, target] = m.text.trim().split(/\s+/);
    if (first.toLowerCase() !== cmd.toLowerCase() || !target) return;
    if (!m.badges.includes('moderator') && !m.badges.includes('broadcaster')) return;
    shoutout({ login: target }).then((u) => notice(`Шаут-аут: ${u.name || u.login} (по команде ${m.user})`))
      .catch((e) => notice(`Шаут-аут ${target}: ${e.message}`));
  });

  function shoutout({ userId, login }) {
    return twitch.action('shoutout', { userId, login, announce: config.shoutout.announce, text: config.shoutout.text });
  }
  // Сообщение для всех панелей (всплывающая подсказка)
  const notice = (text) => broadcast({ type: 'notice', text });

  // ---------- Запуск ----------

  return new Promise((resolve, reject) => {
    server.once('error', (e) => {
      clearInterval(metersTimer); clearInterval(meterSubTimer);
      if (e.code === 'EADDRINUSE') e.message = `Порт ${config.port} занят: возможно, панель уже запущена. Измените "port" в config.json.`;
      reject(e);
    });
    server.listen(config.port, '0.0.0.0', () => {
      obs.start();
      obs.on('status', () => { if (obs.connected) autoCategory.poke(); });
      twitch.start();
      tts.start();
      autoCategory.start();
      resolve({
        bus, config, obs, twitch, macros, lanUrls, tts, goals, chatbot, stats, highlights, clipRequests, autoCategory,
        port: config.port,
        runMacro: (id) => macros.run(id),
        close: () => new Promise((done) => {
          clearInterval(metersTimer); clearInterval(meterSubTimer);
          timers.stop();
          tts.stop();
          chatbot.stop();
          highlights.stop();
          stats.stop();
          clearTimeout(pollTestTimer);
          autoCategory.stop();
          clearInterval(goalsSyncTimer);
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
