'use strict';
// Уровень доступа «Фолловеры и выше» и минимальное время фоллоу.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.TTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-follow-'));
const { Settings } = require('../../lib/tts/settings');
const { App } = require('../../lib/tts/app');

function makeApp(patch = {}) {
  const s = new Settings();
  s.update({ userCooldown: 0, accessLevel: 'followers', followMinutes: 0, ...patch });
  const app = new App(s);
  clearInterval(app.tickTimer);
  app.chat.say = () => true;
  app.prepare = (item) => (item._prep = item._prep || Promise.resolve(false));
  return app;
}
const msg = (login, extra = {}) => ({ id: Math.random().toString(36), login, userId: login + '-id', displayName: login, text: '!!! привет', emotes: '', bits: 0, rewardId: '', badges: {}, isMod: false, isVip: false, isSub: false, isBroadcaster: false, ...extra });
const tick = () => new Promise((r) => setImmediate(r));
const MIN = 60_000;

test('фолловер проходит, не фолловер — нет; подписчик проходит без запроса', async () => {
  const app = makeApp();
  const asked = [];
  app.followCheck = async (m) => { asked.push(m.login); return m.login === 'fan' ? Date.now() - 5 * MIN : null; };
  app.onChatMessage(msg('fan'));
  app.onChatMessage(msg('stranger'));
  app.onChatMessage(msg('sub', { isSub: true }));
  await tick();
  assert.deepStrictEqual(app.queue.map((q) => q.login).sort(), ['fan', 'sub']);
  assert.deepStrictEqual(asked.sort(), ['fan', 'stranger']);
  assert.ok(app.logs.some((l) => /stranger: не фолловит/.test(l.text)));
});

test('минимальное время фоллоу', async () => {
  const app = makeApp({ followMinutes: 10 });
  app.followCheck = async (m) => Date.now() - (m.login === 'old' ? 60 : 3) * MIN;
  app.onChatMessage(msg('old'));
  app.onChatMessage(msg('new'));
  await tick();
  assert.deepStrictEqual(app.queue.map((q) => q.login), ['old']);
  assert.ok(app.logs.some((l) => /new: фолловит меньше 10 мин \(ещё 7 мин\)/.test(l.text)));
});

test('ответ кэшируется; ошибка Twitch — отказ с записью в журнал', async () => {
  const app = makeApp();
  let calls = 0;
  app.followCheck = async () => { calls++; return Date.now() - MIN; };
  app.onChatMessage(msg('fan')); await tick();
  app.onChatMessage(msg('fan')); await tick();
  assert.strictEqual(calls, 1);
  assert.strictEqual(app.queue.length, 2);
  app.followCheck = async () => { throw new Error('нет сети'); };
  app.onChatMessage(msg('other')); await tick();
  assert.strictEqual(app.queue.length, 2);
  assert.ok(app.logs.some((l) => /Проверка фоллова other: нет сети/.test(l.text)));
});

test('платное сообщение и уровень «все» — без проверки фоллова', async () => {
  const app = makeApp({ minBits: 100, paidBypassAccess: true });
  app.followCheck = async () => { throw new Error('не должно вызываться'); };
  app.onChatMessage(msg('cheer', { bits: 200, text: 'за битсы' }));
  app.settings.update({ accessLevel: 'everyone' });
  app.onChatMessage(msg('anyone'));
  await tick();
  assert.strictEqual(app.queue.length, 2);
});

test('команда модератора принимает followers', () => {
  const app = makeApp({ accessLevel: 'everyone' });
  app.onChatMessage(msg('mod', { isMod: true, text: '!tts access followers' }));
  assert.strictEqual(app.settings.get('accessLevel'), 'followers');
});
