/**
 * Zero-auth Telegram public channel reader via https://t.me/s/<username>
 * Works without my.telegram.org API_ID / API_HASH.
 */

export function decodeHtmlEntities(str) {
  return String(str ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function extractMessageText(block) {
  const marker = '<div class="tgme_widget_message_text js-message_text"';
  const start = block.indexOf(marker);
  if (start === -1) return "";
  const contentStart = block.indexOf(">", start);
  if (contentStart === -1) return "";

  const footerIdx = block.indexOf('<div class="tgme_widget_message_footer', contentStart);
  const rawSlice = footerIdx !== -1
    ? block.slice(contentStart + 1, footerIdx)
    : block.slice(contentStart + 1);

  return decodeHtmlEntities(
    rawSlice
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseChannelHtml(html, username) {
  const cleanUser = String(username || "").replace(/^@/, "").trim();
  const titleMatch =
    html.match(/tgme_channel_info_header_title"><span[^>]*>([^<]+)</) ||
    html.match(/tgme_widget_message_owner_name[^>]*><span[^>]*>([^<]+)</);
  const channelTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).trim() : `@${cleanUser}`;

  const parts = String(html || "").split('<div class="tgme_widget_message_wrap');
  const posts = [];

  for (let i = 1; i < parts.length; i++) {
    const block = parts[i];
    const postMatch = block.match(/data-post="([^"]+)"/);
    if (!postMatch) continue;
    const postRef = postMatch[1];
    const slashIdx = postRef.lastIndexOf("/");
    const msgId = slashIdx !== -1 ? Number.parseInt(postRef.slice(slashIdx + 1), 10) : NaN;
    if (!Number.isFinite(msgId)) continue;

    const text = extractMessageText(block);

    const dateMatch = block.match(/<time[^>]+datetime="([^"]+)"/);
    const dateMs = dateMatch ? Date.parse(dateMatch[1]) : NaN;
    const dateSec = Number.isFinite(dateMs) ? Math.floor(dateMs / 1000) : 0;

    const photoUrls = [];
    const photoWrapRe = /tgme_widget_message_photo_wrap[\s\S]*?background-image:\s*url\((?:'([^']+)'|"([^"]+)"|([^)]+))\)/g;
    for (const m of block.matchAll(photoWrapRe)) {
      const url = (m[1] || m[2] || m[3] || "").trim();
      if (url && !photoUrls.includes(url)) {
        photoUrls.push(url);
      }
    }

    posts.push({
      msgId,
      text,
      dateSec,
      photoUrls,
      link: `https://t.me/${cleanUser}/${msgId}`,
      channelTitle,
    });
  }

  return { channelTitle, posts };
}

export async function fetchChannelPosts(username, { maxPages = 2, minTimestampSec = 0 } = {}) {
  const cleanUser = String(username || "").replace(/^@/, "").trim();
  const byId = new Map();
  let channelTitle = `@${cleanUser}`;
  let beforeId = null;

  for (let page = 0; page < maxPages; page++) {
    const url = beforeId
      ? `https://t.me/s/${cleanUser}?before=${beforeId}`
      : `https://t.me/s/${cleanUser}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} для ${url}`);
    }
    const html = await res.text();
    const parsed = parseChannelHtml(html, cleanUser);
    if (parsed.channelTitle) channelTitle = parsed.channelTitle;
    if (parsed.posts.length === 0) break;

    let minId = Infinity;
    let oldestSec = Infinity;
    for (const p of parsed.posts) {
      byId.set(p.msgId, p);
      if (p.msgId < minId) minId = p.msgId;
      if (p.dateSec > 0 && p.dateSec < oldestSec) oldestSec = p.dateSec;
    }

    if (minTimestampSec > 0 && oldestSec < minTimestampSec) break;
    if (!Number.isFinite(minId) || (beforeId !== null && minId >= beforeId)) break;
    beforeId = minId;
  }

  const posts = [...byId.values()].sort((a, b) => a.msgId - b.msgId);
  return { channelTitle, posts };
}

export async function downloadPhotoUrls(urls, maxPhotos = 4) {
  const buffers = [];
  for (const url of urls || []) {
    if (buffers.length >= maxPhotos) break;
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length > 0) buffers.push(buf);
    } catch {
      // Skip failed photo download gracefully
    }
  }
  return buffers;
}
