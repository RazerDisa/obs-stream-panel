'use strict';
// Плеер: добавьте эту страницу в OBS как «Браузер» (Browser Source).
// Включите «Управлять аудио через OBS», чтобы звук шёл отдельной дорожкой.
(() => {
  const params = new URLSearchParams(location.search);
  const hideStatus = params.has('clean'); // ?clean — не показывать служебную плашку
  const subEl = document.getElementById('sub');
  const statusEl = document.getElementById('status');
  const unlockEl = document.getElementById('unlock');
  const alertEl = document.getElementById('alert');
  const alertMediaEl = alertEl.querySelector('.media');
  const alertTextEl = alertEl.querySelector('.text');

  let settings = { volume: 80, chime: true, alertChime: true, showSubtitles: false, maxDuration: 30 };
  let ws = null;
  let current = null; // { id, stop() }
  let audioCtx = null;

  function setStatus(text, ok) {
    statusEl.textContent = 'TTS: ' + text;
    statusEl.style.display = hideStatus || ok ? 'none' : 'block';
  }

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?role=player`);
    ws.onopen = () => { setStatus('подключено', true); reportVoices(); };
    ws.onclose = () => { setStatus('нет связи с сервером, переподключение…', false); stopCurrent(); setTimeout(connect, 2000); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'settings') applySettings(m.settings);
      else if (m.type === 'play') play(m);
      else if (m.type === 'stop') { if (current && current.id === m.id) stopCurrent(); }
    };
  }

  const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

  function applySettings(s) {
    settings = { ...settings, ...s };
    if (current && current.setVolume) current.setVolume(settings.volume / 100);
    if (!settings.showSubtitles) subEl.classList.remove('show');
  }

  function showSub(name, text, alert) {
    if (!settings.showSubtitles) return;
    subEl.innerHTML = '';
    subEl.classList.toggle('alert', Boolean(alert));
    if (alert) { subEl.append(document.createTextNode((alert === 'raid' ? '🚀 ' : '💜 ') + text)); subEl.classList.add('show'); return; }
    const b = document.createElement('b'); b.textContent = name + ': ';
    subEl.append(b, document.createTextNode(text));
    subEl.classList.add('show');
  }
  const hideSub = () => subEl.classList.remove('show');

  // короткий «дзынь» перед сообщением; для подписок/рейдов — фанфара
  function chime(alert) {
    if (alert && settings.alertChime) return fanfare();
    if (!settings.chime) return Promise.resolve();
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const t = audioCtx.currentTime;
      const vol = Math.max(0.0001, 0.25 * settings.volume / 100);
      [[880, 0], [1320, 0.12]].forEach(([f, d]) => {
        const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + d);
        g.gain.exponentialRampToValueAtTime(vol, t + d + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.25);
        o.connect(g).connect(audioCtx.destination);
        o.start(t + d); o.stop(t + d + 0.3);
      });
    } catch (_) {}
    return new Promise((r) => setTimeout(r, 450));
  }

  function fanfare() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const t = audioCtx.currentTime;
      const vol = Math.max(0.0001, 0.22 * settings.volume / 100);
      // до-ми-соль-до
      [[523.25, 0], [659.25, 0.13], [783.99, 0.26], [1046.5, 0.39]].forEach(([f, d], i, arr) => {
        const len = i === arr.length - 1 ? 0.6 : 0.16;
        const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
        o.type = 'triangle'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + d);
        g.gain.exponentialRampToValueAtTime(vol, t + d + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + d + len);
        o.connect(g).connect(audioCtx.destination);
        o.start(t + d); o.stop(t + d + len + 0.05);
      });
    } catch (_) {}
    return new Promise((r) => setTimeout(r, 1100));
  }

  function stopCurrent() {
    if (current) { const c = current; current = null; c.stop(); }
    hideSub();
    hideAlert();
  }

  function hideAlert() {
    alertEl.classList.remove('show');
    for (const el of alertMediaEl.querySelectorAll('video,audio')) { el.pause(); el.removeAttribute('src'); el.load(); }
    alertMediaEl.innerHTML = '';
  }

  // запустить медиа (видео/аудио), при блокировке автозапуска — попросить клик
  function startMedia(el, onFail) {
    el.play().catch((e) => {
      if (e.name === 'NotAllowedError') askUnlock(() => el.play().catch(() => onFail('браузер блокирует звук')));
      else onFail(e.message);
    });
  }

  /**
   * Уведомление со своим видео/картинкой/звуком.
   * Возвращает { mediaDone, audibleDone, stop, setVolume }:
   *  audibleDone — когда закончился звук (видео или отдельный звук), mediaDone — когда пора убирать карточку.
   */
  function showAlertCard(m) {
    const a = m.alertMedia;
    hideAlert();
    alertEl.className = 'pos-' + (a.position || 'center');
    alertTextEl.innerHTML = '';
    if (a.title) { const t = document.createElement('span'); t.className = 'title'; t.textContent = a.title; alertTextEl.append(t); }
    if (m.text) alertTextEl.append(document.createTextNode(m.text));
    const players = [];
    const vol = () => Math.min(1, (a.volume / 100) * (settings.volume / 100));
    const waits = [];
    const audible = [];
    const err = (msg) => send({ type: 'error', message: 'уведомление: ' + msg });
    const ended = (el) => new Promise((r) => { el.onended = r; el.onerror = () => { err('файл не воспроизводится'); r(); }; });

    if (a.media && a.mediaKind === 'video') {
      const v = document.createElement('video');
      v.src = a.media; v.playsInline = true; v.volume = vol();
      alertMediaEl.append(v); players.push(v);
      const p = ended(v); waits.push(p); audible.push(p);
      startMedia(v, err);
    } else if (a.media && a.mediaKind === 'audio') {
      const au = new Audio(a.media); au.volume = vol(); players.push(au);
      const p = ended(au); waits.push(p); audible.push(p);
      startMedia(au, err);
    } else if (a.media) {
      const img = document.createElement('img'); img.src = a.media; alertMediaEl.append(img);
    }
    if (a.sound) {
      const au = new Audio(a.sound); au.volume = vol(); players.push(au);
      const p = ended(au); waits.push(p); audible.push(p);
      startMedia(au, err);
    }
    // картинка/текст держатся не меньше заданного времени
    waits.push(new Promise((r) => setTimeout(r, (a.duration || 8) * 1000)));
    requestAnimationFrame(() => alertEl.classList.add('show'));
    return {
      audibleDone: Promise.all(audible),
      mediaDone: Promise.all(waits),
      setVolume: () => players.forEach((p) => { p.volume = vol(); }),
      stop: hideAlert,
    };
  }

  async function play(m) {
    stopCurrent();
    let done = false;
    let card = null;
    const finish = (err) => {
      if (done) return; done = true;
      clearTimeout(limitTimer);
      if (err) send({ type: 'error', message: err });
      if (current && current.id === m.id) current = null;
      hideSub();
      if (card) card.stop();
      send({ type: 'ended', id: m.id });
    };
    const limitTimer = setTimeout(() => { if (current && current.id === m.id) current.stop(); finish(); }, (m.maxDuration || settings.maxDuration) * 1000 + 1000);
    current = { id: m.id, stop: () => finish() };

    // обычное сообщение или уведомление без своих файлов
    if (!m.alertMedia || (!m.alertMedia.media && !m.alertMedia.sound)) {
      if (m.alertMedia ? m.alertMedia.chime : true) await chime(m.alert);
      if (done) return;
      showSub(m.displayName, m.text, m.alert);
      if (m.noSpeech) { setTimeout(() => finish(), ((m.alertMedia && m.alertMedia.duration) || 5) * 1000); return; }
      return speak(m, () => finish(), (e) => finish(e));
    }

    // уведомление со своим видео / картинкой / звуком
    card = showAlertCard(m);
    current.setVolume = () => card.setVolume();
    if (m.noSpeech) { await card.mediaDone; return finish(); }
    if (m.alertMedia.speakMode !== 'together') await card.audibleDone; // сначала видео/звук, потом голос
    if (done) return;
    let speechDone;
    const speechP = new Promise((r) => { speechDone = r; });
    speak(m, () => speechDone(), (e) => { send({ type: 'error', message: e }); speechDone(); });
    await Promise.all([speechP, card.mediaDone]);
    finish();
  }

  /** Озвучить текст сообщения: готовый файл с сервера или голос браузера */
  async function speak(m, onDone, onError) {
    const c = current;
    if (!c || c.id !== m.id) return;
    if (!m.audioUrl) return speakBrowser(m, onDone, onError);
    const audio = new Audio(m.audioUrl);
    let fx = null;
    if (m.effect && m.effect !== 'none') {
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        fx = TTSEffects.attach(audioCtx, audio, m.effect, settings.volume / 100);
        if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
      } catch (e) { fx = null; send({ type: 'error', message: 'эффект не применился: ' + e.message }); }
    }
    if (!fx) audio.volume = settings.volume / 100;
    const prevSetVolume = c.setVolume;
    c.setVolume = (v) => { if (prevSetVolume) prevSetVolume(v); if (fx) fx.setVolume(v); else audio.volume = v; };
    const cleanup = () => { audio.pause(); audio.removeAttribute('src'); if (fx) fx.stop(); };
    const prevStop = c.stop;
    c.stop = () => { cleanup(); prevStop(); };
    // эхо и реверберация «звенят» после конца речи — даём им дозвучать
    audio.onended = () => setTimeout(() => { if (fx) fx.stop(); onDone(); }, fx ? fx.tail * 1000 : 0);
    audio.onerror = () => { cleanup(); onError('не удалось воспроизвести аудио'); };
    try {
      await audio.play();
      if (fx && audioCtx.state !== 'running') askUnlock(() => audioCtx.resume());
    } catch (e) {
      if (e.name === 'NotAllowedError') askUnlock(() => { audioCtx && audioCtx.resume(); audio.play().catch(() => onError('браузер блокирует звук')); });
      else onError(e.message);
    }
  }

  function speakBrowser(m, onDone, onError) {
    const b = m.browser || {};
    const segments = b.segments && b.segments.length ? b.segments : [{ lang: 'ru', voice: '', text: m.speech }];
    // громкость Web Speech нельзя поменять на лету — применится к следующему сообщению
    const stop = TTSSpeech.speak(segments, { rate: b.rate, pitch: b.pitch, volume: settings.volume / 100 },
      () => onDone(), (err) => onError(err));
    // речь могла закончиться с ошибкой сразу (нет голосов) — тогда сообщение уже снято
    if (!current || current.id !== m.id) { if (stop) stop(); return; }
    const prevStop = current.stop;
    current.stop = () => { stop(); prevStop(); };
  }

  function askUnlock(cb) {
    unlockEl.style.display = 'flex';
    unlockEl.onclick = () => { unlockEl.style.display = 'none'; audioCtx && audioCtx.resume(); cb(); };
  }

  function reportVoices() {
    if (!('speechSynthesis' in window)) return;
    const list = speechSynthesis.getVoices().map((v) => ({ name: v.name, lang: v.lang }));
    if (list.length) send({ type: 'browserVoices', voices: list });
  }
  if ('speechSynthesis' in window) {
    speechSynthesis.getVoices();
    speechSynthesis.addEventListener('voiceschanged', reportVoices);
  }
  connect();
})();
