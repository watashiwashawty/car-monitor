import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export function normalizeChatRef(entry) {
  if (typeof entry === "string") {
    return normalizeChatRef({ id: entry, name: entry, local: true, enabled: true });
  }
  let raw = String(entry?.id ?? "").trim();
  // Support https://t.me/username, http://t.me/username, t.me/username
  const tmeMatch = raw.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/(?!\+)(?:s\/)?([A-Za-z0-9_]{3,})(?:[/?#].*)?$/i);
  if (tmeMatch) {
    raw = "@" + tmeMatch[1];
  } else if (/^[A-Za-z][A-Za-z0-9_]{3,}$/.test(raw)) {
    raw = "@" + raw;
  }
  return {
    id: raw,
    name: entry?.name || raw,
    local: entry?.local !== false,
    enabled: entry?.enabled !== false,
    mtprotoOnly: Boolean(entry?.mtprotoOnly),
    includeDiscussion: Boolean(entry?.includeDiscussion),
  };
}

export function loadConfig(configPath = path.join(ROOT_DIR, "config.json")) {
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw);
  parsed.sources = parsed.sources || {};
  parsed.sources.chats = (parsed.sources.chats || []).map(normalizeChatRef);
  parsed.sources.webGroups = (parsed.sources.webGroups || []).map((g) => ({
    id: String(g?.id ?? "").trim(),
    name: g?.name || String(g?.id ?? "").trim(),
    parentChannel: g?.parentChannel || "",
    parentChannelId: g?.parentChannelId || "",
    local: g?.local !== false,
    enabled: g?.enabled !== false,
  }));
  return parsed;
}

export function loadEnvConfig() {
  const apiIdRaw = (process.env.TG_API_ID || "").trim();
  const apiId = apiIdRaw ? Number.parseInt(apiIdRaw, 10) : 0;
  return {
    tgApiId: Number.isFinite(apiId) ? apiId : 0,
    tgApiHash: (process.env.TG_API_HASH || "").trim(),
    tgSession: (process.env.TG_SESSION || "").trim(),
    targetChannel: (process.env.TARGET_CHANNEL || "").trim(),
    botToken: (process.env.BOT_TOKEN || "").trim(),
    llmBaseUrl: (process.env.LLM_BASE_URL || "http://127.0.0.1:8081/v1").trim().replace(/\/+$/, ""),
    llmModel: (process.env.LLM_MODEL || "auto").trim(),
    llmApiKey: (process.env.LLM_API_KEY || "").trim(),
    llmReasoningEffort: (process.env.LLM_REASONING_EFFORT || "").trim(),
    llmTimeoutMs: Math.max(5000, Number.parseInt(process.env.LLM_TIMEOUT_MS || "120000", 10) || 120000),
    strataAutostart: (process.env.STRATA_AUTOSTART || "true").trim().toLowerCase() !== "false",
    strataPreset: (process.env.STRATA_PRESET || "Qwen4 Compact").trim(),
    rustingStrataModel: (process.env.RUSTINGSTRATA_MODEL || "").trim(),
  };
}

export function saveEnvValue(key, value, envPath = path.join(ROOT_DIR, ".env")) {
  let content = "";
  if (fs.existsSync(envPath)) {
    content = fs.readFileSync(envPath, "utf8");
  }
  const line = `${key}=${value}`;
  const regex = new RegExp(`^${key}=.*$`, "m");
  if (regex.test(content)) {
    content = content.replace(regex, line);
  } else {
    if (content && !content.endsWith("\n")) content += "\n";
    content += line + "\n";
  }
  fs.writeFileSync(envPath, content, "utf8");
}
