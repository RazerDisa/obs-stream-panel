// Сервер панели целиком: озвучка внутри панели, вход по паролю, команды озвучки,
// кнопки-макросы для озвучки и события Twitch → алерты. Без OBS и без интернета.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startPanel } from '../lib/panel-server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-test-'));
const port = 35000 + Math.floor(Math.random() * 1000);
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
  port,
  panelPassword: 'secret',
  obs: { url: 'ws://127.0.0.1:9', password: '' },
  alerts: { follow: false, minRaid: 7 },
}));
// старая озвучка не должна подтянуться с этого компьютера
process.env.APPDATA = path.join(dir, 'no-appdata');
// без сети: синтез сразу «не удался», плеер читает голосом браузера (не ждём таймаутов Edge и Google)
process.env.TTS_OFFLINE = '1';

const panel = await startPanel({ dataDir: path.join(dir, 'data'), configPath: path.join(dir, 'config.json') });
const base = `http://127.0.0.1:${port}`;
test.after(() => panel.close());

function connect(role) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${role ? `?role=${role}` : ''}`, { headers: { Origin: base } });
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else queue.push(m);
  });
  ws.next = (pred, ms = 3000) => {
    const i = queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); reject(new Error('нет сообщения')); } }, ms);
    });
  };
  let seq = 0;
  ws.rpc = async (msg) => {
    const id = ++seq;
    ws.send(JSON.stringify({ ...msg, id }));
    const r = await ws.next((m) => m.type === 'response' && m.id === id);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  return new Promise((resolve) => ws.on('open', () => resolve(ws)));
}

async function login(role) {
  const ws = await connect(role);
  await ws.next((m) => m.type === 'authRequired');
  ws.send(JSON.stringify({ type: 'auth', password: 'secret' }));
  const ok = await ws.next((m) => m.type === 'authOk');
  ws.session = ok.session;
  return ws;
}

test('страницы озвучки и плеера открываются по коротким адресам', async () => {
  for (const p of ['/', '/tts', '/tts/panel.js', '/player', '/alerts.html']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
  }
  const html = await (await fetch(base + '/alerts.html')).text();
  assert.match(html, /\/tts\/player\.js/, 'старый адрес алертов теперь открывает плеер');
});

test('API озвучки закрыто паролем для чужих устройств, но открыто по ключу сессии', async () => {
  // запрос «с телефона»: не с этого компьютера
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (lan) {
    const r = await fetch(`http://${lan.address}:${port}/api/tts/media`);
    assert.equal(r.status, 401);
  }
  const ws = await login();
  assert.ok(ws.session, 'после входа выдаётся ключ сессии');
  if (lan) {
    const r = await fetch(`http://${lan.address}:${port}/api/tts/media`, { headers: { 'X-Session': ws.session } });
    assert.equal(r.status, 200);
  }
  ws.close();
});

test('неверный пароль не пускает', async () => {
  const ws = await connect();
  await ws.next((m) => m.type === 'authRequired');
  ws.send(JSON.stringify({ type: 'auth', password: 'nope' }));
  await ws.next((m) => m.type === 'authFailed');
  ws.close();
});

test('старые настройки алертов переехали в озвучку', async () => {
  await new Promise((r) => setTimeout(r, 400)); // настройки пишутся на диск с задержкой
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tts', 'settings.json'), 'utf8'));
  assert.equal(s.alerts.follow.enabled, false);
  assert.equal(s.alerts.raid.minViewers, 7);
  assert.ok(s.alerts.cheer, 'есть алерт на битсы');
});

test('пульт озвучки из панели: пауза, громкость, текст в очередь', async () => {
  const ws = await login();
  const state = await ws.next((m) => m.type === 'state');
  assert.equal(state.tts.paused, false);

  await ws.rpc({ type: 'ttsControl', op: 'pause' });
  const paused = await ws.next((m) => m.type === 'tts' && m.tts.paused);
  assert.equal(paused.tts.paused, true);

  await ws.rpc({ type: 'ttsControl', op: 'volume', volume: 35 });
  await ws.next((m) => m.type === 'tts' && m.tts.volume === 35);

  await ws.rpc({ type: 'ttsControl', op: 'say', text: 'проверка', displayName: 'Панель' });
  await ws.next((m) => m.type === 'tts' && m.tts.queue + (m.tts.current ? 1 : 0) >= 1);

  await ws.rpc({ type: 'ttsControl', op: 'clear' });
  await ws.rpc({ type: 'ttsControl', op: 'resume' });
  await assert.rejects(ws.rpc({ type: 'ttsControl', op: 'взлом' }), /Неизвестная команда/);
  ws.close();
});

test('кнопка-макрос управляет озвучкой и подсвечивается', async () => {
  const ws = await login();
  await ws.rpc({
    type: 'macrosSave',
    pages: [{ id: 'p1', name: 'Главная' }],
    macros: [{ id: 'm1', page: 'p1', name: 'Пауза озвучки', actions: [{ type: 'tts', op: 'togglePause' }], state: { type: 'auto' } }],
  });
  await ws.rpc({ type: 'macroRun', macroId: 'm1' });
  assert.equal(panel.tts.summary().paused, true);
  const st = await ws.next((m) => m.type === 'macroStates' && m.states.m1 === true, 5000);
  assert.equal(st.states.m1, true);
  await ws.rpc({ type: 'macroRun', macroId: 'm1' });
  assert.equal(panel.tts.summary().paused, false);
  ws.close();
});

test('битсы и рейд из Twitch становятся алертами в плеере', async () => {
  const player = await connect('player');
  await player.next((m) => m.type === 'settings' || m.type === 'init', 3000).catch(() => {});
  panel.twitch.emit('event', { kind: 'cheer', user: 'Зритель', login: 'viewer', userId: '5', amount: 500, message: 'держи', text: '' });
  const msg = await player.next((m) => m.type === 'play' && m.alert === 'cheer', 5000);
  assert.match(msg.text, /500 бит/);
  player.close();
});

test('страница /tts входит по паролю панели и получает настройки без секретов', async () => {
  const ws = await login('tts');
  const init = await ws.next((m) => m.type === 'init');
  assert.ok(init.settings.voices.length > 0);
  assert.ok(!('botToken' in init.settings) || init.settings.botToken === '' || /•/.test(init.settings.botToken), 'токен бота не уходит в браузер');
  ws.close();
});

test('счётчик меняется кнопкой-макросом, оверлей получает новое значение', async () => {
  const ws = await login();
  await ws.rpc({ type: 'goal', op: 'create', params: { name: 'Смерти', kind: 'counter' } });
  const overlay = await connect('overlay');
  await overlay.next((m) => m.type === 'goals' && m.goals.some((g) => g.name === 'Смерти'));
  await ws.rpc({
    type: 'macrosSave',
    pages: [{ id: 'p1', name: 'Главная' }],
    macros: [{ id: 'd1', page: 'p1', name: '+1 смерть', actions: [{ type: 'goal', name: 'смерти', op: 'add', step: 1 }] }],
  });
  await ws.rpc({ type: 'macroRun', macroId: 'd1' });
  const upd = await overlay.next((m) => m.type === 'goals' && m.goals.find((g) => g.name === 'Смерти')?.value === 1);
  assert.ok(upd);
  await assert.rejects(ws.rpc({ type: 'goal', op: 'create', params: { name: 'Смерти', kind: 'counter' } }), /уже есть/);
  overlay.close();
  ws.close();
});

test('свои команды и статистика доступны панели', async () => {
  const ws = await login();
  await ws.rpc({ type: 'chatbot', op: 'saveCommand', params: { trigger: 'дс', response: 'Discord: x' } });
  const st = await ws.next((m) => m.type === 'chatbot' && m.chatbot.commands.length === 1);
  assert.equal(st.chatbot.commands[0].trigger, '!дс');
  assert.equal(await ws.rpc({ type: 'chatbot', op: 'preview', params: { response: 'Привет, {user}!' } }), 'Привет, Зритель!');
  const state = await (async () => { const w = await login(); const s = await w.next((m) => m.type === 'state'); w.close(); return s; })();
  assert.ok(Array.isArray(state.streamStats.sessions));
  assert.ok(Array.isArray(state.goals));
  ws.close();
});

test('анализатор стрима: настройки по умолчанию, сохранение и пробный автомомент', async () => {
  const ws = await login();
  const st = await ws.next((m) => m.type === 'state');
  assert.equal(st.highlights.settings.marker, true, 'по умолчанию — только отметки');
  assert.equal(st.highlights.settings.replay, false);
  assert.equal(st.highlights.settings.clip, false);

  await ws.rpc({ type: 'highlightsSettings', settings: { sensitivity: 8, clip: true, words: { funny: 'razerLol' } } });
  const upd = await ws.next((m) => m.type === 'highlights');
  assert.equal(upd.settings.sensitivity, 8);
  assert.equal(upd.settings.clip, true);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).highlights;
  assert.deepEqual(saved.words.funny, ['razerlol'], 'настройки сохранены в config.json');
  await ws.rpc({ type: 'highlightsSettings', settings: { clip: false } });

  await ws.rpc({ type: 'highlightsTest' });
  const mm = await ws.next((m) => m.type === 'moments' && m.moments.some((x) => x.auto));
  const auto = mm.moments.find((x) => x.auto);
  assert.equal(auto.auto.kind, 'test');
  assert.match(auto.note, /Проверка анализатора/);
  ws.close();
});

test('клипы на потом: голос, чат стримера, «готово»; зрители и ответы панели не считаются', async () => {
  const ws = await login();
  await ws.next((m) => m.type === 'state');
  const tw = panel.twitch;
  const was = tw.user;
  tw.user = { id: 'me1', login: 'streamer' };

  assert.equal(await ws.rpc({ type: 'clipRequest', params: { phrase: 'какая погода', source: 'voice' } }), null, 'обычная речь не отмечается');
  const r = await ws.rpc({ type: 'clipRequest', params: { phrase: 'Заклипайте это', source: 'voice' } });
  assert.equal(r.source, 'voice');
  await ws.next((m) => m.type === 'clipRequests' && m.list.length === 1);

  tw.emit('chat', { userId: 'viewer', login: 'v', text: 'клип!', badges: [] });
  tw.emit('chat', { userId: 'me1', login: 'streamer', text: 'клип', badges: [], fromPanel: true });
  panel.clipRequests.list[0].at -= 60_000; // прошло время после первой просьбы
  tw.emit('chat', { userId: 'me1', login: 'streamer', text: 'это в клип', badges: [] });
  const two = await ws.next((m) => m.type === 'clipRequests' && m.list.length === 2);
  assert.equal(two.list[0].source, 'chat');
  assert.equal(two.list[0].phrase, 'это в клип');

  await ws.rpc({ type: 'clipRequestDone', requestId: r.requestId, done: true });
  await ws.rpc({ type: 'clipRequestsClearDone' });
  assert.deepEqual(panel.clipRequests.public().map((x) => x.phrase), ['это в клип']);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'clip-requests.json')), false, 'на диск не пишется');
  tw.user = was;
  ws.close();
});

test('клипы на потом: свои переключатели повтора и клипа сохраняются отдельно от анализатора', async () => {
  const ws = await login();
  const st = await ws.next((m) => m.type === 'state');
  assert.deepEqual(st.clipRequestsSettings, { replay: false, clip: false, clipDuration: 30, liveFallback: false, chatCommand: true, chatWho: 'mods', chatDelay: 5, chatReply: true });
  const s = await ws.rpc({ type: 'clipRequestsSettings', settings: { clip: true, clipDuration: 20 } });
  assert.equal(s.clip, true);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(cfg.clipRequests, { replay: false, clip: true, clipDuration: 20, liveFallback: false, chatCommand: true, chatWho: 'mods', chatDelay: 5, chatReply: true });
  assert.equal(cfg.highlights.clip, false, 'настройки анализатора не тронуты');
  await ws.rpc({ type: 'clipRequestsSettings', settings: { clip: false } });
  ws.close();
});

test('оверлей опросов и прогнозов: страница открывается, опрос приходит сразу и по ходу', async () => {
  const r = await fetch(`${base}/poll.html`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /twitchPoll/);
  panel.twitch.poll = { id: 'p1', title: 'Во что играем?', status: 'ACTIVE', choices: [{ id: 'a', title: 'Minecraft', votes: 3, pointsVotes: 0 }], endsAt: Date.now() + 60_000, startedAt: Date.now(), pointsPerVote: 0 };
  const overlay = await connect('overlay');
  const first = await overlay.next((m) => m.type === 'twitchPoll');
  assert.equal(first.poll.title, 'Во что играем?');
  assert.equal(first.prediction, null);
  assert.ok(Math.abs(first.now - Date.now()) < 5000);
  panel.twitch.poll = { ...panel.twitch.poll, choices: [{ id: 'a', title: 'Minecraft', votes: 7, pointsVotes: 0 }] };
  panel.twitch.emit('state');
  const upd = await overlay.next((m) => m.type === 'twitchPoll' && m.poll?.choices[0].votes === 7);
  assert.ok(upd);
  panel.twitch.poll = null;
  panel.twitch.emit('state');
  await overlay.next((m) => m.type === 'twitchPoll' && m.poll === null);
  overlay.close();
});

test('вид оверлея опросов настраивается в панели и сразу уходит в OBS; пример на экране', async () => {
  const ws = await login();
  const overlay = await connect('overlay');
  const first = await overlay.next((m) => m.type === 'twitchPoll');
  assert.equal(first.style.size, 22);
  const saved = await ws.rpc({ type: 'pollOverlay', settings: { size: 30, bar: '#ff0000', show: 'poll', align: 'nope', hold: 9999 } });
  assert.deepEqual({ size: saved.size, bar: saved.bar, show: saved.show, align: saved.align, hold: saved.hold }, { size: 30, bar: 'ff0000', show: 'poll', align: 'left', hold: 600 });
  const st = await overlay.next((m) => m.type === 'pollOverlayStyle');
  assert.equal(st.style.size, 30);
  assert.equal(st.style.layout, 'column', 'по умолчанию один под другим');
  assert.equal((await ws.rpc({ type: 'pollOverlay', settings: { layout: 'row' } })).layout, 'row');
  assert.equal((await overlay.next((m) => m.type === 'pollOverlayStyle' && m.style.layout === 'row')).style.layout, 'row');
  assert.equal((await ws.rpc({ type: 'pollOverlay', settings: { layout: 'diagonal' } })).layout, 'row', 'мусор не принимается');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).pollOverlay.size, 30, 'сохранилось');
  await ws.rpc({ type: 'pollOverlay', op: 'test' });
  const demo = await overlay.next((m) => m.type === 'twitchPoll' && m.test);
  assert.ok(demo.poll.title && demo.prediction.title);
  await ws.rpc({ type: 'pollOverlay', settings: { size: 22, bar: '9147ff', show: 'both', hold: 15, layout: 'column' } });
  overlay.close(); ws.close();
});

test('оверлей: опрос и прогноз независимы, закончившиеся итоги не всплывают после перезагрузки', async () => {
  const t = Date.now();
  const poll = { id: 'ip1', title: 'Опрос', status: 'ACTIVE', choices: [{ id: 'a', title: 'A', votes: 1, pointsVotes: 0 }], startedAt: t, endsAt: t + 60_000, pointsPerVote: 0 };
  const pred = { id: 'ir1', title: 'Прогноз', status: 'ACTIVE', outcomes: [{ id: 'y', title: 'Да', color: 'BLUE', users: 1, points: 10 }], startedAt: t, locksAt: t + 60_000, winningOutcomeId: null };
  const look = async () => { const o = await connect('overlay'); const m = await o.next((x) => x.type === 'twitchPoll'); o.close(); return [!!m.poll, !!m.prediction, m]; };
  panel.twitch.poll = null; panel.twitch.prediction = null;
  assert.deepEqual((await look()).slice(0, 2), [false, false], 'ничего не идёт');
  panel.twitch.poll = poll;
  assert.deepEqual((await look()).slice(0, 2), [true, false], 'только опрос');
  panel.twitch.poll = null; panel.twitch.prediction = pred;
  assert.deepEqual((await look()).slice(0, 2), [false, true], 'только прогноз');
  panel.twitch.poll = poll;
  assert.deepEqual((await look()).slice(0, 2), [true, true], 'оба');
  // прогноз закрыт для ставок — всё ещё идёт; опрос закончился — итоги с отметкой времени
  panel.twitch.prediction = { ...pred, status: 'LOCKED' };
  panel.twitch.poll = { ...poll, status: 'COMPLETED' };
  const [, , m] = await look();
  assert.equal(m.prediction.endedAt, null);
  assert.ok(m.poll.endedAt > 0);
  // итоги показали hold секунд — после перезагрузки источника опроса уже нет, прогноз остаётся
  const ws = await login();
  await ws.rpc({ type: 'pollOverlay', settings: { hold: 1 } });
  await new Promise((r) => setTimeout(r, 1100));
  assert.deepEqual((await look()).slice(0, 2), [false, true]);
  await ws.rpc({ type: 'pollOverlay', settings: { hold: 15 } });
  ws.close();
  panel.twitch.poll = null; panel.twitch.prediction = null;
});

test('Stream Panel Lite: страница /lite и свой порт по умолчанию', async () => {
  const r = await fetch(`${base}/lite`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /id="mixer"/);
  assert.match(html, /id="autocat-card"/);
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-test-'));
  const saved = process.env.PORT; delete process.env.PORT;
  try {
    const lite = await startPanel({ dataDir: path.join(d2, 'data'), configPath: path.join(d2, 'config.json'), defaultPort: 0 });
    assert.equal(JSON.parse(fs.readFileSync(path.join(d2, 'config.json'), 'utf8')).port, 0, 'порт по умолчанию из defaultPort');
    await lite.close();
  } finally { if (saved != null) process.env.PORT = saved; }
});
