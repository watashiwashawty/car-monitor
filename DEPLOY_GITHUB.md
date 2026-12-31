# Бесплатный 24/7 запуск car-monitor на GitHub Actions

Бот запускается каждые **5 минут** прямо на серверах GitHub (бесплатно и безлимитно для публичного репозитория, ноутбук можно полностью выключать). База `data/seen.json` автоматически сохраняется в репозиторий, чтобы не было дубликатов.

---

## Шаг 1. Получи бесплатный API-ключ LLM (без карты)

Рекомендуется **Groq** (очень быстрый, постоянный бесплатный план, без карты):
1. Открой [console.groq.com/keys](https://console.groq.com/keys) и создай аккаунт.
2. Нажми **Create API Key** и скопируй ключ (`gsk_...`).

*(Альтернатива: **OpenRouter** — `https://openrouter.ai/api/v1` и любая модель с суффиксом `:free`.)*

---

## Шаг 2. Создай приватный репозиторий на GitHub и запушь проект

1. На [github.com/new](https://github.com/new) создай **Private** репозиторий (например, `car-monitor`, без README и `.gitignore`).
2. В PowerShell в папке `C:\Users\SKY\Desktop\ag\car-monitor` выполни:

```powershell
git remote add origin https://github.com/<ТВОЙ_ЛОГИН>/car-monitor.git
git push -u origin main
```

> Файл `.env`, `node_modules/` и профиль Telegram Web в репозиторий **не попадают** (закрыты в `.gitignore`).

---

## Шаг 3. Добавь секреты в репозитории GitHub

Перейди в: **Settings → Secrets and variables → Actions → New repository secret** и добавь 3 секрета:

| Имя секрета | Значение |
|---|---|
| `BOT_TOKEN` | Твой токен бота из локального `.env` |
| `TARGET_CHANNEL` | `-100XXXXXXXXXX` |
| `LLM_API_KEY` | Ключ Groq (`gsk_...`) |

*(Необязательно — если хочешь использовать OpenRouter вместо Groq, добавь ещё два секрета: `LLM_BASE_URL` = `https://openrouter.ai/api/v1` и `LLM_MODEL` = например, нужная `:free` модель.)*

---

## Шаг 4. Первый тестовый запуск

1. Открой вкладку **Actions** в репозитории → **Car Monitor** → **Run workflow**.
2. Оставь `hours = 6` (или включи `dry_run` для проверки без отправки) и нажми **Run workflow**.
3. После этого бот будет работать автоматически каждые **5 минут**.

> **Лимит:** для **Public**-репозитория минуты GitHub Actions бесплатны и безлимитны (все ключи хранятся в зашифрованных GitHub Secrets).
>
> **Про группы обсуждений:** в GitHub Actions работают все **14 публичных Telegram-каналов**. Для локальных групп обсуждений Telegram Web по-прежнему можно запускать бот на ПК через [start.bat](start.bat) или [start-colab.bat](start-colab.bat).
