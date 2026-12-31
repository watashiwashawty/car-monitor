import { Api } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatPrice(rub) {
  if (!Number.isFinite(rub)) return "не указана";
  return `${new Intl.NumberFormat("ru-RU").format(Math.round(rub))} ₽`;
}

function formatCondition(rating) {
  switch (rating) {
    case "good": return "хорошее";
    case "average": return "среднее";
    case "poor": return "плохое";
    default: return "не указано";
  }
}

function truncateText(str, maxLen) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trimEnd() + "…";
}

/**
 * Formats an approved car listing as Telegram HTML.
 * When `forPhotoCaption` is true, guarantees total length <= 1020 chars
 * so Telegram photo captions never fail with MESSAGE_TOO_LONG.
 */
export function formatPostHtml(ad, decision, sourceMeta = {}, { forPhotoCaption = false } = {}) {
  const d = decision?.data || {};
  const model = escapeHtml(d.model || "Автомобиль");
  const year = d.year ? ` ${d.year}` : "";
  const price = escapeHtml(formatPrice(d.price_rub));
  const city = escapeHtml(d.city || (sourceMeta.local ? "не указан (локальный чат)" : "не указан"));
  const score = Number.isFinite(d.score) ? `${d.score}/10` : "—";
  const cond = escapeHtml(formatCondition(d.condition_rating));

  const badges = [];
  if (decision?.offlineMode) badges.push("⚠️ <i>LLM была оффлайн (базовый фильтр)</i>");
  if (d.is_taxi) badges.push("🚕 <i>Была в такси (по описанию живая)</i>");

  const headerLines = [
    `🚗 <b>${model}${year} — ${price}</b>`,
    `📍 ${city} | ⭐ ${score} | Состояние: ${cond}`,
  ];
  if (badges.length) headerLines.push(badges.join("\n"));

  const aiLines = [];
  if (d.summary) aiLines.push(`\n💬 <b>Разбор:</b> ${escapeHtml(d.summary)}`);
  if (d.pros?.length) aiLines.push(`✅ ${escapeHtml(d.pros.join("; "))}`);
  if (d.cons?.length) aiLines.push(`❗ ${escapeHtml(d.cons.join("; "))}`);

  const contactParts = [];
  if (ad.phone) contactParts.push(`📞 ${escapeHtml(ad.phone)}`);
  if (ad.senderUsername) contactParts.push(`@${escapeHtml(ad.senderUsername)}`);

  const footerLines = [];
  if (contactParts.length) footerLines.push(`Контакт: ${contactParts.join(" | ")}`);
  const srcName = escapeHtml(sourceMeta.title || sourceMeta.name || "Telegram");
  if (ad.link) {
    footerLines.push(`🔗 <a href="${escapeHtml(ad.link)}">Открыть объявление</a> (${srcName})`);
  } else {
    footerLines.push(`📣 Источник: ${srcName}`);
  }

  const headAndAi = [...headerLines, ...aiLines].join("\n");
  const footer = "\n\n" + footerLines.join("\n");

  const maxTotal = forPhotoCaption ? 1000 : 3900;
  const remainingForOriginal = maxTotal - headAndAi.length - footer.length - 30;

  let originalBlock = "";
  if (remainingForOriginal > 60 && ad.text) {
    const excerpt = truncateText(ad.text.replace(/\n{3,}/g, "\n\n"), Math.min(remainingForOriginal, forPhotoCaption ? 380 : 1800));
    originalBlock = `\n\n<blockquote>${escapeHtml(excerpt)}</blockquote>`;
  }

  let result = `${headAndAi}${originalBlock}${footer}`;
  if (forPhotoCaption && result.length > 1020) {
    // Fallback compact caption if HTML entities inflated length
    result = `${headerLines.join("\n")}${footer}`;
  }
  return result;
}

async function sendViaBotApi(envConfig, htmlText, photoBuffers = []) {
  const base = `https://api.telegram.org/bot${envConfig.botToken}`;
  const chatId = envConfig.targetChannel;

  if (!photoBuffers || photoBuffers.length === 0) {
    const res = await fetch(`${base}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const json = await res.json();
    if (!json.ok) throw new Error(`Bot API sendMessage: ${json.description || res.status}`);
    return json;
  }

  if (photoBuffers.length === 1) {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", htmlText);
    form.append("parse_mode", "HTML");
    form.append("photo", new Blob([photoBuffers[0]], { type: "image/jpeg" }), "car.jpg");
    const res = await fetch(`${base}/sendPhoto`, { method: "POST", body: form });
    const json = await res.json();
    if (!json.ok) throw new Error(`Bot API sendPhoto: ${json.description || res.status}`);
    return json;
  }

  const form = new FormData();
  form.append("chat_id", chatId);
  const media = photoBuffers.map((_, idx) => {
    const key = `photo${idx}`;
    form.append(key, new Blob([photoBuffers[idx]], { type: "image/jpeg" }), `car_${idx}.jpg`);
    return idx === 0
      ? { type: "photo", media: `attach://${key}`, caption: htmlText, parse_mode: "HTML" }
      : { type: "photo", media: `attach://${key}` };
  });
  form.append("media", JSON.stringify(media));
  const res = await fetch(`${base}/sendMediaGroup`, { method: "POST", body: form });
  const json = await res.json();
  if (!json.ok) throw new Error(`Bot API sendMediaGroup: ${json.description || res.status}`);
  return json;
}

async function resolveTargetEntity(client, targetChannel) {
  let ref = String(targetChannel || "").trim();
  if (/^-?\d+$/.test(ref)) ref = BigInt(ref);
  return client.getEntity(ref);
}

async function sendViaMtproto(client, envConfig, htmlText, photoBuffers = []) {
  const target = await resolveTargetEntity(client, envConfig.targetChannel);

  if (!photoBuffers || photoBuffers.length === 0) {
    return client.sendMessage(target, {
      message: htmlText,
      parseMode: "html",
      linkPreview: false,
    });
  }

  const files = photoBuffers.map((buf, idx) => new CustomFile(`car_${idx}.jpg`, buf.length, "", buf));
  return client.sendFile(target, {
    file: files.length === 1 ? files[0] : files,
    caption: htmlText,
    parseMode: "html",
    forceDocument: false,
  });
}

export async function sendToChannel(client, envConfig, ad, decision, sourceMeta, photoBuffers = []) {
  if (!envConfig.targetChannel) {
    throw new Error("Не указан TARGET_CHANNEL в .env");
  }
  const hasPhotos = Array.isArray(photoBuffers) && photoBuffers.length > 0;
  const htmlText = formatPostHtml(ad, decision, sourceMeta, { forPhotoCaption: hasPhotos });

  if (envConfig.botToken) {
    return sendViaBotApi(envConfig, htmlText, photoBuffers);
  }
  return sendViaMtproto(client, envConfig, htmlText, photoBuffers);
}

// Keep Api import check clear if needed by consumers
export { Api };
