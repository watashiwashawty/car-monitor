import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { loadEnvConfig, saveEnvValue } from "./config.js";
import { createClient } from "./telegram-client.js";

async function main() {
  const envConfig = loadEnvConfig();
  if (!envConfig.tgApiId || !envConfig.tgApiHash) {
    console.error("❌ Сначала заполните TG_API_ID и TG_API_HASH в файле .env");
    console.error("   Получить их можно на https://my.telegram.org -> API development tools");
    process.exit(1);
  }

  const rl = readline.createInterface({ input, output });
  const client = createClient(envConfig);

  try {
    console.log("🔐 Авторизация в Telegram (userbot для чтения чатов)...");
    await client.start({
      phoneNumber: async () => (await rl.question("Введите номер телефона (+7...): ")).trim(),
      password: async () => (await rl.question("Введите облачный пароль 2FA (если есть): ")).trim(),
      phoneCode: async () => (await rl.question("Введите код из Telegram: ")).trim(),
      onError: (err) => console.error("Ошибка входа:", err.message || err),
    });

    const sessionStr = client.session.save();
    saveEnvValue("TG_SESSION", sessionStr);
    const me = await client.getMe();
    console.log(`\n✅ Успешный вход: ${me.firstName || ""} ${me.username ? "(@" + me.username + ")" : ""}`);
    console.log("💾 Строка сессии автоматически сохранена в .env (TG_SESSION).");
    console.log("\nДальше:");
    console.log("  1) Запустите `npm run chats`, чтобы увидеть все ваши чаты и папки.");
    console.log("  2) Укажите TARGET_CHANNEL в .env.");
    console.log("  3) Запустите `npm run scan` или `start.bat`.");
  } finally {
    rl.close();
    await client.disconnect().catch(() => {});
  }
}

main().catch((err) => {
  console.error("❌ Ошибка:", err.message || err);
  process.exit(1);
});
