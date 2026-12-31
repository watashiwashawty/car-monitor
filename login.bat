@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Вход в Telegram (одноразовая настройка сессии) ===
echo.
npm run login
echo.
pause
