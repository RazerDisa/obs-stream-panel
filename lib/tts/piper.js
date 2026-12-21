'use strict';
// Piper — офлайн-синтез речи (https://github.com/rhasspy/piper).
// Голос — это файл модели .onnx + файл настроек .onnx.json. Их можно скачать из каталога
// rhasspy/piper-voices или положить свои (например, обученные под персонажа).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { netFetch } = require('./net');

const RELEASE = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/';
const VOICES_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
const CATALOG_URL = VOICES_BASE + 'voices.json';

// Рекомендуемые голоса — показываются в панели кнопками «Скачать»
const RECOMMENDED = [
  { key: 'ru_RU-dmitri-medium', title: 'Дмитрий (рус., муж.)' },
  { key: 'ru_RU-irina-medium', title: 'Ирина (рус., жен.)' },
  { key: 'ru_RU-denis-medium', title: 'Денис (рус., муж.)' },
  { key: 'ru_RU-ruslan-medium', title: 'Руслан (рус., муж.)' },
  { key: 'en_US-ryan-medium', title: 'Ryan (англ., муж.)' },
  { key: 'en_US-amy-medium', title: 'Amy (англ., жен.)' },
  { key: 'en_US-lessac-medium', title: 'Lessac (англ., жен.)' },
  { key: 'en_GB-alan-medium', title: 'Alan (брит., муж.)' },
];

const dataDir = () => process.env.TTS_DATA_DIR || path.join(__dirname, '..', 'data');
const rootDir = () => path.join(dataDir(), 'piper');
const voicesDir = () => path.join(rootDir(), 'voices');
const binDir = () => path.join(rootDir(), 'bin');

function binPath() {
  if (process.env.PIPER_BIN) return process.env.PIPER_BIN; // свой путь к piper (для разработчиков)
  return path.join(binDir(), 'piper', process.platform === 'win32' ? 'piper.exe' : 'piper');
}

const isInstalled = () => fs.existsSync(binPath());

/** Имя модели безопасно для файловой системы: буквы, цифры, _ - . */
function safeName(name) {
  const n = String(name || '').replace(/\.onnx(\.json)?$/i, '').trim();
  if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(n) || n.startsWith('.')) return null;
  return n;
}

/** Установленные голоса */
function listVoices() {
  let files = [];
  try { files = fs.readdirSync(voicesDir()); } catch (_) { return []; }
  return files.filter((f) => f.endsWith('.onnx') && files.includes(f + '.json')).map((f) => {
    const name = f.slice(0, -5);
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path.join(voicesDir(), f + '.json'), 'utf8')); } catch (_) {}
    const code = cfg.language?.code || name.split('-')[0] || '';
    return {
      name,
      lang: code.slice(0, 2).toLowerCase(),
      locale: code,
      speakers: cfg.num_speakers || 1,
      sampleRate: cfg.audio?.sample_rate || 22050,
      sizeMb: Math.round(fs.statSync(path.join(voicesDir(), f)).size / 1048576),
    };
  });
}

function hasVoice(name) {
  const n = safeName(name);
  return Boolean(n) && fs.existsSync(path.join(voicesDir(), n + '.onnx')) && fs.existsSync(path.join(voicesDir(), n + '.onnx.json'));
}

function status() {
  return { installed: isInstalled(), voices: listVoices(), recommended: RECOMMENDED, binaryUrl: binaryUrl(), platformSupported: ['win32', 'linux'].includes(process.platform) };
}

// ---------------- Загрузка файлов ----------------

// Зеркало huggingface.co — если основной сайт недоступен (бывает заблокирован у провайдера)
const HF_MIRROR = (url) => (url.startsWith('https://huggingface.co/') ? url.replace('https://huggingface.co/', 'https://hf-mirror.com/') : null);

/** Запрос с запасным адресом-зеркалом */
async function fetchWithMirror(url, opts) {
  try {
    const res = await netFetch(url, opts);
    if (res.ok || !HF_MIRROR(url)) return res;
  } catch (e) {
    if (!HF_MIRROR(url)) throw e;
  }
  return netFetch(HF_MIRROR(url), opts);
}

async function download(url, dest, onProgress) {
  const res = await fetchWithMirror(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`не удалось скачать (${res.status}): ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const tmp = dest + '.part';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let got = 0;
  let lastReport = 0;
  const progress = new Transform({
    transform(chunk, _enc, cb) {
      got += chunk.length;
      if (onProgress && Date.now() - lastReport > 300) { lastReport = Date.now(); onProgress(total ? got / total : 0, got); }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body), progress, fs.createWriteStream(tmp));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`загрузка прервалась: ${e.message}`);
  }
  if (total && got !== total) { fs.rmSync(tmp, { force: true }); throw new Error('файл скачался не полностью'); }
  fs.renameSync(tmp, dest);
  if (onProgress) onProgress(1, got);
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd}: код ${code} ${err.slice(-300)}`))));
  });
}

const binaryFile = () => (process.platform === 'win32' ? 'piper_windows_amd64.zip' : process.platform === 'linux' ? 'piper_linux_x86_64.tar.gz' : null);
/** Адрес архива Piper — его можно скачать вручную в браузере, если загрузка из панели не проходит */
const binaryUrl = () => (binaryFile() ? RELEASE + binaryFile() : null);

/** Скачать и распаковать программу Piper (~25 МБ) */
async function installBinary(onProgress) {
  const file = binaryFile();
  if (!file) throw new Error('Piper поддерживается только на Windows и Linux');
  const archive = path.join(rootDir(), file);
  try {
    await download(RELEASE + file, archive, onProgress);
  } catch (e) {
    throw new Error(`${e.message}. Можно скачать архив вручную в браузере и выбрать его кнопкой «Установить из архива»`);
  }
  await installArchive(archive);
}

/** Установить Piper из архива, скачанного вручную (piper_windows_amd64.zip) */
async function installFromUpload(buf) {
  const file = binaryFile();
  if (!file) throw new Error('Piper поддерживается только на Windows и Linux');
  if (buf.length < 1024 * 1024) throw new Error('файл слишком маленький — нужен архив Piper целиком (≈ 25 МБ)');
  const zip = buf[0] === 0x50 && buf[1] === 0x4b; // PK
  const gz = buf[0] === 0x1f && buf[1] === 0x8b;
  if (!zip && !gz) throw new Error(`это не архив — нужен файл ${file}`);
  fs.mkdirSync(rootDir(), { recursive: true });
  const archive = path.join(rootDir(), file);
  fs.writeFileSync(archive, buf);
  await installArchive(archive);
}

async function installArchive(archive) {
  fs.rmSync(path.join(binDir(), 'piper'), { recursive: true, force: true });
  fs.mkdirSync(binDir(), { recursive: true });
  try {
    // tar есть в Windows 10/11 и умеет распаковывать zip
    await run('tar', ['-xf', archive, '-C', binDir()]);
  } catch (e) {
    if (process.platform !== 'win32') throw e;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${binDir().replace(/'/g, "''")}' -Force`]);
  }
  fs.rmSync(archive, { force: true });
  if (!isInstalled()) throw new Error('архив распакован, но piper не найден');
  if (process.platform !== 'win32') fs.chmodSync(binPath(), 0o755);
}

/** URL голоса из каталога по ключу вида ru_RU-dmitri-medium */
function voiceUrl(key) {
  const [locale, name, quality] = key.split('-');
  if (!locale || !name || !quality) throw new Error('неверное имя голоса: ' + key);
  const family = locale.split('_')[0];
  return `${VOICES_BASE}${family}/${locale}/${name}/${quality}/${key}.onnx`;
}

async function downloadVoice(key, onProgress) {
  const name = safeName(key);
  if (!name) throw new Error('неверное имя голоса');
  const url = voiceUrl(name);
  const dest = path.join(voicesDir(), name + '.onnx');
  await download(url + '.json', dest + '.json');
  await download(url, dest, onProgress);
}

let catalogCache = null;
async function catalog() {
  if (catalogCache) return catalogCache;
  const res = await fetchWithMirror(CATALOG_URL);
  if (!res.ok) throw new Error(`каталог недоступен (${res.status})`);
  const data = await res.json();
  catalogCache = Object.values(data).map((v) => ({
    key: v.key,
    lang: v.language?.family,
    locale: v.language?.code,
    languageName: v.language?.name_native,
    name: v.name,
    quality: v.quality,
    speakers: v.num_speakers,
    sizeMb: Math.round((Object.entries(v.files || {}).find(([f]) => f.endsWith('.onnx'))?.[1]?.size_bytes || 0) / 1048576),
  })).sort((a, b) => a.key.localeCompare(b.key));
  return catalogCache;
}

/** Сохранить свой файл модели (.onnx) или настроек (.onnx.json) */
function saveUpload(fileName, buf) {
  const isJson = /\.onnx\.json$/i.test(fileName) || /\.json$/i.test(fileName);
  const isModel = /\.onnx$/i.test(fileName);
  if (!isJson && !isModel) throw new Error('нужен файл .onnx или .onnx.json');
  const name = safeName(fileName.replace(/\.json$/i, '').replace(/\.onnx$/i, ''));
  if (!name) throw new Error('имя файла должно состоять из букв, цифр, «_», «-» и «.»');
  if (isJson) {
    let cfg;
    try { cfg = JSON.parse(buf.toString('utf8')); } catch (_) { throw new Error('файл настроек — не JSON'); }
    if (!cfg.phoneme_id_map) throw new Error('это не файл настроек Piper (нет phoneme_id_map)');
  } else if (buf.length < 1024) {
    throw new Error('файл модели слишком маленький');
  }
  fs.mkdirSync(voicesDir(), { recursive: true });
  fs.writeFileSync(path.join(voicesDir(), name + (isJson ? '.onnx.json' : '.onnx')), buf);
  return { name, complete: hasVoice(name) };
}

function deleteVoice(name) {
  const n = safeName(name);
  if (!n) return;
  fs.rmSync(path.join(voicesDir(), n + '.onnx'), { force: true });
  fs.rmSync(path.join(voicesDir(), n + '.onnx.json'), { force: true });
}

// ---------------- Синтез ----------------

/** @returns {Promise<Buffer>} wav */
function synthesizePiper(text, model, { rate = 0, speaker = 0, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!isInstalled()) return reject(new Error('Piper не установлен (вкладка «Голоса» → «Установить Piper»)'));
    const n = safeName(model);
    if (!n || !hasVoice(n)) return reject(new Error(`голос Piper «${model}» не найден`));
    const out = path.join(os.tmpdir(), `kr4v3r-piper-${crypto.randomUUID()}.wav`);
    // length_scale > 1 — медленнее, < 1 — быстрее
    const lengthScale = (1 / Math.max(0.3, 1 + rate / 100)).toFixed(3);
    const args = ['--model', path.join(voicesDir(), n + '.onnx'), '--output_file', out, '--length_scale', lengthScale];
    if (speaker) args.push('--speaker', String(speaker));
    // .js — подставной Piper для тестов, запускается через node
    const bin = binPath();
    const [cmd, cmdArgs] = bin.endsWith('.js') ? [process.execPath, [bin, ...args]] : [bin, args];
    const p = spawn(cmd, cmdArgs, { cwd: path.dirname(bin), windowsHide: true });
    let err = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('Piper не ответил вовремя')); }, timeoutMs);
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error(`Piper завершился с кодом ${code}: ${err.trim().split('\n').slice(-2).join(' ')}`);
        const buf = fs.readFileSync(out);
        if (buf.length < 100) throw new Error('Piper вернул пустой звук');
        resolve(buf);
      } catch (e) { reject(e); } finally { fs.rmSync(out, { force: true }); }
    });
    // текст — одной строкой: Piper читает построчно
    p.stdin.end(String(text).replace(/[\r\n]+/g, ' ') + '\n', 'utf8');
  });
}

// ---------------- WAV ----------------

/** Разобрать 16-битный PCM WAV → { sampleRate, channels, samples: Int16Array } */
function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('не WAV');
  let pos = 12, fmt = null, data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') fmt = { channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    if (id === 'data') { data = buf.subarray(body, Math.min(buf.length, body + size)); break; }
    pos = body + size + (size % 2);
  }
  if (!fmt || !data || fmt.bits !== 16) throw new Error('неподдерживаемый WAV');
  const samples = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - (data.length % 2)));
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, samples };
}

function writeWav(samples, sampleRate, channels = 1) {
  const dataLen = samples.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataLen, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * channels * 2, 28); buf.writeUInt16LE(channels * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataLen, 40);
  Buffer.from(samples.buffer, samples.byteOffset, dataLen).copy(buf, 44);
  return buf;
}

function resample(samples, from, to) {
  if (from === to) return samples;
  const out = new Int16Array(Math.round(samples.length * to / from));
  for (let i = 0; i < out.length; i++) {
    const x = i * from / to, i0 = Math.floor(x), t = x - i0;
    const a = samples[i0] || 0, b = samples[Math.min(i0 + 1, samples.length - 1)] || 0;
    out[i] = a + (b - a) * t;
  }
  return out;
}

/** Склеить несколько WAV (моно) в один, приводя к частоте первого; между кусками — короткая пауза */
function concatWav(bufs, pauseMs = 120) {
  const parts = bufs.map(parseWav);
  const rate = parts[0].sampleRate;
  const pause = new Int16Array(Math.round(rate * pauseMs / 1000));
  const chunks = [];
  parts.forEach((p, i) => { if (i) chunks.push(pause); chunks.push(resample(p.samples, p.sampleRate, rate)); });
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Int16Array(total);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  return writeWav(all, rate, 1);
}

module.exports = {
  status, listVoices, hasVoice, isInstalled, installBinary, installFromUpload, binaryUrl, downloadVoice, catalog, saveUpload, deleteVoice,
  synthesizePiper, parseWav, writeWav, concatWav, voiceUrl, safeName, RECOMMENDED,
};
