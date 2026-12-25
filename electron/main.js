// Приложение Stream Panel для Windows: окно панели, значок в трее, автозапуск,
// глобальные горячие клавиши и автообновление. Внутри работает тот же сервер,
// что и в браузерном режиме, поэтому телефон, док OBS и алерты открываются как раньше.
import { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, shell, dialog, clipboard, Notification, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import updaterPkg from 'electron-updater';
import { startPanel } from '../lib/panel-server.js';
import { toAccelerator } from './keys.js';

const { autoUpdater } = updaterPkg;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICON = path.join(HERE, 'icons', 'icon.png');
const TRAY_ON = path.join(HERE, 'icons', 'tray-on.png');
const TRAY_OFF = path.join(HERE, 'icons', 'tray-off.png');

// Stream Panel Lite — отдельное приложение из того же кода: свои настройки, порт 3001, две вкладки.
// Сборка Lite помечает package.json полем streamPanelEdition (см. electron-builder-lite.json).
const PKG = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')); } catch { return {}; } })();
const LITE = PKG.streamPanelEdition === 'lite' || process.argv.includes('--lite') || process.env.SP_LITE === '1';
const NAME = LITE ? 'Stream Panel Lite' : 'Stream Panel';
app.setName(NAME);
if (LITE) app.setPath('userData', path.join(app.getPath('appData'), NAME)); // своя папка настроек, отдельно от полной версии
app.setAppUserModelId(LITE ? 'app.streampanel.lite' : 'app.streampanel.desktop');

// Только одна копия: повторный запуск показывает уже открытое окно.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(main).catch((e) => {
    dialog.showErrorBox(NAME, `Не удалось запустить панель:\n${e.message}`);
    app.exit(1);
  });
}

const USER = () => app.getPath('userData');
const PREFS_PATH = () => path.join(USER(), 'app.json');

let panel = null;
let win = null;
let tray = null;
let quitting = false;
let obsConnected = false;
const localToken = crypto.randomBytes(24).toString('hex');
const update = { status: 'idle', version: '', error: '', percent: 0 };
let globalFailed = [];

// ---------- Настройки приложения ----------

const prefs = { minimizeToTray: true, trayHintShown: false, bounds: null, playInApp: false };
function loadPrefs() {
  try { Object.assign(prefs, JSON.parse(fs.readFileSync(PREFS_PATH(), 'utf8'))); } catch { /* по умолчанию */ }
}
function savePrefs() {
  try { fs.writeFileSync(PREFS_PATH(), JSON.stringify(prefs, null, 2)); } catch { /* не критично */ }
}

const autostart = () => app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin;
function setAutostart(on) {
  app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] });
}

function appState() {
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    autostart: autostart(),
    minimizeToTray: prefs.minimizeToTray,
    update: { ...update },
    globalFailed,
    dataDir: USER(),
  };
}
const pushState = () => win?.webContents.send('app-state', appState());

// ---------- Перенос настроек из браузерной версии ----------

// Ищем папку старой версии в привычных местах, иначе предлагаем выбрать её вручную.
function findOldInstall() {
  const home = os.homedir();
  const names = ['obs-stream-panel', 'obs-stream-panel-main'];
  const bases = [home, ...['Desktop', 'Documents', 'Downloads', 'Рабочий стол', 'OneDrive/Desktop', 'OneDrive/Documents', 'OneDrive/Рабочий стол'].map((d) => path.join(home, d)), 'C:\\', 'D:\\'];
  for (const b of bases) for (const n of names) {
    const dir = path.join(b, n);
    if (fs.existsSync(path.join(dir, 'config.json')) || fs.existsSync(path.join(dir, 'data', 'macros.json'))) return dir;
  }
  return null;
}

function copyOldInstall(dir) {
  const cfg = path.join(dir, 'config.json');
  if (fs.existsSync(cfg)) fs.copyFileSync(cfg, path.join(USER(), 'config.json'));
  const data = path.join(dir, 'data');
  if (fs.existsSync(data)) fs.cpSync(data, path.join(USER(), 'data'), { recursive: true });
}

// Lite при первом запуске предлагает взять подключение к OBS и авто-категорию из полной версии.
// Вход в Twitch не копируем: у Twitch одноразовые токены обновления, и одна из программ разлогинилась бы.
async function migrateLiteFromFull() {
  const full = path.join(app.getPath('appData'), 'Stream Panel');
  if (!fs.existsSync(path.join(full, 'config.json'))) return;
  const { response } = await dialog.showMessageBox({
    type: 'question', title: NAME,
    message: 'Взять настройки из Stream Panel?',
    detail: 'Будут скопированы подключение к OBS, пароль панели и игры авто-категории. В Twitch нужно будет войти один раз заново. Полная версия не изменится.',
    buttons: ['Перенести', 'Начать с нуля'], defaultId: 0, cancelId: 1, noLink: true,
  });
  if (response !== 0) return;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(full, 'config.json'), 'utf8'));
    if (!cfg.port || cfg.port === 3000) cfg.port = 3001; // чтобы Lite и полная версия не мешали друг другу
    fs.writeFileSync(path.join(USER(), 'config.json'), JSON.stringify(cfg, null, 2), { mode: 0o600 });
    const ac = path.join(full, 'data', 'auto-category.json');
    if (fs.existsSync(ac)) { fs.mkdirSync(path.join(USER(), 'data'), { recursive: true }); fs.copyFileSync(ac, path.join(USER(), 'data', 'auto-category.json')); }
  } catch (e) {
    dialog.showErrorBox(NAME, `Не удалось перенести настройки: ${e.message}`);
  }
}

async function migrateIfFirstRun() {
  if (fs.existsSync(path.join(USER(), 'config.json'))) return;
  if (LITE) return migrateLiteFromFull();
  const found = findOldInstall();
  const buttons = found ? ['Перенести', 'Выбрать другую папку…', 'Начать с нуля'] : ['Выбрать папку…', 'Начать с нуля'];
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: NAME,
    message: 'Перенести настройки из браузерной версии?',
    detail: found
      ? `Найдена папка панели:\n${found}\n\nБудут скопированы настройки OBS и Twitch, кнопки, моменты и вход в Twitch. Старая папка не изменится.`
      : 'Если вы раньше запускали панель через start.bat, выберите её папку (в ней лежат config.json и data). Старая папка не изменится.',
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  });
  let dir = null;
  if (found && response === 0) dir = found;
  else if (buttons[response].startsWith('Выбрать')) {
    const r = await dialog.showOpenDialog({ title: 'Папка панели (с config.json)', properties: ['openDirectory'] });
    if (!r.canceled) dir = r.filePaths[0];
  }
  if (!dir) return;
  try {
    copyOldInstall(dir);
  } catch (e) {
    dialog.showErrorBox(NAME, `Не удалось перенести настройки: ${e.message}`);
  }
}

// ---------- Окно ----------

function createWindow(show) {
  const b = prefs.bounds;
  const visible = b && screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
  });
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 360, minHeight: 500,
    ...(visible ? b : {}),
    show: false,
    title: NAME,
    icon: ICON,
    backgroundColor: '#0e0e10',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: [`--sp-token=${localToken}`],
    },
  });
  if (prefs.maximized) win.maximize();
  Menu.setApplicationMenu(null);
  const origin = `http://localhost:${panel.port}`;
  win.loadURL(LITE ? `${origin}/lite` : origin);

  // Ссылки (клипы, twitch.tv/activate, README) открываются в обычном браузере.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(origin)) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  // F5 — обновить, Ctrl+Shift+I — инструменты разработчика (на случай ошибок).
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5') { win.webContents.reload(); e.preventDefault(); }
    if (input.control && input.shift && input.key.toLowerCase() === 'i') { win.webContents.toggleDevTools(); e.preventDefault(); }
  });

  win.once('ready-to-show', () => { if (show) win.show(); });
  const remember = () => {
    if (!win || win.isMinimized()) return;
    prefs.maximized = win.isMaximized();
    if (!prefs.maximized) prefs.bounds = win.getBounds();
    savePrefs();
  };
  win.on('resize', remember);
  win.on('move', remember);
  win.on('close', (e) => {
    if (quitting || !prefs.minimizeToTray) return;
    e.preventDefault();
    win.hide();
    if (!prefs.trayHintShown && Notification.isSupported()) {
      new Notification({ title: `${NAME} работает в трее`, body: 'Телефон и кнопки продолжают работать. Чтобы выйти, нажмите на значок в трее → «Выход».', icon: ICON }).show();
      prefs.trayHintShown = true;
      savePrefs();
    }
  });
  win.on('closed', () => { win = null; });
}

function showWindow() {
  if (!panel) return;
  if (!win) createWindow(true);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------- Трей ----------

// Озвучка и алерты прямо из приложения: скрытое окно с плеером, без источника в OBS.
let playerWin = null;
function createPlayerWindow() {
  if (playerWin) return;
  playerWin = new BrowserWindow({
    show: false, width: 800, height: 450, skipTaskbar: true,
    webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', contextIsolation: true, sandbox: true },
  });
  playerWin.loadURL(`http://localhost:${panel.port}/player?clean`);
  playerWin.on('closed', () => { playerWin = null; });
}
function destroyPlayerWindow() {
  if (playerWin) { playerWin.destroy(); playerWin = null; }
}
function notify(body) {
  if (Notification.isSupported()) new Notification({ title: NAME, body, icon: ICON }).show();
}

function trayImage(on) {
  const img = nativeImage.createFromPath(on ? TRAY_ON : TRAY_OFF);
  return img.isEmpty() ? nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }) : img;
}

function buildTrayMenu() {
  const urls = panel.lanUrls();
  const updateItem = update.status === 'ready'
    ? { label: `Перезапустить и обновить до ${update.version}`, click: () => installUpdate() }
    : { label: 'Проверить обновления', enabled: app.isPackaged && update.status !== 'checking' && update.status !== 'downloading', click: () => checkUpdates(true) };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть панель', click: showWindow },
    { label: obsConnected ? '● OBS подключён' : '○ OBS не подключён', enabled: false },
    { type: 'separator' },
    {
      label: 'Адрес для телефона',
      submenu: urls.length
        ? [...urls.map((u) => ({ label: `${u}  (копировать)`, click: () => clipboard.writeText(u) })),
          { type: 'separator' },
          { label: 'Показать QR-код', click: () => { showWindow(); win.webContents.send('show-settings'); } }]
        : [{ label: 'Нет сети', enabled: false }],
    },
    ...(LITE ? [] : [{ label: 'Плеер озвучки и алертов для OBS (копировать адрес)', click: () => clipboard.writeText(`http://localhost:${panel.port}/player`) },
    {
      label: 'Воспроизводить озвучку в приложении (без OBS)', type: 'checkbox', checked: prefs.playInApp, click: (i) => {
        prefs.playInApp = i.checked; savePrefs();
        if (i.checked) {
          createPlayerWindow();
          notify('Озвучка и звуки алертов теперь идут из приложения. Не добавляйте плеер ещё и в OBS — иначе всё прозвучит дважды. Картинки алертов на стриме видны только через плеер в OBS.');
        } else destroyPlayerWindow();
      },
    }]),
    { type: 'separator' },
    { label: 'Запускать вместе с Windows', type: 'checkbox', checked: autostart(), click: (i) => { setAutostart(i.checked); pushState(); } },
    { label: 'Сворачивать в трей при закрытии', type: 'checkbox', checked: prefs.minimizeToTray, click: (i) => { prefs.minimizeToTray = i.checked; savePrefs(); pushState(); } },
    updateItem,
    { label: 'Открыть папку с данными', click: () => shell.openPath(USER()) },
    { type: 'separator' },
    { label: 'Выход', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(`${NAME} ${app.getVersion()} — ${obsConnected ? 'OBS подключён' : 'OBS не подключён'}`);
}

function createTray() {
  tray = new Tray(trayImage(false));
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  buildTrayMenu();
}

// ---------- Глобальные горячие клавиши ----------

const armed = new Map();
function registerGlobalKeys(list) {
  globalShortcut.unregisterAll();
  globalFailed = [];
  const seen = new Set();
  for (const m of list || []) {
    if (!m.global || !m.key) continue;
    const acc = toAccelerator(m.key);
    if (!acc || seen.has(acc)) { globalFailed.push(m.id); continue; }
    seen.add(acc);
    let ok = false;
    try {
      ok = globalShortcut.register(acc, () => {
        if (m.confirm) {
          const t = armed.get(m.id);
          if (!t || Date.now() - t > 3000) { armed.set(m.id, Date.now()); return; }
          armed.delete(m.id);
        }
        panel.runMacro(m.id).catch(() => { /* ошибку покажет панель */ });
      });
    } catch { ok = false; }
    if (!ok) globalFailed.push(m.id);
  }
  pushState();
}

// ---------- Автообновление (GitHub Releases) ----------

function setUpdate(patch) {
  Object.assign(update, patch);
  pushState();
  if (tray) buildTrayMenu();
}

function initUpdater() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => setUpdate({ status: 'checking', error: '' }));
  autoUpdater.on('update-available', (i) => setUpdate({ status: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('update-not-available', () => setUpdate({ status: 'latest' }));
  autoUpdater.on('download-progress', (p) => setUpdate({ status: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => {
    setUpdate({ status: 'ready', version: i.version });
    if (Notification.isSupported()) {
      const n = new Notification({ title: `Доступно обновление ${i.version}`, body: 'Установится при выходе из программы. Нажмите, чтобы обновить сейчас.', icon: ICON });
      n.on('click', () => installUpdate());
      n.show();
    }
  });
  autoUpdater.on('error', (e) => setUpdate({ status: 'error', error: String(e?.message || e).split('\n')[0].slice(0, 200) }));
  setTimeout(() => checkUpdates(false), 10_000);
  setInterval(() => checkUpdates(false), 6 * 3600_000);
}

function checkUpdates(manual) {
  if (!app.isPackaged) return;
  if (update.status === 'downloading' || update.status === 'ready') return;
  autoUpdater.checkForUpdates().catch((e) => { if (manual) setUpdate({ status: 'error', error: e.message }); });
}

function installUpdate() {
  if (update.status !== 'ready') return;
  quitting = true;
  autoUpdater.quitAndInstall(false, true);
}

// ---------- Связь с окном ----------

ipcMain.handle('app:get', () => appState());
ipcMain.handle('app:set', (_e, s = {}) => {
  if ('autostart' in s) setAutostart(s.autostart);
  if ('minimizeToTray' in s) { prefs.minimizeToTray = !!s.minimizeToTray; savePrefs(); }
  buildTrayMenu();
  return appState();
});
ipcMain.handle('app:checkUpdates', () => { checkUpdates(true); return appState(); });
ipcMain.handle('app:installUpdate', () => installUpdate());
ipcMain.handle('app:openData', () => shell.openPath(USER()));

// ---------- Запуск ----------

async function main() {
  loadPrefs();
  fs.mkdirSync(USER(), { recursive: true });
  await migrateIfFirstRun();
  try {
    panel = await startPanel({
      dataDir: path.join(USER(), 'data'),
      configPath: path.join(USER(), 'config.json'),
      localToken,
      defaultPort: LITE ? 3001 : 3000,
    });
  } catch (e) {
    dialog.showErrorBox(NAME, e.message);
    app.exit(1);
    return;
  }
  obsConnected = !!panel.obs.status().connected;
  panel.bus.on('obsStatus', (s) => {
    const on = !!s.connected;
    if (on === obsConnected) return;
    obsConnected = on;
    tray?.setImage(trayImage(on));
    if (tray) buildTrayMenu();
  });
  panel.bus.on('macros', registerGlobalKeys);
  registerGlobalKeys(panel.macros.list);

  createTray();
  if (prefs.playInApp && !LITE) createPlayerWindow();
  createWindow(!process.argv.includes('--hidden'));
  initUpdater();
}

app.on('window-all-closed', () => { /* остаёмся в трее */ });
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  try { panel?.tts.stop(); } catch { /* сохранить настройки озвучки перед выходом */ }
});
