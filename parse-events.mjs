#!/usr/bin/env node
// Parse raw input_event bytes (16-byte structs, armv7l) from stdin and summarize
// ABS_MT_POSITION_X/Y ranges + event types seen — for touchscreen calibration.
import { readFileSync } from 'node:fs';

const buf = readFileSync(process.argv[2] || 0);
const EV_ABS = 3, EV_KEY = 1, EV_SYN = 0;
const ABS_MT_POSITION_X = 0x35, ABS_MT_POSITION_Y = 0x36, ABS_MT_TRACKING_ID = 0x39;
const xs = [], ys = [];
const typesSeen = new Set();
let events = 0;
for (let o = 0; o + 16 <= buf.length; o += 16) {
  const type = buf.readUInt16LE(o + 8);
  const code = buf.readUInt16LE(o + 10);
  const value = buf.readInt32LE(o + 12);
  events++;
  typesSeen.add(`${type}/${code}`);
  if (type === EV_ABS && code === ABS_MT_POSITION_X) xs.push(value);
  if (type === EV_ABS && code === ABS_MT_POSITION_Y) ys.push(value);
}
const rng = (a) => a.length ? `${Math.min(...a)}..${Math.max(...a)} (n=${a.length})` : 'none';
console.log(`events: ${events}`);
console.log(`ABS_MT_POSITION_X: ${rng(xs)}`);
console.log(`ABS_MT_POSITION_Y: ${rng(ys)}`);
console.log(`first X samples: ${xs.slice(0, 5).join(',')}  last: ${xs.slice(-5).join(',')}`);
console.log(`first Y samples: ${ys.slice(0, 5).join(',')}  last: ${ys.slice(-5).join(',')}`);
console.log(`type/code pairs seen: ${[...typesSeen].sort().join(' ')}`);
