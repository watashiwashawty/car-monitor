import fs from "node:fs";
import path from "node:path";
import { NewMessage } from "telegram/events/index.js";
import { ROOT_DIR, loadConfig, loadEnvConfig } from "./config.js";
import { prefilterAd, ruleOnlyDecision } from "./prefilter.js";
import { ensureLlmReady, analyzeWithLlm, evaluateDecision } from "./llm.js";
import { DedupStore } from "./dedup.js";
import {
  createClient,
  resolveMonitoredChats,
  normalizeChatId,
  idToString,
  buildMessageLink,
  downloadPhotosFromMessages,
} from "./telegram-client.js";
import { fetchChannelPosts, downloadPhotoUrls } from "./web-scraper.js";
import { TgWebReader, hasWebProfile } from "./tg-web-reader.js";
import { sendToChannel } from "./notifier.js";

function parseArgs(argv) {
  const args = { scanOnly: false, dryRun: false, hours: null, mode: null, showBrowser: false };
  for (const a of argv) {
    if (a === "--scan-only") args.scanOnly = true;
    if (a === "--dry-run") args.dryRun = true;
    if (a === "--show-browser") args.showBrowser = true;
    const h = a.match(/^--hours=(\d+)$/);
    if (h) args.hours = Number.parseInt(h[1], 10);
    const m = a.match(/^--mode=(web|mtproto)$/i);
    if (m) args.mode = m[1].toLowerCase();
  }
  return args;
}

class AsyncQueue {
  constructor() {
    this.chain = Promise.resolve();
  }
  push(task) {
    this.chain = this.chain.then(task).catch((err) => {
      console.error("❌ Ошибка в обработчике:", err?.message || err);
    });
    return this.chain;
  }
  drain() {
    return this.chain;
  }
}

function groupMessagesByAlbum(messages) {
  const groups = [];
  const albumMap = new Map();

  for (const msg of messages) {
    const gid = msg.groupedId ? idToString(msg.groupedId) : null;
    if (gid) {
      if (!albumMap.has(gid)) {
        const group = [];
        albumMap.set(gid, group);
        groups.push(group);
      }
      albumMap.get(gid).push(msg);
    } else {
      groups.push([msg]);
    }
  }
  return groups;
}

/**
 * In-memory dedup wrapper used during --dry-run so data/seen.json stays untouched.
 */
class MemoryDedup {
  constructor() {
    this.msgs = new Set();
    this.hashes = new Set();
    this.fingerprints = new Set();
  }
  hasMessage(chatId, msgId) {
    return this.msgs.has(`${chatId}:${msgId}`);
  }
  hasDuplicate({ chatId, msgId, text, fingerprint }) {
    if (chatId != null && msgId != null && this.hasMessage(chatId, msgId)) return true;
    if (text && this.hashes.has(DedupStore.hashText(text))) return true;
    if (fingerprint && this.fingerprints.has(fingerprint)) return true;
    return false;
  }
  markSeen({ chatId, msgId, text, fingerprint }) {
    if (chatId != null && msgId != null) this.msgs.add(`${chatId}:${msgId}`);
    if (text) this.hashes.add(DedupStore.hashText(text));
    if (fingerprint) this.fingerprints.add(fingerprint);
  }
}

function writeDryRunReport(results) {
  const outDir = path.join(ROOT_DIR, "data");
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "latest-found.md");

  const lines = [
    `# Найденные варианты (тестовый скан ${new Date().toLocaleString("ru-RU")})`,
    "",
    `Всего одобрено: **${results.length}**`,
    "",
  ];

  if (results.length === 0) {
    lines.push("Подходящих объявлений за выбранный период не найдено.");
  } else {
    for (const [i, item] of results.entries()) {
      const d = item.decision.data || {};
      const price = d.price_rub ? `${new Intl.NumberFormat("ru-RU").format(d.price_rub)} ₽` : "не указана";
      lines.push(`## ${i + 1}. ${d.model || "Авто"} ${d.year || ""} — ${price}`);
      lines.push(`- **Город:** ${d.city || "не указан"} | **Оценка:** ${d.score ?? "—"}/10 | **Состояние:** ${d.condition_rating || "unknown"}${d.is_taxi ? " (такси)" : ""}`);
      if (d.summary) lines.push(`- **Разбор:** ${d.summary}`);
      if (d.pros?.length) lines.push(`- **Плюсы:** ${d.pros.join("; ")}`);
      if (d.cons?.length) lines.push(`- **Минусы:** ${d.cons.join("; ")}`);
      if (item.ad.phone) lines.push(`- **Телефон:** ${item.ad.phone}`);
      lines.push(`- **Источник:** [${item.sourceMeta.title || item.sourceMeta.name}](${item.ad.link})`);
      lines.push("");
    }
  }

  fs.writeFileSync(outPath, lines.join("\n"), "utf8");
  return outPath;
}

/**
 * Shared Stage 1 -> Dedup -> Stage 2 LLM -> Fingerprint Dedup -> Send pipeline.
 */
async function evaluateAndDeliver(candidate, ctx) {
  const { chatId, msgId, text, link, senderUsername, sourceMeta, fetchPhotos } = candidate;
  const { client, config, envConfig, dedup, stats, dryRun, foundList } = ctx;

  if (!msgId || !text) return;
  if (dedup.hasMessage(chatId, msgId)) return;

  stats.checked += 1;

  // Stage 1: Fast deterministic pre-filter
  const pre = prefilterAd(text, config);
  if (!pre.passed) {
    dedup.markSeen({ chatId, msgId });
    return;
  }

  stats.prefiltered += 1;
  if (dedup.hasDuplicate({ chatId, msgId, text })) {
    stats.dups += 1;
    dedup.markSeen({ chatId, msgId });
    return;
  }

  console.log(`\n🔎 Кандидат [${sourceMeta.title}] #${msgId} (${pre.models.join(", ")})`);

  // Stage 2: Local LLM (Strata Qwen4 Compact / LM Studio) with fallback
  let decision;
  if (config.filters?.useLlm !== false) {
    try {
      const llmData = await analyzeWithLlm(
        text,
        { chatName: sourceMeta.title, local: sourceMeta.local },
        config,
        envConfig
      );
      decision = evaluateDecision(llmData, pre, config, sourceMeta);
    } catch (err) {
      console.warn(`⚠️ LLM недоступна (${err.message})`);
      if (config.filters?.fallbackIfLlmOffline === "rule_only") {
        decision = ruleOnlyDecision(text, pre, config);
      } else {
        decision = { accepted: false, reason: "LLM недоступна" };
      }
    }
  } else {
    decision = ruleOnlyDecision(text, pre, config);
  }

  if (!decision.accepted) {
    console.log(`   ⏭ Пропущено: ${decision.reason}`);
    dedup.markSeen({ chatId, msgId, text });
    return;
  }

  const fingerprint = DedupStore.makeFingerprint({
    model: decision.data?.model,
    year: decision.data?.year,
    price: decision.data?.price_rub,
    phone: pre.phone,
  });

  if (fingerprint && dedup.hasDuplicate({ chatId: null, msgId: null, text: "", fingerprint })) {
    console.log(`   ♻️ Дубль по телефону/параметрам: ${fingerprint}`);
    stats.dups += 1;
    dedup.markSeen({ chatId, msgId, text, fingerprint });
    return;
  }

  const ad = {
    text,
    phone: pre.phone,
    senderUsername: senderUsername || null,
    link,
  };

  if (dryRun) {
    stats.sent += 1;
    foundList.push({ ad, decision, sourceMeta });
    console.log(`   ✅ [DRY-RUN] ПОДХОДИТ: ${decision.data.model} ${decision.data.year || ""} — ${decision.data.price_rub || "?"} ₽ (${decision.data.score}/10) | ${decision.data.city || "?"} | ${link}`);
  } else {
    const photos = fetchPhotos ? await fetchPhotos() : [];
    try {
      await sendToChannel(client, envConfig, ad, decision, sourceMeta, photos);
      stats.sent += 1;
      console.log(`   ✅ Отправлено в канал: ${decision.data.model} ${decision.data.year || ""} — ${decision.data.price_rub || "?"} ₽ (${decision.data.score}/10)`);
    } catch (err) {
      console.error(`   ❌ Не удалось отправить в канал ${envConfig.targetChannel}: ${err.message}`);
    }
  }

  dedup.markSeen({ chatId, msgId, text, fingerprint });
}

async function processMtprotoGroup(group, sourceMeta, ctx) {
  const sorted = [...group].sort((a, b) => a.id - b.id);
  const textMsg = sorted.find((m) => (m.message || "").trim().length > 0) || sorted[0];
  const text = sorted
    .map((m) => (m.message || "").trim())
    .filter(Boolean)
    .join("\n\n");

  const primaryMsgId = textMsg?.id;
  if (!primaryMsgId || !text) return;

  let senderUsername = null;
  try {
    const sender = await textMsg.getSender();
    senderUsername = sender?.username || null;
  } catch {
    // ignore
  }

  const maxPhotos = ctx.config.monitor?.maxPhotosPerPost ?? 4;
  await evaluateAndDeliver(
    {
      chatId: sourceMeta.id,
      msgId: primaryMsgId,
      text,
      link: buildMessageLink(sourceMeta, primaryMsgId),
      senderUsername,
      sourceMeta,
      fetchPhotos: () => downloadPhotosFromMessages(ctx.client, sorted, maxPhotos),
    },
    ctx
  );
}

async function scanWebChannels(channels, { maxPages, minTimestampSec }, ctx) {
  const maxPhotos = ctx.config.monitor?.maxPhotosPerPost ?? 4;

  for (const ch of channels) {
    const username = ch.id.replace(/^@/, "");
    try {
      const { channelTitle, posts } = await fetchChannelPosts(username, { maxPages, minTimestampSec });
      const recent = minTimestampSec > 0
        ? posts.filter((p) => !p.dateSec || p.dateSec >= minTimestampSec)
        : posts;
      const sourceMeta = {
        id: `web:${username.toLowerCase()}`,
        username,
        name: ch.name || channelTitle,
        title: channelTitle || ch.name || `@${username}`,
        local: ch.local !== false,
      };
      console.log(`   • ${sourceMeta.title} (@${username}): ${recent.length} постов`);
      for (const post of recent) {
        if (!post.text) continue;
        await evaluateAndDeliver(
          {
            chatId: sourceMeta.id,
            msgId: post.msgId,
            text: post.text,
            link: post.link,
            senderUsername: null,
            sourceMeta,
            fetchPhotos: () => downloadPhotoUrls(post.photoUrls, maxPhotos),
          },
          ctx
        );
      }
    } catch (err) {
      console.warn(`⚠️ Не удалось прочитать @${username}: ${err.message}`);
    }
  }
}

async function scanWebGroups(webReader, webGroups, ctx) {
  if (!webReader || !webGroups.length) return;
  const maxPhotos = ctx.config.monitor?.maxPhotosPerPost ?? 4;

  for (const grp of webGroups) {
    try {
      const { title, messages, error } = await webReader.readGroupMessages(grp);
      const sourceMeta = {
        id: `webgrp:${String(grp.id).replace(/[^0-9A-Za-z_]/g, "")}`,
        name: grp.name || title,
        title: grp.name || title,
        local: grp.local !== false,
      };
      if (error) {
        console.warn(`   ⚠️ [Обсуждения] ${sourceMeta.title}: ${error}`);
        continue;
      }
      console.log(`   • [Обсуждения] ${sourceMeta.title}: ${messages.length} сообщений (заголовок: "${title}")`);
      for (const msg of messages) {
        await evaluateAndDeliver(
          {
            chatId: sourceMeta.id,
            msgId: msg.msgId,
            text: msg.text,
            link: msg.link,
            senderUsername: null,
            sourceMeta,
            fetchPhotos: msg.hasPhotos
              ? () => webReader.fetchPhotosForMessage(msg.msgId, maxPhotos)
              : null,
          },
          ctx
        );
      }
    } catch (err) {
      console.warn(`⚠️ Не удалось прочитать обсуждения "${grp.name}": ${err.message}`);
    }
  }
}

async function runWebMode(args, config, envConfig, ctx) {
  if (!args.dryRun && (!envConfig.botToken || !envConfig.targetChannel)) {
    console.error("❌ Для отправки уведомлений в режиме без my.telegram.org нужны BOT_TOKEN и TARGET_CHANNEL в .env");
    console.error("   Получи токен у @BotFather, добавь бота админом в свой канал и запусти:");
    console.error("   npm run bot-setup <BOT_TOKEN>");
    console.error("   (Или проверь найденные машины прямо сейчас без бота: npm run dry-scan)");
    process.exit(1);
  }

  const channels = (config.sources?.chats || []).filter(
    (c) => c.enabled !== false && !c.mtprotoOnly && /^@?[A-Za-z0-9_]{4,}$/.test(c.id)
  );
  const webGroups = (config.sources?.webGroups || []).filter((g) => g.enabled !== false && g.id);

  if (channels.length === 0 && webGroups.length === 0) {
    console.error("❌ В config.json нет включённых каналов или групп.");
    process.exit(1);
  }

  let webReader = null;
  if (webGroups.length > 0) {
    if (hasWebProfile()) {
      try {
        console.log(`💬 Подключаю Telegram Web для чтения обсуждений (${webGroups.length} гр.)...`);
        webReader = await new TgWebReader().launch({ headless: !args.showBrowser });
        const ok = await webReader.waitForLogin(25000);
        if (!ok) {
          console.warn("⚠️ Сессия Telegram Web не авторизована. Запустите login-web.bat заново.");
          await webReader.close();
          webReader = null;
        } else {
          console.log("✅ Telegram Web подключён — группы обсуждений активны!");
        }
      } catch (err) {
        console.warn(`⚠️ Не удалось запустить Telegram Web: ${err.message}`);
        if (webReader) {
          await webReader.close();
          webReader = null;
        }
      }
    } else {
      console.log("ℹ️ Для чтения обсуждений (Перекуп Уфа / Лютый перекуп$) один раз запустите login-web.bat (вход по QR за 5 сек, без my.telegram.org).");
    }
  }

  console.log(`🌐 Режим: Web-Preview (без my.telegram.org) | Каналов: ${channels.length} | Групп обсуждений: ${webReader ? webGroups.length : 0}`);
  if (args.dryRun) {
    console.log("🧪 DRY-RUN: сообщения в Telegram не отправляются, база seen.json не изменяется.");
  } else {
    console.log(`📤 Отправка через Bot API в: ${envConfig.targetChannel}`);
  }

  try {
    const hours = args.hours ?? (args.scanOnly ? (config.monitor?.scanDefaultHours ?? 24) : (config.monitor?.backfillHoursOnStart ?? 24));
    const minTimestampSec = hours > 0 ? Math.floor(Date.now() / 1000) - hours * 3600 : 0;
    const maxPages = args.scanOnly ? (config.monitor?.webMaxPagesOnScan ?? 3) : 2;

    console.log(`\n📚 Сканирование за последние ${hours} ч. (до ${maxPages} стр. на канал)...`);
    await scanWebChannels(channels, { maxPages, minTimestampSec }, ctx);
    await scanWebGroups(webReader, webGroups, ctx);

    if (args.dryRun) {
      const reportPath = writeDryRunReport(ctx.foundList);
      console.log(`\n📄 Отчёт сохранён в: ${reportPath}`);
    }

    if (args.scanOnly) {
      console.log(`\n🏁 Скан завершён. Проверено: ${ctx.stats.checked}, кандидатов: ${ctx.stats.prefiltered}, дублей: ${ctx.stats.dups}, ${args.dryRun ? "одобрено" : "отправлено"}: ${ctx.stats.sent}`);
      return;
    }

    const pollSec = Math.max(30, config.monitor?.pollIntervalSec ?? 90);
    console.log(`\n👀 Мониторинг запущен! Проверяю каналы и обсуждения каждые ${pollSec} сек. Для остановки нажмите Ctrl+C.`);

    let stopping = false;
    process.on("SIGINT", async () => {
      console.log("\n🛑 Остановка монитора...");
      stopping = true;
      if (webReader) await webReader.close();
      process.exit(0);
    });

    while (!stopping) {
      await new Promise((r) => setTimeout(r, pollSec * 1000));
      if (stopping) break;
      console.log(`\n🔄 [${new Date().toLocaleTimeString("ru-RU")}] Проверка новых постов...`);
      await scanWebChannels(channels, { maxPages: 1, minTimestampSec: 0 }, ctx);
      await scanWebGroups(webReader, webGroups, ctx);
    }
  } finally {
    if (webReader) await webReader.close();
  }
}

async function runMtprotoBackfill(client, monitored, hours, ctx) {
  const sinceSec = Math.floor(Date.now() / 1000) - hours * 3600;
  const limit = ctx.config.monitor?.maxBackfillPerChat ?? 100;
  console.log(`\n📚 Сканирование истории за последние ${hours} ч. (до ${limit} сообщений на чат)...`);

  for (const sourceMeta of monitored.values()) {
    try {
      const messages = await client.getMessages(sourceMeta.entity, { limit });
      const recent = messages.filter((m) => (m.date || 0) >= sinceSec);
      const groups = groupMessagesByAlbum(recent).reverse();
      console.log(`   • ${sourceMeta.title}: ${recent.length} свежих сообщений (${groups.length} постов)`);
      for (const group of groups) {
        await processMtprotoGroup(group, sourceMeta, ctx);
      }
    } catch (err) {
      console.warn(`⚠️ Не удалось прочитать историю ${sourceMeta.title}: ${err.message}`);
    }
  }
}

async function runMtprotoMode(args, config, envConfig, ctx) {
  if (!envConfig.tgApiId || !envConfig.tgApiHash || !envConfig.tgSession) {
    console.error("❌ Для режима MTProto нужны TG_API_ID, TG_API_HASH и TG_SESSION в .env.");
    process.exit(1);
  }
  if (!args.dryRun && !envConfig.targetChannel) {
    console.error("❌ Не указан TARGET_CHANNEL в .env (куда пересылать подходящие авто).");
    process.exit(1);
  }

  const client = createClient(envConfig);
  ctx.client = client;
  await client.connect();
  const me = await client.getMe();
  console.log(`👤 Telegram подключён (MTProto): ${me.firstName || ""} ${me.username ? "(@" + me.username + ")" : ""}`);
  if (!args.dryRun) {
    console.log(`📤 Канал для уведомлений: ${envConfig.targetChannel} (${envConfig.botToken ? "через бота" : "от вашего аккаунта"})`);
  }

  const monitored = await resolveMonitoredChats(client, config);
  if (monitored.size === 0) {
    console.error("❌ Не удалось подключить ни одного чата-источника. Проверьте config.json.");
    await client.disconnect().catch(() => {});
    process.exit(1);
  }

  const hours = args.hours ?? (args.scanOnly ? (config.monitor?.scanDefaultHours ?? 24) : (config.monitor?.backfillHoursOnStart ?? 0));
  if (hours > 0) {
    await runMtprotoBackfill(client, monitored, hours, ctx);
  }

  if (args.dryRun) {
    const reportPath = writeDryRunReport(ctx.foundList);
    console.log(`\n📄 Отчёт сохранён в: ${reportPath}`);
  }

  if (args.scanOnly) {
    console.log(`\n🏁 Скан завершён. Проверено: ${ctx.stats.checked}, кандидатов: ${ctx.stats.prefiltered}, дублей: ${ctx.stats.dups}, ${args.dryRun ? "одобрено" : "отправлено"}: ${ctx.stats.sent}`);
    await client.disconnect().catch(() => {});
    return;
  }

  const queue = new AsyncQueue();
  const albumBuffers = new Map();
  const albumTimers = new Map();
  const albumWaitMs = config.monitor?.albumWaitMs ?? 2500;

  client.addEventHandler(async (event) => {
    const msg = event.message;
    if (!msg) return;
    const chatId = normalizeChatId(event.chatId ?? msg.chatId ?? msg.peerId?.channelId ?? msg.peerId?.chatId);
    const sourceMeta = monitored.get(chatId);
    if (!sourceMeta) return;

    const gid = msg.groupedId ? idToString(msg.groupedId) : null;
    if (gid) {
      const key = `${chatId}:${gid}`;
      if (!albumBuffers.has(key)) albumBuffers.set(key, []);
      albumBuffers.get(key).push(msg);
      if (albumTimers.has(key)) clearTimeout(albumTimers.get(key));
      albumTimers.set(
        key,
        setTimeout(() => {
          const group = albumBuffers.get(key) || [];
          albumBuffers.delete(key);
          albumTimers.delete(key);
          queue.push(() => processMtprotoGroup(group, sourceMeta, ctx));
        }, albumWaitMs)
      );
      return;
    }

    queue.push(() => processMtprotoGroup([msg], sourceMeta, ctx));
  }, new NewMessage({}));

  console.log(`\n👀 Мониторинг запущен! Слушаю чатов: ${monitored.size}. Для остановки нажмите Ctrl+C.`);

  process.on("SIGINT", async () => {
    console.log("\n🛑 Остановка монитора...");
    await queue.drain();
    await client.disconnect().catch(() => {});
    process.exit(0);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const envConfig = loadEnvConfig();

  const dedup = args.dryRun
    ? new MemoryDedup()
    : new DedupStore(
        path.join(ROOT_DIR, "data", "seen.json"),
        config.monitor?.dedupTtlDays ?? 14
      );

  // Check LLM server health (auto-starts Strata Qwen4 Compact if enabled)
  if (config.filters?.useLlm !== false) {
    const llmHealth = await ensureLlmReady(envConfig);
    if (llmHealth.ok) {
      console.log(`🧠 Локальная LLM подключена! Модель: ${llmHealth.model} (${envConfig.llmBaseUrl})`);
    } else {
      console.warn(`⚠️ Локальная LLM не отвечает (${llmHealth.error}).`);
      console.warn(`   Включаю запасной режим: ${config.filters?.fallbackIfLlmOffline === "rule_only" ? "базовые правила (без ИИ)" : "пропуск"}.`);
      console.warn(`   Проверьте RustingStrata (${envConfig.llmBaseUrl}) или включите LM Studio.`);
    }
  }

  const ctx = {
    client: null,
    config,
    envConfig,
    dedup,
    stats: { checked: 0, prefiltered: 0, dups: 0, sent: 0 },
    dryRun: args.dryRun,
    foundList: [],
  };

  const hasMtproto = Boolean(envConfig.tgApiId && envConfig.tgApiHash && envConfig.tgSession);
  const mode = args.mode || (hasMtproto ? "mtproto" : "web");

  if (mode === "mtproto") {
    await runMtprotoMode(args, config, envConfig, ctx);
  } else {
    await runWebMode(args, config, envConfig, ctx);
  }
}

main().catch((err) => {
  console.error("❌ Критическая ошибка:", err.message || err);
  process.exit(1);
});
