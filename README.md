# Remarkable-Mirror

Live-mirror and remotely control a **reMarkable 2** tablet from your web browser — see the screen,
tap, swipe, and **draw ink with your mouse** — over plain SSH.

**Zero software is installed on the tablet.** Everything runs on stock reMarkable firmware using
tools already present on the device (`dropbear` SSH, BusyBox, the framebuffer, the input devices).
The only moving parts live on your computer.

```
 browser  ──HTTP/MJPEG──►  Node server (your PC)  ──one SSH connection──►  reMarkable 2
   ▲  click / drag / draw                            gzipped framebuffer  ◄──  (nothing installed)
   └──────────────── ~0.35–0.5 s round trip ────────────────────────────────┘
```

## What it does

- **Live screen mirror** in the browser (~3 fps, ~0.35–0.5 s latency) via a native MJPEG stream.
- **Navigate** — click = tap, drag = swipe (touchscreen injection).
- **Draw** — toggle Draw mode and click-drag to lay down real ink (Wacom pen injection); uses
  whatever pen/color/thickness is currently selected on the tablet.
- **Undo** button (taps the tablet's own undo).

## How it works

- **Screen capture** (`screenshot.sh`): reads xochitl's framebuffer straight from
  `/proc/<pid>/mem` (the memory map right after `/dev/fb0`), and ffmpeg decodes it. The rM2 buffer
  is landscape `1872×1404` `gray16`, rotated to portrait.
- **Streaming** (`remote-stream.mjs`): a persistent SSH loop dumps the framebuffer, `gzip -1`
  compresses it on the tablet (the mostly-white e-ink screen shrinks ~65×, 5.2 MB → ~80 KB), one
  persistent ffmpeg decodes the raw frames to MJPEG, and the browser shows it as
  `multipart/x-mixed-replace`. The SSH connection is multiplexed (`ControlMaster`) so there is no
  per-frame handshake.
- **Input injection** (`tablet-input.mjs`): builds raw 16-byte `input_event` structs and pipes them
  to the tablet's input devices over SSH — touch on `/dev/input/event2`, pen on
  `/dev/input/event1`. No tooling on the device.

## Requirements

**Tablet (reMarkable 2, firmware 3.x):** nothing to install. Just enable SSH access:
1. Find the root SSH password on the device: *Settings → General → Help → Copyrights and licenses*
   (it changes on every firmware update).
2. Connect over USB — the tablet is reachable at `10.11.99.1`.
3. *(Recommended)* install your public key so you don't need the password each time:
   ```sh
   ssh-copy-id root@10.11.99.1        # or append your key to /home/root/.ssh/authorized_keys
   ```

**Computer:** `node` (>=18), `ffmpeg`, and an OpenSSH client. No npm packages required — the server
uses only Node's built-in modules.

## Setup

Add a multiplexed SSH host so the stream stays fast (in `~/.ssh/config`):

```sshconfig
Host rm-stream
    HostName 10.11.99.1
    User root
    ControlMaster auto
    ControlPath ~/.ssh/cm/%r@%h:%p
    ControlPersist 300
    ServerAliveInterval 15
```

```sh
mkdir -p ~/.ssh/cm
```

## Run

```sh
PORT=8080 SSH_ALIAS=rm-stream node remote-stream.mjs
# then open http://localhost:8080
```

Wake the tablet first — in deep sleep its radio and USB network are off, so it is unreachable until
you tap the screen.

## Files

| File | Purpose |
|---|---|
| `remote-stream.mjs` | The realtime server: MJPEG stream + Navigate/Draw/Undo. **Start here.** |
| `screenshot.sh` | One-shot screenshot: `./screenshot.sh [host] [out.png]` |
| `tablet-input.mjs` | Touch + pen injection. CLI: `node tablet-input.mjs <host> tap\|swipe\|draw <coords…>` |
| `remote-server.mjs` | Simpler poll-based server (no ControlMaster needed); slower (~1.5 s/frame) |
| `parse-events.mjs` / `parse-pen.mjs` | Calibration helpers — parse captured input events to read a device's real coordinate ranges |

## Calibration (rM2 + firmware 3.x)

The coordinate mappings are baked in and verified for the reMarkable 2 on firmware 3.x:

- **Framebuffer:** `1872×1404` `gray16`, offset = *(map after `/dev/fb0`)* + 7. Found dynamically,
  so it adapts across units on the same firmware.
- **Touch** (`event2`): X `0..1403`, Y `0..1871` inverted, no axis swap (`CAL=0,0,1`).
- **Pen** (`event1`): X `0..20967`, Y `0..15725`, axes swapped + vertical inverted (`PEN_CAL=1,1,0`).

To recalibrate for other hardware, capture a real gesture and inspect it:

```sh
# on the tablet, capture ~15s of touch events while you swipe corner-to-corner:
ssh root@10.11.99.1 'cat /dev/input/event2 > /tmp/t.bin & sleep 15; kill $!'
scp root@10.11.99.1:/tmp/t.bin . && node parse-events.mjs t.bin
```

Then set the `CAL` / `PEN_CAL` env vars (`swapXY,invX,invY` as `0`/`1`) accordingly.

## Caveats

- **Works only while the tablet is awake and reachable.** Deep sleep turns off the radio and the USB
  network device.
- **~0.5 s latency** — the bottleneck is the tablet reading + gzipping the framebuffer on its ARM
  core (~0.35 s/frame, ~3 fps ceiling). Great for navigation, annotation, boxes, signatures; drawing
  is somewhat open-loop, so fine cursive is harder.
- **rM2 / firmware 3.x only.** Firmware 3.24+ changed the framebuffer format (BGRA32), and other
  models (rM1, Paper Pro) differ — the framebuffer and calibration constants would need adjusting.
- Note: the device reports its build as `4.0.x` in `/etc/os-release` (the Codex OS version), not the
  `3.11.x` marketing version — which is why auto-detecting screenshot tools misfire on it.

## License

MIT
