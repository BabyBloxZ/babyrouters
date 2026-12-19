#!/bin/bash
# Wispbyte startup script — runs 9router's Next.js server directly (no TUI menu)

cd /home/container || exit 1

# optional extra packages
if [[ -n "${NODE_PACKAGES}" ]]; then
  /usr/local/bin/npm install ${NODE_PACKAGES} || true
fi

# project deps (npm 12 allowScripts policy lives in package.json)
if [[ -f /home/container/package.json ]]; then
  /usr/local/bin/npm install || true
fi

export PORT="${SERVER_PORT:-3000}"   # example fallback; panel injects the real port
export HOSTNAME=0.0.0.0
export DATA_DIR=/home/container/.9router
export NODE_PATH=/home/container/.9router/runtime/node_modules:/home/container/node_modules/9router/app/node_modules

# dashboard password fallback (set this, or leave empty to use the default 123456)
export INITIAL_PASSWORD="${INITIAL_PASSWORD:-}"

exec /usr/local/bin/node --max-old-space-size=6144 \
  /home/container/node_modules/9router/app/server.js
