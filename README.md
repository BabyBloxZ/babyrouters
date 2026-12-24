# BabyRouters — 9Router on Wispbyte

Deployment of [9Router](https://github.com/decolua/9router) (npm `9router`, Node 22) on Wispbyte,
running the bundled Next.js server directly instead of the interactive CLI launcher.

On top of the plain install it adds a small outbound-proxy layer (some AI providers reject
requests from shared datacenter IPs), a boot-time patch that widens 9router's cooldowns for
exhausted free accounts, and a sync script that imports the proxy list into 9router's own
Proxy Pools table.

## Contents

```
package.json              # deps + npm 12 allowScripts policy
startup.sh                # the whole boot: deps, patch, proxy sync, rotator, node server.js
proxies.txt               # your outbound proxies (example values only in this repo)
proxy-rotator.js          # local HTTP/CONNECT proxy -> forwarding through the proxies.txt pool
sync-proxies-to-db.js     # imports proxies.txt into 9router's proxyPools table (idempotent)
patch-9router.js          # widens 9router cooldowns (exhausted free quota / 429 backoff)
scripts/reset-password.sh # clears the stored dashboard password hash
.gitignore
```

## Why not `cli.js`

`9router/cli.js` shows an interactive "Choose Interface" menu (enquirer, needs a TTY).
The Wispbyte web console does not forward keypresses, so it hangs on the menu forever.
We spawn the app server directly — which is exactly what `cli.js` does internally:

```
node --max-old-space-size=6144 node_modules/9router/app/server.js
```

---

## 1. Setup (step by step)

### 1.1 Upload the files

Put these in `/home/container` (panel → File, or SFTP):

```
/home/container/package.json
/home/container/startup.sh
/home/container/proxies.txt
/home/container/proxy-rotator.js
/home/container/sync-proxies-to-db.js
/home/container/patch-9router.js
/home/container/scripts/reset-password.sh
```

Delete any leftover `*.zip` from the upload — it is not needed at runtime.

### 1.2 Edit `proxies.txt` and `startup.sh`

`proxies.txt` — one proxy per line, `host:port:user:pass` (see [section 3](#3-outbound-proxies--proxies-sync--rotator)):

```
p.webshare.io:80:your-rotate-user:your-rotate-password
```

`startup.sh` — set your own values in the `export` block (see [section 2](#2-startupsh)).
At minimum change:

- `INITIAL_PASSWORD` — your dashboard password
- `JWT_SECRET` — a random 32-byte hex string (see [Generating `JWT_SECRET`](#generating-jwt_secret))
- `BASE_URL` — your public URL
- `DATA_DIR` — keep the default unless you know what you are doing

### 1.3 Set the startup command

Panel → Startup → replace the whole default command with:

```bash
if [[ -d .git ]] && [[ ${AUTO_UPDATE} == "1" ]]; then git pull; fi; /bin/bash /home/container/startup.sh
```

The default egg command (`node /home/container/{{JS_FILE}}`) does **not** work: `{{JS_FILE}}`
is not `node_modules/9router/app/server.js`, and none of the env vars would be set.

### 1.4 Start and log in

Start the server, wait for the log lines:

```
[patch] done: repaired=0 patched=0 already=9 candidates=9
[syncproxy] done: added=1 skipped=0
[rotator] listening on http://127.0.0.1:8899
[rotator] fixed proxies: 1/1 passed TLS check
[rotator] selftest #1 http:HTTP/1.1 200 OK
▲ Next.js 16.x.x
[DB] Driver: better-sqlite3 | file: /home/container/.9router/db/data.sqlite
```

Then open `BASE_URL` (or `http://<host>:<port>/dashboard`) and log in with
`INITIAL_PASSWORD`.

> Env vars must be set **inside `startup.sh` (or inline in the startup command)**.
> The Pterodactyl/Wispbyte *Variables* tab only passes variables declared in the egg,
> so custom ones like `INITIAL_PASSWORD` never reach the process from there.

---

## 2. `startup.sh`

The script does everything in one place: install deps → patch 9router → import proxies →
start the rotator → exec the server.

Example `startup.sh` (values below are **examples only**, replace them):

```bash
#!/bin/bash
# Wispbyte startup script — runs 9router's Next.js server directly (no TUI menu)

cd /home/container || exit 1

# no core dumps (a Node crash can leave core.<pid> files eating disk)
ulimit -c 0

# optional extra npm packages from the panel
if [[ -n "${NODE_PACKAGES}" ]]; then
  /usr/local/bin/npm install ${NODE_PACKAGES} || true
fi

# project deps (npm 12 allowScripts policy lives in package.json)
if [[ -f /home/container/package.json ]]; then
  /usr/local/bin/npm install || true
fi

export PORT="${SERVER_PORT:-3000}"          # panel injects the real port; 3000 is only a fallback
export HOSTNAME=0.0.0.0                     # required so the reverse proxy can reach it
export NODE_ENV=production
export DATA_DIR=/home/container/.9router    # SQLite DB, provider tokens, API keys
export JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export INITIAL_PASSWORD='ChangeMe_123'      # dashboard password (only used while no hash is stored)
export REQUIRE_API_KEY=true
export BASE_URL=https://your-domain.example.com
export NODE_PATH=/home/container/.9router/runtime/node_modules:/home/container/node_modules/9router/app/node_modules

# widen 9router cooldowns so exhausted free keys are not retried every few minutes
/usr/local/bin/node /home/container/patch-9router.js || true

# outbound traffic through the proxy pool (provider blocks shared datacenter IPs)
export ROTATOR_PROXY_FILE=/home/container/proxies.txt
export NO_PROXY=localhost,127.0.0.1,::1,.your-domain.example.com
export HTTP_PROXY=http://127.0.0.1:8899
export HTTPS_PROXY=http://127.0.0.1:8899
export NODE_USE_ENV_PROXY=1
# import proxies.txt into 9router's own proxyPools table (idempotent)
/usr/local/bin/node /home/container/sync-proxies-to-db.js || true
# rotator itself must reach the proxy list directly (no self-proxy loop)
env -u HTTP_PROXY -u HTTPS_PROXY -u NODE_USE_ENV_PROXY /usr/local/bin/node /home/container/proxy-rotator.js &
# give the rotator time to TLS-check the proxies before 9router starts calling out
sleep 8

exec /usr/local/bin/node --max-old-space-size=6144 \
  /home/container/node_modules/9router/app/server.js
```

### Environment variables

| Variable | Example | Note |
|---|---|---|
| `PORT` | `${SERVER_PORT:-3000}` | the panel assigns the real port |
| `HOSTNAME` | `0.0.0.0` | required so the reverse proxy can reach it |
| `NODE_ENV` | `production` | Next.js production mode |
| `DATA_DIR` | `/home/container/.9router` | DB, OAuth tokens, API keys, combos |
| `NODE_PATH` | `<DATA_DIR>/runtime/node_modules:/home/container/node_modules/9router/app/node_modules` | lets `better-sqlite3` resolve |
| `INITIAL_PASSWORD` | `ChangeMe_123` | dashboard password, fallback only |
| `JWT_SECRET` | 32-byte hex | session signing key |
| `REQUIRE_API_KEY` | `true` | reject `/v1` requests without a valid key |
| `BASE_URL` | `https://your-domain.example.com` | public URL used for links/callbacks |
| `HTTP_PROXY` / `HTTPS_PROXY` | `http://127.0.0.1:8899` | point Node/undici at the local rotator |
| `NO_PROXY` | `localhost,127.0.0.1,::1,.your-domain.example.com` | keep local + own-domain traffic direct |
| `NODE_USE_ENV_PROXY` | `1` | makes Node's built-in `fetch` (undici) honour the proxy vars |
| `ROTATOR_PROXY_FILE` | `/home/container/proxies.txt` | proxy list for `proxy-rotator.js` and `sync-proxies-to-db.js` |

### Generating `JWT_SECRET`

`JWT_SECRET` signs the dashboard session cookie (`auth_token`). It must be a random
32-byte value in hex (64 characters). Pick **one** of these:

```bash
# openssl (Termux, Linux, macOS)
openssl rand -hex 32

# node (any machine with Node 18+)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# python (if that is what you have)
python3 -c "import secrets; print(secrets.token_hex(32))"
```

Example output (do not use this one, generate your own):

```
9f2c1a7be4d05c38a6b1e9f0d4c7a2538e6b1d0f9a4c7e2b5d8f1a3c6e9b0d47
```

Then paste it into `startup.sh`:

```bash
export JWT_SECRET=9f2c1a7be4d05c38a6b1e9f0d4c7a2538e6b1d0f9a4c7e2b5d8f1a3c6e9b0d47
```

Notes:

- If `JWT_SECRET` is left unset, 9router generates one itself and stores it in
  `<DATA_DIR>/jwt-secret` (mode `0600`) and reuses it. Setting it explicitly just makes
  the value predictable across redeploys.
- Changing `JWT_SECRET` later invalidates every existing session — you will have to log
  in again. Your providers, API keys and combos are untouched.
- Never commit the real value. The repo only carries the placeholder example above.
- Do not use a short or guessable string: the old default
  `9router-default-secret-change-me` is a known CVE (CVE-2026-49352) — anyone with it can
  forge a login token.

If you change `DATA_DIR`, change `NODE_PATH` to match — otherwise `better-sqlite3`
is not found and the server falls back to `node:sqlite`.

---

## 3. Outbound proxies — `proxies.txt`, sync, rotator

Some upstream providers reject requests from shared datacenter IPs (HTTP 403). The stack here
sends outgoing provider calls through a proxy list:

```
9router (undici fetch)  ──HTTPS_PROXY──▶  proxy-rotator.js (127.0.0.1:8899)  ──▶  proxy in proxies.txt
```

### 3.1 `proxies.txt`

One entry per line. Blank lines and `#` comments are ignored.

```
# host:port:user:pass — the only form the rotator understands
p.webshare.io:80:your-rotate-user:your-rotate-password
# a second account on the same host:port is a separate entry
p.webshare.io:80:your-second-rotate-user:your-second-password
# host:port (no auth)
10.0.0.5:8080
```

Same `host:port` with a different username/password is fine: every line is its own pool
entry, the rotator round-robins over them, and `sync-proxies-to-db.js` matches duplicates on
the full URL (`http://user:pass@host:port`), not on the host.

Do **not** write the `http://user:pass@host:port` URL form in `proxies.txt`: the rotator
parses lines as `host:port:user:pass`, so a URL line yields a `NaN` port and every tunnel
fails (`[rotator] unhandled: Port should be >= 0 and < 65536. Received type number (NaN)`).

A **rotating endpoint** (one host that rotates the exit IP per request, e.g. Webshare's
`p.webshare.io:80` with a `-rotate` username) is recommended: the file never needs editing
when the provider swaps its IP pool.

With several entries the rotator does **round-robin** — consecutive requests leave through
different proxies, so per-IP rate limits are spread out.

### 3.2 `proxy-rotator.js`

A tiny local HTTP proxy (HTTP + `CONNECT`):

- listens on `127.0.0.1:8899` (override with `ROTATOR_PORT`), no auth needed from localhost
- reads the proxy list from `ROTATOR_PROXY_FILE`, reloads it on every refresh (`ROTATOR_REFRESH_MS`, default 10 min)
- on boot (and on every refresh) does a real TLS handshake through each proxy and drops any
  that fails or MITM the traffic (self-signed cert)
- a proxy that fails a tunnel goes into a cooldown (`ROTATOR_COOLDOWN_MS`, default 60 s)
- every `CONNECT` tries up to `ROTATOR_ATTEMPTS` proxies (default 6) before returning 502
- logs `[rotator] fixed proxies: N/M passed TLS check`, `[rotator] selftest #1 http:HTTP/1.1 200 OK`
  and a heartbeat `[rotator] pool=N ok=X fail=Y` every minute

| Variable | Default | Meaning |
|---|---|---|
| `ROTATOR_PROXY_FILE` | `/home/container/proxies.txt` | proxy list path |
| `ROTATOR_HOST` / `ROTATOR_PORT` | `127.0.0.1` / `8899` | listen address |
| `ROTATOR_TEST_TARGET` | `www.google.com:443` | host used for the TLS check |
| `ROTATOR_TEST_TIMEOUT` | `12000` | per-proxy check timeout (ms) |
| `ROTATOR_REFRESH_MS` | `600000` | list reload + re-check interval |
| `ROTATOR_COOLDOWN_MS` | `60000` | skip time after a failed tunnel |
| `ROTATOR_ATTEMPTS` | `6` | proxies tried per incoming connection |
| `ROTATOR_PROXIES` | empty | fallback inline list (`host:port:user:pass,...`) when the file is missing |

Important: the rotator process is started with `env -u HTTP_PROXY -u HTTPS_PROXY -u NODE_USE_ENV_PROXY`,
otherwise it would try to reach its own proxy list through itself.

### 3.3 `sync-proxies-to-db.js`

9router also has its own Proxy Pools page (SQLite table `proxyPools`, row shape
`id, isActive, testStatus, data(JSON), createdAt, updatedAt`). This script runs on boot,
reads `proxies.txt`, converts each line to `http://user:pass@host:port` and inserts the ones
that are not there yet (duplicates are skipped):

```json
{ "name": "p.webshare.io", "url": "http://user:pass@p.webshare.io:80", "proxyUrl": "http://user:pass@p.webshare.io:80", "noProxy": "localhost,127.0.0.1,.internal", "strict": true, "active": true }
```

Duplicates are checked with `instr(data, url) > 0` against the full URL, so several accounts
on the same `host:port` each get their own row.

It logs `[syncproxy] done: added=N skipped=M`. A pool row is only used by 9router after it is
bound to connections in the dashboard (`0 bound` = not assigned yet). The `HTTPS_PROXY` route
through the rotator works without any binding, so binding is optional.

### 3.4 `patch-9router.js`

9router's default cooldown for HTTP 429 is a short exponential backoff (2 s … 5 min), and
there is no setting for it. An account whose free quota is gone (`Free allowance isn't
available`) therefore gets retried every few minutes forever. The script runs after
`npm install` on every boot and edits the bundled chunks under
`node_modules/9router/app/.next-cli-build/server/**` (9router ships bundled JS, there is no
loose `errorConfig.js`):

- adds two text rules with a 12 h fixed cooldown (`ROUTER_QUOTA_COOLDOWN_MS`):
  `allowance isn't available` and `free_tier_limit_reached`
- raises the 429 backoff ceiling to 30 min (`ROUTER_MAX_BACKOFF_MS`)

It is idempotent (`already=N`) and repairs an earlier malformed insertion if present.
Logs: `[patch] done: repaired=0 patched=9 already=0 candidates=9`.

---

## 4. Startup command

### Option A — call the script (recommended)

```bash
if [[ -d .git ]] && [[ ${AUTO_UPDATE} == "1" ]]; then git pull; fi; /bin/bash /home/container/startup.sh
```

One source of truth: edit `startup.sh`, restart, done. `AUTO_UPDATE=1` only matters if
the container is a git clone (not a zip upload).

### Option B — everything inline

Use this if you do not want a `startup.sh` in the container. Replace the placeholder
values (port `3000` is only an example fallback — the panel's `SERVER_PORT` wins):

```bash
if [[ ! -z ${NODE_PACKAGES} ]]; then /usr/local/bin/npm install ${NODE_PACKAGES}; fi; \
if [ -f /home/container/package.json ]; then /usr/local/bin/npm install; fi; \
INITIAL_PASSWORD='ChangeMe_123' \
PORT=${SERVER_PORT:-3000} HOSTNAME=0.0.0.0 NODE_ENV=production \
DATA_DIR=/home/container/.9router \
JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
REQUIRE_API_KEY=true BASE_URL=https://your-domain.example.com \
NODE_PATH=/home/container/.9router/runtime/node_modules:/home/container/node_modules/9router/app/node_modules \
/usr/local/bin/node --max-old-space-size=6144 /home/container/node_modules/9router/app/server.js
```

---

## 5. Login and forgot password

How auth works:

- The dashboard password is stored as a **bcrypt hash** in `settings.data.password`
  inside `<DATA_DIR>/db/data.sqlite`.
- `INITIAL_PASSWORD` is only a **fallback** used while that field is empty.
- Once you change the password in the dashboard, the hash exists and
  `INITIAL_PASSWORD` stops being used.
- If the login page says *"Default password must be changed before remote access"*,
  it means: hash is empty **and** `INITIAL_PASSWORD` is not reaching the process.

### Forgot the password? (works on Wispbyte, no shell needed)

Put this line **in front of** the startup command, restart once, then remove it again:

```bash
DATA_DIR=/home/container/.9router /usr/local/bin/node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.DATA_DIR+'/db/data.sqlite');const r=db.prepare('SELECT id,data FROM settings').get();const d=r?JSON.parse(r.data||'{}'):{};const had=!!d.password;delete d.password;if(r)db.prepare('UPDATE settings SET data=? WHERE id=?').run(JSON.stringify(d),r.id);else db.prepare('INSERT INTO settings (data) VALUES (?)').run(JSON.stringify(d));console.log('[pw] had_hash='+had+' cleared=true');";
```

Steps:

1. Prepend the line to the startup command, restart the server.
2. Check the console for `[pw] had_hash=true cleared=true`.
3. Log in with `INITIAL_PASSWORD` from `startup.sh`.
4. Remove the reset line again, otherwise the password you set in the dashboard is
   wiped on every boot.

### If you do have shell access

```bash
DATA_DIR=/home/container/.9router bash /home/container/scripts/reset-password.sh
```

Same thing as the one-liner above — it deletes the stored hash so the fallback applies.

---

## 6. npm 12 install scripts

npm 12 blocks dependency install scripts unless they are allowlisted. The allowlist lives
in `package.json`:

```json
"allowScripts": { "9router": true, "better-sqlite3": true }
```

`--allow-scripts` on the CLI is rejected for project installs (`EALLOWSCRIPTS`), so the
flag cannot be used in the startup command — put it in `package.json` instead.

---

## 7. Data layout and backup

```
/home/container/.9router/
├── db/data.sqlite      # settings, providers, API keys, combos, proxyPools
├── runtime/            # better-sqlite3 / sql.js installed by 9router postinstall
└── jwt-secret          # generated if JWT_SECRET is not set
```

Back up `.9router/` before any upgrade — it holds every provider token. The folder is
ignored by git, so it is never pushed to the repo. The same goes for real credentials:
keep your real `proxies.txt` and real `JWT_SECRET` / `INITIAL_PASSWORD` out of the repo.

---

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Console stuck on "Choose Interface" | `cli.js` menu waiting for keypresses | run `app/server.js` instead (section 4) |
| `npm error code EALLOWSCRIPTS` | `--allow-scripts` used in a project install | allowlist in `package.json` (section 6) |
| `npm warn install-scripts ... blocked` | package not in `allowScripts` | add it to `package.json` |
| `[DB] better-sqlite3 unavailable` | `NODE_PATH` missing / runtime not installed | fix `NODE_PATH`, reinstall deps |
| Login says *"Default password must be changed"* | no stored hash and `INITIAL_PASSWORD` unset | set it in `startup.sh` |
| Password rejected after changing it in dashboard | hash exists, `INITIAL_PASSWORD` is ignored | reset (section 5) or use the new password |
| Dashboard shows empty data after deploy | `DATA_DIR` points to a new folder | point it back at the old `.9router` |
| Logged out of every device after restart | `JWT_SECRET` changed | expected; log in again |
| Upstream answers `403 ... network address not accepted` | provider blocks the server's shared IP | use the proxy layer (section 3), check `[rotator]` logs |
| `[rotator] fixed proxies: 0/M passed TLS check` | proxies dead, or all MITM | replace entries in `proxies.txt` |
| `[rotator] selftest ... tunnel:HTTP/1.1 502` | pool empty (all proxies failed / in cooldown) | check `proxies.txt` and the 402/407 answer from the provider |
| `curl` through the proxy returns **402** | provider plan quota/bandwidth exhausted | wait for reset or upgrade the plan |
| `curl` returns **407** | wrong proxy username/password | re-copy credentials from the provider dashboard |
| `[ProxyFetch] Proxy failed, falling back to direct` | 9router's request through the proxy failed | check `[rotator] pool=N ok=X fail=Y`; set **Strict Proxy** on the pool to stop direct fallback |
| `Segmentation fault (core dumped)` + `core.<pid>` files | Node crashed while destroying a TLS-wrapped socket | keep `ulimit -c 0` in `startup.sh`; rotator destroys TLS before the raw socket |
| `[patch] errorConfig.js not found` | 9router ships bundled JS | expected — the script patches the chunks under `.next-cli-build` instead |
| `SyntaxError: Unexpected token '{'` after patching | malformed insertion in a chunk | rerun `patch-9router.js` (it repairs the fragment); worst case delete `node_modules/9router` and restart to reinstall |
| Proxy Pool shows `0 bound` | pool row exists but no connection is assigned | bind it in the dashboard, or rely on the rotator (`HTTPS_PROXY`) which needs no binding |
