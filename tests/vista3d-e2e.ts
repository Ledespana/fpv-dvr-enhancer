/* EXPERIMENTO: capturas del minimapa y de la vista 3D con puntos de interés, con un DVR real con GPS.
   Sin red: OpenStreetMap se simula y el relieve es inventado (colinas), así que la posición del vuelo no sale del equipo.

   deno run -A tests/vista3d-e2e.ts        (usa tests/tmp/poi.mp4; OUT=prefijo, FR=fracciones, NOPOI=1)
   Capturas: tests/tmp/<OUT>-{chase,high,top,mini}-<fr>.png */
const ROOT = new URL('..', import.meta.url).pathname;
const TMP = ROOT + 'tests/tmp/';
const CHROME = Deno.env.get('CHROME') ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let failures = 0;
function check(name: string, ok: boolean, detail = '') { console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`); if (!ok) failures++; }
/* ---------- Servidor estático de la app ---------- */
const MIME: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', mp4: 'video/mp4', avi: 'video/x-msvideo' };
let port = 0;
const stopServer = new AbortController();
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, signal: stopServer.signal, onListen: a => { port = a.port; } }, async req => {
  const path = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
  if (path.includes('..')) return new Response('no', { status: 400 });
  try {
    const data = await Deno.readFile(ROOT + path);
    return new Response(data, { headers: { 'content-type': MIME[path.split('.').pop()!] ?? 'application/octet-stream', 'cache-control': 'no-store' } });
  } catch { return new Response('404', { status: 404 }); }
});

/* ---------- Chrome sin ventana + protocolo DevTools ---------- */
const profile = await Deno.makeTempDir();
const debugPort = 9333 + Math.floor(Math.random() * 500);
const chrome = new Deno.Command(CHROME, {
  args: ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', 'about:blank'],
  stdout: 'null', stderr: 'null',
}).spawn();

async function cdpTarget(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const page = (await r.json()).find((t: { type: string }) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* aún arrancando */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Chrome no responde');
}
const ws = new WebSocket(await cdpTarget());
await new Promise(r => ws.onopen = r);
let msgId = 0;
const pending = new Map<number, (v: any) => void>();
const exceptions: string[] = [];
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') exceptions.push(m.params.args.map((a: any) => a.value ?? a.description).join(' '));
};
function send(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise(r => pending.set(id, r));
}
async function evaluate<T = unknown>(expression: string): Promise<T> {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'error');
  return r.result?.result?.value as T;
}
async function waitFor(expression: string, timeoutS: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutS * 1000) {
    if (await evaluate<boolean>(`!!(${expression})`).catch(() => false)) return true;
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}


const MOCK = `(() => {
  const bloquear = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', { configurable: true, get() { return bloquear.get.call(this); },
    set(v) { const m = String(v).includes('terrarium/') ? [0, ...String(v).split('terrarium/')[1].split('.')[0].split('/')] : null; if (m) { bloquear.set.call(this, window.__fakeDem(+m[1], +m[2], +m[3])); return; } bloquear.set.call(this, v); } });
  // relieve inventado (colinas) en formato Terrarium: la ubicación real no sale del equipo
  window.__fakeDem = (z, X, Y) => {
    const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d'), im = g.createImageData(256, 256), d = im.data;
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
      const gx = (X * 256 + i) / 256 * 600, gy = (Y * 256 + j) / 256 * 600;   // metros aprox. a z15 (~600 m/tesela)
      const h = 900 + 140 * Math.sin(gx / 420) * Math.cos(gy / 380) + 70 * Math.sin(gx / 150 + gy / 190) + 25 * Math.sin(gx / 47 - gy / 61);
      const v = h + 32768, k = (j * 256 + i) * 4; d[k] = Math.floor(v / 256); d[k + 1] = Math.floor(v) % 256; d[k + 2] = Math.floor((v % 1) * 256); d[k + 3] = 255;
    }
    g.putImageData(im, 0, 0); return c.toDataURL();
  };
  const realFetch = window.fetch;
  window.fetch = (u, i) => { if (/openstreetmap|overpass/.test(String(u))) return Promise.reject(new Error('red bloqueada en la prueba')); return realFetch(u, i); };
  window.__poiMock = async (url) => {
    if (window.__poiFail) throw new Error('sin red');
    const m = __app.mapa, z = m.z, f = m.flights[0];
    const ll = (x, y) => { const lng = (x / 256 + m.X0) / 2 ** z * 360 - 180, n = Math.PI - 2 * Math.PI * (y / 256 + m.Y0) / 2 ** z; return { lat: Math.atan(Math.sinh(n)) * 180 / Math.PI, lon: lng }; };
    if (/elevation-tiles/.test(url)) return true;   // comprobación de conexión
    window.__poiCalls = (window.__poiCalls || 0) + 1;
    const px = 1 / m.mPerPx, at = (fr, dx, dy) => { const i = Math.floor(f.X.length * fr); return ll(f.X[i] + dx * px, f.Y[i] + dy * px); };
    const node = (id, tags, c) => ({ type: 'node', id, lat: c.lat, lon: c.lon, tags });
    const els = [
      node(1, { name: 'Torre de prueba', man_made: 'tower' }, at(0.25, 120, -60)),
      node(2, { name: 'Ermita de prueba', amenity: 'place_of_worship' }, at(0.45, -200, 90)),
      node(3, { name: 'Pico de prueba', natural: 'peak', ele: '820' }, at(0.6, 900, -700)),
      node(4, { name: 'Mirador de prueba', tourism: 'viewpoint' }, at(0.7, 60, 40)),
      node(5, { name: 'Pueblo de prueba', place: 'village' }, at(0.15, -800, -400)),
    ];
    els.push(node(9, { name: 'Lago local', 'name:en': 'English Lake', natural: 'water' }, at(0.6, 200, 0)));
    return { elements: els };
  };
})();`;


const OUT = Deno.env.get('OUT') || 'v3d';
const FR = (Deno.env.get('FR') || '0.3,0.62').split(',').map(Number);
try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK });
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?src=tests/tmp/poi.mp4` });
  check('ruta GPS encontrada', await waitFor(`window.__app && __app.mapa.status === 'found'`, 300));
  check('relieve (inventado) cargado', await waitFor(`__app.mapa.elev && __app.mapa.tiles3d`, 60));
  await evaluate(`document.querySelector('[data-tab="pilot"]').click()`);
  await new Promise(r => setTimeout(r, 500));
  if (!Deno.env.get('NOPOI')) {
    await evaluate(`(() => { const c = document.querySelector('#poiOn'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
    check('puntos activados', await waitFor(`__poi.poi.on && __poi.poi.items.length`, 20));
  }
  await evaluate(`(() => { const c = document.querySelector('#on3d'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
  check('vuelo 3D activado', await waitFor(`__app.state.b.virtual === '3d'`, 60));
  await evaluate(`__app.video.pause()`);
  const f = JSON.parse(await evaluate<string>(`JSON.stringify([__app.mapa.flights[0].t0, __app.mapa.flights[0].t1])`));
  const t3 = Date.now();
  for (const fr of FR) {
    const t = f[0] + (f[1] - f[0]) * fr;
    for (const cam of ['chase', 'high', 'top']) {
      const url = await evaluate<string>(`(async () => { const m = await import('./js/mapa3d.js'); await m.init3D(); m.setCam3D('${cam}'); const c = m.render3DAt(${t}); return c ? c.toDataURL('image/png') : ''; })()`);
      if (!url) { check(`3D ${cam} t=${t.toFixed(1)}`, false); continue; }
      await Deno.writeFile(TMP + `${OUT}-${cam}-${Math.round(fr * 100)}.png`, Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0)));
    }
    const mini = await evaluate<string>(`(async () => { const m = await import('./js/mapa.js'); const c = m.drawGraphic('mini', ${t}, 600, 600, true); return c ? c.toDataURL('image/png') : ''; })()`);
    if (mini) await Deno.writeFile(TMP + `${OUT}-mini-${Math.round(fr * 100)}.png`, Uint8Array.from(atob(mini.split(',')[1]), c => c.charCodeAt(0)));
  }
  // coste: 30 fotogramas de la vista 3D
  const ms = await evaluate<number>(`(async () => { const m = await import('./js/mapa3d.js'); m.setCam3D('chase'); const a = performance.now(); for (let i = 0; i < 30; i++) m.render3DAt(${f[0]} + (${f[1]} - ${f[0]}) * (0.3 + i / 300)); return (performance.now() - a) / 30; })()`);
  console.log(`   3D: ${ms.toFixed(1)} ms/fotograma (headless, sin GPU)`);
  check('sin excepciones', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
} finally {
  try { ws.close(); } catch { /* nada */ }
  chrome.kill(); stopServer.abort(); await server.finished.catch(() => {});
  await chrome.status.catch(() => {});
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
Deno.exit(failures ? 1 : 0);
