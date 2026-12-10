#!/bin/sh
set -eu

# Launch a container-local headless Chromium instance on 127.0.0.1:9222 so
# browser tools can attach via CDP without cold-starting Chromium per call.
if command -v chromium >/dev/null 2>&1; then
  chromium \
    --headless=new \
    --no-sandbox \
    --disable-gpu \
    --disable-dev-shm-usage \
    --remote-debugging-address="${NOVA_CHROMIUM_CDP_HOST:-127.0.0.1}" \
    --remote-debugging-port="${NOVA_CHROMIUM_CDP_PORT:-9222}" \
    --user-data-dir=/tmp/chromium-profile \
    about:blank >/tmp/chromium.log 2>&1 &
fi

# Keep the persistent per-bot container alive until stopped by the host.
exec sleep infinity
