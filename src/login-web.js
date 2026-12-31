import { loadConfig } from "./config.js";
import { TgWebReader, markWebProfileReady } from "./tg-web-reader.js";

async function main() {
  const config = loadConfig();
  const webGroups = (config.sources?.webGroups || []).filter((g) => g.enabled !== false);

  console.log("🌐 Открываю Microsoft Edge с Telegram Web (отдельный профиль)...");
  console.log("📱 Отсканируй QR-код телефоном (Telegram -> Настройки -> Устройства -> Подключить устройство).");
  console.log("⏳ Жду вход (до 3 минут)...\n");

  const reader = new TgWebReader();
  try {
    await reader.launch({ headless: false });
    const loggedIn = await reader.waitForLogin(180_000);
    if (!loggedIn) {
      console.error("❌ Не удалось дождаться входа в Telegram Web. Попробуй запустить login-web.bat ещё раз.");
      process.exitCode = 1;
      return;
    }

    markWebProfileReady();
    console.log("✅ Вход в Telegram Web выполнен и сохранён!");
    console.log("⏳ Жду 3 секунды для сохранения сессии...");
    await new Promise((r) => setTimeout(r, 3000));

    if (webGroups.length > 0) {
      console.log("\n🔎 Проверяю доступ к группам обсуждений:");
      for (const grp of webGroups) {
        try {
          const res = await reader.readGroupMessages(grp);
          console.log(`   • ${grp.name}: видно сообщений с текстом — ${res.messages.length}`);
          if (res.messages.length === 0) {
            console.log(`     ℹ️ Если сообщения не подгрузились, открой канал ${grp.parentChannel || ""} и нажми «Обсудить», чтобы вступить в группу.`);
          }
        } catch (err) {
          console.warn(`   ⚠️ ${grp.name}: ${err.message}`);
        }
      }
    }

    console.log("\n🎉 Готово! Теперь просто запускай start.bat — монитор будет читать и каналы, и группы обсуждений.");
  } finally {
    await reader.close();
  }
}

main().catch((err) => {
  console.error("❌ Ошибка:", err.message || err);
  process.exit(1);
});
