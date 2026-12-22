'use strict';
// Клиент бесплатного синтеза Microsoft Edge («Читать вслух»).
// Повторяет то, как подключается эталонная библиотека edge-tts (Python): те же заголовки,
// cookie muid, версия Sec-MS-GEC, очистка текста. Ошибки — понятные, с кодом закрытия соединения.
const crypto = require('crypto');
const WebSocket = require('ws');
const { hashSecMsGecV2 } = require('msedge-tts/dist/SecMsGec.js');

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const BASE = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud';
const CHROMIUM = '143.0.3650.75';
const MAJOR = CHROMIUM.split('.')[0];
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${MAJOR}.0.0.0 Safari/537.36 Edg/${MAJOR}.0.0.0`;
const FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

let clockOffsetMs = 0; // поправка часов по ответу сервера (если часы Windows спешат или отстают)

async function secMsGec(now = Date.now() + clockOffsetMs) {
  const ticks = Math.floor(now / 1000) + 11644473600;
  const rounded = ticks - (ticks % 300);
  return hashSecMsGecV2(`${rounded * 10000000}${TOKEN}`);
}

const id = () => crypto.randomUUID().replace(/-/g, '');
const muid = () => crypto.randomBytes(16).toString('hex').toUpperCase();
const jsDate = () => new Date().toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) /, '$1 $3 $2 $4 ').replace('GMT', 'GMT+0000 (Coordinated Universal Time)');

/** Сервис не принимает часть управляющих символов (например, вертикальную табуляцию) */
const cleanText = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ');
const escapeXml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function ssml(text, voice, rate, pitch) {
  return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
    `<voice name='${voice}'><prosody pitch='${pitch}' rate='${rate}' volume='+0%'>${escapeXml(cleanText(text))}</prosody></voice></speak>`;
}

function parseHeaders(str) {
  const h = {};
  for (const line of str.split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i)] = line.slice(i + 1);
  }
  return h;
}

class EdgeError extends Error {
  constructor(message, extra = {}) { super(message); Object.assign(this, extra); }
}

/**
 * Синтез одной фразы. Возвращает Buffer с mp3.
 * rate — строка вида '+10%', pitch — '+0Hz'.
 */
async function synthesizeOnce(text, voice, { rate = '+0%', pitch = '+0Hz', connectTimeoutMs = 5000, timeoutMs = 15000, url } = {}) {
  // для тестов: без сети, чтобы не ждать таймаутов
  if (process.env.TTS_OFFLINE === '1' && !url) throw new EdgeError('нет сети (тест)', { transient: false });
  const wsUrl = url || `wss://${BASE}/edge/v1?TrustedClientToken=${TOKEN}&ConnectionId=${id()}&Sec-MS-GEC=${await secMsGec()}&Sec-MS-GEC-Version=2-${CHROMIUM}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, {
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': UA,
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: `muid=${muid()};`,
      },
      perMessageDeflate: true,
      handshakeTimeout: connectTimeoutMs,
    });
    const audio = [];
    const paths = [];
    let done = false;
    let timer = null;
    const finish = (err, buf) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.terminate(); } catch (_) { /* уже закрыт */ }
      if (err) reject(err); else resolve(buf);
    };
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => finish(new EdgeError('Edge не отвечает (таймаут синтеза)', { transient: true })), timeoutMs); };

    ws.on('unexpected-response', (req, res) => {
      const date = Date.parse(res.headers.date || '');
      finish(new EdgeError(`Edge отклонил подключение: HTTP ${res.statusCode}`, { statusCode: res.statusCode, serverDate: date }));
      req.destroy(); res.destroy();
    });
    ws.on('open', () => {
      arm();
      ws.send(`X-Timestamp:${jsDate()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${FORMAT}"}}}}\r\n`);
      ws.send(`X-RequestId:${id()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${jsDate()}Z\r\nPath:ssml\r\n\r\n${ssml(text, voice, rate, pitch)}`);
    });
    ws.on('message', (data, isBinary) => {
      arm();
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (!isBinary) {
        const s = buf.toString('utf8');
        const sep = s.indexOf('\r\n\r\n');
        const path = parseHeaders(sep >= 0 ? s.slice(0, sep) : s).Path || '';
        paths.push(path);
        if (path === 'turn.end') {
          const out = Buffer.concat(audio);
          if (!out.length) finish(new EdgeError('Edge закончил без звука: голос не смог прочитать этот текст или имя голоса неверное', { noAudio: true }));
          else finish(null, out);
        }
        return;
      }
      if (buf.length < 2) return;
      const hl = buf.readUInt16BE(0);
      const h = parseHeaders(buf.slice(2, 2 + hl).toString('utf8'));
      if (h.Path === 'audio') {
        const payload = buf.slice(2 + hl);
        if (payload.length) audio.push(payload);
      }
    });
    ws.on('close', (code) => {
      const got = audio.length > 0;
      finish(new EdgeError(
        got ? `Edge оборвал синтез на середине (код ${code})` : `Edge закрыл соединение, не прислав звук (код ${code}${paths.length ? `, получено: ${paths.join(', ')}` : ''})`,
        { transient: true, closeCode: code, partial: got },
      ));
    });
    ws.on('error', (e) => {
      const code = e.code || '';
      const msg = /ENOTFOUND|EAI_AGAIN/.test(code) ? 'нет доступа к speech.platform.bing.com (адрес не найден)'
        : /ECONNRESET|ECONNREFUSED|EPIPE/.test(code) ? `соединение с Edge сброшено (${code}) — возможно, сервис заблокирован провайдером: попробуйте VPN или Azure`
        : /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code) ? 'ошибка сертификата при подключении к Edge (антивирус проверяет HTTPS?)'
        : /ETIMEDOUT|timeout/i.test(code + e.message) ? 'Edge не ответил вовремя'
        : e.message;
      finish(new EdgeError(msg, { transient: true, netCode: code }));
    });
  });
}

/** Синтез с поправкой часов: при 403 подстраиваемся под время сервера и пробуем ещё раз */
async function synthesize(text, voice, opts = {}) {
  try {
    return await synthesizeOnce(text, voice, opts);
  } catch (e) {
    if (e.statusCode === 403 && Number.isFinite(e.serverDate)) {
      clockOffsetMs = e.serverDate - Date.now();
      return synthesizeOnce(text, voice, opts);
    }
    throw e;
  }
}

module.exports = { synthesize, synthesizeOnce, secMsGec, cleanText, ssml, EdgeError, _setClockOffset: (ms) => { clockOffsetMs = ms; } };
