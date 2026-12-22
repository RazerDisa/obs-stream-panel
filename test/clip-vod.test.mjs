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
