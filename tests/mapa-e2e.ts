/* Prueba de punta a punta del minimapa GPS con un DVR real (AVI con Plus Code o DVR de gafas DJI con LAT/LON).
   DUR=60 recorta el vídeo (los de 1080p de DJI pesan mucho).

   deno run -A tests/mapa-e2e.ts RUTA.AVI [segundo]

   Abre el AVI en Chrome sin ventana, espera a que el análisis encuentre la ruta y descargue la ortofoto,
   exporta 2 s a partir del segundo indicado y guarda un fotograma en tests/tmp/mapa-frame.png. */
const ROOT = new URL('..', import.meta.url).pathname;
const TMP = ROOT + 'tests/tmp/';
const CHROME = Deno.env.get('CHROME') ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const [AVI, SEC = '30'] = Deno.args;
let failures = 0;
function check(name: string, ok: boolean, detail = '') { console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`); if (!ok) failures++; }
async function run(cmd: string, args: string[], stdout: 'piped' | 'null' = 'null') {
  const out = await new Deno.Command(cmd, { args, stdout, stderr: 'piped' }).output();
  if (!out.success) throw new Error(`${cmd} falló: ${new TextDecoder().decode(out.stderr).slice(-400)}`);
  return stdout === 'piped' ? out.stdout : new Uint8Array();
}
await Deno.mkdir(TMP, { recursive: true });
// el AVI se pasa a MP4 antes (la conversión de AVI de la app tiene su propia prueba; en Chrome sin ventana no hay codificador)
await run('ffmpeg', ['-y', '-v', 'error', '-i', AVI, ...(Deno.env.get('DUR') ? ['-t', Deno.env.get('DUR')!] : []), ...(Deno.env.get('FILTER') ? ['-vf', Deno.env.get('FILTER')!] : []), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', TMP + 'mapa.mp4']);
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


try {
  await send('Runtime.enable');
  await send('Page.enable');
  if (Deno.env.get('OFFLINE')) {
    // sin conexión para el mapa: toda imagen de Esri o del relieve falla, como sin internet
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const d = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
      Object.defineProperty(HTMLImageElement.prototype, 'src', { configurable: true, get() { return d.get.call(this); },
        set(v) { if (/amazonaws/.test(v)) { setTimeout(() => this.onerror && this.onerror(new Event('error')), 5); return; } d.set.call(this, v); } }); })();` });
    console.log('   (sin conexión para el mapa: imágenes de Esri y del relieve fallan)');
  }
  await send('Emulation.setDeviceMetricsOverride', Deno.env.get('MOBILE') ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } : { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  if (Deno.env.get('MOBILE')) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const t0 = Date.now();
  if (Deno.env.get('ENTRADA') === 'archivo') {
    // ENTRADA=archivo: por el selector de archivos (con el disco casi lleno, ?src= falla en Chrome sin ventana).
    // Con nombre DJI_ para que se abra como Digital (solo se busca el GPS) si es un DVR de gafas DJI.
    const link = TMP + 'DJI_mapa.mp4';
    await Deno.remove(link).catch(() => {}); await Deno.symlink(TMP + 'mapa.mp4', link);
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?app` });
    await waitFor(`window.__app && document.querySelector('#fileInput')`, 60);
    const doc = await send('DOM.getDocument', {});
    const q = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#fileInput' });
    await send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: [link] });
  } else await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?src=tests/tmp/mapa.mp4` });
  if (Deno.env.get('EXPECT_NONE')) {
    const none = await waitFor(`window.__app && __app.mapa.status === 'none'`, 300);
    check('sin GPS: lo dice y no inventa ruta', none);
    await evaluate(`document.querySelector('[data-tab="pilot"]').click()`); await new Promise(r => setTimeout(r, 600));
    check('«Cómo activarlo» abierto', await evaluate<boolean>(`document.querySelector('#mapNeed details').open && !document.querySelector('#mapNeed').classList.contains('hidden')`));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await Deno.writeFile(TMP + 'mapa-none.png', Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0)));
    throw new Error('__fin');
  }
  // mientras se lee: el botón de los momentos dice cuánto lleva («▲ Momentos… N %»)
  let seenProgress = '';
  for (let i = 0; i < 40 && !seenProgress; i++) {
    const t = await evaluate<string>(`(document.querySelector('#btnSegBest') || {}).textContent || ''`).catch(() => '');
    if (/(Momentos|Moments)… \d+ %/.test(t)) seenProgress = t;
    else await new Promise(r => setTimeout(r, 250));
  }
  check('avance de los mejores momentos mientras se leen', !!seenProgress, seenProgress);
  const found = await waitFor(`window.__app && __app.mapa.status === 'found'`, 300);
  const st = await evaluate<string>(`__app.mapa.status + ' · ' + __app.mapa.frames + ' fotogramas leídos'`);
  check('ruta encontrada en el OSD', found, `${st} · ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (found) {
    const info = await evaluate<string>(`JSON.stringify({ size: [__app.state.vw, __app.state.vh], crop: __app.state.crop, votes: __app.mapa.res.votes, row: __app.mapa.res.row, prefix: __app.mapa.res.prefix, format: __app.mapa.res.format, flights: __app.mapa.flights.map(f => [f.t0.toFixed(1), f.t1.toFixed(1)]), z: __app.mapa.z })`);
    console.log('  ', info);
    // retraso del rumbo del OSD: medido al leer la ruta y aplicado; la barra GPS de la línea de tiempo lo muestra
    const lag = await evaluate<any>(`({ lag: __app.mapa.osdLag, bar: !document.querySelector('#tlGRow').classList.contains('hidden'), label: document.querySelector('#tlGLabel').textContent })`);
    check('ruta del OSD adelantada lo que se retrasa su rumbo (0–3 s) y barra GPS visible', lag.lag >= 0 && lag.lag <= 3 && lag.bar && /^GPS · OSD [+−]\d/.test(lag.label), JSON.stringify(lag));
    if (Deno.env.get('OFFLINE')) check('sin conexión: sin fondo, sigue funcionando', await waitFor(`__app.mapa.offline === true`, 60));
    else check('relieve generado', await waitFor(`__app.mapa.tiles`, 60));
    await evaluate(`(async () => { const v = __app.video; v.currentTime = ${SEC}; await new Promise(r => v.addEventListener('seeked', r, { once: true })); })()`);
    await new Promise(r => setTimeout(r, 1500));
    if (Deno.env.get('TAB')) { await evaluate(`document.querySelector('[data-tab="${Deno.env.get('TAB')}"]').click()`); await new Promise(r => setTimeout(r, 500)); }
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await Deno.writeFile(TMP + 'mapa-pantalla.png', Uint8Array.from(atob(shot.result.data), c => c.charCodeAt(0)));
    // arrastrar el minimapa a otro sitio (posición libre: donde se suelta, dentro del lienzo) y rueda para el zoom
    if (Deno.env.get('DRAG')) {
      const r = await evaluate<string>(`(async () => {
        const m = await import('./js/mapa.js'), cv = document.querySelector('#view');
        const st = __app.state; st.map.corner = 'br'; st.map.pos = null; await new Promise(r => setTimeout(r, 300));
        const [oW, oH] = [cv.width, cv.height], R = cv.getBoundingClientRect();
        const ow = __app.outputSize ? __app.outputSize() : null;
        const out = await import('./js/estado.js'); const [W, H] = out.outputSize(); const g = m.mapGeom(W, H);
        const cx = R.left + g.x / W * R.width, cy = R.top + g.y / H * R.height;
        const ev = (type, x, y) => cv.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, bubbles: true }));
        // al 40 % del ancho y el 35 % del alto (un sitio que no es una esquina)
        const tx = R.left + 0.4 * R.width, ty = R.top + 0.35 * R.height;
        ev('pointerdown', cx, cy); ev('pointermove', tx, ty); ev('pointerup', tx, ty);
        const z0 = st.map.zoom;
        const g2 = m.mapGeom(W, H), after = [+(g2.x / W).toFixed(3), +(g2.y / H).toFixed(3)];
        cv.dispatchEvent(new WheelEvent('wheel', { clientX: R.left + g2.x / W * R.width, clientY: R.top + g2.y / H * R.height, deltaY: -300, bubbles: true, cancelable: true }));
        return JSON.stringify({ after, z0, z1: st.map.zoom, slider: document.querySelector('#mapZoom').value });
      })()`);
      const d = JSON.parse(r);
      check('arrastrar minimapa a cualquier sitio', Math.abs(d.after[0] - 0.4) < 0.02 && Math.abs(d.after[1] - 0.35) < 0.02, r);
      check('rueda = zoom del minimapa', d.z1 > d.z0, r);
    }
    if (Deno.env.get('NOBG')) { await evaluate(`(() => { const c = document.querySelector('#mapBg'); c.checked = false; c.dispatchEvent(new Event('change')); })()`); check('sin imagen aérea', await evaluate<boolean>(`__app.state.map.bg === false`)); }
    // vuelo 3D como segunda vista (en recuadro)
    if (Deno.env.get('VIEW3D')) {
      await evaluate(`(() => { const c = document.querySelector('#on3d'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
      check('vuelo 3D activado', await waitFor(`__app.state.b.virtual === '3d'`, 60));
      // TOGGLE3D=1: en pausa, Relieve y Altura del OSD deben cambiar al momento la vista 3D de la vista previa
      if (Deno.env.get('TOGGLE3D')) {
        await evaluate(`__app.video.pause()`);
        const boxPx = async () => JSON.parse(await evaluate<string>(`(async () => {
          const out = await import('./js/estado.js'), cv = document.querySelector('#view'), R = cv.getBoundingClientRect();
          const [W, H] = out.outputSize(), [bx, by, bw, bh] = out.layout(W, H).b.box;
          return JSON.stringify([R.left + bx / W * R.width, R.top + by / H * R.height, bw / W * R.width, bh / H * R.height]);
        })()`));
        const shotBox = async () => {
          const [x, y, w, h] = await boxPx();
          const r = await send('Page.captureScreenshot', { format: 'png', clip: { x, y, width: w, height: h, scale: 1 } });
          return r.result.data as string;
        };
        await new Promise(r => setTimeout(r, 1000));
        const a = await shotBox();
        // clic de ratón de verdad sobre el interruptor (como el usuario), no element.click()
        const realClick = async (sel: string) => {
          await evaluate(`document.querySelector('[data-tab="pilot"]').click()`); await new Promise(r => setTimeout(r, 300));
          const rc = JSON.parse(await evaluate<string>(`(() => { const el = document.querySelector('${sel}').closest('label').querySelector('.switch'); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return JSON.stringify([r.left + r.width / 2, r.top + r.height / 2]); })()`));
          await new Promise(r => setTimeout(r, 200));
          for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: rc[0], y: rc[1], button: 'left', clickCount: 1 });
        };
        const bg0 = await evaluate<boolean>(`__app.state.map.bg !== false`);
        await realClick('#bg3d'); await new Promise(r => setTimeout(r, 1500));
        const bg1 = await evaluate<boolean>(`__app.state.map.bg !== false`);
        check('clic en Relieve (3D) cambia el ajuste', bg0 !== bg1, JSON.stringify({ bg0, bg1 }));
        const b = await shotBox();
        check('Relieve del 3D cambia en pausa', a !== b);
        await Deno.writeFile(TMP + 'view3d-relieve-on.png', Uint8Array.from(atob(a), c => c.charCodeAt(0)));
        await Deno.writeFile(TMP + 'view3d-relieve-off.png', Uint8Array.from(atob(b), c => c.charCodeAt(0)));
        await evaluate(`document.querySelector('#bg3d').click()`); await new Promise(r => setTimeout(r, 1500));
        const c = await shotBox();
        await Deno.writeFile(TMP + 'view3d-relieve-on2.png', Uint8Array.from(atob(c), c2 => c2.charCodeAt(0)));
        const altOn = await evaluate<boolean>(`!document.querySelector('#alt3dRow').classList.contains('hidden')`);
        if (altOn) {
          const al0 = await evaluate<boolean>(`__app.state.map.altOsd !== false`);
          await realClick('#alt3d'); await new Promise(r => setTimeout(r, 4000));
          const al1 = await evaluate<boolean>(`__app.state.map.altOsd !== false`);
          check('clic en Altura del OSD cambia el ajuste', al0 !== al1, JSON.stringify({ al0, al1 }));
          const d = await shotBox();
          check('Altura del OSD cambia el 3D en pausa', c !== d);
          await evaluate(`document.querySelector('#alt3d').click()`); await new Promise(r => setTimeout(r, 3000));
        } else console.log('  · sin Altura del OSD (el vuelo no trae ALT)');
      }
      // arrastrar el recuadro del 3D a cualquier sitio (centro al 60 % × 30 %)
      if (Deno.env.get('DRAG')) {
        const r3 = await evaluate<string>(`(async () => {
          const out = await import('./js/estado.js'), cv = document.querySelector('#view'), st = __app.state;
          st.b.pos = null; st.b.corner = 'bl'; await new Promise(r => setTimeout(r, 300));
          const [W, H] = out.outputSize(), R = cv.getBoundingClientRect();
          const [bx, by, bw, bh] = out.layout(W, H).b.box;
          const cx = R.left + (bx + bw / 2) / W * R.width, cy = R.top + (by + bh / 2) / H * R.height;
          const tx = R.left + 0.6 * R.width, ty = R.top + 0.3 * R.height;
          const ev = (type, x, y) => cv.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, bubbles: true }));
          ev('pointerdown', cx, cy); ev('pointermove', tx, ty); ev('pointerup', tx, ty);
          const [x2, y2, w2, h2] = out.layout(W, H).b.box;
          return JSON.stringify({ pos: st.b.pos, c: [+((x2 + w2 / 2) / W).toFixed(3), +((y2 + h2 / 2) / H).toFixed(3)], corner: st.b.corner, zoom: st.b.zoom, layout: st.b.layout });
        })()`);
        const d3 = JSON.parse(r3);
        check('arrastrar el 3D a cualquier sitio', Math.abs(d3.c[0] - 0.6) < 0.03 && Math.abs(d3.c[1] - 0.3) < 0.03, r3);
      }
      if (Deno.env.get('CAM3D')) await evaluate(`document.querySelector('#cam3dSeg [data-cam="${Deno.env.get('CAM3D')}"]').click()`);
      if (Deno.env.get('VIEW3D') === 'stack') await evaluate(`document.querySelector('#bLayoutSeg [data-bl="stack"]').click()`);
      await new Promise(r => setTimeout(r, 800));
      const b64 = await evaluate<string>(`(async () => { const m = await import('./js/mapa3d.js'); const c = m.render3DAt(__app.video.currentTime); return c ? c.toDataURL('image/png').split(',')[1] : ''; })()`);
      if (b64) await Deno.writeFile(TMP + 'view3d.png', Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
      // VIEW3D_T=10,20,30: la vista 3D en esos segundos (view3d-10.png…), p. ej. para ver si la ruta se colorea hasta el dron
      for (const ts of (Deno.env.get('VIEW3D_T') ?? '').split(',').filter(Boolean)) {
        const b = await evaluate<string>(`(async () => { const m = await import('./js/mapa3d.js'); const c = m.render3DAt(${+ts}); return c ? c.toDataURL('image/png').split(',')[1] : ''; })()`);
        if (b) await Deno.writeFile(TMP + `view3d-${ts}.png`, Uint8Array.from(atob(b), c => c.charCodeAt(0)));
      }
      const s3 = await send('Page.captureScreenshot', { format: 'png' });
      await Deno.writeFile(TMP + 'mapa-pantalla-3d.png', Uint8Array.from(atob(s3.result.data), c => c.charCodeAt(0)));
    }
    // AGL=1: altura sobre el terreno (despegue + ALT − relieve): reparto, para ver si es fiable
    if (Deno.env.get('AGL')) {
      await waitFor(`__app.mapa.elev`, 60);
      const r = await evaluate<string>(`(() => { const m = __app.mapa, E = m.elev; const out = [];
        for (const f of m.flights) { if (!f.A) continue; const base = E(f.home[0], f.home[1]);
          const a = Array.from(f.A, (v, i) => base + v - E(f.X[i], f.Y[i])).sort((x, y) => x - y), q = p => Math.round(a[Math.floor(p * (a.length - 1))]);
          out.push({ n: a.length, min: q(0), p05: q(0.05), p25: q(0.25), med: q(0.5), p75: q(0.75), max: q(1), neg: a.filter(v => v < 0).length }); }
        return JSON.stringify(out); })()`);
      console.log('  AGL', r);
      await new Promise(r2 => setTimeout(r2, 1500));
      console.log('  momentos', await evaluate<string>(`__app.state.moments.map(m => Math.round(m.t) + ':' + m.why + ':' + Math.round(m.value)).join(' ')`));
    }
    // SPEEDO=1: velocímetro encendido antes de exportar
    if (Deno.env.get('SPEEDO')) {
      await evaluate(`(() => { const c = document.querySelector('#spdOn'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
      await new Promise(r => setTimeout(r, 500));
      const g = await evaluate<string>(`(async () => { const m = await import('./js/mapa.js'), o = await import('./js/estado.js'); return JSON.stringify(m.spdGeom(...o.outputSize())); })()`);
      check('velocímetro colocado', g !== 'null', g);
    }
    // PROFILE=1: perfil de altitud encendido (interruptor de la pestaña Piloto) antes de exportar
    if (Deno.env.get('PROFILE')) {
      const vis = await evaluate<boolean>(`!document.querySelector('#profRow').classList.contains('hidden')`);
      check('perfil de altitud disponible', vis);
      await evaluate(`(() => { const c = document.querySelector('#profOn'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
      await new Promise(r => setTimeout(r, 500));
      const g = await evaluate<string>(`(async () => { const m = await import('./js/mapa.js'), o = await import('./js/estado.js'); return JSON.stringify(m.profGeom(...o.outputSize())); })()`);
      check('perfil de altitud colocado', g !== 'null', g);
    }
    // exportación de 2 s con el minimapa
    await evaluate(`(() => { const s = __app.state; s.segs = [{ a: ${SEC}, b: ${+SEC + 2} }]; s.seg = 0; s.tIn = ${SEC}; s.tOut = ${+SEC + 2}; window.__noDownload = true; window.__lastExport = null; document.querySelector('#btnExport').click(); })()`);
    const ok = await waitFor(`window.__lastExport`, 180);
    check('exportación con minimapa', ok);
    if (ok) {
      const b64 = await evaluate<string>(`(async () => { const b = new Uint8Array(await window.__lastExport.blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`);
      await Deno.writeFile(TMP + 'mapa-export.mp4', Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
      await run('ffmpeg', ['-y', '-v', 'error', '-ss', '1', '-i', TMP + 'mapa-export.mp4', '-frames:v', '1', TMP + 'mapa-frame.png']);
      console.log('   fotograma: tests/tmp/mapa-frame.png · pantalla: tests/tmp/mapa-pantalla.png');
    }
    // la ruta en GPX (pantalla «Solo gráficos»): solo el GPX, el vuelo entero, una lectura por punto
    await evaluate(`(() => { const m = document.querySelector('#mCancel'); if (m && !document.querySelector('#modal').classList.contains('hidden')) m.click(); document.querySelectorAll('#gKinds button').forEach(b => b.classList.toggle('active', b.dataset.gk === 'gpx')); window.__lastGraphics = null; document.querySelector('#gExport').click(); })()`);
    const gotGpx = await waitFor(`window.__lastGraphics`, 30);
    const g = gotGpx ? await evaluate<any>(`(async () => {
      const f = window.__lastGraphics, x = await f[0].blob.text(), res = __app.mapa.res;
      const pts = [...x.matchAll(/<trkpt lat="([^"]+)" lon="([^"]+)">(<ele>[^<]*<\\/ele>)?<time>([^<]+)<\\/time>/g)];
      const ms = pts.map(m => Date.parse(m[4])), want = res.flights.flatMap(f => f.points);
      let maxD = 0; pts.forEach((m, i) => { const w = want[i]; if (w) maxD = Math.max(maxD, Math.abs(+m[1] - w.lat) + Math.abs(+m[2] - w.lng)); });
      return { files: f.length, name: f[0].name, n: pts.length, want: want.length, segs: (x.match(/<trkseg>/g) || []).length, flights: res.flights.length,
        ordered: ms.every((t, i) => !i || t >= ms[i - 1]), span: (ms[ms.length - 1] - ms[0]) / 1000, wantSpan: want[want.length - 1].t - want[0].t,
        maxD, ele: pts.filter(m => m[3]).length, alt: !!(res.alt && res.alt.length), elev: !!__app.mapa.elev };
    })()`) : null;
    check('ruta en GPX: un archivo, una lectura por punto y un tramo por vuelo', !!g && g.files === 1 && /\.gpx$/.test(g.name) && g.n === g.want && g.segs === g.flights && g.maxD < 1e-6, JSON.stringify(g));
    if (g) check('ruta en GPX: horas en orden y la duración del vuelo', g.ordered && Math.abs(g.span - g.wantSpan) < 0.01, `${g.span} s (ruta ${g.wantSpan} s)`);
    if (g && g.alt && g.elev) check('ruta en GPX: con altura (relieve + ALT del OSD)', g.ele > g.n * 0.5, `${g.ele}/${g.n}`);
    // los gráficos, con el vuelo entero: el minimapa (MP4) dura lo mismo que el vídeo, aunque la exportación sea de 2 s
    await evaluate(`(() => { document.querySelectorAll('#gKinds button').forEach(b => b.classList.toggle('active', b.dataset.gk === 'mini')); window.__lastGraphics = null; document.querySelector('#gExport').click(); })()`);
    const gotMini = await waitFor(`window.__lastGraphics`, 600);
    if (gotMini) {
      // la duración, en el propio navegador (pasar el MP4 entero por el protocolo de depuración atascaba con vuelos largos)
      const dMini = await evaluate<number>(`(async () => { const u = URL.createObjectURL(window.__lastGraphics[0].blob), v = document.createElement('video'); v.muted = true; v.src = u; await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = j; setTimeout(j, 20000); }); const d = v.duration; URL.revokeObjectURL(u); window.__lastGraphics = null; return d; })()`);
      const dVid = await evaluate<number>(`__app.state.duration`);
      check('gráficos con el vuelo entero: el minimapa dura lo que el vídeo', Math.abs(dMini - dVid) < 0.1, `${dMini.toFixed(2)} s (vídeo ${dVid.toFixed(2)} s)`);
    } else check('gráficos con el vuelo entero: el minimapa dura lo que el vídeo', false, 'no se exportó');
    // MOV=1: el MOV transparente del vuelo entero (fotogramas como Blob): estructura y un PNG por fotograma, sin pasar el
    // archivo por el protocolo de depuración (se mira en el navegador)
    if (Deno.env.get('MOV')) {
      await evaluate(`(() => { document.querySelector('#gFmtSeg button[data-gfmt="mov"]').click(); document.querySelectorAll('#gKinds button').forEach(b => b.classList.toggle('active', b.dataset.gk === 'mini')); window.__lastGraphics = null; document.querySelector('#gExport').click(); })()`);
      const gotMov = await waitFor(`window.__lastGraphics`, 1200);
      const mv = gotMov ? await evaluate<any>(`(async () => {
        const f = window.__lastGraphics[0], b = f.blob, L = s => new TextDecoder('latin1').decode(s);
        const head = new Uint8Array(await b.slice(0, 40).arrayBuffer()), tail = new Uint8Array(await b.slice(Math.max(0, b.size - 2000000)).arrayBuffer());
        const t = L(tail), i = t.indexOf('stsz'), n = i >= 0 ? new DataView(tail.buffer, tail.byteOffset + i + 12, 4).getUint32(0) : -1;
        const r = { name: f.name, type: b.type, mb: Math.round(b.size / 1e6), ftyp: L(head.slice(4, 8)), mdat: L(head.slice(24, 28)), samples: n, frames: Math.ceil(__app.state.duration * 30 - 1e-6), est: document.querySelector('#gMovSize').textContent };
        window.__lastGraphics = null; return r;
      })()`) : null;
      check('MOV transparente con el vuelo entero: un PNG por fotograma y estructura de QuickTime', !!mv && mv.type === 'video/quicktime' && mv.ftyp === 'ftyp' && mv.mdat === 'mdat' && Math.abs(mv.samples - mv.frames) <= 1, JSON.stringify(mv));
    }
  }
  check('sin excepciones', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
} catch (e) { if (String(e).indexOf('__fin') < 0) throw e; } finally {
  try { ws.close(); } catch { /* nada */ }
  chrome.kill(); stopServer.abort(); await server.finished.catch(() => {});
  await chrome.status.catch(() => {});
  await Deno.remove(profile, { recursive: true }).catch(() => {});   // perfil temporal de Chrome (cientos de MB)
  if (!Deno.env.get('KEEP')) await Deno.remove(TMP + 'mapa.mp4').catch(() => {});
}
Deno.exit(failures ? 1 : 0);
