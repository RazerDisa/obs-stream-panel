'use strict';
// Синтез речи нейронными голосами Microsoft Edge (бесплатно, без ключей).
const { MsEdgeTTS } = require('msedge-tts');
const edge = require('./edge');
const { splitByLanguage } = require('./lang');
const piper = require('./piper');
const { netFetch } = require('./net');

const escapeXml = (s) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const signed = (n, unit) => `${n >= 0 ? '+' : ''}${Math.round(n)}${unit}`;

/**
 * @returns {Promise<Buffer>} mp3
 */
// Edge — свой клиент (lib/tts/edge.js): подключается так же, как эталонная библиотека edge-tts.
async function synthesizeEdge(text, voiceName, { rate = 0, pitch = 0, timeoutMs = 15000 } = {}) {
  const buf = await edge.synthesize(text, voiceName, {
    rate: signed(Math.max(-90, rate), '%'),
    pitch: signed(pitch, 'Hz'),
    timeoutMs,
  });
  if (buf.length < 500) throw new Error('пустой ответ от сервиса синтеза (проверьте имя голоса)');
  return buf;
}

// Сервис Microsoft иногда обрывает соединение посреди синтеза или не отвечает вовремя:
// перегружен голос или ограничен адрес. Такие сбои часто проходят при повторе через 1–2 с.
const TRANSIENT = /turn\.end|closed before|connection closed|закрыл соединение|оборвал|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|1006|таймаут|не ответил|timed? ?out/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function synthesizeEdgeRetry(text, voiceName, opts = {}, { attempts = 3, delays = [1000, 2000] } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await synthesizeEdge(text, voiceName, opts);
    } catch (e) {
      last = e;
      if (!(e?.transient || TRANSIENT.test(String(e?.message || e))) || i === attempts - 1) break;
      await sleep(delays[i] ?? delays[delays.length - 1]);
    }
  }
  throw last;
}

// Что делать, если Edge так и не ответил: auto — Azure (если есть ключ), иначе Google; google; azure; none.
let edgeFallback = () => 'auto';
const EDGE_PAUSE_MS = 2 * 60_000;
const edgeHealth = { fails: 0, downUntil: 0, reason: '' };
function configureEdgeFallback(getter) { edgeFallback = getter; }

// ---------------- Microsoft Azure Speech (официально, по ключу) ----------------
// Те же нейронные голоса, что и в Edge (ru-RU-SvetlanaNeural, ru-RU-DariyaNeural, ru-RU-DmitryNeural…),
// но через официальный сервис: стабильно, бесплатный тариф F0 — 500 000 символов в месяц.
let azureConfig = () => ({ key: '', region: '' });
function configureAzure(getter) { azureConfig = getter; }

const azureRegion = (r) => String(r || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

function azureError(status, body) {
  if (status === 401 || status === 403) return new Error('Azure: неверный ключ или регион (проверьте «Ключ» и «Регион» в настройках)');
  if (status === 429) return new Error('Azure: превышен лимит запросов или бесплатных символов в месяце');
  if (status === 400) return new Error(`Azure: неверный запрос — проверьте имя голоса${body ? ` (${body.slice(0, 120)})` : ''}`);
  return new Error(`Azure ответил ${status}${body ? `: ${body.slice(0, 120)}` : ''}`);
}

async function synthesizeAzure(text, voiceName, { rate = 0, pitch = 0, timeoutMs = 15000 } = {}, cfg = azureConfig()) {
  const key = String(cfg.key || '').trim();
  const region = azureRegion(cfg.region);
  if (!key || !region) throw new Error('Azure: не указан ключ или регион (Настройки → «Голоса Microsoft Azure»)');
  const lang = (/^([a-z]{2,3}-[A-Z]{2})/.exec(voiceName) || [, 'ru-RU'])[1];
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">`
    + `<voice name="${escapeXml(voiceName)}"><prosody rate="${signed(Math.max(-90, rate), '%')}" pitch="${signed(pitch, 'Hz')}">`
    + `${escapeXml(text)}</prosody></voice></speak>`;
  const res = await netFetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': 'StreamPanel',
    },
    body: ssml,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw azureError(res.status, await res.text().catch(() => ''));
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 500) throw new Error('Azure: пустой ответ (проверьте имя голоса)');
  return buf;
}

async function listAzureVoices(cfg = azureConfig()) {
  const key = String(cfg.key || '').trim();
  const region = azureRegion(cfg.region);
  if (!key || !region) throw new Error('Azure: не указан ключ или регион');
  const res = await netFetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, {
    headers: { 'Ocp-Apim-Subscription-Key': key }, signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw azureError(res.status, await res.text().catch(() => ''));
  const list = await res.json();
  return list.map((v) => ({ name: v.ShortName, locale: v.Locale, gender: v.Gender })).sort((a, b) => a.name.localeCompare(b.name));
}

let voicesCache = null;
async function listEdgeVoices() {
  if (voicesCache) return voicesCache;
  const tts = new MsEdgeTTS();
  const list = await tts.getVoices();
  voicesCache = list.map((v) => ({ name: v.ShortName, locale: v.Locale, gender: v.Gender }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return voicesCache;
}

// ---------------- Google Переводчик ----------------
// Неофициальный адрес, которым пользуются многие TTS-боты. Принимает до ~200 символов за раз,
// поэтому длинный текст режется на куски, а mp3-фрагменты склеиваются.
function splitForGoogle(text, max = 190) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf('. ', max), rest.lastIndexOf('! ', max), rest.lastIndexOf('? ', max), rest.lastIndexOf(', ', max));
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function synthesizeGoogle(text, lang = 'ru', { rate = 0, timeoutMs = 15000 } = {}) {
  const parts = splitForGoogle(text);
  const bufs = [];
  for (let i = 0; i < parts.length; i++) {
    const q = new URLSearchParams({
      ie: 'UTF-8', client: 'tw-ob', tl: lang || 'ru', q: parts[i],
      total: String(parts.length), idx: String(i), textlen: String(parts[i].length),
      // у Google только «обычно» и «медленно»
      ttsspeed: rate <= -30 ? '0.24' : '1',
    });
    const res = await netFetch(`https://translate.google.com/translate_tts?${q}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Google TTS ответил ${res.status}`);
    bufs.push(Buffer.from(await res.arrayBuffer()));
  }
  const buf = Buffer.concat(bufs);
  if (buf.length < 500) throw new Error('пустой ответ Google TTS (проверьте код языка)');
  return buf;
}

// ---------------- Русский + английский ----------------
// Голос, которым читается кусок текста на нужном языке.
// Мультиязычные голоса Edge читают оба языка сами; остальным подбирается «напарник».
const FEMALE = /Svetlana|Dariya|Polina|Aigul|Jenny|Aria|Emma|Ava|Seraphina|Vivienne|Thalita|Sonia|Libby|Natasha|Michelle|Elvira|Katja|Denise|Elsa|Isabella|Nanami|SunHi|Xiaoxiao|Xiaoyi|Clara|Zofia|Emel|Hiu|Francisca|Sabela|Paulina|Salma/i;
const CYRILLIC_LOCALES = /^(ru|uk|be|kk|bg|sr|mk|ky|tg|mn)(-|$)/i;

function voiceForLang(v, lang) {
  if (v.engine === 'edge' || v.engine === 'azure') {
    const name = v.voice;
    if (/Multilingual/i.test(name)) return name;
    if (lang === 'en') {
      if (v.voiceEn) return v.voiceEn;
      if (/^en-/i.test(name)) return name;
      return FEMALE.test(name) ? 'en-US-JennyNeural' : 'en-US-GuyNeural';
    }
    if (CYRILLIC_LOCALES.test(name)) return name;
    return FEMALE.test(name) ? 'ru-RU-SvetlanaNeural' : 'ru-RU-DmitryNeural';
  }
  if (v.engine === 'google') {
    const code = v.voice || 'ru';
    if (lang === 'en') return v.voiceEn || (/^en/i.test(code) ? code : 'en');
    return CYRILLIC_LOCALES.test(code) ? code : 'ru';
  }
  if (v.engine === 'piper') {
    // имя модели вида ru_RU-dmitri-medium: язык — в начале
    const name = v.voice;
    const langOf = (n) => String(n).slice(0, 2).toLowerCase();
    if (lang === 'en') {
      if (v.voiceEn) return v.voiceEn;
      if (langOf(name) === 'en') return name;
      const en = piper.listVoices().find((x) => x.lang === 'en');
      return en ? en.name : name;
    }
    if (CYRILLIC_LOCALES.test(langOf(name))) return name;
    const ru = piper.listVoices().find((x) => x.lang === 'ru');
    return ru ? ru.name : name;
  }
  // browser — имя голоса браузера (пусто = любой голос нужного языка, выбирает плеер)
  return lang === 'en' ? (v.voiceEn || '') : (v.voice || '');
}

/** Разбить текст на куски с голосами; соседние куски с одним голосом склеиваются */
function plan(text, voice, detect = true) {
  const segs = detect ? splitByLanguage(text) : [{ lang: 'ru', text }];
  const out = [];
  for (const sg of segs) {
    const name = voiceForLang(voice, sg.lang);
    const last = out[out.length - 1];
    // пустое имя (браузер: «любой голос языка») склеивается только с тем же языком
    if (last && last.voice === name && (name || last.lang === sg.lang)) last.text += ' ' + sg.text;
    else out.push({ lang: sg.lang, voice: name, text: sg.text });
  }
  return out;
}

/** Язык Google для куска текста, который должен был читать голос Edge */
function googleLang(pt) {
  if (pt.lang === 'en') return 'en';
  const m = /^(ru|uk|be|kk)-/i.exec(pt.voice || '');
  return m ? m[1].toLowerCase() : 'ru';
}

/** Синтез по описанию голоса. null — голос синтезируется в браузере (engine: browser). */
async function synthesize(text, voice, { rate = 0, pitch = 0, detect = true } = {}) {
  if (voice.engine === 'browser') return null;
  const parts = plan(text, voice, detect);
  if (!parts.length) throw new Error('нечего озвучивать');
  if (voice.engine === 'piper') {
    // Piper выдаёт WAV: куски склеиваются с разбором заголовков
    const speaker = (name) => (name === voice.voice ? voice.speaker || 0 : 0);
    const bufs = await Promise.all(parts.map((pt) => piper.synthesizePiper(pt.text, pt.voice, { rate, speaker: speaker(pt.voice) })));
    return bufs.length === 1 ? bufs[0] : piper.concatWav(bufs);
  }
  // mp3 одного формата просто склеиваются. Edge — по очереди: несколько соединений сразу
  // сервис Microsoft обрывает чаще; Google — параллельно.
  if (voice.engine === 'edge') {
    try {
      // Edge недавно не отвечал несколько раз подряд — сразу запасной движок, не ждём таймаутов
      if (Date.now() < edgeHealth.downUntil && edgeFallback() !== 'none') throw Object.assign(new Error(edgeHealth.reason), { skipped: true });
      const bufs = [];
      for (const pt of parts) bufs.push(await synthesizeEdgeRetry(pt.text, pt.voice, { rate, pitch }));
      edgeHealth.fails = 0;
      return Buffer.concat(bufs);
    } catch (e) {
      if (!e.skipped && (e.transient || TRANSIENT.test(String(e.message)))) {
        edgeHealth.fails++;
        edgeHealth.reason = `Edge недавно не отвечал: ${e.message}`;
        if (edgeHealth.fails >= 2) edgeHealth.downUntil = Date.now() + EDGE_PAUSE_MS;
      }
      // Edge не ответил и после повторов — читаем запасным движком, а не голосом браузера
      const mode = edgeFallback() || 'auto';
      const az = azureConfig();
      const useAzure = mode === 'azure' || (mode === 'auto' && az.key && az.region);
      if (mode === 'none' || (mode === 'azure' && !(az.key && az.region))) throw e;
      try {
        const bufs = useAzure
          ? await Promise.all(parts.map((pt) => synthesizeAzure(pt.text, pt.voice, { rate, pitch })))
          : await Promise.all(parts.map((pt) => synthesizeGoogle(pt.text, googleLang(pt), { rate })));
        const out = Buffer.concat(bufs);
        out.fallback = { engine: useAzure ? 'azure' : 'google', reason: e.message };
        return out;
      } catch (e2) {
        throw new Error(`${e.message}; запасной ${useAzure ? 'Azure' : 'Google'} тоже не сработал: ${e2.message}`);
      }
    }
  }
  if (voice.engine === 'azure') {
    const bufs = await Promise.all(parts.map((pt) => synthesizeAzure(pt.text, pt.voice, { rate, pitch })));
    return Buffer.concat(bufs);
  }
  const bufs = await Promise.all(parts.map((pt) => synthesizeGoogle(pt.text, pt.voice, { rate })));
  return Buffer.concat(bufs);
}

module.exports = { _edgeHealth: edgeHealth, synthesize, plan, voiceForLang, synthesizeEdge, synthesizeEdgeRetry, configureEdgeFallback, synthesizeAzure, listAzureVoices, configureAzure, synthesizeGoogle, splitForGoogle, listEdgeVoices, escapeXml };
