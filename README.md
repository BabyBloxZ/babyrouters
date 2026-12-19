# BabyRouters — 9Router on Wispbyte

Deployment of [9Router](https://github.com/decolua/9router) (npm `9router`, Node 22) on Wispbyte,
running the bundled Next.js server directly instead of the interactive CLI launcher.

## Contents

```
package.json            # deps + npm 12 allowScripts policy
startup.sh              # the whole boot: deps, env, node server.js
scripts/reset-password.sh   # clears the stored dashboard password hash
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
/home/container/scripts/reset-password.sh
```

Delete any leftover `*.zip` from the upload — it is not needed at runtime.

### 1.2 Edit `startup.sh`

Open `/home/container/startup.sh` and set your own values in the `export` block
(see [section 2](#2-startupsh)). At minimum change:

- `INITIAL_PASSWORD` — your dashboard password
- `JWT_SECRET` — a random 32-byte hex string (see [Generating `JWT_SECRET`](#generating-jwt_secret))
- `BASE_URL` — your public URL
- `DATA_DIR` — keep the default unless you know what you are doing

### 1.3 Set the startup command

Panel → Startup → replace the whole default command with:

```bash
if [[ -d .git ]] && [[ {{AUTO_UPDATE}} == "1" ]]; then git pull; fi; /bin/bash /home/container/startup.sh
```

The default egg command (`node /home/container/{{JS_FILE}}`) does **not** work: `{{JS_FILE}}`
is not `node_modules/9router/app/server.js`, and none of the env vars would be set.

### 1.4 Start and log in

Start the server, wait for the log line:

```
▲ Next.js 16.x.x
- Local:   http://localhost:<port>
- Network: http://0.0.0.0:<port>
[DB] Driver: better-sqlite3 | file: /home/container/.9router/db/data.sqlite
```

Then open `BASE_URL` (or `http://<host>:<port>/dashboard`) and log in with
`INITIAL_PASSWORD`.

> Env vars must be set **inside `startup.sh` (or inline in the startup command)**.
> The Pterodactyl/Wispbyte *Variables* tab only passes variables declared in the egg,
> so custom ones like `INITIAL_PASSWORD` never reach the process from there.

---

## 2. `startup.sh`

The script does everything in one place: install deps → export env → exec the server.

Example `startup.sh` (values below are **examples only**, replace them):

```bash
#!/bin/bash
# Wispbyte startup script — runs 9router's Next.js server directly (no TUI menu)

cd /home/container || exit 1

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

## 3. Startup command

### Option A — call the script (recommended)

```bash
if [[ -d .git ]] && [[ {{AUTO_UPDATE}} == "1" ]]; then git pull; fi; /bin/bash /home/container/startup.sh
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

## 4. Login and forgot password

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

## 5. npm 12 install scripts

npm 12 blocks dependency install scripts unless they are allowlisted. The allowlist lives
in `package.json`:

```json
"allowScripts": { "9router": true, "better-sqlite3": true }
```

`--allow-scripts` on the CLI is rejected for project installs (`EALLOWSCRIPTS`), so the
flag cannot be used in the startup command — put it in `package.json` instead.

---

## 6. Data layout and backup

```
/home/container/.9router/
├── db/data.sqlite      # settings, providers, API keys, combos
├── runtime/            # better-sqlite3 / sql.js installed by 9router postinstall
└── jwt-secret          # generated if JWT_SECRET is not set
```

Back up `.9router/` before any upgrade — it holds every provider token. The folder is
ignored by git, so it is never pushed to the repo.

---

## 7. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Console stuck on "Choose Interface" | `cli.js` menu waiting for keypresses | run `app/server.js` instead (section 3) |
| `npm error code EALLOWSCRIPTS` | `--allow-scripts` used in a project install | allowlist in `package.json` (section 5) |
| `npm warn install-scripts ... blocked` | package not in `allowScripts` | add it to `package.json` |
| `[DB] better-sqlite3 unavailable` | `NODE_PATH` missing / runtime not installed | fix `NODE_PATH`, reinstall deps |
| Login says *"Default password must be changed"* | no stored hash and `INITIAL_PASSWORD` unset | set it in `startup.sh` |
| Password rejected after changing it in dashboard | hash exists, `INITIAL_PASSWORD` is ignored | reset (section 4) or use the new password |
| Dashboard shows empty data after deploy | `DATA_DIR` points to a new folder | point it back at the old `.9router` |
| Logged out of every device after restart | `JWT_SECRET` changed | expected; log in again |
