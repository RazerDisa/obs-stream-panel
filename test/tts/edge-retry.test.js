'use strict';
// Edge: обрыв соединения сервисом Microsoft («no turn.end») — повтор с новым соединением, куски по очереди.
const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');
const path = require('path');

const state = { fails: 0, calls: 0, open: 0, maxOpen: 0, error: 'Stream closed before the synthesis completed (no turn.end received). The audio is likely truncated.' };
class FakeTTS {
  async setMetadata() { state.open++; state.maxOpen = Math.max(state.maxOpen, state.open); }
  toStream() {
    state.calls++;
    const fail = state.fails > 0;
    if (fail) state.fails--;
    const audioStream = new Readable({ read() {} });
    setTimeout(() => {
      if (fail) audioStream.destroy(new Error(state.error));
      else { audioStream.push(Buffer.alloc(1000, 1)); audioStream.push(null); }
    }, 5);
    return { audioStream };
  }
  close() { state.open--; }
}
const libPath = require.resolve('msedge-tts', { paths: [path.join(__dirname, '../..')] });
require.cache[libPath] = { id: libPath, filename: libPath, loaded: true, exports: { MsEdgeTTS: FakeTTS, OUTPUT_FORMAT: {} } };
const tts = require('../../lib/tts/tts.js');

const voice = { engine: 'edge', voice: 'ru-RU-SvetlanaNeural', voiceEn: 'en-US-AriaNeural' };

test('обрыв соединения — повтор, звук получен', async () => {
  Object.assign(state, { fails: 2, calls: 0 });
  const buf = await tts.synthesizeEdgeRetry('Привет', 'ru-RU-SvetlanaNeural', {}, { delays: [1, 1] });
  assert.equal(buf.length, 1000);
  assert.equal(state.calls, 3);
});

test('сбой не проходит за три попытки — ошибка наружу (тогда плеер возьмёт голос браузера)', async () => {
  Object.assign(state, { fails: 5, calls: 0 });
  await assert.rejects(tts.synthesizeEdgeRetry('Привет', 'ru-RU-SvetlanaNeural', {}, { delays: [1, 1] }), /turn\.end/);
  assert.equal(state.calls, 3);
  state.fails = 0;
});

test('неверное имя голоса не повторяется', async () => {
  Object.assign(state, { fails: 1, calls: 0, error: 'Unknown voice' });
  await assert.rejects(tts.synthesizeEdgeRetry('Привет', 'xx', {}, { delays: [1, 1] }));
  assert.equal(state.calls, 1);
  state.error = 'Stream closed before the synthesis completed (no turn.end received).';
});

test('русский и английский куски синтезируются по очереди, не параллельно', async () => {
  Object.assign(state, { fails: 0, calls: 0, open: 0, maxOpen: 0 });
  const buf = await tts.synthesize('Привет всем, hello everybody and welcome, снова русский текст', voice, { detect: true });
  assert.ok(state.calls >= 2, `кусков: ${state.calls}`);
  assert.equal(state.maxOpen, 1);
  assert.equal(buf.length, 1000 * state.calls);
});
