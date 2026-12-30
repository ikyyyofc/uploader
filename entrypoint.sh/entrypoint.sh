#!/bin/bash
set -e
# Start a virtual X server so headed Playwright/Chromium can run in the container.
export DISPLAY=${DISPLAY:-:99}
if [ ! -e "/tmp/.X11-unix/X99" ]; then
  Xvfb :99 -screen 0 1280x1024x24 >/tmp/xvfb.log 2>&1 &
  for i in $(seq 1 50); do
    [ -e "/tmp/.X11-unix/X99" ] && break
    sleep 0.1
  done
fi
#ok
echo "[entrypoint] DISPLAY=${DISPLAY} Xvfb ready: $([ -e /tmp/.X11-unix/X99 ] && echo yes || echo no)"
exec "$@"
 
