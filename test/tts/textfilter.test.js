'use strict';
const test = require('node:test');
const assert = require('node:assert');
const f = require('../../lib/tts/textfilter');
const { defaults } = require('../../lib/tts/settings');
const { parseLine } = require('../../lib/tts/twitch');

test('смайлы удаляются по позициям тега emotes', () => {
  assert.strictEqual(f.removeEmotes('Kappa привет Kappa', '25:0-4,13-17').trim(), 'привет');
  // эмодзи (суррогатные пары) не сбивают позиции
  assert.strictEqual(f.removeEmotes('😀 Kappa ок', '25:2-6'), '😀  ок');
});

test('ссылки заменяются', () => {
  assert.match(f.replaceLinks('глянь https://example.com/x?y=1 тут', 'ссылка'), /глянь\s+ссылка\s+тут/);
  assert.match(f.replaceLinks('заходи на site.ru', 'ссылка'), /ссылка/);
  assert.strictEqual(f.replaceLinks('обычный текст. Без ссылок', 'ссылка'), 'обычный текст. Без ссылок');
});

test('повторы символов и слов ограничиваются', () => {
  assert.strictEqual(f.limitRepeatChars('ааааааа!!!!!!', 3), 'ааа!!!');
  assert.strictEqual(f.limitRepeatWords('лол лол лол лол лол да', 2), 'лол лол да');
});

test('запрещённые слова', () => {
  assert.deepStrictEqual(f.applyBannedWords('ты плохоеслово!', ['плохоеслово'], 'replace', 'пи-ип'), { text: 'ты пи-ип', blocked: false });
  assert.strictEqual(f.applyBannedWords('ты плохоеслово', ['плохоеслово'], 'block', '').blocked, true);
});

test('cleanMessage: обрезка, пустые сообщения, битсы', () => {
  const s = { ...defaults, maxLength: 20 };
  assert.ok(Array.from(f.cleanMessage('раз два три четыре пять шесть семь', {}, s).text).length <= 20);
  assert.strictEqual(f.cleanMessage('   !!! ??? ', {}, s).blocked, true);
  assert.strictEqual(f.cleanMessage('Cheer100 привет', { bits: 100 }, s).text, 'привет');
});

test('разбор IRC-строки с тегами', () => {
  const m = parseLine('@badge-info=;badges=moderator/1;display-name=Тест;emotes=;id=abc;mod=1 :test!test@test.tmi.twitch.tv PRIVMSG #chan :!!! привет мир');
  assert.strictEqual(m.command, 'PRIVMSG');
  assert.strictEqual(m.params[0], '#chan');
  assert.strictEqual(m.params[1], '!!! привет мир');
  assert.strictEqual(m.tags['display-name'], 'Тест');
});

test('разбор USERNOTICE рейда', () => {
  const { TwitchChat } = require('../../lib/tts/twitch');
  const c = new TwitchChat();
  let got;
  c.on('usernotice', (n) => { got = n; });
  c._handle(parseLine('@display-name=Raider;login=raider;msg-id=raid;msg-param-displayName=Raider;msg-param-viewerCount=15;id=x :tmi.twitch.tv USERNOTICE #chan'));
  assert.strictEqual(got.kind, 'raid');
  assert.strictEqual(got.viewers, 15);
  assert.strictEqual(got.raider, 'Raider');
});

test('длинный текст режется для Google TTS на куски до 190 символов', () => {
  const { splitForGoogle } = require('../../lib/tts/tts');
  const text = 'Привет, это очень длинное сообщение. '.repeat(15);
  const parts = splitForGoogle(text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 191));
  assert.strictEqual(parts.join(' ').replace(/\s+/g, ' '), text.trim().replace(/\s+/g, ' '));
});

test('текст делится на русские и английские куски', () => {
  const { splitByLanguage } = require('../../lib/tts/lang');
  assert.deepStrictEqual(splitByLanguage('Привет чат! Let\'s go, это 100% win'), [
    { lang: 'ru', text: 'Привет чат!' }, { lang: 'en', text: 'Let\'s go,' }, { lang: 'ru', text: 'это 100%' }, { lang: 'en', text: 'win' },
  ]);
  // «пpивет» с латинской p читается как русское слово
  assert.deepStrictEqual(splitByLanguage('пpивет'), [{ lang: 'ru', text: 'привет' }]);
  // спам с постоянным переключением читается одним языком
  assert.strictEqual(splitByLanguage('да yes '.repeat(10)).length, 1);
});

test('каждому голосу подбирается голос для русского и английского', () => {
  const { plan, voiceForLang } = require('../../lib/tts/tts');
  const { defaults } = require('../../lib/tts/settings');
  for (const v of defaults.voices) {
    const ru = voiceForLang({ voiceEn: '', ...v }, 'ru');
    const en = voiceForLang({ voiceEn: '', ...v }, 'en');
    if (v.engine === 'edge') {
      assert.match(ru, /^(ru|uk|kk)-|Multilingual/, `${v.id}: русский голос ${ru}`);
      assert.match(en, /^en-|Multilingual/, `${v.id}: английский голос ${en}`);
    }
    if (v.engine === 'google') { assert.strictEqual(ru, 'ru'); assert.strictEqual(en, 'en'); }
  }
  const dm = defaults.voices.find((v) => v.id === 'дмитрий');
  assert.deepStrictEqual(plan('Привет, hello world!', dm).map((p) => p.voice), ['ru-RU-DmitryNeural', 'en-US-GuyNeural']);
  const emma = defaults.voices.find((v) => v.id === 'эмма');
  assert.strictEqual(plan('Привет, hello world!', emma).length, 1, 'мультиязычный голос читает всё одним запросом');
  const sv = defaults.voices.find((v) => v.id === 'светлана');
  assert.strictEqual(plan('hi', { ...sv, voiceEn: 'en-GB-SoniaNeural' })[0].voice, 'en-GB-SoniaNeural');
  assert.strictEqual(voiceForLang(sv, 'en'), 'en-US-JennyNeural');
});

test('голос браузера без имени тоже переключается между языками', () => {
  const { plan } = require('../../lib/tts/tts');
  assert.deepStrictEqual(plan('Привет! Hello', { engine: 'browser', voice: '', voiceEn: '' }).map((p) => p.lang), ['ru', 'en']);
});
