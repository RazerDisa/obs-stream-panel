// Авто-категория: игра из OBS (или запущенных программ) → категория Twitch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutoCategory, parseObsWindow, searchQuery, autoPick, JUST_CHATTING } from '../lib/auto-category.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'autocat-')), 'auto-category.json');

function fakeObs(scenes) {
  return {
    connected: true,
    scene: 'Игра',
    async call(type, data) {
      if (type === 'GetCurrentProgramScene') return { currentProgramSceneName: this.scene };
      if (type === 'GetSceneItemList' || type === 'GetGroupSceneItemList') return { sceneItems: scenes[data.sceneName]?.items || [] };
      if (type === 'GetInputSettings') return { inputSettings: scenes.inputs[data.inputName] || {} };
      throw new Error(type);
    },
  };
}

function fakeTwitch() {
  return {
    user: { id: '1', login: 'me' },
    stream: { live: true },
    channel: { gameId: '509658', gameName: 'Just Chatting' },
    calls: [],
    search: (q) => (/minecraft/i.test(q) ? [{ id: '27471', name: 'Minecraft', art: 'x-52x72.jpg' }, { id: '1', name: 'Minecraft Dungeons', art: '' }]
      : /^craft/i.test(q) ? [{ id: '2', name: 'Craftopia', art: '' }, { id: '3', name: 'Crafting Idle Clicker', art: '' }]
      : /hollow/i.test(q) ? [{ id: '490147', name: 'Hollow Knight', art: '' }] : []),
    async action(name, p) {
      this.calls.push([name, p]);
      if (name === 'searchCategories') return this.search(p.query);
      if (name === 'updateChannel') { this.channel = { gameId: p.gameId, gameName: { 27471: 'Minecraft', 509658: 'Just Chatting', 32982: 'GTA V', 2: 'Craftopia', 490147: 'Hollow Knight' }[p.gameId] }; return this.channel; }
      if (name === 'chat') return null;
      throw new Error(name);
    },
  };
}

const minecraftScene = () => ({
  'Игра': { items: [
    { sourceName: 'Камера', inputKind: 'dshow_input', sceneItemEnabled: true },
    { sourceName: 'Игровая', sourceType: 'OBS_SOURCE_TYPE_SCENE', inputKind: null, sceneItemEnabled: true },
  ] },
  'Игровая': { items: [
    { sourceName: 'Браузер', inputKind: 'window_capture', sceneItemEnabled: true },
    { sourceName: 'Майн', inputKind: 'game_capture', sceneItemEnabled: true },
  ] },
  inputs: {
    'Майн': { capture_mode: 'window', window: 'Minecraft 1.20.1#3A Survival:GLFW30:javaw.exe' },
    'Браузер': { window: 'YouTube - Google Chrome:Chrome_WidgetWin_1:chrome.exe' },
  },
});

function make({ scenes = minecraftScene(), procs = async () => null, ...rest } = {}) {
  let t = 1_000_000;
  const notices = [];
  const tw = fakeTwitch();
  const a = new AutoCategory({
    path: tmp(), obs: fakeObs(scenes), twitch: tw, now: () => t, procs, notice: (x) => notices.push(x),
    settings: { enabled: true, gameSeconds: 60, desktopSeconds: 60, ...rest },
  });
  return { a, tw, notices, advance: (ms) => { t += ms; } };
}

test('окно из настроек OBS: заголовок с «:» и программа', () => {
  assert.deepEqual(parseObsWindow('Minecraft 1.20.1#3A Survival:GLFW30:javaw.exe'), { exe: 'javaw.exe', title: 'Minecraft 1.20.1: Survival' });
  assert.equal(parseObsWindow(''), null);
  assert.equal(parseObsWindow('что-то'), null);
});

test('что искать в категориях Twitch', () => {
  assert.equal(searchQuery({ exe: 'javaw.exe', title: 'Minecraft 1.20.1: Survival' }), 'Minecraft');
  assert.equal(searchQuery({ exe: 'Cyberpunk2077.exe', title: 'Cyberpunk 2077 (C) 2020 by CD Projekt RED' }), 'Cyberpunk 2077');
  assert.equal(searchQuery({ exe: 'RDR2.exe', title: 'Red Dead Redemption 2 - DirectX 12' }), 'Red Dead Redemption 2');
  assert.equal(searchQuery({ exe: 'HollowKnight-Win64-Shipping.exe', title: '' }), 'HollowKnight');
});

test('какую категорию взять без вопроса', () => {
  assert.equal(autoPick('Minecraft', [{ name: 'Minecraft Dungeons' }, { name: 'Minecraft' }]).name, 'Minecraft', 'точное совпадение');
  assert.equal(autoPick('Hollow Knight', [{ name: 'Hollow Knight: Silksong' }]).name, 'Hollow Knight: Silksong', 'единственный результат');
  assert.equal(autoPick('craft', [{ name: 'Craftopia' }, { name: 'Crafting Idle Clicker' }]), null, 'несколько — спросить');
  assert.equal(autoPick('x', []), null);
});

test('новая игра с точным совпадением: через минуту меняет сама, без вопроса', async () => {
  const { a, tw, advance } = make();
  await a.tick();
  assert.equal(a.current.exe, 'javaw.exe', 'захват игры во вложенной сцене, браузер не считается');
  assert.ok(!tw.calls.some(([n]) => n === 'updateChannel'), 'меньше минуты — не меняет');
  advance(61_000);
  await a.tick();
  assert.equal(a.pending, null);
  assert.equal(tw.channel.gameName, 'Minecraft');
  assert.deepEqual(a.last.from, { id: '509658', name: 'Just Chatting' });
  const saved = JSON.parse(fs.readFileSync(a.path, 'utf8'));
  assert.equal(saved.mappings['javaw.exe'].category.name, 'Minecraft', 'запомнила игру');
  assert.equal(saved.mappings['javaw.exe'].auto, true);
});

test('новая игра, найдена одна категория — тоже сама', async () => {
  const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'game_capture', sceneItemEnabled: true }] },
    inputs: { 'Игра': { capture_mode: 'window', window: ':UnityWndClass:hollow_knight.exe' } } };
  const { a, tw, advance } = make({ scenes });
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Hollow Knight');
});

test('несколько похожих категорий: спрашивает, после выбора меняет', async () => {
  const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'window_capture', sceneItemEnabled: true }] },
    inputs: { 'Игра': { window: 'Craft:Wnd:craft.exe' } } };
  const { a, tw, notices, advance } = make({ scenes });
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(a.pending.exe, 'craft.exe');
  assert.equal(a.pending.suggestions.length, 2);
  assert.ok(notices.some((n) => /несколько похожих/.test(n)));
  assert.ok(!tw.calls.some(([n]) => n === 'updateChannel'), 'без выбора не меняет');
  advance(60_000); await a.tick();
  assert.equal(tw.calls.filter(([n]) => n === 'searchCategories').length, 1, 'не ищет повторно');

  await a.confirm({ exe: 'craft.exe', title: 'Craft', category: { id: '2', name: 'Craftopia' } });
  assert.equal(tw.channel.gameName, 'Craftopia', 'игра уже идёт — сменилось сразу');
  assert.equal(a.pending, null);
});

test('в кадре браузер или рабочий стол — «Общение»', async () => {
  for (const item of [
    { sourceName: 'Браузер', inputKind: 'window_capture', sceneItemEnabled: true },
    { sourceName: 'Экран', inputKind: 'monitor_capture', sceneItemEnabled: true },
  ]) {
    const scenes = { 'Игра': { items: [item] }, inputs: { 'Браузер': { window: 'YouTube - Google Chrome:Chrome_WidgetWin_1:chrome.exe' } } };
    const { a, tw, advance } = make({ scenes });
    tw.channel = { gameId: '27471', gameName: 'Minecraft' };
    await a.tick();
    assert.equal(a.current.exe, '#desktop', item.inputKind);
    advance(61_000); await a.tick();
    assert.equal(tw.channel.gameName, 'Just Chatting', item.inputKind);
  }
  // можно выключить
  const scenes = { 'Игра': { items: [{ sourceName: 'Экран', inputKind: 'monitor_capture', sceneItemEnabled: true }] }, inputs: {} };
  const { a, tw, advance } = make({ scenes, desktop: null });
  tw.channel = { gameId: '27471', gameName: 'Minecraft' };
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
});

test('известная игра: меняет сама один раз и не спорит со стримером', async () => {
  const { a, tw, advance } = make();
  a.mappings['javaw.exe'] = { exe: 'javaw.exe', title: 'Minecraft', category: { id: '27471', name: 'Minecraft' } };
  await a.tick();
  advance(61_000);
  await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  // стример руками поставил другую категорию — панель не возвращает
  tw.channel = { gameId: '32982', gameName: 'GTA V' };
  advance(60_000);
  await a.tick();
  assert.equal(tw.channel.gameName, 'GTA V');
  assert.equal(tw.calls.filter(([n]) => n === 'updateChannel').length, 1);
});

test('вне эфира не меняет (по умолчанию)', async () => {
  const { a, tw, advance } = make();
  tw.stream = { live: false };
  a.mappings['javaw.exe'] = { exe: 'javaw.exe', title: 'Minecraft', category: { id: '27471', name: 'Minecraft' } };
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
});

test('«не менять для этой игры» и «вернуть»', async () => {
  const { a, tw, advance } = make();
  await a.confirm({ exe: 'javaw.exe', category: null });
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(a.pending, null);
  assert.equal(tw.channel.gameName, 'Just Chatting');

  await a.confirm({ exe: 'javaw.exe', category: { id: '27471', name: 'Minecraft' } });
  assert.equal(tw.channel.gameName, 'Minecraft');
  await a.undo();
  assert.equal(tw.channel.gameName, 'Just Chatting');
  advance(60_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting', 'после «вернуть» не меняет обратно');
});

test('в кадре только картинка, камера или моделька — «Общение» через минуту', async () => {
  const cases = [
    [],
    [{ sourceName: 'Фон', inputKind: 'image_source', sceneItemEnabled: true }, { sourceName: 'Моделька', inputKind: 'spout_capture', sceneItemEnabled: true }],
    [{ sourceName: 'Фон', inputKind: 'image_source', sceneItemEnabled: true }, { sourceName: 'VSeeFace', inputKind: 'game_capture', sceneItemEnabled: true }],
    [{ sourceName: 'Камера', inputKind: 'dshow_input', sceneItemEnabled: true }, { sourceName: 'Модель', inputKind: 'window_capture', sceneItemEnabled: true }],
  ];
  for (const items of cases) {
    const scenes = { 'Игра': { items }, inputs: {
      VSeeFace: { capture_mode: 'window', window: 'VSeeFace:UnityWndClass:VSeeFace.exe' },
      'Модель': { window: 'VTube Studio:UnityWndClass:VTube Studio.exe' },
    } };
    const { a, tw, notices, advance } = make({ scenes });
    tw.channel = { gameId: '27471', gameName: 'Minecraft' };
    await a.tick();
    assert.equal(a.current.exe, '#desktop', JSON.stringify(items));
    advance(30_000); await a.tick();
    assert.equal(tw.channel.gameName, 'Minecraft', 'меньше минуты — не меняет');
    advance(31_000); await a.tick();
    assert.equal(tw.channel.gameName, 'Just Chatting', JSON.stringify(items));
    assert.equal(a.pending, null, 'программу модельки не принимает за игру');
    assert.ok(!tw.calls.some(([n]) => n === 'searchCategories'));
    assert.ok(!notices.some((n) => /Новая игра/.test(n)));
  }
});

test('OBS не подключён — ничего не меняет', async () => {
  const { a, tw, advance } = make();
  a.obs.connected = false;
  tw.channel = { gameId: '27471', gameName: 'Minecraft' };
  await a.tick(); advance(120_000); await a.tick();
  assert.equal(a.current, null);
  assert.equal(tw.calls.length, 0);
});

test('после «Общения» вернулся в игру — снова категория игры', async () => {
  const { a, tw, advance } = make();
  const items = a.obs.call.bind(a.obs);
  let game = true;
  a.obs.call = async (type, data) => (!game && type === 'GetSceneItemList' ? { sceneItems: [] } : items(type, data));
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  game = false;
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
  game = true;
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
});

test('захват экрана: игра находится среди запущенных программ (только известные)', async () => {
  const scenes = { 'Игра': { items: [{ sourceName: 'Экран', inputKind: 'monitor_capture', sceneItemEnabled: true }] }, inputs: {} };
  const { a, tw, advance } = make({ scenes, procs: async () => ['explorer.exe', 'gta5.exe', 'unknown.exe'] });
  await a.tick();
  assert.equal(a.current.exe, '#desktop', 'неизвестные программы не считаются игрой — в кадре рабочий стол');
  a.mappings['gta5.exe'] = { exe: 'gta5.exe', title: 'GTA V', category: { id: '32982', name: 'GTA V' } };
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(a.current.source, 'запущенная программа');
  assert.equal(tw.channel.gameName, 'GTA V');
});

test('сообщение в чат о смене игры', async () => {
  const { a, tw } = make({ announce: true, announceText: 'Играем в {game}!' });
  await a.tick();
  await a.confirm({ exe: 'javaw.exe', category: { id: '27471', name: 'Minecraft' } });
  assert.deepEqual(tw.calls.find(([n]) => n === 'chat')[1], { message: 'Играем в Minecraft!' });
});

test('выключено — ничего не делает', async () => {
  const { a, tw } = make({ enabled: false });
  await a.tick();
  assert.equal(a.current, null);
  assert.equal(tw.calls.length, 0);
});

test('захват игры остался в сцене, а игра закрыта — «Общение»', async () => {
  const { a, tw, advance } = make({ procs: async () => ['explorer.exe', 'chrome.exe'] });
  tw.channel = { gameId: '27471', gameName: 'Minecraft' };
  await a.tick();
  assert.equal(a.current.exe, '#desktop');
  advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
});

test('по умолчанию: игра — сразу, «нет игры» — через минуту', async () => {
  const { a, tw, advance } = make({ gameSeconds: undefined, desktopSeconds: undefined });
  a.settings = { ...a.settings, gameSeconds: 0, desktopSeconds: 60 };
  let game = true;
  const call = a.obs.call.bind(a.obs);
  a.obs.call = async (type, data) => (!game && type === 'GetSceneItemList' ? { sceneItems: [] } : call(type, data));
  await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft', 'с первой же проверки');
  game = false;
  await a.tick(); advance(30_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft', 'короткое переключение сцены не меняет');
  advance(31_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
});

test('событие OBS — проверка сразу, одновременные проверки не дублируются', async () => {
  const { a, tw } = make({ gameSeconds: 0 });
  await Promise.all([a.tick(), a.tick(), a.tick()]);
  assert.equal(tw.calls.filter(([n]) => n === 'updateChannel').length, 1);
  a.timer = 1; // как после start()
  a.poke();
  assert.ok(a.pokeTimer);
  clearTimeout(a.pokeTimer);
});

test('старые настройки: прежняя задержка 60 с не переносится', async () => {
  const p = tmp();
  fs.writeFileSync(p, JSON.stringify({ settings: { enabled: true, minSeconds: 60 }, mappings: {} }));
  const a = new AutoCategory({ path: p, obs: fakeObs(minecraftScene()), twitch: fakeTwitch(), procs: async () => [] });
  assert.equal(a.settings.gameSeconds, 0);
  assert.equal(a.settings.enabled, true);
});

test('сцена привязана к «Общению» — сразу, даже если в кадре игра; вернулись — категория игры', async () => {
  const { a, tw, advance } = make({ gameSeconds: 0, desktopSeconds: 60 });
  await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  a.setSettings({ scenes: { 'Общение': JUST_CHATTING, '': JUST_CHATTING, 'Плохая': { id: '' } } });
  assert.deepEqual(Object.keys(a.settings.scenes), ['Общение'], 'пустые и битые привязки отбрасываются');
  // в сцене «Общение» тот же захват игры — всё равно Just Chatting, без задержки
  a.obs.scene = 'Общение';
  const call = a.obs.call.bind(a.obs);
  a.obs.call = async (type, data) => call(type, type === 'GetSceneItemList' && data.sceneName === 'Общение' ? { sceneName: 'Игра' } : data);
  await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
  assert.equal(a.current.source, 'привязка сцены');
  a.obs.scene = 'Игра';
  await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  advance(1000);
  // стример руками поменял на сцене «Общение» — панель не спорит
  a.obs.scene = 'Общение'; await a.tick();
  tw.channel = { gameId: '32982', gameName: 'GTA V' };
  advance(30_000); await a.tick();
  assert.equal(tw.channel.gameName, 'GTA V');
  // сохранилось
  assert.ok(JSON.parse(fs.readFileSync(a.path, 'utf8')).settings.scenes['Общение']);
});

test('RimWorld: окно «RimWorld by Ludeon Studios» → категория RimWorld без вопроса', async () => {
  assert.equal(searchQuery({ exe: 'rimworldwin64.exe', title: 'RimWorld by Ludeon Studios' }), 'RimWorld');
  assert.equal(searchQuery({ exe: 'rimworldwin64.exe', title: '' }), 'rimworld');
  assert.equal(autoPick('RimWorld by Ludeon Studios', [{ name: 'RimWorld: Odyssey' }, { name: 'RimWorld' }, { name: 'Rim' }]).name, 'RimWorld');
  const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'game_capture', sceneItemEnabled: true }] },
    inputs: { 'Игра': { capture_mode: 'window', window: 'RimWorld by Ludeon Studios:UnityWndClass:RimWorldWin64.exe' } } };
  const { a, tw } = make({ scenes, gameSeconds: 0 });
  tw.search = (q) => (/rimworld/i.test(q) ? [{ id: '394568', name: 'RimWorld', art: '' }, { id: '7', name: 'RimWorld: Odyssey', art: '' }] : []);
  const orig = tw.action.bind(tw);
  tw.action = async (n, p) => { const r = await orig(n, p); if (n === 'updateChannel') tw.channel.gameName = p.gameId === '394568' ? 'RimWorld' : tw.channel.gameName; return r; };
  await a.tick();
  assert.equal(a.pending, null);
  assert.equal(tw.channel.gameName, 'RimWorld');
});

test('по заголовку не нашлось — ищет по имени программы', async () => {
  const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'game_capture', sceneItemEnabled: true }] },
    inputs: { 'Игра': { capture_mode: 'window', window: 'Главное меню:UnityWndClass:hollow_knight.exe' } } };
  const { a, tw } = make({ scenes, gameSeconds: 0 });
  await a.tick();
  assert.equal(tw.channel.gameName, 'Hollow Knight');
});

test('игру заметили до эфира — категория меняется, когда эфир начался', async () => {
  const { a, tw, advance } = make({ gameSeconds: 0 });
  tw.stream = { live: false };
  await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
  assert.equal(a.public().waiting, 'live', 'карточка объясняет, почему ждёт');
  advance(10_000); await a.tick();
  tw.stream = { live: true };
  await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  assert.equal(a.public().waiting, null);
});

test('Strinova: хвост Unreal Engine в заголовке и старое имя программы CalabiYau', async () => {
  assert.equal(searchQuery({ exe: 'strinova-win64-shipping.exe', title: 'Strinova (64-bit, PCD3D_SM5)' }), 'Strinova');
  assert.equal(searchQuery({ exe: 'calabiyau-win64-shipping.exe', title: '' }), 'Strinova');
  assert.equal(searchQuery({ exe: 'strinova.exe', title: 'Strinova Launcher' }), 'Strinova');
  assert.equal(searchQuery({ exe: 'x.exe', title: 'Hogwarts Legacy (DX12)' }), 'Hogwarts Legacy');
  for (const window of ['Strinova (64-bit, PCD3D_SM5):UnrealWindow:CalabiYau-Win64-Shipping.exe', ':UnrealWindow:CalabiYau-Win64-Shipping.exe']) {
    const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'game_capture', sceneItemEnabled: true }] }, inputs: { 'Игра': { capture_mode: 'window', window } } };
    const { a, tw } = make({ scenes, gameSeconds: 0 });
    tw.search = (q) => (q === 'Strinova' ? [{ id: '1311979087', name: 'Strinova', art: '' }] : []);
    const orig = tw.action.bind(tw);
    tw.action = async (n, p) => { const r = await orig(n, p); if (n === 'updateChannel' && p.gameId === '1311979087') tw.channel.gameName = 'Strinova'; return r; };
    await a.tick();
    assert.equal(a.pending, null, window);
    assert.equal(tw.channel.gameName, 'Strinova', window);
  }
});

test('ускорение: проверка только захваченной игры, «нет игры» 15 с, старые 60 с переводятся один раз', async () => {
  const asked = [];
  const { a, tw } = make({ gameSeconds: 0, procs: async (names) => { asked.push(names); return names ? ['javaw.exe'] : ['javaw.exe', 'x.exe']; } });
  await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  assert.deepEqual(asked, [['javaw.exe']], 'спрашивает только про захваченную программу');

  const fresh = new AutoCategory({ path: tmp(), obs: fakeObs(minecraftScene()), twitch: fakeTwitch(), procs: async () => null });
  assert.equal(fresh.settings.desktopSeconds, 15);
  const p = tmp();
  fs.writeFileSync(p, JSON.stringify({ settings: { enabled: true, desktopSeconds: 60 }, mappings: {} }));
  const old = new AutoCategory({ path: p, obs: fakeObs(minecraftScene()), twitch: fakeTwitch(), procs: async () => null });
  assert.equal(old.settings.desktopSeconds, 15, 'старое значение по умолчанию → 15');
  old.setSettings({ desktopSeconds: 60 });
  const again = new AutoCategory({ path: p, obs: fakeObs(minecraftScene()), twitch: fakeTwitch(), procs: async () => null });
  assert.equal(again.settings.desktopSeconds, 60, 'стример сам поставил 60 — остаётся');
});

test('«Захват любого полноэкранного приложения»: RimWorld из списка игр распознаётся по запущенной программе', async () => {
  const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'game_capture', sceneItemEnabled: true }] },
    inputs: { 'Игра': { capture_mode: 'any_fullscreen' } } };
  const { a, tw, advance } = make({ scenes, procs: async () => ['explorer.exe', 'rimworldwin64.exe'] });
  await a.tick();
  assert.equal(a.current.exe, '#desktop', 'новая игра неизвестна — OBS не говорит, что в кадре');
  a.mappings['rimworldwin64.exe'] = { exe: 'rimworldwin64.exe', title: 'RimWorld by Ludeon Studios', category: { id: '394568', name: 'RimWorld' } };
  a.allProcs = null;
  await a.tick(); advance(61_000); await a.tick();
  assert.equal(a.current.exe, 'rimworldwin64.exe');
  assert.equal(a.current.source, 'запущенная программа');
  assert.equal(tw.channel.gameId, '394568', 'категория RimWorld');
});

test('Twitch не принял категорию — панель пробует снова через 30 с, а не ждёт смены игры', async () => {
  const scenes = { 'Игра': { items: [{ sourceName: 'Игра', inputKind: 'game_capture', sceneItemEnabled: true }] },
    inputs: { 'Игра': { capture_mode: 'window', window: 'RimWorld by Ludeon Studios:UnityWndClass:RimWorld.exe' } } };
  const { a, tw, advance } = make({ scenes, gameSeconds: 0, procs: async () => ['rimworld.exe'] });
  tw.search = () => [{ id: '394568', name: 'RimWorld', art: '' }];
  const orig = tw.action.bind(tw);
  let fail = true;
  tw.action = async (n, p) => {
    if (n === 'updateChannel' && fail) throw new Error('Twitch временно недоступен');
    if (n === 'updateChannel') { tw.channel = { gameId: p.gameId, gameName: 'RimWorld' }; return tw.channel; }
    return orig(n, p);
  };
  await a.tick();
  assert.equal(a.current.exe, 'rimworld.exe');
  assert.match(a.error, /Пробую снова/);
  fail = false;
  advance(10_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting', 'раньше 30 с не дёргаем Twitch');
  advance(25_000); await a.tick();
  assert.equal(tw.channel.gameName, 'RimWorld');
  assert.equal(a.error, '');
});
