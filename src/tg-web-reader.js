import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { ROOT_DIR } from "./config.js";

const PROFILE_DIR = path.join(ROOT_DIR, "data", "tg-web-profile");
const READY_FILE = path.join(ROOT_DIR, "data", "tg-web-ready.json");

export function findEdgeExecutable() {
  const candidates = [
    process.env.EDGE_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function hasWebProfile() {
  return fs.existsSync(READY_FILE) && fs.existsSync(PROFILE_DIR);
}

export function markWebProfileReady() {
  const dir = path.dirname(READY_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(READY_FILE, JSON.stringify({ ready: true, updatedAt: new Date().toISOString() }), "utf8");
}

function buildWebGroupLink(groupId, msgId) {
  const idStr = String(groupId || "").trim();
  if (idStr.startsWith("-100")) {
    return `https://t.me/c/${idStr.slice(4)}/${msgId}`;
  }
  if (idStr.startsWith("@")) {
    return `https://t.me/${idStr.slice(1)}/${msgId}`;
  }
  return `https://web.telegram.org/a/#${idStr}`;
}

export class TgWebReader {
  constructor() {
    this.browser = null;
    this.page = null;
  }

  async launch({ headless = true } = {}) {
    const executablePath = findEdgeExecutable();
    if (!executablePath) {
      throw new Error("Не найден Microsoft Edge (msedge.exe). Укажите путь в переменной EDGE_PATH.");
    }
    if (!fs.existsSync(PROFILE_DIR)) {
      fs.mkdirSync(PROFILE_DIR, { recursive: true });
    }

    const launchArgs = [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-notifications",
      "--disable-blink-features=AutomationControlled",
    ];
    if (process.platform === "linux") {
      launchArgs.push("--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage");
    }

    this.browser = await puppeteer.launch({
      executablePath,
      userDataDir: PROFILE_DIR,
      headless: headless ? "new" : false,
      defaultViewport: { width: 1280, height: 900 },
      args: launchArgs,
    });

    const pages = await this.browser.pages();
    this.page = pages.length > 0 ? pages[0] : await this.browser.newPage();
    this.page.setDefaultTimeout(20000);
    return this;
  }

  async waitForLogin(timeoutMs = 25000) {
    if (!this.page) throw new Error("Браузер не запущен");
    const url = this.page.url() || "";
    if (!url.startsWith("https://web.telegram.org/a/")) {
      await this.page.goto("https://web.telegram.org/a/", { waitUntil: "domcontentloaded" });
    }
    try {
      await this.page.waitForSelector("#LeftColumn", { timeout: timeoutMs });
      // Allow Telegram Web SPA to populate chat list
      await new Promise((r) => setTimeout(r, 2000));
      return true;
    } catch {
      return false;
    }
  }

  async _realClickSelector(selector) {
    const rect = await this.page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }, selector);
    if (!rect) return false;
    await this.page.mouse.click(rect.x, rect.y);
    return true;
  }

  async _clickLeftChatByIdOrTitle(groupCfg) {
    const targetHref = `#${groupCfg.id}`;
    if (await this._realClickSelector(`#LeftColumn a[href="${targetHref}"]`)) {
      return true;
    }
    // Fallback: match by chat title inside #LeftColumn
    const cleanName = String(groupCfg.name || "").replace(/\s*\(обсуждения\)\s*/i, "").replace(/\$/g, "").trim().toLowerCase();
    if (!cleanName) return false;
    const rect = await this.page.evaluate((namePart, parentId) => {
      const items = [...document.querySelectorAll("#LeftColumn .ListItem a[href]")];
      const match = items.find((a) => {
        const href = a.getAttribute("href") || "";
        if (parentId && href === `#${parentId}`) return false;
        const txt = (a.innerText || "").toLowerCase();
        return txt.includes(namePart) && !txt.includes("subscribers");
      });
      if (!match) return null;
      match.scrollIntoView({ block: "center" });
      const r = match.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    }, cleanName, groupCfg.parentChannelId || "");
    if (!rect) return false;
    await this.page.mouse.click(rect.x, rect.y);
    return true;
  }

  async _openViaParentChannel(groupCfg) {
    const parentRef = groupCfg.parentChannelId
      ? `#${groupCfg.parentChannelId}`
      : null;

    let openedParent = false;
    if (parentRef) {
      openedParent = await this._realClickSelector(`#LeftColumn a[href="${parentRef}"]`);
    }
    if (!openedParent && groupCfg.parentChannel) {
      const cleanParent = String(groupCfg.parentChannel).replace(/^@/, "").toLowerCase();
      // Try clicking parent channel by title if already in chat list
      const parentRect = await this.page.evaluate((namePart) => {
        const items = [...document.querySelectorAll("#LeftColumn .ListItem a[href]")];
        const match = items.find((a) => (a.innerText || "").toLowerCase().includes(namePart));
        if (!match) return null;
        match.scrollIntoView({ block: "center" });
        const r = match.getBoundingClientRect();
        return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      }, String(groupCfg.name || "").replace(/\s*\(обсуждения\)\s*/i, "").trim().toLowerCase());
      if (parentRect) {
        await this.page.mouse.click(parentRect.x, parentRect.y);
        openedParent = true;
      } else {
        const search = await this.page.$("#telegram-search-input");
        if (search) {
          await search.click({ clickCount: 3 });
          await search.type(`@${cleanParent}`, { delay: 30 });
          await new Promise((r) => setTimeout(r, 1800));
          const resRect = await this.page.evaluate((uname) => {
            const items = [...document.querySelectorAll(".LeftSearch--content .ListItem-button")];
            const match = items.find((el) => el.innerText.toLowerCase().includes(uname));
            if (!match) return null;
            const r = match.getBoundingClientRect();
            return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
          }, cleanParent);
          if (resRect) {
            await this.page.mouse.click(resRect.x, resRect.y);
            openedParent = true;
          }
        }
      }
    }

    if (!openedParent) return false;
    await new Promise((r) => setTimeout(r, 2000));

    // Open channel More Options menu -> View Discussion
    const moreClicked = await this._realClickSelector('#MiddleColumn button[aria-label="More options"]');
    if (moreClicked) {
      await new Promise((r) => setTimeout(r, 600));
      const discRect = await this.page.evaluate(() => {
        const items = [...document.querySelectorAll(".MenuItem, [role='menuitem']")];
        const match = items.find((el) => {
          const t = (el.innerText || "").toLowerCase();
          return t.includes("discussion") || t.includes("обсужд");
        });
        if (!match) return null;
        const r = match.getBoundingClientRect();
        return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      });
      if (discRect) {
        await this.page.mouse.click(discRect.x, discRect.y);
        await new Promise((r) => setTimeout(r, 2500));
        return true;
      }
      // Close menu if View Discussion not found
      await this.page.keyboard.press("Escape");
    }

    // Fallback: try in-app hash switch after parent channel is open
    await this.page.evaluate((gid) => {
      location.hash = `#${gid}`;
    }, groupCfg.id);
    await new Promise((r) => setTimeout(r, 2000));
    return true;
  }

  async openGroup(groupCfg) {
    const targetId = String(groupCfg.id || "");
    const isTargetOpen = async () =>
      this.page.evaluate((gid) => {
        const hash = location.hash || "";
        return (hash === `#${gid}` || hash.startsWith(`#${gid}_`)) && Boolean(document.querySelector("#MiddleColumn .Message"));
      }, targetId);

    if (await isTargetOpen()) return true;

    // 1. Best & fastest: real mouse click on the chat item inside #LeftColumn (no full reload!)
    const clickedLeft = await this._clickLeftChatByIdOrTitle(groupCfg);
    if (clickedLeft) {
      try {
        await this.page.waitForFunction(
          (gid) => {
            const hash = location.hash || "";
            return (hash === `#${gid}` || hash.startsWith(`#${gid}_`)) && Boolean(document.querySelector("#MiddleColumn .Message"));
          },
          { timeout: 10000 },
          targetId
        );
        return true;
      } catch {
        // continue to parent channel fallback
      }
    }

    // 2. Fallback: open parent channel -> More options -> View Discussion
    await this._openViaParentChannel(groupCfg);
    try {
      await this.page.waitForFunction(
        (gid) => {
          const hash = location.hash || "";
          return (hash === `#${gid}` || hash.startsWith(`#${gid}_`)) && Boolean(document.querySelector("#MiddleColumn .Message"));
        },
        { timeout: 10000 },
        targetId
      );
      return true;
    } catch {
      return isTargetOpen();
    }
  }

  async readGroupMessages(groupCfg) {
    if (!this.page) throw new Error("Браузер не запущен");
    const opened = await this.openGroup(groupCfg);
    if (!opened) {
      return {
        title: groupCfg.name || String(groupCfg.id),
        messages: [],
        error: "группа не открылась (возможно, нужно один раз нажать «View Discussion / Обсудить» в Telegram)",
      };
    }

    // Small settle delay for lazy text/media rendering
    await new Promise((r) => setTimeout(r, 1200));

    const result = await this.page.evaluate(() => {
      const headerEl = document.querySelector("#MiddleColumn .MiddleHeader .fullName, #MiddleColumn .MiddleHeader .title");
      const title = headerEl ? headerEl.innerText.replace(/\n+/g, " ").trim() : "";

      const msgEls = [...document.querySelectorAll("#MiddleColumn .Message[data-message-id]")];
      const items = [];
      for (const el of msgEls) {
        const msgIdRaw = el.getAttribute("data-message-id");
        const msgId = Number.parseInt(msgIdRaw || "", 10);
        if (!Number.isFinite(msgId)) continue;

        const textEl = el.querySelector(".text-content");
        let text = "";
        if (textEl) {
          const clone = textEl.cloneNode(true);
          clone.querySelectorAll(".MessageMeta, .Reactions, .message-time").forEach((n) => n.remove());
          clone.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
          text = (clone.innerText || clone.textContent || "")
            .replace(/\r/g, "")
            .replace(/[ \t]+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
        }

        const hasPhotos = Boolean(el.querySelector("img.full-media:not(.emoji), .Album img:not(.emoji), .media-inner img:not(.emoji)"));
        if (!text) continue;
        items.push({ msgId, text, hasPhotos });
      }
      return { title, items };
    });

    const messages = result.items
      .map((item) => ({
        ...item,
        link: buildWebGroupLink(groupCfg.id, item.msgId),
      }))
      .sort((a, b) => a.msgId - b.msgId);

    return {
      title: result.title || groupCfg.name || String(groupCfg.id),
      messages,
    };
  }

  async fetchPhotosForMessage(msgId, maxPhotos = 4) {
    if (!this.page) return [];
    try {
      const base64List = await this.page.evaluate(async (id, limit) => {
        const msgEl = document.querySelector(`#MiddleColumn .Message[data-message-id="${id}"]`);
        if (!msgEl) return [];
        const imgs = [...msgEl.querySelectorAll("img.full-media:not(.emoji), .Album img:not(.emoji), .media-inner img:not(.emoji)")];
        const out = [];
        for (const img of imgs) {
          if (out.length >= limit) break;
          const src = img.currentSrc || img.src || "";
          if (!src || (!src.startsWith("blob:") && !src.startsWith("http"))) continue;
          try {
            const resp = await fetch(src);
            const buf = await resp.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let binary = "";
            for (let i = 0; i < bytes.byteLength; i++) {
              binary += String.fromCharCode(bytes[i]);
            }
            out.push(btoa(binary));
          } catch {
            // skip single failed photo
          }
        }
        return out;
      }, msgId, maxPhotos);

      return base64List.map((b64) => Buffer.from(b64, "base64"));
    } catch {
      return [];
    }
  }

  async close() {
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.page = null;
    }
  }
}
