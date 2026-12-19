'use strict';
// Медиатека: видео, картинки и звуки для уведомлений и наград.
// Файлы лежат в папке настроек (data/media) и отдаются оверлею по адресу /media/<имя>.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TYPES = {
  '.mp4': ['video', 'video/mp4'], '.webm': ['video', 'video/webm'], '.mov': ['video', 'video/quicktime'],
  '.gif': ['image', 'image/gif'], '.png': ['image', 'image/png'], '.jpg': ['image', 'image/jpeg'],
  '.jpeg': ['image', 'image/jpeg'], '.webp': ['image', 'image/webp'], '.apng': ['image', 'image/apng'],
  '.mp3': ['audio', 'audio/mpeg'], '.wav': ['audio', 'audio/wav'], '.ogg': ['audio', 'audio/ogg'],
  '.m4a': ['audio', 'audio/mp4'], '.opus': ['audio', 'audio/ogg'],
};
const MAX_SIZE = 300 * 1048576;

const dir = () => path.join(process.env.TTS_DATA_DIR || path.join(__dirname, '..', 'data'), 'media');
const typeOf = (name) => TYPES[path.extname(name).toLowerCase()] || null;

const TRANSLIT = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g' };
const translit = (s) => s.replace(/[а-яёіїєґ]/gi, (c) => {
  const t = TRANSLIT[c.toLowerCase()];
  return c === c.toLowerCase() ? t : t.charAt(0).toUpperCase() + t.slice(1);
});

/** Безопасное имя: короткий префикс + очищенное исходное имя */
function storedName(original) {
  const ext = path.extname(original).toLowerCase();
  if (!TYPES[ext]) return null;
  const base = translit(path.basename(original, path.extname(original)))
    .normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/^[._]+|_+$/g, '').slice(0, 60) || 'file';
  return `${crypto.randomBytes(3).toString('hex')}-${base}${ext}`;
}

function resolve(name) {
  if (typeof name !== 'string' || !/^[\w.-]{1,120}$/.test(name) || name.startsWith('.')) return null;
  const full = path.join(dir(), name);
  return fs.existsSync(full) ? full : null;
}

function list() {
  let files = [];
  try { files = fs.readdirSync(dir()); } catch (_) { return []; }
  return files.filter((f) => typeOf(f) && !f.endsWith('.part')).map((f) => {
    const st = fs.statSync(path.join(dir(), f));
    return { name: f, kind: typeOf(f)[0], sizeMb: Math.round(st.size / 104857.6) / 10, added: st.mtimeMs };
  }).sort((a, b) => b.added - a.added);
}

/** Сохранить загруженный файл (поток запроса) */
async function saveStream(originalName, stream) {
  const name = storedName(String(originalName || ''));
  if (!name) throw new Error('поддерживаются: ' + Object.keys(TYPES).join(' '));
  fs.mkdirSync(dir(), { recursive: true });
  const full = path.join(dir(), name);
  const tmp = full + '.part';
  const out = fs.createWriteStream(tmp);
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_SIZE) throw new Error('файл больше 300 МБ');
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (!size) throw new Error('пустой файл');
    fs.renameSync(tmp, full);
  } catch (e) {
    out.destroy();
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { name, kind: typeOf(name)[0] };
}

function remove(name) {
  const full = resolve(name);
  if (full) fs.rmSync(full, { force: true });
}

/** Отдать файл с поддержкой Range — нужно видео, чтобы браузер знал длительность и мог перематывать */
function serve(req, res, name) {
  const full = resolve(name);
  const t = full && typeOf(full);
  if (!t) { res.writeHead(404); return res.end(); }
  const size = fs.statSync(full).size;
  const headers = { 'Content-Type': t[1], 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(size - 1, end);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(full, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  fs.createReadStream(full).pipe(res);
}

module.exports = { list, saveStream, remove, serve, resolve, typeOf, storedName, TYPES };
