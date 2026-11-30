/* EXPERIMENTO: puntos de interés con un DVR real con GPS (sin red: OpenStreetMap y el relieve se simulan/bloquean,
   así que la posición del vuelo no sale del equipo).

   deno run -A tests/poi-e2e.ts            (usa tests/tmp/poi.mp4)

   1. Sin conexión: al activar, avisa y no se activa.
   2. Con «conexión» simulada: puntos y zonas alrededor de la ruta; capturas en tests/tmp/poi-*.png. */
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


// Respuestas falsas de OpenStreetMap, hechas alrededor de la ruta leída (en la página)
const MOCK = `(() => {
  const bloquear = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', { configurable: true, get() { return bloquear.get.call(this); },
    set(v) { if (/amazonaws/.test(v)) { setTimeout(() => this.onerror && this.onerror(new Event('error')), 5); return; } bloquear.set.call(this, v); } });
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

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK });
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?src=tests/tmp/poi.mp4` });
  check('ruta GPS encontrada', await waitFor(`window.__app && __app.mapa.status === 'found'`, 300));
  await evaluate(`document.querySelector('[data-tab="pilot"]').click()`);
  await new Promise(r => setTimeout(r, 500));
  check('fila «Puntos de interés» visible', await evaluate<boolean>(`!document.querySelector('#poiRow').classList.contains('hidden')`));
  // 1. sin conexión
  await evaluate(`window.__poiFail = true; (() => { const c = document.querySelector('#poiOn'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
  await waitFor(`!__poi.poi.busy && document.querySelector('#poiStatus').textContent.length > 0 && !/Comprobando/.test(document.querySelector('#poiStatus').textContent)`, 20);
  const st1 = await evaluate<string>(`document.querySelector('#poiStatus').textContent`);
  check('sin conexión: no se activa y avisa', !(await evaluate<boolean>(`__poi.poi.on`)) && /Sin conexión|No internet/.test(st1) && !(await evaluate<boolean>(`document.querySelector('#poiOn').checked`)), st1);
  // 2. con conexión (simulada)
  await evaluate(`window.__poiFail = false; (() => { const c = document.querySelector('#poiOn'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
  check('con conexión: activado', await waitFor(`__poi.poi.on && __poi.poi.items.length`, 20), await evaluate<string>(`document.querySelector('#poiStatus').textContent`));
  const info = await evaluate<string>(`JSON.stringify(__poi.poi.items.map(p => p.name + ' ' + Math.round(p.d) + ' m'))`);
  check('puntos encontrados, con el nombre inglés si lo hay', /Torre/.test(info) && /English Lake/.test(info) && !/Lago local/.test(info), info);
  // caché: apagar y encender otra vez no vuelve a preguntar al servidor
  const calls0 = await evaluate<number>(`window.__poiCalls`);
  await evaluate(`(() => { const c = document.querySelector('#poiOn'); c.checked = false; c.dispatchEvent(new Event('change')); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
  await waitFor(`__poi.poi.on && !__poi.poi.busy`, 20);
  const st3 = await evaluate<string>(`document.querySelector('#poiStatus').textContent`);
  check('segunda vez: de la caché, sin consultar', (await evaluate<number>(`window.__poiCalls`)) === calls0 && /guardados|saved/.test(st3), st3);
  // en el vídeo, en inglés
  const txt = await evaluate<string>(`(() => { const g = CanvasRenderingContext2D.prototype, seen = []; const o = g.fillText; g.fillText = function (t, ...a) { seen.push(String(t)); return o.call(this, t, ...a); }; const fl = __app.mapa.flights[0]; for (let k = 1; k < 20; k++) __poi.drawHud(fl.t0 + (fl.t1 - fl.t0) * k / 20, 1920, 1080); g.fillText = o; return [...new Set(seen)].join('|'); })()`);
  check('textos del vídeo en inglés', !/Pasando|SO\b|\bO\b|NO\b/.test(txt.replace(/Torre de prueba|Mirador de prueba|Ermita de prueba|Pico de prueba|Pueblo de prueba/g, '')) && /contributors/.test(txt), txt.slice(0, 300));
  // marcar aquí
  await evaluate(`(async () => { const v = __app.video; v.currentTime = 20; await new Promise(r => v.addEventListener('seeked', r, { once: true })); document.querySelector('#markName').value = 'The gap'; document.querySelector('#markAdd').click(); })()`);
  check('marcar aquí: marca con tiempo y posición', await evaluate<boolean>(`__poi.marks.some(q => q.name === 'The gap' && Math.abs(q.t - 20) < 0.2 && q.x != null)`));
  check('la marca sale en el vídeo en su momento', await evaluate<boolean>(`!!__poi.drawHud(20.5, 1920, 1080)`));
  // capturas en varios instantes del vuelo (fracciones del primer vuelo)
  const f = JSON.parse(await evaluate<string>(`JSON.stringify([__app.mapa.flights[0].t0, __app.mapa.flights[0].t1, __app.video.duration])`));
  for (const fr of (Deno.env.get('FR') || '0.22,0.45,0.5,0.68,0.88').split(',').map(Number)) {
    const t = Math.min(f[2] - 0.5, f[0] + (f[1] - f[0]) * fr);
    await evaluate(`(async () => { const v = __app.video; v.currentTime = ${t}; await new Promise(r => v.addEventListener('seeked', r, { once: true })); })()`);
    await new Promise(r => setTimeout(r, 1200));
    const hud = await evaluate<string>(`(() => { const c = __poi.drawHud(${t}, 1920, 1080); return c ? 'capa' : 'nada'; })()`);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const name = `poi-${Math.round(fr * 100)}.png`;
    await Deno.writeFile(TMP + name, Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0)));
    console.log(`   t=${t.toFixed(1)} s · ${hud} · tests/tmp/${name}`);
  }
  // vídeo nuevo (otra ruta) sin recargar la página: la sección vuelve a empezar de cero
  await evaluate(`(() => { __app.mapa.res = { otra: true }; dispatchEvent(new Event('mapastatus')); })()`);
  check('vídeo nuevo: se reinicia', await evaluate<boolean>(`!__poi.poi.on && __poi.poi.items.length === 0 && !document.querySelector('#poiOn').checked && __poi.drawHud(1, 1920, 1080) === null`));
  check('sin excepciones', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
} finally {
  try { ws.close(); } catch { /* nada */ }
  chrome.kill(); stopServer.abort(); await server.finished.catch(() => {});
  await chrome.status.catch(() => {});
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
Deno.exit(failures ? 1 : 0);
