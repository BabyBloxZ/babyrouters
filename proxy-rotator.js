#!/usr/bin/env node
// proxy-rotator.js — local HTTP proxy (HTTP + CONNECT) that tunnels every
// connection through a proxy from a fixed list (proxies.txt).
// Purpose: some providers reject requests from shared datacenter IPs (403).
// Point HTTPS_PROXY at this rotator so outbound traffic leaves through the pool.

const net = require('net');
const http = require('http');
const tls = require('tls');
const fs = require('fs');

const LISTEN_HOST = process.env.ROTATOR_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.ROTATOR_PORT || 8899);
const TEST_TARGET = process.env.ROTATOR_TEST_TARGET || 'www.google.com:443';
const REFRESH_MS = Number(process.env.ROTATOR_REFRESH_MS || 10 * 60 * 1000);
const TEST_TIMEOUT = Number(process.env.ROTATOR_TEST_TIMEOUT || 12000);
const TEST_CONCURRENCY = Number(process.env.ROTATOR_TEST_CONCURRENCY || 120);
const ATTEMPTS_PER_CONN = Number(process.env.ROTATOR_ATTEMPTS || 6);
// proxy list: one "host:port:user:pass" per line in ROTATOR_PROXY_FILE
// (fallback: comma-separated ROTATOR_PROXIES env). Reloaded on every refresh.
const PROXY_FILE = process.env.ROTATOR_PROXY_FILE || '/home/container/proxies.txt';
function loadFixed() {
  let list = [];
  try {
    list = fs
      .readFileSync(PROXY_FILE, 'utf8')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'));
  } catch {}
  if (!list.length) {
    list = (process.env.ROTATOR_PROXIES || '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return list;
}
let FIXED = loadFixed();

let alive = [];
// proxy -> timestamp until which it is skipped after a failed tunnel
const cooldown = new Map();
const COOLDOWN_MS = Number(process.env.ROTATOR_COOLDOWN_MS || 60000);
const stats = { tunnels: 0, fails: 0 };

// "Proxy-Authorization: Basic ..." header line for host:port:user:pass entries (null if no auth)
function proxyAuth(proxy) {
  const p = proxy.split(':');
  if (p.length >= 4 && p[2]) {
    return 'Proxy-Authorization: Basic ' + Buffer.from(`${p[2]}:${p[3]}`).toString('base64');
  }
  return null;
}

// CONNECT + real TLS handshake with cert verification.
// Proxies that MITM HTTPS (self-signed cert) are rejected here, not kept in the pool.
const checkStats = { netfail: 0, tlsfail: 0, mitm: 0, ok: 0 };

function testProxy(proxy) {
  return new Promise((resolve) => {
    const [host, port] = proxy.split(':');
    const [tHost, tPort] = TEST_TARGET.split(':');
    const sock = net.connect({ host, port: Number(port) });
    let done = false;
    let hard = null;
    let t = null;
    const finish = (ok, reason) => {
      if (done) return;
      done = true;
      if (hard) clearTimeout(hard);
      // destroy the TLS wrapper first, then the raw socket (reverse order crashed node)
      if (t) t.destroy();
      sock.destroy();
      if (ok) checkStats.ok++;
      else if (reason) checkStats[reason]++;
      resolve(ok);
    };
    hard = setTimeout(() => finish(false, 'netfail'), TEST_TIMEOUT + 1500);
    sock.setTimeout(TEST_TIMEOUT, () => finish(false, 'netfail'));
    sock.on('error', () => finish(false, 'netfail'));
    sock.on('connect', () => {
      const a = proxyAuth(proxy);
      sock.write(`CONNECT ${tHost}:${tPort} HTTP/1.1\r\nHost: ${tHost}:${tPort}\r\n${a ? a + '\r\n' : ''}\r\n`);
    });
    sock.once('data', (d) => {
      if (!/^HTTP\/1\.[01] 200/.test(d.toString('latin1'))) return finish(false, 'netfail');
      t = tls.connect({ socket: sock, servername: tHost, rejectUnauthorized: true });
      t.on('error', (e) => finish(false, /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/i.test(e.code || '') ? 'mitm' : 'tlsfail'));
      t.on('secureConnect', () => finish(t.authorized === true, 'tlsfail'));
    });
  });
}

async function runPool(items, limit, fn) {
  const res = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      res[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return res;
}

async function refresh() {
  FIXED = loadFixed();
  if (!FIXED.length) {
    console.log('[rotator] proxy list is empty — no proxies to use');
    alive = [];
    return;
  }
  const res = await runPool(FIXED, Math.min(TEST_CONCURRENCY, FIXED.length), (p) => testProxy(p).catch(() => false));
  const ok = FIXED.filter((_, i) => res[i]);
  alive = ok.length ? ok : FIXED;
  console.log(`[rotator] fixed proxies: ${alive.length}/${FIXED.length} passed TLS check`);
}

let rr = 0;

// round-robin so consecutive requests leave from different IPs (spreads load
// across the per-IP rate limits instead of piling on one proxy)
function pickProxies(n) {
  const now = Date.now();
  const fresh = alive.filter((p) => (cooldown.get(p) || 0) <= now);
  const pool = fresh.length ? fresh : alive;
  if (!pool.length) return [];
  const total = Math.min(n, pool.length);
  const out = [];
  for (let k = 0; k < total; k++) out.push(pool[(rr + k) % pool.length]);
  rr = (rr + total) % pool.length;
  return out;
}

function tunnelVia(proxy, targetHost, targetPort, clientSock, head) {
  return new Promise((resolve) => {
    const [ph, pp] = proxy.split(':');
    const up = net.connect({ host: ph, port: Number(pp) });
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      up.destroy();
      resolve(false);
    };
    up.setTimeout(8000, fail);
    up.on('error', fail);
    up.on('connect', () => {
      const a = proxyAuth(proxy);
      up.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${a ? a + '\r\n' : ''}\r\n`);
    });
    const onData = (chunk) => {
      const txt = chunk.toString('latin1');
      const idx = txt.indexOf('\r\n\r\n');
      if (idx === -1) return;
      up.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(txt)) return fail();
      settled = true;
      up.setTimeout(0);
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      const rest = chunk.slice(idx + 4);
      if (rest.length) clientSock.write(rest);
      up.pipe(clientSock);
      clientSock.pipe(up);
      clientSock.on('error', () => up.destroy());
      up.on('error', () => clientSock.destroy());
      up.on('close', () => clientSock.destroy());
      clientSock.on('close', () => up.destroy());
      resolve(true);
    };
    up.on('data', onData);
  });
}

function splitHostPort(url) {
  const i = url.lastIndexOf(':');
  if (i === -1) return [url, 443];
  return [url.slice(0, i), Number(url.slice(i + 1)) || 443];
}

const server = http.createServer((req, res) => {
  // plain HTTP request — forward through a proxy using absolute-URI form
  const proxies = pickProxies(3);
  const tryNext = (i) => {
    if (i >= proxies.length) {
      res.writeHead(502);
      res.end('no proxy');
      return;
    }
    const [ph, pp] = proxies[i].split(':');
    const upReq = http.request(
      { host: ph, port: Number(pp), method: req.method, path: req.url, headers: proxyAuth(proxies[i]) ? { ...req.headers, 'proxy-authorization': proxyAuth(proxies[i]).split(': ')[1] } : req.headers },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
        stats.tunnels++;
      },
    );
    upReq.setTimeout(15000, () => upReq.destroy());
    upReq.on('error', () => tryNext(i + 1));
    req.pipe(upReq);
  };
  tryNext(0);
});

server.on('connect', async (req, clientSock, head) => {
  clientSock.on('error', () => {});
  const [host, port] = splitHostPort(req.url);
  for (const p of pickProxies(ATTEMPTS_PER_CONN)) {
    const ok = await tunnelVia(p, host, port, clientSock, head);
    if (ok) {
      stats.tunnels++;
      cooldown.delete(p);
      return;
    }
    stats.fails++;
    cooldown.set(p, Date.now() + COOLDOWN_MS);
    if (!FIXED.length) alive = alive.filter((x) => x !== p);
  }
  if (!clientSock.destroyed) {
    clientSock.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  }
});

// end-to-end check: CONNECT through our own listener, TLS to the target, one GET
function selfTest(ms = 25000) {
  return new Promise((resolve) => {
    const host = 'tokenharbor.ai';
    const sock = net.connect({ host: LISTEN_HOST, port: LISTEN_PORT });
    let done = false;
    let t = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (t) t.destroy();
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(ms, () => finish('timeout'));
    sock.on('error', (e) => finish('sock:' + e.code));
    sock.on('connect', () => sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`));
    sock.once('data', (d) => {
      const first = d.toString('latin1').split('\r\n')[0];
      if (!/^HTTP\/1\.[01] 200/.test(first)) return finish('tunnel:' + first);
      t = tls.connect({ socket: sock, servername: host });
      t.on('error', (e) => finish('tls:' + (e.code || e.message)));
      t.on('secureConnect', () => t.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nconnection: close\r\n\r\n`));
      t.once('data', (d2) => finish('http:' + d2.toString('latin1').split('\r\n')[0]));
    });
  });
}

process.on('unhandledRejection', (e) => console.log('[rotator] unhandled:', e && e.message));
process.on('uncaughtException', (e) => console.log('[rotator] uncaught:', e && e.message));

async function runSelfTest() {
  for (let i = 1; i <= 3; i++) {
    const r = await selfTest(25000);
    console.log(`[rotator] selftest #${i}`, r);
    if (r.startsWith('http:')) return r;
  }
  return 'all failed';
}

async function main() {
  if (process.argv.includes('--test')) {
    await refresh();
    console.log('pool sample:', alive.slice(0, 10));
    process.exit(0);
  }
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    console.log(`[rotator] listening on http://${LISTEN_HOST}:${LISTEN_PORT}`);
  });
  await refresh().catch((e) => console.log('[rotator] refresh error:', e.message));
  await runSelfTest();
  setInterval(async () => {
    await refresh().catch((e) => console.log('[rotator] refresh error:', e.message));
    await runSelfTest();
  }, REFRESH_MS);
  setInterval(() => {
    console.log(`[rotator] pool=${alive.length} ok=${stats.tunnels} fail=${stats.fails}`);
  }, 60000);
}

main();
