import { loadEnvConfig, saveEnvValue } from "./config.js";

async function main() {
  const envConfig = loadEnvConfig();
  const argToken = process.argv[2]?.trim();
  const botToken = argToken || envConfig.botToken;

  if (!botToken) {
    console.error("❌ Укажите токен бота от @BotFather:");
    console.error("   npm run bot-setup <BOT_TOKEN>");
    process.exit(1);
  }

  const base = `https://api.telegram.org/bot${botToken}`;

  const meRes = await fetch(`${base}/getMe`, { signal: AbortSignal.timeout(10000) });
  const meJson = await meRes.json();
  if (!meJson.ok) {
    console.error(`❌ Неверный BOT_TOKEN: ${meJson.description || meRes.status}`);
    process.exit(1);
  }

  console.log(`✅ Бот найден: ${meJson.result.first_name} (@${meJson.result.username})`);
  saveEnvValue("BOT_TOKEN", botToken);
  console.log("💾 BOT_TOKEN сохранён в .env");

  const updRes = await fetch(`${base}/getUpdates?limit=100`, { signal: AbortSignal.timeout(10000) });
  const updJson = await updRes.json();
  if (!updJson.ok) {
    console.warn(`⚠️ Не удалось прочитать getUpdates: ${updJson.description || updRes.status}`);
    process.exit(0);
  }

  const chats = new Map();
  for (const upd of updJson.result || []) {
    const c =
      upd.channel_post?.chat ||
      upd.my_chat_member?.chat ||
      upd.message?.chat ||
      null;
    if (!c || !c.id) continue;
    chats.set(String(c.id), {
      id: String(c.id),
      type: c.type || "unknown",
      title: c.title || [c.first_name, c.last_name].filter(Boolean).join(" ") || c.username || String(c.id),
      username: c.username ? `@${c.username}` : "",
    });
  }

  if (chats.size === 0) {
    console.log("\nℹ️ Бот пока не видит ни одного канала/чата.");
    console.log("   1) Создай канал в Telegram (можно закрытый).");
    console.log(`   2) Добавь @${meJson.result.username} администратором в этот канал (с правом публикации).`);
    console.log("   3) Напиши в канал любое сообщение (например, «тест»).");
    console.log("   4) Снова запусти: npm run bot-setup");
    return;
  }

  console.log("\n=== НАЙДЕННЫЕ ЧАТЫ / КАНАЛЫ ===");
  const list = [...chats.values()];
  for (const c of list) {
    console.log(`• [${c.type}] ${c.id} ${c.username} | ${c.title}`);
  }

  // Prefer channels if present, otherwise use the most recent chat
  const channels = list.filter((c) => c.type === "channel");
  const chosen = channels.length > 0 ? channels[channels.length - 1] : list[list.length - 1];
  saveEnvValue("TARGET_CHANNEL", chosen.id);
  console.log(`\n💾 TARGET_CHANNEL автоматически сохранён в .env: ${chosen.id} (${chosen.title})`);

  // Send a quick confirmation message
  try {
    const sendRes = await fetch(`${base}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chosen.id,
        text: "✅ Бот авто-монитора подключён! Сюда будут приходить найденные варианты авто.",
      }),
      signal: AbortSignal.timeout(10000),
    });
    const sendJson = await sendRes.json();
    if (sendJson.ok) {
      console.log("📨 Тестовое сообщение успешно отправлено в канал!");
    } else {
      console.warn(`⚠️ Не удалось отправить тестовое сообщение: ${sendJson.description}`);
    }
  } catch (err) {
    console.warn(`⚠️ Ошибка отправки тестового сообщения: ${err.message}`);
  }
}

main().catch((err) => {
  console.error("❌ Ошибка:", err.message || err);
  process.exit(1);
});
