#!/usr/bin/env sh
# Обновление панели из GitHub на macOS / Linux
cd "$(dirname "$0")" || exit 1
git pull --ff-only && npm install --omit=dev --no-audit --no-fund && echo "Готово. Перезапустите панель."
