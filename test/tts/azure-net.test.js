'use strict';
// Голоса Azure, понятные сетевые ошибки и зеркало для скачивания голосов Piper.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.TTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-azure-'));
const tts = require('../../lib/tts/tts.js');
const { explain } = require('../../lib/tts/net.js');
const piper = require('../../lib/tts/piper.js');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

test('Azure: запрос с ключом, регионом и голосом; mp3 в ответ', async () => {
  let seen;
  global.fetch = async (url, opts) => { seen = { url, opts }; return new Response(Buffer.alloc(2000, 7), { status: 200 }); };
  const buf = await tts.synthesizeAzure('Привет & <мир>', 'ru-RU-SvetlanaNeural', { rate: 10, pitch: -5 }, { key: 'k123', region: 'West Europe' });
  assert.equal(buf.length, 2000);
  assert.equal(seen.url, 'https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1');
  assert.equal(seen.opts.headers['Ocp-Apim-Subscription-Key'], 'k123');
  assert.match(seen.opts.body, /<voice name="ru-RU-SvetlanaNeural">/);
  assert.match(seen.opts.body, /rate="\+10%" pitch="-5Hz"/);
  assert.match(seen.opts.body, /Привет &amp; &lt;мир&gt;/);
});

test('Azure: неверный ключ и лимит — понятные ошибки', async () => {
  global.fetch = async () => new Response('', { status: 401 });
  await assert.rejects(tts.synthesizeAzure('a', 'ru-RU-SvetlanaNeural', {}, { key: 'x', region: 'westeurope' }), /неверный ключ/);
  global.fetch = async () => new Response('', { status: 429 });
  await assert.rejects(tts.synthesizeAzure('a', 'ru-RU-SvetlanaNeural', {}, { key: 'x', region: 'westeurope' }), /лимит/);
  await assert.rejects(tts.synthesizeAzure('a', 'ru-RU-SvetlanaNeural', {}, { key: '', region: 'westeurope' }), /не указан ключ/);
});

test('Azure: английские слова — английский напарник, как у Edge', () => {
  const v = { engine: 'azure', voice: 'ru-RU-SvetlanaNeural' };
  assert.equal(tts.voiceForLang(v, 'ru'), 'ru-RU-SvetlanaNeural');
  assert.equal(tts.voiceForLang(v, 'en'), 'en-US-JennyNeural');
});

test('Azure: synthesize берёт ключ из настроек', async () => {
  tts.configureAzure(() => ({ key: 'fromSettings', region: 'northeurope' }));
  let key;
  global.fetch = async (url, opts) => { key = opts.headers['Ocp-Apim-Subscription-Key']; return new Response(Buffer.alloc(1000), { status: 200 }); };
  await tts.synthesize('Привет', { engine: 'azure', voice: 'ru-RU-DmitryNeural' }, { detect: false });
  assert.equal(key, 'fromSettings');
});

test('сетевые ошибки объясняются по-человечески', () => {
  const err = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code, message: code } });
  assert.match(explain(err('ENOTFOUND'), 'https://github.com/x').message, /нет доступа к github\.com/);
  assert.match(explain(err('ECONNRESET'), 'https://huggingface.co/x').message, /huggingface\.co.*VPN/);
  assert.match(explain(err('UNABLE_TO_GET_ISSUER_CERT_LOCALLY'), 'https://github.com/x').message, /сертификата.*антивирус/);
});

test('Piper: каталог голосов скачивается с зеркала, если huggingface.co недоступен', async () => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    if (url.startsWith('https://huggingface.co/')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return new Response(JSON.stringify({ 'ru_RU-irina-medium': { key: 'ru_RU-irina-medium', language: { code: 'ru_RU' }, quality: 'medium', files: {} } }), { status: 200 });
  };
  const list = await piper.catalog();
  assert.ok(urls.some((u) => u.startsWith('https://hf-mirror.com/')), urls.join(' '));
  assert.ok(JSON.stringify(list).includes('irina'));
});

test('Piper: установка из архива, скачанного вручную', { skip: process.platform !== 'linux' }, async () => {
  const { execFileSync } = require('child_process');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'piper-src-'));
  fs.mkdirSync(path.join(src, 'piper'));
  fs.writeFileSync(path.join(src, 'piper', 'piper'), '#!/bin/sh\n' + 'x'.repeat(2 * 1024 * 1024));
  const tgz = path.join(src, 'piper_linux_x86_64.tar.gz');
  execFileSync('tar', ['-czf', tgz, '-C', src, 'piper']);
  // gzip хорошо сжимает повторяющиеся байты — добиваем архив до правдоподобного размера
  let buf = fs.readFileSync(tgz);
  if (buf.length < 1024 * 1024) buf = Buffer.concat([buf, Buffer.alloc(1024 * 1024)]);
  await assert.rejects(piper.installFromUpload(Buffer.alloc(2 * 1024 * 1024, 1)), /не архив/);
  await piper.installFromUpload(buf);
  assert.equal(piper.isInstalled(), true);
  assert.ok(piper.status().binaryUrl.endsWith('piper_linux_x86_64.tar.gz'));
});
