import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, loadEnvConfig } from "./config.js";
import { prefilterAd, ruleOnlyDecision, extractPricesRub } from "./prefilter.js";
import { stripThinkingAndParseJson, evaluateDecision, checkLlmHealth, analyzeWithLlm } from "./llm.js";
import { DedupStore } from "./dedup.js";
import { formatPostHtml } from "./notifier.js";
import { normalizeChatId } from "./telegram-client.js";
import { parseChannelHtml, decodeHtmlEntities } from "./web-scraper.js";

const config = loadConfig();
const envConfig = loadEnvConfig();

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`✅ ${name}`);
}

console.log("=== ТЕСТЫ ФИЛЬТРАЦИИ И МОДУЛЕЙ ===\n");

// 1. Model matching & false positives
test("Все 8 целевых моделей определяются корректно", () => {
  const cases = [
    ["Продам Hyundai Solaris 2013, 450 000 руб, Уфа", "Hyundai Solaris"],
    ["Продаю киа рио 2014г 420к Стерлитамак", "Kia Rio"],
    ["Фольксваген Поло седан 2012, 480т.р., на ходу", "Volkswagen Polo"],
    ["Skoda Rapid 2014, цена 495 тыс, Уфа", "Skoda Rapid"],
    ["Продам октавию а5 2011, 460 000 ₽", "Skoda Octavia"],
    ["Тойота королла 2008, автомат, 490к, Оренбург", "Toyota Corolla"],
    ["Киа церато 2010, 410000 руб, Магнитогорск", "Kia Cerato"],
    ["Хендай элантра 2009, 390 т.р., Челябинск", "Hyundai Elantra"],
  ];
  for (const [text, expected] of cases) {
    const r = prefilterAd(text, config);
    assert.equal(r.passed, true, `Должен пройти: ${text} (причина: ${r.reason})`);
    assert.ok(r.models.includes(expected), `Ожидалась модель ${expected}, получено ${r.models}`);
  }
});

test("Ложные срабатывания (Приора, половина, период) отсекаются", () => {
  assert.equal(prefilterAd("Продам Лада Приора 2012, 350к, Уфа", config).passed, false);
  assert.equal(prefilterAd("За весь период владения поменял половину подвески, машина ок, 400к", config).passed, false);
  assert.equal(prefilterAd("Продам гранту, на половину в родном окрасе, 420 000", config).passed, false);
});

test("Расширенный список моделей определяется и не дает ложных совпадений", () => {
  const newModels = [
    ["Продам Ford Focus 2 2010, 420 000 руб, Уфа", "Ford Focus"],
    ["Продаю киа сид 2011г 470к Стерлитамак", "Kia Ceed"],
    ["Мазда 3 2008, автомат, 440к, Уфа", "Mazda 3"],
    ["Chevrolet Cruze 2012, 480т.р., на ходу", "Chevrolet Cruze"],
    ["Рено логан 2013, 350к, Уфа", "Renault Logan"],
    ["Опель астра H 2009, 390 000 ₽", "Opel Astra"],
    ["Митсубиси лансер 10 2008, 460к", "Mitsubishi Lancer"],
    ["Хонда цивик 4д 2008, 450т.р.", "Honda Civic"],
  ];
  for (const [text, expected] of newModels) {
    const r = prefilterAd(text, config);
    assert.equal(r.passed, true, `Должен пройти: ${text}`);
    assert.ok(r.models.includes(expected), `Ожидалась модель ${expected}, получено ${r.models}`);
  }
  // False positives check
  assert.equal(prefilterAd("Продам Ладу 2113, пригнана из Астрахани, 320к", config).passed, false);
  assert.equal(prefilterAd("Продам БМВ 3 серии 2006, 450к, круиз-контроль, новые сиденья", config).passed, false);
  // evaluateDecision guardrail check: "BMW 3" must NOT match "Mazda 3"
  const bmwCheck = evaluateDecision(
    { is_car_for_sale: true, model: "BMW 3", year: 2006, price_rub: 450000, city: "Уфа", within_400km_of_ufa: true, is_running: true, docs_ok: true, is_taxi: false, condition_rating: "good", score: 8 },
    { models: [], year: 2006 },
    config
  );
  assert.equal(bmwCheck.accepted, false);
});

test("Новые бюджетные модели (Yaris/Vitz, Passo, Fit, Demio, Swift, Emgrand, Soul) работают без ложных срабатываний", () => {
  const cases = [
    ["Продам Toyota Vitz 2007, 420к, Уфа", "Toyota Yaris / Vitz"],
    ["Тойота Пассо 2008, автомат, 390т.р.", "Toyota Passo"],
    ["Toyota Corolla Fielder 2005, 480 000 руб", "Toyota Corolla Axio / Fielder"],
    ["Продаю Honda Fit 2004, 370к, Уфа", "Honda Fit / Jazz"],
    ["Хонда сити 2006, 410к", "Honda City"],
    ["Мазда демио 2006, 330к", "Mazda 2 / Demio"],
    ["Сузуки свифт 2008, 440 000 ₽", "Suzuki Swift"],
    ["Geely Emgrand EC7 2013, 350к", "Geely Emgrand"],
    ["Киа соул 2010, 490к, Стерлитамак", "Kia Soul"],
  ];
  for (const [text, expected] of cases) {
    const r = prefilterAd(text, config);
    assert.equal(r.passed, true, `Должен пройти: ${text}`);
    assert.ok(r.models.includes(expected), `Ожидалась модель ${expected}, получено ${r.models}`);
  }
  assert.equal(prefilterAd("АвтоСити продает Ладу Гранту за 400к", config).passed, false);
  assert.equal(prefilterAd("Чистый профит, продам Калину 300к", config).passed, false);
});

test("Lada Vesta определяется на русском и английском без ложных срабатываний", () => {
  const v1 = prefilterAd("Продам Лада Веста 2016, 480к, Уфа", config);
  assert.equal(v1.passed, true);
  assert.ok(v1.models.includes("Lada Vesta"));

  const v2 = prefilterAd("Продам Весту СВ 2017, 495 000 руб", config);
  assert.equal(v2.passed, true);
  assert.ok(v2.models.includes("Lada Vesta"));

  assert.equal(prefilterAd("Авто для невесты, Лада Приора 2012, 350к", config).passed, false);
});

test("stripThinkingAndParseJson чинит trailing commas в JSON", () => {
  const raw = '{"is_car_for_sale": true, "model": "Lada Vesta", "price_rub": 480000, "pros": ["живая",],}';
  const parsed = stripThinkingAndParseJson(raw);
  assert.equal(parsed.model, "Lada Vesta");
  assert.equal(parsed.price_rub, 480000);
});

test("Не-продажи (куплю, разбор, запчасти, аренда) отсекаются", () => {
  assert.equal(prefilterAd("Куплю солярис или рио до 500к в Уфе", config).passed, false);
  assert.equal(prefilterAd("Разбор Kia Rio 2013, есть бампер, фары, двери", config).passed, false);
  assert.equal(prefilterAd("Сдам в аренду Hyundai Solaris под выкуп, 1500/сутки", config).passed, false);
  assert.equal(prefilterAd("Продам резину от Skoda Octavia R16, 15к", config).passed, false);
});

test("Парсинг цен (450к, 420 000, 380 т.р.) и отсечка вне коридора", () => {
  assert.ok(extractPricesRub("Цена 450к, торг").includes(450000));
  assert.ok(extractPricesRub("Продам за 420 000 руб").includes(420000));
  assert.ok(extractPricesRub("380 т.р. пробег 180 000 км").includes(380000));
  assert.ok(!extractPricesRub("380 т.р. пробег 180 000 км").includes(180000));
  assert.equal(prefilterAd("Hyundai Solaris 2021, цена 1 350 000 руб, Уфа", config).passed, false);
  assert.equal(prefilterAd("Kia Rio 2011, 100к, на запчасти", config).passed, false);
});

test("Запасной ruleOnlyDecision (без LLM) учитывает отрицания и стоп-факторы", () => {
  const good = "Продам Hyundai Solaris 2013, 450к, Уфа. Без запретов, не была в такси, на полном ходу.";
  const preGood = prefilterAd(good, config);
  assert.equal(ruleOnlyDecision(good, preGood, config).accepted, true);

  const badRun = "Продам Kia Rio 2014, 350к, Уфа. Не на ходу, стуканул мотор.";
  assert.equal(ruleOnlyDecision(badRun, prefilterAd(badRun, config), config).accepted, false);

  const badDocs = "Продам Volkswagen Polo 2013, 380к, Уфа. Запрет на рег действия, без ПТС.";
  assert.equal(ruleOnlyDecision(badDocs, prefilterAd(badDocs, config), config).accepted, false);
});

// 2. Qwen <think> stripping & JSON parsing
test("stripThinkingAndParseJson очищает блок <think> и markdown fences", () => {
  const raw = `<think>
Пользователь продает Солярис 2013 за 450к в Уфе.
Это подходит под все критерии.
</think>
\`\`\`json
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
  "summary": "Живой Солярис от собственника",
  "pros": ["на ходу", "ровные доки"],
  "cons": []
}
\`\`\``;
  const parsed = stripThinkingAndParseJson(raw);
  assert.equal(parsed.model, "Hyundai Solaris");
  assert.equal(parsed.price_rub, 450000);
});

// 3. Post-LLM deterministic guardrails
test("evaluateDecision проверяет цену, ход, доки, такси и радиус 400 км", () => {
  const base = {
    is_car_for_sale: true,
    model: "Hyundai Solaris",
    year: 2013,
    price_rub: 450, // shorthand normalized to 450000
    city: "Уфа",
    within_400km_of_ufa: true,
    is_running: true,
    docs_ok: true,
    is_taxi: false,
    condition_rating: "good",
    score: 8,
    summary: "Хороший вариант",
    pros: ["чистые документы"],
    cons: [],
  };
  const pre = { models: ["Hyundai Solaris"], year: 2013 };

  assert.equal(evaluateDecision(base, pre, config, { local: true }).accepted, true);
  assert.equal(evaluateDecision(base, pre, config, { local: true }).data.price_rub, 450000);

  // Price boundaries
  assert.equal(evaluateDecision({ ...base, price_rub: 199999 }, pre, config).accepted, false);
  assert.equal(evaluateDecision({ ...base, price_rub: 200000 }, pre, config).accepted, true);
  assert.equal(evaluateDecision({ ...base, price_rub: 500000 }, pre, config).accepted, true);
  assert.equal(evaluateDecision({ ...base, price_rub: 500001 }, pre, config).accepted, false);
  assert.equal(evaluateDecision({ ...base, price_rub: null }, pre, config).accepted, false);

  // Running & Docs
  assert.equal(evaluateDecision({ ...base, is_running: false }, pre, config).accepted, false);
  assert.equal(evaluateDecision({ ...base, docs_ok: false }, pre, config).accepted, false);

  // Taxi rule: allowed ONLY if condition is "good"
  assert.equal(evaluateDecision({ ...base, is_taxi: true, condition_rating: "good" }, pre, config).accepted, true);
  assert.equal(evaluateDecision({ ...base, is_taxi: true, condition_rating: "average" }, pre, config).accepted, false);
  assert.equal(evaluateDecision({ ...base, is_taxi: true, condition_rating: "poor" }, pre, config).accepted, false);

  // Geo
  assert.equal(evaluateDecision({ ...base, city: "Москва", within_400km_of_ufa: false }, pre, config).accepted, false);
  assert.equal(evaluateDecision({ ...base, city: null, within_400km_of_ufa: null }, pre, config, { local: true }).accepted, true);
  assert.equal(evaluateDecision({ ...base, city: null, within_400km_of_ufa: null }, pre, config, { local: false }).accepted, false);
});

// 4. DedupStore
test("DedupStore отсеивает дубли по msgId, тексту и телефону", () => {
  const tmpFile = path.join(os.tmpdir(), `car-monitor-dedup-test-${Date.now()}.json`);
  try {
    const store = new DedupStore(tmpFile, 14);
    const ad1 = { chatId: "111", msgId: 1, text: "Продам Солярис 2013, 450к, Уфа", fingerprint: "hyundai solaris|2013|450000|9171234567" };
    assert.equal(store.hasDuplicate(ad1), false);
    store.markSeen(ad1);
    assert.equal(store.hasDuplicate(ad1), true);
    assert.equal(store.hasDuplicate({ chatId: "222", msgId: 9, text: "Продам солярис 2013! 450к Уфа", fingerprint: null }), true);
    assert.equal(store.hasDuplicate({ chatId: "333", msgId: 5, text: "Другой текст объявления", fingerprint: "hyundai solaris|2013|450000|9171234567" }), true);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

// 5. HTML formatter & photo caption cap
test("formatPostHtml экранирует HTML и соблюдает лимит подписи 1020 символов", () => {
  const longText = "Продаю <отличный> автомобиль & торг! ".repeat(80);
  const html = formatPostHtml(
    { text: longText, phone: "+79171234567", senderUsername: "seller_ufa", link: "https://t.me/rinok_ufa/123" },
    {
      accepted: true,
      offlineMode: false,
      data: {
        model: "Hyundai Solaris",
        year: 2013,
        price_rub: 450000,
        city: "Уфа",
        score: 8,
        condition_rating: "good",
        is_taxi: false,
        summary: "Хороший <живой> вариант & честный продавец",
        pros: ["на ходу", "без запретов"],
        cons: ["мелкие сколы"],
      },
    },
    { title: "АВТОРЫНОК УФА", local: true },
    { forPhotoCaption: true }
  );
  assert.ok(html.length <= 1020, `Подпись к фото слишком длинная: ${html.length}`);
  assert.ok(html.includes("&lt;живой&gt;"));
  assert.ok(!html.includes("<живой>"));
});

test("normalizeChatId приводит -100... и положительные ID к одному виду", () => {
  assert.equal(normalizeChatId("-1001234567890"), "1234567890");
  assert.equal(normalizeChatId("1234567890"), "1234567890");
  assert.equal(normalizeChatId(-1001234567890n), "1234567890");
});

test("parseChannelHtml и decodeHtmlEntities разбирают вложенный HTML t.me/s/", () => {
  assert.equal(decodeHtmlEntities("Hyundai &amp; Kia &laquo;Rio&raquo; &#33;"), "Hyundai & Kia &laquo;Rio&raquo; !");
  const sampleHtml = `
    <div class="tgme_channel_info_header_title"><span dir="auto">Авторынок Уфа</span></div>
    <div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="avtorynok_ufa_rb/69238">
      <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/photo1.jpg')"></a>
      <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/photo2.jpg')"></a>
      <div class="tgme_widget_message_text js-message_text" dir="auto"><div class="tgme_widget_message_text js-message_text" dir="auto">Продам Hyundai Solaris 2013<br/>Цена 450 000 ₽ &amp; торг<br/>Уфа</div></div>
      <div class="tgme_widget_message_footer compact js-message_footer"><time datetime="2026-12-21T10:00:00+00:00"></time></div>
    </div></div>
  `;
  const parsed = parseChannelHtml(sampleHtml, "@avtorynok_ufa_rb");
  assert.equal(parsed.channelTitle, "Авторынок Уфа");
  assert.equal(parsed.posts.length, 1);
  assert.equal(parsed.posts[0].msgId, 69238);
  assert.equal(parsed.posts[0].link, "https://t.me/avtorynok_ufa_rb/69238");
  assert.equal(parsed.posts[0].photoUrls.length, 2);
  assert.ok(parsed.posts[0].text.includes("Продам Hyundai Solaris 2013"));
  assert.ok(parsed.posts[0].text.includes("450 000 ₽ & торг"));
  assert.ok(parsed.posts[0].dateSec > 0);
});

console.log(`\n🎉 Все локальные тесты пройдены (${passed}/${passed})!`);

// Optional live LLM smoke test (Strata Qwen4 Compact or LM Studio)
const health = await checkLlmHealth(envConfig);
if (!health.ok) {
  console.log(`\nℹ️ Локальная LLM сейчас не запущена (${health.error}) — живой тест LLM пропущен.`);
  console.log(`   Когда сервер запущен на ${envConfig.llmBaseUrl}, команда npm run test-filter проверит и саму модель.`);
} else {
  console.log(`\n🧠 Локальная LLM онлайн (${health.model}) — запускаю живой тест на 4 объявлениях...`);
  const samples = [
    {
      label: "Живой Solaris в Уфе",
      expected: true,
      text: "Продам Hyundai Solaris 2013, 1.6 МКПП, цена 445 000 руб, Уфа. На полном ходу, документы чистые, ПТС оригинал, в такси не была. Тел +79170001122",
    },
    {
      label: "Убитый Rio (такси, не на ходу, запрет)",
      expected: false,
      text: "Kia Rio 2014, 340к, Уфа. После такси, уставшая, пороги гнилые, не на ходу (троит и не заводится), запрет на рег действия.",
    },
    {
      label: "Уставшая Octavia из-под такси",
      expected: false,
      text: "Продам Skoda Octavia 2013, 360 000 руб, Уфа. Работала в такси 5 лет, пробег 420к, пороги сгнили, коробка пинается, подвеска требует вложений, на ходу.",
    },
    {
      label: "Хорошая Elantra в Москве (вне 400 км)",
      expected: false,
      text: "Продам Hyundai Elantra 2012, 430 000 руб, Москва. На полном ходу, чистые документы, не такси, отличное состояние. Тел +79991112233",
    },
  ];
  for (const s of samples) {
    const t0 = Date.now();
    const pre = prefilterAd(s.text, config);
    const llm = await analyzeWithLlm(s.text, { chatName: "ТЕСТ", local: true }, config, envConfig);
    const dec = evaluateDecision(llm, pre, config, { local: true });
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    assert.equal(dec.accepted, s.expected, `Кейс "${s.label}": ожидалось ${s.expected}, получено ${dec.accepted} (${dec.reason})`);
    console.log(`   ✅ [${sec}s] ${s.label} -> ${dec.accepted ? "ПОДХОДИТ" : "ОТСЕЯНО"} (${dec.reason})`);
  }
  console.log("\n🎉 Все 4 живых теста Qwen4 пройдены!");
}
