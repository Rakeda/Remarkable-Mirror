#!/usr/bin/env node
/**
 * Inject touch input into a reMarkable 2 over SSH.
 *
 * The tablet's touchscreen is /dev/input/event2 ("pt_mt", type-B multitouch).
 * We build raw `struct input_event` bytes on this side and pipe them to
 * `cat > /dev/input/event2` on the tablet — no tooling needed on the device.
 *
 * struct input_event on armv7l / kernel 5.4 is 16 bytes:
 *   tv_sec(4) tv_usec(4) type(u16) code(u16) value(s32)   (timestamp 0 = kernel fills it)
 *
 * Coordinates: callers pass fractions fx,fy in [0,1] of the PORTRAIT display
 * (0,0 = top-left, 1,1 = bottom-right). The panel is landscape+rotated, so we
 * map through a calibrated transform (see fracToTouch).
 */
import { spawn } from 'node:child_process';

const EV_SYN = 0, EV_KEY = 1, EV_ABS = 3;
const SYN_REPORT = 0;
const BTN_TOUCH = 0x14a;
const ABS_MT_SLOT = 0x2f, ABS_MT_TOUCH_MAJOR = 0x30, ABS_MT_POSITION_X = 0x35,
      ABS_MT_POSITION_Y = 0x36, ABS_MT_TRACKING_ID = 0x39, ABS_MT_PRESSURE = 0x3a;

// Panel ranges — VERIFIED by capturing real touches 2026-07-15: the rM2 pt_mt
// panel reports in full screen resolution, NOT the old rM1 767x1023.
// Corner-to-corner swipe read X 11..(~1403), Y (~1871)..980 with Y inverted.
const MT_X_MAX = 1403, MT_Y_MAX = 1871;

// Calibrated screen-fraction -> touch coords. rM2 panel is rotated: touch X runs
// along the screen's vertical axis, touch Y along the horizontal, both inverted.
// These four flags get tuned during calibration.
// Aspect check: touch 767/1023 == screen 1404/1872 == 0.75, so axes are NOT
// swapped (touch X↔screen width, touch Y↔screen height). Inversions via calibration.
// Override at runtime with CAL env, e.g. CAL=0,0,1  (swapXY,invX,invY as 0/1).
const calEnv = (process.env.CAL || '0,0,1').split(',').map((s) => s.trim() === '1');
export const CAL = { swapXY: calEnv[0], invX: calEnv[1], invY: calEnv[2] };

export function fracToTouch(fx, fy) {
  let u = fx, v = fy;                     // u along screen-width, v along screen-height
  let tx, ty;
  if (CAL.swapXY) { tx = v; ty = u; } else { tx = u; ty = v; }
  if (CAL.invX) tx = 1 - tx;
  if (CAL.invY) ty = 1 - ty;
  return [Math.round(tx * MT_X_MAX), Math.round(ty * MT_Y_MAX)];
}

// ---- Wacom pen (event1) — draws actual ink; touch (event2) only navigates ----
// rM2 digitizer: ABS_X 0..20967, ABS_Y 0..15725, PRESSURE 0..4095. Axes are
// SWAPPED vs the display (Wacom X ↔ screen height, Wacom Y ↔ screen width).
const WAC_X_MAX = 20967, WAC_Y_MAX = 15725, WAC_PRESSURE = 2400;
const ABS_X = 0x00, ABS_Y = 0x01, ABS_PRESSURE = 0x18, ABS_DISTANCE = 0x19;
const BTN_TOOL_PEN = 0x140;
// VERIFIED 2026-07-15 by drawing test strokes: swap axes, invert vertical, not horizontal.
const penEnv = (process.env.PEN_CAL || '1,1,0').split(',').map((s) => s.trim() === '1');
export const PEN_CAL = { swapXY: penEnv[0], invX: penEnv[1], invY: penEnv[2] };

export function fracToPen(fx, fy) {
  let tx, ty;
  if (PEN_CAL.swapXY) { tx = fy; ty = fx; } else { tx = fx; ty = fy; }
  if (PEN_CAL.invX) tx = 1 - tx;
  if (PEN_CAL.invY) ty = 1 - ty;
  return [Math.round(tx * WAC_X_MAX), Math.round(ty * WAC_Y_MAX)];
}

function ev(type, code, value) {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(type, 8);
  b.writeUInt16LE(code, 10);
  b.writeInt32LE(value | 0, 12);
  return b;
}

let trackingId = 100;

function downEvents(tx, ty) {
  return Buffer.concat([
    ev(EV_ABS, ABS_MT_SLOT, 0),
    ev(EV_ABS, ABS_MT_TRACKING_ID, ++trackingId),
    ev(EV_ABS, ABS_MT_POSITION_X, tx),
    ev(EV_ABS, ABS_MT_POSITION_Y, ty),
    ev(EV_ABS, ABS_MT_TOUCH_MAJOR, 8),
    ev(EV_ABS, ABS_MT_PRESSURE, 80),
    ev(EV_KEY, BTN_TOUCH, 1),
    ev(EV_SYN, SYN_REPORT, 0),
  ]);
}
function moveEvents(tx, ty) {
  return Buffer.concat([
    ev(EV_ABS, ABS_MT_SLOT, 0),
    ev(EV_ABS, ABS_MT_POSITION_X, tx),
    ev(EV_ABS, ABS_MT_POSITION_Y, ty),
    ev(EV_SYN, SYN_REPORT, 0),
  ]);
}
function upEvents() {
  return Buffer.concat([
    ev(EV_ABS, ABS_MT_SLOT, 0),
    ev(EV_ABS, ABS_MT_TRACKING_ID, -1),
    ev(EV_KEY, BTN_TOUCH, 0),
    ev(EV_SYN, SYN_REPORT, 0),
  ]);
}

// Open one ssh `cat` into an event node and feed it timed chunks.
function feed(host, chunks, device = '/dev/input/event2') {
  return new Promise((resolve, reject) => {
    const ssh = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
      `root@${host}`, `cat > ${device}`], { stdio: ['pipe', 'ignore', 'inherit'] });
    ssh.on('error', reject);
    ssh.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ssh exit ${code}`)));
    (async () => {
      for (const [buf, waitMs] of chunks) {
        ssh.stdin.write(buf);
        if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      }
      ssh.stdin.end();
    })();
  });
}

export async function tap(host, fx, fy, holdMs = 90) {
  const [tx, ty] = fracToTouch(fx, fy);
  await feed(host, [[downEvents(tx, ty), holdMs], [upEvents(), 0]]);
  return [tx, ty];
}

export async function swipe(host, fx1, fy1, fx2, fy2, steps = 12, stepMs = 16) {
  const [tx1, ty1] = fracToTouch(fx1, fy1);
  const [tx2, ty2] = fracToTouch(fx2, fy2);
  const chunks = [[downEvents(tx1, ty1), stepMs]];
  for (let i = 1; i <= steps; i++) {
    const tx = Math.round(tx1 + (tx2 - tx1) * i / steps);
    const ty = Math.round(ty1 + (ty2 - ty1) * i / steps);
    chunks.push([moveEvents(tx, ty), stepMs]);
  }
  chunks.push([upEvents(), 0]);
  await feed(host, chunks);
}

// Draw an ink stroke through a list of [fx,fy] points (fractions of the display).
// Pen protocol on event1: enter proximity + contact, stream points, then lift.
export async function penStroke(host, points, { pressure = WAC_PRESSURE, stepMs = 12 } = {}) {
  if (points.length < 1) return;
  const [x0, y0] = fracToPen(points[0][0], points[0][1]);
  const down = Buffer.concat([
    ev(EV_KEY, BTN_TOOL_PEN, 1),
    ev(EV_ABS, ABS_X, x0), ev(EV_ABS, ABS_Y, y0),
    ev(EV_ABS, ABS_DISTANCE, 0), ev(EV_ABS, ABS_PRESSURE, pressure),
    ev(EV_KEY, BTN_TOUCH, 1), ev(EV_SYN, SYN_REPORT, 0),
  ]);
  const chunks = [[down, stepMs]];
  for (let i = 1; i < points.length; i++) {
    const [wx, wy] = fracToPen(points[i][0], points[i][1]);
    chunks.push([Buffer.concat([
      ev(EV_ABS, ABS_X, wx), ev(EV_ABS, ABS_Y, wy),
      ev(EV_ABS, ABS_PRESSURE, pressure), ev(EV_SYN, SYN_REPORT, 0),
    ]), stepMs]);
  }
  chunks.push([Buffer.concat([
    ev(EV_ABS, ABS_PRESSURE, 0), ev(EV_KEY, BTN_TOUCH, 0),
    ev(EV_ABS, ABS_DISTANCE, 100), ev(EV_SYN, SYN_REPORT, 0),
    ev(EV_KEY, BTN_TOOL_PEN, 0), ev(EV_SYN, SYN_REPORT, 0),
  ]), 0]);
  await feed(host, chunks, '/dev/input/event1');
}

// straight line helper (n interpolated points)
function line(x1, y1, x2, y2, n = 16) {
  const pts = [];
  for (let i = 0; i <= n; i++) pts.push([x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n]);
  return pts;
}

// CLI: node tablet-input.mjs <host> tap <fx> <fy>
//      node tablet-input.mjs <host> swipe <fx1> <fy1> <fx2> <fy2>
if (import.meta.url === `file://${process.argv[1]}`) {
  const [host, cmd, ...a] = process.argv.slice(2);
  const n = a.map(Number);
  if (cmd === 'tap') tap(host, n[0], n[1]).then((t) => console.log('touch', t));
  else if (cmd === 'swipe') swipe(host, n[0], n[1], n[2], n[3]).then(() => console.log('swiped'));
  else if (cmd === 'draw') penStroke(host, line(n[0], n[1], n[2], n[3])).then(() => console.log('drew', fracToPen(n[0], n[1]), '->', fracToPen(n[2], n[3])));
  else { console.error('usage: tablet-input.mjs <host> tap fx fy | swipe fx1 fy1 fx2 fy2 | draw fx1 fy1 fx2 fy2'); process.exit(1); }
}
