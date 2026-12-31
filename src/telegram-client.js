import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

/**
 * Safely convert GramJS BigInteger / BigInt / number / string to string.
 */
export function idToString(id) {
  if (id === null || id === undefined) return "";
  if (typeof id === "object" && typeof id.toString === "function") {
    return id.toString();
  }
  return String(id);
}

/**
 * Normalize Telegram chat/channel IDs so "-1001234567890" and "1234567890"
 * always compare identically inside our monitored-chat Map.
 */
export function normalizeChatId(id) {
  const s = idToString(id).trim();
  if (!s) return "";
  if (s.startsWith("-100")) return s.slice(4);
  if (s.startsWith("-")) return s.slice(1);
  return s;
}

export function createClient(envConfig) {
  if (!envConfig.tgApiId || !envConfig.tgApiHash) {
    throw new Error("Не заполнены TG_API_ID и TG_API_HASH в файле .env");
  }
  const session = new StringSession(envConfig.tgSession || "");
  return new TelegramClient(session, envConfig.tgApiId, envConfig.tgApiHash, {
    connectionRetries: 5,
    useWSS: false,
  });
}

function buildChatMeta(entity, fallback = {}) {
  const normId = normalizeChatId(entity.id);
  const username = entity.username || null;
  const title = entity.title || [entity.firstName, entity.lastName].filter(Boolean).join(" ") || fallback.name || username || normId;
  return {
    id: normId,
    rawId: idToString(entity.id),
    entity,
    username,
    name: fallback.name && fallback.name !== fallback.id ? fallback.name : title,
    title,
    local: fallback.local !== false,
  };
}

/**
 * Resolve monitored chats from config.json `sources.chats` and optional
 * Telegram folder `sources.telegramFolder`.
 * Returns a Map keyed by normalizeChatId(entity.id).
 */
export async function resolveMonitoredChats(client, config) {
  const monitored = new Map();

  // 1. Optional Telegram folder
  const folderName = (config.sources?.telegramFolder || "").trim();
  if (folderName) {
    try {
      const filtersResult = await client.invoke(new Api.messages.GetDialogFilters());
      const filters = Array.isArray(filtersResult?.filters) ? filtersResult.filters : (Array.isArray(filtersResult) ? filtersResult : []);
      const target = filters.find((f) => {
        const titleText = typeof f.title === "string" ? f.title : f.title?.text;
        return titleText && titleText.toLowerCase() === folderName.toLowerCase();
      });

      if (!target) {
        console.warn(`⚠️ Папка Telegram "${folderName}" не найдена.`);
      } else {
        const peers = [...(target.includePeers || []), ...(target.pinnedPeers || [])];
        for (const peer of peers) {
          try {
            const entity = await client.getEntity(peer);
            const meta = buildChatMeta(entity, { local: true });
            if (meta.id && !monitored.has(meta.id)) {
              monitored.set(meta.id, meta);
            }
          } catch {
            // Skip inaccessible peers in folder
          }
        }
        console.log(`📁 Из папки "${folderName}" добавлено чатов: ${monitored.size}`);
      }
    } catch (err) {
      console.warn(`⚠️ Не удалось прочитать папки Telegram: ${err.message}`);
    }
  }

  // 2. Explicit chats from config.json
  const chats = (config.sources?.chats || []).filter((c) => c.enabled !== false && c.id);
  for (const chatCfg of chats) {
    try {
      let targetRef = chatCfg.id;
      if (/^-?\d+$/.test(targetRef)) {
        targetRef = BigInt(targetRef);
      }
      const entity = await client.getEntity(targetRef);
      const meta = buildChatMeta(entity, chatCfg);
      monitored.set(meta.id, meta);
      console.log(`✅ Подключён источник: ${meta.title} (${meta.username ? "@" + meta.username : meta.id})`);

      if (chatCfg.includeDiscussion) {
        try {
          const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
          const linkedId = full?.fullChat?.linkedChatId;
          if (linkedId) {
            const normLinkedId = normalizeChatId(linkedId);
            const discEntity =
              (full.chats || []).find((c) => normalizeChatId(c.id) === normLinkedId) ||
              (await client.getEntity(new Api.PeerChannel({ channelId: linkedId })));
            const discMeta = buildChatMeta(discEntity, {
              name: `${meta.title} (обсуждения)`,
              local: chatCfg.local,
            });
            monitored.set(discMeta.id, discMeta);
            console.log(`💬 Подключены обсуждения: ${discMeta.title} (${discMeta.username ? "@" + discMeta.username : discMeta.id})`);
          } else {
            console.warn(`⚠️ У канала ${meta.title} не найдена привязанная группа обсуждений.`);
          }
        } catch (err) {
          console.warn(`⚠️ Не удалось подключить обсуждения для ${meta.title}: ${err.message}`);
        }
      }
    } catch (err) {
      console.warn(`⚠️ Не удалось подключить чат ${chatCfg.id}: ${err.message}`);
    }
  }

  return monitored;
}

export function buildMessageLink(chatMeta, msgId) {
  if (!msgId) return null;
  if (chatMeta?.username) {
    return `https://t.me/${chatMeta.username}/${msgId}`;
  }
  if (chatMeta?.id && /^\d+$/.test(chatMeta.id)) {
    return `https://t.me/c/${chatMeta.id}/${msgId}`;
  }
  return null;
}

export async function downloadPhotosFromMessages(client, messages, maxPhotos = 4) {
  const buffers = [];
  for (const msg of messages) {
    if (buffers.length >= maxPhotos) break;
    const isPhoto = Boolean(msg?.photo) || (msg?.media?.className === "MessageMediaPhoto");
    if (!isPhoto) continue;
    try {
      const buf = await client.downloadMedia(msg, {});
      if (Buffer.isBuffer(buf) && buf.length > 0) {
        buffers.push(buf);
      }
    } catch (err) {
      console.warn(`⚠️ Не удалось скачать фото сообщения #${msg?.id}: ${err.message}`);
    }
  }
  return buffers;
}
