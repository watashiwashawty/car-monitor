import { Api } from "telegram";
import { loadEnvConfig } from "./config.js";
import { createClient, idToString } from "./telegram-client.js";

async function main() {
  const envConfig = loadEnvConfig();
  if (!envConfig.tgSession) {
    console.error("❌ Сначала выполните вход командой: npm run login");
    process.exit(1);
  }

  const client = createClient(envConfig);
  await client.connect();

  try {
    // Print Telegram folders
    console.log("=== ПАПКИ TELEGRAM ===");
    try {
      const filtersResult = await client.invoke(new Api.messages.GetDialogFilters());
      const filters = Array.isArray(filtersResult?.filters) ? filtersResult.filters : (Array.isArray(filtersResult) ? filtersResult : []);
      const named = filters.filter((f) => f.title);
      if (named.length === 0) {
        console.log("(пользовательских папок не найдено)");
      } else {
        for (const f of named) {
          const title = typeof f.title === "string" ? f.title : f.title?.text;
          const count = (f.includePeers?.length || 0) + (f.pinnedPeers?.length || 0);
          console.log(`📁 ${title} (чатов внутри: ${count})`);
        }
      }
    } catch (err) {
      console.log("Не удалось получить папки:", err.message);
    }

    // Print dialogs (channels & groups)
    console.log("\n=== ВАШИ ГРУППЫ И КАНАЛЫ ===");
    const dialogs = await client.getDialogs({ limit: 200 });
    const rows = [];
    for (const d of dialogs) {
      if (!d.isGroup && !d.isChannel) continue;
      const entity = d.entity;
      const rawId = idToString(entity.id);
      const botStyleId = d.isChannel ? `-100${rawId}` : `-${rawId}`;
      const uname = entity.username ? `@${entity.username}` : "(закрытый)";
      rows.push({
        type: d.isChannel && entity.broadcast ? "Канал" : "Чат",
        id: botStyleId,
        uname,
        title: d.title || entity.title || rawId,
      });
    }

    if (rows.length === 0) {
      console.log("(групп и каналов не найдено)");
    } else {
      for (const r of rows) {
        console.log(`[${r.type}] ${r.id} | ${r.uname} | ${r.title}`);
      }
    }

    console.log("\nПодсказка: в config.json можно указать либо `@username`, либо `ID` (например `-100...`),");
    console.log("либо просто название папки Telegram в поле `sources.telegramFolder`.");
  } finally {
    await client.disconnect().catch(() => {});
  }
}

main().catch((err) => {
  console.error("❌ Ошибка:", err.message || err);
  process.exit(1);
});
