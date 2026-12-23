#!/usr/bin/env node
// patch-9router.js — widen 9router's cooldowns for exhausted free accounts.
// Works on the minified .next-cli-build chunks (errorConfig is bundled there).
// Runs after `npm install` on every boot; safe to run repeatedly (idempotent).
const fs = require('fs');
const path = require('path');

const ROUTER_ROOT = '/home/container/node_modules/9router';
const LONG_MS = Number(process.env.ROUTER_QUOTA_COOLDOWN_MS || 12 * 60 * 60 * 1000);
const MAX_BACKOFF_MS = Number(process.env.ROUTER_MAX_BACKOFF_MS || 30 * 60 * 1000);

const RULE_TEXT = `allowance isn't available`;
// full object match, braces included: {text:"quota exceeded",backoff:!0}
const ANCHOR = /\{text:"quota exceeded",backoff:(?:!0|true)\}/g;
const EXTRA = `,{text:"allowance isn't available",cooldownMs:${LONG_MS}},{text:"free_tier_limit_reached",cooldownMs:${LONG_MS}}`;
// repairs an earlier broken insertion: `!0,{A},{B}}` -> `!0},{A},{B}`
const BROKEN = /,\{text:"allowance isn't available",cooldownMs:(\d+)\},\{text:"free_tier_limit_reached",cooldownMs:(\d+)\}\}/g;

function walk(dir, hits = [], depth = 0) {
  if (depth > 8) return hits;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return hits;
  }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, hits, depth + 1);
    else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) {
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.size > 20 * 1024 * 1024) continue;
      let txt;
      try { txt = fs.readFileSync(p, 'utf8'); } catch { continue; }
      if (txt.includes('quota exceeded') && txt.includes('backoff')) hits.push(p);
    }
  }
  return hits;
}

const files = walk(ROUTER_ROOT);
let repaired = 0;
let patched = 0;
let already = 0;

for (const file of files) {
  let src = fs.readFileSync(file, 'utf8');
  const before = src;

  // 1) repair the previous malformed insertion, if present
  src = src.replace(
    BROKEN,
    (m, a, b) =>
      `},{text:"allowance isn't available",cooldownMs:${a}},{text:"free_tier_limit_reached",cooldownMs:${b}}`,
  );
  if (src !== before) {
    repaired++;
    console.log('[patch] repaired', file);
  }

  // 2) insert the long-cooldown rules (properly, after the whole object)
  if (!src.includes(RULE_TEXT)) {
    src = src.replace(ANCHOR, (m) => m + EXTRA);
    patched++;
  } else {
    already++;
  }

  // 3) raise the 429 backoff ceiling (maxLevel:15} -> add max after it)
  src = src.replace(/maxLevel:15\}/g, `maxLevel:15,max:${MAX_BACKOFF_MS}}`);

  if (src !== before) fs.writeFileSync(file, src);
}

console.log(
  `[patch] done: repaired=${repaired} patched=${patched} already=${already} candidates=${files.length}`,
);
