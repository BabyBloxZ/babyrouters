#!/usr/bin/env node
// sync-proxies-to-db.js — import proxies from proxies.txt into 9router's proxy_pools table.
// Runs once on boot (before 9router starts), idempotent: existing URLs are skipped.
// Accepts "host:port:user:pass", "host:port", or "http://user:pass@host:port".
const fs = require('fs');
const crypto = require('crypto');

const DB_PATH = process.env.ROUTER_DB || '/home/container/.9router/db/data.sqlite';
const FILE = process.env.ROTATOR_PROXY_FILE || '/home/container/proxies.txt';

let Database;
try {
  Database = require('/home/container/node_modules/better-sqlite3');
} catch {
  try {
    Database = require('better-sqlite3');
  } catch (e) {
    console.log('[syncproxy] better-sqlite3 not found:', e.message);
    process.exit(0);
  }
}

function toUrl(line) {
  if (/^[a-z0-9]+:\/\//i.test(line)) return line;
  const p = line.split(':');
  if (p.length >= 4) return `http://${encodeURIComponent(p[2])}:${encodeURIComponent(p[3])}@${p[0]}:${p[1]}`;
  if (p.length === 2) return `http://${p[0]}:${p[1]}`;
  return null;
}

let lines = [];
try {
  lines = fs
    .readFileSync(FILE, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
} catch (e) {
  console.log('[syncproxy] cannot read', FILE, e.message);
  process.exit(0);
}
const urls = [...new Set(lines.map(toUrl).filter(Boolean))];
console.log(`[syncproxy] ${urls.length} proxies in ${FILE}`);

let db;
try {
  db = new Database(DB_PATH);
} catch (e) {
  console.log('[syncproxy] cannot open DB', DB_PATH, e.message);
  process.exit(0);
}

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
const table =
  tables.find((t) => /proxy.?pool/i.test(t)) ||
  tables.find((t) => /prox/i.test(t) && !/usage|log/i.test(t));
if (!table) {
  console.log('[syncproxy] no proxy pool table. tables:', tables.join(', '));
  process.exit(0);
}

const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
console.log(
  `[syncproxy] table ${table}:`,
  cols.map((c) => `${c.name}:${c.type}${c.notnull && !c.dflt_value ? '!' : ''}`).join(', '),
);

const find = (re) => cols.find((c) => re.test(c.name));
const cUrl = find(/url/i);
const cName = find(/name/i);
const cNoProxy = find(/no.?proxy|bypass/i);
const cActive = find(/active|enabled/i);
const cStrict = find(/strict/i);
const cId = find(/^id$/i);
const cCreated = find(/created/i);

const cData = find(/^data$/i);
let added = 0;
let skipped = 0;

if (cData) {
  // 9router stores the pool entry as JSON in "data": {name, url, noProxy, strict, ...}
  for (const url of urls) {
    const name = new URL(url).hostname;
    const exists = db
      .prepare(`SELECT 1 FROM "${table}" WHERE instr("${cData.name}", ?) > 0`)
      .get(url);
    if (exists) {
      skipped++;
      continue;
    }
    const payload = {
      name,
      url,
      proxyUrl: url,
      noProxy: 'localhost,127.0.0.1,.internal',
      strict: true,
      active: true,
    };
    const now = new Date().toISOString();
    const row = {
      id: crypto.randomUUID(),
      isActive: 1,
      data: JSON.stringify(payload),
      createdAt: now,
      updatedAt: now,
    };
    const keys = Object.keys(row);
    try {
      db.prepare(
        `INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
      ).run(...keys.map((k) => row[k]));
      added++;
    } catch (e) {
      console.log('[syncproxy] insert failed:', e.message);
      break;
    }
  }
} else {
  console.log('[syncproxy] unknown table shape, skipping insert');
}
console.log(`[syncproxy] done: added=${added} skipped=${skipped}`);
