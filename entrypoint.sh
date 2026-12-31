#!/bin/bash
# Start a virtual X server so headed Playwright/Chromium can run in the container.
export DISPLAY=${DISPLAY:-:99}
if [ ! -e "/tmp/.X11-unix/X99" ]; then
  Xvfb :99 -screen 0 1280x1024x24 -ac >/tmp/xvfb.log 2>&1 &
  for i in $(seq 1 50); do
    if [ -e "/tmp/.X11-unix/X99" ]; then
      break
    fi
    sleep 0.1
  done
fi
if [ -e /tmp/.X11-unix/X99 ]; then XVFB_READY=yes; else XVFB_READY=no; fi
echo "[entrypoint] DISPLAY=${DISPLAY} Xvfb ready: ${XVFB_READY}"
exec "$@"
