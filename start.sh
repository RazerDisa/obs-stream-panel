#!/usr/bin/env sh
# Запуск панели на macOS / Linux
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "Установите Node.js: https://nodejs.org"; exit 1; }
[ -d node_modules ] || npm install --omit=dev --no-audit --no-fund || exit 1
exec node server.js
