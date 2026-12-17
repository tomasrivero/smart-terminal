'use strict';

/**
 * The settled minutes of the last 7 days, on this machine: one JSON-lines file
 * per local day, and how far the company's server has been sent. What the
 * person sees in My activity is read from here, server or not; what the server
 * has not been sent yet goes when it can be reached.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEEP_DAYS = 7;

/** The local calendar day of a moment: YYYY-MM-DD. */
function localDay(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

class ActivityStore {
  constructor(dir, { now = Date.now } = {}) {
    this.dir = dir;
    this.now = now;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.markFile = path.join(dir, 'sent.json');
  }

  file(day) {
    return path.join(this.dir, `${day}.jsonl`);
  }

  append(minute) {
    fs.appendFileSync(this.file(localDay(minute.m)), `${JSON.stringify(minute)}\n`, { mode: 0o600 });
  }

  /** One local day's minutes, in order; a minute written twice counts once, the last one kept. */
  day(day) {
    let text = '';
    try { text = fs.readFileSync(this.file(day), 'utf8'); } catch { return []; }
    const byMinute = new Map();
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const m = JSON.parse(line);
        byMinute.set(m.m, m);
      } catch { /* a line cut by a crash */ }
    }
    return [...byMinute.values()].sort((a, b) => a.m - b.m);
  }

  days() {
    return fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).map((f) => f.slice(0, 10)).sort();
  }

  sentUpTo() {
    try { return Number(JSON.parse(fs.readFileSync(this.markFile, 'utf8')).upTo) || 0; } catch { return 0; }
  }

  markSent(upTo) {
    fs.writeFileSync(this.markFile, JSON.stringify({ upTo }), { mode: 0o600 });
  }

  /** What the server has not been sent, oldest first, at most `limit` minutes. */
  unsent(limit = 600) {
    const from = this.sentUpTo();
    const out = [];
    for (const day of this.days()) {
      if (out.length >= limit) break;
      for (const m of this.day(day)) {
        if (m.m > from) out.push(m);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /** Older than a week: gone, sent or not. */
  prune() {
    const oldest = localDay(this.now() - KEEP_DAYS * 86_400_000);
    for (const day of this.days()) if (day < oldest) fs.rmSync(this.file(day), { force: true });
  }
}

module.exports = { ActivityStore, localDay, KEEP_DAYS };
