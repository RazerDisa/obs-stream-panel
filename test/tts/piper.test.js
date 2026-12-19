'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-piper-'));
process.env.TTS_DATA_DIR = dir;
process.env.PIPER_BIN = path.join(__dirname, 'fixtures', 'fake-piper.js');
process.env.FAKE_PIPER_LOG = path.join(dir, 'calls.log');
const piper = require('../../lib/tts/piper');
const { synthesize } = require('../../lib/tts/tts');

const cfg = (code, rate) => Buffer.from(JSON.stringify({ audio: { sample_rate: rate }, language: { code }, num_speakers: 1, phoneme_id_map: { _: [0] } }));
const model = Buffer.alloc(4096, 1);
const calls = () => fs.readFileSync(process.env.FAKE_PIPER_LOG, 'utf8').trim().split('\n').map(JSON.parse);

test('загрузка своих файлов голоса и проверка имён', () => {
  assert.throws(() => piper.saveUpload('../../evil.onnx', model), /имя файла/);
  assert.throws(() => piper.saveUpload('voice.txt', model), /\.onnx/);
  assert.throws(() => piper.saveUpload('x.onnx.json', Buffer.from('{}')), /phoneme_id_map/);
  assert.strictEqual(piper.saveUpload('ru_RU-moi-medium.onnx', model).complete, false);
  assert.strictEqual(piper.saveUpload('ru_RU-moi-medium.onnx.json', cfg('ru_RU', 22050)).complete, true);
  piper.saveUpload('en_US-mine-low.onnx', model);
  piper.saveUpload('en_US-mine-low.onnx.json', cfg('en_US', 16000));
  const names = piper.listVoices().map((v) => v.name).sort();
  assert.deepStrictEqual(names, ['en_US-mine-low', 'ru_RU-moi-medium']);
});

test('синтез Piper: русский и английский куски разными моделями, склейка WAV', async () => {
  const voice = { engine: 'piper', voice: 'ru_RU-moi-medium', voiceEn: '', speaker: 0 };
  const wav = await synthesize('Привет, чат! Hello world', voice, { rate: 25 });
  const parsed = piper.parseWav(wav);
  assert.strictEqual(parsed.sampleRate, 22050, 'склеено в частоте первого куска');
  assert.ok(parsed.samples.length > 22050 * 0.1);
  // куски синтезируются параллельно — порядок вызовов любой, проверяем, кто что читал
  const byModel = Object.fromEntries(calls().map((x) => [x.model, x]));
  assert.strictEqual(byModel['ru_RU-moi-medium.onnx'].text, 'Привет, чат!');
  assert.strictEqual(byModel['en_US-mine-low.onnx'].text, 'Hello world');
  assert.strictEqual(byModel['ru_RU-moi-medium.onnx'].ls, '0.800', 'скорость +25% → length_scale 0.8');
});

test('удаление голоса и понятная ошибка, если голоса нет', async () => {
  piper.deleteVoice('en_US-mine-low');
  assert.ok(!piper.hasVoice('en_US-mine-low'));
  await assert.rejects(piper.synthesizePiper('тест', 'нет_такого'), /не найден/);
});
