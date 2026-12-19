# BabyRouters — 9Router on Wispbyte

Deployment of [9Router](https://github.com/decolua/9router) (npm `9router`, Node 22) on Wispbyte,
running the bundled Next.js server directly instead of the interactive CLI launcher.

## Why not `cli.js`

`9router/cli.js` shows an interactive "Choose Interface" menu (enquirer, needs a TTY).
The Wispbyte web console does not forward keypresses, so it hangs on the menu forever.
We spawn the app server directly — which is exactly what `cli.js` does internally:

```
node --max-old-space-size=6144 node_modules/9router/app/server.js
```

## Panel startup command

Replace `<YOUR_PASSWORD>` with your own dashboard password. The port is taken from the
panel-injected `SERVER_PORT` variable, with `3000` only as an example fallback:

```bash
if [[ ! -z ${NODE_PACKAGES} ]]; then /usr/local/bin/npm install ${NODE_PACKAGES}; fi; \
if [ -f /home/container/package.json ]; then /usr/local/bin/npm install; fi; \
INITIAL_PASSWORD='<YOUR_PASSWORD>' PORT=${SERVER_PORT:-3000} HOSTNAME=0.0.0.0 \
DATA_DIR=/home/container/.9router \
NODE_PATH=/home/container/.9router/runtime/node_modules:/home/container/node_modules/9router/app/node_modules \
/usr/local/bin/node --max-old-space-size=6144 /home/container/node_modules/9router/app/server.js
```

Custom env vars (like `INITIAL_PASSWORD`) must be set inline in the startup command:
the Pterodactyl/Wispbyte Variables tab only passes variables declared in the egg.

## Environment

| Variable | Example | Note |
|---|---|---|
| `PORT` | `${SERVER_PORT:-3000}` | the panel assigns the real port |
| `HOSTNAME` | `0.0.0.0` | required so the reverse proxy can reach it |
| `DATA_DIR` | `/home/container/.9router` | SQLite DB, OAuth tokens, API keys |
| `NODE_PATH` | runtime + bundled `node_modules` | lets `better-sqlite3` resolve |
| `INITIAL_PASSWORD` | `<YOUR_PASSWORD>` | only used when no hash is stored |
| `JWT_SECRET` | random 32-byte hex | session signing key |

## Login / password

- The password is stored as a bcrypt hash in `settings.data.password` (SQLite).
- `INITIAL_PASSWORD` is only a fallback when that field is absent.
- If the dashboard says *"Default password must be changed before remote access"*, the hash
  is empty **and** `INITIAL_PASSWORD` is not reaching the process.
- Stuck? Run `scripts/reset-password.sh` — it deletes the stored hash so the fallback applies.

## npm 12 install scripts

npm 12 blocks dependency install scripts unless they are allowlisted. The allowlist lives in
`package.json`:

```json
"allowScripts": { "9router": true, "better-sqlite3": true }
```

`--allow-scripts` on the CLI is rejected for project installs (`EALLOWSCRIPTS`).

## Data layout

```
/home/container/.9router/
├── db/data.sqlite      # settings, providers, API keys, combos
├── runtime/            # better-sqlite3 / sql.js installed by 9router postinstall
└── jwt-secret          # generated if JWT_SECRET is not set
```

Back up `.9router/` before any upgrade — it holds every provider token.
