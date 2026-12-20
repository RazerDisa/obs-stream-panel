// Цели и счётчики, свои команды чата и сообщения по таймеру, статистика эфиров и отписки.
// Twitch подменён: события и ответы API задаются в тесте.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Goals } from '../lib/goals.js';
import { ChatBot, userRank } from '../lib/chatbot.js';
import { Stats } from '../lib/stats.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sp-feat-'));
const tick = () => new Promise((r) => setTimeout(r, 20));

// ---------- Цели ----------

test('цель считает события Twitch, счётчик — только вручную', () => {
  const reached = [];
  const g = new Goals({ path: path.join(tmp(), 'goals.json'), onChange: () => {}, onReached: (x) => reached.push(x.name) });
  g.action('create', { name: 'Сабы', kind: 'goal', source: 'subs', target: 5 });
  g.action('create', { name: 'Фолловы', kind: 'goal', source: 'follows', target: 2 });
  g.action('create', { name: 'Битсы', kind: 'counter', source: 'bits' });
  g.action('create', { name: 'Смерти', kind: 'counter' });

  g.onEvent({ kind: 'sub' });
  g.onEvent({ kind: 'resub', amount: 7 });
  g.onEvent({ kind: 'gift', amount: 3 });
  g.onEvent({ kind: 'follow' });
  g.onEvent({ kind: 'follow' });
  g.onEvent({ kind: 'cheer', amount: 250 });
  const by = Object.fromEntries(g.public().map((x) => [x.name, x.value]));
  assert.deepEqual(by, { Сабы: 5, Фолловы: 2, Битсы: 250, Смерти: 0 });
  assert.deepEqual(reached, ['Сабы', 'Фолловы'], 'о выполненной цели сообщается один раз');

  g.onEvent({ kind: 'follow' });
  assert.equal(reached.length, 2, 'повторно не празднуем');
  assert.equal(g.action('add', { name: 'смерти', step: 1 }), 1, 'имя без учёта регистра');
  assert.equal(g.action('add', { name: 'Смерти', step: -3 }), -2);
  assert.equal(g.action('set', { name: 'Смерти', value: '10' }), 10);
  assert.equal(g.action('reset', { name: 'Смерти' }), 0);
});

test('цель проверяет ввод и переживает перезапуск', () => {
  const file = path.join(tmp(), 'goals.json');
  const g = new Goals({ path: file, onChange: () => {} });
  assert.throws(() => g.action('create', { name: '', kind: 'counter' }), /название/);
  assert.throws(() => g.action('create', { name: 'Х', kind: 'goal', target: 0 }), /набрать/);
  g.action('create', { name: 'Х', kind: 'counter', value: 4 });
  assert.throws(() => g.action('create', { name: 'х', kind: 'counter' }), /уже есть/);
  assert.throws(() => g.action('add', { name: 'нет такой' }), /Нет цели/);
  fs.writeFileSync(file, JSON.stringify(g.public()));
  const again = new Goals({ path: file, onChange: () => {} });
  assert.equal(again.public()[0].value, 4);
});

test('«всего фолловеров» берётся с Twitch', () => {
  const g = new Goals({ path: path.join(tmp(), 'goals.json'), onChange: () => {} });
  g.action('create', { name: 'Фолловеры', kind: 'goal', source: 'followers', target: 1000 });
  assert.equal(g.needsTotals(), true);
  g.applyTotals({ followers: 987, subscribers: 12 });
  assert.equal(g.public()[0].value, 987);
  g.onEvent({ kind: 'follow' });
  assert.equal(g.public()[0].value, 988, 'между проверками растёт по событиям');
});

// ---------- Команды чата ----------

function makeBot(extra = {}) {
  const sent = [];
  let now = 1_000_000;
  const ctx = { live: true, startedAt: new Date(now - 95 * 60000).toISOString(), viewers: 42, title: 'Тест', game: 'Minecraft' };
  const bot = new ChatBot({
    path: path.join(tmp(), 'chatbot.json'),
    send: (t) => { sent.push(t); return Promise.resolve(); },
    context: () => ctx,
    goal: (n) => (n === 'Сабы' ? '3/10' : null),
    now: () => now,
    ...extra,
  });
  return { bot, sent, ctx, advance: (ms) => { now += ms; } };
}

test('команда отвечает с подстановкой и учитывает доступ и кулдаун', async () => {
  const { bot, sent, advance } = makeBot();
  bot.action('saveCommand', { trigger: 'дс', aliases: '!discord, !дискорд', response: '{user}, Discord: discord.gg/x ({count})', cooldown: 30 });
  bot.action('saveCommand', { trigger: '!инфо', response: '{touser}: играем в {game} уже {uptime}, зрителей {viewers}. Цель {goal:Сабы}. Команды: {commands}' });
  bot.action('saveCommand', { trigger: '!секрет', response: 'только для модеров', access: 'mod' });
  assert.throws(() => bot.action('saveCommand', { trigger: '!DISCORD', response: 'x' }), /уже есть/);

  await bot.onChat({ user: 'Вася', text: '!ДС', badges: [] });
  assert.equal(sent.pop(), 'Вася, Discord: discord.gg/x (1)');
  assert.equal(bot.onChat({ user: 'Петя', text: '!discord', badges: [] }), null, 'кулдаун');
  await bot.onChat({ user: 'Мод', text: '!дискорд', badges: ['moderator'] });
  assert.equal(sent.pop(), 'Мод, Discord: discord.gg/x (2)', 'на модераторов кулдаун не действует');
  advance(31_000);
  await bot.onChat({ user: 'Петя', text: '!discord привет', badges: [] });
  assert.equal(sent.length, 1);

  await bot.onChat({ user: 'Вася', text: '!инфо @Друг', badges: [] });
  assert.equal(sent.pop(), 'Друг: играем в Minecraft уже 1 ч 35 мин, зрителей 42. Цель 3/10. Команды: !дс !инфо');

  assert.equal(bot.onChat({ user: 'Вася', text: '!секрет', badges: ['subscriber'] }), null);
  await bot.onChat({ user: 'Стример', text: '!секрет', badges: ['broadcaster'] });
  assert.equal(sent.pop(), 'только для модеров');
  bot.stop();
});

test('свой ответ бота не запускает команды и не считается сообщением чата', async () => {
  const { bot, sent } = makeBot();
  bot.action('saveCommand', { trigger: '!эхо', response: '!эхо' });
  await bot.onChat({ user: 'Вася', text: '!эхо', badges: [] });
  assert.equal(sent.length, 1);
  assert.equal(bot.onChat({ user: 'Стример', text: '!эхо', badges: ['broadcaster'] }), null, 'собственный ответ пропущен');
  bot.stop();
});

test('сообщения по таймеру: интервал, активность чата, только в эфире', async () => {
  const { bot, sent, ctx, advance } = makeBot();
  bot.action('saveTimer', { text: 'Telegram: t.me/x', interval: 10, minLines: 3, onlyLive: true });
  bot.action('saveTimer', { text: 'Второе', interval: 10, minLines: 0, onlyLive: false });
  const chat = (n) => { for (let i = 0; i < n; i++) bot.onChat({ user: 'a', text: `привет ${i}`, badges: [] }); };

  advance(9 * 60000); chat(5); bot.tickNow();
  assert.equal(sent.length, 0, 'интервал ещё не прошёл');
  advance(2 * 60000); bot.tickNow(); await tick();
  assert.deepEqual(sent, ['Telegram: t.me/x']);
  bot.tickNow(); await tick();
  assert.equal(sent.length, 1, 'не чаще раза в минуту');
  advance(61_000); bot.tickNow(); await tick();
  assert.equal(sent.pop(), 'Второе', 'второе — даже в пустой чат');

  advance(11 * 60000); chat(1); bot.tickNow(); await tick();
  assert.deepEqual(sent.splice(0), ['Telegram: t.me/x', 'Второе'], 'чат почти молчит — первое ждёт, второе уходит');
  ctx.live = false; chat(5); advance(61_000); bot.tickNow(); await tick();
  assert.equal(sent.length, 0, 'эфир закончился — «только в эфире» не отправляется');
  bot.stop();
});

test('уровни доступа по значкам', () => {
  assert.equal(userRank([]), 0);
  assert.equal(userRank(['founder']), 1);
  assert.equal(userRank(['vip', 'subscriber']), 2);
  assert.equal(userRank(['moderator']), 3);
});

// ---------- Статистика ----------

class FakeTwitch extends EventEmitter {
  constructor() {
    super();
    this.user = { id: '1', login: 'me' };
    this.channel = { title: 'Стрим', gameName: 'Minecraft' };
    this.stream = { live: false };
    this.followers = [];
    this.calls = [];
  }

  async action(name, p) {
    this.calls.push(name);
    if (name === 'followersTotal') return this.followers.length;
    if (name === 'allFollowers') return { list: this.followers.slice(), complete: true };
    if (name === 'clipsBetween') return [{ id: 'c1', url: 'https://clips.twitch.tv/c1', title: 'Эпик', creator: 'Вася', views: 5, at: Date.now() }];
    throw new Error(name);
  }
}

test('эфир: зрители, события, чат, клипы и отписки', async () => {
  const tw = new FakeTwitch();
  const changes = [];
  const dir = tmp();
  tw.followers = [
    { id: 'a', login: 'a', name: 'A', followedAt: Date.now() - 40 * 86400000 },
    { id: 'b', login: 'b', name: 'B', followedAt: Date.now() - 3 * 86400000 },
  ];
  const st = new Stats({ dir, twitch: tw, onChange: (s) => changes.push(s) });
  await st.checkFollowers(); // первая проверка — только запоминает
  assert.equal(st.summary().unfollows.length, 0);

  tw.stream = { live: true, viewers: 10, startedAt: new Date(Date.now() - 60000).toISOString() };
  tw.emit('state');
  await tick();
  assert.ok(st.current, 'эфир начался');
  tw.emit('event', { kind: 'follow', user: 'Новичок', login: 'new' });
  tw.emit('event', { kind: 'gift', user: 'Щедрый', login: 'gen', amount: 5, tier: 1 });
  tw.emit('event', { kind: 'sub', user: 'Саб', login: 'sub', tier: 1 });
  tw.emit('event', { kind: 'cheer', user: 'Б', login: 'b2', amount: 300 });
  tw.emit('event', { kind: 'raid', user: 'Друг', login: 'friend', amount: 25 });
  for (const login of ['x', 'x', 'y']) tw.emit('chat', { login, text: 'hi' });

  tw.followers = tw.followers.filter((f) => f.id !== 'a'); // A отписался
  const found = await st.checkFollowers();
  assert.deepEqual(found.map((f) => f.name), ['A']);

  tw.stream = { live: false };
  tw.emit('state');
  await new Promise((r) => setTimeout(r, 50));

  const brief = st.summary().sessions[0];
  assert.equal(brief.live, false);
  assert.equal(brief.follows, 1);
  assert.equal(brief.subs, 6, '5 подарков + 1 подписка');
  assert.equal(brief.bits, 300);
  assert.equal(brief.raids, 1);
  assert.equal(brief.unfollows, 1);
  assert.equal(brief.chatMessages, 3);
  assert.equal(brief.chatters, 2);
  assert.equal(brief.peak, 10);
  assert.equal(brief.clips, 1, 'клипы подтянулись после эфира');
  const d = st.session(brief.id);
  assert.deepEqual(d.topChatters[0], { login: 'x', n: 2 });
  assert.equal(st.summary().unfollows[0].login, 'a');

  // перезапуск панели посреди того же эфира не создаёт новую запись
  st.stop();
  const st2 = new Stats({ dir, twitch: tw, onChange: () => {} });
  assert.equal(st2.summary().sessions.length, 1);
  assert.equal(st2.summary().unfollows.length, 1);
  st2.stop();
});

test('панель перезапустили посреди эфира — запись продолжается', async () => {
  const tw = new FakeTwitch();
  const dir = tmp();
  const startedAt = new Date(Date.now() - 3600000).toISOString();
  tw.stream = { live: true, viewers: 5, startedAt };
  const a = new Stats({ dir, twitch: tw, onChange: () => {} });
  tw.emit('state');
  tw.emit('event', { kind: 'follow', user: 'X', login: 'x' });
  a.stop();
  const b = new Stats({ dir, twitch: tw, onChange: () => {} });
  tw.emit('state');
  tw.emit('event', { kind: 'follow', user: 'Y', login: 'y' });
  const s = b.summary().sessions;
  assert.equal(s.length, 1);
  assert.equal(s[0].follows, 2);
  assert.equal(s[0].live, true);
  b.stop();
});
