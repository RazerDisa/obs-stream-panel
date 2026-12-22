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

function make({ scenes = minecraftScene(), procs = async () => [], ...rest } = {}) {
  let t = 1_000_000;
  const notices = [];
  const tw = fakeTwitch();
  const a = new AutoCategory({
    path: tmp(), obs: fakeObs(scenes), twitch: tw, now: () => t, procs, notice: (x) => notices.push(x),
    settings: { enabled: true, minSeconds: 60, ...rest },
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
  assert.equal(searchQuery({ exe: 'Cyberpunk2077.exe', title: 'Cyberpunk 2077 (C) 2020 by CD Projekt RED' }), 'Cyberpunk 2077 (C) 2020 by CD Projekt RED');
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

test('игры нет — через N минут «Общение»', async () => {
  const scenes = { 'Игра': { items: [] }, inputs: {} };
  const { a, tw, advance } = make({ scenes, idle: JUST_CHATTING, idleMinutes: 5 });
  tw.channel = { gameId: '27471', gameName: 'Minecraft' };
  await a.tick();
  advance(4 * 60_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Minecraft');
  advance(61_000); await a.tick();
  assert.equal(tw.channel.gameName, 'Just Chatting');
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
