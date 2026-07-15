#!/usr/bin/env node
// Parse raw input_event bytes from the Wacom digitizer (event1) and summarize
// ABS_X/ABS_Y/ABS_PRESSURE ranges + orientation, for pen calibration.
import { readFileSync } from 'node:fs';
const buf = readFileSync(process.argv[2] || 0);
const EV_ABS = 3;
const ABS_X = 0x00, ABS_Y = 0x01, ABS_PRESSURE = 0x18, ABS_DISTANCE = 0x19;
const xs = [], ys = [], ps = [];
const types = new Set();
for (let o = 0; o + 16 <= buf.length; o += 16) {
  const type = buf.readUInt16LE(o + 8), code = buf.readUInt16LE(o + 10), value = buf.readInt32LE(o + 12);
  types.add(`${type}/${code}`);
  if (type === EV_ABS && code === ABS_X) xs.push(value);
  if (type === EV_ABS && code === ABS_Y) ys.push(value);
  if (type === EV_ABS && code === ABS_PRESSURE) ps.push(value);
}
const rng = (a) => a.length ? `${Math.min(...a)}..${Math.max(...a)} (n=${a.length})` : 'none';
console.log(`ABS_X: ${rng(xs)}`);
console.log(`ABS_Y: ${rng(ys)}`);
console.log(`ABS_PRESSURE: ${rng(ps)}`);
console.log(`X path: first ${xs.slice(0,3).join(',')} -> last ${xs.slice(-3).join(',')}`);
console.log(`Y path: first ${ys.slice(0,3).join(',')} -> last ${ys.slice(-3).join(',')}`);
console.log(`type/code seen: ${[...types].sort().join(' ')}`);
