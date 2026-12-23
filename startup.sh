#!/bin/bash
# Wispbyte startup script — runs 9router's Next.js server directly (no TUI menu)
# NOTE: the values below are EXAMPLES. Set your own secrets before deploying.

cd /home/container || exit 1

# no core dumps (a Node crash can leave core.<pid> files eating disk)
ulimit -c 0

# optional extra packages
if [[ -n "${NODE_PACKAGES}" ]]; then
  /usr/local/bin/npm install ${NODE_PACKAGES} || true
fi

# project deps (npm 12 allowScripts policy lives in package.json)
if [[ -f /home/container/package.json ]]; then
  /usr/local/bin/npm install || true
fi

export PORT="${SERVER_PORT:-3000}"
export HOSTNAME=0.0.0.0
export NODE_ENV=production
export DATA_DIR=/home/container/.9router
export JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export INITIAL_PASSWORD='ChangeMe_123'
export REQUIRE_API_KEY=true
export BASE_URL=https://your-domain.example.com
export NODE_PATH=/home/container/.9router/runtime/node_modules:/home/container/node_modules/9router/app/node_modules

# widen 9router cooldowns so exhausted free keys are not retried every few minutes
/usr/local/bin/node /home/container/patch-9router.js || true

# outbound traffic through the proxy list (provider blocks shared datacenter IPs)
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
