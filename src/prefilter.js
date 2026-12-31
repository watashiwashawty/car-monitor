/**
 * Stage 1 fast deterministic pre-filter + helpers for car listings.
 * Uses Unicode-aware word boundaries so short Russian/English model names
 * like "рио" or "поло" do not match "приора", "период", "половина", etc.
 */

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBoundaryRegex(phrase, flags = "iu") {
  const escaped = escapeRegex(phrase.trim()).replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, flags);
}

const NON_SALE_PATTERNS = [
  buildBoundaryRegex("куплю авто"),
  buildBoundaryRegex("куплю машину"),
  buildBoundaryRegex("куплю себе"),
  buildBoundaryRegex("ищу авто"),
  buildBoundaryRegex("ищу машину"),
  buildBoundaryRegex("приобрету"),
  buildBoundaryRegex("выкуп авто"),
  buildBoundaryRegex("срочный выкуп"),
  buildBoundaryRegex("сдам в аренду"),
  buildBoundaryRegex("аренда авто"),
  buildBoundaryRegex("под выкуп"),
  buildBoundaryRegex("авто под выкуп"),
  buildBoundaryRegex("в рассрочку от таксопарка"),
  buildBoundaryRegex("на запчасти"),
  buildBoundaryRegex("разбор"),
  buildBoundaryRegex("в разбор"),
  buildBoundaryRegex("авторазбор"),
  buildBoundaryRegex("продам запчасти"),
  buildBoundaryRegex("продаю запчасти"),
  buildBoundaryRegex("продам шины"),
  buildBoundaryRegex("продам резину"),
  buildBoundaryRegex("продам диски"),
  buildBoundaryRegex("продам колеса"),
  buildBoundaryRegex("продам колёса"),
  buildBoundaryRegex("продам бампер"),
  buildBoundaryRegex("продам двигатель"),
  buildBoundaryRegex("продам кпп"),
  buildBoundaryRegex("продам акпп"),
  buildBoundaryRegex("продам мкпп"),
  buildBoundaryRegex("продам фару"),
  buildBoundaryRegex("продам фары"),
  buildBoundaryRegex("продам дверь"),
  buildBoundaryRegex("продам капот"),
  buildBoundaryRegex("услуги автоподбора"),
  buildBoundaryRegex("эвакуатор"),
];

const BUYER_PREFIX_REGEX = /(?:^|\n)\s*(?:куплю|ищу|приобрету|сниму|возьму\s+в\s+аренду)(?![\p{L}\p{N}])/iu;

const NOT_RUNNING_PATTERNS = [
  /не\s+на\s+ходу/iu,
  /не\s+заводится/iu,
  /без\s+двиг(?:ателя|атель)/iu,
  /без\s+двс/iu,
  /без\s+кпп/iu,
  /стуканул\s*(?:двиг|мотор|двс)?/iu,
  /двигатель\s+(?:в\s+разбор|под\s+замену|клинит|заклинил|стучит)/iu,
  /провернуло\s+вкладыш/iu,
  /после\s+серь[её]зного\s+дтп/iu,
  /тотал/iu,
  /под\s+восстановление/iu,
  /на\s+эвакуаторе/iu,
  /утиль|утилизирован/iu,
  /сгорела|после\s+пожара/iu,
];

const DOC_ISSUE_PATTERNS = [
  /без\s+документов/iu,
  /без\s+доков/iu,
  /без\s+птс/iu,
  /без\s+уч[её]та/iu,
  /не\s+на\s+уч[её]те/iu,
  /проблем[ыа]\s+с\s+док/iu,
  /проблемн(?:ые|ая)\s+док/iu,
  /запрет\s+на\s+рег/iu,
  /ограничени[яе]\s+на\s+рег/iu,
  /в\s+залоге/iu,
  /арест(?:ован|ы)?/iu,
  /двойник|конструктор|распил|перебит/iu,
  /вечн(?:ый|ого)\s+уч[её]т/iu,
  /связи\s+с\s+хозяином\s+нет/iu,
  /нет\s+связи\s+с\s+собственником/iu,
  /нельзя\s+поставить\s+на\s+уч[её]т/iu,
  /только\s+дкп/iu,
];

const TAXI_PATTERNS = [
  buildBoundaryRegex("такси"),
  /из[\s-]?под\s+такси/iu,
  /работал(?:а)?\s+в\s+такси/iu,
  /была\s+в\s+такси/iu,
  /под\s+такси/iu,
  /оклейк[аеи]\s+такси/iu,
  /лицензи[яи]\s+такси/iu,
];

const NEGATION_DOC_PATTERNS = [
  /(?:без|нет)\s+(?:запретов|ограничений|залогов|штрафов|арестов|проблем\s+с\s+документами)/iu,
  /документы\s+(?:в\s+порядке|чистые|ровные|все\s+на\s+руках)/iu,
  /юридически\s+чист/iu,
  /птс\s+оригинал/iu,
];

const NEGATION_TAXI_PATTERNS = [
  /(?:не|никогда\s+не|без)\s+(?:была\s+|работала\s+)?(?:в\s+)?такси/iu,
  /такси\s+не\s+(?:видела|была|работала)/iu,
];

const NEGATION_RUNNING_PATTERNS = [
  /на\s+полном\s+ходу/iu,
  /на\s+уверенном\s+ходу/iu,
  /на\s+отличном\s+ходу/iu,
  /на\s+хорошем\s+ходу/iu,
  /на\s+ходу/iu,
];

export function detectModels(text, config) {
  const found = [];
  for (const model of config.models || []) {
    const matched = model.aliases.some((alias) => buildBoundaryRegex(alias).test(text));
    if (matched) found.push(model.canonical);
  }
  return found;
}

export function extractPricesRub(text) {
  const prices = [];
  const addPrice = (val) => {
    const num = Math.round(val);
    if (num >= 30000 && num <= 10000000 && !prices.includes(num)) {
      prices.push(num);
    }
  };

  // Match explicit keyword price labels first, e.g. "Цена: 450 000", "Цена 420к", "450т.р."
  const cleaned = text.replace(/\u00A0/g, " ");

  // Shorthand thousands: 450к, 450k, 450 т.р., 450 тыс, 450тр, 450.5 тыс
  const shortRe = /(?<![\p{L}\p{N}])(\d{2,4}(?:[.,]\d{1,2})?)\s*(?:к|k|т\.?\s*р\.?|тр|тыс\.?(?:\s*руб\.?)?)(?![\p{L}\p{N}])/giu;
  for (const m of cleaned.matchAll(shortRe)) {
    const num = Number.parseFloat(m[1].replace(",", "."));
    if (Number.isFinite(num) && num >= 50 && num <= 9999) {
      addPrice(num * 1000);
    }
  }

  // Millions shorthand: 1.2 млн, 0.45 млн
  const mlnRe = /(?<![\p{L}\p{N}])(\d(?:[.,]\d{1,3})?)\s*(?:млн|м\.?р\.?)(?![\p{L}\p{N}])/giu;
  for (const m of cleaned.matchAll(mlnRe)) {
    const num = Number.parseFloat(m[1].replace(",", "."));
    if (Number.isFinite(num) && num > 0 && num <= 15) {
      addPrice(num * 1_000_000);
    }
  }

  // Full number with currency or "цена": "450 000 руб", "450.000₽", "цена 450000"
  const fullWithContextRe = /(?:цена|стоимость|продам\s+за|отдам\s+за)?\s*[:\-–—]?\s*(\d{1,2}[\s.,']\d{3}[\s.,']\d{3}|\d{3}[\s.,']\d{3}|\d{6,7})\s*(?:руб\.?|р\.?|₽|торг)?/giu;
  for (const m of cleaned.matchAll(fullWithContextRe)) {
    const start = m.index ?? 0;
    const matchStr = m[0];
    const hasPriceHint = /(?:цена|стоимость|продам\s+за|отдам\s+за|руб|₽|\bр\.?\b)/iu.test(matchStr);
    // Avoid mistaking mileage ("пробег 180 000") or phone numbers for prices
    const prefix = cleaned.slice(Math.max(0, start - 16), start);
    if (/пробег|км|тел|номер|\+7|\b8[\s(-]/iu.test(prefix) && !hasPriceHint) continue;
    const suffix = cleaned.slice(start + matchStr.length, start + matchStr.length + 12);
    if (/^\s*(?:км|тыс\.?\s*км)/iu.test(suffix)) continue;

    const digits = m[1].replace(/[^\d]/g, "");
    const num = Number.parseInt(digits, 10);
    if (!Number.isFinite(num)) continue;
    // If no explicit price hint, ignore numbers that look like raw phone parts or tiny numbers
    if (!hasPriceHint && (num < 100000 || num > 3000000)) continue;
    addPrice(num);
  }

  return prices;
}

export function extractYear(text) {
  const m = text.match(/(?<![\p{N}])(199\d|20[0-2]\d)(?:\s*(?:г\.?|года|год|г\.?\s*в\.?))?(?![\p{N}])/iu);
  if (!m) return null;
  const year = Number.parseInt(m[1], 10);
  if (year >= 1990 && year <= new Date().getFullYear() + 1) return year;
  return null;
}

export function extractPhone(text) {
  const m = text.match(/(?:\+7|8)[\s(-]*(\d{3})[\s)-]*(\d{3})[\s-]*(\d{2})[\s-]*(\d{2})/);
  if (!m) return null;
  return `+7${m[1]}${m[2]}${m[3]}${m[4]}`;
}

export function detectCityHint(text, config) {
  const cities = config.geo?.allowedRegionsAndCities || [];
  for (const city of cities) {
    if (buildBoundaryRegex(city).test(text)) {
      return city;
    }
  }
  return null;
}

function stripNegatedMatches(text, negPatterns) {
  let out = text;
  for (const re of negPatterns) {
    out = out.replace(new RegExp(re.source, "giu"), " ");
  }
  return out;
}

export function prefilterAd(text, config) {
  const cleanText = String(text || "").trim();
  if (!cleanText || cleanText.length < 15) {
    return { passed: false, reason: "слишком короткое сообщение", models: [], prices: [] };
  }

  const models = detectModels(cleanText, config);
  if (models.length === 0) {
    return { passed: false, reason: "нет целевой модели", models: [], prices: [] };
  }

  // Reject explicit buyer / parts / rental posts
  if (BUYER_PREFIX_REGEX.test(cleanText)) {
    return { passed: false, reason: "объявление о покупке/аренде", models, prices: [] };
  }
  for (const re of NON_SALE_PATTERNS) {
    if (re.test(cleanText)) {
      return { passed: false, reason: `стоп-слово (${re.source})`, models, prices: [] };
    }
  }

  const prices = extractPricesRub(cleanText);
  const minP = config.price?.min ?? 200000;
  const maxP = config.price?.max ?? 500000;
  const softMin = Math.floor(minP * 0.45); // e.g. 135k — give LLM margin to parse ambiguous numbers
  const softMax = Math.ceil(maxP * 1.36);  // e.g. 680k — allow slightly above 500k in case of trade/typo

  if (prices.length > 0) {
    const anyInSoftRange = prices.some((p) => p >= softMin && p <= softMax);
    if (!anyInSoftRange) {
      return {
        passed: false,
        reason: `цена вне коридора (${prices.map((p) => Math.round(p / 1000) + "к").join(", ")})`,
        models,
        prices,
      };
    }
  }

  const year = extractYear(cleanText);
  const phone = extractPhone(cleanText);
  const cityHint = detectCityHint(cleanText, config);

  return {
    passed: true,
    reason: "ok",
    models,
    prices,
    year,
    phone,
    cityHint,
  };
}

/**
 * Fallback deterministic filter used when LM Studio is offline.
 */
export function ruleOnlyDecision(text, prefilterResult, config) {
  const cleanText = String(text || "");
  const minP = config.price?.min ?? 200000;
  const maxP = config.price?.max ?? 500000;
  const inRangePrice = (prefilterResult.prices || []).find((p) => p >= minP && p <= maxP) ?? null;

  if (inRangePrice === null && !config.price?.allowMissingPrice) {
    return {
      accepted: false,
      reason: `нет цены в диапазоне ${Math.round(minP / 1000)}–${Math.round(maxP / 1000)}к (режим без LLM)`,
      offlineMode: true,
    };
  }

  // Check red flags carefully while respecting negations ("без запретов", "не была в такси")
  const textNoDocNeg = stripNegatedMatches(cleanText, NEGATION_DOC_PATTERNS);
  if (config.filters?.rejectDocIssues && DOC_ISSUE_PATTERNS.some((re) => re.test(textNoDocNeg))) {
    return { accepted: false, reason: "подозрение на проблемы с документами (без LLM)", offlineMode: true };
  }

  const textNoRunNeg = stripNegatedMatches(cleanText, NEGATION_RUNNING_PATTERNS);
  if (config.filters?.rejectNotRunning && NOT_RUNNING_PATTERNS.some((re) => re.test(textNoRunNeg))) {
    return { accepted: false, reason: "подозрение что авто не на ходу (без LLM)", offlineMode: true };
  }

  const textNoTaxiNeg = stripNegatedMatches(cleanText, NEGATION_TAXI_PATTERNS);
  const isTaxi = TAXI_PATTERNS.some((re) => re.test(textNoTaxiNeg));

  return {
    accepted: true,
    reason: "прошло базовый фильтр (LLM оффлайн)",
    offlineMode: true,
    data: {
      is_car_for_sale: true,
      model: prefilterResult.models[0] || "Неизвестно",
      year: prefilterResult.year || null,
      price_rub: inRangePrice,
      city: prefilterResult.cityHint || null,
      within_400km_of_ufa: true,
      is_running: true,
      docs_ok: true,
      is_taxi: isTaxi,
      condition_rating: "average",
      score: 6,
      summary: "Прошло по базовым правилам (ИИ-сервер не ответил, стоит проверить описание вручную).",
      pros: [],
      cons: isTaxi ? ["Упомянуто такси"] : [],
    },
  };
}
