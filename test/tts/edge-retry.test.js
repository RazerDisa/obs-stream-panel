'use strict';
// Edge: обрыв соединения сервисом Microsoft — повтор с новым соединением, куски по очереди,
// а если Edge так и не ответил — запасной движок (Azure или Google) вместо голоса браузера.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const state = { fails: 0, calls: 0, open: 0, maxOpen: 0, error: 'Edge закрыл соединение, не прислав звук (код 1006)', transient: true };
const edgePath = require.resolve('../../lib/tts/edge.js');
require.cache[edgePath] = {
  id: edgePath, filename: edgePath, loaded: true,
  exports: {
    async synthesize() {
      state.calls++;
      state.open++; state.maxOpen = Math.max(state.maxOpen, state.open);
      await new Promise((r) => setTimeout(r, 5));
      state.open--;
      if (state.fails > 0) { state.fails--; throw Object.assign(new Error(state.error), { transient: state.transient }); }
      return Buffer.alloc(1000, 1);
    },
  },
};
const tts = require('../../lib/tts/tts.js');

const voice = { engine: 'edge', voice: 'ru-RU-SvetlanaNeural', voiceEn: 'en-US-AriaNeural' };
const realFetch = global.fetch;

test('обрыв соединения — повтор, звук получен', async () => {
  Object.assign(state, { fails: 2, calls: 0 });
  const buf = await tts.synthesizeEdgeRetry('Привет', 'ru-RU-SvetlanaNeural', {}, { delays: [1, 1] });
  assert.equal(buf.length, 1000);
  assert.equal(state.calls, 3);
});

test('сбой не проходит за три попытки — ошибка наружу', async () => {
  Object.assign(state, { fails: 5, calls: 0 });
  await assert.rejects(tts.synthesizeEdgeRetry('Привет', 'ru-RU-SvetlanaNeural', {}, { delays: [1, 1] }), /код 1006/);
  assert.equal(state.calls, 3);
  state.fails = 0;
});

test('неверное имя голоса не повторяется', async () => {
  Object.assign(state, { fails: 1, calls: 0, error: 'Edge закончил без звука', transient: false });
  await assert.rejects(tts.synthesizeEdgeRetry('Привет', 'xx', {}, { delays: [1, 1] }));
  assert.equal(state.calls, 1);
  Object.assign(state, { error: 'Edge закрыл соединение, не прислав звук (код 1006)', transient: true });
});

test('русский и английский куски синтезируются по очереди, не параллельно', async () => {
  Object.assign(state, { fails: 0, calls: 0, open: 0, maxOpen: 0 });
  const buf = await tts.synthesize('Привет всем, hello everybody and welcome, снова русский текст', voice, { detect: true });
  assert.ok(state.calls >= 2, `кусков: ${state.calls}`);
  assert.equal(state.maxOpen, 1);
  assert.equal(buf.length, 1000 * state.calls);
  assert.equal(buf.fallback, undefined);
});

test('Edge не ответил — читает Google (по умолчанию, без ключа Azure)', async (t) => {
  t.after(() => { global.fetch = realFetch; state.fails = 0; });
  const asked = [];
  global.fetch = async (url) => { asked.push(String(url)); return new Response(Buffer.alloc(800, 2)); };
  Object.assign(state, { fails: 99, calls: 0 });
  const buf = await tts.synthesize('Привет', voice, { detect: false });
  assert.equal(buf.fallback.engine, 'google');
  assert.match(buf.fallback.reason, /1006/);
  assert.ok(asked.some((u) => /translate.*tl=ru/.test(u)), asked.join('\n'));
});

test('Edge не ответил, есть ключ Azure — читает Azure тем же голосом', async (t) => {
  t.after(() => { global.fetch = realFetch; state.fails = 0; tts.configureAzure(() => ({ key: '', region: '' })); });
  tts.configureAzure(() => ({ key: 'k', region: 'westeurope' }));
  let ssml = '';
  global.fetch = async (url, opts) => { ssml = String(opts.body); return new Response(Buffer.alloc(900, 3)); };
  Object.assign(state, { fails: 99, calls: 0 });
  const buf = await tts.synthesize('Привет', voice, { detect: false });
  assert.equal(buf.fallback.engine, 'azure');
  assert.match(ssml, /ru-RU-SvetlanaNeural/);
});

test('запасной движок выключен — ошибка наружу (плеер возьмёт голос браузера)', async (t) => {
  t.after(() => { tts.configureEdgeFallback(() => 'auto'); state.fails = 0; });
  tts.configureEdgeFallback(() => 'none');
  Object.assign(state, { fails: 99, calls: 0 });
  await assert.rejects(tts.synthesize('Привет', voice, { detect: false }), /1006/);
});

test('Edge не ответил два раза подряд — 2 минуты сразу запасной движок, без ожидания', async (t) => {
  t.after(() => { global.fetch = realFetch; state.fails = 0; Object.assign(tts._edgeHealth, { fails: 0, downUntil: 0 }); });
  Object.assign(tts._edgeHealth, { fails: 0, downUntil: 0 });
  global.fetch = async () => new Response(Buffer.alloc(800, 2));
  Object.assign(state, { fails: 99, calls: 0 });
  await tts.synthesize('раз', voice, { detect: false });
  await tts.synthesize('два', voice, { detect: false });
  assert.equal(state.calls, 6, 'два раза по три попытки');
  const buf = await tts.synthesize('три', voice, { detect: false });
  assert.equal(state.calls, 6, 'Edge не вызывался');
  assert.equal(buf.fallback.engine, 'google');
  assert.match(buf.fallback.reason, /недавно не отвечал/);
});
