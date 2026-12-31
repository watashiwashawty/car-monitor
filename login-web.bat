@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Вход в Telegram Web для чтения обсуждений (без my.telegram.org) ===
echo Сейчас откроется отдельное окно Edge. Отсканируй QR-код с телефона.
echo.
npm run login-web
echo.
pause
