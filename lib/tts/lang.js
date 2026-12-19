'use strict';
// Разбивка текста на русские и английские куски, чтобы каждый читался голосом своего языка.
// «Нейтральные» слова (числа, знаки, смайлики) прилипают к соседнему куску.

const CYR = /\p{Script=Cyrillic}/u;
const LAT = /\p{Script=Latin}/u;

// Латинские буквы, которые выглядят как русские (и наоборот) — чинят «пpивет» с латинской p
const LAT_TO_CYR = { a: 'а', e: 'е', o: 'о', p: 'р', c: 'с', x: 'х', y: 'у', k: 'к', m: 'м', t: 'т', h: 'н', b: 'в',
  A: 'А', E: 'Е', O: 'О', P: 'Р', C: 'С', X: 'Х', Y: 'У', K: 'К', M: 'М', T: 'Т', H: 'Н', B: 'В' };
const CYR_TO_LAT = Object.fromEntries(Object.entries(LAT_TO_CYR).map(([l, c]) => [c, l]));

function wordLang(word) {
  let ru = 0, en = 0;
  for (const ch of word) { if (CYR.test(ch)) ru++; else if (LAT.test(ch)) en++; }
  if (!ru && !en) return null;
  return ru >= en ? 'ru' : 'en';
}

/** Заменить буквы-«двойники» другого алфавита внутри слова */
function fixMixedWord(word, lang) {
  const map = lang === 'ru' ? LAT_TO_CYR : CYR_TO_LAT;
  const other = lang === 'ru' ? LAT : CYR;
  if (![...word].some((ch) => other.test(ch))) return word;
  return [...word].map((ch) => map[ch] || ch).join('');
}

/**
 * @returns {{lang: 'ru'|'en', text: string}[]}
 */
function splitByLanguage(text, { maxSegments = 12 } = {}) {
  const tokens = String(text).match(/\s+|\S+/g) || [];
  const segs = [];
  let pending = ''; // нейтральное начало (до первого слова с буквами)
  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) {
      if (segs.length) segs[segs.length - 1].text += ' '; else pending += ' ';
      continue;
    }
    const lang = wordLang(tok);
    if (!lang) {
      if (segs.length) segs[segs.length - 1].text += tok; else pending += tok;
      continue;
    }
    const word = fixMixedWord(tok, lang);
    const last = segs[segs.length - 1];
    if (last && last.lang === lang) last.text += word;
    else segs.push({ lang, text: pending + word });
    pending = '';
  }
  if (!segs.length) return pending.trim() ? [{ lang: 'ru', text: pending.trim() }] : [];
  if (pending) segs[segs.length - 1].text += pending;

  // слишком много переключений (спам «привет hello привет hello») — читаем всё основным языком
  if (segs.length > maxSegments) {
    const count = { ru: 0, en: 0 };
    for (const s of segs) count[s.lang] += s.text.length;
    const main = count.ru >= count.en ? 'ru' : 'en';
    return [{ lang: main, text: segs.map((s) => s.text).join('').trim() }];
  }
  return segs.map((s) => ({ lang: s.lang, text: s.text.trim() })).filter((s) => s.text);
}

module.exports = { splitByLanguage, wordLang, fixMixedWord };
