'use strict';
// Очистка текста перед озвучкой. Чистые функции — легко тестировать.

const CHEERMOTES = ['cheer', 'biblethump', 'cheerwhal', 'corgo', 'uni', 'showlove', 'party', 'seemsgood',
  'pride', 'kappa', 'frankerz', 'heyguys', 'dansgame', 'elegiggle', 'trihard', 'kreygasm', '4head',
  'swiftrage', 'notlikethis', 'failfish', 'vohiyo', 'pjsalt', 'mrdestructoid', 'bday', 'ripcheer', 'shamrock'];
const CHEER_RE = new RegExp(`(^|\\s)(?:${CHEERMOTES.join('|')})\\d+(?=\\s|$)`, 'giu');

const LINK_RE = /(?:https?:\/\/|www\.)\S+|\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:com|ru|net|org|tv|gg|io|me|ly|be|xyz|info|рф|su|ua|by|kz|co|app|dev|link|site|online|shop|pro|cc|to)\b(?:\/\S*)?/giu;

/** Удалить смайлы Twitch по тегу emotes ("25:0-4,12-16/1902:6-10"); позиции — в кодовых точках */
function removeEmotes(text, emotesTag) {
  if (!emotesTag) return text;
  const chars = Array.from(text);
  const remove = new Array(chars.length).fill(false);
  for (const group of emotesTag.split('/')) {
    const ranges = group.split(':')[1];
    if (!ranges) continue;
    for (const r of ranges.split(',')) {
      const [s, e] = r.split('-').map(Number);
      for (let i = s; i <= e && i < chars.length; i++) remove[i] = true;
    }
  }
  return chars.filter((_, i) => !remove[i]).join('');
}

function removeCheermotes(text) {
  return text.replace(CHEER_RE, '$1');
}

function replaceLinks(text, replacement) {
  return text.replace(LINK_RE, replacement ? ` ${replacement} ` : ' ');
}

function limitRepeatChars(text, max) {
  if (!max) return text;
  return text.replace(new RegExp(`(.)\\1{${max},}`, 'gsu'), (m, c) => c.repeat(max));
}

function limitRepeatWords(text, max) {
  if (!max) return text;
  const words = text.split(/\s+/);
  const out = [];
  let run = 0;
  for (const w of words) {
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.toLowerCase() === w.toLowerCase()) run++; else run = 1;
    if (run <= max) out.push(w);
  }
  return out.join(' ');
}

/** Возвращает { text, blocked } — blocked=true если найдено запрещённое слово и действие "block" */
function applyBannedWords(text, words, action, replacement) {
  const list = (words || []).map((w) => w.toLowerCase()).filter(Boolean);
  if (!list.length) return { text, blocked: false };
  let found = false;
  const out = text.replace(/\S+/gu, (word) => {
    const norm = word.toLowerCase().replace(/ё/g, 'е');
    if (list.some((b) => norm.includes(b.replace(/ё/g, 'е')))) {
      found = true;
      return replacement || '';
    }
    return word;
  });
  if (found && action === 'block') return { text: '', blocked: true };
  return { text: out, blocked: false };
}

function stripJunk(text) {
  return text
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2060-\u206f\ufeff\u{E0000}-\u{E007F}]/gu, '') // управляющие и невидимые
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')  // "залго" текст
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  let cut = chars.slice(0, max).join('');
  const sp = cut.lastIndexOf(' ');
  if (sp > max * 0.6) cut = cut.slice(0, sp);
  return cut.trim();
}

/**
 * Полная очистка сообщения по настройкам (смайлы удаляются раньше — по исходному тексту).
 * @returns {{ text: string, blocked: boolean, reason?: string }}
 */
function cleanMessage(text, { bits = 0 } = {}, s) {
  let t = text;
  if (bits) t = removeCheermotes(t);
  if (s.removeLinks) t = replaceLinks(t, s.linkReplacement);
  t = stripJunk(t);
  const bw = applyBannedWords(t, s.bannedWords, s.bannedWordsAction, s.bannedWordReplacement);
  if (bw.blocked) return { text: '', blocked: true, reason: 'запрещённое слово' };
  t = bw.text;
  t = limitRepeatChars(t, s.maxRepeatChars);
  t = limitRepeatWords(t, s.maxRepeatWords);
  t = stripJunk(t);
  t = truncate(t, s.maxLength);
  // осталось ли что-то произносимое (буквы или цифры)
  if (!/[\p{L}\p{N}]/u.test(t)) return { text: '', blocked: true, reason: 'пустое сообщение' };
  return { text: t, blocked: false };
}

module.exports = {
  removeEmotes, removeCheermotes, replaceLinks, limitRepeatChars, limitRepeatWords,
  applyBannedWords, stripJunk, truncate, cleanMessage,
};
