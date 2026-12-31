@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist ".env" (
  echo [!] Файл .env не найден. Скопируйте .env.example в .env и заполните настройки.
  pause
  exit /b 1
)

echo === Гибридный запуск car-monitor (бот на ПК + Qwen 4 на Google Colab) ===
echo.
set /p COLAB_URL="Вставь URL туннеля из Colab (например https://xxx.trycloudflare.com): "
set /p COLAB_KEY="Вставь API-ключ из Colab: "

if "%COLAB_URL%"=="" (
  echo [!] URL не может быть пустым.
  pause
  exit /b 1
)

rem Убираем завершающий слэш если пользователь его вставил
if "%COLAB_URL:~-1%"=="/" set "COLAB_URL=%COLAB_URL:~0,-1%"

set "LLM_BASE_URL=%COLAB_URL%/v1"
set "LLM_API_KEY=%COLAB_KEY%"
set "STRATA_AUTOSTART=false"

echo.
echo LLM сервер: %LLM_BASE_URL%
echo Для остановки нажмите Ctrl+C
echo.
npm start
echo.
pause
