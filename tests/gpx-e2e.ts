/* Ruta GPX de punta a punta, en Chrome sin ventana:

   deno run -A tests/gpx-e2e.ts DVR.avi                  DVR con Plus Code en el OSD: el GPX se fabrica con su ruta
   deno run -A tests/gpx-e2e.ts VIDEO GPX DESFASE         un vídeo y su GPX de verdad, con el desfase real (s)
                                                         (tiempo del GPX = tiempo del vídeo + DESFASE)

   1. Se abre el DVR (por el selector de archivos) y la app lee su ruta del OSD.
   2. Un GPX sin hora: aviso y nada cambia.
   3. Un GPX hecho con esa misma ruta (1 Hz, ~2,5 m de ruido, empieza 60 s antes: desfase conocido) por el botón
      «Cargar ruta GPX…»: manda sobre la del OSD, se coloca sola (±4 s) y aparece la barra GPS.
   4. Exportación de 2 s con el minimapa.
   5. «Quitar la ruta GPX»: vuelve la ruta del OSD (o «no encontrada», si el OSD no la tenía).
   Con un GPX de verdad: el vídeo se abre tal cual y el GPX es el suyo.
   Requisitos: Google Chrome y ffmpeg en el PATH. */
import { createOsdReader, OSD_W, OSD_H } from '../js/mapa-osd.js';

const ROOT = new URL('..', import.meta.url).pathname;
const TMP = ROOT + 'tests/tmp/';
const CHROME = Deno.env.get('CHROME') ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const AVI = Deno.args[0], REAL = Deno.args.length >= 3;
if (!AVI) { console.log('Uso: deno run -A tests/gpx-e2e.ts DVR.avi  |  VIDEO GPX DESFASE'); Deno.exit(2); }

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}
async function run(cmd: string, args: string[]) {
  const out = await new Deno.Command(cmd, { args, stdout: 'null', stderr: 'piped' }).output();
  if (!out.success) throw new Error(`${cmd} falló: ${new TextDecoder().decode(out.stderr).slice(-400)}`);
}

await Deno.mkdir(TMP, { recursive: true });
let VIDEO = TMP + 'gpx-e2e.mp4', GPX = TMP + 'vuelo.gpx', OFF = 0, SEC = 60;
if (REAL) { VIDEO = Deno.args[0]; GPX = Deno.args[1]; OFF = +Deno.args[2]; }
else {
// el AVI se pasa a MP4 antes (en Chrome sin ventana no hay codificador para convertirlo)
await run('ffmpeg', ['-y', '-v', 'error', '-i', AVI, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', TMP + 'gpx-e2e.mp4']);

/* ---------- el GPX: la ruta del OSD (leída aquí con el mismo lector) con un desfase conocido ---------- */
const reader = createOsdReader('analog');
{
  const p = new Deno.Command('ffmpeg', { args: ['-v', 'quiet', '-i', TMP + 'gpx-e2e.mp4', '-vf', `fps=5,scale=${OSD_W}:${OSD_H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], stdout: 'piped' }).spawn();
  const FS = OSD_W * OSD_H; let buf = new Uint8Array(0), n = 0;
  for await (const chunk of p.stdout) {
    const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb;
    while (buf.length >= FS) { reader.push(buf.slice(0, FS), n / 5); n++; buf = buf.slice(FS); }
  }
  await p.status;
}
const osd = reader.finish();
if (!osd) { console.log('El DVR no tiene Plus Code en el OSD'); Deno.exit(2); }
const pts = osd.flights.flatMap((f: any) => f.points).sort((a: any, b: any) => a.t - b.t);
const t0 = pts[0].t, t1 = pts[pts.length - 1].t, PRE = 60;
OFF = PRE - t0; SEC = Math.round(t0 + 30);   // tiempo del GPX = tiempo del vídeo + OFF
let rnd = 777;
const rand = () => (rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648;
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const at = (t: number) => { let j = 0; while (j < pts.length - 2 && pts[j + 1].t < t) j++; const a = pts[j], b = pts[j + 1] || a, u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0; return [a.lat + (b.lat - a.lat) * u, a.lng + (b.lng - a.lng) * u]; };
const ky = 110540, kx = 111320 * Math.cos(pts[0].lat * Math.PI / 180), START = Date.UTC(2026, 10, 30, 10, 0, 0);
let xml = '<?xml version="1.0"?>\n<gpx version="1.1" creator="prueba"><trk><trkseg>\n';
for (let T = 0; T <= PRE + (t1 - t0) + 30; T++) {
  const [lat, lng] = at(Math.min(t1, Math.max(t0, T - OFF)));
  xml += `<trkpt lat="${(lat + gauss() * 2.5 / ky).toFixed(7)}" lon="${(lng + gauss() * 2.5 / kx).toFixed(7)}"><ele>${(120 + gauss()).toFixed(1)}</ele><time>${new Date(START + T * 1000).toISOString()}</time></trkpt>\n`;
}
await Deno.writeTextFile(TMP + 'vuelo.gpx', xml + '</trkseg></trk></gpx>\n');
}
await Deno.writeTextFile(TMP + 'sin-hora.gpx', `<gpx><trk><trkseg>${Array.from({ length: 30 }, (_, i) => `<trkpt lat="36.${i}" lon="-4.${i}"/>`).join('')}</trkseg></trk></gpx>`);

/* ---------- servidor y Chrome sin ventana ---------- */
const MIME: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' };
let port = 0;
const stopServer = new AbortController();
Deno.serve({ hostname: '127.0.0.1', port: 0, signal: stopServer.signal, onListen: a => { port = a.port; } }, async req => {
  const path = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
  if (path.includes('..')) return new Response('no', { status: 400 });
  try { return new Response(await Deno.readFile(ROOT + path), { headers: { 'content-type': MIME[path.split('.').pop()!] ?? 'application/octet-stream', 'cache-control': 'no-store' } }); }
  catch { return new Response('404', { status: 404 }); }
});
const profile = await Deno.makeTempDir();
const debugPort = 9333 + Math.floor(Math.random() * 500);
const chrome = new Deno.Command(CHROME, { args: ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], stdout: 'null', stderr: 'null' }).spawn();
async function cdpTarget(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try { const page = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t: { type: string }) => t.type === 'page'); if (page) return page.webSocketDebuggerUrl; } catch { /* arrancando */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Chrome no responde');
}
const ws = new WebSocket(await cdpTarget());
await new Promise(r => ws.onopen = r);
let msgId = 0;
const pending = new Map<number, (v: any) => void>();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); } };
function send(method: string, params: Record<string, unknown> = {}): Promise<any> { const id = ++msgId; ws.send(JSON.stringify({ id, method, params })); return new Promise(r => pending.set(id, r)); }
async function evaluate<T = unknown>(expression: string): Promise<T> {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'error');
  return r.result?.result?.value as T;
}
async function waitFor(expression: string, timeoutS: number): Promise<boolean> {
  const t = Date.now();
  while (Date.now() - t < timeoutS * 1000) { if (await evaluate<boolean>(`!!(${expression})`).catch(() => false)) return true; await new Promise(r => setTimeout(r, 250)); }
  return false;
}
async function setFile(selector: string, path: string) {
  const doc = await send('DOM.getDocument', {});
  const q = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector });
  await send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: [path] });
}
const toasts = () => evaluate<string>(`document.querySelector('#toasts').textContent`);

try {
  await send('Runtime.enable'); await send('Page.enable'); await send('DOM.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?app&lang=es` });
  await waitFor(`window.__app && document.querySelector('#fileInput')`, 60);
  await setFile('#fileInput', VIDEO);
  // con un GPX de verdad, el OSD puede no tener la posición (lo normal): basta con que termine de buscarla
  const found = await waitFor(REAL ? `window.__app && __app.state.vw && (__app.mapa.status === 'none' || (__app.mapa.status === 'found' && __app.mapa.tiles))`
    : `window.__app && __app.mapa.status === 'found' && __app.mapa.tiles`, 900);
  const osdStatus = await evaluate<string>(`__app.mapa.status`);
  check(REAL ? '1. Vídeo abierto y GPS del OSD buscado' : '1. Ruta del OSD leída', found, osdStatus + ' · ' + await evaluate<number>(`(__app.mapa.flights || []).length`) + ' vuelos');
  await evaluate(`document.querySelector('[data-tab="pilot"]').click()`); await new Promise(r => setTimeout(r, 400));
  check('Tarjeta «Ruta GPX» visible', await evaluate<boolean>(`!document.querySelector('#gpxSec').classList.contains('hidden') && !document.querySelector('#gpxBtn').classList.contains('hidden')`));

  await setFile('#gpxInput', TMP + 'sin-hora.gpx');
  const warned = await waitFor(`/no llevan la hora/.test(document.querySelector('#toasts').textContent)`, 10);
  check('2. GPX sin hora: aviso y nada cambia', warned && await evaluate<boolean>(`!__app.state.tele.file && !__app.mapa.gpx && __app.mapa.status === '${osdStatus}'`), await toasts());

  await evaluate(`(window.__osdRes = __app.mapa.res, true)`);
  await setFile('#gpxInput', GPX);
  const syncing = await waitFor(`__app.state.tele.kind === 'gpx' && __app.state.tele.status === 'syncing'`, 10);
  const ready = await waitFor(`__app.state.tele.status === 'ready' && __app.mapa.gpx && __app.mapa.tiles`, 900);
  const st = await evaluate<any>(`({ off: __app.state.tele.off, conf: __app.state.tele.conf, status: document.querySelector('#gpxStatus').textContent, map: document.querySelector('#mapStatus').textContent,
    bar: !document.querySelector('#tlGRow').classList.contains('hidden'), label: document.querySelector('#tlGLabel').textContent, cam: document.querySelector('#camSec').classList.contains('hidden'),
    osdKept: !!window.__osdRes && __app.mapa.osdRes === window.__osdRes, alt: __app.mapa.flights.some(f => f.A) })`);
  check('3. GPX cargado: «colocándola…» y después lista', syncing && ready, st.status);
  check('   se coloca sola (±4 s)', Math.abs(st.off - OFF) < 4, `desfase ${st.off} s, real ${OFF.toFixed(1)} s, confianza ${st.conf.toFixed(2)}`);
  check('   manda sobre la del OSD (que se guarda)', /^Ruta GPX: /.test(st.map) && (osdStatus !== 'found' || st.osdKept), st.map);
  const gpxName = GPX.split('/').pop()!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  check('   barra GPS en la línea de tiempo', st.bar && new RegExp(`^GPS · ${gpxName} [+−]`).test(st.label), st.label);
  check('   altura del GPX (ele)', st.alt);
  check('   sin la tarjeta del vídeo de la cámara', st.cam);

  // 4. exportación de 2 s con el minimapa
  await evaluate(`(() => { const c = document.querySelector('#mapOn'); if (!c.checked) { c.checked = true; c.dispatchEvent(new Event('change')); } })()`);
  await new Promise(r => setTimeout(r, 500));
  await evaluate(`(() => { const s = __app.state; s.segs = [{ a: ${SEC}, b: ${SEC + 2} }]; s.seg = 0; s.tIn = ${SEC}; s.tOut = ${SEC + 2}; window.__noDownload = true; window.__lastExport = null; document.querySelector('#btnExport').click(); })()`);
  const exported = await waitFor(`window.__lastExport`, 180);
  check('4. Exportación con el minimapa de la ruta GPX', exported, exported ? `${(await evaluate<number>(`window.__lastExport.blob.size`) / 1e6).toFixed(1)} MB` : await evaluate<string>(`document.querySelector('#modal').textContent.slice(0, 300)`));
  if (exported && Deno.env.get('SAVE')) {   // SAVE=1: guarda la exportación y un fotograma (tests/tmp/gpx-frame.png)
    const b64 = await evaluate<string>(`(async () => { const b = new Uint8Array(await window.__lastExport.blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`);
    await Deno.writeFile(TMP + 'gpx-export.mp4', Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
    await run('ffmpeg', ['-y', '-v', 'error', '-ss', '1', '-i', TMP + 'gpx-export.mp4', '-frames:v', '1', TMP + 'gpx-frame.png']);
  }
  await evaluate(`(() => { const b = document.querySelector('#mCancel'); if (b && !document.querySelector('#modal').classList.contains('hidden')) b.click(); })()`);

  // 5. quitar
  await evaluate(`document.querySelector('[data-tab="pilot"]').click()`);
  await evaluate(`document.querySelector('#gpxOff').click()`);
  const back = await waitFor(`!__app.state.tele.file && !__app.mapa.gpx && __app.mapa.status === '${osdStatus}' && __app.mapa.res === window.__osdRes`, 10);
  check('5. Quitar: vuelve lo del OSD', back && await evaluate<boolean>(`(document.querySelector('#tlGRow').classList.contains('hidden') || /^GPS · OSD /.test(document.querySelector('#tlGLabel').textContent)) && !document.querySelector('#gpxBtn').classList.contains('hidden') && /^(Posición GPS encontrada|No se ha encontrado)/.test(document.querySelector('#mapStatus').textContent)`),
    await evaluate<string>(`document.querySelector('#mapStatus').textContent`));
  const errs = await evaluate<string>(`(window.__errs || []).join(' | ')`).catch(() => '');
  if (errs) console.log('errores en la página:', errs);
} catch (e) {
  check('prueba', false, String(e));
} finally {
  ws.close(); chrome.kill(); stopServer.abort();
  await chrome.status;
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
console.log(failures ? `\n${failures} fallos` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
