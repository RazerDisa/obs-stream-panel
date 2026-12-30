// Клип Twitch заканчивается на моменте просьбы: режется из записи эфира, а не снимается «с этого момента».
import test from 'node:test';
import assert from 'node:assert/strict';
import { Twitch } from '../lib/twitch.js';

const START = Date.parse('2026-12-21T18:00:00Z');

function fake({ vodFails = 0, vodError = 'Clip window not available yet', vod = true } = {}) {
  const tw = new Twitch({ clientId: 'x', tokenPath: '/nonexistent' });
  tw.tokens = { access_token: 't' };
  tw.user = { id: '42', login: 'streamer' };
  tw.stream = { live: true };
  tw.vodClipDelays = [0, 0, 0];
  tw.calls = [];
  let fails = vodFails;
  tw.api = async (method, path, { query } = {}) => {
    tw.calls.push({ method, path, query });
    if (path === '/videos') return { data: vod ? [{ id: 'v1', url: 'https://www.twitch.tv/videos/v1', created_at: new Date(START).toISOString() }] : [] };
    if (path === '/videos/clips') {
      if (fails-- > 0) throw new Error(vodError);
      return { data: [{ id: 'vodclip', edit_url: 'https://clips.twitch.tv/vodclip/edit' }] };
    }
    if (path === '/clips') return { data: [{ id: 'liveclip', edit_url: 'https://clips.twitch.tv/liveclip/edit' }] };
    throw new Error('unexpected ' + path);
  };
  return tw;
}

test('клип из записи: конец клипа — время эфира по OBS в момент просьбы', async () => {
  const tw = fake();
  const c = await tw.action('createClip', { duration: 30, endAt: START + 600_000, streamTime: 590_500 });
  const q = tw.calls.find((x) => x.path === '/videos/clips').query;
  assert.equal(q.vod_id, 'v1');
  assert.equal(q.vod_offset, 590, 'по OBS (учитывает задержку эфира), а не по часам');
  assert.equal(q.duration, 30);
  assert.equal(q.editor_id, '42');
  assert.equal(c.source, 'vod');
  assert.equal(c.id, 'vodclip');
  assert.ok(!tw.calls.some((x) => x.path === '/clips'), 'обычный клип не создаётся');
});

test('без времени OBS: точка конца по началу записи', async () => {
  const tw = fake();
  await tw.action('createClip', { duration: 20, endAt: START + 125_400 });
  assert.equal(tw.calls.find((x) => x.path === '/videos/clips').query.vod_offset, 125);
});

test('конец записи ещё не готов — повтор и успех', async () => {
  const tw = fake({ vodFails: 2 });
  const c = await tw.action('createClip', { duration: 30, endAt: START + 600_000 });
  assert.equal(c.source, 'vod');
  assert.equal(tw.calls.filter((x) => x.path === '/videos/clips').length, 3);
});

test('точка конца — позиция маркера Twitch, если она есть', async () => {
  const tw = fake();
  await tw.action('createClip', { duration: 30, endAt: START + 600_000, streamTime: 590_500, vodOffset: 587 });
  assert.equal(tw.calls.find((x) => x.path === '/videos/clips').query.vod_offset, 587);
});

test('записи эфира нет — ошибка с причиной, клип «после просьбы» не снимается', async () => {
  const tw = fake({ vod: false });
  await assert.rejects(tw.action('createClip', { duration: 30, endAt: START + 600_000 }), /Сохранять прошедшие трансляции/);
  assert.ok(!tw.calls.some((x) => x.path === '/clips'));
});

test('стример разрешил запасной вариант — обычный клип с пояснением', async () => {
  const tw = fake({ vod: false });
  tw.clipLiveFallback = true;
  const c = await tw.action('createClip', { duration: 30, endAt: START + 600_000 });
  assert.equal(c.source, 'live');
  assert.match(c.fallback, /Сохранять прошедшие трансляции/);
});

test('нет разрешения — без лишних повторов, понятная ошибка', async () => {
  const tw = fake({ vodFails: 9, vodError: 'Missing scope: channel:manage:clips' });
  await assert.rejects(tw.action('createClip', { duration: 30, endAt: START + 600_000 }), /Missing scope/);
  assert.equal(tw.calls.filter((x) => x.path === '/videos/clips').length, 1);
  tw.missingScopes = ['channel:manage:clips'];
  await assert.rejects(tw.action('createClip', { duration: 30, endAt: START + 600_000 }), /войдите снова/);
  assert.ok(!tw.calls.some((x) => x.path === '/clips'));
});

test('без точки конца (старый вызов) — обычный клип', async () => {
  const tw = fake();
  const c = await tw.action('createClip', { duration: 15 });
  assert.equal(c.source, 'live');
  assert.equal(c.fallback, null);
  assert.equal(tw.calls[0].query.duration, 15);
});

test('Twitch принял vod_offset за начало клипа — панель запоминает это и режет клип заново, из того, что было до', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipmode-'));
  const mk = () => { const tw = fake(); tw.clipModePath = path.join(dir, 'twitch-clip-mode.json'); return tw; };
  const tw = mk();
  const c = await tw.action('createClip', { duration: 30, endAt: START + 600_000, vodOffset: 600 });
  assert.equal(c.sentOffset, 600);
  // Get Clips: клип начался на 600 — то есть ПОСЛЕ просьбы
  const again = await tw.action('checkVodClip', { clip: { vodOffset: 600, duration: 30 }, end: c.vodOffset, sentOffset: c.sentOffset, vodId: c.vodId, mode: c.mode, duration: 30 });
  assert.ok(again?.id, 'клип нарезан заново');
  assert.equal(tw.calls.filter((x) => x.path === '/videos/clips').at(-1).query.vod_offset, 570, 'теперь шлём начало: 600 − 30');
  assert.equal(tw.vodOffsetMode, 'start');
  // запомнилось: следующий запуск сразу шлёт начало
  const tw2 = mk();
  tw2.vodOffsetMode = JSON.parse(fs.readFileSync(tw2.clipModePath, 'utf8')).mode;
  const c2 = await tw2.action('createClip', { duration: 20, endAt: START + 900_000, vodOffset: 900 });
  assert.equal(c2.sentOffset, 880);
  assert.equal(await tw2.action('checkVodClip', { clip: { vodOffset: 880, duration: 20 }, end: 900, sentOffset: 880, vodId: 'v1', mode: c2.mode, duration: 20 }), null);
});

test('Twitch понял vod_offset как конец — ничего не перерезаем', async () => {
  const tw = fake();
  tw.clipModePath = null;
  const c = await tw.action('createClip', { duration: 30, endAt: START + 600_000, vodOffset: 600 });
  assert.equal(await tw.action('checkVodClip', { clip: { vodOffset: 570, duration: 30 }, end: 600, sentOffset: c.sentOffset, vodId: 'v1', mode: c.mode, duration: 30 }), null);
  assert.equal(tw.vodOffsetMode, 'end');
  assert.equal(await tw.action('checkVodClip', { clip: { vodOffset: null }, end: 600, sentOffset: 600, vodId: 'v1', duration: 30 }), null, 'Twitch не сказал, где начало — не трогаем');
});
