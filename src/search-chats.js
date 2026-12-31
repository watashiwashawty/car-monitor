import { Api } from "telegram";
import { loadEnvConfig } from "./config.js";
import { createClient, idToString } from "./telegram-client.js";

const DEFAULT_QUERIES = [
  "авторынок уфа",
  "авто башкортостан",
  "авторынок башкирия",
];

async function main() {
  const envConfig = loadEnvConfig();
  if (!envConfig.tgSession) {
    console.error("❌ Сначала выполните вход командой: npm run login");
    process.exit(1);
  }

  const cliArgs = process.argv.slice(2).filter((a) => a.trim().length > 0);
  const queries = cliArgs.length > 0 ? cliArgs : DEFAULT_QUERIES;

  const client = createClient(envConfig);
  await client.connect();

  try {
    const seen = new Map();

    for (const q of queries) {
      console.log(`\n🔎 Поиск в Telegram: "${q}"...`);
      try {
        const res = await client.invoke(new Api.contacts.Search({ q, limit: 20 }));
        const chats = Array.isArray(res?.chats) ? res.chats : [];
        if (chats.length === 0) {
          console.log("   (ничего не найдено)");
          continue;
        }
        for (const c of chats) {
          const rawId = idToString(c.id);
          const uname = c.username ? `@${c.username}` : null;
          const key = uname || rawId;
          if (seen.has(key)) continue;
          const entry = {
            type: c.broadcast ? "Канал" : "Чат",
            uname: uname || `(-100${rawId})`,
            members: c.participantsCount ?? "?",
            title: c.title || rawId,
          };
          seen.set(key, entry);
          console.log(`   [${entry.type}] ${entry.uname} | ${entry.members} уч. | ${entry.title}`);
        }
      } catch (err) {
        console.warn(`   ⚠️ Ошибка поиска "${q}": ${err.message}`);
      }
    }

    console.log(`\nВсего уникальных чатов/каналов найдено: ${seen.size}`);
    console.log("Подсказка: понравившиеся @username можно скопировать в config.json -> sources.chats");
  } finally {
    await client.disconnect().catch(() => {});
  }
}

main().catch((err) => {
  console.error("❌ Ошибка:", err.message || err);
  process.exit(1);
});
