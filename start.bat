@echo off
chcp 65001 >nul
title Stream Panel
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js не найден. Установите LTS-версию с https://nodejs.org и запустите этот файл снова.
  echo.
  start "" https://nodejs.org
  pause
  exit /b 1
)

if not exist node_modules (
  echo  Первый запуск: устанавливаю зависимости...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo  Не удалось установить зависимости. Проверьте интернет и попробуйте снова.
    pause
    exit /b 1
  )
)

node server.js
echo.
echo  Панель остановлена.
pause
