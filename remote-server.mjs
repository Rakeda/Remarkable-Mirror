#!/usr/bin/env node
/**
 * Local web remote-control for the reMarkable 2.
 *
 * Serves a page showing a live screenshot of the tablet; clicking the image
 * injects a touch at that spot, dragging injects a swipe. All over SSH — the
 * tablet needs no software. See screenshot.sh (framebuffer grab) and
 * tablet-input.mjs (touch injection) for the mechanics.
 *
 *   RM_HOST=10.11.99.1 PORT=880 node remote-server.mjs
 *   then open http://localhost:8080
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tap, swipe } from './tablet-input.mjs';

const BASE = dirname(fileURLToPath(import.meta.url));
const HOST = process.env.RM_HOST || '10.11.99.1';
const PORT = Number(process.env.PORT || 8080);
const SHOT = join(BASE, 'screenshot.sh');

// Run screenshot.sh into a unique temp file and return the PNG bytes.
let shotSeq = 0;
function grab() {
  const out = join(BASE, `.shot-${process.pid}-${shotSeq++ % 3}.png`);
  return new Promise((resolve, reject) => {
    const p = spawn('bash', [SHOT, HOST, out], { stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('error', reject);
    p.on('close', (code) => code === 0
      ? readFile(out).then((b) => { unlink(out).catch(() => {}); resolve(b); }, reject)
      : reject(new Error(`screenshot exit ${code}`)));
  });
}

const PAGE = `<!doctype html><html><head><meta charset=utf8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>reMarkable remote</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;background:#111;color:#ccc;font:14px system-ui;display:flex;flex-direction:column;height:100vh}
  header{padding:6px 10px;display:flex;gap:12px;align-items:center;background:#1b1b1b;border-bottom:1px solid #333}
  header b{color:#fff}
  #wrap{flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:8px}
  #screen{max-width:100%;max-height:100%;background:#fff;cursor:crosshair;
          box-shadow:0 0 0 1px #333;touch-action:none;-webkit-user-select:none;user-select:none}
  button{background:#2a2a2a;color:#ddd;border:1px solid #444;border-radius:5px;padding:4px 10px;cursor:pointer}
  button:hover{background:#333}
  label{display:flex;gap:5px;align-items:center}
  #status{margin-left:auto;color:#888;font-variant-numeric:tabular-nums}
</style></head><body>
<header>
  <b>reMarkable</b> <span>${HOST}</span>
  <button id=refresh>↻ refresh</button>
  <label><input type=checkbox id=live checked> live</label>
  <label>every <input id=iv type=number value=2 min=1 max=30 style="width:3em"> s</label>
  <span id=status>ready</span>
</header>
<div id=wrap><img id=screen alt="tablet screen" draggable=false></div>
<script>
const img=document.getElementById('screen'), status=document.getElementById('status');
const live=document.getElementById('live'), iv=document.getElementById('iv');
let busy=false;
function refresh(){
  const t=Date.now();
  const n=new Image();
  n.onload=()=>{img.src=n.src; status.textContent='updated '+new Date().toLocaleTimeString();};
  n.onerror=()=>{status.textContent='screenshot failed';};
  n.src='/screen.png?'+t;
}
document.getElementById('refresh').onclick=refresh;

// map a mouse/touch point on the <img> to fractional coords [0,1]
function frac(ev){
  const r=img.getBoundingClientRect();
  const cx=(ev.clientX??ev.touches?.[0]?.clientX)-r.left;
  const cy=(ev.clientY??ev.touches?.[0]?.clientY)-r.top;
  return [Math.min(1,Math.max(0,cx/r.width)), Math.min(1,Math.max(0,cy/r.height))];
}
async function send(url){
  busy=true; status.textContent='…';
  try{await fetch(url); setTimeout(refresh,350);}catch(e){status.textContent='err';}
  busy=false;
}
// click = tap; press-drag-release = swipe
let down=null;
img.addEventListener('pointerdown',e=>{down=frac(e); e.preventDefault();});
img.addEventListener('pointerup',e=>{
  if(!down) return;
  const up=frac(e);
  const dist=Math.hypot(up[0]-down[0],up[1]-down[1]);
  if(dist<0.02) send('/tap?x='+down[0].toFixed(4)+'&y='+down[1].toFixed(4)+'&_stamp='+Date.now());
  else send('/swipe?x1='+down[0].toFixed(4)+'&y1='+down[1].toFixed(4)+'&x2='+up[0].toFixed(4)+'&y2='+up[1].toFixed(4)+'&_stamp='+Date.now());
  down=null;
});
let timer=null;
function schedule(){ if(timer)clearInterval(timer); timer=setInterval(()=>{if(live.checked&&!busy)refresh();}, iv.value*1000); }
iv.onchange=schedule; live.onchange=schedule; schedule();
refresh();
</script></body></html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    } else if (url.pathname === '/screen.png') {
      const png = await grab();
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(png);
    } else if (url.pathname === '/tap') {
      const t = await tap(HOST, Number(url.searchParams.get('x')), Number(url.searchParams.get('y')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, touch: t }));
    } else if (url.pathname === '/swipe') {
      const g = (k) => Number(url.searchParams.get(k));
      await swipe(HOST, g('x1'), g('y1'), g('x2'), g('y2'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } else {
      res.writeHead(404); res.end('not found');
    }
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('error: ' + e.message);
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`reMarkable remote on http://localhost:${PORT}  (tablet ${HOST})`));
