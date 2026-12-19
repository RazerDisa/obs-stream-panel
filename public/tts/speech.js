'use strict';
// Чтение голосами браузера (Web Speech API): каждый кусок текста — голосом своего языка.
window.TTSSpeech = (() => {
  function pickVoice(name, lang) {
    const voices = speechSynthesis.getVoices();
    const wanted = lang === 'en' ? /^en/i : /^ru/i;
    const byName = name && voices.find((v) => v.name === name);
    if (byName) return byName;
    // предпочитаем «естественные»/онлайн-голоса, если они есть
    const same = voices.filter((v) => wanted.test(v.lang));
    return same.find((v) => /natural|online|google/i.test(v.name)) || same[0] || null;
  }

  /**
   * @param segments [{lang, voice, text}]
   * @returns {() => void} функция остановки
   */
  function speak(segments, { rate = 0, pitch = 0, volume = 1 } = {}, onEnd, onError) {
    if (!('speechSynthesis' in window)) { onError('Web Speech API недоступен в этом браузере'); return () => {}; }
    let stopped = false;
    let i = 0;
    const next = () => {
      if (stopped) return;
      if (i >= segments.length) { onEnd(); return; }
      const sg = segments[i++];
      const u = new SpeechSynthesisUtterance(sg.text);
      const v = pickVoice(sg.voice, sg.lang);
      if (v) { u.voice = v; u.lang = v.lang; } else u.lang = sg.lang === 'en' ? 'en-US' : 'ru-RU';
      u.volume = volume;
      u.rate = Math.min(3, Math.max(0.3, 1 + rate / 100));
      u.pitch = Math.min(2, Math.max(0, 1 + pitch / 60));
      u.onend = next;
      u.onerror = (e) => {
        if (stopped || e.error === 'interrupted' || e.error === 'canceled') return;
        stopped = true;
        onError('ошибка синтеза браузера: ' + e.error);
      };
      speechSynthesis.speak(u);
    };
    next();
    return () => { stopped = true; speechSynthesis.cancel(); };
  }

  return { speak, pickVoice };
})();
