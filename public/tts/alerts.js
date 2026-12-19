'use strict';
// Вкладки «Уведомления» и «Награды»: свои видео/картинки/звуки для подписок, фолловов,
// рейдов, битсов и наград за баллы. Вход в Twitch общий с панелью.
(() => {
  const { $, $$, h, send, update, toast, getS, withS, apiFetch, ask } = window.KR;
  let mediaList = [];
  let twitchRewards = null;

  const EVENTS = [
    { kind: 'follow', title: 'Фоллов', icon: '💜', vars: '{user}', note: 'Нужен вход в Twitch в панели.' },
    { kind: 'sub', title: 'Подписка', icon: '⭐', vars: '{user}, {tierName} — «первого уровня» / «Prime», {tier} — 1/2/3/Prime' },
    { kind: 'resub', title: 'Продление подписки', icon: '🔁', vars: '{user}, {monthsText} — «7 месяцев», {months}, {streak} — подряд, {tierName}, {message} — сообщение зрителя' },
    { kind: 'subgift', title: 'Подарочная подписка', icon: '🎁', vars: '{user} — даритель, {recipient} — получатель, {tierName}, {monthsText}' },
    { kind: 'submysterygift', title: 'Пачка подарков', icon: '🎉', vars: '{user}, {countText} — «5 подписок», {count}, {tierName}' },
    { kind: 'raid', title: 'Рейд', icon: '🚀', vars: '{user} — канал-рейдер, {viewersText} — «42 зрителя», {viewers}' },
    { kind: 'cheer', title: 'Битсы', icon: '💎', vars: '{user}, {bitsText} — «500 битс», {amount}, {message} — сообщение зрителя', note: 'Нужен вход в Twitch в панели.' },
  ];

  // ---------------- общее ----------------
  window.KRAlerts = {
    onMessage(m) {
      if (m.type === 'init') { mediaList = m.media || []; renderAll(); }
      else if (m.type === 'settings') { syncGeneral(); renderTwitch(); renderEditors(); renderRewards(); }
      else if (m.type === 'media') { mediaList = m.list; renderMedia(); renderEditors(true); renderRewards(true); }
    },
  };

  function renderAll() { syncGeneral(); renderTwitch(); renderEditors(); renderRewards(); renderMedia(); }

  // общие настройки (data-key внутри вкладки)
  $$('#tab-alerts [data-key]').forEach((el) => {
    const key = el.dataset.key;
    el.addEventListener('change', () => update({ [key]: el.type === 'checkbox' ? el.checked : el.value }));
  });
  function syncGeneral() {
    const S = getS();
    $$('#tab-alerts [data-key]').forEach((el) => {
      const v = S[el.dataset.key];
      if (el.type === 'checkbox') el.checked = !!v; else if (document.activeElement !== el) el.value = v ?? '';
    });
  }

  // Вход в Twitch общий с панелью — здесь только подсказка, откуда приходят события.
  function renderTwitch() {
    const S = getS();
    const el = $('#twitchInfo');
    if (!el) return;
    el.innerHTML = '';
    if (S.panelChannel) {
      el.append(h('span', { class: 'dot ok' }), ' Twitch: ', h('b', {}, S.panelChannel),
        ' — фолловы, битсы и награды приходят через вход в панели.');
    } else {
      el.append(h('span', { class: 'dot bad' }),
        ' Войдите в Twitch в панели, чтобы приходили фолловы, битсы и награды. Подписки и рейды работают и так — через чат.');
    }
  }

  // ---------------- Выбор файла из медиатеки ----------------
  const KIND_ICON = { video: '🎬', image: '🖼', audio: '🔊' };
  function mediaSelect(value, kinds, onchange, emptyLabel) {
    const sel = h('select', { onchange: (e) => onchange(e.target.value) },
      h('option', { value: '' }, emptyLabel),
      mediaList.filter((f) => kinds.includes(f.kind)).map((f) => h('option', { value: f.name }, `${KIND_ICON[f.kind]} ${f.name}`)));
    if (value && !mediaList.some((f) => f.name === value)) sel.append(h('option', { value }, `⚠ нет файла: ${value}`));
    sel.value = value || '';
    return sel;
  }
  function uploadButton(onDone, accept) {
    const input = h('input', { type: 'file', accept, class: 'hidden', onchange: async () => {
      const f = input.files[0]; if (!f) return;
      const r = await uploadFile(f); input.value = '';
      if (r && r.name) onDone(r.name);
    } });
    return h('span', {}, input, h('button', { class: 'small', title: 'Загрузить файл с компьютера', onclick: () => input.click() }, '⤒'));
  }

  // одна карточка-редактор: событие или награда.
  // Свёрнута в строку (вкл/выкл, название, выбранные файлы, «Проверить»), по нажатию раскрывается.
  const openCards = new Set();
  function editor({ key, title, icon, conf, vars, note, onChange, onTest, extra, head, onDelete }) {
    const set = (patch) => onChange({ ...conf, ...patch });
    const field = (label, input, desc, cls) => h('div', { class: 'field' + (cls ? ' ' + cls : '') }, h('label', {}, label), input, desc ? h('div', { class: 'desc' }, desc) : null);
    const vol = h('b', {}, conf.volume + '%');
    const open = openCards.has(key);
    const short = (n) => n.replace(/^[0-9a-f]{6}-/, '');
    const summary = h('div', { class: 'summary' },
      conf.media ? h('span', { class: 'pill', title: conf.media }, (mediaList.find((f) => f.name === conf.media)?.kind === 'image' ? '🖼 ' : '🎬 ') + short(conf.media)) : null,
      conf.sound ? h('span', { class: 'pill', title: conf.sound }, '🔊 ' + short(conf.sound)) : null,
      !conf.media && !conf.sound ? h('span', { class: 'pill dim' }, 'только текст') : null,
      conf.speak ? h('span', { class: 'pill dim', title: 'Текст озвучивается' }, 'озвучка') : null);
    const toggle = () => { if (openCards.has(key)) openCards.delete(key); else openCards.add(key); card.classList.toggle('open'); };
    const card = h('div', { class: 'card alertCard' + (conf.enabled ? '' : ' off') + (open ? ' open' : ''), 'data-key': key },
      h('div', { class: 'alertHead' },
        h('label', { class: 'switch', title: conf.enabled ? 'Включено' : 'Выключено' }, h('input', { type: 'checkbox', checked: conf.enabled, onchange: (e) => set({ enabled: e.target.checked }) }), h('span')),
        h('button', { class: 'titleBtn', title: 'Настроить', onclick: toggle }, h('span', { class: 'ico' }, icon), h('span', { class: 'ttl' }, title), summary),
        head || null,
        h('button', { class: 'small', title: 'Показать на стриме', onclick: onTest }, '▶', h('span', { class: 'lbl' }, ' Проверить')),
        onDelete ? h('button', { class: 'small danger', title: 'Удалить', onclick: onDelete }, '✕') : null,
        h('button', { class: 'small chev', title: 'Настроить', onclick: toggle }, '▾')),
      h('div', { class: 'alertBody' },
        note ? h('div', { class: 'hint' }, note) : null,
        field('Текст', h('textarea', { rows: 2, onchange: (e) => set({ text: e.target.value }) }, conf.text), 'Переменные: ' + vars),
        h('div', { class: 'grid2' },
          field('Видео или картинка', h('div', { class: 'pick' }, mediaSelect(conf.media, ['video', 'image', 'audio'], (v) => set({ media: v }), '— без картинки —'),
            uploadButton((n) => set({ media: n }), 'video/*,image/*,audio/*,.mov,.apng,.opus'))),
          field('Звук', h('div', { class: 'pick' }, mediaSelect(conf.sound, ['audio'], (v) => set({ sound: v }), '— без звука —'),
            uploadButton((n) => set({ sound: n }), 'audio/*,.opus')))),
        h('div', { class: 'grid2' },
          field(['Громкость ', vol], h('input', { type: 'range', min: 0, max: 100, value: conf.volume,
            oninput: (e) => { vol.textContent = e.target.value + '%'; }, onchange: (e) => set({ volume: Number(e.target.value) }) })),
          field('Показ, с', h('input', { type: 'number', min: 1, max: 60, value: conf.duration, title: 'Видео показывается до конца, картинка — не меньше этого времени', onchange: (e) => set({ duration: Number(e.target.value) }) }))),
        h('div', { class: 'row tight' },
          h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: conf.speak, onchange: (e) => set({ speak: e.target.checked }) }), h('span'), ' Озвучивать текст'),
          ...(extra?.switches || [])),
        ...(extra?.fields || [])));
    return card;
  }

  // ---------------- События ----------------
  function renderEditors(keepFocus) {
    const box = $('#alertEditors');
    if (keepFocus && box.contains(document.activeElement)) return;
    const S = getS(); if (!S.alerts) return;
    box.innerHTML = '';
    const save = (kind) => (c) => update({ alerts: { ...getS().alerts, [kind]: c } });
    for (const ev of EVENTS) {
      const conf = S.alerts[ev.kind];
      const extra = { switches: [], fields: [] };
      if (ev.kind === 'cheer') {
        const s = save('cheer');
        extra.switches.push(h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: conf.readMessage, onchange: (e) => s({ ...conf, readMessage: e.target.checked }) }), h('span'), ' Читать сообщение зрителя'));
        extra.fields.push(h('div', { class: 'field' }, h('label', {}, 'Объявлять от, битс'), h('input', { type: 'number', min: 1, value: conf.minBits, onchange: (e) => s({ ...conf, minBits: Number(e.target.value) }) })));
      }
      if (ev.kind === 'resub') extra.switches.push(h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: conf.readMessage, onchange: (e) => save('resub')({ ...conf, readMessage: e.target.checked }) }), h('span'), ' Читать сообщение зрителя'));
      if (ev.kind === 'raid') {
        const s = save('raid');
        extra.fields.push(h('div', { class: 'grid2' },
          h('div', { class: 'field' }, h('label', {}, 'Объявлять от, зрителей'), h('input', { type: 'number', min: 0, value: conf.minViewers, onchange: (e) => s({ ...conf, minViewers: Number(e.target.value) }) })),
          h('div', { class: 'field' }, h('label', {}, 'Большой рейд от (0 — нет)'), h('input', { type: 'number', min: 0, value: conf.bigViewers, onchange: (e) => s({ ...conf, bigViewers: Number(e.target.value) }) }))),
          h('div', { class: 'grid2' },
            h('div', { class: 'field' }, h('label', {}, 'Видео большого рейда'), h('div', { class: 'pick' }, mediaSelect(conf.bigMedia, ['video', 'image', 'audio'], (v) => s({ ...conf, bigMedia: v }), '— как у обычного —'), uploadButton((n) => s({ ...conf, bigMedia: n }), 'video/*,image/*,audio/*'))),
            h('div', { class: 'field' }, h('label', {}, 'Звук большого рейда'), h('div', { class: 'pick' }, mediaSelect(conf.bigSound, ['audio'], (v) => s({ ...conf, bigSound: v }), '— как у обычного —'), uploadButton((n) => s({ ...conf, bigSound: n }), 'audio/*')))));
      }
      box.append(editor({
        key: ev.kind, title: ev.title, icon: ev.icon, conf, vars: ev.vars, note: ev.note, extra, onChange: save(ev.kind),
        onTest: () => send({ type: 'testAlert', kind: ev.kind, viewers: ev.kind === 'raid' ? Math.max(42, conf.minViewers) : undefined }),
        head: ev.kind === 'raid' && conf.bigViewers ? h('button', { class: 'small', title: 'Проверить большой рейд', onclick: () => send({ type: 'testAlert', kind: 'raid', viewers: conf.bigViewers }) }, '▶ Большой') : null,
      }));
    }
  }

  // ---------------- Награды ----------------
  const saveRewards = (list) => update({ rewards: list });
  function renderRewards(keepFocus) {
    const box = $('#rewardEditors');
    if (keepFocus && box.contains(document.activeElement)) return;
    const S = getS(); const list = S.rewards || [];
    box.innerHTML = '';
    if (!list.length) box.append(h('div', { class: 'card empty' }, 'Пока нет наград. Загрузите их с Twitch или добавьте вручную по названию.'));
    list.forEach((r, i) => {
      const change = (c) => { const next = getS().rewards.slice(); next[i] = c; saveRewards(next); };
      box.append(editor({
        key: r.id, title: r.title || 'Награда', icon: '🎁', conf: r,
        vars: '{user} — зритель, {reward} — название, {input} — текст зрителя, {cost} — цена',
        note: r.rewardId ? null : 'Привязана по названию — оно должно совпадать с наградой на Twitch.',
        onChange: change,
        onTest: () => send({ type: 'testReward', id: r.id }),
        onDelete: () => confirm(`Удалить «${r.title}»?`) && saveRewards(getS().rewards.filter((x) => x.id !== r.id)),
        extra: {
          switches: [h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: r.readInput, onchange: (e) => change({ ...r, readInput: e.target.checked }) }), h('span'), ' Читать текст зрителя')],
          fields: [h('div', { class: 'field' }, h('label', {}, 'Название награды на Twitch'), h('input', { value: r.title, onchange: (e) => change({ ...r, title: e.target.value }) }))],
        },
      }));
    });
    renderTwitchRewards();
  }
  $('#rewardAddBtn').onclick = async () => {
    const title = await ask('Название награды (как на Twitch)');
    if (title && title.trim()) saveRewards([...(getS().rewards || []), { title: title.trim() }]);
  };
  async function loadTwitchRewards() {
    $('#rewardsStatus').textContent = 'Загрузка…';
    const r = await apiFetch('/api/tts/rewards').then((x) => x.json()).catch((e) => ({ error: e.message }));
    if (r.error) { $('#rewardsStatus').textContent = r.error; twitchRewards = null; return renderTwitchRewards(); }
    twitchRewards = r;
    $('#rewardsStatus').textContent = r.length ? `Наград на канале: ${r.length}. «+» — настроить реакцию на стриме.` : 'На канале пока нет своих наград';
    renderTwitchRewards();
  }
  $('#rewardsLoadBtn').onclick = loadTwitchRewards;

  // Управление наградами на самом Twitch (создать, вкл/выкл, пауза, цена, удалить).
  async function rewardAction(op, params) {
    const r = await apiFetch('/api/tts/rewards/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, ...params }),
    }).then((x) => x.json()).catch((e) => ({ error: e.message }));
    if (r.error) { toast(r.error); return false; }
    await loadTwitchRewards();
    return true;
  }
  $('#rewardCreateBtn').onclick = async () => {
    const title = await ask('Новая награда на Twitch: название');
    if (!title || !title.trim()) return;
    const cost = await ask('Цена, баллов канала', '100', 'number');
    if (!cost) return;
    const input = confirm('Зритель вводит текст (его можно озвучить)?');
    if (await rewardAction('createReward', { title: title.trim(), cost: Number(cost), inputRequired: input })) toast(`Награда «${title.trim()}» создана`);
  };
  function renderTwitchRewards() {
    const box = $('#twitchRewards'); box.innerHTML = '';
    if (!twitchRewards) return;
    const have = new Set((getS().rewards || []).map((r) => r.rewardId).filter(Boolean));
    for (const tr of twitchRewards) {
      const added = have.has(tr.id);
      const upd = (patch) => rewardAction('updateReward', { rewardId: tr.id, ...patch });
      box.append(h('div', { class: 'twReward' + (tr.enabled && !tr.paused ? '' : ' off') },
        h('button', { class: 'chip reward' + (added ? ' added' : ''), disabled: added, title: added ? 'Реакция уже настроена ниже' : 'Настроить реакцию на стриме',
          style: tr.color ? `--rc:${tr.color}` : null,
          onclick: () => saveRewards([...(getS().rewards || []), { rewardId: tr.id, title: tr.title, readInput: tr.inputRequired }]) },
        tr.image ? h('img', { src: tr.image, alt: '' }) : null, h('b', {}, tr.title), h('span', { class: 'cost' }, tr.cost), added ? h('span', { class: 'ok' }, '✓') : '+'),
        tr.manageable ? h('span', { class: 'twrActions' },
          h('button', { class: 'small', title: tr.enabled ? 'Скрыть награду' : 'Показать награду', onclick: () => upd({ enabled: !tr.enabled }) }, tr.enabled ? 'вкл' : 'выкл'),
          h('button', { class: 'small', title: 'Пауза: видна, но взять нельзя', onclick: () => upd({ paused: !tr.paused }) }, tr.paused ? '▶' : '⏸'),
          h('button', { class: 'small', title: 'Изменить цену', onclick: async () => {
            const v = await ask(`Цена «${tr.title}», баллов`, String(tr.cost), 'number');
            if (v) upd({ cost: Number(v) });
          } }, 'цена'),
          h('button', { class: 'small danger', title: 'Удалить с Twitch', onclick: () => confirm(`Удалить награду «${tr.title}» с Twitch?`) && rewardAction('deleteReward', { rewardId: tr.id }) }, '✕'))
          : h('span', { class: 'hint', title: 'Twitch позволяет менять только награды, созданные через панель' }, tr.enabled ? '' : 'выкл')));
    }
  }

  // ---------------- Медиатека ----------------
  async function uploadFile(file) {
    if (file.size > 300 * 1024 * 1024) { toast(`${file.name}: больше 300 МБ`); return null; }
    const bar = $('#mediaProgress');
    bar.classList.remove('hidden');
    try {
      const r = await new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open('POST', withS('/api/tts/media/upload?name=' + encodeURIComponent(file.name)));
        x.upload.onprogress = (e) => {
          const p = e.lengthComputable ? Math.round(e.loaded / e.total * 100) : 0;
          bar.firstElementChild.style.width = p + '%'; bar.lastElementChild.textContent = `${file.name} — ${p}%`;
        };
        x.onload = () => { try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(e); } };
        x.onerror = () => reject(new Error('сеть'));
        x.send(file);
      });
      if (r.error) { toast(`${file.name}: ${r.error}`); return null; }
      toast(`Загружено: ${r.name}`);
      return r;
    } catch (e) { toast('Ошибка загрузки: ' + e.message); return null; }
    finally { bar.classList.add('hidden'); }
  }
  $('#mediaUploadBtn').onclick = async () => {
    const files = [...$('#mediaFiles').files];
    if (!files.length) return toast('Выберите файлы');
    for (const f of files) await uploadFile(f);
    $('#mediaFiles').value = '';
  };
  function usedIn(name) {
    const S = getS(); const out = [];
    for (const ev of EVENTS) { const c = S.alerts?.[ev.kind]; if (c && [c.media, c.sound, c.bigMedia, c.bigSound].includes(name)) out.push(ev.title); }
    for (const r of S.rewards || []) if (r.media === name || r.sound === name) out.push(r.title);
    return out;
  }
  function renderMedia() {
    const ul = $('#mediaList'); ul.innerHTML = '';
    $('#mediaCount').textContent = mediaList.length ? `(${mediaList.length})` : '';
    if (!mediaList.length) { ul.append(h('li', { class: 'empty' }, 'Пока пусто — загрузите видео, картинку или звук')); return; }
    for (const f of mediaList) {
      const url = withS('/media/' + encodeURIComponent(f.name));
      const preview = f.kind === 'video' ? h('video', { src: url + '#t=0.5', muted: true, preload: 'metadata', onmouseenter: (e) => e.target.play().catch(() => {}), onmouseleave: (e) => e.target.pause() })
        : f.kind === 'image' ? h('img', { src: url, alt: '', loading: 'lazy' })
          : h('div', { class: 'audioIcon' }, '🔊');
      const used = usedIn(f.name);
      ul.append(h('li', {},
        h('div', { class: 'thumb' }, preview),
        h('div', { class: 'name', title: f.name }, f.name),
        h('div', { class: 'meta' }, `${KIND_ICON[f.kind]} ${f.sizeMb} МБ` + (used.length ? ` · ${used.join(', ')}` : '')),
        h('div', { class: 'actions' },
          h('button', { class: 'small', title: 'Послушать/посмотреть здесь', onclick: () => window.open(url, '_blank') }, '👁'),
          h('button', { class: 'small danger', title: 'Удалить файл', onclick: () => confirm(`Удалить ${f.name}?` + (used.length ? `\nИспользуется: ${used.join(', ')}` : '')) && send({ type: 'mediaDelete', name: f.name }) }, '✕'))));
    }
  }
})();
