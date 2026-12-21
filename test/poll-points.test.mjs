// Опросы: голосование за баллы канала — переключатель и цена голоса задаются стримером.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Twitch } from '../lib/twitch.js';

function fake() {
  const tw = new Twitch({ clientId: 'x', tokenPath: '/nonexistent' });
  tw.tokens = { access_token: 't' };
  tw.user = { id: '42', login: 'streamer' };
  tw.calls = [];
  tw.api = async (method, path, opts) => {
    tw.calls.push({ method, path, body: opts?.body });
    const b = opts.body;
    return { data: [{
      id: 'p1', title: b.title, status: 'ACTIVE', duration: b.duration, started_at: new Date().toISOString(),
      channel_points_voting_enabled: !!b.channel_points_voting_enabled, channel_points_per_vote: b.channel_points_per_vote ?? 0,
      choices: b.choices.map((c, i) => ({ id: 'c' + i, title: c.title, votes: 3, channel_points_votes: i })),
    }] };
  };
  return tw;
}

test('опрос с голосованием за баллы: Twitch получает цену голоса', async () => {
  const tw = fake();
  const poll = await tw.action('createPoll', { title: 'Во что играем?', choices: ['A', 'B'], duration: 60, pointsPerVote: 250 });
  assert.equal(tw.calls[0].body.channel_points_voting_enabled, true);
  assert.equal(tw.calls[0].body.channel_points_per_vote, 250);
  assert.equal(poll.pointsPerVote, 250);
  assert.deepEqual(poll.choices.map((c) => c.pointsVotes), [0, 1]);
});

test('без баллов: поля голосования не передаются', async () => {
  const tw = fake();
  const poll = await tw.action('createPoll', { title: 'Вопрос', choices: ['A', 'B'], duration: 60, pointsPerVote: 0 });
  assert.equal('channel_points_voting_enabled' in tw.calls[0].body, false);
  assert.equal(poll.pointsPerVote, 0);
});

test('неверная цена голоса — понятная ошибка, запрос не уходит', async () => {
  for (const bad of [-5, 2.5, 2_000_000]) {
    const tw = fake();
    await assert.rejects(tw.action('createPoll', { title: 'Вопрос', choices: ['A', 'B'], pointsPerVote: bad }), /от 1 до 1 000 000/);
    assert.equal(tw.calls.length, 0);
  }
});
