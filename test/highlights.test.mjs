// Анализатор стрима: реакции чата, всплески, громкость, события и выбор лучших моментов.
// Время подменено, таймер не нужен: tick() вызывается из теста.
import test from 'node:test';
import assert from 'node:assert';
import { Highlights, reactions, sanitizeSettings, threshold, DEFAULTS } from '../lib/highlights.js';

function rig(settings = {}, { live = true } = {}) {
  const clock = { t: 1_000_000_000_000, live };
  const fired = [];
  const hl = new Highlights({
    settings,
    now: () => clock.t,
    isLive: () => clock.live,
    fire: (x) => { fired.push(x); },
  });
  hl.stop(); // тикаем вручную
  const step = (sec = 1) => { for (let i = 0; i < sec; i++) { clock.t += 1000; hl.tick(); } };
  // спокойный чат: одно сообщение раз в 6 с
  const calm = (sec) => {
    for (let i = 0; i < sec; i++) {
      if (i % 6 === 0) hl.onChat({ login: `u${i % 5}`, text: 'привет всем' });
      step();
    }
  };
  const burst = (text, n, prefix = 'v') => { for (let i = 0; i < n; i++) hl.onChat({ login: `${prefix}${i}`, text }); };
  return { hl, clock, fired, step, calm, burst };
}

test('реакции: смех, восторг, испуг, грусть, просьба клипа и свои слова', () => {
  assert.deepEqual(reactions('АХАХАХАХ'), ['funny']);
  assert.deepEqual(reactions('ору'), ['funny']);
  assert.deepEqual(reactions('это KEKW вообще'), ['funny']);
  assert.deepEqual(reactions('ВАААУ'), ['epic']);
  assert.deepEqual(reactions('Pog'), ['epic']);
  assert.deepEqual(reactions('аааааа'), ['scary']);
  assert.deepEqual(reactions('нееееет'), ['sad']);
  assert.ok(reactions('клип!').includes('clip'));
  assert.deepEqual(reactions('обычное сообщение про игру'), []);
  const words = sanitizeSettings({ words: { funny: 'razerLol, РЖАКА2' } }).words;
  assert.deepEqual(words.funny, ['razerlol', 'ржака2']);
  assert.deepEqual(reactions('razerLol razerLol', words), ['funny']);
});

test('настройки: по умолчанию только отметки, значения ограничены', () => {
  assert.equal(DEFAULTS.marker, true);
  assert.equal(DEFAULTS.replay, false);
  assert.equal(DEFAULTS.clip, false);
  const s = sanitizeSettings({ sensitivity: 99, cooldown: 1, clipDuration: 500, replay: true, kinds: { sad: false, bogus: true }, clip: 'yes' });
  assert.equal(s.sensitivity, 10);
  assert.equal(s.cooldown, 20);
  assert.equal(s.clipDuration, 60);
  assert.equal(s.replay, true);
  assert.equal(s.clip, false, 'не булево значение игнорируется');
  assert.equal(s.kinds.sad, false);
  assert.equal('bogus' in s.kinds, false);
  assert.ok(threshold(1) > threshold(5) && threshold(5) > threshold(10));
});

test('спокойный чат не даёт моментов, взрыв смеха — даёт, с поправкой назад', () => {
  const { hl, fired, step, calm, burst } = rig();
  calm(300);
  assert.equal(fired.length, 0);
  assert.ok(hl.status().score < threshold(5));

  burst('АХАХАХАХА', 8);
  step(1);
  assert.equal(fired.length, 0, 'ждём, пока реакция наберёт силу');
  burst('KEKW', 4, 'w');
  step(4);
  assert.equal(fired.length, 1);
  const f = fired[0];
  assert.equal(f.kind, 'funny');
  assert.ok(f.score >= threshold(5));
  assert.match(f.reason, /смех/);
  assert.ok(f.rewind >= 8, 'момент случился раньше, чем отреагировал чат');
});

test('пауза между моментами и лимит за эфир', () => {
  const { fired, step, calm, burst } = rig({ cooldown: 60, maxPerStream: 2 });
  calm(300);
  burst('ахахах', 10);
  step(5);
  assert.equal(fired.length, 1);
  burst('ахахах', 10, 'x');
  step(5);
  assert.equal(fired.length, 1, 'пауза ещё не прошла');
  step(60);
  burst('вау', 10, 'y');
  step(5);
  assert.equal(fired.length, 2);
  step(90);
  burst('ахахах', 10, 'z');
  step(5);
  assert.equal(fired.length, 2, 'лимит за эфир');
});

test('без эфира, с выключенным анализатором или видом момента — тихо', () => {
  const off = rig({}, { live: false });
  off.calm(300);
  off.burst('ахахах', 10);
  off.step(5);
  assert.equal(off.fired.length, 0, 'вне эфира не анализируем');
  assert.equal(off.hl.status().live, false);

  const disabled = rig({ enabled: false });
  disabled.calm(300);
  disabled.burst('ахахах', 10);
  disabled.step(5);
  assert.equal(disabled.fired.length, 0);

  const noFunny = rig({ kinds: { funny: false } });
  noFunny.calm(300);
  noFunny.burst('ахахах', 10);
  noFunny.step(5);
  assert.equal(noFunny.fired.length, 0, 'смешные моменты отключены');
});

test('новый эфир обнуляет счёт автомоментов', () => {
  const r = rig({ maxPerStream: 1 });
  r.calm(300);
  r.burst('ахахах', 10);
  r.step(5);
  assert.equal(r.fired.length, 1);
  r.clock.live = false;
  r.step(200);
  r.clock.live = true;
  r.calm(300);
  r.burst('ахахах', 10, 'n');
  r.step(5);
  assert.equal(r.fired.length, 2);
});

test('крик в микрофон и большой рейд', () => {
  const r = rig({ sensitivity: 10 });
  const meters = (peak) => [{ inputName: 'Микрофон', inputLevelsMul: [[peak, peak, peak]] }, { inputName: 'Музыка', inputLevelsMul: [[1, 1, 1]] }];
  for (let i = 0; i < 150; i++) { r.hl.onMeters(meters(0.03)); r.step(); } // ≈ −30 дБ
  assert.equal(r.fired.length, 0);
  r.hl.onMeters(meters(0.9)); // ≈ −1 дБ
  assert.ok(r.hl.evaluate().parts.micPts > 0, 'громкость учтена');
  assert.match(r.hl.evaluate().reason, /голос громче/);

  const e = rig();
  e.calm(300);
  e.hl.onEvent({ kind: 'raid', user: 'Друг', amount: 120 });
  e.hl.onEvent({ kind: 'gift', user: 'Щедрый', amount: 10 });
  e.step(5);
  assert.equal(e.fired.length, 1);
  assert.equal(e.fired[0].kind, 'event');
  assert.match(e.fired[0].reason, /рейд от Друг/);
});

test('кнопка «Проверить» создаёт момент сразу', async () => {
  const { hl, fired } = rig({}, { live: false });
  await hl.test();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].kind, 'test');
});

// ---------- Клипы на потом ----------

test('клипы на потом: маркер, ссылка на VOD, без дублей, «готово» и уборка', async () => {
  const { ClipRequests, vodStamp } = await import('../lib/clip-requests.js');
  const calls = [];
  let t = 1_000_000_000_000;
  const obs = { connected: true, call: async (req) => (req === 'GetStreamStatus' ? { outputActive: true, outputDuration: 3_725_000 } : { outputActive: false }) };
  const twitch = {
    stream: { live: true },
    publicState: () => ({ loggedIn: true }),
    action: async (name, p) => {
      calls.push([name, p]);
      if (name === 'marker') return { position_seconds: 3720 };
      if (name === 'currentVod') return { id: '42', url: 'https://www.twitch.tv/videos/42' };
      return null;
    },
  };
  let changes = 0;
  const cr = new ClipRequests({ obs, twitch, onChange: () => { changes++; }, now: () => t });
  const r = await cr.add({ phrase: 'это в клип', source: 'voice' });
  assert.equal(r.streamTime, 3_725_000);
  assert.equal(r.vodTime, 3720);
  assert.equal(r.vodUrl, 'https://www.twitch.tv/videos/42?t=1h01m30s', 'ссылка с запасом 30 с до просьбы');
  assert.match(calls[0][1].description, /^Клип: это в клип/);
  assert.equal(vodStamp(59), '0h00m59s');

  t += 5000;
  assert.equal(await cr.add({ phrase: 'клип', source: 'chat' }), null, 'та же просьба голосом и в чате — одна отметка');
  t += 20000;
  const r2 = await cr.add({ phrase: 'заклипай', source: 'chat' });
  assert.equal(cr.public().length, 2);
  cr.setDone(r.requestId, true);
  assert.equal(cr.public().find((x) => x.requestId === r.requestId).done, true);
  cr.clearDone();
  assert.deepEqual(cr.public().map((x) => x.requestId), [r2.requestId]);
  assert.ok(changes >= 5);

  // вне эфира: без маркера, но отметка остаётся
  twitch.stream.live = false;
  obs.call = async () => ({ outputActive: false });
  t += 60000;
  calls.length = 0;
  const off = await cr.add({ phrase: 'клип' });
  assert.equal(off.streamTime, null);
  assert.equal(calls.length, 0);
});

test('клипы на потом: по просьбе сохраняет повтор OBS и делает клип Twitch, если включено', async () => {
  const { ClipRequests, DEFAULTS: CR } = await import('../lib/clip-requests.js');
  assert.deepEqual([CR.replay, CR.clip], [false, false], 'по умолчанию только маркер');
  const obsCalls = [];
  const obs = {
    connected: true,
    call: async (req) => {
      obsCalls.push(req);
      if (req === 'GetStreamStatus') return { outputActive: true, outputDuration: 600_000 };
      if (req === 'GetReplayBufferStatus') return { outputActive: true };
      return { outputActive: false };
    },
  };
  const twCalls = [];
  const twitch = {
    stream: { live: true },
    publicState: () => ({ loggedIn: true }),
    action: async (name, p) => {
      twCalls.push([name, p]);
      if (name === 'createClip') return { id: 'clip1', editUrl: 'https://clips.twitch.tv/clip1/edit', duration: p.duration };
      if (name === 'getClip') return { url: 'https://clips.twitch.tv/clip1' };
      if (name === 'marker') return { position_seconds: 600 };
      return null;
    },
  };
  const cr = new ClipRequests({ obs, twitch, settings: { replay: true, clip: true, clipDuration: 45 }, pollMs: 5 });
  const r = await cr.add({ phrase: 'это в клип' });
  assert.ok(obsCalls.includes('SaveReplayBuffer'));
  assert.equal(r.replaySaved, true);
  const cc = twCalls.find(([n]) => n === 'createClip')[1];
  assert.equal(cc.duration, 45);
  assert.equal(cc.streamTime, 600000, 'точка конца клипа — время эфира по OBS в момент просьбы');
  assert.equal(cc.vodOffset, 600, 'и позиция маркера Twitch в записи — точнее всего');
  assert.equal(cc.liveFallback, false, 'клип «после просьбы» по умолчанию не снимается');
  assert.ok(twCalls.findIndex(([n]) => n === 'marker') < twCalls.findIndex(([n]) => n === 'createClip'), 'маркер раньше клипа');
  assert.ok(Math.abs(cc.endAt - Date.now()) < 5000);
  assert.equal(r.clip.status, 'processing');
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(r.clip.status, 'ready');
  assert.equal(r.clip.url, 'https://clips.twitch.tv/clip1');
  assert.equal(r.done, true, 'готовый клип — просьба выполнена');

  // выключено — ничего лишнего
  cr.setSettings({ replay: false, clip: false });
  obsCalls.length = 0;
  twCalls.length = 0;
  cr.list.length = 0;
  const r2 = await cr.add({ phrase: 'клип' });
  assert.equal(obsCalls.includes('SaveReplayBuffer'), false);
  assert.equal(twCalls.some(([n]) => n === 'createClip'), false);
  assert.equal(r2.clip, null);
  assert.equal(cr.setSettings({ clipDuration: 500 }).clipDuration, 60);
});

test('длина клипа из фразы стримера', async () => {
  const { parseClipDuration: p, ClipRequests } = await import('../lib/clip-requests.js');
  const sec = (t) => p(t)?.seconds ?? null;
  assert.equal(sec('клип 15 секунд'), 15);
  assert.equal(sec('Заклипай последние 45!'), 45);
  assert.equal(sec('клип на минуту'), 60);
  assert.equal(sec('клип полминуты'), 30);
  assert.equal(sec('клип сорок пять секунд'), 45);
  assert.equal(sec('клип последние двадцать пять'), 25);
  assert.equal(sec('clip 20 seconds'), 20);
  assert.equal(sec('это в клип'), null, 'длина не названа — из настроек');
  assert.equal(sec('клип, минуту назад было круто'), null);
  assert.deepEqual(p('сделай клип 90 сек'), { seconds: 60, asked: 90 }, 'Twitch: не больше 60 с');
  assert.deepEqual(p('клип 3 секунды'), { seconds: 5, asked: 3 }, 'и не меньше 5 с');

  const made = [];
  const twitch = {
    stream: { live: true },
    publicState: () => ({ loggedIn: true }),
    action: async (name, prm) => {
      if (name === 'createClip') { made.push(prm.duration); return { id: 'x', editUrl: '', duration: prm.duration }; }
      if (name === 'getClip') return { url: 'u' };
      return null;
    },
  };
  const obs = { connected: true, call: async (req) => (req === 'GetStreamStatus' ? { outputActive: true, outputDuration: 60_000 } : { outputActive: false }) };
  let t = 0;
  const cr = new ClipRequests({ obs, twitch, settings: { clip: true, clipDuration: 30 }, now: () => t, pollMs: 1 });
  const a = await cr.add({ phrase: 'клип 15 секунд' });
  t += 60_000;
  await cr.add({ phrase: 'это в клип' });
  assert.deepEqual(made, [15, 30]);
  assert.equal(a.askedDuration, 15);
});

test('голос: клип заканчивается на самом слове «клип», а не когда распознавание отдало текст', async () => {
  const { ClipRequests } = await import('../lib/clip-requests.js');
  const made = [];
  const t = 1_000_000_000_000;
  const obs = { connected: true, call: async (req) => (req === 'GetStreamStatus' ? { outputActive: true, outputDuration: 600_000 } : { outputActive: true, outputDuration: 300_000 }) };
  const twitch = {
    stream: { live: true },
    publicState: () => ({ loggedIn: true }),
    action: async (name, p) => {
      if (name === 'marker') return { position_seconds: 600 };
      if (name === 'createClip') { made.push(p); return { id: 'c', duration: p.duration }; }
      return null;
    },
  };
  const cr = new ClipRequests({ obs, twitch, settings: { clip: true, clipDuration: 30 }, now: () => t, pollMs: 1 });
  const r = await cr.add({ phrase: 'вот это в клип', agoMs: 4000 });
  assert.equal(r.at, t - 4000);
  assert.equal(r.streamTime, 596_000);
  assert.equal(r.recordTime, 296_000);
  assert.equal(r.vodTime, 596, 'маркер ставится сейчас — сдвигаем его назад на задержку распознавания');
  assert.equal(made[0].vodOffset, 596);
  assert.equal(made[0].endAt, t - 4000);
  // мусор и слишком большая задержка не ломают время
  const cr2 = new ClipRequests({ obs, twitch, settings: { clip: false }, now: () => t });
  assert.equal((await cr2.add({ phrase: 'клип', agoMs: 'x' })).at, t);
  const cr3 = new ClipRequests({ obs, twitch, settings: { clip: false }, now: () => t });
  assert.equal((await cr3.add({ phrase: 'клип', agoMs: 10 * 60_000 })).at, t - 60_000);
});

test('клип вышел «после просьбы» — просьба получает перерезанный клип и пояснение', async () => {
  const { ClipRequests } = await import('../lib/clip-requests.js');
  const obs = { connected: true, call: async (req) => (req === 'GetStreamStatus' ? { outputActive: true, outputDuration: 600_000 } : { outputActive: false }) };
  const checks = [];
  const twitch = {
    stream: { live: true },
    publicState: () => ({ loggedIn: true }),
    action: async (name, p) => {
      if (name === 'marker') return { position_seconds: 600 };
      if (name === 'createClip') return { id: 'wrong', duration: 30, source: 'vod', vodOffset: 600, sentOffset: 600, vodId: 'v1', mode: 'end' };
      if (name === 'getClip') return p.id === 'wrong' ? { id: 'wrong', url: 'https://clips.twitch.tv/wrong', vodOffset: 600, duration: 30 } : { id: 'right', url: 'https://clips.twitch.tv/right', vodOffset: 570, duration: 30 };
      if (name === 'checkVodClip') { checks.push(p); return p.clip.id === 'wrong' ? { id: 'right', duration: 30 } : null; }
      return null;
    },
  };
  const cr = new ClipRequests({ obs, twitch, settings: { clip: true, clipDuration: 30 }, pollMs: 1 });
  const r = await cr.add({ phrase: 'это в клип' });
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(checks.length, 1, 'перерезанный клип повторно не проверяем');
  assert.equal(checks[0].end, 600);
  assert.equal(r.clip.id, 'right');
  assert.equal(r.clip.url, 'https://clips.twitch.tv/right');
  assert.equal(r.clip.status, 'ready');
  assert.ok(r.warnings.some((w) => /нарезан заново/.test(w)));
});

test('команда чата !!клип: разбор, права, длина и задержка зрителей', async () => {
  const { parseChatCommand: p, canUseChatCommand: can, ClipRequests, sanitizeSettings } = await import('../lib/clip-requests.js');
  assert.deepEqual(p('!!клип'), { seconds: null, note: '' });
  assert.deepEqual(p('!!Клип 20'), { seconds: 20, note: '' });
  assert.deepEqual(p('!!клип 20с вот это да'), { seconds: 20, note: 'вот это да' });
  assert.deepEqual(p('!!clip 90'), { seconds: 60, note: '' });
  assert.deepEqual(p('!! клип смешной момент'), { seconds: null, note: 'смешной момент' });
  assert.equal(p('!клип'), null);
  assert.equal(p('!!клипы где'), null);
  assert.equal(p('сделай !!клип'), null);
  const me = '1';
  assert.equal(can({ userId: '1', badges: [] }, 'streamer', me), true, 'стример — всегда');
  assert.equal(can({ userId: '2', badges: ['moderator'] }, 'streamer', me), false);
  assert.equal(can({ userId: '2', badges: ['moderator'] }, 'mods', me), true);
  assert.equal(can({ userId: '2', badges: ['vip'] }, 'mods', me), false);
  assert.equal(can({ userId: '2', badges: ['vip'] }, 'vip', me), true);
  assert.equal(can({ userId: '2', badges: [] }, 'vip', me), false);
  assert.equal(can({ userId: '2', badges: [] }, 'all', me), true);
  assert.equal(sanitizeSettings({}).chatCommand, true);
  assert.equal(sanitizeSettings({}).chatWho, 'mods');
  assert.equal(sanitizeSettings({ chatWho: 'хакер', chatDelay: 999 }).chatWho, 'mods');
  assert.equal(sanitizeSettings({ chatDelay: 999 }).chatDelay, 30);

  // клип Twitch по команде — даже если «🎬 Клип Twitch» выключен; ответ в чат, когда готов
  const made = []; const replies = [];
  const t = 1_000_000_000_000;
  const obs = { connected: true, call: async (req) => (req === 'GetStreamStatus' ? { outputActive: true, outputDuration: 600_000 } : { outputActive: false }) };
  const twitch = {
    stream: { live: true },
    publicState: () => ({ loggedIn: true }),
    action: async (name, q) => {
      if (name === 'marker') return { position_seconds: 600 };
      if (name === 'createClip') { made.push(q); return { id: 'c1', duration: q.duration, source: 'vod' }; }
      if (name === 'getClip') return { id: 'c1', url: 'https://clips.twitch.tv/c1' };
      return null;
    },
  };
  const cr = new ClipRequests({ obs, twitch, settings: { clip: false, clipDuration: 30 }, now: () => t, pollMs: 1,
    onClip: (r, status) => replies.push([r.replyTo, status, r.clip?.url]) });
  const r = await cr.add({ phrase: '!!клип 20', source: 'chat', user: 'Модер', agoMs: 5000, duration: 20, forceClip: true, replyTo: 'Модер' });
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(made.length, 1);
  assert.equal(made[0].duration, 20);
  assert.equal(made[0].vodOffset, 595, 'сдвиг на задержку зрителей');
  assert.equal(r.user, 'Модер');
  assert.deepEqual(replies, [['Модер', 'ready', 'https://clips.twitch.tv/c1']]);
  // без forceClip и с выключенным клипом — клипа нет (как раньше)
  const cr2 = new ClipRequests({ obs, twitch, settings: { clip: false }, now: () => t });
  await cr2.add({ phrase: 'клип' });
  assert.equal(made.length, 1);
});
