import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Stage 2 LLM analyzer using OpenAI-compatible API (Strata Qwen4 Compact or LM Studio)
 * with deterministic post-LLM guardrails.
 */

function escapeAliasRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

function modelMatchesConfig(rawModel, config) {
  const s = String(rawModel || "").trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  for (const m of config.models || []) {
    if (lower === m.canonical.toLowerCase()) return true;
    for (const alias of [m.canonical, ...(m.aliases || [])]) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeAliasRegex(alias)}(?![\\p{L}\\p{N}])`, "iu");
      if (re.test(s)) return true;
    }
  }
  return false;
}

function buildSystemPrompt(config) {
  const modelLines = (config.models || []).map((m) => `- ${m.canonical}`).join("\n");
  return `Рассуждай максимально кратко (1-2 строки) и сразу верни валидный JSON.
Ты — строгий эксперт по подбору б/у автомобилей в России (регион: Уфа, Башкортостан и радиус 400 км от Уфы).
Твоя задача — проанализировать объявление из Telegram-чата и вернуть СТРОГО ОДИН JSON-объект без пояснений и без markdown.

Целевые модели (ТОЛЬКО они):
${modelLines}

Требования покупателя:
- Бюджет: от ${config.price?.min ?? 200000} до ${config.price?.max ?? 500000} рублей (КПП и двигатель — любые).
- География: Уфа и города в радиусе ~400 км (Башкортостан: Уфа, Стерлитамак, Салават, Нефтекамск, Октябрьский, Туймазы, Белебей, Белорецк, Сибай, Кумертау, Мелеуз, Бирск, Учалы и др.; Татарстан: Набережные Челны, Альметьевск, Нижнекамск, Бугульма, Лениногорск, Елабуга; Оренбург, Бузулук, Орск; Магнитогорск, Златоуст, Миасс, Чебаркуль, Сатка, Троицк, Челябинск; Ижевск, Сарапул, Воткинск, Чайковский). Если указан другой далёкий город (Москва, СПб, Казань, Екатеринбург, Самара, Краснодар, Новосибирск и т.п.) — within_400km_of_ufa = false. Если город не указан — within_400km_of_ufa = null.
- НЕ подходят: не на ходу, после сильного ДТП / тотал / стуканул мотор / под восстановление; проблемы с документами (без ПТС, запрет, арест, залог, не на учёте, вечный учёт, двойник); очень плохое общее состояние ("под переварку", "гнилая в хлам", "много вложений").
- Такси: если машина работала в такси И состояние плохое или сомнительное (уставшая, много косяков, огромный пробег с проблемами) — ставь is_taxi=true и condition_rating="poor" или "average". Если в такси была, но описана честно как ухоженная и в хорошем живом состоянии — condition_rating="good".

Формат ответа (строго JSON):
{
  "is_car_for_sale": true,
  "model": "Hyundai Solaris",
  "year": 2013,
  "price_rub": 450000,
  "city": "Уфа",
  "within_400km_of_ufa": true,
  "is_running": true,
  "docs_ok": true,
  "is_taxi": false,
  "condition_rating": "good",
  "score": 8,
  "summary": "Краткая суть на русском (1-2 предложения)",
  "pros": ["плюс 1", "плюс 2"],
  "cons": ["минус 1"]
}

Пояснения по полям:
- is_car_for_sale: false если это скупка, обмен без продажи, аренда, запчасти, разбор или реклама.
- price_rub: число в рублях (например "450к" -> 450000, "420 т.р." -> 420000). Если цены нет — null.
- condition_rating: одно из "good" | "average" | "poor" | "unknown".
- score: целое от 1 до 10 (насколько вариант интересен для покупки в этом бюджете).`;
}

let cachedModelId = null;

export async function checkLlmHealth(envConfig) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${envConfig.llmBaseUrl}/models`, {
      headers: envConfig.llmApiKey ? { Authorization: `Bearer ${envConfig.llmApiKey}` } : {},
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const json = await res.json();
    const models = Array.isArray(json?.data) ? json.data : [];
    const usable = models.filter((m) => !/embed/i.test(m.id || ""));
    if (envConfig.llmModel && envConfig.llmModel !== "auto") {
      cachedModelId = envConfig.llmModel;
      return { ok: true, model: cachedModelId, available: usable.map((m) => m.id) };
    }
    if (usable.length === 0) {
      return { ok: false, error: "На LLM-сервере не загружена ни одна чат-модель" };
    }
    cachedModelId = usable[0].id;
    return { ok: true, model: cachedModelId, available: usable.map((m) => m.id) };
  } catch (err) {
    return { ok: false, error: err?.name === "AbortError" ? "таймаут" : (err?.message || String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

export function stripThinkingAndParseJson(raw) {
  if (typeof raw !== "string") {
    throw new Error("Пустой ответ от LLM");
  }
  // Remove Qwen3/3.5/3.8 reasoning blocks
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  // Handle unclosed <think> if model hit token limit while thinking
  const openThinkIdx = cleaned.search(/<think>/i);
  if (openThinkIdx !== -1 && !cleaned.includes("{")) {
    throw new Error("LLM не успела закрыть блок <think> (увеличьте max_tokens)");
  }
  if (openThinkIdx !== -1) {
    cleaned = cleaned.slice(0, openThinkIdx).trim();
  }
  // Strip markdown code fences if present
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  const tryParse = (s) => JSON.parse(s.replace(/,\s*([}\]])/g, "$1"));

  try {
    return tryParse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return tryParse(cleaned.slice(start, end + 1));
    }
    throw new Error(`Не удалось разобрать JSON от LLM: ${cleaned.slice(0, 160)}`);
  }
}

function normalizePrice(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "string") {
    const digits = val.replace(/[^\d.]/g, "");
    val = Number.parseFloat(digits);
  }
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return null;
  if (val >= 100 && val <= 999) return Math.round(val * 1000);
  return Math.round(val);
}

export function evaluateDecision(llmData, prefilterResult, config, chatMeta = { local: true }) {
  if (!llmData || typeof llmData !== "object") {
    return { accepted: false, reason: "некорректный ответ LLM" };
  }

  if (llmData.is_car_for_sale !== true) {
    return { accepted: false, reason: "LLM: это не продажа авто" };
  }

  const rawModel = String(llmData.model || "").trim();
  const modelMatches = modelMatchesConfig(rawModel, config);
  if (!modelMatches && (!prefilterResult?.models || prefilterResult.models.length === 0)) {
    return { accepted: false, reason: `LLM: нецелевая модель (${rawModel || "не указана"})` };
  }

  const normalizedPrice = normalizePrice(llmData.price_rub);
  const minP = config.price?.min ?? 200000;
  const maxP = config.price?.max ?? 500000;

  if (normalizedPrice === null) {
    if (!config.price?.allowMissingPrice) {
      return { accepted: false, reason: "цена не указана" };
    }
  } else if (normalizedPrice < minP || normalizedPrice > maxP) {
    return { accepted: false, reason: `цена ${normalizedPrice} ₽ вне диапазона ${minP}–${maxP} ₽` };
  }

  if (config.filters?.rejectNotRunning && llmData.is_running === false) {
    return { accepted: false, reason: "авто не на ходу" };
  }

  if (config.filters?.rejectDocIssues && llmData.docs_ok === false) {
    return { accepted: false, reason: "проблемы с документами" };
  }

  const withinGeo = llmData.within_400km_of_ufa;
  if (withinGeo === false) {
    return { accepted: false, reason: `вне радиуса 400 км от Уфы (${llmData.city || "неизвестный город"})` };
  }
  if (withinGeo === null && !(chatMeta.local && config.geo?.assumeLocalIfCityMissing)) {
    return { accepted: false, reason: "город не указан, чат не отмечен как локальный" };
  }

  const cond = String(llmData.condition_rating || "unknown").toLowerCase();
  if (config.filters?.rejectPoorCondition && cond === "poor") {
    return { accepted: false, reason: "плохое состояние авто" };
  }

  if (config.filters?.rejectTaxiBadCondition && llmData.is_taxi === true && cond !== "good") {
    return { accepted: false, reason: `авто из-под такси с состоянием "${cond}"` };
  }

  const score = Number.isFinite(Number(llmData.score)) ? Number(llmData.score) : 0;
  const minScore = config.filters?.minAiScore ?? 5;
  if (score < minScore) {
    return { accepted: false, reason: `низкая оценка LLM (${score}/10 < ${minScore})` };
  }

  return {
    accepted: true,
    reason: `одобрено LLM (${score}/10)`,
    offlineMode: false,
    data: {
      is_car_for_sale: true,
      model: modelMatches ? rawModel : (prefilterResult?.models?.[0] || rawModel),
      year: Number.isFinite(Number(llmData.year)) ? Number(llmData.year) : (prefilterResult?.year || null),
      price_rub: normalizedPrice,
      city: llmData.city || prefilterResult?.cityHint || null,
      within_400km_of_ufa: withinGeo === true || (chatMeta.local && withinGeo === null),
      is_running: llmData.is_running !== false,
      docs_ok: llmData.docs_ok !== false,
      is_taxi: llmData.is_taxi === true,
      condition_rating: cond,
      score,
      summary: String(llmData.summary || "").trim(),
      pros: Array.isArray(llmData.pros) ? llmData.pros.map(String).slice(0, 4) : [],
      cons: Array.isArray(llmData.cons) ? llmData.cons.map(String).slice(0, 4) : [],
    },
  };
}

export async function ensureLlmReady(envConfig) {
  const initial = await checkLlmHealth(envConfig);
  if (initial.ok) return initial;

  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(`${envConfig.llmBaseUrl}/`);
  const localAppData = process.env.LOCALAPPDATA || "";

  if (!envConfig.strataAutostart || !isLocal || !localAppData) {
    return initial;
  }

  // Prefer RustingStrata (CUDA) when installed
  const rustingExe = path.join(localAppData, "Programs", "RustingStrata", "rustingstrata.exe");
  const defaultModel = path.join(
    localAppData,
    "rusting_strata",
    "models",
    "Qwen4-35B-A3B-abliterated-UD-IQ2_XS",
    "Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf"
  );
  const modelPath = envConfig.rustingStrataModel || defaultModel;

  if (fs.existsSync(rustingExe) && fs.existsSync(modelPath)) {
    let addr = "127.0.0.1:8081";
    try {
      const u = new URL(envConfig.llmBaseUrl);
      addr = `${u.hostname}:${u.port || "8081"}`;
    } catch { /* keep default */ }

    console.log(`🚀 Запускаю RustingStrata (${path.basename(modelPath)}) на ${addr}...`);
    const child = spawn(
      rustingExe,
      [
        "serve",
        "--model", modelPath,
        "--gpu",
        "--backend", "cuda",
        "--ctx", "131072",
        "--kv", "q4",
        "--cache-ram", "512",
        "--vram-margin", "1024",
        "--chunk", "1024",
        "--mtp", "1",
        "--ple-rows", "disk",
        "--addr", addr,
      ],
      { detached: true, windowsHide: true, stdio: "ignore" }
    );
    child.unref();

    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const h = await checkLlmHealth(envConfig);
      if (h.ok) return h;
    }
    return checkLlmHealth(envConfig);
  }

  // Fallback: legacy official Strata
  const strataCmd = path.join(localAppData, "Strata", "terminal", "current", "bin", "strata.cmd");
  if (!fs.existsSync(strataCmd)) {
    return initial;
  }

  console.log(`🚀 Запускаю Strata (пресет "${envConfig.strataPreset}")...`);
  await new Promise((resolve) => {
    const child = spawn("cmd.exe", ["/c", strataCmd, "launch", "--preset", envConfig.strataPreset, "--yes", "--no-tui"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve();
    }, 180_000);
    child.stdout?.on("data", (d) => process.stdout.write(d));
    child.stderr?.on("data", (d) => process.stderr.write(d));
    child.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  return checkLlmHealth(envConfig);
}

export async function analyzeWithLlm(text, context, config, envConfig) {
  let model = envConfig.llmModel && envConfig.llmModel !== "auto" ? envConfig.llmModel : cachedModelId;
  if (!model) {
    const health = await checkLlmHealth(envConfig);
    if (!health.ok) {
      throw new Error(`LLM сервер недоступен: ${health.error}`);
    }
    model = health.model;
  }

  const userPrompt = [
    `Чат-источник: ${context.chatName || "неизвестен"} (локальный для Уфы/400км: ${context.local ? "да" : "нет"})`,
    `Текст объявления:`,
    text.slice(0, 3500),
  ].join("\n");

  const isLocalLlm = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(`${envConfig.llmBaseUrl}/`);
  const effortRaw = String(envConfig.llmReasoningEffort || "").trim().toLowerCase();
  const payload = {
    model,
    temperature: 0.1,
    max_tokens: 2048,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: buildSystemPrompt(config) },
      { role: "user", content: userPrompt },
    ],
  };
  if (effortRaw && effortRaw !== "off" && effortRaw !== "default" && effortRaw !== "none") {
    payload.reasoning_effort = effortRaw;
  } else if (!effortRaw && isLocalLlm) {
    payload.reasoning_effort = "low";
  }

  const sendRequest = async (bodyObj) => {
    return fetch(`${envConfig.llmBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(envConfig.llmApiKey ? { Authorization: `Bearer ${envConfig.llmApiKey}` } : {}),
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), envConfig.llmTimeoutMs);
  try {
    let res = await sendRequest(payload);
    if (!res.ok && res.status === 400) {
      const errBody = await res.text().catch(() => "");
      if (/response_format|json_object/i.test(errBody)) {
        const retryPayload = { ...payload };
        delete retryPayload.response_format;
        res = await sendRequest(retryPayload);
      } else {
        throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const json = await res.json();
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    if (!content && choice?.finish_reason === "length") {
      throw new Error("LLM не успела выдать JSON (исчерпан лимит max_tokens на размышления)");
    }
    return stripThinkingAndParseJson(content);
  } finally {
    clearTimeout(timer);
  }
}
