/* Pruebas automáticas mínimas (Deno + Chrome sin ventana + ffmpeg).

   deno run -A tests/run.ts

   1. Carga: genera un clip sintético H.264 con audio, lo abre con ?src= y espera a que
      la app termine de cargar sin excepciones.
   2. Exportación de 1 s: exporta [1,5 s, 2,5 s] y comprueba fotogramas, duración y audio.
   3. Sincronía A/V: en el clip aparece un cuadro blanco y suena un pitido a la vez (t = 2 s);
      en el vídeo exportado ambos deben coincidir con un error menor que 1 fotograma.
   4. Varios tramos: [0,8 s, 1,3 s] + [2,0 s, 2,5 s] se exportan unidos (1 s); el cuadro y el pitido
      deben caer justo en la unión (0,5 s) y seguir sincronizados. Con el orden cambiado (el segundo
      primero, desde 0,1 s antes del pitido), a los 0,1 s.

   Requisitos: Google Chrome, ffmpeg y ffprobe en el PATH. Los ganchos de prueba de la app
   (window.__app, ?src=, __noDownload) solo existen en localhost. */

const ROOT = new URL('..', import.meta.url).pathname;
const TMP = ROOT + 'tests/tmp/';
const CHROME = Deno.env.get('CHROME') ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FPS = 60, EVENT_T = 2.0, T_IN = 1.5, T_OUT = 2.5;

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}

async function run(cmd: string, args: string[], stdout: 'piped' | 'null' = 'null') {
  const out = await new Deno.Command(cmd, { args, stdout, stderr: 'piped' }).output();
  if (!out.success) throw new Error(`${cmd} falló: ${new TextDecoder().decode(out.stderr).slice(-400)}`);
  return stdout === 'piped' ? out.stdout : new Uint8Array();
}

/* ---------- 1. Clip sintético: patrón en movimiento + cuadro blanco y pitido a los 2 s ----------
   Audio estéreo como algunas gafas HDZero: el pitido (el «micro») solo en el canal izquierdo y estática
   en el derecho. */
await Deno.mkdir(TMP, { recursive: true });
await run('ffmpeg', ['-y', '-v', 'error',
  '-f', 'lavfi', '-i', `testsrc2=s=1280x720:r=${FPS}:d=4`,
  '-f', 'lavfi', '-i', 'sine=f=1000:r=48000:d=4',
  '-f', 'lavfi', '-i', 'anoisesrc=r=48000:a=0.02:d=4',
  '-filter_complex',
  `[0:v]drawbox=x=320:y=180:w=640:h=360:color=white:t=fill:enable='gte(t,${EVENT_T})',format=yuv420p[v];` +
  `[1:a]volume=0:enable='lt(t,${EVENT_T})'[l];[l][2:a]join=inputs=2:channel_layout=stereo[a]`,
  '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
  '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', TMP + 'clip.mp4']);

/* ---------- Servidor estático de la app ---------- */
const MIME: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', mp4: 'video/mp4' };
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

/** Exporta con la app (tramos [[a, b], …]) y mide el resultado con ffprobe/ffmpeg. */
async function exportAndMeasure(segs: number[][], name: string, order: number[] | null = null) {
  const js = JSON.stringify(segs.map(([a, b]) => ({ a, b })));
  await evaluate(`(() => { const s = __app.state; s.segs = ${js}; s.segOrder = ${JSON.stringify(order)}; s.seg = 0; s.tIn = s.segs[0].a; s.tOut = s.segs[0].b; const a = document.querySelector('#audioSrc'); a.value = 'a'; a.dispatchEvent(new Event('change')); window.__noDownload = true; window.__lastExport = null; document.querySelector('#btnExport').click(); })()`);
  const exported = await waitFor(`window.__lastExport`, 120);
  if (!exported) return null;
  const b64 = await evaluate<string>(`(async () => { const b = new Uint8Array(await window.__lastExport.blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`);
  const outFile = TMP + name;
  await Deno.writeFile(outFile, Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
  const probe = JSON.parse(new TextDecoder().decode(await run('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames,duration', '-of', 'json', outFile], 'piped')));
  const v = probe.streams.find((s: any) => s.codec_type === 'video'), a = probe.streams.find((s: any) => s.codec_type === 'audio');
  // Vídeo: primer fotograma en que el centro se vuelve blanco
  const W = 64, H = 36;
  const raw = await run('ffmpeg', ['-v', 'error', '-i', outFile, '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', '-'], 'piped');
  let flash = -1;
  for (let f = 0; f * W * H < raw.length; f++) {
    const c = raw[f * W * H + (H >> 1) * W + (W >> 1)];
    if (c > 200) { flash = f; break; }
  }
  // Audio: primera muestra por encima de la mitad del pico
  const pcm = new Int16Array((await run('ffmpeg', ['-v', 'error', '-i', outFile, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], 'piped')).buffer);
  let peak = 0; for (const s of pcm) peak = Math.max(peak, Math.abs(s));
  let onset = -1; for (let i = 0; i < pcm.length; i++) if (Math.abs(pcm[i]) > peak / 2) { onset = i; break; }
  return { frames: +v?.nb_read_frames, dur: +v?.duration, adur: a ? +a.duration : NaN, flash, tVideo: flash / FPS, onset, tAudio: onset / 48000 };
}

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?src=tests/tmp/clip.mp4` });

  /* ---------- Prueba 1: carga ---------- */
  const loaded = await waitFor(`window.__app && __app.state.vw === 1280 && __app.renderer && __app.renderer.hasPrev && __app.state.info`, 60);
  check('carga del vídeo', loaded && exceptions.length === 0, exceptions.join(' | '));
  if (!loaded) throw new Error('no cargó');

  /* ---------- Prueba 2: exportación de 1 s ---------- */
  await waitFor(`__app.health`, 60);   // con el análisis de señal terminado, como en uso real
  const m = await exportAndMeasure([[T_IN, T_OUT]], 'export.mp4');
  check('exportación sin errores', !!m && exceptions.length === 0, exceptions.join(' | '));
  if (!m) throw new Error('no exportó');
  check('1 s de vídeo', Math.abs(m.frames - FPS * (T_OUT - T_IN)) <= 1 && Math.abs(m.dur - (T_OUT - T_IN)) < 0.03, `${m.frames} fotogramas, ${m.dur} s`);
  check('pista de audio', isFinite(m.adur) && Math.abs(m.adur - (T_OUT - T_IN)) < 0.1, isFinite(m.adur) ? `${m.adur} s` : 'sin audio');

  /* ---------- Prueba 3: sincronía A/V ---------- */
  const expected = EVENT_T - T_IN;
  check('cuadro blanco en su sitio', m.flash >= 0 && Math.abs(m.tVideo - expected) <= 1.5 / FPS, `vídeo ${m.tVideo.toFixed(3)} s (esperado ${expected.toFixed(3)} s)`);
  check('sincronía A/V', m.flash >= 0 && m.onset >= 0 && Math.abs(m.tAudio - m.tVideo) < 1 / FPS, `audio − vídeo = ${((m.tAudio - m.tVideo) * 1000).toFixed(1)} ms`);

  /* ---------- Prueba 4: varios tramos unidos ---------- */
  const SEGS = [[0.8, 1.3], [EVENT_T, EVENT_T + 0.5]], join = 0.5;
  const m2 = await exportAndMeasure(SEGS, 'export-tramos.mp4');
  check('tramos: exportación sin errores', !!m2 && exceptions.length === 0, exceptions.join(' | '));
  if (!m2) throw new Error('no exportó los tramos');
  check('tramos: 1 s de vídeo', Math.abs(m2.frames - FPS) <= 1 && Math.abs(m2.dur - 1) < 0.03, `${m2.frames} fotogramas, ${m2.dur} s`);
  check('tramos: pista de audio', isFinite(m2.adur) && Math.abs(m2.adur - 1) < 0.1, isFinite(m2.adur) ? `${m2.adur} s` : 'sin audio');
  check('tramos: cuadro en la unión', m2.flash >= 0 && Math.abs(m2.tVideo - join) <= 1.5 / FPS, `vídeo ${m2.tVideo.toFixed(3)} s (esperado ${join.toFixed(3)} s)`);
  check('tramos: sincronía A/V', m2.flash >= 0 && m2.onset >= 0 && Math.abs(m2.tAudio - m2.tVideo) < 1 / FPS, `audio − vídeo = ${((m2.tAudio - m2.tVideo) * 1000).toFixed(1)} ms`);

  /* ---------- Prueba 4b: tramos en otro orden (el segundo primero; empieza 0,1 s antes del pitido: justo en el
     instante 0 los primeros ~43 ms del AAC no se pueden medir bien) ---------- */
  const m2b = await exportAndMeasure([[0.8, 1.3], [EVENT_T - 0.1, EVENT_T + 0.4]], 'export-tramos-orden.mp4', [1, 0]);
  check('orden: exportación sin errores', !!m2b && exceptions.length === 0, exceptions.join(' | '));
  if (!m2b) throw new Error('no exportó los tramos en otro orden');
  check('orden: 1 s de vídeo', Math.abs(m2b.frames - FPS) <= 1 && Math.abs(m2b.dur - 1) < 0.03, `${m2b.frames} fotogramas, ${m2b.dur} s`);
  check('orden: cuadro en el primer tramo', m2b.flash >= 0 && Math.abs(m2b.tVideo - 0.1) <= 1.5 / FPS, `vídeo ${m2b.tVideo.toFixed(3)} s (esperado 0.100 s)`);
  check('orden: sincronía A/V', m2b.flash >= 0 && m2b.onset >= 0 && Math.abs(m2b.tAudio - m2b.tVideo) < 1 / FPS, `audio − vídeo = ${((m2b.tAudio - m2b.tVideo) * 1000).toFixed(1)} ms`);

  /* ---------- Prueba 5: canal izquierdo + compresor ---------- */
  await evaluate(`(() => { const c = document.querySelector('#audioCh'); c.value = 'L'; c.dispatchEvent(new Event('change')); const k = document.querySelector('#aComp'); k.checked = true; k.dispatchEvent(new Event('change')); })()`);
  const m3 = await exportAndMeasure([[T_IN, T_OUT]], 'export-canal.mp4');
  check('canal: exportación sin errores', !!m3 && exceptions.length === 0, exceptions.join(' | '));
  if (!m3) throw new Error('no exportó con canal');
  const st = new Int16Array((await run('ffmpeg', ['-v', 'error', '-i', TMP + 'export-canal.mp4', '-vn', '-ac', '2', '-ar', '48000', '-f', 's16le', '-'], 'piped')).buffer);
  let eL = 0, eD = 0; for (let i = 0; i + 1 < st.length; i += 2) { eL += st[i] * st[i]; eD += (st[i] - st[i + 1]) ** 2; }
  const sepDb = 10 * Math.log10(eL / Math.max(1, eD));
  check('canal: el izquierdo en los dos lados', sepDb > 30, `diferencia L−R ${(-sepDb).toFixed(1)} dB respecto a L`);
  check('canal: sincronía A/V', m3.flash >= 0 && m3.onset >= 0 && Math.abs(m3.tAudio - m3.tVideo) < 1 / FPS, `audio − vídeo = ${((m3.tAudio - m3.tVideo) * 1000).toFixed(1)} ms`);

  /* ---------- Prueba 6: un vídeo por tramo, en un ZIP ---------- */
  await evaluate(`(() => { const s = __app.state; s.segs = ${JSON.stringify(SEGS.map(([a, b]) => ({ a, b })))}; s.seg = 0; s.tIn = s.segs[0].a; s.tOut = s.segs[0].b; const k = document.querySelector('#splitSegs'); k.checked = true; k.dispatchEvent(new Event('change')); window.__noDownload = true; window.__lastExport = null; document.querySelector('#btnExport').click(); })()`);
  const zipped = await waitFor(`window.__lastExport && !window.__lastExport.name.endsWith('.mp4')`, 120);
  check('por tramo: ZIP sin errores', zipped && exceptions.length === 0, exceptions.join(' | '));
  if (!zipped) throw new Error('no exportó el ZIP');
  const info = await evaluate<{ name: string, segs: number, b64: string }>(`(async () => { const b = new Uint8Array(await window.__lastExport.blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return { name: window.__lastExport.name, segs: __app.state.segs.length, b64: btoa(s) }; })()`);
  await evaluate(`(() => { const k = document.querySelector('#splitSegs'); k.checked = false; k.dispatchEvent(new Event('change')); })()`);
  check('por tramo: nombre del ZIP', /-clips\.zip$/.test(info.name), info.name);
  check('por tramo: los tramos siguen igual', info.segs === SEGS.length, `${info.segs} tramos`);
  const zdir = TMP + 'zip/';
  await Deno.mkdir(zdir, { recursive: true });
  await Deno.writeFile(TMP + 'tramos.zip', Uint8Array.from(atob(info.b64), c => c.charCodeAt(0)));
  await run('unzip', ['-o', '-q', TMP + 'tramos.zip', '-d', zdir]);
  const names = [...Deno.readDirSync(zdir)].map(e => e.name).sort();
  check('por tramo: un MP4 por tramo', names.length === SEGS.length && names.every(n => n.endsWith('.mp4')), names.join(', '));
  for (const [i, n] of names.entries()) {
    const p = JSON.parse(new TextDecoder().decode(await run('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames', '-of', 'json', zdir + n], 'piped')));
    const v = p.streams.find((s: any) => s.codec_type === 'video'), want = FPS * (SEGS[i][1] - SEGS[i][0]);
    check(`por tramo: ${n}`, Math.abs(+v?.nb_read_frames - want) <= 1 && p.streams.some((s: any) => s.codec_type === 'audio'), `${v?.nb_read_frames} fotogramas (esperados ${want})`);
  }
} catch (e) {
  check('ejecución', false, String(e));
} finally {
  ws.close();
  chrome.kill();
  stopServer.abort();
  await server.finished;
  await Deno.remove(profile, { recursive: true }).catch(() => {});
  // Sin restos: el despliegue publica la carpeta entera (KEEP=1 para inspeccionar el vídeo exportado)
  if (!Deno.env.get('KEEP')) await Deno.remove(TMP, { recursive: true }).catch(() => {});
}

console.log(failures ? `\n${failures} prueba(s) fallida(s)` : '\nTodo correcto');
Deno.exit(failures ? 1 : 0);
