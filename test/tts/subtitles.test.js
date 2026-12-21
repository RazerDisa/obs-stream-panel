'use strict';
// Текст сообщения на экране выключен по умолчанию; у старых настроек — выключается один раз при обновлении.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function load(saved) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-subs-'));
  if (saved) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(saved));
  const code = `const S = require(${JSON.stringify(path.join(__dirname, '../../lib/tts/settings.js'))});
    const s = new S.Settings();
    const get = (k) => s.get(k);
    s.flush();
    console.log(JSON.stringify({ show: get('showSubtitles') }));`;
  const out = execFileSync(process.execPath, ['-e', code], { env: { ...process.env, TTS_DATA_DIR: dir } }).toString().trim().split('\n').pop();
  const file = path.join(dir, 'settings.json');
  return { ...JSON.parse(out), saved: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null };
}

test('новая установка: текст на экране выключен', () => {
  assert.equal(load(null).show, false);
});

test('старые настройки с включёнными субтитрами: выключаются один раз', () => {
  const r = load({ showSubtitles: true, volume: 50 });
  assert.equal(r.show, false);
  assert.equal(r.saved.subtitlesOffV153, true);
  assert.equal(r.saved.volume, 50, 'остальное не тронуто');
});

test('после обновления стример снова включил — остаётся включённым', () => {
  assert.equal(load({ showSubtitles: true, subtitlesOffV153: true }).show, true);
});
