'use strict';
// Озвучка не перебивает стримера: ждёт паузы в речи (уровень микрофона из OBS).
// Звук перед сообщением выключен по умолчанию и однократно у старых настроек.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

process.env.TTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-silence-'));
const { Settings } = require('../../lib/tts/settings');
const { App } = require('../../lib/tts/app');

function makeApp(patch = {}) {
  const s = new Settings();
  s.update({ userCooldown: 0, ...patch });
  const app = new App(s);
  clearInterval(app.tickTimer);
  app.chat.say = () => true;
  app.prepare = (item) => (item._prep = item._prep || Promise.resolve(false));
  app.players = 1;
  app.play = () => {};
  return app;
}
const meters = (level, name = 'Микрофон') => [
  { inputName: 'Звук рабочего стола', inputLevelsMul: [[0.5, 0.9, 0.9]] },
  { inputName: name, inputLevelsMul: [[level, level, level], [level, level, level]] },
];
const LOUD = 0.3; // ≈ −10 дБ
const QUIET = 0.001; // −60 дБ

function queued(app) {
  app.queue.push({ id: 'x' + Math.random(), text: 'привет', readyAt: 0, source: 'chat' });
}

test('стример говорит — сообщение ждёт; замолчал на 2 с — звучит', () => {
  const app = makeApp();
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  try {
    queued(app);
    app.onMeters(meters(LOUD), t);
    app.tick();
    assert.equal(app.current, null, 'стример говорит — не начинаем');
    assert.equal(app.state().mic.waiting, true);
    t += 1000; app.onMeters(meters(QUIET), t); app.tick();
    assert.equal(app.current, null, 'пауза 1 с — мало');
    t += 1100; app.onMeters(meters(QUIET), t); app.tick();
    assert.ok(app.current, 'пауза 2 с — начали');
    assert.equal(app.state().mic.name, 'Микрофон', 'микрофон найден по названию');
  } finally { Date.now = real; }
});

test('настройка паузы и выбранный источник', () => {
  const app = makeApp({ silenceSeconds: 5, silenceMic: 'Rode' });
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  try {
    queued(app);
    app.onMeters(meters(LOUD, 'Rode'), t);
    t += 3000; app.onMeters(meters(QUIET, 'Rode'), t); app.tick();
    assert.equal(app.current, null);
    t += 2100; app.onMeters(meters(QUIET, 'Rode'), t); app.tick();
    assert.ok(app.current);
  } finally { Date.now = real; }
});

test('нет данных из OBS или выключено — не ждём', () => {
  const a = makeApp();
  queued(a); a.tick();
  assert.ok(a.current, 'OBS не подключён — озвучка работает как раньше');

  const b = makeApp({ waitSilence: false });
  queued(b); b.onMeters(meters(LOUD)); b.tick();
  assert.ok(b.current);

  const c = makeApp();
  queued(c); c.onMeters([{ inputName: 'Звук рабочего стола', inputLevelsMul: [[1, 1, 1]] }]); c.tick();
  assert.ok(c.current, 'микрофон не найден — не ждём');
});

function loadChime(saved) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-chime-'));
  if (saved) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(saved));
  const code = `const S = require(${JSON.stringify(path.join(__dirname, '../../lib/tts/settings.js'))});
    const s = new S.Settings(); s.flush(); console.log(JSON.stringify(s.get('chime')));`;
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { env: { ...process.env, TTS_DATA_DIR: dir } }).toString().trim().split('\n').pop());
}

test('звук перед сообщением: выключен у новых и однократно у старых настроек', () => {
  assert.equal(loadChime(null), false);
  assert.equal(loadChime({ chime: true, subtitlesOffV153: true, nickOffV157: true }), false);
  assert.equal(loadChime({ chime: true, subtitlesOffV153: true, nickOffV157: true, chimeOffV163: true }), true, 'включил снова — остаётся');
});
