'use strict';
// Синтез речи нейронными голосами Microsoft Edge (бесплатно, без ключей).
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
const { splitByLanguage } = require('./lang');
const piper = require('./piper');

const escapeXml = (s) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const signed = (n, unit) => `${n >= 0 ? '+' : ''}${Math.round(n)}${unit}`;

/**
 * @returns {Promise<Buffer>} mp3
 */
async function synthesizeEdge(text, voiceName, { rate = 0, pitch = 0, timeoutMs = 15000 } = {}) {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: timeoutMs });
  try {
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(escapeXml(text), {
      rate: signed(Math.max(-90, rate), '%'),
      pitch: signed(pitch, 'Hz'),
    });
    const chunks = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('таймаут синтеза')), timeoutMs);
      audioStream.on('data', (c) => chunks.push(c));
      audioStream.on('end', () => { clearTimeout(timer); resolve(); });
      audioStream.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    const buf = Buffer.concat(chunks);
    if (buf.length < 500) throw new Error('пустой ответ от сервиса синтеза (проверьте имя голоса)');
    return buf;
  } finally {
    try { tts.close(); } catch (_) {}
  }
}

// Сервис Microsoft иногда обрывает соединение посреди синтеза («no turn.end received»)
// или не отвечает вовремя. Такие сбои проходят при повторе с новым соединением.
const TRANSIENT = /turn\.end|closed before|connection closed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|1006|таймаут|timed? ?out/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function synthesizeEdgeRetry(text, voiceName, opts = {}, { attempts = 3, delays = [400, 1200] } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await synthesizeEdge(text, voiceName, opts);
    } catch (e) {
      last = e;
      if (!TRANSIENT.test(String(e?.message || e)) || i === attempts - 1) break;
      await sleep(delays[i] ?? delays[delays.length - 1]);
    }
  }
  throw last;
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
    const res = await fetch(`https://translate.google.com/translate_tts?${q}`, {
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
  if (v.engine === 'edge') {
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
    const bufs = [];
    for (const pt of parts) bufs.push(await synthesizeEdgeRetry(pt.text, pt.voice, { rate, pitch }));
    return Buffer.concat(bufs);
  }
  const bufs = await Promise.all(parts.map((pt) => synthesizeGoogle(pt.text, pt.voice, { rate })));
  return Buffer.concat(bufs);
}

module.exports = { synthesize, plan, voiceForLang, synthesizeEdge, synthesizeEdgeRetry, synthesizeGoogle, splitForGoogle, listEdgeVoices, escapeXml };
