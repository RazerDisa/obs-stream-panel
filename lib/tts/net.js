'use strict';
// Загрузки из интернета для озвучки (Piper, Google, Azure).
// В приложении для Windows запросы идут через сетевой стек Chromium (Electron net.fetch):
// он учитывает системный прокси/VPN и сертификаты Windows — в том числе антивирусов,
// которые проверяют HTTPS. Встроенный fetch Node.js этого не умеет и падает с «fetch failed».
let electronNet = null;
if (process.versions.electron) {
  try { electronNet = require('electron').net; } catch (_) { /* не в главном процессе */ }
}

function explain(e, url) {
  let host = url;
  try { host = new URL(url).host; } catch (_) {}
  const c = e?.cause || {};
  const code = String(c.code || e?.code || '');
  const msg = String(c.message || e?.message || e);
  let text;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /ETIMEDOUT|CONNECT_TIMEOUT|ERR_TIMED_OUT/.test(code + msg)) {
    text = `${host} не ответил вовремя`;
  } else if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/.test(code + msg)) {
    text = `нет доступа к ${host}: адрес не найден (нет интернета или сайт заблокирован)`;
  } else if (/CERT|SELF_SIGNED|ISSUER|ERR_CERT/.test(code + msg)) {
    text = `ошибка сертификата при подключении к ${host} (антивирус проверяет HTTPS?)`;
  } else if (/ECONNRESET|ECONNREFUSED|ERR_CONNECTION|socket|UND_ERR/.test(code + msg)) {
    text = `соединение с ${host} не устанавливается (${code || msg}) — возможно, сайт заблокирован провайдером: попробуйте VPN`;
  } else {
    text = `не удалось подключиться к ${host}: ${code ? `${code} ` : ''}${msg}`;
  }
  const err = new Error(text);
  err.cause = e;
  return err;
}

async function netFetch(url, opts = {}) {
  // для тестов: без сети, чтобы не ждать таймаутов
  if (process.env.TTS_OFFLINE === '1') throw new Error('нет сети (тест)');
  const f = electronNet && typeof electronNet.fetch === 'function' ? (u, o) => electronNet.fetch(u, o) : fetch;
  try {
    return await f(url, opts);
  } catch (e) {
    throw explain(e, url);
  }
}

module.exports = { netFetch, explain };
