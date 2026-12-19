#!/usr/bin/env node
// Подставной Piper для тестов: читает текст из stdin и пишет WAV (тон, длина зависит от текста).
// Аргументы как у настоящего: --model, --output_file, --length_scale, --speaker
const fs = require('fs');
const arg = (k) => { const i = process.argv.indexOf(k); return i === -1 ? null : process.argv[i + 1]; };
const model = arg('--model');
if (!fs.existsSync(model) || !fs.existsSync(model + '.json')) { console.error('model not found'); process.exit(2); }
const cfg = JSON.parse(fs.readFileSync(model + '.json', 'utf8'));
let text = '';
process.stdin.on('data', (d) => { text += d; });
process.stdin.on('end', () => {
  const rate = cfg.audio.sample_rate;
  const n = Math.round(rate * 0.01 * text.trim().length * Number(arg('--length_scale') || 1));
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(8000 * Math.sin(i / 10)), 44 + i * 2);
  fs.writeFileSync(arg('--output_file'), buf);
  fs.appendFileSync(process.env.FAKE_PIPER_LOG || '/dev/null', JSON.stringify({ model: model.split(/[\\/]/).pop(), text: text.trim(), speaker: arg('--speaker'), ls: arg('--length_scale') }) + '\n');
});
