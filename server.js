// Браузерный режим: панель запускается из консоли (start.bat / npm start).
// Откройте адрес из консоли в браузере, на телефоне или в доке OBS.
// Приложение для Windows запускает тот же сервер из electron/main.js.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { startPanel } from './lib/panel-server.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

try {
  const panel = await startPanel({
    dataDir: path.join(ROOT, 'data'),
    configPath: path.join(ROOT, 'config.json'),
  });
  const urls = panel.lanUrls();
  console.log('\n  Панель управления стримом запущена\n');
  console.log(`  На этом компьютере / в доке OBS:  http://localhost:${panel.port}`);
  console.log(`  Озвучка и алерты (в OBS «Браузер»): http://localhost:${panel.port}/player`);
  for (const u of urls) console.log(`  С телефона (та же Wi-Fi сеть):    ${u}`);
  if (urls[0]) {
    console.log('\n  Отсканируйте камерой телефона:\n');
    console.log(await QRCode.toString(urls[0], { type: 'terminal', small: true }));
  }
  if (!panel.config.panelPassword) {
    console.log('  ⚠  Пароль панели не задан: управлять может любой в вашей сети. Задайте его в настройках панели.\n');
  }
  // Ctrl+C: дописать настройки озвучки на диск и выйти
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { panel.tts.stop(); } catch { /* выходим всё равно */ } process.exit(0); });
} catch (e) {
  console.error(e.code === 'EADDRINUSE' ? `${e.message} Или запустите с PORT=3001.` : e);
  process.exit(1);
}
