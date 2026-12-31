#!/bin/bash
# Xvfb is started lazily by undress-api.js only when the headed browser is needed.
echo "[entrypoint] starting uploader"
exec "$@"
