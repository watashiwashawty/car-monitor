import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Persistent deduplication store backed by a JSON file.
 * Deduplicates by:
 *  1) exact chatId:msgId
 *  2) SHA-256 hash of normalized text
 *  3) soft car fingerprint (model|year|price|phone) when phone is present
 */
export class DedupStore {
  constructor(filePath, ttlDays = 14) {
    this.filePath = filePath;
    this.ttlMs = Math.max(1, ttlDays) * 24 * 60 * 60 * 1000;
    this.data = { msgs: {}, hashes: {}, fingerprints: {} };
    this._load();
    this.prune();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (raw && typeof raw === "object") {
        this.data = {
          msgs: raw.msgs && typeof raw.msgs === "object" ? raw.msgs : {},
          hashes: raw.hashes && typeof raw.hashes === "object" ? raw.hashes : {},
          fingerprints: raw.fingerprints && typeof raw.fingerprints === "object" ? raw.fingerprints : {},
        };
      }
    } catch {
      this.data = { msgs: {}, hashes: {}, fingerprints: {} };
    }
  }

  save() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.filePath, JSON.stringify(this.data), "utf8");
  }

  prune(now = Date.now()) {
    const cutoff = now - this.ttlMs;
    for (const bucket of [this.data.msgs, this.data.hashes, this.data.fingerprints]) {
      for (const [k, ts] of Object.entries(bucket)) {
        if (!ts || ts < cutoff) delete bucket[k];
      }
    }
  }

  static hashText(text) {
    const normalized = String(text || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24);
  }

  static makeFingerprint({ model, year, price, phone }) {
    if (!phone) return null;
    const cleanPhone = String(phone).replace(/[^\d]/g, "");
    if (cleanPhone.length < 10) return null;
    return [
      String(model || "").toLowerCase().trim(),
      year || "",
      price || "",
      cleanPhone.slice(-10),
    ].join("|");
  }

  hasMessage(chatId, msgId) {
    return Boolean(this.data.msgs[`${chatId}:${msgId}`]);
  }

  hasDuplicate({ chatId, msgId, text, fingerprint }) {
    if (chatId != null && msgId != null && this.hasMessage(chatId, msgId)) return true;
    const hash = DedupStore.hashText(text);
    if (this.data.hashes[hash]) return true;
    if (fingerprint && this.data.fingerprints[fingerprint]) return true;
    return false;
  }

  markSeen({ chatId, msgId, text, fingerprint }, now = Date.now()) {
    if (chatId != null && msgId != null) {
      this.data.msgs[`${chatId}:${msgId}`] = now;
    }
    if (text) {
      this.data.hashes[DedupStore.hashText(text)] = now;
    }
    if (fingerprint) {
      this.data.fingerprints[fingerprint] = now;
    }
    this.save();
  }
}
