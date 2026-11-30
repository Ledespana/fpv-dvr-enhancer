/* Estudio AVI vs BoxPro, paso 2: exportar con el motor de la web (ajustes automáticos) y guardar lo que decidió.

   deno run -A tests/estudio/exportar.ts SALIDA ETIQUETA=ARCHIVO@INICIO-FIN [ETIQUETA=ARCHIVO@INICIO-FIN …]

   Por cada vídeo: lo carga con ?src= (Chrome sin ventana), espera al análisis, anota la señal y el estilo elegidos y
   la salud de la señal, exporta el tramo en formato «Original» y guarda SALIDA/ETIQUETA.mp4 y SALIDA/ETIQUETA.json.
   Variables: CHROME (ruta), FMT (formato, por defecto «original»), FUENTE (analog|digital|none),
   ENTRADA=archivo (cargar por el selector de archivos en vez de ?src=), TRAMOS (JSON con velocidad), ANTES (código JS). */
const ROOT = new URL('../..', import.meta.url).pathname;
const CHROME = Deno.env.get('CHROME') ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const [outDir, ...specs] = Deno.args;
await Deno.mkdir(outDir, { recursive: true });
const jobs = specs.map(s => { const m = s.match(/^([^=]+)=(.+)@([\d.]+)-([\d.]+)$/); if (!m) throw new Error('formato: ETIQUETA=ARCHIVO@INICIO-FIN'); return { tag: m[1], file: m[2], a: +m[3], b: +m[4] }; });

/* ---------- servidor: la app y los vídeos (/__media/N) ---------- */
const MIME: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', mp4: 'video/mp4', svg: 'image/svg+xml' };
let port = 0;
const stop = new AbortController();
Deno.serve({ hostname: '127.0.0.1', port: 0, signal: stop.signal, onListen: a => { port = a.port; } }, async req => {
  const path = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
  const media = path.match(/^__media\/(\d+)\//);
  try {
    if (media) { const f = await Deno.open(jobs[+media[1]].file); return new Response(f.readable, { headers: { 'content-type': 'application/octet-stream' } }); }
    if (path.includes('..')) return new Response('no', { status: 400 });
    return new Response(await Deno.readFile(ROOT + path), { headers: { 'content-type': MIME[path.split('.').pop()!] ?? 'application/octet-stream', 'cache-control': 'no-store' } });
  } catch { return new Response('404', { status: 404 }); }
});

/* ---------- Chrome sin ventana ---------- */
// perfil de Chrome dentro de SALIDA, fijo: si una ejecución se corta, la siguiente lo borra (antes quedaban
// perfiles de ~170 MB en la carpeta temporal del sistema y llenaron el disco)
const profile = `${outDir}/.chrome-perfil`;
await Deno.remove(profile, { recursive: true }).catch(() => {});
const debugPort = 9400 + Math.floor(Math.random() * 400);
const chrome = new Deno.Command(CHROME, { args: ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', 'about:blank'], stdout: 'null', stderr: 'null' }).spawn();
let wsUrl = '';
for (let i = 0; i < 100 && !wsUrl; i++) { try { wsUrl = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t: any) => t.type === 'page')?.webSocketDebuggerUrl ?? ''; } catch { /* arrancando */ } if (!wsUrl) await new Promise(r => setTimeout(r, 100)); }
const ws = new WebSocket(wsUrl); await new Promise(r => ws.onopen = r);
let id = 0; const pending = new Map<number, (v: any) => void>(); const errors: string[] = [];
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(m.params.args.map((a: any) => a.value ?? a.description).join(' ')); };
const send = (method: string, params: Record<string, unknown> = {}) => new Promise<any>(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
async function evaluate<T = unknown>(expression: string): Promise<T> { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'error'); return r.result?.result?.value as T; }
async function waitFor(expr: string, s: number) { const t0 = Date.now(); while (Date.now() - t0 < s * 1000) { if (await evaluate<boolean>(`!!(${expr})`).catch(() => false)) return true; await new Promise(r => setTimeout(r, 300)); } return false; }
await send('Runtime.enable');

for (const [k, j] of jobs.entries()) {
  const name = j.file.split('/').pop()!;
  console.log(`· ${j.tag}: ${name} [${j.a}–${j.b} s]`);
  // MOVIL=1: pantalla de iPhone (390×844, táctil) desde el principio; captura las pestañas Imagen y Exportar y no exporta
  const movil = !!Deno.env.get('MOVIL');
  if (movil) {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  // ENTRADA=archivo: el vídeo entra por el selector de archivos (un File del disco, como un usuario) en vez de
  // descargarse con ?src= (con poco disco libre Chrome no puede guardar la descarga: «Failed to fetch»)
  if (Deno.env.get('ENTRADA') === 'archivo') {
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?app` });
    await waitFor(`window.__app && document.querySelector('#fileInput')`, 60);
    const doc = await send('DOM.getDocument', {});
    const q = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#fileInput' });
    await send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: [j.file.startsWith('/') ? j.file : `${Deno.cwd()}/${j.file}`] });
  } else
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/?app&src=/__media/${k}/${encodeURIComponent(name)}` });
  // cargado y analizado: en analógico, con el análisis de la señal; en Digital / Sin cambios, con la lectura del GPS
  if (!await waitFor(`window.__app && __app.state.vw > 0 && document.querySelector('.busy')?.classList.contains('hidden') && __app.scan.file === __app.state.file && !__app.scan.running && (__app.health || __app.state.ui.source !== 'analog')`, +(Deno.env.get('CARGA') ?? 2400))) {
    const st = await evaluate(`(() => { const s = window.__app && __app.state; return { app: !!window.__app, vw: s && s.vw, health: !!(window.__app && __app.health), busy: document.querySelector('.busy')?.className, busyText: document.querySelector('.busy')?.textContent?.trim().slice(0, 120), modal: document.querySelector('#modal:not(.hidden)')?.textContent?.trim().slice(0, 200), toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent.trim().slice(0, 160)), vErr: __app.video.error && __app.video.error.code, vMsg: __app.video.error && __app.video.error.message, rs: __app.video.readyState, ns: __app.video.networkState, file: s && s.file && s.file.name }; })()`).catch(e => String(e));
    const f = await evaluate(`Promise.all([fetch('/__media/${k}/x').then(r => r.blob()).then(b => 'blob ' + b.size).catch(e => 'fetch: ' + e),
      fetch('/index.html').then(r => r.blob()).then(b => 'html ' + b.size).catch(e => 'html: ' + e),
      fetch('/__media/${k}/x').then(r => r.status + ' ' + r.headers.get('content-type')).catch(e => 'head: ' + e),
      Promise.resolve(new Blob([new Uint8Array(2e8)]).size)]).then(a => a.join(' | '))`).catch(e => String(e));
    console.log('  ✗ no cargó/analizó', JSON.stringify(st), f, errors.slice(0, 3)); continue; }
  await new Promise(r => setTimeout(r, 1500));
  const info = await evaluate<any>(`(() => { const s = __app.state, h = __app.health || {}, p = __app.params; const lvl = h.lvl || []; const n = lvl.length || 1;
    const red = lvl.filter(x => x === 2).length, amber = lvl.filter(x => x === 1).length;
    return { source: s.ui.source, scan: __app.scan.mode, gps: __app.mapa.flights.length, w: s.vw, h: s.vh, dur: s.duration, fps: s.info?.fps, signal: s.ui?.level, style: s.ui?.style, amt: s.ui?.amt, noise: s.noise, params: typeof p === 'function' ? p() : null,
      lvl: Array.from(lvl), short: h.shortSet ? [...h.shortSet].sort((a, b) => a - b) : [], broken: +(red / n * 100).toFixed(2), doubtful: +(amber / n * 100).toFixed(2), rebuild: h.shortSet ? h.shortSet.size : null, crop: s.crop ?? null,
      ui: { signal: document.querySelector('[data-signal].on, #signalSeg .on')?.textContent?.trim(), style: document.querySelector('#styleSeg .on, [data-style].on')?.textContent?.trim() } }; })()`);
  // GUARDAR_ENTRADA=1: guarda el vídeo que entra al motor (en un AVI, el MP4 convertido en el navegador)
  if (Deno.env.get('GUARDAR_ENTRADA')) {
    const b64in = await evaluate<string>(`(async () => { const b = new Uint8Array(await __app.state.file.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`);
    await Deno.writeFile(`${outDir}/${j.tag}-entrada.mp4`, Uint8Array.from(atob(b64in), c => c.charCodeAt(0)));
  }
  // CAPTURA=1: captura de la página tras el análisis (para ver la vista previa)
  if (Deno.env.get('CAPTURA') && Deno.env.get('CAPTURA') !== 'fin') {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await new Promise(r => setTimeout(r, 1500));
    // CAPTURA=play: con la vista previa reproduciéndose (modo rápido a media resolución)
    if (Deno.env.get('CAPTURA') === 'play') {
      await evaluate(`__app.video.currentTime = ${j.a}`); await new Promise(r => setTimeout(r, 1500));
      await evaluate(`document.querySelector('#btnPlay')?.click()`); await new Promise(r => setTimeout(r, 2500));
    }
    // PESTANA=format: captura esa pestaña del panel (image, format, pilot, audio, export)
    if (Deno.env.get('PESTANA')) { await evaluate(`document.querySelector('.tabs [data-tab="${Deno.env.get('PESTANA')}"]').click()`); await new Promise(r => setTimeout(r, 600)); }
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await Deno.writeFile(`${outDir}/${j.tag}-vista.png`, Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0)));
  }
  if (movil) {
    const shot = async (name: string) => { await new Promise(r => setTimeout(r, 1200)); const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); await Deno.writeFile(`${outDir}/${j.tag}-movil-${name}.png`, Uint8Array.from(atob(r.result.data), c => c.charCodeAt(0))); };
    await shot('imagen');
    for (const tab of ['export', 'pilot']) { await evaluate(`document.querySelector('.tabs [data-tab="${tab}"]').click()`); await shot(tab); }
    console.log('  ✓ capturas de móvil');
    continue;
  }
  // máscara del OSD que calculó la app (canal rojo: forma de las letras; verde: zona amplia)
  const osd = await evaluate<string | null>(`__app.osdMask ? __app.osdMask.toDataURL('image/png') : null`);
  if (osd) await Deno.writeFile(`${outDir}/${j.tag}-osdmask.png`, Uint8Array.from(atob(osd.split(',')[1]), c => c.charCodeAt(0)));
  else console.log('  · sin máscara de OSD');
  // AJUSTES='{"tnr":0}' cambia los ajustes del motor tras el análisis (para aislar qué paso causa cada efecto)
  const over = Deno.env.get('AJUSTES');
  if (over) await evaluate(`(() => { const s = __app.state; s.settings = { ...s.settings, ...${over} }; })()`);
  // FUENTE=digital|none|analog: elige la fuente de la imagen (pestaña Imagen) antes de exportar
  const fuente = Deno.env.get('FUENTE');
  if (fuente) { await evaluate(`document.querySelector('#sourceSeg [data-source="${fuente}"]').click()`); await new Promise(r => setTimeout(r, 800)); }
  // PERFIL=0: sin el perfil de la fuente (como antes del estudio), para comparar
  if (Deno.env.get('PERFIL') === '0') await evaluate(`window.__sinPerfil = true`);
  info.params = await evaluate(`__app.params()`);   // los que se usan de verdad (tras AJUSTES y PERFIL)
  const fmt = Deno.env.get('FMT') ?? 'original';
  // TRAMOS='[{"a":10,"b":15,"r":1},{"a":15,"b":18,"r":0.5}]': varios tramos con su velocidad (r) en vez de INICIO-FIN
  const tramos = Deno.env.get('TRAMOS') ?? JSON.stringify([{ a: j.a, b: j.b, r: 1 }]);
  // ANTES='código': se ejecuta en la página justo antes de exportar (p. ej. quitar el recorte o el minimapa)
  if (Deno.env.get('ANTES')) await evaluate(Deno.env.get('ANTES')!);
  // MIRAR='expresión': se evalúa tras ANTES y se imprime (p. ej. el estado tras cargar otro vídeo)
  if (Deno.env.get('MIRAR')) console.log('  MIRAR', JSON.stringify(await evaluate(Deno.env.get('MIRAR')!)));
  await evaluate(`(() => { const s = __app.state; const T = ${tramos}; s.segs = T; s.seg = 0; s.tIn = T[0].a; s.tOut = T[0].b; s.tRate = T[0].r || 1;
    const f = document.querySelector('[data-fmt="${fmt}"], [data-format="${fmt}"]'); if (f) f.click();
    window.__noDownload = true; window.__lastExport = null; document.querySelector('#btnExport').click(); })()`);
  // el botón abre el diálogo de exportar; si hay que confirmar, se pulsa
  await new Promise(r => setTimeout(r, 800));
  await evaluate(`(() => { const b = document.querySelector('#btnDoExport, #exportGo, .modal [data-action="export"]'); if (b && !window.__lastExport) b.click(); })()`).catch(() => {});
  const t0 = Date.now();
  if (!await waitFor(`window.__lastExport`, +(Deno.env.get('ESPERA') ?? 1200))) { console.log('  ✗ no exportó'); continue; }
  info.exportSeconds = +((Date.now() - t0) / 1000).toFixed(1);
  info.prof = await evaluate(`window.__exportProf || null`);
  if (Deno.env.get('PERFIL_EXPORT')) console.log('  perfil:', JSON.stringify(info.prof));
  // el MP4 se pasa por trozos de 4 MB (un único mensaje de decenas de MB atasca la conexión con Chrome)
  const size = await evaluate<number>(`window.__lastExport.blob.size`);
  const bytes = new Uint8Array(size);
  for (let o = 0; o < size; o += 4 << 20) {
    const b64 = await evaluate<string>(`(async () => { const b = new Uint8Array(await window.__lastExport.blob.slice(${o}, ${o + (4 << 20)}).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`);
    bytes.set(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), o);
  }
  await Deno.writeFile(`${outDir}/${j.tag}.mp4`, bytes);
  // CAPTURA=fin: captura de la página tras exportar (con la fuente y los ajustes ya aplicados)
  if (Deno.env.get('CAPTURA') === 'fin') {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.querySelector('#modal .btn, #mClose')?.click(); __app.video.currentTime = ${j.a + 1}`).catch(() => {});
    await new Promise(r => setTimeout(r, 2500));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await Deno.writeFile(`${outDir}/${j.tag}-fin.png`, Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0)));
  }
  await Deno.writeTextFile(`${outDir}/${j.tag}.json`, JSON.stringify({ ...j, ...info }, null, 1));
  console.log(`  ✓ ${(bytes.length / 1e6).toFixed(1)} MB en ${info.exportSeconds} s · fuente ${info.source} (análisis: ${info.scan}, vuelos GPS: ${info.gps}) · señal ${info.signal} · estilo ${info.style} · rotos ${info.broken} % · dudosos ${info.doubtful} % · a rehacer ${info.rebuild}`);
}
if (errors.length) console.log('Errores de la página:', errors.slice(0, 5));
ws.close(); chrome.kill(); stop.abort();
await Deno.remove(profile, { recursive: true }).catch(() => {});
Deno.exit(0);
