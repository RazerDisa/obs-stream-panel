// Авто-категория: панель следит, какая игра идёт на стриме, и сама меняет категорию на Twitch.
//
// Откуда берётся игра:
//   1. OBS — источник «Захват игры» или «Захват окна» в текущей сцене (включённый): в его настройках
//      записано окно вида «Заголовок:Класс:игра.exe». Так учитывается именно то, что видят зрители.
//   2. Запущенные программы (только Windows, приложение или панель на том же ПК) — если в сцене
//      захват экрана. Так узнаются только игры, уже сопоставленные с категорией.
//
// Игра → категория: в первый раз панель ищет категорию на Twitch по названию. Если нашлась одна
// или есть точное совпадение — ставит сама; если вариантов несколько — спрашивает стримера.
// В кадре нет игры (браузер, рабочий стол, картинка, камера, VTuber-моделька) — «Общение» (Just Chatting).
// Сцены можно привязать к категории: на такой сцене категория ставится сразу, что бы ни было в кадре. Категория меняется, когда игра идёт дольше минуты,
// и один раз на появление игры: если стример поменял категорию руками, панель с ним не спорит.
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const TICK_MS = 2_000; // плюс мгновенная проверка по событиям OBS (смена сцены, источника, окна)
const RETRY_MS = 30_000; // повтор смены категории после ошибки
const MAX_MAPPINGS = 300;
export const JUST_CHATTING = { id: '509658', name: 'Just Chatting' };
export const DESKTOP = '#desktop'; // «игра» для браузера/рабочего стола

// Программы, которые захватывают окном, но это не игры
const NOT_GAMES = new Set([
  'obs64.exe', 'obs32.exe', 'obs.exe', 'explorer.exe', 'chrome.exe', 'msedge.exe', 'firefox.exe', 'opera.exe', 'browser.exe', 'yandex.exe',
  'discord.exe', 'telegram.exe', 'skype.exe', 'zoom.exe', 'teams.exe', 'ms-teams.exe', 'slack.exe', 'steam.exe', 'steamwebhelper.exe',
  'epicgameslauncher.exe', 'battle.net.exe', 'galaxyclient.exe', 'eadesktop.exe', 'ubisoftconnect.exe', 'upc.exe',
  'spotify.exe', 'vlc.exe', 'mpc-hc64.exe', 'potplayermini64.exe', 'notepad.exe', 'notepad++.exe', 'code.exe', 'winword.exe', 'excel.exe',
  'powerpnt.exe', 'acrobat.exe', 'stream panel.exe', 'electron.exe', 'applicationframehost.exe',
  // программы для VTuber-моделек
  'vtube studio.exe', 'vtubestudio.exe', 'vseeface.exe', 'warudo.exe', 'vnyan.exe', 'veadotube mini.exe', 'veadotube-mini.exe', 'veadotube.exe',
  'animaze.exe', 'prprlive.exe', 'vtuber maker.exe', 'vtubermaker.exe', 'luppet.exe', 'facerig.exe', '3tene.exe', 'vmagicmirror.exe',
  'webcam motion capture.exe', 'kalidoface.exe', 'mocopi.exe', 'tracking world.exe', 'pngtuber plus.exe', 'pngtuberplus.exe', 'reface.exe',
  'live2dviewerex.exe', 'nizima live.exe', 'nizimalive.exe', 'vroid studio.exe', 'virtualmotioncapture.exe', 'shoost.exe',
]);

export const DEFAULTS = {
  enabled: false,
  onlyLive: true, // менять только во время эфира
  gameSeconds: 0, // игра в кадре дольше стольких секунд — меняем категорию (0 — сразу)
  scenes: {}, // сцена OBS → категория: ставится сразу при переключении на сцену, игры не учитываются
  desktopSeconds: 15, // игры нет в кадре дольше стольких секунд — «Общение» (защита от коротких переключений сцены)
  desktop: JUST_CHATTING, // в кадре нет игры (браузер, рабочий стол, картинка, камера, моделька); null — не менять
  useProcesses: true, // запасной способ — запущенные программы (Windows)
  announce: false,
  announceText: 'Сменили игру: {game}',
};

const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const cat = (c) => (c && c.id && c.name ? { id: String(c.id).slice(0, 20), name: String(c.name).slice(0, 100) } : null);

export function sanitizeSettings(s = {}, base = DEFAULTS) {
  const o = { ...base };
  if (typeof s.enabled === 'boolean') o.enabled = s.enabled;
  if (typeof s.onlyLive === 'boolean') o.onlyLive = s.onlyLive;
  if (typeof s.useProcesses === 'boolean') o.useProcesses = s.useProcesses;
  if (typeof s.announce === 'boolean') o.announce = s.announce;
  if (s.gameSeconds != null) o.gameSeconds = clamp(s.gameSeconds, 0, 1800, 0);
  if (s.desktopSeconds != null) o.desktopSeconds = clamp(s.desktopSeconds, 0, 1800, 15);
  if ('desktop' in s) o.desktop = cat(s.desktop);
  if (s.scenes && typeof s.scenes === 'object' && !Array.isArray(s.scenes)) {
    o.scenes = {};
    for (const [name, c] of Object.entries(s.scenes).slice(0, 50)) {
      const k = String(name).trim().slice(0, 200);
      const v = cat(c);
      if (k && v) o.scenes[k] = v;
    }
  }
  if (typeof s.announceText === 'string') o.announceText = s.announceText.trim().slice(0, 200) || DEFAULTS.announceText;
  return o;
}

/** «Minecraft 1.20#3A Survival:GLFW30:javaw.exe» → { title, exe } (OBS кодирует «:» как #3A) */
export function parseObsWindow(str) {
  if (!str || typeof str !== 'string') return null;
  const parts = str.split(':');
  if (parts.length < 3) return null;
  const dec = (x) => x.replace(/#3A/g, ':').trim();
  const exe = dec(parts[parts.length - 1]).toLowerCase();
  const title = dec(parts.slice(0, parts.length - 2).join(':'));
  if (!/\.exe$/.test(exe)) return null;
  return { exe, title };
}

// Игры, у которых программа или окно называются иначе, чем категория на Twitch
const ALIASES = {
  calabiyau: 'Strinova', // прежнее название Strinova, так называется её программа
  '卡拉彼丘': 'Strinova',
};
const alias = (q) => ALIASES[String(q).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')] || q;

/** Что искать в категориях Twitch: заголовок окна без хвостов, иначе имя программы */
export function searchQuery({ exe, title }) {
  let t = String(title || '')
    // служебный хвост Unreal Engine и др.: «Strinova (64-bit, PCD3D_SM5)», «Game (DX12)»
    .replace(/\s*\((?=[^)]*(64-?bit|32-?bit|d3d|dx\s?\d|sm\d|vulkan|opengl|shipping|development|debug))[^)]*\)/gi, '')
    .replace(/\s+(launcher|лаунчер|client|клиент)\s*$/i, '')
    .replace(/\s*[-–—|]\s*(steam|epic games|directx ?\d+|dx\d+|vulkan|opengl|64-?bit|x64|shipping|launcher).*$/i, '')
    .replace(/\s+v?\d+(\.\d+)+.*$/i, '') // версии: «Minecraft 1.20.1» → «Minecraft»
    .replace(/\s+(by|от)\s+\S.*$/i, '') // «RimWorld by Ludeon Studios» → «RimWorld»
    .replace(/\s*\((c|©)\).*$/i, '')
    .replace(/[™®©]/g, '')
    .trim();
  if (t.length < 2 || /^(untitled|window|game)$/i.test(t)) t = '';
  let base = String(exe || '').replace(/\.exe$/i, '');
  for (let prev = ''; prev !== base;) { prev = base; base = base.replace(/[-_]?(win64|win32|shipping|x64|x86|dx1[12]|vulkan)$/i, ''); }
  base = base.replace(/[_-]+/g, ' ');
  return alias(t || base);
}

const norm = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Какую категорию взять без вопроса: точное совпадение названия или единственный результат поиска */
export function autoPick(query, results, also = []) {
  if (!results?.length) return null;
  const names = [query, ...also].map(norm).filter(Boolean);
  const exact = results.find((r) => names.includes(norm(r.name)));
  if (exact) return exact;
  if (results.length === 1) return results[0];
  // название окна длиннее категории: «RimWorld by Ludeon Studios» → «RimWorld» (берём самое длинное совпадение начала)
  const starts = results.filter((r) => norm(r.name).length >= 4 && names.some((n) => n.startsWith(norm(r.name))))
    .sort((a, b) => norm(b.name).length - norm(a.name).length);
  return starts[0] || null;
}

/**
 * Windows: запущенные .exe (нижний регистр). names — проверить только эти программы (быстрее).
 * null — узнать не удалось (не Windows, ошибка): тогда ничего не фильтруем.
 */
function listProcesses(names) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const args = ['/fo', 'csv', '/nh'];
    if (names?.length === 1) args.push('/fi', `IMAGENAME eq ${names[0]}`);
    execFile('tasklist', args, { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      resolve([...new Set(String(out).split(/\r?\n/).map((l) => (l.match(/^"([^"]+)"/) || [])[1]).filter(Boolean).map((x) => x.toLowerCase()))]);
    });
  });
}

/** Windows: программы с открытым окном — для ручного добавления игры */
function listWindows() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    const ps = 'Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object ProcessName,MainWindowTitle | ConvertTo-Json -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve([]);
      try {
        let list = JSON.parse(String(out) || '[]');
        if (!Array.isArray(list)) list = [list];
        resolve(list.map((p) => ({ exe: `${p.ProcessName}.exe`.toLowerCase(), title: String(p.MainWindowTitle || '') }))
          .filter((p) => !NOT_GAMES.has(p.exe)));
      } catch { resolve([]); }
    });
  });
}

export class AutoCategory {
  /**
   * obs — клиент OBS (call), twitch — панельный Twitch (action, channel, stream, user),
   * isLive() — идёт ли эфир; onChange(state); notice(text); procs/windows — для тестов.
   */
  constructor({ path, obs, twitch, isLive, onChange, notice, now = () => Date.now(), procs = listProcesses, windows = listWindows, settings }) {
    this.path = path;
    this.obs = obs;
    this.twitch = twitch;
    this.isLive = isLive || (() => !!twitch.stream?.live);
    this.onChange = onChange || (() => {});
    this.notice = notice || (() => {});
    this.now = now;
    this.procs = procs;
    this.windows = windows;
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(path, 'utf8')); } catch { /* первый запуск */ }
    this.settings = sanitizeSettings(settings || saved.settings || {});
    // 1.6.9: «Нет игры в кадре» по умолчанию 15 с вместо 60 — переводим один раз, если стример не менял
    if (!settings && saved.settings && (saved.v || 0) < 2 && this.settings.desktopSeconds === 60) this.settings.desktopSeconds = 15;
    this.mappings = saved.mappings && typeof saved.mappings === 'object' ? saved.mappings : {}; // exe → { exe, title, category | null (не менять) }
    this.current = null; // { exe, title, source, since }
    this.appliedFor = null; // exe, для которой уже меняли категорию в этот раз
    this.pending = null; // { exe, title, query, suggestions: [] }
    this.last = null; // { from, to, at, exe } — для «вернуть»
    this.error = '';
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch((e) => { this.error = e.message; }), TICK_MS);
    this.timer.unref?.();
    this.tick().catch(() => {});
  }

  stop() { clearInterval(this.timer); clearTimeout(this.pokeTimer); this.timer = null; }

  /** Что-то поменялось в OBS (сцена, источник, окно захвата) — проверить сразу, не дожидаясь таймера */
  poke() {
    if (!this.settings.enabled || !this.timer) return;
    clearTimeout(this.pokeTimer);
    this.pokeTimer = setTimeout(() => this.tick().catch((e) => { this.error = e.message; }), 300);
  }

  #save() {
    try { fs.writeFileSync(this.path, JSON.stringify({ v: 2, settings: this.settings, mappings: this.mappings }, null, 2)); } catch (e) { this.error = `Не удалось сохранить: ${e.message}`; }
  }

  #changed() { this.onChange(this.public()); }

  public() {
    return {
      settings: this.settings,
      mappings: Object.values(this.mappings).sort((a, b) => a.exe.localeCompare(b.exe)),
      current: this.current && { exe: this.current.exe, title: this.current.title, source: this.current.source, since: this.current.since },
      pending: this.pending,
      waiting: this.waiting || null,
      last: this.last,
      error: this.error,
      category: this.twitch.channel ? { id: this.twitch.channel.gameId, name: this.twitch.channel.gameName } : null,
      platformProcesses: process.platform === 'win32',
    };
  }

  setSettings(s) {
    this.settings = sanitizeSettings(s, this.settings);
    this.#save();
    this.#changed();
    this.poke(); // например, привязали текущую сцену — категория меняется сразу
    return this.settings;
  }

  // ---------- Определение игры ----------

  /**
   * Что захватывают включённые источники текущей сцены (с вложенными сценами и группами):
   * games — окна игр; monitor — захват экрана; desktop — источник с браузером/рабочим столом/не игрой
   */
  async obsCaptures() {
    const res = { games: [], monitor: false, desktop: null };
    if (!this.obs.connected) return res;
    const { currentProgramSceneName: scene } = await this.obs.call('GetCurrentProgramScene');
    res.scene = scene;
    const out = res.games;
    const seen = new Set();
    const walk = async (name, group, depth) => {
      if (depth > 3 || seen.has(name)) return;
      seen.add(name);
      const r = await this.obs.call(group ? 'GetGroupSceneItemList' : 'GetSceneItemList', group ? { sceneName: name } : { sceneName: name }).catch(() => null);
      for (const it of r?.sceneItems || []) {
        if (!it.sceneItemEnabled) continue;
        if (it.isGroup) { await walk(it.sourceName, true, depth + 1); continue; }
        if (it.sourceType === 'OBS_SOURCE_TYPE_SCENE') { await walk(it.sourceName, false, depth + 1); continue; }
        if (/^monitor_capture|^screen_capture|^xshm_input|^pipewire.*screen|^display_capture/.test(it.inputKind || '')) {
          res.monitor = true;
          res.desktop ??= it.sourceName;
          continue;
        }
        if (/^browser_source/.test(it.inputKind || '')) continue; // оверлеи — не считаем
        if (it.inputKind !== 'game_capture' && it.inputKind !== 'window_capture') continue;
        const s = await this.obs.call('GetInputSettings', { inputName: it.sourceName }).catch(() => null);
        const st = s?.inputSettings || {};
        // «Захват любого полноэкранного приложения» (и «по горячей клавише»): OBS не говорит, какое окно.
        // Считаем как захват экрана — ищем среди запущенных игр из списка
        if (it.inputKind === 'game_capture' && st.capture_mode && st.capture_mode !== 'window') { res.monitor = true; continue; }
        const w = parseObsWindow(st.window);
        if (w && !NOT_GAMES.has(w.exe)) out.push({ ...w, kind: it.inputKind, source: it.sourceName });
        else if (w) res.desktop ??= it.sourceName; // браузер, Discord, проводник…
      }
    };
    await walk(scene, false, 0);
    // «Захват игры» важнее «Захвата окна»
    out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'game_capture' ? -1 : 1));
    return res;
  }

  async detect() {
    if (!this.obs.connected) return null; // OBS не подключён — не знаем, что в кадре, ничего не меняем
    const caps = await this.obsCaptures().catch(() => null);
    if (!caps) return null;
    // сцена привязана к категории — она важнее всего, что в кадре
    const bound = this.settings.scenes[caps.scene];
    if (bound) return { exe: `#scene:${caps.scene}:${bound.id}`, title: `Сцена «${caps.scene}»`, source: 'привязка сцены', sceneCategory: bound };
    // источник захвата игры может остаться в сцене, когда сама игра закрыта: OBS помнит окно.
    // На Windows сверяемся со списком запущенных программ (если список получить не удалось — не фильтруем)
    // проверяем только захваченные игры — это быстро, можно на каждой проверке
    if (caps.games.length) {
      const names = [...new Set(caps.games.map((g) => g.exe))];
      const list = await this.procs(names).catch(() => null);
      if (list) {
        const running = new Set(list);
        const closed = caps.games.filter((g) => !running.has(g.exe));
        if (closed.length) caps.desktop ??= closed[0].source;
        caps.games = caps.games.filter((g) => running.has(g.exe));
      }
    }
    if (caps.games.length) {
      const known = caps.games.find((c) => this.mappings[c.exe]);
      const c = known || caps.games[0];
      return { exe: c.exe, title: c.title, source: `OBS: «${c.source}»` };
    }
    // захват всего экрана: игра может быть на экране — ищем среди запущенных известных игр
    if (caps.monitor && this.settings.useProcesses) {
      // полный список программ — дорого, обновляем не чаще раза в 10 с
      const now = this.now();
      if (!this.allProcs || now - this.allProcs.at > 10_000) this.allProcs = { at: now, set: new Set(await this.procs().catch(() => null) || []) };
      const running = this.allProcs.set;
      const hit = Object.values(this.mappings).find((m) => m.category && running.has(m.exe));
      if (hit) return { exe: hit.exe, title: hit.title, source: 'запущенная программа' };
    }
    return { exe: DESKTOP, title: 'Нет игры в кадре', source: caps.desktop ? `OBS: «${caps.desktop}»` : `OBS: сцена «${caps.scene}»`, desktop: true };
  }

  // ---------- Основной цикл ----------

  async tick() {
    // проверки не должны идти одновременно (таймер + событие OBS)
    if (this.ticking) return this.ticking;
    this.ticking = this.#tick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  async #tick() {
    const st = this.settings;
    if (!st.enabled || !this.twitch.user) { if (this.current || this.pending) { this.current = null; this.pending = null; this.#changed(); } return; }
    const live = this.isLive();
    const found = await this.detect();
    const now = this.now();
    let changed = false;

    if (found) {
      if (this.current?.exe !== found.exe) {
        this.current = { ...found, since: now };
        if (this.appliedFor && this.appliedFor !== found.exe) this.appliedFor = null;
        changed = true;
      } else if (this.current.title !== found.title || this.current.source !== found.source) {
        Object.assign(this.current, { title: found.title, source: found.source });
        changed = true;
      }
      const wait = found.sceneCategory ? 0 : found.desktop ? st.desktopSeconds : st.gameSeconds;
      const stable = now - this.current.since >= wait * 1000;
      if (stable && this.appliedFor !== found.exe) {
        let category;
        if (found.sceneCategory) category = found.sceneCategory;
        else if (found.desktop) category = st.desktop;
        else {
          let m = this.mappings[found.exe];
          if (!m && this.pending?.exe !== found.exe) { m = await this.#find(found); changed = true; }
          category = m ? m.category : undefined;
        }
        const waitLive = !!category && st.onlyLive && !live;
        if (waitLive !== !!this.waiting) { this.waiting = waitLive ? 'live' : null; changed = true; }
        // эфир не идёт — не помечаем как сделанное: сменим, как только эфир начнётся
        // после неудачи пробуем снова через 30 с, а не ждём смены игры
        const retryWait = this.retryAt && now < this.retryAt;
        if (category !== undefined && !waitLive && !retryWait) {
          this.appliedFor = found.exe;
          if (category && !(await this.#apply(category, found.exe))) {
            this.appliedFor = null;
            this.retryAt = now + RETRY_MS;
          } else this.retryAt = 0;
          changed = true;
        }
      }
    } else {
      // OBS не подключён: ничего не меняем, но помним, что уже поставили, — после переподключения не дёргаем
      if (this.current || this.waiting) { this.current = null; this.waiting = null; changed = true; }
    }
    if (changed) this.#changed();
  }

  /** Новая игра: ищем категорию; одна подходящая — запоминаем сами, несколько — спрашиваем */
  async #find(found) {
    let query = searchQuery(found);
    const exeQuery = searchQuery({ exe: found.exe, title: '' });
    let results = [];
    try {
      results = await this.twitch.action('searchCategories', { query });
      // по заголовку окна ничего — пробуем по имени программы (RimWorldWin64.exe → RimWorld)
      if (!autoPick(query, results, [found.title, exeQuery]) && exeQuery && norm(exeQuery) !== norm(query)) {
        const more = await this.twitch.action('searchCategories', { query: exeQuery });
        if (autoPick(exeQuery, more, [found.title]) || !results.length) { results = more; query = exeQuery; }
      }
    } catch (e) { this.error = `Поиск категории: ${e.message}`; return null; }
    const pick = autoPick(query, results, [found.title, exeQuery]);
    if (pick && Object.keys(this.mappings).length < MAX_MAPPINGS) {
      const m = { exe: found.exe, title: String(found.title || '').slice(0, 200), category: cat(pick), auto: true };
      this.mappings[found.exe] = m;
      this.#save();
      return m;
    }
    this.pending = { exe: found.exe, title: found.title, query, suggestions: results.slice(0, 5) };
    this.notice(results.length
      ? `🎮 Новая игра ${found.title || found.exe}: на Twitch несколько похожих категорий. Выберите нужную на вкладке «Twitch» → «Авто-категория»`
      : `🎮 Новая игра ${found.title || found.exe}: категория на Twitch не найдена. Выберите её на вкладке «Twitch» → «Авто-категория»`);
    return null;
  }

  /** true — категория стоит (или уже стояла); false — не вышло, попробуем ещё раз */
  async #apply(category, exe) {
    const ch = this.twitch.channel || {};
    if (String(ch.gameId) === String(category.id)) { this.error = ''; return true; }
    const from = ch.gameId ? { id: String(ch.gameId), name: ch.gameName } : null;
    try {
      const after = await this.twitch.action('updateChannel', { gameId: category.id });
      // Twitch ответил без ошибки, но категория другая — значит, не принял
      if (after && after.gameId != null && String(after.gameId) !== String(category.id)) throw new Error(`Twitch оставил «${after.gameName || after.gameId}»`);
      this.error = '';
      this.last = { from, to: category, at: this.now(), exe };
      this.notice(`🎮 Категория Twitch: ${category.name}${from ? ` (было: ${from.name})` : ''}`);
      if (this.settings.announce) {
        const text = this.settings.announceText.replace(/\{game\}/g, category.name);
        this.twitch.action('chat', { message: text }).catch(() => {});
      }
    } catch (e) {
      const first = !this.error;
      this.error = `Не удалось сменить категорию на «${category.name}»: ${e.message}. Пробую снова каждые 30 с`;
      if (first) this.notice(`🎮 ${this.error}`);
      return false;
    }
    return true;
  }

  // ---------- Действия стримера ----------

  /** Подтвердить категорию для игры (из предложения или выбранную вручную); null — не менять для этой игры */
  async confirm({ exe, title, category }) {
    const key = String(exe || '').toLowerCase();
    if (!/\.exe$/.test(key)) throw new Error('Укажите программу игры (.exe)');
    if (Object.keys(this.mappings).length >= MAX_MAPPINGS && !this.mappings[key]) throw new Error('Слишком много игр в списке');
    this.mappings[key] = { exe: key, title: String(title || this.mappings[key]?.title || '').slice(0, 200), category: cat(category) };
    this.#save();
    if (this.pending?.exe === key) this.pending = null;
    // игра уже идёт — меняем сразу, не дожидаясь следующей проверки
    if (this.current?.exe === key && this.mappings[key].category && (this.isLive() || !this.settings.onlyLive)) {
      this.appliedFor = key;
      await this.#apply(this.mappings[key].category, key);
    }
    this.#changed();
    return this.mappings[key];
  }

  dismiss() { this.pending = null; this.#changed(); }

  removeMapping(exe) {
    delete this.mappings[String(exe || '').toLowerCase()];
    this.#save();
    this.#changed();
  }

  /** Вернуть категорию, которая была до последней автоматической смены */
  async undo() {
    if (!this.last?.from) throw new Error('Нечего возвращать');
    const back = this.last.from;
    await this.twitch.action('updateChannel', { gameId: back.id });
    this.notice(`🎮 Категория возвращена: ${back.name}`);
    this.last = null;
    this.#changed();
  }

  async runningWindows() { return this.windows(); }
}
