#!/bin/bash
# reMarkable 2 screenshot over SSH — firmware 3.x (pre-3.24) gray16 framebuffer path.
# Reads xochitl's in-memory framebuffer (the mapping AFTER /dev/fb0 in its maps).
# NOTE: reSnap misdetects this device (os-release VERSION_ID shows the Codex build
# 4.0.x, not the 3.11 marketing version) and picks wrong offsets — hence this script.
# Usage: screenshot.sh [host] [out.png]
set -euo pipefail
HOST=${1:-10.11.99.1}
OUT=${2:-$HOME/remark/screen.png}
# raw framebuffer is LANDSCAPE 1872x1404 gray16; transpose=3 makes it portrait
W=1872 H=1404

PID=""
for p in $(ssh "root@$HOST" pidof xochitl); do
  if ssh "root@$HOST" "grep -q '/dev/fb0' /proc/$p/maps"; then PID=$p; break; fi
done
[ -z "$PID" ] && { echo "xochitl/fb0 not found"; exit 1; }

ADDR=$(ssh "root@$HOST" "grep -C1 '/dev/fb0' /proc/$PID/maps | tail -n1 | sed 's/-.*//'")
SKIP=$((0x$ADDR + 7))
WINDOW=$((W * H * 2))

ssh "root@$HOST" "{ dd bs=1 skip=$SKIP count=0 && dd bs=$WINDOW count=1; } < /proc/$PID/mem 2>/dev/null" \
  | ffmpeg -y -loglevel error \
      -f rawvideo -pixel_format gray16 -video_size "${W}x${H}" -i - \
      -vf "transpose=3,curves=all=0.045/0 0.06/1" \
      -frames:v 1 "$OUT"
echo "$OUT"
