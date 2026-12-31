// Интерфейс панели. Без сборки и фреймворков: открывается в любом браузере.

const $ = (s, root = document) => root.querySelector(s);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'value' || k === 'disabled') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}

const svgIcon = (path) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.innerHTML = path;
  return s;
};
const ICON = {
  speaker: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 8.5a5 5 0 010 7M18.5 6a8.5 8.5 0 010 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  muted: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 9l6 6M22 9l-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  restart: '<path d="M12 5V2L7 6l5 4V7a5 5 0 11-5 5H5a7 7 0 107-7z"/>',
  pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
  play: '<path d="M7 4l13 8-13 8z"/>',
  save: '<path d="M5 3h11l3 3v15H5zM8 3v5h7V3M8 14h8v7H8z"/>',
};

// ---------- Состояние ----------

// В приложении для Windows окно получает мост к приложению (electron/preload.cjs).
const APP = window.streamPanelApp || null;
let appState = null;

const S = {
  obs: { connected: false },
  scenes: [], program: null, preview: null, studio: false,
  transitions: [], transition: null, transitionDuration: null, transitionFixed: false,
  itemsScene: null, items: [],
  inputs: [],
  out: { stream: {}, record: {}, replay: null, vcam: null },
  stats: null, bitrate: null, lastBytes: null,
  twitch: {}, settings: {},
  allInputs: [], macros: [], pages: [], macroStates: {}, tts: null, moments: [],
};

const fmtTime = (ms) => {
  const t = Math.floor((ms || 0) / 1000);
  return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map((n) => String(n).padStart(2, '0')).join(':');
};
const clock = (ts) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const vibrate = () => navigator.vibrate?.(15);

function toast(text, kind = '') {
  const el = h('div', { class: `toast ${kind}` }, text);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 5000 : 2500);
}
const toastErr = (e) => toast(e.message || String(e), 'err');
const act = (fn) => async (...a) => { vibrate(); try { await fn(...a); } catch (e) { toastErr(e); } };

// Кнопка с подтверждением: первое нажатие «взводит», второе выполняет.
function confirmButton(btn, armedText, fn) {
  let timer = null;
  const original = () => btn.dataset.label;
  btn.dataset.label = btn.textContent;
  btn.addEventListener('click', act(async () => {
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed');
      btn.textContent = armedText;
      timer = setTimeout(() => { btn.classList.remove('armed'); btn.textContent = original(); }, 3000);
      return;
    }
    clearTimeout(timer);
    btn.classList.remove('armed');
    btn.textContent = original();
    await fn();
  }));
  return btn;
}

// ---------- Связь с сервером ----------

let ws = null;
let seq = 0;
const pending = new Map();

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onmessage = (e) => onMessage(JSON.parse(e.data));
  ws.onopen = () => setBanner(null);
  ws.onclose = () => {
    setBanner('Нет связи с сервером панели. Переподключение…');
    for (const p of pending.values()) p.reject(new Error('Нет связи с сервером'));
    pending.clear();
    setObsStatus({ connected: false, error: null });
    setTimeout(connect, 2000);
  };
}

function rpc(msg) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error('Нет связи с сервером'));
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ ...msg, id }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error('Сервер не ответил')); }, 15000);
  });
}
const obs = (requestType, requestData) => rpc({ type: 'obs', requestType, requestData });
const tw = (action, params) => rpc({ type: 'twitch', action, params });

function onMessage(m) {
  switch (m.type) {
    case 'authRequired': {
      const saved = localStorage.getItem('panelPassword');
      if (APP?.token) ws.send(JSON.stringify({ type: 'auth', token: APP.token }));
      else if (saved) ws.send(JSON.stringify({ type: 'auth', password: saved }));
      else showAuth(false);
      break;
    }
    case 'authFailed':
      localStorage.removeItem('panelPassword');
      showAuth(true);
      break;
    case 'authOk':
      if ($('#dlg-auth').open) $('#dlg-auth').close();
      break;
    case 'state':
      metersSent = null; // новое подключение — сообщим серверу заново, нужен ли нам микшер
      setTimeout(syncMeters, 0);
      S.settings = m.settings;
      S.macros = m.macros || [];
      S.pages = m.pages || [];
      S.macroStates = m.macroStates || {};
      S.tts = m.tts || null;
      S.moments = m.moments || [];
      S.clipRequests = m.clipRequests || [];
      if (m.clipRequestsSettings) setCreqSettings(m.clipRequestsSettings);
      renderClipRequests();
      if (m.highlights) { S.hl = m.highlights.settings; renderHighlights(); renderHlStatus(m.highlights.status); }
      if (m.clip) setClipLimits(m.clip);
      setTimers(m.timers || [], m.now);
      S.goals = m.goals || [];
      S.chatbot = m.chatbot || { commands: [], timers: [] };
      S.streamStats = m.streamStats || null;
      S.autoCat = m.autoCategory || null;
      S.pollOverlay = m.pollOverlay || null;
      renderGoals();
      renderChatbot();
      renderStreamStats();
      renderMoments();
      setObsStatus(m.obs);
      setTwitch(m.twitch);
      renderAutoCategory();
      renderOverlays();
      renderDeck();
      renderTts();
      renderMod();
      setTimeout(layoutDesk, 300); // данные пришли — карточки выросли, раскладываем по колонкам заново
      break;
    case 'macros': S.macros = m.macros; S.pages = m.pages || S.pages; renderDeck(); break;
    case 'macroStates': updateMacroStates(m.states); break;
    case 'moments': S.moments = m.moments; renderMoments(); break;
    case 'highlights': S.hl = m.settings; renderHighlights(); renderHlStatus(m.status); break;
    case 'highlightsStatus': renderHlStatus(m.status); break;
    case 'clipRequests': S.clipRequests = m.list; renderClipRequests(); break;
    case 'clipRequestsSettings': setCreqSettings(m.settings); break;
    case 'clipDefault': setClipDuration(m.duration); break;
    case 'macroRun': onMacroRun(m); break;
    case 'timers': setTimers(m.timers, m.now); renderOverlays(); break;
    case 'goals': S.goals = m.goals; renderGoals(); renderOverlays(); break;
    case 'pollOverlay': S.pollOverlay = m.settings; renderOverlays(); break;
    case 'chatbot': S.chatbot = m.chatbot; renderChatbot(); break;
    case 'streamStats': S.streamStats = m.stats; renderStreamStats(); break;
    case 'autoCategory': S.autoCat = m.state; renderAutoCategory(); break;
    case 'timerDone': onTimerDone(m.timer); break;
    case 'obsStatus': setObsStatus(m); break;
    case 'obsEvent': onObsEvent(m.eventType, m.eventData); break;
    case 'meters': updateMeters(m.inputs); break;
    case 'twitchState': {
      setTwitch(m.state);
      const k = `${m.state.loggedIn}|${m.state.channel?.gameName}`;
      if (k !== S.autoCatKey) { S.autoCatKey = k; renderAutoCategory(); }
      break;
    }
    case 'twitchHistory':
      $('#chat').replaceChildren(...m.chat.map(chatLine));
      $('#events').replaceChildren(...m.events.slice().reverse().map(eventLine));
      scrollChat(true);
      break;
    case 'chat': addChat(m.message); break;
    case 'chatDelete': onChatDelete(m); break;
    case 'redemptionStatus': onRedemptionStatus(m); break;
    case 'tts': S.tts = m.tts; updateTts(); renderStart(); break;
    case 'notice': toast(m.text); break;
    case 'twitchEvent':
      $('#events').prepend(eventLine(m.event));
      while ($('#events').children.length > 60) $('#events').lastChild.remove();
      toast(m.event.text, 'ok');
      break;
    case 'response': {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      m.ok ? p.resolve(m.data) : p.reject(new Error(m.error));
      break;
    }
  }
}

function showAuth(failed) {
  $('#auth-error').hidden = !failed;
  if (!$('#dlg-auth').open) $('#dlg-auth').showModal();
}
$('#auth-form').addEventListener('submit', () => {
  const pw = new FormData($('#auth-form')).get('password');
  localStorage.setItem('panelPassword', pw);
  ws.send(JSON.stringify({ type: 'auth', password: pw }));
});
$('#dlg-auth').addEventListener('cancel', (e) => e.preventDefault());

function setBanner(text) {
  $('#banner').hidden = !text;
  $('#banner').textContent = text || '';
}

// ---------- OBS: подключение и загрузка ----------

let statsTimer = null;

function setObsStatus(st) {
  const was = S.obs.connected;
  S.obs = st;
  const pill = $('#pill-obs');
  pill.classList.toggle('on', !!st.connected);
  pill.classList.toggle('err', !st.connected && !!st.error);
  pill.title = st.connected ? `OBS подключён (${st.url})` : (st.error || 'OBS не подключён');

  setTimeout(refreshClarity, 0);
  if (st.connected && !was) {
    loadAll();
    clearInterval(statsTimer);
    statsTimer = setInterval(pollStats, 2000);
  }
  if (!st.connected) {
    clearInterval(statsTimer);
    S.out = { stream: {}, record: {}, replay: null, vcam: null };
    S.stats = null;
    renderAllObs();
  }
}

async function loadAll() {
  try {
    await Promise.all([loadScenes(), loadStudio(), loadTransitions(), loadInputs(), loadOutputs()]);
    await loadItems();
    pollStats();
  } catch (e) { toastErr(e); }
}

function renderAllObs() {
  renderTexts();
  renderOutputs(); renderStats(); renderScenes(); renderTransitionBar(); renderSources(); renderMixer(); renderTopPills();
}

async function loadScenes() {
  const r = await obs('GetSceneList');
  S.scenes = r.scenes.slice().reverse().map((s) => s.sceneName); // порядок как в OBS
  S.program = r.currentProgramSceneName;
  S.preview = r.currentPreviewSceneName;
  renderScenes();
  const k = S.scenes.join('\n');
  if (k !== S.autoCatScenes) { S.autoCatScenes = k; renderAutoCategory(); }
}

async function loadStudio() {
  S.studio = (await obs('GetStudioModeEnabled')).studioModeEnabled;
  $('#studio-toggle').checked = S.studio;
  renderTransitionBar();
}

async function loadTransitions() {
  const [list, cur] = await Promise.all([obs('GetSceneTransitionList'), obs('GetCurrentSceneTransition').catch(() => null)]);
  S.transitions = list.transitions.map((t) => t.transitionName);
  S.transition = list.currentSceneTransitionName;
  S.transitionDuration = cur?.transitionDuration ?? null;
  S.transitionFixed = !!cur?.transitionFixed;
  renderTransitionBar();
}

const itemsScene = () => (S.studio && S.preview ? S.preview : S.program);

async function loadItems() {
  const scene = itemsScene();
  if (!scene) { S.items = []; renderSources(); return; }
  const r = await obs('GetSceneItemList', { sceneName: scene });
  S.itemsScene = scene;
  S.items = r.sceneItems.slice().reverse(); // верхний слой сверху, как в OBS
  renderSources();
}

async function loadInputs() {
  const { inputs } = await obs('GetInputList');
  S.allInputs = inputs.map((i) => ({ name: i.inputName, kind: i.inputKind || '' }));
  renderTexts();
  fillDatalists();
  const res = await Promise.all(inputs.map(async (i) => {
    try {
      const [v, m] = await Promise.all([
        obs('GetInputVolume', { inputName: i.inputName }),
        obs('GetInputMute', { inputName: i.inputName }),
      ]);
      return { name: i.inputName, kind: i.inputKind, mul: v.inputVolumeMul, db: v.inputVolumeDb, muted: m.inputMuted };
    } catch { return null; } // у источника нет звука
  }));
  S.inputs = res.filter(Boolean);
  renderMixer();
  renderHlMic();
}

async function loadOutputs() {
  const [stream, record, replay, vcam] = await Promise.all([
    obs('GetStreamStatus'),
    obs('GetRecordStatus'),
    obs('GetReplayBufferStatus').catch(() => null),
    obs('GetVirtualCamStatus').catch(() => null),
  ]);
  S.out.stream = stream;
  S.out.record = record;
  S.out.replay = replay;
  S.out.vcam = vcam;
  renderOutputs();
  renderTopPills();
}

async function pollStats() {
  if (!S.obs.connected || document.hidden) return;
  try {
    const [stats, stream, record] = await Promise.all([obs('GetStats'), obs('GetStreamStatus'), obs('GetRecordStatus')]);
    const now = performance.now();
    if (stream.outputActive && S.lastBytes && stream.outputBytes >= S.lastBytes.bytes) {
      S.bitrate = ((stream.outputBytes - S.lastBytes.bytes) * 8) / ((now - S.lastBytes.t) / 1000) / 1000;
    } else if (!stream.outputActive) S.bitrate = null;
    S.lastBytes = { bytes: stream.outputBytes, t: now };
    S.stats = stats;
    const streamChanged = stream.outputActive !== S.out.stream.outputActive || stream.outputReconnecting !== S.out.stream.outputReconnecting;
    const recChanged = record.outputActive !== S.out.record.outputActive || record.outputPaused !== S.out.record.outputPaused;
    S.out.stream = stream;
    S.out.record = record;
    if (streamChanged || recChanged) renderOutputs();
    renderStats();
    renderTopPills();
  } catch { /* временная ошибка, попробуем ещё */ }
}
document.addEventListener('visibilitychange', () => !document.hidden && pollStats());

// ---------- OBS: события ----------

function onObsEvent(type, d) {
  switch (type) {
    case 'StreamStateChanged':
      S.out.stream = { ...S.out.stream, outputActive: d.outputActive, state: d.outputState,
        outputReconnecting: d.outputState === 'OBS_WEBSOCKET_OUTPUT_RECONNECTING' };
      if (!d.outputActive) S.bitrate = null;
      if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED') toast('Эфир запущен', 'ok');
      if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') toast('Эфир остановлен');
      if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_RECONNECTING') toast('Потеря соединения, OBS переподключается…', 'err');
      renderOutputs(); renderTopPills();
      if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' || d.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') pollStats();
      break;
    case 'RecordStateChanged':
      S.out.record = { ...S.out.record, outputActive: d.outputActive, state: d.outputState,
        outputPaused: d.outputState === 'OBS_WEBSOCKET_OUTPUT_PAUSED' };
      if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED' && d.outputPath) toast(`Запись сохранена: ${d.outputPath}`, 'ok');
      renderOutputs(); renderTopPills();
      break;
    case 'ReplayBufferStateChanged':
      S.out.replay = { ...(S.out.replay || {}), outputActive: d.outputActive };
      renderOutputs();
      break;
    case 'ReplayBufferSaved':
      toast('Повтор сохранён', 'ok');
      break;
    case 'VirtualcamStateChanged':
      S.out.vcam = { ...(S.out.vcam || {}), outputActive: d.outputActive };
      renderOutputs();
      break;
    case 'CurrentProgramSceneChanged':
      S.program = d.sceneName;
      renderScenes();
      if (!S.studio) loadItems().catch(toastErr);
      break;
    case 'CurrentPreviewSceneChanged':
      S.preview = d.sceneName;
      renderScenes();
      if (S.studio) loadItems().catch(toastErr);
      break;
    case 'StudioModeStateChanged':
      S.studio = d.studioModeEnabled;
      $('#studio-toggle').checked = S.studio;
      loadScenes().then(loadItems).catch(toastErr);
      renderTransitionBar();
      break;
    case 'SceneListChanged':
    case 'SceneCreated':
    case 'SceneRemoved':
    case 'SceneNameChanged':
      loadScenes().catch(toastErr);
      break;
    case 'SceneItemEnableStateChanged':
      if (d.sceneName === S.itemsScene) {
        const it = S.items.find((i) => i.sceneItemId === d.sceneItemId);
        if (it) { it.sceneItemEnabled = d.sceneItemEnabled; renderSources(); }
      }
      break;
    case 'SceneItemCreated':
    case 'SceneItemRemoved':
    case 'SceneItemListReindexed':
      if (d.sceneName === S.itemsScene) loadItems().catch(toastErr);
      break;
    case 'InputMuteStateChanged': {
      const i = S.inputs.find((x) => x.name === d.inputName);
      if (i) { i.muted = d.inputMuted; updateChannel(i); }
      break;
    }
    case 'InputVolumeChanged': {
      const i = S.inputs.find((x) => x.name === d.inputName);
      if (i) { i.mul = d.inputVolumeMul; i.db = d.inputVolumeDb; updateChannel(i); }
      break;
    }
    case 'InputSettingsChanged':
      if (isText(d.inputName) && 'text' in (d.inputSettings || {})) updateText(d.inputName, d.inputSettings.text);
      break;
    case 'SourceFilterEnableStateChanged':
    case 'SourceFilterCreated':
    case 'SourceFilterRemoved':
    case 'SourceFilterNameChanged':
    case 'SourceFilterListReindexed':
      if ($('#dlg-filters').open && d.sourceName === filtersSource) loadFilters().catch(toastErr);
      break;
    case 'InputCreated':
    case 'InputRemoved':
    case 'InputNameChanged':
      loadInputs().catch(toastErr);
      if (type !== 'InputCreated') loadItems().catch(toastErr);
      break;
    case 'CurrentSceneTransitionChanged':
    case 'CurrentSceneTransitionDurationChanged':
    case 'SceneTransitionCreated':
    case 'SceneTransitionRemoved':
      loadTransitions().catch(toastErr);
      break;
  }
}

// ---------- Отрисовка: эфир ----------

function renderTopPills() {
  const st = S.out.stream;
  $('#pill-live').hidden = !st.outputActive;
  $('#live-time').textContent = st.outputReconnecting ? 'ПЕРЕПОДКЛ.' : (st.outputTimecode || '00:00:00.000').slice(0, 8);
  const rec = S.out.record;
  $('#pill-rec').hidden = !rec.outputActive;
  $('#rec-time').textContent = rec.outputPaused ? 'ПАУЗА' : (rec.outputTimecode || '00:00:00.000').slice(0, 8);
}

function renderOutputs() {
  const box = $('#outputs');
  if (!S.obs.connected) {
    box.replaceChildren(h('div', { class: 'empty', style: 'grid-column:1/-1' },
      S.obs.error ? `OBS не подключён: ${S.obs.error}` : 'Подключение к OBS…',
      h('br'), h('a', { href: '#', onclick: (e) => { e.preventDefault(); openSettings(); } }, 'Открыть настройки')));
    return;
  }
  const st = S.out.stream;
  const streamBtn = st.outputActive
    ? confirmButton(h('button', { class: 'btn stream-btn stop' }, 'Остановить эфир'), 'Нажмите ещё раз, чтобы остановить', () => obs('StopStream'))
    : confirmButton(h('button', { class: 'btn stream-btn go' }, 'Начать эфир'), 'Нажмите ещё раз, чтобы начать', () => obs('StartStream'));

  const rec = S.out.record;
  const recGroup = h('div', { class: 'out-group' },
    rec.outputActive
      ? confirmButton(h('button', { class: 'btn on' }, 'Стоп запись'), 'Точно?', () => obs('StopRecord'))
      : h('button', { class: 'btn', onclick: act(() => obs('StartRecord')) }, 'Запись'),
    rec.outputActive && h('button', {
      class: `btn icon ${rec.outputPaused ? 'on' : ''}`,
      title: rec.outputPaused ? 'Продолжить запись' : 'Пауза записи',
      onclick: act(() => obs(rec.outputPaused ? 'ResumeRecord' : 'PauseRecord')),
    }, svgIcon(rec.outputPaused ? ICON.play : ICON.pause)));

  const rp = S.out.replay;
  const replayGroup = h('div', { class: 'out-group' },
    h('button', {
      class: `btn ${rp?.outputActive ? 'on' : ''}`, disabled: !rp,
      title: rp ? 'Буфер повтора OBS держит последние секунды эфира, чтобы их можно было сохранить в файл кнопкой 💾' : 'Недоступно: включите буфер повтора в OBS → Настройки → Вывод → «Буфер повтора»',
      onclick: act(() => obs('ToggleReplayBuffer')),
    }, '⏪ Буфер повтора'),
    rp?.outputActive && h('button', { class: 'btn icon', title: 'Сохранить повтор', onclick: act(() => obs('SaveReplayBuffer')) }, svgIcon(ICON.save)));

  const vc = S.out.vcam;
  const vcBtn = h('button', {
    class: `btn ${vc?.outputActive ? 'on' : ''}`, disabled: !vc,
    onclick: act(() => obs('ToggleVirtualCam')),
  }, 'Виртуальная камера');

  const shot = h('button', { class: 'btn', onclick: act(saveScreenshot) }, 'Скриншот сцены');

  box.replaceChildren(streamBtn, recGroup, replayGroup, vcBtn, shot);
}

async function saveScreenshot() {
  const r = await obs('GetSourceScreenshot', { sourceName: S.program, imageFormat: 'png', imageWidth: 1920 });
  const a = h('a', { href: r.imageData, download: `${S.program}-${Date.now()}.png` });
  document.body.append(a);
  a.click();
  a.remove();
}

function renderStats() {
  const box = $('#stats');
  const s = S.stats;
  if (!s) { box.replaceChildren(h('div', { class: 'empty' }, '—')); return; }
  const st = S.out.stream;
  const pct = (a, b) => (b ? (a / b) * 100 : 0);
  const level = (p) => (p > 5 ? 'bad' : p > 0.5 ? 'warn' : '');
  const frames = (skipped, total) => {
    const p = pct(skipped, total);
    return { v: `${skipped} (${p.toFixed(1)}%)`, cls: level(p) };
  };
  const net = frames(st.outputSkippedFrames || 0, st.outputTotalFrames || 0);
  const enc = frames(s.outputSkippedFrames, s.outputTotalFrames);
  const rnd = frames(s.renderSkippedFrames, s.renderTotalFrames);
  const items = [
    ['FPS', s.activeFps.toFixed(1), s.activeFps < 25 ? 'warn' : ''],
    ['Битрейт', S.bitrate != null ? `${Math.round(S.bitrate)} кбит/с` : '—'],
    ['Потери сети', st.outputActive ? net.v : '—', st.outputActive ? net.cls : ''],
    ['Потери энкодера', enc.v, enc.cls],
    ['Потери рендера', rnd.v, rnd.cls],
    ['Перегрузка сети', st.outputActive && st.outputCongestion != null ? `${Math.round(st.outputCongestion * 100)}%` : '—',
      st.outputCongestion > 0.3 ? 'bad' : st.outputCongestion > 0.1 ? 'warn' : ''],
    ['CPU', `${s.cpuUsage.toFixed(1)}%`, s.cpuUsage > 85 ? 'warn' : ''],
    ['Память', `${Math.round(s.memoryUsage)} МБ`],
    ['Кадр', `${s.averageFrameRenderTime.toFixed(1)} мс`],
    ['Свободно', `${(s.availableDiskSpace / 1024).toFixed(1)} ГБ`, s.availableDiskSpace < 10240 ? 'warn' : ''],
  ];
  const tile = ([k, v, cls]) => h('div', { class: `stat ${cls || ''}` }, h('small', null, k), h('b', null, v));
  // На виду — главное (FPS, битрейт, потери сети, CPU) и всё, где проблема; остальное — под «Ещё»
  const main = items.filter((x, i) => [0, 1, 2, 6].includes(i) || x[2]);
  const rest = items.filter((x) => !main.includes(x));
  const open = box.querySelector('details')?.open;
  box.replaceChildren(...main.map(tile), rest.length ? h('details', { class: 'stats-more', open: !!open },
    h('summary', null, `Ещё ${rest.length}`), h('div', { class: 'stats' }, ...rest.map(tile))) : null);
}

// ---------- Отрисовка: сцены ----------

function renderScenes() {
  const box = $('#scenes');
  if (!S.obs.connected) { box.replaceChildren(h('div', { class: 'empty' }, 'OBS не подключён')); return; }
  box.replaceChildren(...S.scenes.map((name) => {
    const isProgram = name === S.program;
    const isPreview = S.studio && name === S.preview;
    return h('button', {
      class: `scene ${isProgram ? 'program' : ''} ${isPreview ? 'preview' : ''}`,
      onclick: act(() => (S.studio
        ? obs('SetCurrentPreviewScene', { sceneName: name })
        : obs('SetCurrentProgramScene', { sceneName: name }))),
    }, name, h('span', { class: 'tag' }, isProgram ? 'ЭФИР' : isPreview ? 'ПРЕВЬЮ' : ''));
  }));
}

$('#studio-toggle').addEventListener('change', act(async (e) => {
  try { await obs('SetStudioModeEnabled', { studioModeEnabled: e.target.checked }); }
  catch (err) { e.target.checked = S.studio; throw err; }
}));

function renderTransitionBar() {
  const box = $('#transition-bar');
  if (!S.obs.connected) { box.replaceChildren(); return; }
  const select = h('select', {
    'aria-label': 'Переход',
    onchange: act((e) => obs('SetCurrentSceneTransition', { transitionName: e.target.value })),
  }, S.transitions.map((t) => h('option', { value: t, selected: t === S.transition }, t)));
  const dur = !S.transitionFixed && S.transitionDuration != null && h('input', {
    type: 'number', min: 50, max: 20000, step: 50, value: S.transitionDuration, title: 'Длительность, мс',
    onchange: act((e) => obs('SetCurrentSceneTransitionDuration', { transitionDuration: Number(e.target.value) })),
  });
  box.replaceChildren(...[select, dur, dur && h('span', { class: 'muted' }, 'мс'),
    S.studio && h('button', { class: 'btn primary', onclick: act(() => obs('TriggerStudioModeTransition')) }, 'Переход ▶ в эфир'),
  ].filter(Boolean));
}

const MEDIA_KINDS = ['ffmpeg_source', 'vlc_source'];

function renderSources() {
  const box = $('#sources');
  $('#sources-title').textContent = S.itemsScene ? `Источники: ${S.itemsScene}` : 'Источники';
  $('#scene-filters').hidden = !S.obs.connected || !S.itemsScene;
  if (!S.obs.connected || !S.items.length) {
    box.replaceChildren(h('div', { class: 'empty' }, S.obs.connected ? 'В сцене нет источников' : ''));
    return;
  }
  box.replaceChildren(...S.items.map((it) => {
    const id = `src-${it.sceneItemId}`;
    return h('div', { class: `row ${it.sceneItemEnabled ? '' : 'off'}` },
      h('label', { class: 'name', for: id }, it.sourceName),
      h('button', { class: 'btn small', title: 'Фильтры', onclick: () => openFilters(it.sourceName) }, 'Фильтры'),
      MEDIA_KINDS.includes(it.inputKind) && h('button', {
        class: 'btn small', title: 'Перезапустить медиа',
        onclick: act(() => obs('TriggerMediaInputAction', { inputName: it.sourceName, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' })),
      }, svgIcon(ICON.restart)),
      h('label', { class: 'switch-label' },
        h('input', {
          type: 'checkbox', id, checked: it.sceneItemEnabled,
          onchange: act(async (e) => {
            try {
              await obs('SetSceneItemEnabled', { sceneName: S.itemsScene, sceneItemId: it.sceneItemId, sceneItemEnabled: e.target.checked });
            } catch (err) { e.target.checked = it.sceneItemEnabled; throw err; }
          }),
        }),
        h('span', { class: 'switch' })));
  }));
}

// ---------- Отрисовка: микшер ----------
// Фейдер кубический, как в OBS: позиция = кубический корень из множителя громкости.

const channelEls = new Map();
const dbText = (mul) => (mul <= 0.00001 ? '-∞ дБ' : `${(20 * Math.log10(mul)).toFixed(1)} дБ`);

function renderMixer() {
  const box = $('#mixer');
  channelEls.clear();
  if (!S.obs.connected || !S.inputs.length) {
    box.replaceChildren(h('div', { class: 'empty' }, S.obs.connected ? 'Нет источников со звуком' : 'OBS не подключён'));
    return;
  }
  box.replaceChildren(...S.inputs.map((inp) => {
    const cover = h('div', { class: 'cover' });
    const db = h('span', { class: 'db' });
    const mute = h('button', { class: 'mute', onclick: act(() => obs('ToggleInputMute', { inputName: inp.name })) });
    let dragging = false;
    let last = 0;
    let timer = null;
    const send = (mul) => obs('SetInputVolume', { inputName: inp.name, inputVolumeMul: mul }).catch(toastErr);
    const slider = h('input', {
      type: 'range', min: 0, max: 1000, step: 1, 'aria-label': `Громкость ${inp.name}`,
      oninput: (e) => {
        const mul = (e.target.value / 1000) ** 3;
        inp.mul = mul;
        db.textContent = dbText(mul);
        // Не чаще 12 раз в секунду, последнее значение всегда уходит
        clearTimeout(timer);
        const now = Date.now();
        if (now - last > 80) { last = now; send(mul); } else timer = setTimeout(() => send(mul), 90);
      },
      onpointerdown: () => { dragging = true; },
      onpointerup: () => { dragging = false; },
      onblur: () => { dragging = false; },
    });
    const el = h('div', { class: 'ch' },
      h('div', { class: 'ch-top' }, h('span', { class: 'name', title: inp.name }, inp.name), db,
        h('button', { class: 'btn small', title: 'Фильтры', onclick: () => openFilters(inp.name) }, 'Фильтры'), mute),
      h('div', { class: 'meter' }, cover),
      slider);
    channelEls.set(inp.name, { el, cover, db, mute, slider, isDragging: () => dragging });
    updateChannel(inp);
    return el;
  }));
}

function updateChannel(inp) {
  const c = channelEls.get(inp.name);
  if (!c) return;
  if (!c.isDragging()) {
    c.slider.value = Math.round(Math.cbrt(inp.mul) * 1000);
    c.db.textContent = dbText(inp.mul);
  }
  c.el.classList.toggle('is-muted', inp.muted);
  c.mute.classList.toggle('muted', inp.muted);
  c.mute.title = inp.muted ? 'Включить звук' : 'Выключить звук';
  c.mute.replaceChildren(svgIcon(inp.muted ? ICON.muted : ICON.speaker));
}

// Уровни звука нужны, только пока микшер на экране: свёрнутое окно и другие вкладки их не получают
let metersSent = null;
function syncMeters() {
  const box = $('#mixer');
  const on = !document.hidden && !!box && box.offsetParent !== null;
  if (on === metersSent || ws?.readyState !== 1) return;
  metersSent = on;
  ws.send(JSON.stringify({ type: 'wantMeters', on }));
}
document.addEventListener('visibilitychange', syncMeters);

function updateMeters(list) {
  for (const { name, peak } of list) {
    const c = channelEls.get(name);
    if (!c) continue;
    const dB = peak > 0 ? 20 * Math.log10(peak) : -100;
    const pct = Math.max(0, Math.min(100, ((dB + 60) / 60) * 100));
    c.cover.style.width = `${100 - pct}%`;
  }
}

// ---------- Twitch ----------

let twMode = null;
let twRefs = {};

function setTwitch(st) {
  const wasLogged = S.twitch?.loggedIn;
  S.twitch = st;
  if (wasLogged !== st.loggedIn && $('#mod')) renderMod();
  const pill = $('#pill-twitch');
  pill.classList.toggle('on', st.loggedIn && st.eventsub === 'connected');
  pill.classList.toggle('err', !!st.error || (st.loggedIn && st.eventsub === 'disconnected'));
  pill.title = !st.configured ? 'Twitch не настроен' : !st.loggedIn ? 'Вход в Twitch не выполнен'
    : `${st.user.displayName} · события: ${st.eventsub}`;

  setTimeout(refreshClarity, 0);
  const live = st.stream?.live;
  $('#pill-viewers').hidden = !live;
  if (live) $('#viewers').textContent = st.stream.viewers;

  const mode = !st.configured ? 'setup' : st.loggedIn ? 'main' : st.device ? 'device' : 'login';
  if (mode !== twMode) { twMode = mode; buildTwitch(); }
  else if (mode === 'main') updateTwitchMain();
  renderInteractive();
  $('#chat-form').hidden = !st.loggedIn;
}

function buildTwitch() {
  const st = S.twitch;
  const box = $('#twitch');
  twRefs = {};
  const err = st.error ? h('p', { class: 'error' }, st.error) : null;

  if (twMode === 'setup') {
    box.replaceChildren(
      h('p', { class: 'muted' }, 'Чтобы управлять каналом, подключите приложение Twitch:'),
      h('ol', { class: 'steps' },
        h('li', null, 'Откройте ', h('a', { href: 'https://dev.twitch.tv/console/apps/create', target: '_blank', rel: 'noopener' }, 'dev.twitch.tv/console'), ' и создайте приложение.'),
        h('li', null, 'OAuth Redirect URL: http://localhost, категория: Broadcaster Suite.'),
        h('li', null, 'Тип клиента: Public.'),
        h('li', null, 'Скопируйте Client ID в настройки панели.')),
      h('button', { class: 'btn primary', onclick: openSettings }, 'Открыть настройки'));
    return;
  }
  if (twMode === 'login') {
    box.replaceChildren(err || '',
      h('p', { class: 'muted' }, 'Войдите, чтобы менять название и категорию стрима, видеть чат, фолловы, подписки и рейды.'),
      h('button', { class: 'btn primary', onclick: act(() => tw('login')) }, 'Войти через Twitch'));
    return;
  }
  if (twMode === 'device') {
    const d = st.device;
    box.replaceChildren(
      h('p', null, '1. Откройте страницу активации (на любом устройстве):'),
      h('a', { class: 'btn primary', href: d.verificationUri, target: '_blank', rel: 'noopener' }, 'twitch.tv/activate'),
      h('p', null, '2. Подтвердите вход. Если Twitch спросит код:'),
      h('div', { class: 'device-code' }, d.userCode),
      h('p', { class: 'muted' }, 'Панель подключится автоматически после подтверждения.'),
      h('button', { class: 'btn', onclick: act(() => tw('cancelLogin')) }, 'Отмена'));
    return;
  }

  // Основной режим
  const title = h('input', { maxlength: 140, placeholder: 'Название стрима',
    oninput: () => { twRefs.dirty = true; counter.textContent = `${title.value.length}/140`; } });
  const counter = h('span', { class: 'counter' });
  const cat = h('input', { placeholder: 'Начните вводить игру или категорию', autocomplete: 'off' });
  const suggest = h('div', { class: 'suggest', hidden: true });
  let searchTimer = null;
  cat.addEventListener('input', () => {
    twRefs.dirty = true;
    twRefs.gameId = null;
    clearTimeout(searchTimer);
    const q = cat.value.trim();
    if (!q) { suggest.hidden = true; return; }
    searchTimer = setTimeout(async () => {
      try {
        const list = await tw('searchCategories', { query: q });
        suggest.replaceChildren(...list.map((g) => h('button', {
          type: 'button',
          onclick: () => { cat.value = g.name; twRefs.gameId = g.id; suggest.hidden = true; },
        }, h('img', { src: g.art.replace('52x72', '56x76'), alt: '', loading: 'lazy' }), g.name)));
        suggest.hidden = !list.length;
      } catch (e) { toastErr(e); }
    }, 300);
  });
  cat.addEventListener('blur', () => setTimeout(() => { suggest.hidden = true; }, 200));

  const save = h('button', {
    class: 'btn primary',
    onclick: act(async () => {
      const params = { title: title.value };
      if (twRefs.gameId) params.gameId = twRefs.gameId;
      else if (cat.value.trim() && cat.value.trim() !== S.twitch.channel?.gameName) {
        throw new Error('Выберите категорию из списка');
      }
      await tw('updateChannel', params);
      twRefs.dirty = false;
      twRefs.gameId = null;
      updateTwitchMain(true);
      toast('Информация о стриме обновлена', 'ok');
    }),
  }, 'Сохранить');
  const reset = h('button', { class: 'btn', onclick: () => { twRefs.dirty = false; updateTwitchMain(true); } }, 'Сбросить');

  const info = h('small');
  const es = h('small');
  const marker = h('button', {
    class: 'btn',
    onclick: act(async () => {
      if (!S.twitch.stream?.live) throw new Error('Маркер можно поставить только во время эфира');
      await tw('marker', { description: 'Stream Panel' });
      toast('Маркер поставлен', 'ok');
    }),
  }, 'Маркер');
  const ads = [30, 60, 90, 180].map((len) => confirmButton(
    h('button', { class: 'btn' }, `Реклама ${len < 60 ? `${len} с` : `${len / 60} мин`}`),
    'Запустить?',
    async () => {
      const r = await tw('ad', { length: len });
      toast(r?.message || `Реклама запущена на ${r?.length ?? len} с`, 'ok');
    }));

  box.replaceChildren(
    h('div', { class: 'tw-user' },
      h('img', { src: st.user.avatar, alt: '' }),
      h('div', { class: 'who' }, h('b', null, st.user.displayName), info, es),
      h('button', { class: 'btn small', onclick: act(() => tw('logout')) }, 'Выйти')),
    err || '',
    st.needReauth ? h('p', { class: 'error' }, 'Панели нужны новые разрешения Twitch (клипы из записи эфира, опросы, прогнозы). Нажмите «Выйти» и войдите снова — без этого клипы по просьбе не создаются.') : '',
    h('label', { class: 'field' }, h('span', null, 'Название'), counter, title),
    h('div', { class: 'field' }, h('span', null, 'Категория'), cat, suggest),
    h('div', { class: 'tw-actions' }, save, reset),
    h('h3', null, 'Во время эфира'),
    h('div', { class: 'tw-actions' }, marker, ...ads));

  Object.assign(twRefs, { title, counter, cat, info, es, dirty: false, gameId: null });
  updateTwitchMain(true);
}

let uptimeTimer = null;
function updateTwitchMain(forceFields = false) {
  const st = S.twitch;
  if (!twRefs.info) return;
  const ch = st.channel || {};
  const esText = { connected: 'чат и события подключены', connecting: 'подключение к событиям…', disconnected: 'события: переподключение…', off: 'события выключены' };
  twRefs.es.textContent = esText[st.eventsub] || st.eventsub;
  const updateInfo = () => {
    twRefs.info.textContent = st.stream?.live
      ? `В эфире ${fmtTime(Date.now() - new Date(st.stream.startedAt))} · ${st.stream.viewers} зрителей`
      : 'Не в эфире';
  };
  updateInfo();
  clearInterval(uptimeTimer);
  if (st.stream?.live) uptimeTimer = setInterval(updateInfo, 1000);
  const editing = document.activeElement === twRefs.title || document.activeElement === twRefs.cat;
  if (forceFields || (!twRefs.dirty && !editing)) {
    twRefs.title.value = ch.title || '';
    twRefs.cat.value = ch.gameName || '';
    twRefs.counter.textContent = `${twRefs.title.value.length}/140`;
  }
}

// ---------- Чат ----------

function chatLine(m) {
  const parts = (m.fragments || []).map((f) => {
    if (f.type === 'emote' && f.emote?.id) {
      return h('img', { class: 'emote', alt: f.text, title: f.text,
        src: `https://static-cdn.jtvnw.net/emoticons/v2/${f.emote.id}/default/dark/2.0` });
    }
    if (f.type === 'mention') return h('span', { class: 'mention' }, f.text);
    return f.text;
  });
  const el = h('div', { class: `msg${m.deleted ? ' deleted' : ''}`, title: 'Нажмите: шаут-аут, удалить, тайм-аут, бан, озвучить', onclick: () => openChatMenu(m, el) },
    h('time', null, clock(m.at)),
    h('span', { class: 'u', style: `color:${m.color || '#a970ff'}` }, m.user), ': ', ...parts);
  el._msg = m;
  return el;
}

function eventLine(e) {
  const el = h('div', { class: `ev ${e.kind}` }, h('time', null, clock(e.at)), e.text, rewardButtons(e));
  el._ev = e;
  return el;
}

function scrollChat(force) {
  const c = $('#chat');
  if (force || c.scrollHeight - c.scrollTop - c.clientHeight < 80) c.scrollTop = c.scrollHeight;
}

function addChat(m) {
  const c = $('#chat');
  const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 80;
  c.append(chatLine(m));
  while (c.children.length > 200) c.firstChild.remove();
  if (atBottom) c.scrollTop = c.scrollHeight;
  if (document.body.dataset.tab !== 'chat' && innerWidth < 900) $('#chat-badge').hidden = false;
}

$('#chat-form').addEventListener('submit', act(async (e) => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  try { await tw('chat', { message: text }); } catch (err) { input.value = text; throw err; }
}));

// ---------- Таймеры ----------

let timersList = [];
let clockOffset = 0; // часы сервера минус часы устройства: телефон может спешить или отставать
const timerEls = new Map();
const serverNow = () => Date.now() + clockOffset;
const tm = (op, params) => rpc({ type: 'timer', op, params });

function timerText(ms) {
  const t = Math.ceil(Math.max(0, ms) / 1000);
  const hh = Math.floor(t / 3600), mm = Math.floor(t / 60) % 60, ss = t % 60;
  const p = (n) => String(n).padStart(2, '0');
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}
const minutesText = (ms) => {
  const m = ms / 60000;
  return Number.isInteger(m) ? `${m} мин` : m < 1 ? `${Math.round(ms / 1000)} с` : `${m.toFixed(1).replace('.', ',')} мин`;
};
const timerLeft = (t) => (t.status === 'running' ? Math.max(0, t.endsAt - serverNow()) : t.left);

function setTimers(list, now) {
  if (now) clockOffset = now - Date.now();
  timersList = list || [];
  renderTimers();
}

function renderTimers() {
  const box = $('#timers');
  timerEls.clear();
  if (!timersList.length) {
    box.replaceChildren(h('div', { class: 'empty' }, 'Напишите название и время в минутах и нажмите «Запустить». Таймер идёт на сервере: его видно на всех устройствах.'));
    return;
  }
  box.replaceChildren(...timersList.map((t) => {
    const time = h('div', { class: 't-time' });
    const bar = h('i');
    const running = t.status === 'running';
    const el = h('div', { class: `timer ${t.status}` },
      h('div', { class: 't-top' },
        h('button', { class: 't-name', type: 'button', title: 'Изменить название и время', onclick: () => editTimer(t) },
          t.name, h('small', null, minutesText(t.duration))),
        time),
      h('div', { class: 't-bar' }, bar),
      h('div', { class: 't-btns' },
        h('button', { class: `btn small grow ${running ? '' : 'primary'}`, type: 'button', onclick: act(() => tm(running ? 'pause' : 'start', { timerId: t.id })) },
          running ? '⏸ Пауза' : t.status === 'paused' ? '▶ Продолжить' : t.status === 'done' ? '↻ Ещё раз' : '▶ Старт'),
        h('button', { class: 'btn small', type: 'button', title: 'Отнять минуту', onclick: act(() => tm('adjust', { timerId: t.id, delta: -1 })) }, '−1'),
        h('button', { class: 'btn small', type: 'button', title: 'Добавить минуту', onclick: act(() => tm('adjust', { timerId: t.id, delta: 1 })) }, '+1'),
        h('button', { class: 'btn small', type: 'button', title: 'Сбросить', disabled: t.status === 'idle', onclick: act(() => tm('reset', { timerId: t.id })) }, '↺'),
        h('button', { class: 'btn small', type: 'button', title: 'Адрес для источника «Браузер» в OBS', onclick: act(() => copyTimerUrl(t)) }, 'OBS'),
        h('button', { class: 'btn small', type: 'button', title: 'Удалить', onclick: act(async () => { if (confirm(`Удалить таймер «${t.name}»?`)) await tm('remove', { timerId: t.id }); }) }, '✕')));
    timerEls.set(t.id, { t, time, bar });
    return el;
  }));
  tickTimers();
}

function tickTimers() {
  for (const { t, time, bar } of timerEls.values()) {
    const left = timerLeft(t);
    time.textContent = t.status === 'done' ? '00:00' : timerText(left);
    bar.style.width = `${t.duration ? Math.min(100, (left / t.duration) * 100) : 0}%`;
  }
}
setInterval(tickTimers, 250);

async function copyTimerUrl(t) {
  const url = `http://localhost:${S.settings.port || location.port || 3000}/timer.html?name=${encodeURIComponent(t.name)}`;
  await copyText(url);
  toast('Адрес скопирован. В OBS: Источники → + → Браузер → вставьте адрес', 'ok');
}

async function editTimer(t) {
  const name = await askText('Таймер', 'Название', t.name);
  if (name == null) return;
  const min = await askText('Таймер', 'Время, минут', String(+(t.duration / 60000).toFixed(2)).replace('.', ','));
  if (min == null) return;
  const minutes = Number(min.replace(',', '.'));
  const changed = Math.round(minutes * 60000) !== t.duration;
  await tm('update', { timerId: t.id, name, ...(changed ? { minutes } : {}) }).catch(toastErr);
}

// Время вышло: звук, вибрация и сообщение на всех открытых панелях.
let timerAudio = null;
const timerSoundOn = () => localStorage.getItem('timerSound') !== '0';
function timerBeep() {
  if (!timerSoundOn()) return;
  try {
    timerAudio ||= new (window.AudioContext || window.webkitAudioContext)();
    const ctx = timerAudio;
    ctx.resume?.();
    for (let i = 0; i < 3; i++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      const t0 = ctx.currentTime + i * 0.35;
      o.type = 'sine';
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.35, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.28);
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + 0.3);
    }
  } catch { /* браузер без звука */ }
}
function onTimerDone(t) {
  toast(`⏰ Время вышло: ${t.name}`, 'err');
  navigator.vibrate?.([200, 100, 200, 100, 200]);
  timerBeep();
}
// Браузеры разрешают звук только после касания страницы: «разогреваем» звук при первом нажатии.
document.addEventListener('pointerdown', () => {
  if (timerAudio || !timerSoundOn()) return;
  try { timerAudio = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* нет звука */ }
}, { once: true });

function renderTimerSound() {
  const on = timerSoundOn();
  $('#timer-sound').setAttribute('aria-pressed', String(on));
  $('#timer-sound').textContent = on ? '🔔 Звук' : '🔕 Без звука';
}
$('#timer-sound').addEventListener('click', () => {
  localStorage.setItem('timerSound', timerSoundOn() ? '0' : '1');
  renderTimerSound();
  if (timerSoundOn()) timerBeep();
});
renderTimerSound();

$('#timer-presets').replaceChildren(h('span', { class: 'lbl' }, 'Быстро:'), ...[1, 3, 5, 10, 15, 30, 60].map((n) =>
  h('button', { class: 'btn small', type: 'button', onclick: () => { $('#timer-form').tmin.value = n; $('#timer-form').tmin.focus(); } }, `${n} мин`)));

$('#timer-form').addEventListener('submit', act(async (e) => {
  e.preventDefault();
  const f = e.target;
  const minutes = Number(String(f.tmin.value).replace(',', '.'));
  if (!(minutes > 0)) throw new Error('Укажите время в минутах, например 5 или 0,5');
  await tm('add', { name: f.tname.value, minutes, start: true });
  f.tname.value = '';
  f.tmin.value = '';
}));

// ---------- Настройки ----------

function openSettings() {
  const f = $('#settings-form');
  const s = S.settings;
  f.obsUrl.value = s.obsUrl || '';
  f.obsPassword.value = '';
  f.obsPassword.placeholder = s.obsPasswordSet ? 'сохранён (оставьте пустым)' : 'не задан';
  f.twitchClientId.value = s.twitchClientId || '';
  f.panelPassword.value = '';
  f.panelPassword.placeholder = s.panelPasswordSet ? 'задан (оставьте пустым)' : 'не задан';
  f.clearPanelPassword.checked = false;
  f.clearPanelPassword.parentElement.hidden = !s.panelPasswordSet;
  const url = s.lanUrls?.[0];
  $('#lan').replaceChildren(...(url ? [
    h('img', { src: `/qr.svg?u=${encodeURIComponent(url)}`, alt: 'QR-код' }),
    h('div', null, 'Откройте на телефоне (та же Wi-Fi сеть):', h('br'), h('code', null, url),
      s.lanUrls.length > 1 ? h('div', null, 'Другие адреса: ', s.lanUrls.slice(1).join(', ')) : ''),
  ] : [h('div', null, 'Не найден адрес в локальной сети')]));
  renderAppSettings();
  $('#dlg-settings').returnValue = '';
  $('#dlg-settings').showModal();
}
$('#btn-settings').addEventListener('click', openSettings);

$('#dlg-settings').addEventListener('close', act(async () => {
  if ($('#dlg-settings').returnValue !== 'save') return;
  const f = $('#settings-form');
  const settings = {
    obsUrl: f.obsUrl.value,
    obsPassword: f.obsPassword.value,
    twitchClientId: f.twitchClientId.value,
    panelPassword: f.panelPassword.value,
    clearPanelPassword: f.clearPanelPassword.checked,
  };
  if (APP && appState) {
    appState = await APP.set({ autostart: f.appAutostart.checked, minimizeToTray: f.appTray.checked });
  }
  await rpc({ type: 'settings', settings });
  if (settings.panelPassword) localStorage.setItem('panelPassword', settings.panelPassword);
  if (settings.clearPanelPassword) localStorage.removeItem('panelPassword');
  toast('Настройки сохранены', 'ok');
}));

// ---------- Приложение для Windows ----------

function updateStatusText(u) {
  switch (u?.status) {
    case 'checking': return 'Проверяю обновления…';
    case 'downloading': return `Скачиваю версию ${u.version}… ${u.percent || 0}%`;
    case 'ready': return `Версия ${u.version} скачана и установится при выходе.`;
    case 'latest': return 'У вас последняя версия.';
    case 'error': return `Не удалось проверить обновления: ${u.error}`;
    default: return '';
  }
}

function renderAppSettings() {
  const box = $('#app-settings');
  box.hidden = !APP;
  if (!APP || !appState) return;
  const f = $('#settings-form');
  f.appAutostart.checked = appState.autostart;
  f.appTray.checked = appState.minimizeToTray;
  renderAppUpdate();
}

function renderAppUpdate() {
  if (!appState) return;
  const u = appState.update;
  $('#app-version').textContent = `Версия ${appState.version}${appState.packaged ? '' : ' (запуск из исходников, обновления отключены)'}`;
  $('#app-update-status').textContent = updateStatusText(u);
  $('#app-update-check').hidden = !appState.packaged || u.status === 'ready';
  $('#app-update-check').disabled = u.status === 'checking' || u.status === 'downloading';
  $('#app-update-install').hidden = u.status !== 'ready';
}

if (APP) {
  document.body.classList.add('is-app');
  APP.get().then((s) => { appState = s; renderAppUpdate(); });
  APP.onState((s) => {
    appState = s;
    renderAppUpdate();
    if ($('#dlg-macro').open) updateKeyHint();
  });
  APP.onShowSettings(() => { if (!$('#dlg-settings').open) openSettings(); });
  $('#app-update-check').addEventListener('click', act(async () => { appState = await APP.checkUpdates(); renderAppUpdate(); }));
  $('#app-update-install').addEventListener('click', () => APP.installUpdate());
  $('#app-open-data').addEventListener('click', () => APP.openData());
}

// ---------- Вкладки: на телефоне внизу, на компьютере сверху (или всё на одной странице) ----------

const deskMQ = matchMedia('(min-width: 900px)');
// Stream Panel Lite (отдельное приложение или адрес /lite): две вкладки — «Эфир» (эфир, клипы, сцены,
// авто-категория) и «Звук». Остальные карточки скрыты, чата нет.
const LITE = /^\/lite\/?$/.test(location.pathname) || new URLSearchParams(location.search).has('lite');
const LITE_TABS = ['live', 'audio'];
const TAB_KEY = LITE ? 'liteTab' : 'tab';
if (LITE) {
  document.body.classList.add('lite');
  document.title = 'Stream Panel Lite';
  $('.brand span').textContent = 'Stream Panel Lite';
  const keep = new Map([[$('#start-card'), 'live'], [$('#outputs').closest('.card'), 'live'], [$('#moment-note').closest('.card'), 'live'],
    [$('#scenes').closest('.card'), 'live'], [$('#autocat-card'), 'live'], [$('#mixer').closest('.card'), 'audio']]);
  for (const el of document.querySelectorAll('main .card')) el.dataset.sec = keep.get(el) || 'none';
  for (const b of document.querySelectorAll('.tabbar button')) b.hidden = !LITE_TABS.includes(b.dataset.tab);
}
const deskMode = () => (LITE ? 'tabs' : localStorage.getItem('deskLayout') || 'tabs');
// Карточки и их исходные колонки — чтобы вернуть на место при выходе из режима вкладок
const CARDS = [...document.querySelectorAll('main .col:not(.col-chat) > .card')].filter((el) => el.dataset.sec !== 'none').map((el) => ({ el, home: el.parentElement }));

function setTab(tab) {
  if (LITE && !LITE_TABS.includes(tab)) tab = 'live';
  if (tab === 'chat' && deskMQ.matches && deskMode() === 'tabs') tab = 'live'; // на ПК чат и так виден
  document.body.dataset.tab = tab;
  localStorage.setItem(TAB_KEY, tab);
  for (const b of document.querySelectorAll('.tabbar button')) b.classList.toggle('active', b.dataset.tab === tab);
  if (tab === 'chat') { $('#chat-badge').hidden = true; scrollChat(true); }
  layoutDesk();
  syncMeters();
}

// Раскладывает карточки выбранной вкладки по колонкам: каждую — в самую короткую колонку
function layoutDesk() {
  const tabs = deskMQ.matches && deskMode() === 'tabs';
  document.body.classList.toggle('desk-tabs', tabs);
  const cols = $('main .cols');
  for (const c of CARDS) if (c.el.parentElement !== c.home) c.home.append(c.el);
  cols.querySelectorAll('.tcol').forEach((x) => x.remove());
  if (!tabs) return;
  document.documentElement.style.setProperty('--topbar-h', `${$('.topbar').offsetHeight}px`);
  const tab = document.body.dataset.tab;
  const shown = CARDS.filter((c) => c.el.dataset.sec === tab);
  const n = Math.max(1, Math.min(shown.length, Math.floor(cols.clientWidth / 440) || 1, 3));
  cols.style.setProperty('--tcols', n);
  const tcols = Array.from({ length: n }, () => h('div', { class: 'tcol' }));
  cols.append(...tcols);
  for (const c of shown) {
    const target = tcols.reduce((a, b) => (b.offsetHeight < a.offsetHeight ? b : a));
    target.append(c.el);
  }
}

let layoutTimer = null;
addEventListener('resize', () => { clearTimeout(layoutTimer); layoutTimer = setTimeout(layoutDesk, 150); });
deskMQ.addEventListener('change', () => setTab(document.body.dataset.tab));

for (const b of document.querySelectorAll('.tabbar button')) b.addEventListener('click', () => setTab(b.dataset.tab));
for (const r of document.querySelectorAll('[name=deskLayout]')) {
  r.addEventListener('change', () => { localStorage.setItem('deskLayout', r.value); setTab(document.body.dataset.tab); });
}
$(`#desk-${deskMode()}`).checked = true;
setTab(localStorage.getItem(TAB_KEY) || 'live');

// ---------- Текстовые источники ----------

const isTextKind = (kind) => kind.startsWith('text_');
const isText = (name) => S.allInputs.some((i) => i.name === name && isTextKind(i.kind));
const textEls = new Map();

function renderTexts() {
  const box = $('#texts');
  textEls.clear();
  const list = S.obs.connected ? S.allInputs.filter((i) => isTextKind(i.kind)) : [];
  if (!list.length) {
    box.replaceChildren(h('div', { class: 'empty' }, S.obs.connected
      ? 'Нет текстовых источников. Добавьте в OBS источник «Текст (GDI+)» или «Текст (FreeType 2)».'
      : 'OBS не подключён'));
    return;
  }
  box.replaceChildren(...list.map((inp) => {
    const ta = h('textarea', { rows: 2, 'aria-label': inp.name, placeholder: 'Пусто' });
    const save = h('button', { class: 'btn small primary', type: 'button', disabled: true }, 'Сохранить');
    const revert = h('button', { class: 'btn small', type: 'button', disabled: true }, 'Отменить');
    const ref = { ta, value: '', dirty: false };
    ref.setDirty = (v) => { ref.dirty = v; save.disabled = !v; revert.disabled = !v; };
    ta.addEventListener('input', () => ref.setDirty(ta.value !== ref.value));
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save.click(); });
    save.addEventListener('click', act(async () => {
      await obs('SetInputSettings', { inputName: inp.name, inputSettings: { text: ta.value } });
      ref.value = ta.value;
      ref.setDirty(false);
      toast('Текст обновлён', 'ok');
    }));
    revert.addEventListener('click', () => { ta.value = ref.value; ref.setDirty(false); });
    textEls.set(inp.name, ref);
    obs('GetInputSettings', { inputName: inp.name }).then((r) => updateText(inp.name, r.inputSettings.text ?? '')).catch(() => {});
    return h('div', { class: 'text-src' }, h('div', { class: 'name' }, inp.name), ta, h('div', { class: 'row-actions' }, revert, save));
  }));
}

function updateText(name, text) {
  const r = textEls.get(name);
  if (!r) return;
  r.value = text;
  if (!r.dirty && document.activeElement !== r.ta) r.ta.value = text;
  else if (r.ta.value === text) r.setDirty(false);
}

// ---------- Фильтры ----------

let filtersSource = null;
const openFilterSettings = new Set();

async function openFilters(source) {
  filtersSource = source;
  openFilterSettings.clear();
  $('#filters-title').textContent = `Фильтры: ${source}`;
  $('#filters-list').replaceChildren(h('div', { class: 'empty' }, 'Загрузка…'));
  $('#dlg-filters').showModal();
  await loadFilters().catch(toastErr);
}
$('#scene-filters').addEventListener('click', () => S.itemsScene && openFilters(S.itemsScene));

async function loadFilters() {
  const source = filtersSource;
  const { filters } = await obs('GetSourceFilterList', { sourceName: source });
  if (source !== filtersSource) return;
  const box = $('#filters-list');
  if (!filters.length) {
    box.replaceChildren(h('div', { class: 'empty' }, 'У источника нет фильтров. Добавьте их в OBS: правый клик по источнику → Фильтры.'));
    return;
  }
  box.replaceChildren(...filters.map((f) => {
    const id = `flt-${f.filterIndex}`;
    const settingsBox = h('div', { class: 'filter-settings', hidden: !openFilterSettings.has(f.filterName) });
    if (!settingsBox.hidden) renderFilterSettings(source, f, settingsBox).catch(toastErr);
    const toggleSettings = h('button', {
      class: 'btn small', type: 'button',
      onclick: async () => {
        if (settingsBox.hidden) {
          openFilterSettings.add(f.filterName);
          settingsBox.hidden = false;
          settingsBox.replaceChildren(h('div', { class: 'empty' }, 'Загрузка…'));
          await renderFilterSettings(source, f, settingsBox).catch(toastErr);
        } else {
          openFilterSettings.delete(f.filterName);
          settingsBox.hidden = true;
        }
      },
    }, 'Параметры');
    return h('div', { class: `row filter ${f.filterEnabled ? '' : 'off'}` },
      h('label', { class: 'name', for: id }, f.filterName, ' ', h('span', { class: 'kind' }, f.filterKind)),
      toggleSettings,
      h('label', { class: 'switch-label' },
        h('input', {
          type: 'checkbox', id, checked: f.filterEnabled,
          onchange: act(async (e) => {
            try {
              await obs('SetSourceFilterEnabled', { sourceName: source, filterName: f.filterName, filterEnabled: e.target.checked });
            } catch (err) { e.target.checked = f.filterEnabled; throw err; }
          }),
        }),
        h('span', { class: 'switch' })),
      settingsBox);
  }));
}

// Универсальный редактор: показывает простые параметры фильтра (числа, флажки, строки).
async function renderFilterSettings(source, f, box) {
  const [cur, def] = await Promise.all([
    obs('GetSourceFilter', { sourceName: source, filterName: f.filterName }),
    obs('GetSourceFilterDefaultSettings', { filterKind: f.filterKind }).catch(() => ({ defaultFilterSettings: {} })),
  ]);
  const settings = { ...def.defaultFilterSettings, ...cur.filterSettings };
  const fields = Object.entries(settings).filter(([, v]) => ['number', 'boolean', 'string'].includes(typeof v));
  if (!fields.length) { box.replaceChildren(h('div', { class: 'empty' }, 'Нет параметров, которые можно изменить отсюда')); return; }
  const set = (key, value) => obs('SetSourceFilterSettings', {
    sourceName: source, filterName: f.filterName, filterSettings: { [key]: value }, overlay: true,
  }).catch(toastErr);
  box.replaceChildren(...fields.map(([k, v]) => {
    if (typeof v === 'boolean') {
      return h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e) => set(k, e.target.checked) }), k);
    }
    if (typeof v === 'number') {
      return h('label', null, k, h('input', {
        type: 'number', step: 'any', value: v,
        onchange: (e) => { const n = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(n)) set(k, n); },
      }));
    }
    return h('label', null, k, h('input', { value: v, onchange: (e) => set(k, e.target.value) }));
  }));
}

// ---------- Кнопки-макросы ----------

const ACTIONS = {
  scene: { group: 'OBS', label: 'Сменить сцену', fields: [['scene', 'Сцена', 'scenes']] },
  source: { group: 'OBS', label: 'Показать / скрыть источник', fields: [['scene', 'Сцена', 'scenes'], ['source', 'Источник', 'sceneSources'], ['mode', 'Действие', { toggle: 'Переключить', show: 'Показать', hide: 'Скрыть' }]] },
  mute: { group: 'OBS', label: 'Звук: выключить / включить', fields: [['input', 'Источник звука', 'audio'], ['mode', 'Действие', { toggle: 'Переключить', mute: 'Выключить', unmute: 'Включить' }]] },
  volume: { group: 'OBS', label: 'Звук: громкость', fields: [['input', 'Источник звука', 'audio'], ['db', 'Громкость, дБ (0 — максимум)', 'number']], defaults: { db: -10 } },
  filter: { group: 'OBS', label: 'Фильтр: включить / выключить', fields: [['source', 'Источник или сцена', 'sources'], ['filter', 'Фильтр', 'filters'], ['mode', 'Действие', { toggle: 'Переключить', on: 'Включить', off: 'Выключить' }]] },
  text: { group: 'OBS', label: 'Текст: задать', fields: [['input', 'Текстовый источник', 'texts'], ['text', 'Текст', 'text']] },
  counter: { group: 'OBS', label: 'Текст: счётчик (+1, −1, сброс)', fields: [['input', 'Текстовый источник', 'texts'], ['step', 'Шаг (0 — сброс)', 'number']], defaults: { step: 1 } },
  media: { group: 'OBS', label: 'Медиа: видео / звук', fields: [['input', 'Медиа-источник', 'media'], ['action', 'Действие', { RESTART: 'С начала', PLAY: 'Играть', PAUSE: 'Пауза', STOP: 'Стоп' }]] },
  stream: { group: 'OBS', label: 'Эфир', fields: [['mode', 'Действие', { start: 'Начать', stop: 'Остановить', toggle: 'Переключить' }]] },
  record: { group: 'OBS', label: 'Запись', fields: [['mode', 'Действие', { start: 'Начать', stop: 'Остановить', toggle: 'Переключить', pause: 'Пауза / продолжить' }]] },
  replay: { group: 'OBS', label: 'Буфер повтора', fields: [['mode', 'Действие', { save: 'Сохранить повтор', toggle: 'Включить / выключить' }]] },
  vcam: { group: 'OBS', label: 'Виртуальная камера вкл/выкл', fields: [] },
  preview: { group: 'OBS', label: 'Studio Mode: сцена в превью', fields: [['scene', 'Сцена', 'scenes']] },
  transition: { group: 'OBS', label: 'Studio Mode: переход в эфир', fields: [] },
  hotkey: { group: 'OBS', label: 'Горячая клавиша OBS', fields: [['hotkey', 'Название', 'hotkeys']] },
  chat: { group: 'Twitch', label: 'Сообщение в чат', fields: [['text', 'Сообщение', 'text']] },
  title: { group: 'Twitch', label: 'Сменить название стрима', fields: [['text', 'Название', 'text']] },
  marker: { group: 'Twitch', label: 'Поставить маркер', fields: [['text', 'Описание', 'text']] },
  ad: { group: 'Twitch', label: 'Запустить рекламу', fields: [['length', 'Длительность', { 30: '30 с', 60: '1 мин', 90: '1,5 мин', 120: '2 мин', 180: '3 мин' }]] },
  moment: { group: 'Моменты', label: 'Отметить момент', fields: [['text', 'Заметка', 'text'], ['marker', 'Маркер Twitch', { yes: 'Да', no: 'Нет' }], ['replay', 'Сохранить повтор OBS', { no: 'Нет', yes: 'Да' }]] },
  goal: { group: 'Таймеры и цели', label: 'Цель или счётчик', fields: [['name', 'Название цели или счётчика', 'goals'], ['op', 'Действие', { add: 'Прибавить', sub: 'Отнять', set: 'Задать значение', reset: 'Сбросить в 0' }], ['step', 'Сколько прибавить / отнять', 'number'], ['value', 'Значение (для «Задать»)', 'number']], defaults: { op: 'add', step: 1 } },
  timer: { group: 'Таймеры и цели', label: 'Таймер', fields: [['name', 'Название таймера', 'timers'], ['op', 'Действие', { start: 'Запустить (нет таймера — создать)', toggle: 'Пауза / продолжить', pause: 'Пауза', restart: 'Заново с начала', reset: 'Сбросить', adjust: 'Добавить минуты' }], ['minutes', 'Минуты (для нового таймера, «Заново» или «Добавить»)', 'number']], defaults: { minutes: 5 } },
  clip: { group: 'Моменты', label: 'Клип Twitch', fields: [['duration', 'Длина, секунд (5–60)', 'number'], ['text', 'Название / заметка', 'text']], defaults: { duration: 30 } },
  shoutout: { group: 'Twitch', label: 'Шаут-аут', fields: [['login', 'Ник канала', 'text']] },
  announce: { group: 'Twitch', label: 'Объявление в чат', fields: [['text', 'Текст', 'text'], ['color', 'Цвет', { primary: 'Основной', purple: 'Фиолетовый', blue: 'Синий', green: 'Зелёный', orange: 'Оранжевый' }]] },
  chatMode: { group: 'Twitch', label: 'Режим чата', fields: [['mode', 'Режим', { emote: 'Только смайлы', followers: 'Только фолловеры', slow: 'Медленный', subs: 'Только сабы', unique: 'Без повторов' }], ['op', 'Действие', { toggle: 'Переключить', on: 'Включить', off: 'Выключить' }], ['seconds', 'Медленный: секунд между сообщениями', 'number']], defaults: { mode: 'emote', op: 'toggle', seconds: 30 } },
  clearChat: { group: 'Twitch', label: 'Очистить чат', fields: [] },
  reward: { group: 'Twitch', label: 'Награда за баллы', fields: [['reward', 'Название награды (созданной в панели)', 'text'], ['op', 'Действие', { toggle: 'Включить / выключить', on: 'Включить', off: 'Выключить', togglePause: 'Пауза / продолжить' }]], defaults: { op: 'toggle' } },
  tts: { group: 'Озвучка', label: 'Озвучка', fields: [['op', 'Действие', { togglePause: 'Пауза / продолжить', skip: 'Пропустить', clear: 'Очистить очередь', toggle: 'Приём вкл / выкл', say: 'Произнести текст', volume: 'Громкость' }], ['text', 'Текст (для «Произнести»)', 'text'], ['volume', 'Громкость, % (для «Громкость»)', 'number']], defaults: { op: 'togglePause', volume: 80 } },
  delay: { group: 'Прочее', label: 'Пауза', fields: [['ms', 'Миллисекунды', 'number']], defaults: { ms: 1000 } },
};

$('#macro-add-type').replaceChildren(...['OBS', 'Twitch', 'Озвучка', 'Моменты', 'Таймеры и цели', 'Прочее'].map((g) => h('optgroup', { label: g },
  Object.entries(ACTIONS).filter(([, a]) => a.group === g).map(([type, a]) => h('option', { value: type }, a.label)))));

function fillDl(id, names) {
  $(`#${id}`).replaceChildren(...[...new Set(names)].map((n) => h('option', { value: n })));
}
function fillDatalists() {
  fillDl('dl-scenes', S.scenes);
  fillDl('dl-sources', [...S.allInputs.map((i) => i.name), ...S.scenes]);
  fillDl('dl-audio', S.inputs.map((i) => i.name));
  fillDl('dl-texts', S.allInputs.filter((i) => isTextKind(i.kind)).map((i) => i.name));
  fillDl('dl-media', S.allInputs.filter((i) => MEDIA_KINDS.includes(i.kind)).map((i) => i.name));
  fillDl('dl-timers', timersList.map((t) => t.name));
  fillDl('dl-goals', (S.goals || []).map((g) => g.name));
}

// Состояние раздела кнопок
let deckEditing = false;
let currentPage = localStorage.getItem('deckPage');
const keyEls = new Map();
const armed = new Map();
let dragJustEnded = false;

const pageOf = () => {
  if (!S.pages.some((p) => p.id === currentPage)) currentPage = S.pages[0]?.id;
  return currentPage;
};
const setPage = (id) => { currentPage = id; localStorage.setItem('deckPage', id); renderDeck(); };
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);

async function saveMacros(list, pages = S.pages) {
  S.macros = list;
  S.pages = pages;
  renderDeck();
  await rpc({ type: 'macrosSave', macros: list, pages });
}

function renderPages() {
  const box = $('#deck-pages');
  box.hidden = !(S.pages.length > 1 || deckEditing);
  box.replaceChildren(...S.pages.map((p) => h('button', {
    type: 'button', class: `page-tab ${p.id === pageOf() ? 'active' : ''}`, 'data-page': p.id,
    onclick: () => setPage(p.id),
  }, p.name)));
  $('#deck-tools').hidden = !deckEditing;
}

function renderDeck() {
  const box = $('#deck');
  keyEls.clear();
  renderPages();
  box.classList.toggle('editing', deckEditing);
  $('#deck-edit').textContent = deckEditing ? 'Готово' : 'Изменить';
  const page = pageOf();
  const keys = S.macros.filter((m) => m.page === page).map((m) => {
    const k = h('button', {
      class: `key ${m.activeColor ? 'custom-lit' : ''}`, 'data-id': m.id,
      style: `--kc:${m.color};--ka:${m.activeColor || m.color}`,
      title: m.key ? `${m.name} — клавиша ${m.key}` : m.name,
    }, h('span', { class: 'ki' }, m.icon || '▶'), h('span', { class: 'kn' }, m.name || 'Без названия'),
    m.key ? h('span', { class: 'kk' }, m.key) : null);
    k.classList.toggle('lit', S.macroStates[m.id] === true);
    if (armed.has(m.id)) k.classList.add('armed');
    k.addEventListener('click', () => {
      if (!deckEditing) { pressMacro(m); return; }
      if (!dragJustEnded) openMacroEditor(m.id);
    });
    if (deckEditing) enableDrag(k);
    keyEls.set(m.id, k);
    return k;
  });
  if (deckEditing) {
    keys.push(h('button', { class: 'key add', onclick: () => openMacroEditor(null) },
      h('span', { class: 'ki' }, '+'), h('span', { class: 'kn' }, 'Новая кнопка')));
  } else if (!keys.length) {
    keys.push(h('div', { class: 'empty deck-hint' }, S.macros.length
      ? 'На этой странице пока нет кнопок. Нажмите «Изменить», чтобы добавить.'
      : 'Здесь будут ваши кнопки. Нажмите «Изменить», а затем «✨ Шаблоны», чтобы добавить готовые, или «+ Новая кнопка», чтобы собрать свою.'));
  }
  box.replaceChildren(...keys);
}
$('#deck-edit').addEventListener('click', () => { deckEditing = !deckEditing; renderDeck(); });

function updateMacroStates(states) {
  S.macroStates = states || {};
  for (const [id, k] of keyEls) k.classList.toggle('lit', S.macroStates[id] === true);
}

// Нажатие: с подтверждением, если оно включено (работает и для клавиш)
function pressMacro(m) {
  vibrate();
  const k = keyEls.get(m.id);
  if (m.confirm && !armed.has(m.id)) {
    k?.classList.add('armed');
    if (!k) toast(`«${m.name}»: нажмите ещё раз, чтобы подтвердить`);
    armed.set(m.id, setTimeout(() => { armed.delete(m.id); keyEls.get(m.id)?.classList.remove('armed'); }, 3000));
    return;
  }
  clearTimeout(armed.get(m.id));
  armed.delete(m.id);
  k?.classList.remove('armed');
  rpc({ type: 'macroRun', macroId: m.id }).catch(toastErr);
}

function onMacroRun({ id, state }) {
  const k = keyEls.get(id);
  if (!k) return;
  k.classList.remove('running', 'done', 'error');
  k.classList.add(state);
  if (state !== 'running') setTimeout(() => k.classList.remove(state), 1500);
}

// ---------- Перетаскивание (мышь и палец) ----------

function enableDrag(k) {
  k.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    let ghost = null;
    let off = null;
    const pageTabAt = (x, y) => document.elementFromPoint(x, y)?.closest('.page-tab');
    const move = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
        const r = k.getBoundingClientRect();
        off = { x: sx - r.left, y: sy - r.top };
        ghost = k.cloneNode(true);
        ghost.classList.add('ghost');
        ghost.style.width = `${r.width}px`;
        ghost.style.height = `${r.height}px`;
        document.body.append(ghost);
        k.classList.add('dragging');
      }
      ghost.style.transform = `translate(${ev.clientX - off.x}px, ${ev.clientY - off.y}px) scale(1.05)`;
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.key[data-id]');
      if (over && over !== k && over.parentNode === k.parentNode) {
        const all = [...k.parentNode.querySelectorAll('.key[data-id]')];
        if (all.indexOf(over) > all.indexOf(k)) over.after(k); else over.before(k);
      }
      for (const t of document.querySelectorAll('.page-tab.drop')) t.classList.remove('drop');
      const tab = pageTabAt(ev.clientX, ev.clientY);
      if (tab && tab.dataset.page !== pageOf()) tab.classList.add('drop');
    };
    const up = (ev) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      if (!ghost) return;
      ghost.remove();
      k.classList.remove('dragging');
      dragJustEnded = true;
      setTimeout(() => { dragJustEnded = false; }, 60);
      const tab = document.querySelector('.page-tab.drop');
      tab?.classList.remove('drop');
      if (tab && ev.type === 'pointerup') { moveToPage(k.dataset.id, tab.dataset.page); return; }
      reorderPage([...k.parentNode.querySelectorAll('.key[data-id]')].map((x) => x.dataset.id));
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  });
}

function reorderPage(ids) {
  const page = pageOf();
  const queue = ids.map((id) => S.macros.find((m) => m.id === id)).filter(Boolean);
  const list = S.macros.map((m) => (m.page === page ? queue.shift() : m));
  saveMacros(list).catch(toastErr);
}

function moveToPage(id, page) {
  const m = S.macros.find((x) => x.id === id);
  if (!m) return;
  saveMacros([...S.macros.filter((x) => x.id !== id), { ...m, page }])
    .then(() => toast(`Кнопка перенесена на «${S.pages.find((p) => p.id === page)?.name}»`, 'ok'))
    .catch(toastErr);
}

// ---------- Страницы ----------

// Окно с одним полем ввода (вместо prompt, который не работает в приложении).
function askText(title, label, value) {
  const dlg = $('#dlg-ask');
  const f = $('#ask-form');
  $('#ask-title').textContent = title;
  $('#ask-label').firstChild.textContent = label;
  f.value.value = value || '';
  dlg.returnValue = '';
  dlg.showModal();
  f.value.select();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? f.value.value : null), { once: true });
  });
}

$('#page-add').addEventListener('click', act(async () => {
  const name = await askText('Новая страница', 'Название', `Страница ${S.pages.length + 1}`);
  if (!name?.trim()) return;
  const p = { id: newId(), name: name.trim().slice(0, 30) };
  currentPage = p.id;
  localStorage.setItem('deckPage', p.id);
  await saveMacros(S.macros, [...S.pages, p]);
}));

$('#page-rename').addEventListener('click', act(async () => {
  const p = S.pages.find((x) => x.id === pageOf());
  const name = await askText('Переименовать страницу', 'Название', p.name);
  if (!name?.trim()) return;
  await saveMacros(S.macros, S.pages.map((x) => (x.id === p.id ? { ...x, name: name.trim().slice(0, 30) } : x)));
}));

$('#page-delete').addEventListener('click', act(async () => {
  if (S.pages.length < 2) throw new Error('Нельзя удалить единственную страницу');
  const p = S.pages.find((x) => x.id === pageOf());
  const n = S.macros.filter((m) => m.page === p.id).length;
  if (!confirm(n ? `Удалить страницу «${p.name}» и ${n} кноп. на ней?` : `Удалить страницу «${p.name}»?`)) return;
  await saveMacros(S.macros.filter((m) => m.page !== p.id), S.pages.filter((x) => x.id !== p.id));
}));

// ---------- Клавиши ----------

const KEY_NAMES = {
  Space: 'Пробел', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`', Up: '↑', Down: '↓', Left: '←', Right: '→',
};
function comboOf(e) {
  if (/^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/.test(e.code) || !e.code) return null;
  let k = e.code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num').replace(/^Arrow/, '');
  k = KEY_NAMES[k] || k;
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', k].filter(Boolean).join('+');
}

document.addEventListener('keydown', (e) => {
  if (e.repeat || document.querySelector('dialog[open]')) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  const c = comboOf(e);
  const m = c && S.macros.find((x) => x.key === c && !(APP && x.global));
  if (!m) return;
  e.preventDefault();
  pressMacro(m);
});

function updateKeyHint() {
  const key = $('#macro-key').value;
  const other = key && S.macros.find((m) => m.key === key && m.id !== editId);
  const hint = $('#macro-key-hint');
  const global = $('#macro-form').mglobal.checked;
  const failed = global && editId && appState?.globalFailed?.includes(editId);
  hint.classList.toggle('warn', !!other || !!failed);
  hint.textContent = other
    ? `Клавиша ${key} уже назначена кнопке «${other.name}». При сохранении она останется только у этой кнопки.`
    : failed ? `Не удалось занять ${key} во всей системе: сочетание занято другой программой или не поддерживается. Выберите другое.`
    : !key ? ''
    : global ? (APP ? 'Клавиша работает в любой программе, даже в игре, пока приложение Stream Panel запущено.' : 'Глобальная клавиша работает в приложении Stream Panel для Windows. В браузере — только пока окно панели активно.')
    : 'Клавиша работает, пока окно панели открыто и активно (в OBS — когда док в фокусе).';
}
$('#macro-form').mglobal.addEventListener('change', updateKeyHint);

$('#macro-key').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') return;
  e.preventDefault();
  e.stopPropagation(); // не закрывать диалог по Escape
  if (e.key === 'Escape') { e.target.blur(); return; }
  if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.shiftKey) { e.target.value = ''; updateKeyHint(); return; }
  const c = comboOf(e);
  if (c) { e.target.value = c; updateKeyHint(); }
});
$('#macro-key-clear').addEventListener('click', () => { $('#macro-key').value = ''; updateKeyHint(); });

// ---------- Подсветка ----------

const STATES = {
  auto: { label: 'Авто — по первому действию', fields: [] },
  none: { label: 'Не подсвечивать', fields: [] },
  muted: { label: 'Звук выключен', fields: [['input', 'Источник звука', 'audio']] },
  sourceVisible: { label: 'Источник показан', fields: [['scene', 'Сцена', 'scenes'], ['source', 'Источник', 'sceneSources']] },
  filterOn: { label: 'Фильтр включён', fields: [['source', 'Источник или сцена', 'sources'], ['filter', 'Фильтр', 'filters']] },
  scene: { label: 'Сцена в эфире', fields: [['scene', 'Сцена', 'scenes']] },
  streaming: { label: 'Идёт эфир', fields: [] },
  recording: { label: 'Идёт запись', fields: [] },
  replay: { label: 'Буфер повтора включён', fields: [] },
  vcam: { label: 'Виртуальная камера включена', fields: [] },
  ttsPaused: { label: 'Озвучка на паузе', fields: [] },
  ttsOff: { label: 'Приём озвучки выключен', fields: [] },
};
$('#macro-state-type').replaceChildren(...Object.entries(STATES).map(([v, s]) => h('option', { value: v }, s.label)));
$('#macro-state-type').addEventListener('change', (e) => { editState = { type: e.target.value }; renderStateFields(); });

let editState = { type: 'auto' };

function autoStateText() {
  const a = editActions[0];
  const map = { mute: 'звук выключен', source: 'источник показан', filter: 'фильтр включён', scene: 'эта сцена в эфире', stream: 'идёт эфир', record: 'идёт запись', vcam: 'виртуальная камера включена' };
  const t = a?.type === 'replay' ? (a.mode === 'toggle' ? 'буфер повтора включён' : null) : map[a?.type];
  return t ? `Кнопка будет гореть, когда ${t}.` : 'У первого действия нет состояния — кнопка не будет гореть.';
}

function renderStateFields() {
  const def = STATES[editState.type] || STATES.auto;
  $('#macro-state-type').value = editState.type in STATES ? editState.type : 'auto';
  $('#macro-state-fields').replaceChildren(...def.fields.map(([key, label, src]) => fieldInput(editState, key, label, src)));
  $('#macro-state-hint').textContent = editState.type === 'auto' ? autoStateText() : '';
}

// ---------- Редактор кнопки ----------

let editId = null;
let editActions = [];

function openMacroEditor(id) {
  editId = id;
  const m = (id && S.macros.find((x) => x.id === id)) || {
    name: '', icon: '', color: '#2a2a30', activeColor: '', confirm: false, key: '', state: { type: 'auto' }, actions: [], page: pageOf(),
  };
  editActions = JSON.parse(JSON.stringify(m.actions || []));
  editState = JSON.parse(JSON.stringify(m.state || { type: 'auto' }));
  const f = $('#macro-form');
  f.mname.value = m.name;
  f.icon.value = m.icon;
  f.color.value = m.color;
  f.useActive.checked = !!m.activeColor;
  f.activeColor.value = m.activeColor || '#dc2626';
  f.confirm.checked = !!m.confirm;
  f.mkey.value = m.key || '';
  f.mglobal.checked = !!m.global;
  $('#macro-page').replaceChildren(...S.pages.map((p) => h('option', { value: p.id, selected: p.id === (m.page || pageOf()) }, p.name)));
  for (const b of ['#macro-delete', '#macro-dup', '#macro-left', '#macro-right']) $(b).hidden = !id;
  fillDatalists();
  if (S.obs.connected) obs('GetHotkeyList').then((r) => fillDl('dl-hotkeys', r.hotkeys)).catch(() => {});
  renderMacroActions();
  renderStateFields();
  updateKeyHint();
  $('#dlg-macro').returnValue = '';
  $('#dlg-macro').showModal();
}

function collectEditor() {
  const f = $('#macro-form');
  return {
    id: editId || newId(),
    page: f.mpage.value || pageOf(),
    name: f.mname.value.trim(),
    icon: f.icon.value.trim(),
    color: f.color.value,
    activeColor: f.useActive.checked ? f.activeColor.value : '',
    confirm: f.confirm.checked,
    key: f.mkey.value,
    global: f.mglobal.checked,
    state: editState,
    actions: editActions,
  };
}

// Новая или изменённая кнопка встаёт на своё место; клавиша остаётся только у неё.
function withMacro(list, m, afterId) {
  const out = list.map((x) => (x.key && x.key === m.key && x.id !== m.id ? { ...x, key: '' } : x));
  const i = out.findIndex((x) => x.id === m.id);
  if (i >= 0) out[i] = m;
  else if (afterId) out.splice(out.findIndex((x) => x.id === afterId) + 1, 0, m);
  else out.push(m);
  return out;
}

function dynamicList(label, a, key, load) {
  const id = `dl-x-${Math.random().toString(36).slice(2)}`;
  const dl = h('datalist', { id });
  const input = h('input', {
    list: id, value: a[key] ?? '',
    oninput: (e) => { a[key] = e.target.value; },
    onfocus: () => load().then((names) => dl.replaceChildren(...names.map((n) => h('option', { value: n })))).catch(() => {}),
  });
  return h('label', null, label, input, dl);
}

function fieldInput(a, key, label, src) {
  if (src && typeof src === 'object') {
    if (!(key in a)) a[key] = Object.keys(src)[0];
    return h('label', null, label, h('select', { onchange: (e) => { a[key] = e.target.value; if (a === editActions[0]) renderStateFields(); } },
      Object.entries(src).map(([v, t]) => h('option', { value: v, selected: String(a[key]) === v }, t))));
  }
  if (src === 'number') {
    return h('label', null, label, h('input', {
      type: 'number', step: 'any', value: a[key] ?? '',
      oninput: (e) => { a[key] = e.target.value === '' ? 0 : Number(e.target.value); },
    }));
  }
  if (src === 'text') {
    return h('label', null, label, h('input', { value: a[key] ?? '', maxlength: 500, oninput: (e) => { a[key] = e.target.value; } }));
  }
  if (src === 'filters') {
    return dynamicList(label, a, key, async () => (a.source ? (await obs('GetSourceFilterList', { sourceName: a.source })).filters.map((f) => f.filterName) : []));
  }
  if (src === 'sceneSources') {
    return dynamicList(label, a, key, async () => (a.scene ? (await obs('GetSceneItemList', { sceneName: a.scene })).sceneItems.map((it) => it.sourceName) : []));
  }
  return h('label', null, label, h('input', { list: `dl-${src}`, value: a[key] ?? '', oninput: (e) => { a[key] = e.target.value; } }));
}

function renderMacroActions() {
  const box = $('#macro-actions');
  if (editState.type === 'auto') $('#macro-state-hint').textContent = autoStateText();
  if (!editActions.length) {
    box.replaceChildren(h('div', { class: 'empty' }, 'Добавьте действия ниже: они выполнятся по порядку.'));
    return;
  }
  box.replaceChildren(...editActions.map((a, idx) => {
    const def = ACTIONS[a.type] || { label: a.type, fields: [] };
    const move = (d) => {
      const j = idx + d;
      if (j < 0 || j >= editActions.length) return;
      [editActions[idx], editActions[j]] = [editActions[j], editActions[idx]];
      renderMacroActions();
    };
    const fields = def.fields.map(([key, label, src]) => fieldInput(a, key, label, src));
    return h('div', { class: 'act' },
      h('div', { class: 'act-head' },
        h('span', { class: 'n' }, `${idx + 1}.`), h('span', { class: 't' }, def.label),
        h('button', { type: 'button', title: 'Выше', onclick: () => move(-1) }, '↑'),
        h('button', { type: 'button', title: 'Ниже', onclick: () => move(1) }, '↓'),
        h('button', { type: 'button', title: 'Удалить действие', onclick: () => { editActions.splice(idx, 1); renderMacroActions(); } }, '×')),
      fields.length ? h('div', { class: 'act-fields' }, fields) : null);
  }));
}

$('#macro-add').addEventListener('click', () => {
  const type = $('#macro-add-type').value;
  editActions.push({ type, ...(ACTIONS[type].defaults || {}) });
  renderMacroActions();
  $('#macro-actions').lastElementChild?.scrollIntoView({ block: 'nearest' });
});

$('#dlg-macro').addEventListener('close', act(async () => {
  if ($('#dlg-macro').returnValue !== 'save') return;
  await saveMacros(withMacro(S.macros, collectEditor()));
  toast('Кнопка сохранена', 'ok');
}));

$('#macro-delete').addEventListener('click', act(async () => {
  if (!confirm('Удалить эту кнопку?')) return;
  $('#dlg-macro').close();
  await saveMacros(S.macros.filter((m) => m.id !== editId));
}));

$('#macro-dup').addEventListener('click', act(async () => {
  const m = collectEditor();
  const copy = { ...JSON.parse(JSON.stringify(m)), id: newId(), name: `${m.name || 'Кнопка'} (копия)`.slice(0, 40), key: '' };
  $('#dlg-macro').close();
  await saveMacros(withMacro(withMacro(S.macros, m), copy, m.id));
  toast('Копия создана', 'ok');
  openMacroEditor(copy.id);
}));

function moveMacro(d) {
  const ids = S.macros.filter((m) => m.page === pageOf()).map((m) => m.id);
  const i = ids.indexOf(editId);
  const j = i + d;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  reorderPage(ids);
}
$('#macro-left').addEventListener('click', () => moveMacro(-1));
$('#macro-right').addEventListener('click', () => moveMacro(1));

// ---------- Шаблоны ----------

const findName = (list, re) => list.find((n) => re.test(n)) || list[0] || '';

function templates() {
  const audio = S.inputs.map((i) => i.name);
  const texts = S.allInputs.filter((i) => isTextKind(i.kind)).map((i) => i.name);
  const mic = findName(audio, /mic|микро|aux/i);
  const desk = findName(audio, /desktop|рабоч|стол|пк/i);
  const scene = (re) => findName(S.scenes, re);
  const cam = findName(S.allInputs.map((i) => i.name), /cam|веб|камер/i);
  const deaths = findName(texts, /смерт|death|счёт|счет/i);
  return [
    { icon: '🎙️', name: 'Микрофон', color: '#065f46', activeColor: '#b91c1c', desc: 'Выключить / включить микрофон. Горит красным, пока выключен', actions: [{ type: 'mute', input: mic, mode: 'toggle' }] },
    { icon: '🔈', name: 'Звук ПК', color: '#155e75', activeColor: '#b91c1c', desc: 'Выключить / включить звук рабочего стола', actions: [{ type: 'mute', input: desk, mode: 'toggle' }] },
    { icon: '🎬', name: 'Начало стрима', color: '#6d28d9', confirm: true, desc: 'Заставка, запуск эфира и приветствие в чат', actions: [{ type: 'scene', scene: scene(/начал|старт|start|intro|скоро/i) }, { type: 'stream', mode: 'start' }, { type: 'delay', ms: 15000 }, { type: 'chat', text: 'Стрим начался! Всем привет 👋' }], state: { type: 'streaming' } },
    { icon: '☕', name: 'Перерыв', color: '#b45309', desc: 'Сцена перерыва, микрофон выкл, сообщение в чат', actions: [{ type: 'scene', scene: scene(/перерыв|break|brb|отош/i) }, { type: 'mute', input: mic, mode: 'mute' }, { type: 'chat', text: 'Небольшой перерыв, скоро вернусь!' }] },
    { icon: '▶️', name: 'Вернулся', color: '#15803d', desc: 'Обратно в игру и микрофон вкл', actions: [{ type: 'scene', scene: scene(/игра|game|основ|main/i) }, { type: 'mute', input: mic, mode: 'unmute' }] },
    { icon: '👋', name: 'Конец стрима', color: '#374151', confirm: true, desc: 'Финальная сцена, прощание и остановка эфира через 15 с', actions: [{ type: 'scene', scene: scene(/конец|end|outro|финал/i) }, { type: 'chat', text: 'Спасибо, что были с нами! До встречи 💜' }, { type: 'delay', ms: 15000 }, { type: 'stream', mode: 'stop' }], state: { type: 'none' } },
    { icon: '📷', name: 'Вебка', color: '#0e7490', desc: 'Показать / скрыть вебкамеру в текущей сцене', actions: [{ type: 'source', scene: S.program || S.scenes[0] || '', source: cam, mode: 'toggle' }] },
    { icon: '💀', name: 'Смерть +1', color: '#991b1b', desc: 'Прибавить 1 к счётчику в текстовом источнике', actions: [{ type: 'counter', input: deaths, step: 1 }] },
    { icon: '↩️', name: 'Смерть −1', color: '#57534e', desc: 'Отнять 1, если нажали случайно', actions: [{ type: 'counter', input: deaths, step: -1 }] },
    { icon: '📍', name: 'Момент', color: '#7c3aed', desc: 'Отметить момент для монтажа', actions: [{ type: 'moment', marker: 'yes', replay: 'no' }] },
    { icon: '✂️', name: 'Клип 30 с', color: '#1e3a8a', desc: 'Клип Twitch из последних 30 секунд', actions: [{ type: 'clip', duration: 30 }] },
    { icon: '🔴', name: 'Запись', color: '#7f1d1d', activeColor: '#dc2626', desc: 'Начать / остановить запись. Горит, пока идёт запись', actions: [{ type: 'record', mode: 'toggle' }] },
    { icon: '💾', name: 'Сохранить повтор', color: '#334155', desc: 'Сохранить последние секунды из буфера повтора', actions: [{ type: 'replay', mode: 'save' }], state: { type: 'replay' } },
    { icon: '📢', name: 'Реклама 60 с', color: '#854d0e', confirm: true, desc: 'Запустить рекламу на Twitch', actions: [{ type: 'ad', length: '60' }] },
  ];
}

$('#tpl-open').addEventListener('click', () => {
  $('#templates').replaceChildren(...templates().map((t) => h('button', {
    type: 'button', class: 'tpl',
    onclick: act(async () => {
      const m = {
        id: newId(), page: pageOf(), name: t.name, icon: t.icon, color: t.color, activeColor: t.activeColor || '',
        confirm: !!t.confirm, key: '', state: t.state || { type: 'auto' }, actions: t.actions,
      };
      $('#dlg-templates').close();
      await saveMacros([...S.macros, m]);
      toast('Кнопка добавлена — проверьте сцены и источники', 'ok');
      openMacroEditor(m.id);
    }),
  }, h('span', { class: 'ti', style: `background:${t.color}` }, t.icon), h('b', null, t.name), h('small', null, t.desc))));
  $('#dlg-templates').showModal();
});

// ---------- Экспорт и импорт ----------

$('#macros-export').addEventListener('click', () => {
  const data = { app: 'stream-panel', version: 1, exportedAt: new Date().toISOString(), pages: S.pages, macros: S.macros };
  const a = h('a', {
    href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })),
    download: `stream-panel-buttons-${new Date().toISOString().slice(0, 10)}.json`,
  });
  document.body.append(a);
  a.click();
  a.remove();
});

let pendingImport = null;
$('#macros-import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', act(async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch { throw new Error('Это не файл кнопок (ошибка JSON)'); }
  if (Array.isArray(data)) data = { pages: [], macros: data };
  if (!Array.isArray(data?.macros)) throw new Error('В файле нет кнопок');
  pendingImport = { pages: Array.isArray(data.pages) ? data.pages : [], macros: data.macros };
  $('#import-info').textContent = `В файле ${data.macros.length} кноп. на ${Math.max(1, pendingImport.pages.length)} стр. Добавить их к вашим кнопкам или заменить все текущие?`;
  $('#dlg-import').returnValue = '';
  $('#dlg-import').showModal();
}));

$('#dlg-import').addEventListener('close', act(async () => {
  const mode = $('#dlg-import').returnValue;
  const data = pendingImport;
  pendingImport = null;
  if (!data || (mode !== 'add' && mode !== 'replace')) return;
  if (mode === 'replace') {
    if (!confirm('Все текущие кнопки будут удалены. Продолжить?')) return;
    await saveMacros(data.macros, data.pages.length ? data.pages : [{ id: 'main', name: 'Основные' }]);
  } else {
    // Страницы с тем же названием объединяем, остальные добавляем; id делаем новыми, занятые клавиши снимаем.
    const pages = [...S.pages];
    const pageMap = {};
    for (const p of data.pages) {
      const same = pages.find((x) => x.name === p.name);
      if (same) pageMap[p.id] = same.id;
      else { const np = { id: newId(), name: p.name }; pages.push(np); pageMap[p.id] = np.id; }
    }
    const usedKeys = new Set(S.macros.map((m) => m.key).filter(Boolean));
    const added = data.macros.map((m) => ({
      ...m, id: newId(), page: pageMap[m.page] || pageOf(), key: m.key && !usedKeys.has(m.key) ? m.key : '',
    }));
    await saveMacros([...S.macros, ...added], pages);
  }
  toast('Кнопки загружены', 'ok');
}));

// ---------- Опросы и прогнозы ----------

let pollView = null;
let predView = null;

function choiceEditor(min, max, maxlength, word) {
  const box = h('div', { class: 'choices' });
  const add = h('button', { type: 'button', class: 'btn small' }, `+ ${word}`);
  const sync = () => {
    add.disabled = box.children.length >= max;
    [...box.querySelectorAll('input')].forEach((inp, i) => { inp.placeholder = `${word[0].toUpperCase()}${word.slice(1)} ${i + 1}`; });
  };
  const row = () => {
    const del = h('button', { type: 'button', class: 'btn small', title: 'Убрать' }, '×');
    const r = h('div', { class: 'choice-row' }, h('input', { maxlength }), del);
    del.addEventListener('click', () => { if (box.children.length > min) { r.remove(); sync(); } });
    return r;
  };
  add.addEventListener('click', () => { if (box.children.length < max) { box.append(row()); sync(); } });
  for (let i = 0; i < min; i++) box.append(row());
  sync();
  return { box, add, values: () => [...box.querySelectorAll('input')].map((i) => i.value) };
}

const selectOf = (opts, def) => h('select', null, opts.map(([v, t]) => h('option', { value: v, selected: v === def }, t)));
const DURATIONS = [[30, '30 с'], [60, '1 мин'], [120, '2 мин'], [180, '3 мин'], [300, '5 мин'], [600, '10 мин'], [900, '15 мин'], [1800, '30 мин']];

function renderInteractive() {
  const st = S.twitch;
  let note = $('#ia-note');
  if (!note) { note = h('p', { id: 'ia-note', class: 'muted' }); $('#interactive-card h2').after(note); }
  note.hidden = !(st.loggedIn && st.interactiveError);
  note.textContent = st.interactiveError
    ? `Twitch ответил: «${st.interactiveError}». Опросы и прогнозы доступны только компаньонам и партнёрам Twitch.` : '';

  if (!st.loggedIn) {
    pollView = predView = null;
    $('#poll').replaceChildren(h('div', { class: 'empty' }, 'Войдите в Twitch, чтобы запускать опросы и прогнозы.'));
    $('#prediction').replaceChildren();
    return;
  }
  if (st.poll) { pollView = 'live'; renderPollLive(st.poll); }
  else if (pollView !== 'form') { pollView = 'form'; renderPollForm(); }
  if (st.prediction) { predView = 'live'; renderPredictionLive(st.prediction); }
  else if (predView !== 'form') { predView = 'form'; renderPredictionForm(); }
}

function renderPollForm() {
  const title = h('input', { maxlength: 60, placeholder: 'Например: Во что играем дальше?' });
  const ch = choiceEditor(2, 5, 25, 'вариант');
  const dur = selectOf(DURATIONS.slice(1), 120);
  // голосование за баллы: включается переключателем, цену голоса задаёт стример (запоминается)
  const saved = JSON.parse(localStorage.getItem('pollPoints') || '{}');
  const pts = h('input', { type: 'number', min: 1, max: 1000000, step: 1, value: saved.amount || 100, 'aria-label': 'Цена дополнительного голоса в баллах' });
  const ptsOn = h('input', { type: 'checkbox', checked: !!saved.on });
  const ptsRow = h('label', { class: 'field' }, h('span', null, 'Баллов за каждый доп. голос'), pts,
    h('small', { class: 'muted' }, 'Первый голос у зрителя бесплатный, каждый следующий стоит эту сумму баллов канала.'));
  const syncPts = () => { ptsRow.hidden = !ptsOn.checked; };
  ptsOn.onchange = syncPts; syncPts();
  $('#poll').replaceChildren(h('div', { class: 'interactive' },
    h('h3', null, '📊 Опрос'),
    h('label', { class: 'field' }, h('span', null, 'Вопрос'), title),
    h('div', { class: 'field' }, h('span', null, 'Варианты (2–5)'), ch.box), h('div', null, ch.add),
    h('div', { class: 'inline' },
      h('label', { class: 'field' }, h('span', null, 'Длительность'), dur)),
    h('label', { class: 'switch-label' }, ptsOn, h('span', { class: 'switch' }), '💎 Голосование за баллы канала'),
    ptsRow,
    h('button', {
      class: 'btn primary',
      onclick: act(async () => {
        const amount = Math.round(Number(pts.value));
        if (ptsOn.checked && !(amount >= 1 && amount <= 1000000)) throw new Error('Укажите цену голоса: от 1 до 1 000 000 баллов');
        localStorage.setItem('pollPoints', JSON.stringify({ on: ptsOn.checked, amount: amount >= 1 ? amount : saved.amount || 100 }));
        await tw('createPoll', { title: title.value, choices: ch.values(), duration: Number(dur.value), pointsPerVote: ptsOn.checked ? amount : 0 });
        toast('Опрос запущен', 'ok');
      }),
    }, 'Запустить опрос')));
}

const POLL_STATUS = { COMPLETED: 'Завершён', TERMINATED: 'Завершён досрочно', ARCHIVED: 'Скрыт', MODERATED: 'Удалён модерацией', INVALID: 'Ошибка' };

function renderPollLive(p) {
  const total = p.choices.reduce((a, c) => a + c.votes, 0);
  const max = Math.max(0, ...p.choices.map((c) => c.votes));
  const active = p.status === 'ACTIVE';
  $('#poll').replaceChildren(h('div', { class: 'interactive' },
    h('div', { class: 'ia-title' },
      h('b', null, '📊 ', p.title),
      h('small', active && p.endsAt ? { 'data-ends': p.endsAt } : null, active ? '' : POLL_STATUS[p.status] || p.status)),
    ...p.choices.map((c) => {
      const pct = total ? (c.votes / total) * 100 : 0;
      return h('div', { class: `opt ${!active && max > 0 && c.votes === max ? 'win' : ''}` },
        h('div', { class: 'fill', style: `width:${pct}%` }), h('span', null, c.title),
        h('small', null, `${c.votes}${p.pointsPerVote && c.pointsVotes ? ` (💎 ${c.pointsVotes})` : ''} · ${Math.round(pct)}%`));
    }),
    h('small', { class: 'muted' }, `Всего голосов: ${total}`,
      p.pointsPerVote ? ` · 💎 за баллы: ${p.choices.reduce((a, c) => a + (c.pointsVotes || 0), 0)} (по ${p.pointsPerVote.toLocaleString('ru-RU')} баллов за голос)` : ''),
    h('div', { class: 'tw-actions' },
      active && confirmButton(h('button', { class: 'btn' }, 'Завершить'), 'Точно завершить?', () => tw('endPoll', { status: 'TERMINATED' })),
      active && confirmButton(h('button', { class: 'btn' }, 'Завершить и скрыть'), 'Точно?', () => tw('endPoll', { status: 'ARCHIVED' })),
      !active && h('button', { class: 'btn primary', onclick: act(() => tw('dismissPoll')) }, 'Новый опрос'))));
}

function renderPredictionForm() {
  const title = h('input', { maxlength: 45, placeholder: 'Например: Пройду босса с первой попытки?' });
  const ch = choiceEditor(2, 10, 25, 'исход');
  const win = selectOf(DURATIONS, 120);
  $('#prediction').replaceChildren(h('div', { class: 'interactive' },
    h('h3', null, '🔮 Прогноз (ставки баллами канала)'),
    h('label', { class: 'field' }, h('span', null, 'Вопрос'), title),
    h('div', { class: 'field' }, h('span', null, 'Исходы (2–10)'), ch.box), h('div', null, ch.add),
    h('label', { class: 'field' }, h('span', null, 'Время на ставки'), win),
    h('button', {
      class: 'btn primary',
      onclick: act(async () => {
        await tw('createPrediction', { title: title.value, outcomes: ch.values(), window: Number(win.value) });
        toast('Прогноз запущен', 'ok');
      }),
    }, 'Запустить прогноз')));
}

function renderPredictionLive(p) {
  const totalPts = p.outcomes.reduce((a, o) => a + o.points, 0);
  const open = p.status === 'ACTIVE' || p.status === 'LOCKED';
  const statusText = { ACTIVE: '', LOCKED: 'Ставки закрыты — выберите победителя', RESOLVED: 'Итог подведён', CANCELED: 'Отменён, баллы возвращены' }[p.status] ?? p.status;
  $('#prediction').replaceChildren(h('div', { class: 'interactive' },
    h('div', { class: 'ia-title' },
      h('b', null, '🔮 ', p.title),
      h('small', p.status === 'ACTIVE' && p.locksAt ? { 'data-ends': p.locksAt, 'data-prefix': 'Ставки ещё ' } : null, statusText)),
    ...p.outcomes.map((o, i) => {
      const pct = totalPts ? (o.points / totalPts) * 100 : 0;
      const color = o.color === 'PINK' || (!o.color && i === 1) ? 'pink' : i === 0 || o.color === 'BLUE' ? 'blue' : '';
      return h('div', { class: `opt ${color} ${p.winningOutcomeId === o.id ? 'win' : ''}` },
        h('div', { class: 'fill', style: `width:${pct}%` }),
        h('span', null, o.title),
        h('small', null, `${o.users} чел · ${o.points.toLocaleString('ru-RU')} б.`),
        open && confirmButton(h('button', { class: 'btn small' }, 'Победил'), 'Точно?',
          () => tw('endPrediction', { status: 'RESOLVED', winningOutcomeId: o.id })));
    }),
    h('div', { class: 'tw-actions' },
      p.status === 'ACTIVE' && h('button', { class: 'btn', onclick: act(() => tw('endPrediction', { status: 'LOCKED' })) }, 'Закрыть ставки'),
      open && confirmButton(h('button', { class: 'btn' }, 'Отменить и вернуть баллы'), 'Точно отменить?', () => tw('endPrediction', { status: 'CANCELED' })),
      !open && h('button', { class: 'btn primary', onclick: act(() => tw('dismissPrediction')) }, 'Новый прогноз'))));
}

// Обратный отсчёт для опросов и прогнозов
setInterval(() => {
  for (const el of document.querySelectorAll('[data-ends]')) {
    const left = Math.max(0, Number(el.dataset.ends) - Date.now());
    el.textContent = `${el.dataset.prefix || 'Осталось '}${fmtTime(left).replace(/^00:/, '')}`;
  }
}, 1000);

// ---------- Озвучка и алерты ----------
// Короткий пульт: что звучит, очередь, пауза, пропуск, громкость, проверка алертов.
// Всё остальное (голоса, свои картинки и звуки, награды) — на странице /tts.

const ttsCtl = (op, extra) => rpc({ type: 'ttsControl', op, ...extra });
const ttsRefs = {};

function renderTts() {
  const box = $('#tts');
  const playerUrl = `http://localhost:${S.settings.port || 3000}/player`;
  const urlInput = h('input', { value: playerUrl, readonly: true, 'aria-label': 'Адрес плеера для OBS' });
  const copy = h('button', {
    class: 'btn small', type: 'button',
    onclick: async () => {
      try { await navigator.clipboard.writeText(playerUrl); } catch { urlInput.select(); document.execCommand('copy'); }
      toast('Ссылка скопирована', 'ok');
    },
  }, 'Копировать');
  ttsRefs.status = h('p', { class: 'muted tts-status' });
  ttsRefs.now = h('div', { class: 'tts-now' });
  ttsRefs.enabled = h('button', { class: 'btn small', type: 'button', title: 'Принимать сообщения из чата', onclick: act(() => ttsCtl('toggle')) }, 'Приём');
  ttsRefs.pause = h('button', { class: 'btn small', type: 'button', onclick: act(() => ttsCtl('togglePause')) }, '⏸ Пауза');
  ttsRefs.volume = h('input', { type: 'range', min: 0, max: 100, 'aria-label': 'Громкость озвучки', onchange: (e) => ttsCtl('volume', { volume: Number(e.target.value) }).catch(toastErr) });
  ttsRefs.volLabel = h('b');
  const say = h('input', { maxlength: 300, placeholder: 'Озвучить текст…', autocomplete: 'off', 'aria-label': 'Текст для озвучки' });
  const tests = [['follow', 'Фоллов'], ['sub', 'Подписка'], ['resub', 'Продление'], ['subgift', 'Подарок'], ['cheer', 'Битсы'], ['raid', 'Рейд']];
  box.replaceChildren(
    ttsRefs.status,
    ttsRefs.now,
    h('div', { class: 'tw-actions' },
      ttsRefs.enabled, ttsRefs.pause,
      h('button', { class: 'btn small', type: 'button', onclick: act(() => ttsCtl('skip')) }, '⏭ Пропустить'),
      h('button', { class: 'btn small', type: 'button', title: 'Очистить очередь', onclick: act(() => ttsCtl('clear')) }, '🗑 Очередь')),
    h('label', { class: 'field tts-vol' }, h('span', null, 'Громкость ', ttsRefs.volLabel), ttsRefs.volume),
    h('form', {
      class: 'chat-form',
      onsubmit: act(async (e) => {
        e.preventDefault();
        if (!say.value.trim()) return;
        await ttsCtl('say', { text: say.value.trim(), displayName: 'Панель' });
        say.value = '';
      }),
    }, say, h('button', { class: 'btn' }, '🔊')),
    h('details', { class: 'tts-more' },
      h('summary', null, 'Плеер для OBS и проверка алертов'),
      h('p', { class: 'muted' }, 'Добавьте в OBS источник «Браузер» с этим адресом, 1920×1080, и включите «Управлять аудио через OBS». Плеер озвучивает чат и показывает алерты.'),
      h('div', { class: 'copy-row' }, urlInput, copy),
      h('div', { class: 'tw-actions' }, tests.map(([k, l]) => h('button', {
        class: 'btn small', type: 'button',
        onclick: act(async () => {
          const players = await rpc({ type: 'testAlert', kind: k });
          if (!players) toast('Плеер сейчас не открыт ни в OBS, ни в браузере', 'err');
        }),
      }, l)))));
  updateTts();
}

function updateTts() {
  const t = S.tts;
  if (!t || !ttsRefs.status) return;
  const chat = t.chat || {};
  const chatText = chat.status === 'connected' ? `читаю чат #${chat.channel}`
    : chat.channel ? `чат #${chat.channel}: ${chat.status === 'connecting' ? 'подключение…' : chat.detail || 'нет связи'}`
      : 'канал не задан — войдите в Twitch';
  ttsRefs.status.textContent = `${t.players ? `Плеер: ${t.players} шт.` : 'Плеер не открыт'} · ${chatText}`;
  ttsRefs.status.classList.toggle('warn', !t.players);
  ttsRefs.now.replaceChildren(t.current
    ? h('span', null, '🔊 ', h('b', null, t.current.displayName || ''), ' ', t.current.text || '')
    : h('span', { class: 'muted' }, 'Тишина'),
  t.queue ? h('span', { class: 'tts-queue' }, `в очереди: ${t.queue}`) : '');
  ttsRefs.enabled.classList.toggle('on', !!t.enabled);
  ttsRefs.enabled.textContent = t.enabled ? '✓ Приём' : 'Приём выкл';
  ttsRefs.pause.classList.toggle('on', !!t.paused);
  ttsRefs.pause.textContent = t.paused ? '▶ Продолжить' : '⏸ Пауза';
  if (document.activeElement !== ttsRefs.volume) ttsRefs.volume.value = t.volume;
  ttsRefs.volLabel.textContent = `${t.volume}%`;
}

// ---------- Шаут-ауты и модерация ----------

const CHAT_MODES = [
  ['emote_mode', 'Только смайлы'],
  ['follower_mode', 'Только фолловеры'],
  ['slow_mode', 'Медленный 30 с'],
  ['subscriber_mode', 'Только сабы'],
  ['unique_chat_mode', 'Без повторов'],
];
let chatModes = null;
let modLoaded = false;

async function loadChatModes() {
  try { chatModes = await tw('getChatSettings', {}); } catch { chatModes = null; }
  renderMod();
}

function renderMod() {
  const box = $('#mod');
  const st = S.twitch || {};
  if (!st.loggedIn) {
    modLoaded = false;
    box.replaceChildren(h('p', { class: 'muted' }, 'Войдите в Twitch (карточка выше), чтобы делать шаут-ауты и управлять чатом.'));
    return;
  }
  if (!modLoaded) { modLoaded = true; loadChatModes(); }
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  const so = S.settings.shoutout || {};
  const login = h('input', { placeholder: 'ник канала', autocomplete: 'off', 'aria-label': 'Ник для шаут-аута' });
  const saveSo = (patch) => rpc({ type: 'shoutoutSettings', shoutout: patch }).catch(toastErr);
  box.replaceChildren(
    h('form', {
      class: 'chat-form',
      onsubmit: act(async (e) => {
        e.preventDefault();
        const name = login.value.trim().replace(/^@/, '');
        if (!name) return;
        const u = await rpc({ type: 'shoutout', params: { login: name } });
        login.value = '';
        toast(`Шаут-аут: ${u?.name || name}`, 'ok');
      }),
    }, login, h('button', { class: 'btn primary' }, '📣 Шаут-аут')),
    h('h3', null, 'Режимы чата'),
    h('div', { class: 'mode-chips' }, chatModes
      ? CHAT_MODES.map(([k, l]) => h('button', {
        class: `btn small${chatModes[k] ? ' on' : ''}`, type: 'button', 'aria-pressed': String(!!chatModes[k]),
        onclick: act(async () => {
          const patch = { [k]: !chatModes[k] };
          if (k === 'slow_mode' && patch[k]) patch.slow_mode_wait_time = 30;
          chatModes = await tw('updateChatSettings', { settings: patch });
          renderMod();
        }),
      }, l))
      : h('p', { class: 'muted' }, 'Нет доступа к настройкам чата — войдите в Twitch заново (нужны новые разрешения).')),
    h('div', { class: 'tw-actions' },
      h('button', {
        class: 'btn small', type: 'button',
        onclick: act(async () => {
          const text = await askText('Объявление в чат', 'Текст (выделяется цветом)', '');
          if (text?.trim()) await tw('announce', { message: text.trim() });
        }),
      }, '📢 Объявление'),
      h('button', {
        class: 'btn small danger', type: 'button',
        onclick: act(async () => { if (confirm('Очистить весь чат?')) await tw('clearChat', {}); }),
      }, '🧹 Очистить чат')),
    h('details', { class: 'tts-more' },
      h('summary', null, 'Настройки шаут-аутов'),
      h('label', { class: 'switch-label' }, h('input', { type: 'checkbox', checked: !!so.autoRaid, onchange: (e) => saveSo({ autoRaid: e.target.checked }) }), h('span', { class: 'switch' }), 'Авто-шаут-аут при рейде'),
      h('label', { class: 'switch-label' }, h('input', { type: 'checkbox', checked: !!so.announce, onchange: (e) => saveSo({ announce: e.target.checked }) }), h('span', { class: 'switch' }), 'Писать объявление в чат'),
      h('label', { class: 'field' }, h('span', null, 'Текст объявления: {name}, {login}, {game}'),
        h('input', { value: so.text || '', maxlength: 400, onchange: (e) => saveSo({ text: e.target.value }) })),
      h('label', { class: 'field' }, h('span', null, 'Команда модераторов в чате (пусто — выключена)'),
        h('input', { value: so.command || '', maxlength: 20, placeholder: '!so', onchange: (e) => saveSo({ command: e.target.value }) }))));
}

// Меню действий над сообщением чата: нажмите на сообщение.
let chatMenu = null;
function closeChatMenu() { chatMenu?.remove(); chatMenu = null; }
document.addEventListener('click', (e) => { if (chatMenu && !chatMenu.contains(e.target) && !e.target.closest('.msg')) closeChatMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeChatMenu(); });

function openChatMenu(m, el) {
  closeChatMenu();
  if (!S.twitch?.loggedIn) return;
  const own = m.userId && m.userId === S.twitch.user?.id;
  const item = (label, fn, cls = '') => h('button', { class: `btn small ${cls}`, type: 'button', onclick: act(async () => { closeChatMenu(); await fn(); }) }, label);
  const timeout = (sec, label) => item(label, async () => {
    await tw('ban', { userId: m.userId, duration: sec, reason: 'Тайм-аут из панели' });
    toast(`${m.user}: тайм-аут ${label}`, 'ok');
  });
  chatMenu = h('div', { class: 'chat-menu', role: 'menu' },
    h('div', { class: 'chat-menu-head' }, h('b', null, m.user), m.login && m.login !== m.user.toLowerCase() ? ` (${m.login})` : ''),
    item('🔊 Озвучить', () => ttsCtl('say', { text: m.text, displayName: m.user })),
    own ? '' : item('📣 Шаут-аут', async () => { const u = await rpc({ type: 'shoutout', params: { userId: m.userId, login: m.login } }); toast(`Шаут-аут: ${u?.name || m.user}`, 'ok'); }),
    m.id && !m.deleted ? item('🗑 Удалить сообщение', () => tw('deleteMessage', { messageId: m.id })) : '',
    own ? '' : h('div', { class: 'chat-menu-row' }, timeout(60, '1 мин'), timeout(600, '10 мин'), timeout(3600, '1 ч')),
    own ? '' : item('⛔ Бан', async () => {
      if (!confirm(`Забанить ${m.user}?`)) return;
      await tw('ban', { userId: m.userId, reason: 'Бан из панели' });
      toast(`${m.user} забанен`, 'ok');
    }, 'danger'),
    m.login ? item('🔇 Запретить озвучку', async () => { await ttsCtl('ban', { login: m.login }); toast(`${m.user} больше не озвучивается`, 'ok'); }) : '');
  document.body.append(chatMenu);
  const r = el.getBoundingClientRect();
  const w = chatMenu.offsetWidth, hgt = chatMenu.offsetHeight;
  chatMenu.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + 20))}px`;
  chatMenu.style.top = `${r.bottom + hgt + 8 < innerHeight ? r.bottom + 4 : Math.max(8, r.top - hgt - 4)}px`;
}

function onChatDelete(info) {
  for (const el of $('#chat').children) {
    const m = el._msg;
    if (!m) continue;
    if (info.all || (info.ids && info.ids.includes(m.id)) || (info.userId && m.userId === info.userId)) {
      m.deleted = true;
      el.classList.add('deleted');
    }
  }
}

// Награды за баллы: «выполнено» или «вернуть баллы» прямо из ленты событий.
function rewardButtons(e) {
  if (e.kind !== 'reward' || !e.redemptionId) return '';
  if (e.status && e.status !== 'UNFULFILLED') {
    return h('span', { class: 'ev-status' }, e.status === 'FULFILLED' ? '✓ выполнено' : '↩ баллы возвращены');
  }
  const set = (status) => act(async () => { await tw('redemption', { rewardId: e.rewardId, redemptionId: e.redemptionId, status }); });
  return h('span', { class: 'ev-actions' },
    h('button', { class: 'btn small', type: 'button', title: 'Отметить выполненной', onclick: set('FULFILLED') }, '✓'),
    h('button', { class: 'btn small', type: 'button', title: 'Отменить и вернуть баллы зрителю', onclick: set('CANCELED') }, '↩'));
}

function onRedemptionStatus({ redemptionId, status }) {
  for (const el of $('#events').children) {
    if (el._ev?.redemptionId !== redemptionId) continue;
    el._ev.status = status;
    el.replaceWith(eventLine(el._ev));
    return;
  }
}

// ---------- Моменты и клипы ----------

const fmtSec = (sec) => fmtTime(sec * 1000);
const dateTime = (ts) => new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const sessionLabel = (m) => (m.sessionStart ? `Эфир ${dateTime(m.sessionStart)}` : `Вне эфира · ${new Date(m.at).toLocaleDateString('ru-RU')}`);

for (const [id, key] of [['#opt-marker', 'optMarker'], ['#opt-replay', 'optReplay']]) {
  const el = $(id);
  if (localStorage.getItem(key) != null) el.checked = localStorage.getItem(key) === '1';
  el.addEventListener('change', () => localStorage.setItem(key, el.checked ? '1' : '0'));
}

// Длина клипа: общая для всех устройств, хранится на сервере.
let clipLen = 30;
let clipLimits = { min: 5, max: 60 };
const CLIP_PRESETS = [10, 15, 20, 30, 45, 60];

function setClipLimits({ duration, min, max }) {
  clipLimits = { min, max };
  const r = $('#clip-range');
  r.min = min;
  r.max = max;
  $('#clip-presets').replaceChildren(...CLIP_PRESETS.filter((p) => p >= min && p <= max).map((p) => h('button', {
    type: 'button', class: 'btn small', 'data-len': p,
    onclick: () => saveClipDuration(p),
  }, `${p} с`)));
  setClipDuration(duration);
}

function setClipDuration(d) {
  clipLen = d;
  $('#clip-range').value = d;
  $('#clip-len').textContent = `${d} с`;
  for (const b of document.querySelectorAll('#clip-presets button')) b.classList.toggle('active', Number(b.dataset.len) === d);
}

let clipSaveTimer = null;
function saveClipDuration(d) {
  setClipDuration(d);
  clearTimeout(clipSaveTimer);
  clipSaveTimer = setTimeout(() => rpc({ type: 'clipDefault', duration: d }).catch(toastErr), 250);
}
$('#clip-range').addEventListener('input', (e) => saveClipDuration(Number(e.target.value)));

async function addMoment(clip) {
  const note = $('#moment-note').value.trim();
  const m = await rpc({ type: 'moment', params: { note, clip, clipDuration: clipLen, marker: $('#opt-marker').checked, replay: $('#opt-replay').checked } });
  $('#moment-note').value = '';
  const where = m.streamTime != null ? `${fmtTime(m.streamTime)} эфира` : m.recordTime != null ? `${fmtTime(m.recordTime)} записи` : 'без эфира и записи';
  toast(clip ? `Клип ${clipLen} с: ${where}` : `Момент отмечен: ${where}`, 'ok');
  for (const w of m.warnings || []) toast(w, 'err');
}
$('#btn-moment').addEventListener('click', act(() => addMoment(false)));
$('#btn-clip').addEventListener('click', act(() => addMoment(true)));
$('#moment-note').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-moment').click(); });

// Длинные списки показываем по 5 последних — остальное по кнопке
const LIST_LIMIT = 5;
const listOpen = new Set();
function limited(list, key) {
  return listOpen.has(key) ? list : list.slice(0, LIST_LIMIT);
}
function moreButton(list, key, rerender) {
  if (list.length <= LIST_LIMIT) return null;
  const open = listOpen.has(key);
  return h('button', { class: 'btn small more-btn', type: 'button', onclick: () => { open ? listOpen.delete(key) : listOpen.add(key); rerender(); } },
    open ? 'Свернуть' : `Показать все (${list.length})`);
}

function renderMoments() {
  const box = $('#moments');
  const list = S.moments;
  $('#moments-count').textContent = list.length ? `Отметки: ${list.length}` : 'Отметки';
  for (const id of ['#moments-copy', '#moments-csv', '#moments-clear']) $(id).disabled = !list.length;
  if (box.contains(document.activeElement) && document.activeElement.classList.contains('note')) return; // не мешаем печатать
  if (!list.length) {
    box.replaceChildren(h('div', { class: 'empty' }, 'Пока пусто. «Отметить момент» запомнит время для монтажа.'));
    return;
  }
  const out = [];
  let lastSession;
  for (const m of limited(list, 'moments')) {
    const label = sessionLabel(m);
    if (label !== lastSession) { out.push(h('div', { class: 'moment-session' }, label)); lastSession = label; }
    const meta = [
      m.recordTime != null && `запись ${fmtTime(m.recordTime)}`,
      m.vodTime != null && `в записи эфира ${fmtSec(m.vodTime)}`,
      clock(m.at),
    ].filter(Boolean).join(' · ');
    const note = h('input', {
      class: 'note', value: m.note, placeholder: 'Добавить заметку…', maxlength: 200,
      onchange: (e) => rpc({ type: 'momentUpdate', momentId: m.id, patch: { note: e.target.value } }).catch(toastErr),
      onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
    });
    const c = m.clip;
    const extra = [
      c?.status === 'processing' && h('span', null, `🎬 Клип${c.duration ? ` ${c.duration} с` : ''} обрабатывается…`),
      c?.status === 'ready' && h('a', { href: c.url, target: '_blank', rel: 'noopener' }, `🎬 Открыть клип${c.duration ? ` (${c.duration} с)` : ''}`),
      c?.status === 'ready' && h('a', { href: c.editUrl, target: '_blank', rel: 'noopener' }, 'Обрезать / название'),
      m.auto && h('span', { class: 'auto', title: `Оценка ${m.auto.score} из 100` }, `🤖 ${m.auto.reason || 'автомомент'}`),
      m.replaySaved && h('span', null, '💾 Повтор сохранён'),
      ...(m.warnings || []).map((w) => h('span', { class: 'warn' }, w)),
    ].filter(Boolean);
    out.push(h('div', { class: 'moment' },
      h('span', { class: `t ${m.streamTime == null ? 'none' : ''}`, title: 'Время от начала эфира' }, m.streamTime != null ? fmtTime(m.streamTime) : 'вне эфира'),
      note,
      h('button', {
        class: 'del', title: 'Удалить отметку',
        onclick: act(() => rpc({ type: 'momentDelete', momentId: m.id })),
      }, '×'),
      h('span', { class: 'meta' }, meta),
      h('div', { class: 'extra' }, extra)));
  }
  box.replaceChildren(...out, moreButton(list, 'moments', renderMoments) || '');
}

// ---------- Анализатор: автомоменты ----------

const HL_KINDS = {
  funny: '😂 Смешное', epic: '🔥 Эпичное', scary: '😱 Неожиданное', sad: '😢 Грустное',
  hype: '💬 Всплеск чата', loud: '🎙 Громкий голос', event: '🎉 Рейды, сабы, биты',
};
const HL_WORDS = { funny: '😂 Смешное', epic: '🔥 Эпичное', scary: '😱 Неожиданное', sad: '😢 Грустное', clip: '🎬 Просьба клипа' };
S.hl = null;

const saveHl = (patch) => rpc({ type: 'highlightsSettings', settings: patch }).catch(toastErr);

function renderHighlights() {
  const s = S.hl;
  if (!s) return;
  const focused = (el) => document.activeElement === el;
  $('#hl').classList.toggle('off', !s.enabled);
  $('#hl-on').checked = s.enabled;
  $('#hl-marker').checked = s.marker;
  $('#hl-replay').checked = s.replay;
  $('#hl-clip').checked = s.clip;
  if (!focused($('#hl-sens'))) $('#hl-sens').value = s.sensitivity;
  $('#hl-sens-val').textContent = s.sensitivity;
  for (const [id, key] of [['#hl-cooldown', 'cooldown'], ['#hl-max', 'maxPerStream'], ['#hl-cliplen', 'clipDuration']]) {
    if (!focused($(id))) $(id).value = s[key];
  }
  $('#hl-usemic').checked = s.useMic;
  $('#hl-kinds').replaceChildren(...Object.entries(HL_KINDS).map(([k, title]) => h('label', null,
    h('input', { type: 'checkbox', checked: !!s.kinds[k], onchange: (e) => saveHl({ kinds: { [k]: e.target.checked } }) }), title)));
  renderHlMic();
  const words = $('#hl-words');
  if (!words.contains(document.activeElement)) {
    words.replaceChildren(h('div', null, 'Свои слова и смайлы канала, через запятую:'),
      ...Object.entries(HL_WORDS).map(([k, title]) => h('label', null, title,
        h('input', { value: (s.words[k] || []).join(', '), placeholder: k === 'clip' ? 'например: клипаем, в клип' : 'например: эмоут канала', onchange: (e) => saveHl({ words: { [k]: e.target.value } }) }))));
  }
}

const focusedEl = (el) => document.activeElement === el;

function renderHlMic() {
  const sel = $('#hl-mic');
  if (!S.hl || focusedEl(sel)) return;
  const names = (S.inputs || []).map((i) => i.name);
  if (S.hl.mic && !names.includes(S.hl.mic)) names.unshift(S.hl.mic);
  sel.replaceChildren(h('option', { value: '' }, 'Найти по названию (Mic, Микрофон…)'), ...names.map((n) => h('option', { value: n }, n)));
  sel.value = S.hl.mic;
}
function renderHlStatus(st) {
  if (!st) return;
  const thr = st.threshold ?? 58;
  const fill = $('#hl-fill');
  fill.style.width = `${Math.min(100, st.score || 0)}%`;
  fill.classList.toggle('hot', (st.score || 0) >= thr);
  $('#hl-thr').style.left = `${thr}%`;
  let text;
  if (!st.enabled) text = 'Анализатор выключен';
  else if (!st.live) text = 'Ждём эфира — анализ идёт только во время стрима';
  else text = st.reason ? `${st.score}/100 · ${st.reason}` : 'Спокойно';
  if (st.enabled && st.live && st.count) text += ` · автомоментов за эфир: ${st.count}`;
  $('#hl-reason').textContent = text;
}

$('#hl-on').addEventListener('change', (e) => saveHl({ enabled: e.target.checked }));
$('#hl-marker').addEventListener('change', (e) => saveHl({ marker: e.target.checked }));
$('#hl-replay').addEventListener('change', (e) => {
  if (e.target.checked) toast('Повтор сохранится, только если в OBS запущен буфер повтора', 'ok');
  saveHl({ replay: e.target.checked });
});
$('#hl-clip').addEventListener('change', (e) => {
  if (e.target.checked && !confirm('Автоклипы Twitch видны всем на вашем канале, и панель не может их удалить — только вы вручную на Twitch. Включить?')) {
    e.target.checked = false;
    return;
  }
  saveHl({ clip: e.target.checked });
});
$('#hl-sens').addEventListener('input', (e) => { $('#hl-sens-val').textContent = e.target.value; });
$('#hl-sens').addEventListener('change', (e) => saveHl({ sensitivity: Number(e.target.value) }));
$('#hl-cooldown').addEventListener('change', (e) => saveHl({ cooldown: Number(e.target.value) }));
$('#hl-max').addEventListener('change', (e) => saveHl({ maxPerStream: Number(e.target.value) }));
$('#hl-cliplen').addEventListener('change', (e) => saveHl({ clipDuration: Number(e.target.value) }));
$('#hl-mic').addEventListener('change', (e) => saveHl({ mic: e.target.value }));
$('#hl-mic').addEventListener('focus', renderHlMic);
$('#hl-usemic').addEventListener('change', (e) => saveHl({ useMic: e.target.checked }));
$('#hl-test').addEventListener('click', act(async () => {
  await rpc({ type: 'highlightsTest' });
  toast('Пробный автомомент добавлен в список', 'ok');
}));

// ---------- Клипы на потом: стример просит клип голосом или в чате ----------

S.clipRequests = [];

function renderClipRequests() {
  const list = S.clipRequests;
  const done = list.filter((r) => r.done).length;
  $('#creq-count').textContent = list.length ? `🎬 Клипы на потом: ${list.length - done} из ${list.length}` : '🎬 Клипы на потом';
  $('#creq-clear').disabled = !done;
  const box = $('#creq-list');
  if (!list.length) {
    $('#creq-timeline').hidden = true;
    box.replaceChildren(h('div', { class: 'empty' }, 'Скажите «клип» вслух или в чате — момент попадёт сюда. После стрима нарежьте и отметьте галочкой.'));
    return;
  }
  renderClipTimeline();
  const out = [];
  let lastSession;
  for (const r of limited(list, 'creq')) {
    const label = sessionLabel(r);
    if (label !== lastSession) { out.push(h('div', { class: 'moment-session' }, label)); lastSession = label; }
    const meta = [
      r.vodTime != null && `в записи эфира ${fmtSec(r.vodTime)}`,
      r.recordTime != null && `запись ${fmtTime(r.recordTime)}`,
      clock(r.at),
      r.source === 'chat' ? (r.user ? `💬 ${r.user} в чате` : '💬 из чата') : '🎙 голосом',
      r.askedDuration && `⏱ ${r.askedDuration} с${r.askedRaw !== r.askedDuration ? ` (просили ${r.askedRaw} с, Twitch: 5–60 с)` : ''}`,
    ].filter(Boolean).join(' · ');
    const c = r.clip;
    const extra = [
      c?.status === 'processing' && h('span', null, `🎬 Клип${c.duration ? ` ${c.duration} с` : ''} обрабатывается…`),
      c?.status === 'ready' && h('a', { href: c.url, target: '_blank', rel: 'noopener' }, `🎬 Открыть клип${c.duration ? ` (${c.duration} с)` : ''}`),
      c?.status === 'ready' && h('a', { href: c.editUrl, target: '_blank', rel: 'noopener' }, 'Обрезать / название'),
      r.replaySaved && h('span', null, '💾 Повтор сохранён'),
      c?.status !== 'ready' && r.vodUrl && h('a', { href: r.vodUrl, target: '_blank', rel: 'noopener', title: 'Откроется запись за 30 секунд до просьбы — нажмите «Клип» в плеере Twitch' }, '▶ Открыть запись эфира и сделать клип'),
      ...(r.warnings || []).map((w) => h('span', { class: 'warn' }, w)),
    ].filter(Boolean);
    out.push(h('div', { class: `moment creq-item${r.done ? ' done' : ''}`, 'data-req': r.requestId },
      h('input', {
        type: 'checkbox', class: 'chk', checked: r.done, title: 'Клип сделан',
        onchange: (e) => rpc({ type: 'clipRequestDone', requestId: r.requestId, done: e.target.checked }).catch(toastErr),
      }),
      h('span', { class: `t ${r.streamTime == null ? 'none' : ''}`, title: 'Время от начала эфира' }, r.streamTime != null ? fmtTime(r.streamTime) : 'вне эфира'),
      h('span', { class: 'phrase' }, r.phrase ? `«${r.phrase}»` : 'Просьба клипа'),
      h('button', { class: 'del', title: 'Удалить', onclick: act(() => rpc({ type: 'clipRequestDelete', requestId: r.requestId })) }, '×'),
      h('span', { class: 'meta' }, meta),
      extra.length && h('div', { class: 'extra' }, extra)));
  }
  box.replaceChildren(...out, moreButton(list, 'creq', renderClipRequests) || '');
}

// Таймлайн последнего эфира: точки — просьбы клипа (оранжевые — ждут, зелёные — готово)
function renderClipTimeline() {
  const tl = $('#creq-timeline');
  const last = S.clipRequests.find((r) => r.sessionStart);
  if (!last) { tl.hidden = true; return; }
  const items = S.clipRequests.filter((r) => r.sessionStart === last.sessionStart && r.streamTime != null);
  const liveNow = S.clipRequests[0]?.sessionStart === last.sessionStart && S.twitch?.stream?.live;
  const total = Math.max(liveNow ? Date.now() - last.sessionStart : 0, ...items.map((r) => r.streamTime)) * 1.02 || 1;
  tl.hidden = false;
  tl.replaceChildren(
    h('div', { class: 'line' }),
    ...items.map((r) => h('button', {
      class: `dot${r.done ? ' done' : ''}`, style: `left:${(r.streamTime / total) * 100}%`,
      title: `${fmtTime(r.streamTime)} — ${r.phrase || 'просьба клипа'}${r.done ? ' (готово)' : ''}`,
      onclick: () => {
        const row = document.querySelector(`[data-req="${r.requestId}"]`);
        if (!row) return;
        row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        row.classList.remove('flash');
        void row.offsetWidth;
        row.classList.add('flash');
      },
    })),
    h('span', { class: 'lbl' }, '0:00'),
    h('span', { class: 'lbl end' }, fmtTime(total / 1.02)));
}

// Что делать по просьбе стримера: отдельно от автомоментов
function setCreqSettings(s) {
  S.creq = s;
  $('#creq-replay').checked = s.replay;
  $('#creq-clip').checked = s.clip;
  $('#creq-len-wrap').hidden = !s.clip;
  $('#creq-fb-wrap').hidden = !s.clip;
  $('#creq-fallback').checked = !!s.liveFallback;
  if (document.activeElement !== $('#creq-cliplen')) $('#creq-cliplen').value = s.clipDuration;
  $('#creq-cmd').checked = !!s.chatCommand;
  $('#creq-cmd-more').hidden = !s.chatCommand;
  $('#creq-cmd-who').value = s.chatWho || 'mods';
  if (document.activeElement !== $('#creq-cmd-delay')) $('#creq-cmd-delay').value = s.chatDelay ?? 5;
  $('#creq-cmd-reply').checked = s.chatReply !== false;
}
const saveCreq = (patch) => rpc({ type: 'clipRequestsSettings', settings: patch }).catch(toastErr);
$('#creq-replay').addEventListener('change', (e) => {
  if (e.target.checked) toast('Повтор сохранится, только если в OBS запущен буфер повтора', 'ok');
  saveCreq({ replay: e.target.checked });
});
$('#creq-clip').addEventListener('change', (e) => {
  if (e.target.checked && !confirm('По вашей просьбе «клип» панель сразу создаст клип Twitch. Клипы видны всем на канале, и панель не может их удалить — только вы вручную на Twitch. Включить?')) {
    e.target.checked = false;
    return;
  }
  saveCreq({ clip: e.target.checked });
});
$('#creq-cliplen').addEventListener('change', (e) => saveCreq({ clipDuration: Number(e.target.value) }));
$('#creq-fallback').addEventListener('change', (e) => saveCreq({ liveFallback: e.target.checked }));
$('#creq-cmd').addEventListener('change', (e) => saveCreq({ chatCommand: e.target.checked }));
$('#creq-cmd-who').addEventListener('change', (e) => {
  if (e.target.value === 'all' && !confirm('Команду !!клип смогут писать все зрители — клипы Twitch видны всем на канале, а удалить их можно только вручную. Включить для всех?')) {
    e.target.value = S.creq?.chatWho || 'mods';
    return;
  }
  saveCreq({ chatWho: e.target.value });
});
$('#creq-cmd-delay').addEventListener('change', (e) => saveCreq({ chatDelay: Number(e.target.value) }));
$('#creq-cmd-reply').addEventListener('change', (e) => saveCreq({ chatReply: e.target.checked }));

$('#creq-add').addEventListener('click', act(async () => {
  const r = await rpc({ type: 'clipRequest', params: { phrase: '', source: 'voice', force: true } });
  if (!r) toast('Просьба уже отмечена несколько секунд назад', 'ok');
}));
$('#creq-clear').addEventListener('click', act(() => rpc({ type: 'clipRequestsClearDone' })));

// Распознавание голоса — в браузере Chrome или Edge (Web Speech API).
// Слушает тот компьютер или телефон, где включён переключатель.
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const voice = { rec: null, on: false, heard: '' };
const CLIP_HINT = /клип|clip/i;

function voiceStatus(text, cls = '') {
  const st = $('#creq-voice-st');
  st.className = `creq-st ${cls}`;
  st.replaceChildren(...[text].flat());
}

function voiceUnavailable() {
  const url = `http://127.0.0.1:${location.port || 80}/`;
  voiceStatus(APP
    ? ['В приложении распознавание голоса не работает — откройте панель в ', h('a', { href: url, target: '_blank', rel: 'noopener' }, 'Chrome или Edge'), ' и включите там']
    : 'Этот браузер не умеет распознавать речь — откройте панель в Chrome или Edge', 'err');
}

// Chrome сам обрывает распознавание: раз в минуту, после тишины, при сбое связи с сервисом Google,
// в свёрнутой вкладке, когда микрофон занят другой вкладкой. Переключатель от этого НЕ выключается:
// панель переподключается сама (с паузой, растущей до 30 с). Выключается только при запрете микрофона.
const VOICE_BACKOFF = [400, 2000, 5000, 10000, 30000];
let voiceRetry = null;
let voiceFails = 0;
let voiceLockRelease = null;

function voiceLater(reason) {
  clearTimeout(voiceRetry);
  const wait = VOICE_BACKOFF[Math.min(voiceFails, VOICE_BACKOFF.length - 1)];
  voiceFails++;
  if (reason) voiceStatus(`${reason} — переподключаюсь через ${Math.round(wait / 1000) || 1} с`, 'warn');
  voiceRetry = setTimeout(() => { voiceRetry = null; voiceStart(); }, wait);
}

async function micDenied() {
  try { return (await navigator.permissions.query({ name: 'microphone' })).state === 'denied'; } catch { return false; }
}

// Слушать должна одна вкладка панели: две вкладки отбирают микрофон друг у друга и обе обрываются
async function voiceLock() {
  if (voiceLockRelease || !navigator.locks) return true;
  return new Promise((ok) => {
    navigator.locks.request('stream-panel-voice', { ifAvailable: true }, (lock) => {
      if (!lock) { ok(false); return undefined; }
      ok(true);
      return new Promise((release) => { voiceLockRelease = release; });
    }).catch(() => ok(true));
  });
}

async function voiceStart() {
  // в приложении Electron у распознавания речи нет доступа к сервису Google — только Chrome или Edge
  if (!Recognition || APP) { voiceUnavailable(); $('#creq-listen').checked = false; return; }
  voice.on = true;
  if (voice.rec || voiceRetry) return;
  if (!(await voiceLock())) { voiceStatus('Голос уже слушает другая вкладка панели — здесь включится, когда ту закроют', 'warn'); voiceLater(); return; }
  if (!voice.on || voice.rec) return;
  const rec = new Recognition();
  rec.lang = 'ru-RU';
  rec.continuous = true;
  // Промежуточный текст: окончательный Chrome отдаёт, только когда фраза закончилась, — при сплошной речи
  // через 10–30 с после слова. Ловим «клип» сразу, ждём до 2,5 с остаток фразы («клип 15 секунд»)
  // и сообщаем серверу, сколько прошло с момента слова, — клип заканчивается на самом слове.
  rec.interimResults = true;
  const heardAt = new Map(); // номер фразы → когда впервые услышали «клип»
  const sent = new Set();
  const latest = new Map(); // номер фразы → самый свежий текст
  const own = () => S.hl?.words?.clip || [];
  const isClip = (t) => CLIP_HINT.test(t) || own().some((w) => t.toLowerCase().includes(w));
  const send = (i, text) => {
    if (sent.has(i)) return;
    sent.add(i);
    rpc({ type: 'clipRequest', params: { phrase: text, source: 'voice', agoMs: Date.now() - heardAt.get(i) } }).catch(toastErr);
  };
  let failed = '';
  rec.onresult = (e) => {
    voiceFails = 0;
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      const text = res[0].transcript.trim();
      if (!text) continue;
      latest.set(i, text);
      if (isClip(text) && !heardAt.has(i)) {
        heardAt.set(i, Date.now());
        setTimeout(() => send(i, latest.get(i) || text), 2500);
      }
      if (res.isFinal) {
        voice.heard = text;
        voiceStatus(`Слушаю… «${text.slice(-60)}»`, 'on');
        if (heardAt.has(i)) send(i, text);
      }
    }
  };
  rec.onerror = async (e) => {
    if (e.error === 'no-speech' || e.error === 'aborted') { failed = e.error === 'aborted' ? 'Распознавание прервано' : ''; return; }
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      if (await micDenied()) {
        voiceStop();
        $('#creq-listen').checked = false;
        localStorage.setItem('clipVoice', '0');
        voiceStatus('Нет доступа к микрофону — разрешите его браузеру (значок 🔒 слева от адреса)', 'err');
        return;
      }
      failed = document.hidden ? 'Вкладка свёрнута, Chrome не дал микрофон' : 'Chrome не дал микрофон';
    } else if (e.error === 'network') failed = 'Нет связи с сервисом распознавания Google';
    else if (e.error === 'audio-capture') failed = 'Микрофон не найден или занят';
    else failed = `Ошибка распознавания (${e.error})`;
  };
  rec.onend = () => {
    voice.rec = null;
    if (!voice.on) return;
    if (failed) voiceLater(failed);
    else { voiceFails = 0; voiceRetry = setTimeout(() => { voiceRetry = null; voiceStart(); }, 400); }
  };
  try {
    rec.start();
    voice.rec = rec;
    voiceStatus(voice.heard ? `Слушаю… «${voice.heard.slice(-60)}»` : 'Слушаю… скажите «клип»', 'on');
  } catch { voiceLater('Не удалось запустить распознавание'); }
}

function voiceStop() {
  voice.on = false;
  clearTimeout(voiceRetry);
  voiceRetry = null;
  voiceFails = 0;
  voice.rec?.stop();
  voice.rec = null;
  voiceLockRelease?.();
  voiceLockRelease = null;
  voiceStatus('');
}

// вкладку снова открыли — подхватываем сразу, не дожидаясь паузы
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && voice.on && !voice.rec) { clearTimeout(voiceRetry); voiceRetry = null; voiceFails = 0; voiceStart(); }
});

$('#creq-listen').addEventListener('change', (e) => {
  localStorage.setItem('clipVoice', e.target.checked ? '1' : '0');
  if (e.target.checked) voiceStart(); else voiceStop();
});
if (localStorage.getItem('clipVoice') === '1' && Recognition && !APP) {
  $('#creq-listen').checked = true;
  voiceStart();
}

function momentsText() {
  const lines = [];
  let lastSession;
  for (const m of [...S.moments].reverse()) {
    const label = sessionLabel(m);
    if (label !== lastSession) { if (lines.length) lines.push(''); lines.push(label); lastSession = label; }
    const t = m.streamTime != null ? fmtTime(m.streamTime) : clock(m.at);
    const parts = [m.recordTime != null && `запись ${fmtTime(m.recordTime)}`, m.vodTime != null && `в записи эфира ${fmtSec(m.vodTime)}`, m.clip?.url].filter(Boolean);
    lines.push(`${t} — ${m.note || 'момент'}${parts.length ? ` (${parts.join(', ')})` : ''}`);
  }
  return lines.join('\n');
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* http без HTTPS — запасной способ */ }
  const ta = h('textarea', { style: 'position:fixed;opacity:0' });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

$('#moments-copy').addEventListener('click', act(async () => { await copyText(momentsText()); toast('Список скопирован', 'ok'); }));

$('#moments-csv').addEventListener('click', () => {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Эфир начался', 'Дата и время', 'Время эфира', 'Время записи', 'Время VOD', 'Заметка', 'Клип']];
  for (const m of [...S.moments].reverse()) {
    rows.push([
      m.sessionStart ? dateTime(m.sessionStart) : '', dateTime(m.at),
      m.streamTime != null ? fmtTime(m.streamTime) : '', m.recordTime != null ? fmtTime(m.recordTime) : '',
      m.vodTime != null ? fmtSec(m.vodTime) : '', m.note, m.clip?.url || '',
    ]);
  }
  const csv = '﻿' + rows.map((r) => r.map(q).join(';')).join('\r\n'); // BOM и «;» — чтобы Excel открыл кириллицу
  const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `moments-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
});

$('#moments-clear').addEventListener('click', act(async () => {
  if (!confirm('Удалить все отметки? Это нельзя отменить.')) return;
  await rpc({ type: 'momentsClear' });
}));

// ---------- Старт ----------

renderAllObs();
connect();

// ---------- Окно с формой (цели, команды, сообщения) ----------

// fields: [{ name, label, type: 'text'|'number'|'textarea'|'select'|'check', value, options, hint, placeholder }]
// extra: [{ label, cls, onclick }] — дополнительные кнопки слева (удалить, сбросить)
function formDialog({ title, fields, extra = [], ok = 'Сохранить' }) {
  const dlg = $('#dlg-form');
  $('#form-title').textContent = title;
  const inputs = {};
  $('#form-fields').replaceChildren(...fields.map((f) => {
    let input;
    if (f.type === 'select') {
      input = h('select', { name: f.name }, Object.entries(f.options).map(([v, l]) => h('option', { value: v }, l)));
      input.value = f.value ?? Object.keys(f.options)[0];
    } else if (f.type === 'textarea') {
      input = h('textarea', { name: f.name, rows: 3, maxlength: f.max || 450, placeholder: f.placeholder || '' });
      input.value = f.value ?? '';
    } else if (f.type === 'check') {
      input = h('input', { type: 'checkbox', name: f.name, checked: !!f.value });
      inputs[f.name] = input;
      return h('label', { class: 'check' }, input, f.label);
    } else {
      input = h('input', { name: f.name, type: f.type === 'number' ? 'text' : 'text', inputmode: f.type === 'number' ? 'decimal' : null, value: f.value ?? '', placeholder: f.placeholder || '', maxlength: f.max || 100, autocomplete: 'off' });
    }
    inputs[f.name] = input;
    return h('label', { class: f.hidden ? 'hidden-field' : null, 'data-field': f.name }, f.label, input, f.hint ? h('small', { class: 'hint' }, f.hint) : null);
  }));
  $('#form-extra').replaceChildren(...extra.map((b) => h('button', {
    class: `btn ${b.cls || ''}`, type: 'button',
    onclick: act(async () => { if (await b.onclick()) dlg.close('extra'); }),
  }, b.label)));
  dlg.querySelector('button[value=ok]').textContent = ok;
  dlg.returnValue = '';
  dlg.showModal();
  const values = () => Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.type === 'checkbox' ? el.checked : el.value]));
  return { dlg, inputs, result: new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? values() : null), { once: true })) };
}

// Повторяет форму, пока сервер не примет данные (ошибку показывает и даёт исправить)
async function formLoop(opts, save) {
  let values = null;
  for (;;) {
    const f = formDialog({ ...opts, fields: opts.fields.map((x) => (values ? { ...x, value: values[x.name] } : x)) });
    opts.onOpen?.(f);
    values = await f.result;
    if (!values) return false;
    try { await save(values); return true; } catch (e) { toastErr(e); }
  }
}

// ---------- Цели и счётчики ----------

const GOAL_SOURCES = {
  manual: 'Вручную (кнопками и макросами)',
  follows: 'Новые фолловеры',
  subs: 'Новые сабы, продления и подарки',
  bits: 'Битсы',
  followers: 'Всего фолловеров на канале',
  subscribers: 'Всего сабов на канале',
};
const GOAL_SHORT = { manual: '', follows: 'фолловы', subs: 'сабы', bits: 'битсы', followers: 'всего фолловеров', subscribers: 'всего сабов' };
const gl = (op, params) => rpc({ type: 'goal', op, params });
const fmtNum = (n) => Number(n).toLocaleString('ru-RU');

function renderGoals() {
  const box = $('#goals');
  const list = S.goals || [];
  fillDl('dl-goals', list.map((g) => g.name));
  if (!list.length) {
    box.replaceChildren(h('div', { class: 'empty' }, 'Цель: «Сабы 12 из 50» с полосой на экране — считается сама по событиям Twitch. Счётчик: «Смерти: 3», меняется кнопками и макросами.'));
    return;
  }
  box.replaceChildren(...list.map((g) => {
    const isGoal = g.kind === 'goal';
    const pct = isGoal && g.target ? Math.max(0, Math.min(100, (g.value / g.target) * 100)) : 0;
    return h('div', { class: `goal-row${isGoal && g.value >= g.target ? ' done' : ''}` },
      h('div', { class: 'g-top' },
        h('button', { class: 'g-name', type: 'button', title: 'Изменить', onclick: () => editGoal(g) },
          g.name, GOAL_SHORT[g.source] ? h('small', null, GOAL_SHORT[g.source]) : ''),
        h('b', { class: 'g-val' }, isGoal ? `${fmtNum(g.value)} / ${fmtNum(g.target)}` : fmtNum(g.value))),
      isGoal ? h('div', { class: 'g-bar' }, h('i', { style: `width:${pct}%` })) : '',
      h('div', { class: 'g-btns' },
        h('button', { class: 'btn small', type: 'button', title: 'Отнять 1', onclick: act(() => gl('add', { goalId: g.id, step: -1 })) }, '−1'),
        h('button', { class: 'btn small grow primary', type: 'button', title: 'Прибавить 1', onclick: act(() => gl('add', { goalId: g.id, step: 1 })) }, '+1'),
        h('button', { class: 'btn small', type: 'button', title: 'Сбросить в 0', onclick: act(async () => { if (confirm(`Сбросить «${g.name}» в 0?`)) await gl('reset', { goalId: g.id }); }) }, '↺'),
        h('button', { class: 'btn small', type: 'button', title: 'Адрес для источника «Браузер» в OBS', onclick: act(() => copyGoalUrl(g)) }, 'OBS')));
  }));
}

// ---------- Оверлеи для OBS: все адреса в одном месте ----------

const overlayBase = () => `http://localhost:${S.settings?.port || location.port || 3000}`;
async function copyOverlay(path, size, what) {
  await copyText(overlayBase() + path);
  toast(`Адрес ${what} скопирован. В OBS: Источники → + → Браузер → вставьте адрес${size ? `, размер ${size}` : ''}`, 'ok');
}

function renderOverlays() {
  const box = $('#overlays');
  if (!box) return;
  const wasOpen = box.querySelector('.ov-poll-set')?.open;
  const row = (icon, name, desc, path, size, extra) => h('div', { class: 'ov-row', title: `${desc}\n${overlayBase() + path}` },
    h('div', { class: 'ov-main' }, h('b', null, `${icon} ${name}`), h('small', { class: 'muted' }, size)),
    h('button', { class: 'btn small primary', type: 'button', onclick: act(() => copyOverlay(path, size, `«${name}»`)) }, 'Копировать'),
    extra || null);

  const goals = S.goals || [];
  const timers = typeof timersList !== 'undefined' ? timersList : [];
  const sub = (list, icon, file, size, label) => (list.length ? h('details', { class: 'ov-sub' }, h('summary', null, `${label} по отдельности (${list.length})`),
    ...list.map((x) => h('div', { class: 'ov-mini' }, h('span', null, `${icon} ${x.name}`),
      h('button', { class: 'btn small', type: 'button', onclick: act(() => copyOverlay(`/${file}?name=${encodeURIComponent(x.name)}`, size, `«${x.name}»`)) }, 'Копировать')))) : null);

  box.replaceChildren(...[
    row('🔊', 'Озвучка и алерты', 'Сообщения чата голосом, алерты фолловов, подписок, рейдов. Включите «Управлять аудио через OBS».', '/player', '1920×1080'),
    row('📊', 'Опросы и прогнозы', 'Появляется, когда опрос или прогноз начался, итоги с победителем.', '/poll.html', S.pollOverlay?.layout === 'row' ? '1150×320' : '600×500'),
    pollOverlaySettings(wasOpen),
    row('🎯', 'Цели и счётчики', goals.length ? 'Все цели и счётчики сразу.' : 'Цели и счётчики создаются на вкладке «Кнопки».', '/goal.html', '800×150'),
    sub(goals, '🎯', 'goal.html', '800×150', 'Цели и счётчики'),
    row('⏱', 'Таймеры', timers.length ? 'Все запущенные таймеры.' : 'Таймеры создаются на вкладке «Кнопки».', '/timer.html', '600×150'),
    sub(timers, '⏱', 'timer.html', '600×150', 'Таймеры')].filter(Boolean));
}

/** Вид оверлея опросов и прогнозов — сохраняется в панели и сразу меняется в OBS */
function pollOverlaySettings(open) {
  const s = S.pollOverlay;
  if (!s) return null;
  const save = (patch) => rpc({ type: 'pollOverlay', settings: patch }).catch(toastErr);
  const num = (key, label, min, max, step = 1) => h('label', { class: 'field' }, h('span', null, label),
    h('input', { type: 'number', min, max, step, value: s[key], onchange: (e) => save({ [key]: Number(e.target.value) }) }));
  const color = (key, label) => h('label', { class: 'field ov-color' }, h('span', null, label),
    h('input', { type: 'color', value: `#${s[key]}`, onchange: (e) => save({ [key]: e.target.value }) }));
  const select = (key, label, options) => h('label', { class: 'field' }, h('span', null, label),
    h('select', { onchange: (e) => save({ [key]: e.target.value }) }, ...options.map(([v, t]) => h('option', { value: v, selected: s[key] === v }, t))));
  return h('details', { class: 'ov-poll-set', open: !!open }, h('summary', null, '⚙ Вид опросов и прогнозов'),
    h('div', { class: 'inline' },
      select('show', 'Показывать', [['both', 'Опросы и прогнозы'], ['poll', 'Только опросы'], ['prediction', 'Только прогнозы']]),
      select('layout', 'Когда идут оба', [['column', '⬇ Один под другим'], ['row', '➡ Рядом друг с другом']])),
    h('div', { class: 'inline' },
      num('hold', 'Итоги на экране, с (0 — не прятать)', 0, 600)),
    h('div', { class: 'inline' }, num('size', 'Размер текста', 10, 120), num('width', 'Ширина', 200, 3000, 10)),
    h('div', { class: 'inline' }, color('bar', 'Цвет полос'), color('color', 'Цвет текста'),
      select('align', 'По горизонтали', [['left', 'Слева'], ['right', 'Справа']]),
      select('valign', 'По вертикали', [['top', 'Сверху'], ['bottom', 'Снизу']])),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.bg, onchange: (e) => save({ bg: e.target.checked }) }), 'Тёмная подложка под карточкой'),
    h('div', { class: 'tw-actions' },
      ...[['poll', '👁 Пример опроса', 'опроса'], ['prediction', '👁 Пример прогноза', 'прогноза'], ['both', '👁 Оба', 'опроса и прогноза']].map(([kind, label, what]) =>
        h('button', { class: 'btn small', type: 'button', onclick: act(async () => { await rpc({ type: 'pollOverlay', op: 'test', kind }); toast(`Пример ${what} на экране на 12 секунд — смотрите в OBS`, 'ok'); }) }, label)),
      h('button', { class: 'btn small', type: 'button', onclick: act(() => save({ show: 'both', size: 22, width: 520, hold: 15, bar: '9147ff', color: 'ffffff', bg: true, align: 'left', valign: 'top', layout: 'column' })) }, 'Сбросить')),
    h('small', { class: 'muted' }, 'Опрос и прогноз показываются независимо: только то, что сейчас идёт на Twitch. Ничего не идёт — оверлей пустой. Изменения сразу видны в OBS; параметры в адресе источника (например, ?size=30) важнее этих настроек.'));
}

// Оверлей опросов и прогнозов для OBS
$('#poll-overlay')?.addEventListener('click', act(async () => {
  await copyText(`http://localhost:${S.settings.port || location.port || 3000}/poll.html`);
  toast('Адрес скопирован. В OBS: Источники → + → Браузер → вставьте адрес (ширина 600, высота 500). Опрос и прогноз появятся на экране, когда начнутся, и спрячутся через 15 с после итогов', 'ok');
}));

async function copyGoalUrl(g) {
  const url = `http://localhost:${S.settings.port || location.port || 3000}/goal.html?name=${encodeURIComponent(g.name)}`;
  await copyText(url);
  toast('Адрес скопирован. В OBS: Источники → + → Браузер → вставьте адрес (ширина 800, высота 150)', 'ok');
}

function goalFields(g = {}) {
  return [
    { name: 'name', label: 'Название', value: g.name || '', placeholder: 'Сабы до конца стрима', max: 60 },
    { name: 'kind', label: 'Вид', type: 'select', value: g.kind || 'goal', options: { goal: 'Цель с полосой (12 из 50)', counter: 'Счётчик (Смерти: 3)' } },
    { name: 'source', label: 'Что считать', type: 'select', value: g.source || 'subs', options: GOAL_SOURCES,
      hint: '«Всего…» берётся с Twitch и сверяется каждые 10 минут. Остальное считается с момента создания — поправить можно кнопками −1 / +1.' },
    { name: 'target', label: 'Сколько нужно набрать', type: 'number', value: g.target ?? 50 },
    { name: 'value', label: 'Сейчас', type: 'number', value: g.value ?? 0 },
  ];
}

// «Сколько нужно» нужно только для цели
function goalFormOpen({ inputs }) {
  const sync = () => { $('#form-fields [data-field=target]').hidden = inputs.kind.value !== 'goal'; };
  inputs.kind.addEventListener('change', sync);
  sync();
}

$('#goal-add').addEventListener('click', act(() => formLoop(
  { title: 'Новая цель или счётчик', fields: goalFields(), ok: 'Добавить', onOpen: goalFormOpen },
  async (v) => {
    if (v.source === 'followers' || v.source === 'subscribers') v.value = v.value || 0;
    await gl('create', v);
  })));

function editGoal(g) {
  return formLoop({
    title: g.name,
    fields: goalFields(g),
    onOpen: goalFormOpen,
    extra: [{ label: 'Удалить', cls: 'danger', onclick: async () => { if (!confirm(`Удалить «${g.name}»?`)) return false; await gl('delete', { goalId: g.id }); return true; } }],
  }, (v) => gl('update', { goalId: g.id, patch: v })).catch(toastErr);
}

// ---------- Команды чата и сообщения по таймеру ----------

const CMD_ACCESS = { all: 'Все', sub: 'Сабы и выше', vip: 'VIP и выше', mod: 'Только модераторы' };
const VARS_HINT = 'Переменные: {user} — кто написал, {touser} — ник после команды, {args} — всё после команды, {count} — сколько раз вызвали, {uptime} — сколько идёт стрим, {game}, {title}, {viewers}, {commands} — список команд, {random} — число 1–100, {goal:Название} — значение цели';
const bot = (op, params) => rpc({ type: 'chatbot', op, params });

// ---------- Авто-категория: игра на стриме → категория Twitch ----------

const ac = (op, params) => rpc({ type: 'autoCategory', op, params });

/** Поле поиска категории Twitch с подсказками; onPick({ id, name }) */
function categoryPicker(onPick, placeholder = 'Найти категорию Twitch…') {
  const input = h('input', { placeholder, autocomplete: 'off' });
  const suggest = h('div', { class: 'suggest', hidden: true });
  let t = null;
  input.addEventListener('input', () => {
    clearTimeout(t);
    const q = input.value.trim();
    if (!q) { suggest.hidden = true; return; }
    t = setTimeout(async () => {
      try {
        const list = await tw('searchCategories', { query: q });
        suggest.replaceChildren(...list.map((g) => h('button', {
          type: 'button',
          onclick: () => { input.value = g.name; suggest.hidden = true; onPick({ id: g.id, name: g.name }); },
        }, h('img', { src: g.art.replace('52x72', '56x76'), alt: '', loading: 'lazy' }), g.name)));
        suggest.hidden = !list.length;
      } catch (e) { toastErr(e); }
    }, 300);
  });
  input.addEventListener('blur', () => setTimeout(() => { suggest.hidden = true; }, 200));
  return h('div', { class: 'field ac-pick' }, input, suggest);
}

const gameName = (g) => g.title || g.exe;

/** Добавить привязку «сцена → категория» (по умолчанию «Общение») */
function sceneAdd(s) {
  const free = (S.scenes || []).filter((n) => !s.scenes[n]);
  const sel = h('select', null, ...(free.length ? free.map((n) => h('option', { value: n }, n)) : [h('option', { value: '' }, S.obs?.connected === false ? 'OBS не подключён' : 'Нет свободных сцен')]));
  const guess = free.find((n) => /общ|chat|чат|разговор|болта|talk/i.test(n));
  if (guess) sel.value = guess;
  let category = { id: '509658', name: 'Just Chatting' };
  return h('div', { class: 'ac-add' },
    h('div', { class: 'inline' }, h('label', { class: 'field' }, h('span', null, 'Сцена'), sel),
      h('div', { class: 'field' }, h('span', null, 'Категория'), categoryPicker((c) => { category = c; }, 'Just Chatting (Общение)'))),
    h('button', { class: 'btn small primary', type: 'button', onclick: act(async () => {
      if (!sel.value) throw new Error('Выберите сцену OBS');
      await ac('settings', { settings: { scenes: { ...s.scenes, [sel.value]: category } } });
      toast(`Сцена «${sel.value}» → ${category.name}`, 'ok');
    }) }, 'Привязать сцену'));
}

function renderAutoCategory() {
  const box = $('#autocat');
  if (!box) return;
  const st = S.autoCat;
  if (!st) { box.replaceChildren(); return; }
  const s = st.settings;
  $('#autocat-on').checked = s.enabled;
  $('#autocat-on').onchange = act(async (e) => {
    await ac('settings', { settings: { enabled: e.target.checked } });
    toast(e.target.checked ? 'Авто-категория включена' : 'Авто-категория выключена', 'ok');
  });
  $('#autocat-check').onclick = act(async () => {
    const r = await ac('check');
    toast(r.current ? `На стриме: ${gameName(r.current)}` : 'Игра не найдена в текущей сцене OBS', r.current ? 'ok' : undefined);
  });
  const nowCat = S.twitch?.channel?.gameName;
  const parts = [];

  if (!S.twitch?.loggedIn) parts.push(h('div', { class: 'empty' }, 'Войдите в Twitch, чтобы панель меняла категорию сама.'));
  else if (!s.enabled) {
    parts.push(h('p', { class: 'muted' }, 'Включите — категория на Twitch будет меняться по игре в OBS. Нет игры в кадре — «Общение».'));
  } else {
    const cur = st.current;
    const map = cur && (cur.exe === '#desktop' ? { category: s.desktop } : cur.exe.startsWith('#scene:') ? { category: s.scenes[cur.title.slice(7, -1)] } : st.mappings.find((m) => m.exe === cur.exe));
    parts.push(h('div', { class: 'ac-now' },
      h('div', null, h('small', { class: 'muted' }, 'На стриме'), h('b', null, cur ? gameName(cur) : '—'),
        cur ? h('small', { class: 'muted' }, cur.exe.startsWith('#') ? cur.source : `${cur.exe} · ${cur.source}`) : h('small', { class: 'muted' }, 'игра не найдена в сцене OBS')),
      h('div', null, h('small', { class: 'muted' }, 'Категория Twitch'), h('b', null, nowCat || '—'),
        map ? h('small', { class: 'muted' }, map.category ? `${cur.exe === '#desktop' ? 'когда игры нет' : cur.exe.startsWith('#scene:') ? 'для этой сцены' : 'для этой игры'}: ${map.category.name}` : h('span', { class: 'warn' }, '⚠ для этой игры выбрано «не менять» — поменяйте в «Настройки и игры»')) : null)));
  }

  // Новая игра: какую категорию ставить
  if (st.pending) {
    const p = st.pending;
    const choose = (category) => act(async () => {
      await ac('confirm', { exe: p.exe, title: p.title, category });
      toast(category ? `${gameName(p)} → ${category.name}` : `Для ${gameName(p)} категория меняться не будет`, 'ok');
    });
    parts.push(h('div', { class: 'ac-pending' },
      h('b', null, `Обнаружена игра: ${gameName(p)}`),
      h('small', { class: 'muted' }, p.suggestions.length ? `${p.exe}. На Twitch несколько похожих категорий — какую ставить, когда эта игра на стриме?` : `${p.exe}. Категория «${p.query}» на Twitch не найдена — найдите её вручную.`),
      h('div', { class: 'ac-sugg' }, ...p.suggestions.map((g) => h('button', { class: 'btn small', type: 'button', onclick: choose({ id: g.id, name: g.name }) },
        g.art ? h('img', { src: g.art.replace('52x72', '28x38'), alt: '', loading: 'lazy', onerror: (e) => e.target.remove() }) : null, g.name))),
      categoryPicker((c) => choose(c)(), p.suggestions.length ? 'Другая категория…' : 'Найти категорию Twitch…'),
      h('div', { class: 'tw-actions' },
        h('button', { class: 'btn small', type: 'button', onclick: choose(null) }, 'Не менять для этой игры'),
        h('button', { class: 'btn small', type: 'button', onclick: act(() => ac('dismiss')) }, 'Спросить позже'))));
  }

  if (st.last) {
    parts.push(h('div', { class: 'ac-last' },
      h('span', null, `Сменено: ${st.last.from ? `${st.last.from.name} → ` : ''}${st.last.to.name}`),
      st.last.from ? h('button', { class: 'btn small', type: 'button', onclick: act(async () => { await ac('undo'); toast('Категория возвращена', 'ok'); }) }, '↩ Вернуть') : null));
  }
  if (st.waiting === 'live' && s.enabled) parts.push(h('p', { class: 'muted' }, '⏳ Эфир не идёт — категория сменится, как только начнётся эфир. Менять и без эфира: «Настройки и игры» → снять «Только во время эфира».'));
  if (st.error) parts.push(h('p', { class: 'ac-error' }, st.error));

  // Настройки и список игр
  const num = (key, min, max) => h('input', { type: 'number', min, max, value: s[key], onchange: act((e) => ac('settings', { settings: { [key]: Number(e.target.value) } })) });
  const chk = (key, label) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s[key], onchange: act((e) => ac('settings', { settings: { [key]: e.target.checked } })) }), label);
  const games = st.mappings.length ? st.mappings.map((m) => h('div', { class: 'bot-row' },
    h('div', { class: 'bot-main' }, h('b', null, m.title || m.exe, h('small', null, ` ${m.exe}`)), h('span', null, m.category ? `→ ${m.category.name}${m.auto ? ' (выбрано автоматически)' : ''}` : 'не менять категорию')),
    h('button', { class: 'btn small', type: 'button', title: 'Убрать игру из списка — панель спросит заново', onclick: act(() => ac('remove', { exe: m.exe })) }, '✕')))
    : [h('div', { class: 'empty' }, 'Пока пусто: игры добавятся, когда панель их обнаружит.')];

  // ручное добавление: из открытых окон (Windows) или по имени программы
  const addExe = h('input', { placeholder: 'игра.exe', autocomplete: 'off', list: 'ac-windows' });
  const winList = h('datalist', { id: 'ac-windows' });
  let addCat = null;
  const addBox = h('div', { class: 'ac-add' },
    h('div', { class: 'inline' }, h('label', { class: 'field' }, h('span', null, 'Программа игры'), addExe),
      st.platformProcesses ? h('button', { class: 'btn small', type: 'button', title: 'Показать программы с открытым окном', onclick: act(async () => {
        const list = await ac('windows');
        winList.replaceChildren(...list.map((w) => h('option', { value: w.exe }, w.title)));
        toast(list.length ? `Найдено окон: ${list.length} — выберите в поле «Программа игры»` : 'Открытых окон игр не найдено');
        addExe.focus();
      }) }, 'Открытые окна') : null),
    winList,
    categoryPicker((c) => { addCat = c; }, 'Категория для этой игры…'),
    h('button', { class: 'btn small primary', type: 'button', onclick: act(async () => {
      const exe = addExe.value.trim();
      if (!/\.exe$/i.test(exe)) throw new Error('Укажите программу игры, например game.exe');
      if (!addCat) throw new Error('Выберите категорию из списка');
      await ac('confirm', { exe, category: addCat });
      toast(`${exe} → ${addCat.name}`, 'ok');
    }) }, 'Добавить'));

  const deskPick = categoryPicker((c) => ac('settings', { settings: { desktop: c } }).catch(toastErr), s.desktop ? s.desktop.name : 'Не менять');
  parts.push(h('details', { class: 'ac-more' }, h('summary', null, `Настройки и игры (${st.mappings.length})`),
    h('div', { class: 'inline' },
      h('label', { class: 'field' }, h('span', null, 'Игра в кадре, с (0 — сразу)'), num('gameSeconds', 0, 1800)),
      h('label', { class: 'field' }, h('span', null, 'Нет игры в кадре, с'), num('desktopSeconds', 0, 1800))),
    h('div', { class: 'field' }, h('span', null, 'Когда в кадре нет игры: браузер, рабочий стол, картинка, камера, VTuber-моделька'),
      h('div', { class: 'inline' }, deskPick,
        s.desktop?.id !== '509658' ? h('button', { class: 'btn small', type: 'button', title: 'Поставить «Общение» (Just Chatting)', onclick: act(() => ac('settings', { settings: { desktop: { id: '509658', name: 'Just Chatting' } } })) }, 'Общение') : null,
        s.desktop ? h('button', { class: 'btn small', type: 'button', onclick: act(() => ac('settings', { settings: { desktop: null } })) }, 'Не менять') : null)),
    h('h3', null, 'Сцены с постоянной категорией'),
    h('p', { class: 'muted' }, 'На этих сценах категория ставится сразу при переключении, что бы ни было в кадре.'),
    h('div', { class: 'bot-list' }, ...(Object.keys(s.scenes).length ? Object.entries(s.scenes).map(([name, c]) => h('div', { class: 'bot-row' },
      h('div', { class: 'bot-main' }, h('b', null, name), h('span', null, `→ ${c.name}`)),
      h('button', { class: 'btn small', type: 'button', title: 'Убрать привязку', onclick: act(() => {
        const scenes = { ...s.scenes }; delete scenes[name];
        return ac('settings', { settings: { scenes } });
      }) }, '✕'))) : [h('div', { class: 'empty' }, 'Например, сцена «Общение» → Just Chatting.')])),
    sceneAdd(s),
    chk('onlyLive', 'Только во время эфира'),
    st.platformProcesses ? chk('useProcesses', 'Если в сцене нет захвата игры — искать среди запущенных программ (только игры из списка)') : null,
    chk('announce', 'Писать в чат о смене игры'),
    s.announce ? h('label', { class: 'field' }, h('span', null, 'Сообщение ({game} — категория)'),
      h('input', { value: s.announceText, maxlength: 200, onchange: act((e) => ac('settings', { settings: { announceText: e.target.value } })) })) : null,
    h('h3', null, 'Игры и категории'), h('div', { class: 'bot-list' }, ...games),
    h('h3', null, 'Добавить игру вручную'), addBox));

  const wasOpen = box.querySelector('.ac-more')?.open;
  box.replaceChildren(...parts);
  if (wasOpen) box.querySelector('.ac-more').open = true;
}

function renderChatbot() {
  const cb = S.chatbot || { commands: [], timers: [] };
  const cmdBox = $('#commands');
  cmdBox.replaceChildren(...(cb.commands.length ? cb.commands.map((c) => h('div', { class: `bot-row${c.enabled ? '' : ' off'}` },
    h('label', { class: 'bot-toggle', title: c.enabled ? 'Включена' : 'Выключена' },
      h('input', { type: 'checkbox', checked: c.enabled, onchange: act(() => bot('toggleCommand', { commandId: c.id })) }), h('span', { class: 'switch' })),
    h('button', { class: 'bot-main', type: 'button', title: 'Изменить', onclick: () => editCommand(c) },
      h('b', null, c.trigger, c.aliases.length ? h('small', null, ` ${c.aliases.join(' ')}`) : ''),
      h('span', null, c.response)),
    h('small', { class: 'bot-meta' }, [c.access !== 'all' ? CMD_ACCESS[c.access] : '', c.uses ? `×${c.uses}` : ''].filter(Boolean).join(' · ')))) : [
    h('div', { class: 'empty' }, 'Например, !дс → «Наш Discord: discord.gg/…». Зритель пишет команду — панель отвечает в чат от вашего аккаунта.'),
  ]));

  const tBox = $('#tmsgs');
  tBox.replaceChildren(...(cb.timers.length ? cb.timers.map((t) => h('div', { class: `bot-row${t.enabled ? '' : ' off'}` },
    h('label', { class: 'bot-toggle', title: t.enabled ? 'Включено' : 'Выключено' },
      h('input', { type: 'checkbox', checked: t.enabled, onchange: act(() => bot('toggleTimer', { timerId: t.id })) }), h('span', { class: 'switch' })),
    h('button', { class: 'bot-main', type: 'button', title: 'Изменить', onclick: () => editTimedMessage(t) },
      h('b', null, `каждые ${t.interval} мин`, h('small', null, `${t.minLines ? ` · если в чате ${t.minLines}+ сообщ.` : ''}${t.onlyLive ? ' · в эфире' : ''}`)),
      h('span', null, t.text)),
    h('button', { class: 'btn small', type: 'button', title: 'Отправить сейчас', onclick: act(async () => { await bot('sendTimer', { timerId: t.id }); toast('Отправлено в чат', 'ok'); }) }, '➤'))) : [
    h('div', { class: 'empty' }, 'Напоминания в чат: соцсети, расписание, правила. Отправляются по очереди, не чаще раза в минуту, и только если чат не молчит.'),
  ]));
}

function commandFields(c = {}) {
  return [
    { name: 'trigger', label: 'Команда', value: c.trigger || '', placeholder: '!дс', max: 30 },
    { name: 'aliases', label: 'Другие варианты (через пробел)', value: (c.aliases || []).join(' '), placeholder: '!discord !дискорд', max: 200 },
    { name: 'response', label: 'Ответ бота', type: 'textarea', value: c.response || '', placeholder: '{user}, наш Discord: discord.gg/…', hint: VARS_HINT },
    { name: 'access', label: 'Кто может вызывать', type: 'select', value: c.access || 'all', options: CMD_ACCESS },
    { name: 'cooldown', label: 'Повтор не чаще, чем раз в … секунд', type: 'number', value: c.cooldown ?? 10, hint: 'На модераторов и стримера не действует' },
  ];
}

$('#cmd-add').addEventListener('click', act(() => formLoop(
  { title: 'Новая команда', fields: commandFields(), ok: 'Добавить' },
  (v) => bot('saveCommand', v))));

function editCommand(c) {
  return formLoop({
    title: `Команда ${c.trigger}`,
    fields: commandFields(c),
    extra: [{ label: 'Удалить', cls: 'danger', onclick: async () => { if (!confirm(`Удалить команду ${c.trigger}?`)) return false; await bot('deleteCommand', { commandId: c.id }); return true; } }],
  }, (v) => bot('saveCommand', { ...v, commandId: c.id })).catch(toastErr);
}

function timedFields(t = {}) {
  return [
    { name: 'text', label: 'Сообщение', type: 'textarea', value: t.text || '', placeholder: 'Подписывайтесь на Telegram: t.me/… 💜', hint: VARS_HINT },
    { name: 'interval', label: 'Каждые … минут', type: 'number', value: t.interval ?? 15 },
    { name: 'minLines', label: 'Только если с прошлого раза в чате … сообщений', type: 'number', value: t.minLines ?? 5, hint: '0 — отправлять даже в пустой чат' },
    { name: 'onlyLive', label: 'Только во время эфира', type: 'check', value: t.onlyLive ?? true },
  ];
}

$('#tmsg-add').addEventListener('click', act(() => formLoop(
  { title: 'Сообщение по таймеру', fields: timedFields(), ok: 'Добавить' },
  (v) => bot('saveTimer', v))));

function editTimedMessage(t) {
  return formLoop({
    title: 'Сообщение по таймеру',
    fields: timedFields(t),
    extra: [{ label: 'Удалить', cls: 'danger', onclick: async () => { if (!confirm('Удалить это сообщение?')) return false; await bot('deleteTimer', { timerId: t.id }); return true; } }],
  }, (v) => bot('saveTimer', { ...v, timerId: t.id })).catch(toastErr);
}

// ---------- Статистика эфиров ----------

const ss = (op, params) => rpc({ type: 'stats', op, params });
let statsPick = null; // id выбранного эфира
let statsDetail = null;
let statsDetailAt = 0;
// раскрытые списки не сворачиваются, когда статистика обновляется
const ssOpen = new Set();
const keepOpen = (key) => ({ open: ssOpen.has(key), ontoggle: (e) => (e.target.open ? ssOpen.add(key) : ssOpen.delete(key)) });
const plural = (n, one, few, many) => {
  const a = Math.abs(n) % 100, b = a % 10;
  return a > 10 && a < 20 ? many : b > 1 && b < 5 ? few : b === 1 ? one : many;
};
const fmtDur = (ms) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m} мин`;
};
const dayTime = (ts) => new Date(ts).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const followedFor = (from, to) => {
  if (!from) return '';
  const d = Math.floor((to - from) / 86400000);
  return d < 1 ? 'фолловил меньше дня' : d < 60 ? `фолловил ${d} ${plural(d, 'день', 'дня', 'дней')}` : `фолловил ${Math.round(d / 30)} мес.`;
};

function renderStreamStats() {
  const st = S.streamStats || { sessions: [], unfollows: [], check: {} };
  const pick = $('#streamstats-pick');
  if (!st.sessions.some((s) => s.id === statsPick)) { statsPick = st.sessions[0]?.id || null; statsDetail = null; }
  pick.hidden = st.sessions.length < 2;
  pick.replaceChildren(...st.sessions.map((s) => h('option', { value: s.id }, `${s.live ? '● Сейчас' : dayTime(Date.parse(s.startedAt))}${s.game ? ` · ${s.game}` : ''}`)));
  pick.value = statsPick || '';

  const box = $('#streamstats');
  const s = st.sessions.find((x) => x.id === statsPick);
  if (!s) {
    box.replaceChildren(h('div', { class: 'empty' }, S.twitch?.loggedIn
      ? 'Статистика появится, когда начнётся эфир: зрители, новые фолловеры и отписки, сабы, битсы, рейды, клипы, активность чата.'
      : 'Войдите в Twitch — панель будет вести статистику каждого эфира.'));
  } else {
    const tiles = [
      ['Длительность', fmtDur(s.duration)],
      ['Пик зрителей', fmtNum(s.peak)],
      ['В среднем', fmtNum(s.avg)],
      ['Новые фолловеры', `+${s.follows}`],
      ['Отписались', s.unfollows ? `−${s.unfollows}` : '0', s.unfollows ? 'warn' : ''],
      ['Сабы', fmtNum(s.subs)],
      ['Битсы', fmtNum(s.bits)],
      ['Рейды', fmtNum(s.raids)],
      ['Клипы', fmtNum(s.clips)],
      ['Сообщений', fmtNum(s.chatMessages)],
      ['Писали в чат', fmtNum(s.chatters)],
    ];
    const d = statsDetail?.id === s.id ? statsDetail : null;
    const tile = ([k, v, cls]) => h('div', { class: `stat ${cls || ''}` }, h('small', null, k), h('b', null, v));
    box.replaceChildren(
      h('p', { class: 'muted ss-title' }, s.live ? h('b', { class: 'ss-live' }, '● в эфире ') : '', s.title || ''),
      h('div', { class: 'stats' }, ...tiles.filter((t, i) => [0, 1, 3, 5].includes(i) || t[2]).map(tile),
        h('details', { class: 'stats-more', ...keepOpen('ss-tiles') }, h('summary', null, 'Ещё цифры'),
          h('div', { class: 'stats' }, ...tiles.filter((t, i) => ![0, 1, 3, 5].includes(i) && !t[2]).map(tile)))),
      h('details', { class: 'stats-more ss-all', ...keepOpen('ss-all') }, h('summary', null, 'Кто зафолловил, отписался, сабы, клипы, чат'),
        d ? statsLists(d) : h('p', { class: 'muted' }, 'Загрузка подробностей…')));
    if (!d || (s.live && Date.now() - statsDetailAt > 10_000)) loadStatsDetail(s.id);
  }
  renderUnfollows(st);
}

async function loadStatsDetail(id) {
  statsDetailAt = Date.now();
  try {
    statsDetail = await ss('session', { sessionId: id });
    if (statsPick === id) renderStreamStats();
  } catch (e) { toastErr(e); }
}

function statsLists(d) {
  const sec = (title, n, items, empty, extra) => h('details', { class: 'ss-list', ...keepOpen(title) },
    h('summary', null, `${title} `, h('small', null, String(n))),
    extra || '',
    items.length ? h('ul', null, items) : h('p', { class: 'muted' }, empty));
  const time = (at) => h('time', null, clock(at));
  const user = (x) => (x.login ? h('a', { href: `https://twitch.tv/${x.login}`, target: '_blank', rel: 'noopener' }, x.name || x.login) : (x.name || '—'));
  const subText = (x) => (x.kind === 'gift' ? `подарил ${x.amount} ${plural(x.amount, 'подписку', 'подписки', 'подписок')}` : x.kind === 'resub' ? `продлил: ${x.months} мес.` : 'новая подписка') + (x.tier && x.tier !== 1 ? ` (тир ${x.tier})` : '');
  return h('div', { class: 'ss-lists' },
    sec('Новые фолловеры', d.follows.length, d.follows.slice().reverse().map((x) => h('li', null, time(x.at), user(x))), 'Пока нет'),
    sec('Отписались', d.unfollows.length, d.unfollows.slice().reverse().map((x) => h('li', null, time(x.at), user(x), h('small', null, followedFor(x.followedAt, x.at)))),
      'Никто — или проверка ещё не прошла (раз в 30 минут и после эфира)'),
    sec('Сабы и подарки', d.subs.length, d.subs.slice().reverse().map((x) => h('li', null, time(x.at), user(x), h('small', null, subText(x)))), 'Пока нет'),
    sec('Битсы и рейды', d.cheers.length + d.raids.length, [
      ...d.cheers.map((x) => h('li', null, time(x.at), user(x), h('small', null, `${fmtNum(x.amount)} битс`))),
      ...d.raids.map((x) => h('li', null, time(x.at), user(x), h('small', null, `рейд, ${fmtNum(x.viewers)} ${plural(x.viewers, 'зритель', 'зрителя', 'зрителей')}`))),
    ].sort((a, b) => a.firstChild.textContent.localeCompare(b.firstChild.textContent)), 'Пока нет'),
    sec('Клипы', d.clips.length, d.clips.map((c) => h('li', null, time(c.at), h('a', { href: c.url, target: '_blank', rel: 'noopener' }, c.title || 'Клип'), h('small', null, `${c.creator} · ${fmtNum(c.views)} просм.`))),
      'Клипы подтягиваются после эфира — или нажмите «Обновить»',
      h('button', { class: 'btn small', type: 'button', onclick: act(async () => { await ss('clips', { sessionId: d.id }); await loadStatsDetail(d.id); }) }, '↻ Обновить')),
    sec('Самые активные в чате', d.topChatters.length, d.topChatters.map((x, i) => h('li', null, h('time', null, `${i + 1}.`), user(x), h('small', null, `${fmtNum(x.n)} ${plural(x.n, 'сообщение', 'сообщения', 'сообщений')}`))), 'Чат молчал'));
}

function renderUnfollows(st) {
  const box = $('#unfollows');
  const c = st.check || {};
  const status = c.running ? 'Проверяю список фолловеров…'
    : c.error ? c.error
      : c.at ? `Проверено ${dayTime(c.at)} · фолловеров: ${fmtNum(c.total ?? 0)}` : 'Первая проверка — через минуту после входа в Twitch';
  const list = st.unfollows || [];
  box.replaceChildren(h('details', { class: 'ss-list ss-unf', ...keepOpen('unfollows') },
    h('summary', null, 'Все отписки ', h('small', null, String(list.length))),
    h('p', { class: `muted${c.error ? ' warn-text' : ''}` }, status),
    h('p', { class: 'hint' }, 'Twitch не сообщает об отписках, поэтому панель раз в 30 минут сравнивает список фолловеров с прошлым. Сюда попадают и те, кого вы заблокировали.'),
    h('div', { class: 'tw-actions' },
      h('button', { class: 'btn small', type: 'button', disabled: c.running || !S.twitch?.loggedIn, onclick: act(async () => {
        const found = await ss('checkFollowers');
        toast(found.length ? `Отписались: ${found.map((x) => x.name).join(', ')}` : 'Новых отписок нет', 'ok');
      }) }, '↻ Проверить сейчас'),
      list.length ? h('button', { class: 'btn small', type: 'button', onclick: act(async () => { if (confirm('Очистить список отписок?')) await ss('clearUnfollows'); }) }, 'Очистить') : ''),
    list.length ? h('ul', null, list.map((x) => h('li', null,
      h('time', null, dayTime(x.detectedAt)),
      h('a', { href: `https://twitch.tv/${x.login}`, target: '_blank', rel: 'noopener' }, x.name || x.login),
      h('small', null, followedFor(x.followedAt, x.detectedAt))))) : ''));
}

$('#streamstats-pick').addEventListener('change', (e) => { statsPick = e.target.value; statsDetail = null; renderStreamStats(); });


// ---------- Понятность: первые шаги, подсказки «?», статусы с причинами ----------

// Значки OBS и Twitch вверху: по нажатию — что не так и что сделать
function explainObs() {
  if (S.obs.connected) return toast(`OBS подключён (${S.obs.url})`, 'ok');
  toast(`OBS не подключён${S.obs.error ? `: ${S.obs.error}` : ''}. Откройте OBS → Инструменты → Настройки сервера WebSocket → «Включить», затем впишите пароль в настройках панели.`);
  $('#btn-settings').click();
}
function explainTwitch() {
  const t = S.twitch || {};
  if (t.loggedIn && t.eventsub === 'connected') return toast(`Twitch: ${t.user?.displayName}, всё работает`, 'ok');
  if (t.loggedIn) return toast('Twitch: вход выполнен, но события (фолловы, сабы) временно не приходят — панель переподключится сама.');
  toast('Не выполнен вход в Twitch: без него не работают клипы, метки в записи, авто-категория и чат.');
  goTwitchLogin();
}
function goTwitchLogin() {
  if (LITE) { $('#twitch')?.closest('.card')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  setTab('twitch');
}
for (const [id, fn] of [['#pill-obs', explainObs], ['#pill-twitch', explainTwitch]]) {
  const el = $(id);
  el.classList.add('clickable');
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  el.addEventListener('click', fn);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') fn(); });
}

// Lite: карточка Twitch видна, пока не выполнен вход (иначе негде войти)
function liteTwitchCard() {
  if (!LITE) return;
  const card = $('#twitch')?.closest('.card');
  if (!card) return;
  const need = !S.twitch?.loggedIn;
  const sec = need ? 'live' : 'none';
  if (card.dataset.sec === sec) return;
  card.dataset.sec = sec;
  if (!CARDS.some((c) => c.el === card)) CARDS.unshift({ el: card, home: card.parentElement });
  layoutDesk();
}

// Под кнопками моментов: почему клип или метка сейчас не получатся
function renderMomentHint() {
  const box = $('#moment-hint');
  if (!box) return;
  const t = S.twitch || {};
  const live = !!(t.stream?.live || S.out.stream?.outputActive);
  const msg = !t.loggedIn ? 'Войдите в Twitch, чтобы делать клипы и метки в записи. Сейчас отметка сохранит только время.'
    : !live ? 'Эфир не идёт: отметка сохранит время, а клип и метка в записи Twitch появятся только во время эфира.' : '';
  box.hidden = !msg;
  box.replaceChildren(msg ? h('span', null, 'ℹ ', msg, ' ', !t.loggedIn ? h('button', { class: 'linklike', type: 'button', onclick: goTwitchLogin }, 'Войти') : '') : '');
  $('#btn-clip').title = !t.loggedIn ? 'Нужен вход в Twitch' : !live ? 'Клип можно сделать только во время эфира' : 'Клип из последних секунд эфира';
}

// Первые шаги: исчезают, когда всё готово (или по «Скрыть»)
function renderStart() {
  const card = $('#start-card');
  if (!card) return;
  const t = S.twitch || {};
  const steps = [
    { done: !!S.obs.connected, text: 'Подключите OBS', hint: 'OBS → Инструменты → Настройки сервера WebSocket → «Включить». Пароль оттуда впишите в настройки панели.', btn: 'Настройки', go: () => $('#btn-settings').click() },
    { done: !!t.loggedIn, text: 'Войдите в Twitch', hint: 'Нужно для клипов, меток в записи, авто-категории и чата.', btn: 'Войти', go: goTwitchLogin },
    ...(LITE ? [] : [{ done: (S.tts?.players || 0) > 0, text: 'Добавьте в OBS озвучку и алерты', hint: 'Источник «Браузер» с адресом плеера — без него не слышно озвучку и не видно алертов.', btn: 'Скопировать адрес', go: () => copyOverlay('/player', '1920×1080', 'плеера') }]),
  ];
  const left = steps.filter((x) => !x.done).length;
  card.hidden = !left || localStorage.getItem('startHidden') === '1';
  $('#start-steps').replaceChildren(...steps.map((x) => h('li', { class: x.done ? 'done' : '' },
    h('span', { class: 'mark' }, x.done ? '✓' : ''),
    h('div', null, h('b', null, x.text), x.done ? '' : h('small', { class: 'muted' }, x.hint)),
    x.done ? '' : h('button', { class: 'btn small primary', type: 'button', onclick: x.go }, x.btn))));
}
$('#start-hide').addEventListener('click', () => { localStorage.setItem('startHidden', '1'); renderStart(); layoutDesk(); });

// «?» у карточек: коротко и простыми словами
const HELP = [
  ['#start-card', null],
  ['#outputs', 'Запуск и остановка эфира и записи. «Буфер повтора» держит последние секунды, чтобы сохранить их в файл. Ниже — здоровье эфира: если цифра жёлтая или красная, что-то не так (потери кадров, перегрузка).'],
  ['#moment-note', 'Нажмите «Отметить момент», когда на стриме что-то интересное, — время сохранится для монтажа. «Клип» сразу делает клип Twitch из последних секунд. «Автомоменты» сами ловят яркие моменты по чату. «Клипы на потом» — моменты, когда вы сказали «клип».'],
  ['#scenes', 'Нажмите на сцену — она сразу пойдёт в эфир. Ниже — источники текущей сцены: переключатель показывает или прячет источник, «Фильтры» — его фильтры OBS.'],
  ['#autocat-card', 'Панель видит, какая игра захвачена в OBS, и сама ставит эту категорию на Twitch. Нет игры в кадре — «Общение». Можно привязать сцены к категориям в «Настройках и играх».'],
  ['#mixer', 'Громкость источников OBS. Полоса показывает уровень звука, ползунок — громкость, кнопка справа выключает звук, «Фильтры» — шумодав, компрессор и т. п.'],
  ['#overlays', 'Готовые элементы для экрана стрима. «Копировать» → в OBS: Источники → + → Браузер → вставьте адрес и размер.'],
  ['#streamstats', 'Итоги каждого эфира: зрители, новые фолловеры и отписки, сабы, битсы, рейды, клипы и чат.'],
  ['#texts', 'Текстовые источники OBS: поменяйте текст здесь — он сразу изменится на стриме.'],
  ['#twitch', 'Вход в Twitch, название и категория эфира.'],
];
for (const [sel, text] of HELP) {
  if (!text) continue;
  const card = $(sel)?.closest('.card');
  const title = card?.querySelector('h2');
  if (!title || card.querySelector('.help-btn')) continue;
  const tip = h('p', { class: 'card-help', hidden: true }, text);
  const btn = h('button', { class: 'help-btn', type: 'button', title: 'Что это?', 'aria-label': 'Что это?', onclick: (e) => { e.preventDefault(); e.stopPropagation(); tip.hidden = !tip.hidden; } }, '?');
  title.append(btn);
  const head = title.closest('.card-head') || title;
  head.after(tip);
}

function refreshClarity() { renderStart(); renderMomentHint(); liteTwitchCard(); }
setInterval(refreshClarity, 3000);
