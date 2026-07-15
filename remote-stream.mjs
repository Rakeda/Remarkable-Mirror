#!/usr/bin/env node
/**
 * Realtime web remote-control for the reMarkable 2 (~0.5s latency, no tablet install).
 *
 * Pipeline, all over ONE multiplexed SSH connection (see `Host rm-stream` in
 * ~/.ssh/config — ControlMaster keeps it warm):
 *
 *   tablet:  loop { dd framebuffer from /proc/xochitl/mem | gzip -1 }  (~0.35s/frame)
 *            emits each frame as 8 hex length chars + gzip bytes
 *   here:    de-frame -> gunzip -> ONE persistent ffmpeg (raw gray16 -> mjpeg)
 *            -> fan out to browsers as multipart/x-mixed-replace (native MJPEG)
 *
 * Because capture (tablet), decode (ffmpeg) and render (browser) overlap, the
 * felt latency is ~one tablet frame (~0.5s) and it updates continuously.
 * Clicks/drags inject touch via tablet-input.mjs over the same connection.
 *
 *   PORT=8080 SSH_ALIAS=rm-stream node remote-stream.mjs   ->  http://localhost:8080
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { tap, swipe, penStroke } from './tablet-input.mjs';

const PORT = Number(process.env.PORT || 8080);
const ALIAS = process.env.SSH_ALIAS || 'rm-stream';   // host alias w/ ControlMaster
const W = 1872, H = 1404, RAW = W * H * 2;             // landscape gray16 frame
const BASE = dirname(fileURLToPath(import.meta.url));

// ---- persistent ffmpeg: concatenated raw gray16 frames in -> JPEG frames out ----
let ffmpeg;
function startFfmpeg() {
  ffmpeg = spawn('ffmpeg', [
    '-loglevel', 'error',
    '-f', 'rawvideo', '-pixel_format', 'gray16', '-video_size', `${W}x${H}`, '-i', 'pipe:0',
    '-vf', 'transpose=3,curves=all=0.045/0 0.06/1',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  ffmpeg.on('close', () => { console.error('ffmpeg exited, restarting'); setTimeout(startFfmpeg, 500); });
  parseJpegStream(ffmpeg.stdout);
}

// Split ffmpeg's mjpeg stdout into individual JPEGs (FFD8 ... FFD9) and publish.
function parseJpegStream(stream) {
  let buf = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const start = buf.indexOf('ffd8', 0, 'hex');
      if (start < 0) { if (buf.length > RAW) buf = Buffer.alloc(0); break; }
      const end = buf.indexOf('ffd9', start + 2, 'hex');
      if (end < 0) { if (start > 0) buf = buf.subarray(start); break; }
      publishFrame(buf.subarray(start, end + 2));
      buf = buf.subarray(end + 2);
    }
  });
}

let latestJpeg = null, frameCount = 0;
const clients = new Set();
function publishFrame(jpeg) {
  latestJpeg = jpeg; frameCount++;
  const head = Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
  for (const res of clients) {
    if (res.writableLength > 2_000_000) continue;   // drop frames for a stalled client
    res.write(head); res.write(jpeg); res.write('\r\n');
  }
}

// ---- persistent tablet capture loop over the multiplexed SSH connection ----
const REMOTE_LOOP = `
PID=$(pidof xochitl) || exit 1
A=$(grep -C1 /dev/fb0 /proc/$PID/maps | tail -n1 | sed 's/-.*//')
S=$((0x$A + 7))
while :; do
  { dd bs=1 skip=$S count=0 && dd bs=${RAW} count=1; } < /proc/$PID/mem 2>/dev/null | gzip -1 > /dev/shm/rmf.gz || exit 0
  printf '%08x' "$(wc -c < /dev/shm/rmf.gz)"
  cat /dev/shm/rmf.gz
done`;

let capturer;
function startCapturer() {
  capturer = spawn('ssh', ['-o', 'BatchMode=yes', ALIAS, REMOTE_LOOP], { stdio: ['ignore', 'pipe', 'inherit'] });
  deframe(capturer.stdout);
  capturer.on('close', () => { console.error('capturer exited, restarting'); setTimeout(startCapturer, 1000); });
}

// Read [8 hex length][gzip payload] frames, gunzip, and feed raw to ffmpeg.
import { gunzip } from 'node:zlib';
function deframe(stream) {
  let buf = Buffer.alloc(0), need = -1;   // need<0 => reading 8-char header
  stream.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (need < 0) {
        if (buf.length < 8) break;
        need = parseInt(buf.subarray(0, 8).toString('ascii'), 16);
        buf = buf.subarray(8);
        if (!(need > 0 && need < RAW)) { need = -1; buf = Buffer.alloc(0); break; } // resync on garbage
      }
      if (buf.length < need) break;
      const payload = buf.subarray(0, need);
      buf = buf.subarray(need); need = -1;
      gunzip(payload, (err, raw) => {
        if (!err && raw.length === RAW && ffmpeg?.stdin.writable) ffmpeg.stdin.write(raw);
      });
    }
  });
}

// ---------------------------------- web ----------------------------------
const PAGE = `<!doctype html><html><head><meta charset=utf8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>reMarkable live</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;background:#111;color:#ccc;font:14px system-ui;display:flex;flex-direction:column;height:100vh}
  header{padding:6px 10px;display:flex;gap:12px;align-items:center;background:#1b1b1b;border-bottom:1px solid #333}
  header b{color:#fff}
  #wrap{flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:8px}
  #screen{max-width:100%;max-height:100%;background:#fff;cursor:crosshair;
          box-shadow:0 0 0 1px #333;touch-action:none;-webkit-user-select:none;user-select:none}
  #status{margin-left:auto;color:#888;font-variant-numeric:tabular-nums}
  .fps{color:#5c8}
  .seg{display:flex;border:1px solid #444;border-radius:6px;overflow:hidden}
  .seg button{border:0;border-radius:0;background:#222;padding:5px 12px}
  .seg button.on{background:#3a6df0;color:#fff}
  #screen.draw{cursor:cell}
</style></head><body>
<header>
  <b>reMarkable</b>
  <span class=seg><button id=mNav class=on>✋ Navigate</button><button id=mDraw>✎ Draw</button></span>
  <button id=undo title="undo on tablet">↩ undo</button>
  <span id=status>connecting…</span>
</header>
<div id=wrap><img id=screen alt="tablet screen" draggable=false src="/stream.mjpg"></div>
<script>
const img=document.getElementById('screen'), status=document.getElementById('status');
const mNav=document.getElementById('mNav'), mDraw=document.getElementById('mDraw');
let mode='nav';
function setMode(m){ mode=m; mNav.classList.toggle('on',m==='nav'); mDraw.classList.toggle('on',m==='draw'); img.classList.toggle('draw',m==='draw'); }
mNav.onclick=()=>setMode('nav'); mDraw.onclick=()=>setMode('draw');
document.getElementById('undo').onclick=()=>fetch('/tap?x=0.93&y=0.36');
setInterval(async()=>{ try{const r=await(await fetch('/stat')).json(); status.innerHTML='server frame '+r.frames+' · <span class=fps>'+r.fps+' fps</span>'; }catch{} },1000);

function frac(ev){
  const r=img.getBoundingClientRect();
  return [Math.min(1,Math.max(0,(ev.clientX-r.left)/r.width)), Math.min(1,Math.max(0,(ev.clientY-r.top)/r.height))];
}
let down=null, path=null, lastT=0;
img.addEventListener('pointerdown',e=>{
  e.preventDefault(); img.setPointerCapture(e.pointerId);
  if(mode==='draw'){ path=[frac(e)]; } else { down=frac(e); }
});
img.addEventListener('pointermove',e=>{
  if(mode!=='draw'||!path) return;
  const now=performance.now(); if(now-lastT<20) return; lastT=now;   // ~50 pts/s max
  const p=frac(e), last=path[path.length-1];
  if(Math.hypot(p[0]-last[0],p[1]-last[1])>0.003) path.push(p);
});
img.addEventListener('pointerup',e=>{
  if(mode==='draw'){
    if(path){ if(path.length===1) path.push([path[0][0]+0.001,path[0][1]+0.001]);
      fetch('/draw',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({points:path})}); path=null; }
    return;
  }
  if(!down)return; const up=frac(e);
  const dist=Math.hypot(up[0]-down[0],up[1]-down[1]);
  if(dist<0.02) fetch('/tap?x='+down[0].toFixed(4)+'&y='+down[1].toFixed(4));
  else fetch('/swipe?x1='+down[0].toFixed(4)+'&y1='+down[1].toFixed(4)+'&x2='+up[0].toFixed(4)+'&y2='+up[1].toFixed(4));
  down=null;
});
</script></body></html>`;

// fps tracking
let lastCount = 0, fps = 0;
setInterval(() => { fps = frameCount - lastCount; lastCount = frameCount; }, 1000);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE);
    } else if (url.pathname === '/stream.mjpg') {
      res.writeHead(200, {
        'content-type': 'multipart/x-mixed-replace; boundary=frame',
        'cache-control': 'no-store', connection: 'close',
      });
      clients.add(res);
      if (latestJpeg) publishFrameTo(res, latestJpeg);
      req.on('close', () => clients.delete(res));
    } else if (url.pathname === '/stat') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ frames: frameCount, fps, clients: clients.size }));
    } else if (url.pathname === '/tap') {
      const t = await tap(ALIAS, Number(url.searchParams.get('x')), Number(url.searchParams.get('y')));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, touch: t }));
    } else if (url.pathname === '/swipe') {
      const g = (k) => Number(url.searchParams.get(k));
      await swipe(ALIAS, g('x1'), g('y1'), g('x2'), g('y2'));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
    } else if (url.pathname === '/draw' && req.method === 'POST') {
      const body = await readBody(req);
      const points = JSON.parse(body).points;   // [[fx,fy],...]
      await penStroke(ALIAS, points);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, n: points.length }));
    } else { res.writeHead(404); res.end('not found'); }
  } catch (e) { res.writeHead(500); res.end('error: ' + e.message); }
});
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(b)); req.on('error', reject);
  });
}
function publishFrameTo(res, jpeg) {
  res.write(Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`));
  res.write(jpeg); res.write('\r\n');
}

startFfmpeg();
startCapturer();
server.listen(PORT, '127.0.0.1', () => console.log(`reMarkable LIVE on http://localhost:${PORT}  (via ${ALIAS})`));
