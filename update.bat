@echo off
chcp 65001 >nul
title Stream Panel - обновление
cd /d "%~dp0"

where git >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Git не найден. Установите его с https://git-scm.com или скачайте свежий ZIP с GitHub.
  echo  Ваши настройки лежат в config.json и папке data - их не трогайте при замене файлов.
  echo.
  pause
  exit /b 1
)

if not exist .git (
  echo.
  echo  Эта папка скачана как ZIP, а не через git clone, поэтому обновить её автоматически нельзя.
  echo  Установите панель командой:  git clone ^<адрес репозитория^>
  echo  и перенесите в новую папку config.json и папку data.
  echo.
  pause
  exit /b 1
)

echo  Загружаю обновления с GitHub...
git pull --ff-only
if errorlevel 1 (
  echo.
  echo  Не удалось обновить. Возможно, вы меняли файлы панели вручную.
  echo  Ваши настройки (config.json, data) git не трогает.
  pause
  exit /b 1
)

echo  Обновляю зависимости...
call npm install --omit=dev --no-audit --no-fund

echo.
echo  Готово! Запустите start.bat (если панель уже запущена - закройте её окно и запустите снова).
echo.
pause
