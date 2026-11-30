/* Marcas en el tiempo con un vídeo SIN GPS: la sección se ve, «Marcar aquí» funciona, la tarjeta sale en su
   momento y no en otro, y nada pide red.   deno run -A tests/marcas-e2e.ts   (usa tests/tmp/nogps.mp4) */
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


const MOCK = `(() => { const rf = window.fetch; window.fetch = (u, i) => /openstreetmap|overpass|amazonaws/.test(String(u)) ? Promise.reject(new Error('sin red en la prueba')) : rf(u, i); })();`;
try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK });
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?src=tests/tmp/nogps.mp4` });
  check('vídeo cargado', await waitFor(`window.__app && __app.video.duration > 5`, 120));
  check('sin GPS', await waitFor(`['none', 'na', 'error', 'idle'].includes(__app.mapa.status)`, 300), await evaluate<string>(`__app.mapa.status`));
  await evaluate(`document.querySelector('[data-tab="pilot"]').click()`);
  await new Promise(r => setTimeout(r, 400));
  check('sección Marcas visible', await evaluate<boolean>(`(() => { const e = document.querySelector('#markSection'); return !!e && e.offsetParent !== null; })()`));
  await evaluate(`(async () => { const v = __app.video; v.pause(); v.currentTime = 3; await new Promise(r => v.addEventListener('seeked', r, { once: true })); document.querySelector('#markName').value = 'First try'; document.querySelector('#markAdd').click(); })()`);
  check('marca añadida (sin posición)', await evaluate<boolean>(`__poi.marks.length === 1 && __poi.marks[0].name === 'First try' && __poi.marks[0].x == null`));
  check('lista con la marca', await evaluate<boolean>(`document.querySelectorAll('#markList .poi-row').length === 1`));
  check('estilo por defecto: Passing', await evaluate<boolean>(`__poi.marks[0].style === 'passing'`));
  const seen = async () => await evaluate<string>(`(() => { const g = CanvasRenderingContext2D.prototype, o = g.fillText, out = []; g.fillText = function (t, ...a) { out.push(String(t)); return o.call(this, t, ...a); }; __poi.drawHud(3.5, 1920, 1080); g.fillText = o; return out.join('|'); })()`);
  check('tarjeta con PASSING', /PASSING\|First try/.test(await seen()));
  await evaluate(`document.querySelector('#markList .mark-style').click()`);
  check('clic: solo el nombre', await evaluate<boolean>(`__poi.marks[0].style === 'plain'`) && !/PASSING/.test(await seen()));
  check('tarjeta en su momento', await evaluate<boolean>(`!!__poi.drawHud(3.5, 1920, 1080) && __poi.drawHud(8, 1920, 1080) === null`));
  await evaluate(`(async () => { const v = __app.video; v.currentTime = 3.6; await new Promise(r => v.addEventListener('seeked', r, { once: true })); })()`);
  await new Promise(r => setTimeout(r, 800));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  await Deno.writeFile(TMP + 'marcas-nogps.png', Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0)));
  check('sin excepciones', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
} finally {
  try { ws.close(); } catch { /* nada */ }
  chrome.kill(); stopServer.abort(); await server.finished.catch(() => {});
  await chrome.status.catch(() => {});
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
Deno.exit(failures ? 1 : 0);
