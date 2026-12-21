'use strict';
// Ник зрителя не читается по умолчанию; у старых настроек — выключается один раз при обновлении.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function load(saved) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-nick-'));
  if (saved) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(saved));
  const code = `const S = require(${JSON.stringify(path.join(__dirname, '../../lib/tts/settings.js'))});
    const s = new S.Settings();
    s.flush();
    console.log(JSON.stringify({ nick: s.get('readUsername') }));`;
  const out = execFileSync(process.execPath, ['-e', code], { env: { ...process.env, TTS_DATA_DIR: dir } }).toString().trim().split('\n').pop();
  const file = path.join(dir, 'settings.json');
  return { ...JSON.parse(out), saved: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null };
}

test('новая установка: ник не читается', () => {
  assert.equal(load(null).nick, false);
});

test('старые настройки с чтением ника: выключается один раз', () => {
  const r = load({ readUsername: true, subtitlesOffV153: true, volume: 40 });
  assert.equal(r.nick, false);
  assert.equal(r.saved.nickOffV157, true);
  assert.equal(r.saved.volume, 40, 'остальное не тронуто');
});

test('после обновления стример снова включил — остаётся включённым', () => {
  assert.equal(load({ readUsername: true, subtitlesOffV153: true, nickOffV157: true }).nick, true);
});
