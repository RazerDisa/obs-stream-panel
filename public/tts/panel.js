'use strict';
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const h = (tag, attrs = {}, ...children) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  };

  let ws;
  // Вход — общий с панелью: пароль панели (или ключ окна приложения) → ключ сессии для запросов.
  let session = '';
  const APP = window.streamPanelApp || null;
  const withS = (u) => (session ? u + (u.includes('?') ? '&' : '?') + 's=' + session : u);
  const apiFetch = (u, o = {}) => fetch(withS(u), { ...o, headers: { ...(o.headers || {}), ...(session ? { 'X-Session': session } : {}) } });
  // Окно с полем ввода (prompt не работает в приложении для Windows)
  function ask(title, value = '', type = 'text') {
    const dlg = $('#askDlg');
    $('#askTitle').textContent = title;
    const input = $('#askInput');
    input.type = type;
    input.value = value;
    dlg.returnValue = '';
    dlg.showModal();
    input.select();
    return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? input.value : null), { once: true }));
  }
  async function login(failed) {
    const pw = await ask(failed ? 'Неверный пароль. Пароль панели:' : 'Пароль панели', '', 'password');
    if (pw == null) { location.href = '/'; return; }
    localStorage.setItem('panelPassword', pw);
    ws.send(JSON.stringify({ type: 'auth', password: pw }));
  }
  let S = {};          // настройки
  let state = {};      // очередь/история/статусы
  let logs = [];
  let voicesDraft = null;
  let EFFECTS = {};
  let browserVoices = [];
  let previewCtx = null;
  let piperState = { status: { installed: false, voices: [], recommended: [] }, task: null };
  let piperCatalogList = null;

  // ---------------- Схема вкладки «Настройки» ----------------
  const SCHEMA = [
    { title: 'Подключение к Twitch', fields: [
      { key: 'channel', label: 'Канал', type: 'text', desc: 'Пусто — канал, которым вы вошли в Twitch в панели. Укажите логин, чтобы озвучивать другой канал.' },
      { key: 'botUsername', label: 'Логин бота', type: 'text', desc: 'Необязательно. Нужен, чтобы отвечать в чат на команды.' },
      { key: 'botToken', label: 'OAuth-токен бота', type: 'password', desc: 'Необязательно. Формат oauth:xxxx. Хранится только на этом компьютере.' },
      { key: 'replyInChat', label: 'Отвечать в чат', type: 'bool', desc: 'Ответы на !голос, !голоса и команды модераторов. Без бота отвечает аккаунт, которым вы вошли в панели.' },
    ] },
    { title: 'Голоса Microsoft Azure', fields: [
      { key: 'azureKey', label: 'Ключ Azure Speech', type: 'password', placeholder: 'ключ из портала Azure', desc: 'Официальные голоса Microsoft (Светлана, Дарья, Дмитрий…) — стабильнее бесплатного Edge. Бесплатно 500 000 символов в месяц. Как получить ключ — в «Справке». Хранится только на этом компьютере.' },
      { key: 'azureRegion', label: 'Регион', type: 'text', desc: 'Как в портале Azure, например westeurope, northeurope, eastus.' },
    ] },
    { title: 'Как запускается озвучка', fields: [
      { key: 'prefixEnabled', label: 'Озвучивать по префиксу', type: 'bool' },
      { key: 'prefix', label: 'Префикс', type: 'text', desc: 'Сообщение «!!! текст» будет озвучено.' },
      { key: 'rewardId', label: 'ID награды «озвучить текст»', type: 'text', desc: 'Сообщения с этой наградой (требующей текст) озвучиваются целиком, как обычные. Активируйте награду в чате — её ID появится в журнале событий. Награды с видео и звуком — на вкладке «Награды».' },
      { key: 'minBits', label: 'Озвучивать битсы от', type: 'number', desc: '0 — выключено. Сообщения с битсами от N озвучиваются без префикса.' },
      { key: 'paidBypassAccess', label: 'Платные — без ограничений', type: 'bool', desc: 'Награды и битсы игнорируют уровень доступа, кулдаун и лимит очереди.' },
    ] },
    { title: 'Доступ и лимиты', fields: [
      { key: 'accessLevel', label: 'Кто может озвучивать', type: 'select', options: [['everyone', 'Все'], ['followers', 'Фолловеры и выше'], ['subscribers', 'Подписчики и выше'], ['vip', 'VIP и выше'], ['moderators', 'Только модераторы']] },
      { key: 'followMinutes', label: 'Фолловит не меньше, мин', type: 'number', desc: 'Для уровня «Фолловеры и выше»: защита от «зафолловил ради озвучки» и ботов. 0 — сразу после фоллова. Подписчики, VIP и модераторы проходят всегда.' },
      { key: 'userCooldown', label: 'Кулдаун зрителя, с', type: 'number' },
      { key: 'modsBypassCooldown', label: 'Модераторы без кулдауна', type: 'bool' },
      { key: 'globalCooldown', label: 'Пауза между сообщениями, с', type: 'number' },
      { key: 'maxQueue', label: 'Макс. длина очереди', type: 'number' },
      { key: 'maxLength', label: 'Макс. длина текста', type: 'number', desc: 'Длиннее — обрезается по слову.' },
      { key: 'maxDuration', label: 'Макс. длительность, с', type: 'number', desc: 'Слишком длинное сообщение будет оборвано.' },
      { key: 'delaySeconds', label: 'Задержка перед озвучкой, с', type: 'number', desc: 'Модераторы успеют удалить плохое сообщение — оно не прозвучит.' },
      { key: 'syncModeration', label: 'Синхронизация с модерацией', type: 'bool', desc: 'Удалённые сообщения, таймауты и баны убираются из очереди (и прерываются).' },
    ] },
    { title: 'Не перебивать стримера', fields: [
      { key: 'waitSilence', label: 'Ждать, пока стример замолчит', type: 'bool', desc: 'Озвучка не начинается, пока вы говорите. Уровень микрофона берётся из OBS — панель должна быть подключена к OBS.' },
      { key: 'silenceSeconds', label: 'Пауза в речи, с', type: 'number', desc: 'Сколько секунд нужно молчать, чтобы началось следующее сообщение.' },
      { key: 'silenceMic', label: 'Микрофон в OBS', type: 'mic', desc: 'Источник звука с вашим голосом.' },
      { key: 'silenceDb', label: 'Порог голоса, дБ', type: 'number', desc: 'Громче — считается, что вы говорите. Если озвучка долго не начинается из-за фонового шума — поставьте выше (например, −30). Если начинается поверх тихой речи — ниже (например, −50).' },
    ] },
    { title: 'Чтение', fields: [
      { key: 'defaultVoice', label: 'Голос по умолчанию', type: 'voice' },
      { key: 'edgeFallback', label: 'Если Edge не отвечает', type: 'select', options: [['auto', 'Azure (если есть ключ), иначе Google'], ['google', 'Голос Google'], ['azure', 'Голос Azure (нужен ключ)'], ['none', 'Голос браузера']], desc: 'Edge — бесплатный сервис Microsoft, и он иногда обрывает соединение. Панель повторяет запрос, а если не помогло — читает сообщение этим движком.' },
      { key: 'detectLanguage', label: 'Русский + английский', type: 'bool', desc: 'Английские слова читаются английским голосом, русские — русским. Настраивается во вкладке «Голоса».' },
      { key: 'readUsername', label: 'Читать ник', type: 'bool' },
      { key: 'usernameTemplate', label: 'Шаблон', type: 'text', desc: '{user} — ник, {text} — сообщение.' },
      { key: 'chime', label: 'Звук перед сообщением', type: 'bool', desc: 'Короткий сигнал перед каждым сообщением. По умолчанию выключен.' },
      { key: 'showSubtitles', label: 'Текст сообщения на экране', type: 'bool', desc: 'Показывать в плеере OBS ник и текст, пока сообщение озвучивается.' },
    ] },
    { title: 'Фильтры', fields: [
      { key: 'removeEmotes', label: 'Убирать смайлы Twitch', type: 'bool' },
      { key: 'removeLinks', label: 'Убирать ссылки', type: 'bool' },
      { key: 'linkReplacement', label: 'Ссылку заменить на', type: 'text' },
      { key: 'maxRepeatChars', label: 'Повтор символов, макс.', type: 'number', desc: '«аааааа» → «ааа». 0 — не ограничивать.' },
      { key: 'maxRepeatWords', label: 'Повтор слов подряд, макс.', type: 'number' },
      { key: 'bannedWords', label: 'Запрещённые слова', type: 'list', desc: 'По одному на строку. Срабатывает и на часть слова.' },
      { key: 'bannedWordsAction', label: 'Если найдено', type: 'select', options: [['replace', 'Заменить слово'], ['block', 'Не озвучивать сообщение']] },
      { key: 'bannedWordReplacement', label: 'Замена', type: 'text' },
      { key: 'bannedUsers', label: 'Заблокированные зрители', type: 'list', desc: 'Логины по одному на строку (боты уже добавлены).' },
    ] },
    { title: 'Команды', fields: [
      { key: 'allowViewerVoice', label: 'Зрители выбирают голос', type: 'bool' },
      { key: 'allowInlineVoice', label: 'Голос на одно сообщение', type: 'bool', desc: '«!!! [бурундук] текст»' },
      { key: 'allowEffects', label: 'Эффекты к голосам', type: 'bool', desc: '«!голос дмитрий+эхо», «!!! [эмма+рация] текст»' },
      { key: 'voiceCommand', label: 'Команда выбора голоса', type: 'text' },
      { key: 'voicesCommand', label: 'Команда списка голосов', type: 'text' },
      { key: 'modCommand', label: 'Команда модераторов', type: 'text' },
    ] },
  ];

  // ---------------- WebSocket ----------------
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?role=tts`);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'authRequired') {
        const saved = localStorage.getItem('panelPassword');
        if (APP?.token) ws.send(JSON.stringify({ type: 'auth', token: APP.token }));
        else if (saved) ws.send(JSON.stringify({ type: 'auth', password: saved }));
        else login(false);
        return;
      }
      if (m.type === 'authFailed') { localStorage.removeItem('panelPassword'); login(true); return; }
      if (m.type === 'authOk') { session = m.session || ''; return; }
      if (m.type === 'init') {
        S = m.settings; state = m.state; logs = m.logs; EFFECTS = m.effects || {}; setBrowserVoices(m.browserVoices || []);
        buildSettings(); renderAll(); renderLog(); voicesDraft = null; renderVoices();
        send({ type: 'piperStatus' });
      } else if (m.type === 'settings') {
        S = m.settings; syncControls(); renderMiniBar(); renderVoiceSelects(); renderUserVoices(); renderHelp(); renderPiper();
        if (!voicesDraft) renderVoices();
      } else if (m.type === 'state') { state = m.state; renderState(); }
      else if (m.type === 'log') { logs.push(m.entry); if (logs.length > 200) logs.shift(); appendLog(m.entry); }
      else if (m.type === 'toast') toast(m.text);
      else if (m.type === 'browserVoices') setBrowserVoices(m.voices);
      else if (m.type === 'piper') { piperState = m; renderPiper(); }
      if (window.KRAlerts) window.KRAlerts.onMessage(m, S);
      (window.KRHooks || []).forEach((f) => f(m, S));
    };
    ws.onclose = () => {
      $('#chatBadge').className = 'badge bad'; $('#chatBadge').textContent = 'Сервер недоступен';
      setTimeout(connect, 2000);
    };
  }
  const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));
  const update = (patch) => send({ type: 'update', patch });

  function toast(text) {
    const t = $('#toast'); t.textContent = text; t.classList.add('show');
    clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2500);
  }

  // ---------------- Вкладки ----------------
  $$('nav button').forEach((b) => b.addEventListener('click', () => {
    $$('nav button').forEach((x) => x.classList.toggle('active', x === b));
    $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
    try { localStorage.setItem('kr-tab', b.dataset.tab); } catch (_) {}
    if (isPhone()) window.scrollTo(0, 0);
  }));
  const isPhone = () => window.matchMedia('(max-width: 700px)').matches;
  // открываем вкладку, на которой остановились (удобно на телефоне)
  try {
    const last = localStorage.getItem('kr-tab');
    const btn = last && $$('nav button').find((b) => b.dataset.tab === last);
    if (btn && last !== 'main') btn.click();
  } catch (_) {}

  // ---------------- Мини-пульт (телефон) ----------------
  $('#mbSkip').onclick = () => send({ type: 'skip' });
  $('#mbPause').onclick = () => update({ paused: !S.paused });
  $('#mbQueue').onclick = () => { $$('nav button').find((b) => b.dataset.tab === 'main').click(); setTimeout(() => $('#queue').scrollIntoView({ behavior: 'smooth', block: 'center' }), 50); };
  function renderMiniBar() {
    const c = state.current;
    $('#mbNow .who').textContent = c ? c.displayName + ': ' : '';
    $('#mbNow .txt').textContent = c ? c.text : S.paused ? 'Пауза' : !state.players ? 'Плеер не подключён' : 'Тишина';
    $('#mbNow').classList.toggle('idle', !c);
    $('#mbPause').textContent = S.paused ? '▶' : '⏸';
    $('#mbPause').classList.toggle('on', !!S.paused);
    $('#mbPause').title = S.paused ? 'Продолжить' : 'Пауза';
    const n = (state.queue && state.queue.length) || 0;
    $('#mbQueue').textContent = n;
    $('#mbQueue').title = 'В очереди: ' + n;
    $('#mbSkip').disabled = !c;
  }

  $('#testH2').addEventListener('click', () => { if (isPhone()) $('#testH2').classList.toggle('shut'); });
  if (isPhone()) $('#testH2').classList.add('shut');

  // карточки настроек на телефоне сворачиваются по заголовку
  function makeCollapsible(root) {
    $$('.card > h2', root).forEach((h2) => {
      if (h2._coll) return; h2._coll = true;
      h2.classList.add('collapsible');
      h2.addEventListener('click', () => { if (isPhone()) h2.parentElement.classList.toggle('collapsed'); });
      if (isPhone()) h2.parentElement.classList.add('collapsed');
    });
  }

  // ---------------- Пульт ----------------
  $$('#tab-main [data-key]').forEach((el) => {
    const key = el.dataset.key;
    if (el.type === 'checkbox') el.addEventListener('change', () => update({ [key]: el.checked }));
    else {
      el.addEventListener('input', () => { S[key] = Number(el.value); syncSliderLabels(); });
      el.addEventListener('change', () => update({ [key]: Number(el.value) }));
      // громкость применяется сразу, без ожидания отпускания ползунка
      if (key === 'volume') el.addEventListener('input', throttle(() => update({ volume: Number(el.value) }), 120));
    }
  });
  $('#skipBtn').onclick = () => send({ type: 'skip' });
  $('#clearBtn').onclick = () => confirm('Очистить очередь?') && send({ type: 'clear' });
  const testVoiceId = () => {
    const v = $('#testVoice').value, fx = $('#testEffect').value;
    if (!fx) return v;
    return (v || S.defaultVoice) + '+' + EFFECTS[fx].names[0];
  };
  $('#testBtn').onclick = () => send({ type: 'test', text: $('#testText').value, voiceId: testVoiceId() });
  $('#testText').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#testBtn').click(); });
  $('#previewBtn').onclick = () => preview(testVoiceId(), $('#testText').value);
  $('#resetBtn').onclick = () => confirm('Сбросить все настройки (кроме канала и токена)?') && send({ type: 'reset' });

  function throttle(fn, ms) { let t = 0, timer; return () => { const now = Date.now(); clearTimeout(timer); if (now - t > ms) { t = now; fn(); } else timer = setTimeout(fn, ms); }; }

  async function preview(voice, text) {
    try {
      const r = await apiFetch(`/api/tts/preview?voice=${encodeURIComponent(voice || '')}&text=${encodeURIComponent(text || '')}`).then((x) => x.json());
      if (r.error) return toast('Ошибка: ' + r.error);
      if (r.audioUrl) {
        const a = new Audio(withS(r.audioUrl));
        let fx = null;
        if (r.effect && r.effect !== 'none') {
          previewCtx = previewCtx || new AudioContext();
          previewCtx.resume();
          fx = TTSEffects.attach(previewCtx, a, r.effect, S.volume / 100);
        }
        if (!fx) a.volume = S.volume / 100;
        a.onended = () => fx && setTimeout(fx.stop, fx.tail * 1000);
        a.play();
      }
      else if (r.browser) {
        TTSSpeech.speak(r.browser.segments, { rate: r.browser.rate, pitch: r.browser.pitch, volume: S.volume / 100 }, () => {}, (e) => toast(e));
      }
    } catch (e) { toast('Ошибка: ' + e.message); }
  }

  function syncSliderLabels() {
    $('#volumeVal').textContent = S.volume + '%';
    $('#rateVal').textContent = (S.rate > 0 ? '+' : '') + S.rate + '%';
    $('#pitchVal').textContent = (S.pitch > 0 ? '+' : '') + S.pitch + ' Гц';
  }

  function syncControls() {
    $$('#tab-main [data-key]').forEach((el) => {
      const v = S[el.dataset.key];
      if (el.type === 'checkbox') el.checked = !!v;
      else if (document.activeElement !== el) el.value = v;
    });
    syncSliderLabels();
    $$('#settingsForm [data-key]').forEach((el) => {
      if (document.activeElement === el) return;
      const key = el.dataset.key; const v = S[key];
      if (el.type === 'checkbox') el.checked = !!v;
      else if (el.tagName === 'TEXTAREA') el.value = (v || []).join('\n');
      else if (el.type === 'password') el.placeholder = S[key + 'Set'] ? '•••••••• (сохранён)' : (el.dataset.ph || '');
      else el.value = v ?? '';
    });
    $$('.micSelect').forEach((sel) => { sel.dataset.k = ''; });
    fillMicSelect();
  }

  // ---------------- Настройки ----------------
  function buildSettings() {
    const form = $('#settingsForm');
    form.innerHTML = '';
    for (const group of SCHEMA) {
      const card = h('div', { class: 'card' }, h('h2', {}, group.title));
      for (const f of group.fields) {
        let input;
        const id = 'f_' + f.key;
        if (f.type === 'bool') {
          input = h('label', { class: 'switch' }, h('input', { type: 'checkbox', id, 'data-key': f.key, onchange: (e) => update({ [f.key]: e.target.checked }) }), h('span'));
        } else if (f.type === 'select' || f.type === 'voice') {
          input = h('select', { id, 'data-key': f.key, class: f.type === 'voice' ? 'voiceSelect' : '', 'data-with-default': f.withDefault ? '1' : null, onchange: (e) => update({ [f.key]: e.target.value }) },
            (f.options || []).map(([v, l]) => h('option', { value: v }, l)));
        } else if (f.type === 'mic') {
          input = h('select', { id, 'data-key': f.key, class: 'micSelect', onchange: (e) => update({ [f.key]: e.target.value }) });
        } else if (f.type === 'list') {
          input = h('textarea', { id, rows: 4, 'data-key': f.key, onchange: (e) => update({ [f.key]: e.target.value.split(/[\n,]/).map((x) => x.trim()).filter(Boolean) }) });
        } else {
          input = h('input', { id, type: f.type === 'number' ? 'number' : f.type === 'password' ? 'password' : 'text', 'data-key': f.key,
            'data-ph': f.type === 'password' ? (f.placeholder || 'oauth:...') : null,
            onchange: (e) => {
              if (f.type === 'password' && !e.target.value) return;
              update({ [f.key]: f.type === 'number' ? Number(e.target.value) : e.target.value });
              if (f.type === 'password') e.target.value = '';
            } });
        }
        card.append(h('div', { class: 'field' }, h('label', { for: id }, f.label), input, f.desc ? h('div', { class: 'desc' }, f.desc) : null));
      }
      if (group.title === 'Голоса Microsoft Azure') {
        const out = h('span', { class: 'desc' });
        card.append(h('div', { class: 'row' }, h('button', { type: 'button', onclick: async () => {
          out.textContent = 'Проверяю…';
          try {
            const r = await apiFetch('/api/tts/azure-voices').then((x) => x.json());
            if (r.error) throw new Error(r.error);
            const ru = r.filter((v) => /^ru-/i.test(v.name)).map((v) => v.name.replace(/^ru-RU-|Neural$/g, ''));
            out.textContent = `Ключ работает: ${r.length} голосов${ru.length ? `, русские: ${ru.join(', ')}` : ''}. На вкладке «Голоса» выберите движок azure.`;
          } catch (e) { out.textContent = 'Не работает: ' + e.message; }
        } }, 'Проверить ключ'), out));
      }
      if (group.title === 'Подключение к Twitch') card.append(h('div', { class: 'row' }, h('button', { onclick: () => send({ type: 'reconnect' }) }, 'Переподключиться')));
      form.append(card);
    }
    renderVoiceSelects();
    syncControls();
    makeCollapsible(form);
  }

  function renderVoiceSelects() {
    const enabled = (S.voices || []).filter((v) => v.enabled);
    const fill = (sel, withDefault) => {
      const cur = sel.value;
      sel.innerHTML = '';
      if (withDefault) sel.append(h('option', { value: '' }, 'голос по умолчанию'));
      for (const v of enabled) sel.append(h('option', { value: v.id }, v.id));
      sel.value = sel.dataset.key ? (S[sel.dataset.key] || '') : cur;
    };
    fill($('#testVoice'), true);
    const te = $('#testEffect'); const cur = te.value; te.innerHTML = '';
    te.append(h('option', { value: '' }, 'эффект голоса'));
    for (const [k, e] of Object.entries(EFFECTS)) if (k !== 'none') te.append(h('option', { value: k }, e.title));
    te.value = cur;
    $$('.voiceSelect').forEach((s) => fill(s, s.dataset.withDefault === '1'));
  }

  // ---------------- Очередь/история ----------------
  function renderAll() { syncControls(); renderState(); renderUserVoices(); renderHelp(); }

  const srcTag = (src) => ({ reward: h('span', { class: 'tag reward' }, 'баллы'), bits: h('span', { class: 'tag bits' }, 'битсы'), test: h('span', { class: 'tag' }, 'тест'), sub: h('span', { class: 'tag reward' }, 'подписка'), resub: h('span', { class: 'tag reward' }, 'подписка'), subgift: h('span', { class: 'tag reward' }, 'подарок'), submysterygift: h('span', { class: 'tag reward' }, 'подарки'), follow: h('span', { class: 'tag reward' }, 'фоллов'), cheer: h('span', { class: 'tag bits' }, 'битсы'), raid: h('span', { class: 'tag bits' }, 'рейд'), replay: h('span', { class: 'tag' }, 'повтор') }[src] || null);
  const time = (t) => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  function fillMicSelect() {
    const m = state.mic || {};
    const want = S.silenceMic || '';
    const names = [...new Set([...(m.inputs || []), want].filter(Boolean))];
    const key = JSON.stringify([names, want, m.name]);
    $$('.micSelect').forEach((sel) => {
      if (sel.dataset.k === key || document.activeElement === sel) return;
      sel.dataset.k = key;
      sel.replaceChildren(h('option', { value: '' }, `Найти автоматически${!want && m.name ? ` (${m.name})` : ''}`),
        ...names.map((n) => h('option', { value: n }, n)));
      sel.value = want;
    });
  }

  function renderState() {
    renderMiniBar();
    fillMicSelect();
    const c = state.chat || {};
    const cb = $('#chatBadge');
    cb.className = 'badge ' + ({ connected: 'ok', connecting: 'mid', reconnecting: 'mid' }[c.status] || 'bad');
    cb.textContent = c.status === 'connected' ? `Чат: #${c.channel}${c.canSend ? ' (бот)' : ''}` : c.status === 'disconnected' ? (S.effectiveChannel ? 'Чат: отключено' : 'Чат: войдите в Twitch в панели') : 'Чат: подключение…';
    const pb = $('#playerBadge');
    pb.className = 'badge ' + (state.players === 1 ? 'ok' : state.players > 1 ? 'mid' : 'bad');
    pb.textContent = state.players ? `Плеер: ${state.players === 1 ? 'подключён' : state.players + ' шт. — звук продублируется!'}` : 'Плеер не открыт — добавьте его в OBS';

    const cur = $('#current');
    cur.innerHTML = '';
    if (state.current) {
      cur.classList.remove('empty');
      cur.append(...[h('span', { class: 'who' }, state.current.displayName), srcTag(state.current.source), h('span', { class: 'tag' }, state.current.voiceId), h('div', {}, state.current.text)].filter(Boolean));
    } else {
      cur.classList.add('empty');
      cur.textContent = S.paused ? 'Пауза' : !state.players ? 'Плеер не подключён — очередь ждёт'
        : state.mic?.waiting ? `🎙 Вы говорите — сообщение прозвучит после паузы ${S.silenceSeconds} с` : 'Тишина';
    }

    $('#queueCount').textContent = state.queue?.length ? `(${state.queue.length})` : '';
    const q = $('#queue'); q.innerHTML = '';
    if (!state.queue?.length) q.append(h('li', { class: 'empty' }, 'Пусто'));
    for (const it of state.queue || []) {
      const wait = it.readyAt > Date.now() ? ` · через ${Math.ceil((it.readyAt - Date.now()) / 1000)} с` : '';
      q.append(h('li', {},
        h('div', { class: 'body' }, h('span', { class: 'who' }, it.displayName), srcTag(it.source), h('span', { class: 'tag' }, it.voiceId), h('div', {}, it.text), h('div', { class: 'meta' }, time(it.createdAt) + wait)),
        h('div', { class: 'actions' },
          h('button', { class: 'small', title: 'Поднять в начало', onclick: () => send({ type: 'front', id: it.id }) }, '⬆'),
          it.login && it.login !== 'test' && !it.alert ? h('button', { class: 'small', title: 'Назначить голос этому зрителю', onclick: () => openAssign(it.login) }, '🎤') : null,
          h('button', { class: 'small', title: 'Удалить', onclick: () => send({ type: 'remove', id: it.id }) }, '✕'),
          it.login !== 'test' && !it.alert ? h('button', { class: 'small danger', title: 'Заблокировать зрителя', onclick: () => confirm(`Заблокировать ${it.login}?`) && send({ type: 'ban', login: it.login }) }, '⛔') : null)));
    }

    const hl = $('#history'); hl.innerHTML = '';
    if (!state.history?.length) hl.append(h('li', { class: 'empty' }, 'Пока ничего'));
    for (const it of state.history || []) {
      hl.append(h('li', {},
        h('div', { class: 'body' }, h('span', { class: 'who' }, it.displayName), srcTag(it.source), it.skipped ? h('span', { class: 'tag' }, 'пропущено') : null, h('div', {}, it.text), h('div', { class: 'meta' }, time(it.finishedAt))),
        h('div', { class: 'actions' },
          h('button', { class: 'small', title: 'Повторить', onclick: () => send({ type: 'replay', id: it.id }) }, '↻'),
          it.login && it.login !== 'test' && !it.alert ? h('button', { class: 'small', title: 'Назначить голос этому зрителю', onclick: () => openAssign(it.login) }, '🎤') : null,
          it.login !== 'test' && !it.alert ? h('button', { class: 'small danger', title: 'Заблокировать зрителя', onclick: () => confirm(`Заблокировать ${it.login}?`) && send({ type: 'ban', login: it.login }) }, '⛔') : null)));
    }
  }
  setInterval(() => { if (state.queue?.some((i) => i.readyAt > Date.now() - 1500)) renderState(); }, 1000);

  // ---------------- Журнал ----------------
  const logFilter = () => new Set($$('.logFilter').filter((c) => c.checked).map((c) => c.value));
  $$('.logFilter').forEach((c) => c.addEventListener('change', renderLog));
  function logItem(e) { return h('li', { class: e.type }, h('span', { class: 't' }, time(e.time)), e.text); }
  function renderLog() {
    const ul = $('#log'); ul.innerHTML = ''; const f = logFilter();
    for (const e of logs.slice().reverse()) if (f.has(e.type)) ul.append(logItem(e));
  }
  function appendLog(e) { if (logFilter().has(e.type)) $('#log').prepend(logItem(e)); const ul = $('#log'); while (ul.children.length > 200) ul.lastChild.remove(); }

  // ---------------- Голоса ----------------
  function renderVoices() {
    const body = $('#voicesBody'); body.innerHTML = '';
    const list = voicesDraft || S.voices || [];
    const cnt = $('#voicesCount'); if (cnt) cnt.textContent = list.length;
    list.forEach((v, i) => {
      const set = (k) => (e) => { ensureDraft(); voicesDraft[i][k] = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'number' ? Number(e.target.value) : e.target.value; };
      body.append(h('tr', {},
        h('td', {}, h('input', { type: 'checkbox', checked: v.enabled, onchange: set('enabled') })),
        h('td', {}, h('input', { type: 'text', value: v.id, oninput: set('id') })),
        h('td', {}, h('input', { type: 'text', value: (v.aliases || []).join(', '), oninput: (e) => { ensureDraft(); voicesDraft[i].aliases = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); } })),
        h('td', {}, (() => { const s = h('select', { onchange: (e) => { set('engine')(e); renderVoices(); } }, ['edge', 'azure', 'google', 'piper', 'browser'].map((x) => h('option', { value: x }, x))); s.value = v.engine; return s; })()),
        h('td', {}, h('input', { type: 'text', value: v.voice,
          list: { edge: 'edgeVoices', azure: 'edgeVoices', google: 'googleLangs', piper: 'piperVoices', browser: 'browserVoices' }[v.engine],
          placeholder: { edge: 'ru-RU-DmitryNeural', azure: 'ru-RU-SvetlanaNeural', google: 'ru', piper: 'ru_RU-dmitri-medium', browser: 'пусто = любой русский' }[v.engine], oninput: set('voice') }),
          v.engine === 'piper' ? h('input', { type: 'number', class: 'speaker', min: 0, value: v.speaker || 0, title: 'Номер диктора (для моделей с несколькими голосами)', oninput: set('speaker') }) : null),
        h('td', {}, h('input', { type: 'text', value: v.voiceEn || '',
          list: { edge: 'edgeVoices', azure: 'edgeVoices', google: 'googleLangs', piper: 'piperVoices', browser: 'browserVoices' }[v.engine],
          placeholder: v.engine === 'edge' && /Multilingual/i.test(v.voice) ? 'сам читает оба языка' : 'авто',
          title: 'Каким голосом читать английские слова. Пусто — подобрать автоматически', oninput: set('voiceEn') })),
        h('td', {}, h('input', { type: 'number', value: v.rate, step: 5, oninput: set('rate'), title: v.engine === 'google' ? 'Google: только «обычно» или «медленно» (≤ −30)' : '' })),
        h('td', {}, h('input', { type: 'number', value: v.pitch, step: 5, oninput: set('pitch'), disabled: v.engine === 'google' || v.engine === 'piper', title: ['google', 'piper'].includes(v.engine) ? 'Этот движок не меняет высоту' : '' })),
        h('td', {}, (() => { const s = h('select', { onchange: set('effect') }, Object.entries(EFFECTS).map(([k, e]) => h('option', { value: k }, e.title))); s.value = v.effect || 'none'; return s; })()),
        h('td', {},
          h('button', { class: 'small', title: 'Прослушать (сначала сохраните изменения)', onclick: () => preview(v.id, `Привет! Я голос ${v.id}. And I can speak English too!`) }, '🎧'),
          ' ',
          h('button', { class: 'small danger', title: 'Удалить', onclick: () => { ensureDraft(); voicesDraft.splice(i, 1); renderVoices(); } }, '✕'),
          ' ',
          h('button', { class: 'small vOpen', title: 'Настроить', onclick: (e) => { const tr = e.currentTarget.closest('tr'); tr.classList.toggle('open'); openVoices[tr.classList.contains('open') ? 'add' : 'delete'](i); } }, '⚙'))));
      if (openVoices.has(i)) body.lastChild.classList.add('open');
    });
    $('#voicesStatus').textContent = voicesDraft ? 'Есть несохранённые изменения' : '';
    // подписи колонок — для вида «карточками» на телефоне
    const heads = $$('.voices thead th').map((th) => th.textContent);
    $$('#voicesBody tr').forEach((tr) => [...tr.children].forEach((td, i) => td.setAttribute('data-label', heads[i] || '')));
  }
  const openVoices = new Set();
  function ensureDraft() { if (!voicesDraft) voicesDraft = JSON.parse(JSON.stringify(S.voices)); $('#voicesStatus').textContent = 'Есть несохранённые изменения'; }
  $('#addVoiceBtn').onclick = () => { ensureDraft(); voicesDraft.push({ id: 'новый', aliases: [], engine: 'edge', voice: 'ru-RU-DmitryNeural', voiceEn: '', rate: 0, pitch: 0, effect: 'none', enabled: true }); renderVoices(); };
  $('#addDefaultsBtn').onclick = () => {
    if (voicesDraft) return toast('Сначала сохраните или отмените изменения в таблице');
    send({ type: 'addDefaultVoices' });
  };
  function setBrowserVoices(list) {
    browserVoices = list || [];
    const dl = $('#browserVoices'); dl.innerHTML = '';
    for (const v of browserVoices) dl.append(h('option', { value: v.name }, v.lang));
  }
  $('#saveVoicesBtn').onclick = () => {
    if (!voicesDraft) return toast('Нет изменений');
    const ids = voicesDraft.map((v) => String(v.id).trim().toLowerCase());
    if (ids.some((x) => !x)) return toast('У каждого голоса должно быть имя');
    if (ids.some((x) => /[+\s\[\]]/.test(x))) return toast('В имени голоса не должно быть пробелов, «+» и скобок');
    if (new Set(ids).size !== ids.length) return toast('Имена голосов должны быть уникальными');
    update({ voices: voicesDraft }); voicesDraft = null; toast('Голоса сохранены');
  };
  $('#loadEdgeBtn').onclick = async () => {
    $('#voicesStatus').textContent = 'Загрузка…';
    try {
      const list = await apiFetch('/api/tts/edge-voices').then((r) => r.json());
      if (list.error) throw new Error(list.error);
      const dl = $('#edgeVoices'); dl.innerHTML = '';
      for (const v of list) dl.append(h('option', { value: v.name }, `${v.locale} · ${v.gender}`));
      $('#voicesStatus').textContent = `Загружено ${list.length} голосов — начните вводить в поле «Голос» (например, ru-RU)`;
    } catch (e) { $('#voicesStatus').textContent = 'Не удалось загрузить: ' + e.message; }
  };

  // ---------------- Голоса зрителей ----------------
  function fillAssignSelects() {
    const sel = $('#assignVoice'); const cur = sel.value; sel.innerHTML = '';
    for (const v of (S.voices || []).filter((x) => x.enabled)) sel.append(h('option', { value: v.id }, v.id));
    if (cur) sel.value = cur;
    const fx = $('#assignEffect'); const fcur = fx.value; fx.innerHTML = '';
    fx.append(h('option', { value: '' }, 'без эффекта'));
    for (const [k, e] of Object.entries(EFFECTS)) if (k !== 'none') fx.append(h('option', { value: k }, e.title));
    fx.value = fcur;
  }

  function assign(login, voiceId, lock) {
    login = String(login || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(login)) return toast('Ник — логин Twitch: латиница, цифры и «_»');
    send({ type: 'setUserVoice', login, voiceId, lock });
    toast(`${login}: ${voiceId || 'голос по умолчанию'}${lock ? ' (закреплён)' : ''}`);
  }

  $('#assignBtn').onclick = () => {
    const fx = $('#assignEffect').value;
    const voiceId = $('#assignVoice').value + (fx ? '+' + EFFECTS[fx].names[0] : '');
    assign($('#assignLogin').value, voiceId, $('#assignLock').checked);
    $('#assignLogin').value = '';
  };
  $('#assignLogin').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#assignBtn').click(); });
  $('#userSearch').addEventListener('input', () => renderUserVoices());

  /** Открыть форму назначения голоса для зрителя (из очереди/истории) */
  function openAssign(login) {
    $$('nav button').find((b) => b.dataset.tab === 'voices').click();
    $('#assignLogin').value = login;
    $('#userVoicesCard').scrollIntoView({ behavior: 'smooth' });
    $('#assignVoice').focus();
  }

  function updateKnownUsers() {
    const set = new Set([...(state.history || []), ...(state.queue || [])].map((i) => i.login).filter((l) => l && l !== 'test'));
    const dl = $('#knownUsers'); dl.innerHTML = '';
    for (const l of set) dl.append(h('option', { value: l }));
  }

  function renderUserVoices() {
    fillAssignSelects();
    const ul = $('#userVoices'); ul.innerHTML = '';
    const q = $('#userSearch').value.trim().toLowerCase();
    const locked = new Set(S.lockedUsers || []);
    const entries = Object.entries(S.userVoices || {}).filter(([l]) => !q || l.includes(q)).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) ul.append(h('li', { class: 'empty' }, q ? 'Никого не найдено' : 'Пока ни у кого нет своего голоса'));
    for (const [login, vid] of entries) {
      const base = vid.split('+')[0];
      const sel = h('select', { onchange: (e) => send({ type: 'setUserVoice', login, voiceId: e.target.value }) },
        (S.voices || []).map((v) => h('option', { value: v.id }, v.id)),
        vid.includes('+') ? h('option', { value: vid }, vid) : null);
      sel.value = vid;
      if (sel.value !== vid) sel.value = base;
      ul.append(h('li', {},
        h('div', { class: 'body' }, h('span', { class: 'who' }, login), locked.has(login) ? h('span', { class: 'tag lock', title: 'Зритель не может сменить голос сам' }, '🔒 закреплён') : null),
        sel,
        h('label', { class: 'switch', title: 'Закрепить: зритель не сможет сменить голос' },
          h('input', { type: 'checkbox', checked: locked.has(login), onchange: (e) => send({ type: 'setUserVoice', login, voiceId: vid, lock: e.target.checked }) }), h('span'), '🔒'),
        h('button', { class: 'small', onclick: () => send({ type: 'setUserVoice', login, voiceId: null, lock: false }) }, 'Сбросить')));
    }
  }

  // ---------------- Piper ----------------
  const mb = (n) => (n ? `${n} МБ` : '');
  function renderPiper() {
    const st = piperState.status || {};
    const task = piperState.task;
    const busy = task && !task.done;
    const installed = new Set((st.voices || []).map((v) => v.name));

    const status = $('#piperStatus'); status.innerHTML = '';
    if (st.platformSupported === false) status.append(h('span', { class: 'hint' }, 'Piper работает только на Windows и Linux.'));
    else if (st.installed) status.append(h('span', { class: 'badge ok' }, 'Piper установлен'));
    else {
      const file = h('input', { type: 'file', accept: '.zip,.gz,.tar.gz', style: 'display:none', onchange: async (e) => {
        const f = e.target.files[0];
        if (!f) return;
        toast(`Устанавливаю Piper из ${f.name}…`);
        try {
          const r = await apiFetch('/api/tts/piper/install-upload', { method: 'POST', body: f }).then((x) => x.json());
          if (r.error) throw new Error(r.error);
          toast('Piper установлен');
        } catch (err) { toast('Не удалось установить: ' + err.message); }
        e.target.value = '';
      } });
      status.append(h('span', { class: 'badge bad' }, 'Piper не установлен'),
        h('button', { class: 'primary', disabled: busy, onclick: () => send({ type: 'piperInstall' }) }, 'Установить Piper (≈ 25 МБ)'),
        file,
        h('button', { disabled: busy, title: 'Если загрузка из панели не проходит: скачайте архив по ссылке в браузере и выберите его здесь', onclick: () => file.click() }, 'Установить из архива…'),
        st.binaryUrl ? h('a', { href: st.binaryUrl, target: '_blank', rel: 'noopener', class: 'hint' }, 'скачать архив вручную') : null);
    }

    const pr = $('#piperProgress');
    pr.classList.toggle('hidden', !task || (task.done && !task.error));
    if (task) {
      $('div', pr).style.width = `${Math.round((task.done ? (task.error ? 0 : 1) : task.progress) * 100)}%`;
      $('span', pr).textContent = task.error ? `Ошибка (${task.label}): ${task.error}` : `${task.label}… ${Math.round(task.progress * 100)}%`;
    }

    // установленные
    const il = $('#piperInstalled'); il.innerHTML = '';
    if (!st.voices?.length) il.append(h('li', { class: 'empty' }, 'Пока нет — скачайте голос ниже или загрузите свой'));
    for (const v of st.voices || []) {
      const used = (S.voices || []).find((x) => x.engine === 'piper' && x.voice === v.name);
      il.append(h('li', {},
        h('div', { class: 'body' }, h('span', { class: 'who' }, v.name),
          h('div', { class: 'meta' }, [v.locale, v.speakers > 1 ? `${v.speakers} дикторов` : '', `${v.sampleRate} Гц`, mb(v.sizeMb)].filter(Boolean).join(' · '))),
        h('div', { class: 'actions' },
          used ? h('span', { class: 'tag' }, `в списке как «${used.id}»`)
            : h('button', { class: 'small primary', onclick: () => addPiperVoice(v) }, 'В список голосов'),
          h('button', { class: 'small danger', title: 'Удалить файлы голоса', onclick: () => confirm(`Удалить голос ${v.name}?`) && send({ type: 'piperDelete', name: v.name }) }, '✕'))));
    }
    const dl = $('#piperVoices'); dl.innerHTML = '';
    for (const v of st.voices || []) dl.append(h('option', { value: v.name }, v.locale));

    // рекомендуемые
    const rc = $('#piperRecommended'); rc.innerHTML = '';
    for (const r of st.recommended || []) {
      rc.append(h('span', { class: 'chip' }, r.title,
        installed.has(r.key) ? h('span', { class: 'ok' }, '✓')
          : h('button', { class: 'small', disabled: busy, onclick: () => send({ type: 'piperDownload', key: r.key }) }, 'Скачать')));
    }
    renderPiperCatalog();
  }

  function renderPiperCatalog() {
    const ul = $('#piperCatalog'); ul.innerHTML = '';
    if (!piperCatalogList) return;
    const lang = $('#piperLang').value;
    const q = $('#piperSearch').value.trim().toLowerCase();
    const installed = new Set((piperState.status.voices || []).map((v) => v.name));
    const busy = piperState.task && !piperState.task.done;
    const list = piperCatalogList.filter((v) => (!lang || v.lang === lang) && (!q || v.key.toLowerCase().includes(q)));
    if (!list.length) ul.append(h('li', { class: 'empty' }, 'Ничего не найдено'));
    for (const v of list) {
      ul.append(h('li', {},
        h('div', { class: 'body' }, h('span', { class: 'who' }, v.key),
          h('div', { class: 'meta' }, [v.languageName, `качество: ${v.quality}`, v.speakers > 1 ? `${v.speakers} дикторов` : '', mb(v.sizeMb)].filter(Boolean).join(' · '))),
        installed.has(v.key) ? h('span', { class: 'tag' }, 'скачан')
          : h('button', { class: 'small', disabled: busy, onclick: () => send({ type: 'piperDownload', key: v.key }) }, 'Скачать')));
    }
  }
  $('#piperLang').onchange = renderPiperCatalog;
  $('#piperSearch').oninput = renderPiperCatalog;
  $('#piperCatalogBtn').onclick = async () => {
    $('#piperCatalogBtn').textContent = 'Загрузка…';
    try {
      const r = await apiFetch('/api/tts/piper/catalog').then((x) => x.json());
      if (r.error) throw new Error(r.error);
      piperCatalogList = r;
      renderPiperCatalog();
      $('#piperCatalogBtn').textContent = `Каталог: ${r.length} голосов`;
    } catch (e) { $('#piperCatalogBtn').textContent = 'Загрузить каталог'; toast('Не удалось загрузить каталог: ' + e.message); }
  };

  $('#piperUploadBtn').onclick = async () => {
    const files = [...$('#piperFiles').files];
    if (!files.length) return toast('Выберите файлы .onnx и .onnx.json');
    for (const f of files) {
      toast(`Загрузка ${f.name}…`);
      try {
        const r = await apiFetch('/api/tts/piper/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f }).then((x) => x.json());
        if (r.error) throw new Error(r.error);
        toast(r.complete ? `Голос ${r.name} загружен` : `${f.name} загружен — нужен ещё второй файл`);
      } catch (e) { toast(`${f.name}: ${e.message}`); return; }
    }
    $('#piperFiles').value = '';
  };

  /** Добавить скачанную модель Piper в общий список голосов */
  function addPiperVoice(v) {
    if (voicesDraft) { $('#voicesCard').open = true; return toast('Сначала сохраните изменения в таблице голосов'); }
    const parts = v.name.split('-');
    let id = (parts.length >= 2 ? parts[1] : v.name).toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '') || 'piper';
    const ids = new Set((S.voices || []).map((x) => x.id));
    if (ids.has(id)) id = id + '_piper';
    let n = 2; const baseId = id;
    while (ids.has(id)) id = baseId + n++;
    update({ voices: [...S.voices, { id, aliases: [], engine: 'piper', voice: v.name, voiceEn: '', rate: 0, pitch: 0, effect: 'none', speaker: 0, enabled: true }] });
    $('#voicesCard').open = true; // показать добавленный голос в таблице
    toast(`Голос «${id}» добавлен в таблицу «Голоса» внизу`);
    toast(`Голос «${id}» добавлен — зрители: ${S.voiceCommand} ${id}`);
  }

  // ---------------- Справка ----------------
  function renderHelp() {
    $('#playerUrl').textContent = `${location.origin}/player`;
    const row = (a, b) => h('tr', {}, h('td', {}, a), h('td', {}, b));
    const vc = $('#viewerCmds'); vc.innerHTML = '';
    const add = (el, ...rows) => el.append(...rows.filter(Boolean));
    add(vc,
      row(`${S.prefix} текст`, 'Озвучить сообщение'),
      row(`${S.prefix} [имя] текст`, 'Озвучить другим голосом (только это сообщение)'),
      S.allowEffects ? row(`${S.prefix} [имя+эхо] текст`, 'Голос с эффектом на одно сообщение') : null,
      row(`${S.voicesCommand}`, 'Список голосов'),
      row(`${S.voiceCommand} имя`, 'Выбрать свой голос'),
      S.allowEffects ? row(`${S.voiceCommand} имя+эффект`, 'Голос с эффектом. Эффекты: ' + Object.entries(EFFECTS).filter(([k]) => k !== 'none').map(([, e]) => e.names[0]).join(', ')) : null,
      row(`${S.voiceCommand} случайный`, 'Случайный голос'),
      row(`${S.voiceCommand} сброс`, 'Вернуть голос по умолчанию'),
      row(`${S.voiceCommand}`, 'Узнать свой голос'));
    const mc = $('#modCmds'); mc.innerHTML = ''; const m = S.modCommand;
    mc.append(
      row(`${m} on | off`, 'Включить/выключить приём сообщений'),
      row(`${m} pause | resume`, 'Пауза/продолжить воспроизведение'),
      row(`${m} skip`, 'Пропустить текущее сообщение'),
      row(`${m} clear`, 'Очистить очередь'),
      row(`${m} vol 50 | vol +10`, 'Громкость (0–100) или изменить на N'),
      row(`${m} speed 20`, 'Скорость речи, % (−50…100)'),
      row(`${m} cooldown 30`, 'Кулдаун зрителя, сек'),
      row(`${m} access vip`, 'Доступ: everyone, followers, subscribers, vip, moderators'),
      row(`${m} ban ник | unban ник`, 'Запретить/разрешить зрителю озвучку'),
      row(`${m} voice ник голос`, 'Назначить и закрепить голос зрителю (можно с эффектом: голос+эхо)'),
      row(`${m} unlock ник`, 'Открепить: зритель снова выбирает голос сам'),
      row(`${m}`, 'Статус и список команд'));
  }

  // общие помощники для alerts.js
  window.KR = { $, $$, h, send: (m) => send(m), update: (p) => update(p), toast, getS: () => S, renderVoiceSelects: () => renderVoiceSelects(), withS, apiFetch, ask };
  connect();
})();
