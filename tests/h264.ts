/* Codificador H.264 que falla como en Firefox (js/h264.js), en Chrome sin ventana.

   deno run -A tests/h264.ts

   Firefox (Linux, Android) puede decir que admite un perfil y luego cerrar el codificador: antes salía «Encoder must
   be configured first» y el error real se perdía (bug del AVI, 27/11). Aquí se envuelve VideoEncoder para que haga lo
   mismo: isConfigSupported dice que sí, pero al configurar ciertos perfiles (o tras N fotogramas) se cierra y avisa.
   1. AVI normal: sale en High.
   2. AVI con High roto: se prueba, falla y sale en Main.
   3. AVI sin ningún perfil que funcione: mensaje claro con el códec y el motivo (NotSupportedError).
   4. AVI con el codificador que se cae a mitad: sale su motivo (EncodingError), no «must be configured first».
   5. AVI con fotogramas B en High y Main (los devuelve desordenados): sale en Baseline.
   6. Exportación con High roto: sale en Main.
   7. Exportación sin ningún perfil: ventana «This browser can't export the video» con el motivo (en inglés).
   8. Exportación con fotogramas B en High y Main (Firefox en Windows con hardware; antes: «Timestamps must be
      monotonically increasing»): sale en Baseline.
   9. Firefox 161 en Windows (bugs 2082867 y 2082890): avcC con el primer byte de SPS y PPS repetido (el vídeo solo se
      veía en Firefox: «0xc00d5212» en Windows) y marcas de tiempo desplazadas una duración. AVI y exportación salen con
      el mismo avcC que sin el fallo; con las marcas corregidas, el MP4 estricto de los gráficos se puede escribir.
  10–12. Firefox en Arch Linux (Fat Shark HDO2, 28/11), con el mensaje de Firefox («EncodingError: The given encoding is
      not supported.»): el decodificador por hardware dice que sí y falla con el primer fotograma (la exportación
      fallaba), y el codificador AAC dice que sí y falla al codificar (el AVI no se abría). Ahora: la exportación
      decodifica sin hardware, el AVI se abre sin sonido con un aviso y la exportación con audio limpio saca el
      audio original.

   Requisitos: Google Chrome y ffmpeg en el PATH. */

const ROOT = new URL('..', import.meta.url).pathname;
const TMP = ROOT + 'tests/tmp/';
const CHROME = Deno.env.get('CHROME') ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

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
await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:d=2', '-f', 'lavfi', '-i', 'sine=frequency=800:sample_rate=8000:d=2',
  '-c:v', 'mjpeg', '-q:v', '5', '-c:a', 'pcm_s16le', TMP + 'h264.avi']);
await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:d=3', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000:d=3',
  '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', TMP + 'h264-clip.mp4']);

/* ---------- Servidor estático ---------- */
const MIME: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', mp4: 'video/mp4' };
let port = 0;
const stopServer = new AbortController();
Deno.serve({ hostname: '127.0.0.1', port: 0, signal: stopServer.signal, onListen: a => { port = a.port; } }, async req => {
  const path = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
  if (path === 'blank.html') return new Response('<!doctype html><meta charset="utf-8">', { headers: { 'content-type': 'text/html' } });
  if (path.includes('..')) return new Response('no', { status: 400 });
  try {
    const data = await Deno.readFile(ROOT + path);
    return new Response(data, { headers: { 'content-type': MIME[path.split('.').pop()!] ?? 'application/octet-stream', 'cache-control': 'no-store' } });
  } catch { return new Response('404', { status: 404 }); }
});

/* ---------- Chrome sin ventana ---------- */
const profile = await Deno.makeTempDir();
const debugPort = 9333 + Math.floor(Math.random() * 500);
const chrome = new Deno.Command(CHROME, {
  args: ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'],
  stdout: 'null', stderr: 'null',
}).spawn();
async function cdpTarget(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t: { type: string }) => t.type === 'page');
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
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); } };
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

/** VideoEncoder que se rompe como el de Firefox: cada página empieza limpia (h264.js recuerda lo elegido).
    fail: perfiles que se cierran al configurar · midAt: se cae tras N fotogramas · reorder: perfiles que devuelven los
    fotogramas desordenados como con fotogramas B (0, 2, 1, 4, 3…), como el de hardware de Firefox en Windows. */
const FAKE = (fail: string | null, midAt = 0, reorder: string | null = null, ff161 = false) => `(() => {
  const Native = VideoEncoder, FAIL = ${fail ? `/${fail}/` : 'null'}, MID = ${midAt}, REORDER = ${reorder ? `/${reorder}/` : 'null'}, FF161 = ${ff161};
  // avcC como lo escribe Firefox < 162 en Windows/Linux: primer byte de SPS y PPS repetido y bits reservados a cero
  const breakAvcC = d => {
    const b = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    let p = 5; const out = [1, b[1], b[2], b[3], b[4] & 3, b[5] & 31];
    for (const k of [0, 1]) {
      const n = k ? b[p] : b[p] & 31; if (k) out.push(b[p]); p++;
      for (let i = 0; i < n; i++) { const len = (b[p] << 8) | b[p + 1], u = b.subarray(p + 2, p + 2 + len); p += 2 + len; out.push((len + 1) >> 8, (len + 1) & 255, u[0], ...u); }
    }
    const rest = [...b.subarray(p)]; if (rest.length >= 3) { rest[0] &= 3; rest[1] &= 7; rest[2] &= 7; }
    return new Uint8Array([...out, ...rest]);
  };
  const ff = (c, m) => {
    if (!FF161) return [c, m];
    if (m && m.decoderConfig && m.decoderConfig.description) m = { ...m, decoderConfig: { ...m.decoderConfig, description: breakAvcC(m.decoderConfig.description) } };
    const data = new Uint8Array(c.byteLength); c.copyTo(data);
    return [new EncodedVideoChunk({ type: c.type, timestamp: c.timestamp + (c.duration || 0), duration: c.duration ?? undefined, data }), m];
  };
  class Fake extends Native {
    constructor(init) {
      const st = { held: null, on: false };
      super({ output: (c0, m0) => {
        const [c, m] = ff(c0, m0);
        if (!st.on || c.type === 'key') { if (st.held) { init.output(...st.held); st.held = null; } init.output(c, m); }
        else if (st.held) { init.output(c, m); init.output(...st.held); st.held = null; }
        else st.held = [c, m];
      }, error: e => init.error(e) });
      this._st = st; this._init = init; this._err = init.error; this._n = 0;
    }
    configure(cfg) {
      super.configure(cfg);
      this._st.on = !!(REORDER && REORDER.test(cfg.codec));
      if (FAIL && FAIL.test(cfg.codec)) queueMicrotask(() => this._die(new DOMException('Unsupported configuration', 'NotSupportedError')));
    }
    encode(f, o) { super.encode(f, o); if (MID && ++this._n === MID) queueMicrotask(() => this._die(new DOMException('Encoding task failed', 'EncodingError'))); }
    flush() { return super.flush().then(() => { if (this._st.held) { this._init.output(...this._st.held); this._st.held = null; } }); }
    _die(e) { if (this.state !== 'closed') { this.close(); this._err(e); } }
  }
  window.VideoEncoder = Fake;
})()`;
/** Firefox en Linux: hw = el decodificador «prefer-hardware» falla con el primer fotograma; aac = el codificador AAC
    falla al codificar (tras aacAfter bloques: con 1 pasa la prueba y falla a mitad). Los dos dicen que sí en
    isConfigSupported. */
const FAKE_LINUX = (hw: boolean, aac: boolean, aacAfter = 0) => `(() => {
  const MSG = 'The given encoding is not supported.';
  const die = o => { if (!o._dying) { o._dying = true; queueMicrotask(() => { if (o.state !== 'closed') { o.close(); o._err(new DOMException(MSG, 'EncodingError')); } }); } };
  if (${hw}) {
    const N = VideoDecoder;
    window.VideoDecoder = class extends N {
      constructor(init) { super(init); this._err = init.error; }
      configure(cfg) { this._hw = cfg.hardwareAcceleration === 'prefer-hardware'; super.configure(cfg); }
      decode(c) { if (!this._hw || this.state === 'closed') return super.decode(c); die(this); }
      static isConfigSupported(cfg) { return N.isConfigSupported({ ...cfg, hardwareAcceleration: undefined }).then(r => ({ ...r, config: { ...r.config, hardwareAcceleration: cfg.hardwareAcceleration } })); }
    };
  }
  if (${aac}) {
    const N = AudioEncoder;
    window.AudioEncoder = class extends N {
      constructor(init) { super(init); this._err = init.error; }
      configure(cfg) { this._aac = /^mp4a/.test(cfg.codec); super.configure(cfg); }
      encode(d) { if (!this._aac || this.state === 'closed' || (this._n = (this._n || 0) + 1) <= ${aacAfter}) return super.encode(d); die(this); }
    };
  }
})()`;
/** ¿Lleva pista de audio AAC? (caja mp4a) */
const HAS_AAC = `(b => { for (let i = 0; i + 4 < b.length; i++) if (b[i] === 0x6d && b[i + 1] === 0x70 && b[i + 2] === 0x34 && b[i + 3] === 0x61) return true; return false; })`;
/** Perfil H.264 del MP4 (byte tras la versión en avcC): 0x64 High, 0x4D Main, 0x42 Baseline. */
const PROFILE = `(b => { for (let i = 0; i + 8 < b.length; i++) if (b[i] === 0x61 && b[i + 1] === 0x76 && b[i + 2] === 0x63 && b[i + 3] === 0x43) return b[i + 5]; return -1; })`;
/** El contenido de la caja avcC del MP4, en hexadecimal. */
const AVCC = `(b => { for (let i = 4; i + 8 < b.length; i++) if (b[i] === 0x61 && b[i + 1] === 0x76 && b[i + 2] === 0x63 && b[i + 3] === 0x43) { const n = ((b[i - 4] << 24) | (b[i - 3] << 16) | (b[i - 2] << 8) | b[i - 1]) - 8; return [...b.subarray(i + 4, i + 4 + n)].map(x => x.toString(16).padStart(2, '0')).join(''); } return ''; })`;
const NAMES: Record<number, string> = { 0x64: 'High', 0x4D: 'Main', 0x42: 'Baseline' };

async function convertAvi(fail: string | null, midAt = 0, reorder: string | null = null, ff161 = false, linux = '') {
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/blank.html` });
  await waitFor(`document.readyState === 'complete'`, 10);
  await evaluate(FAKE(fail, midAt, reorder, ff161));
  if (linux) await evaluate(linux);
  return await evaluate<any>(`(async () => {
    const { aviToMp4 } = await import('/js/avi.js');
    const file = new File([await (await fetch('/tests/tmp/h264.avi')).blob()], 'h264.avi');
    try { const out = await aviToMp4(file), b = new Uint8Array(await out.arrayBuffer()); return { ok: true, profile: ${PROFILE}(b), avcc: ${AVCC}(b), size: out.size, aac: ${HAS_AAC}(b), warning: out.warning || '' }; }
    catch (e) { return { ok: false, message: e.message, h264: !!e.h264 }; }
  })()`);
}

async function exportClip(fail: string | null, reorder: string | null = null, ff161 = false, linux = '', setup = '') {
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?src=tests/tmp/h264-clip.mp4` });
  const loaded = await waitFor(`window.__app && __app.state.vw === 640 && __app.renderer && __app.renderer.hasPrev && __app.state.info && __app.health`, 60);
  if (!loaded) return { loaded };
  await evaluate(FAKE(fail, 0, reorder, ff161));
  if (linux) await evaluate(linux);
  await evaluate(`(() => { const s = __app.state; ${setup} s.segs = [{ a: 0.5, b: 1.5 }]; s.seg = 0; s.tIn = 0.5; s.tOut = 1.5; const a = document.querySelector('#audioSrc'); if (a) { a.value = 'a'; a.dispatchEvent(new Event('change')); } window.__noDownload = true; window.__lastExport = null; document.querySelector('#btnExport').click(); })()`);
  const done = await waitFor(`window.__lastExport || (document.querySelector('#mCancel') && /Close|Cerrar/.test(document.querySelector('#mCancel').textContent) && !document.querySelector('#modal').classList.contains('hidden'))`, 90);
  const r = await evaluate<any>(`(async () => {
    const toasts = document.querySelector('#toasts').textContent;
    if (!window.__lastExport) return { ok: false, title: document.querySelector('#mTitle').textContent, text: document.querySelector('#mText').textContent, toasts };
    const b = new Uint8Array(await window.__lastExport.blob.arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { ok: true, profile: ${PROFILE}(b), avcc: ${AVCC}(b), b64: btoa(s), toasts };
  })()`);
  if (r.ok) {   // cuándo empieza cada pista (con las marcas desplazadas, el vídeo iría un fotograma tarde)
    const f = TMP + 'h264-export.mp4';
    await Deno.writeFile(f, Uint8Array.from(atob(r.b64), c => c.charCodeAt(0)));
    const out = await new Deno.Command('ffprobe', { args: ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', f], stdout: 'piped' }).output();
    const st = JSON.parse(new TextDecoder().decode(out.stdout)).streams;
    r.vStart = +st.find((x: any) => x.codec_type === 'video')?.start_time; r.aStart = +st.find((x: any) => x.codec_type === 'audio')?.start_time;
    delete r.b64;
  }
  return { loaded, done, ...r };
}

/** Codifica 10 fotogramas con el codificador de Firefox 161 y los mete en un MP4 estricto como el de js/graficos.js:
    sin avcOutput (raw) y con avcOutput (fixed). Devuelve el error de cada uno, u «ok». */
async function strictMux() {
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/blank.html` });
  await waitFor(`document.readyState === 'complete'`, 10);
  await evaluate(FAKE(null, 0, null, true));
  return await evaluate<any>(`(async () => {
    const { pickH264, avcOutput } = await import('/js/h264.js');
    const { Muxer, ArrayBufferTarget } = await import('/js/vendor/mp4-muxer.js');
    const cfg = await pickH264([{ codec: 'avc1.42001f', width: 320, height: 240, bitrate: 1e6, framerate: 30 }]);
    const run = async wrap => {
      const muxer = new Muxer({ target: new ArrayBufferTarget(), fastStart: 'in-memory', video: { codec: 'avc', width: 320, height: 240 } });
      let err = null;
      const sink = (c, m, ts) => { try { muxer.addVideoChunk(c, m, ts); } catch (e) { err = err || e; } };
      const enc = new VideoEncoder({ output: wrap ? avcOutput(cfg, sink) : (c, m) => sink(c, m), error: e => { err = err || e; } });
      enc.configure(cfg);
      for (let i = 0; i < 10; i++) {
        const f = new VideoFrame(new Uint8Array(320 * 240 * 3 / 2), { format: 'I420', codedWidth: 320, codedHeight: 240, timestamp: i * 33333, duration: 33333 });
        enc.encode(f, { keyFrame: i === 0 }); f.close();
      }
      await enc.flush(); enc.close();
      if (!err) try { muxer.finalize(); } catch (e) { err = e; }
      return err ? String(err.message || err) : 'ok';
    };
    const raw = await run(false);
    return { raw: raw === 'ok' ? '' : raw, fixed: await run(true) };
  })()`);
}

try {
  await send('Runtime.enable');
  await send('Page.enable');

  const a1 = await convertAvi(null);
  check('AVI normal: sale en High', a1.ok && a1.profile === 0x64, a1.ok ? `${NAMES[a1.profile] ?? a1.profile}, ${a1.size} bytes` : a1.message);

  const a2 = await convertAvi('^avc1\\.64');
  check('AVI con High roto: sale en Main', a2.ok && a2.profile === 0x4D, a2.ok ? NAMES[a2.profile] ?? String(a2.profile) : a2.message);

  const a3 = await convertAvi('^avc1');
  check('AVI sin perfil que funcione: motivo real', !a3.ok && a3.h264 && /^El codificador de vídeo del navegador falla \(avc1\.640028: NotSupportedError: Unsupported configuration\)\. Prueba con Chrome o Edge\.$/.test(a3.message), a3.message ?? 'convirtió');

  const a4 = await convertAvi(null, 5);
  check('AVI con el codificador caído a mitad: motivo real', !a4.ok && a4.h264 && /EncodingError: Encoding task failed/.test(a4.message) && !/configured|closed codec/i.test(a4.message), a4.message ?? 'convirtió');

  const a5 = await convertAvi(null, 0, '^avc1\\.(64|4d)');
  check('AVI con fotogramas B en High y Main: sale en Baseline', a5.ok && a5.profile === 0x42, a5.ok ? NAMES[a5.profile] ?? String(a5.profile) : a5.message);

  const e1 = await exportClip('^avc1\\.64');
  check('Exportación con High roto: sale en Main', !!e1.ok && e1.profile === 0x4D, e1.ok ? NAMES[e1.profile] ?? String(e1.profile) : JSON.stringify(e1));

  const e2 = await exportClip('^avc1');
  check('Exportación sin perfil: ventana con el motivo', !e2.ok && e2.title === "This browser can't export the video" && /^The browser's video encoder is failing \(avc1\.64\w+: NotSupportedError: Unsupported configuration\)\. Try Chrome or Edge\.$/.test(e2.text), JSON.stringify(e2));

  const a6 = await convertAvi(null, 0, null, true);
  check('AVI con el avcC roto de Firefox 161: se arregla', a6.ok && !!a1.avcc && a6.avcc === a1.avcc, a6.ok ? `${a6.avcc.slice(0, 24)}… (normal ${a1.avcc.slice(0, 24)}…)` : a6.message);

  const e0 = await exportClip(null);
  check('Exportación normal', !!e0.ok && e0.profile === 0x64 && Math.abs(e0.vStart - e0.aStart) < 0.002, JSON.stringify({ p: e0.profile, v: e0.vStart, a: e0.aStart }));

  const e4 = await exportClip(null, null, true);
  check('Exportación con el avcC roto de Firefox 161: se arregla', !!e4.ok && e4.avcc === e0.avcc, e4.ok ? `${e4.avcc.slice(0, 24)}… (normal ${e0.avcc.slice(0, 24)}…)` : JSON.stringify(e4));

  // Gráficos por separado: su MP4 exige que el primer fotograma esté en 0 (firstTimestampBehavior «strict»)
  const g = await strictMux();
  check('Marcas desplazadas (Firefox, Windows): sin corregir, el MP4 de los gráficos falla', !!g.raw, g.raw || 'no falló');
  check('Marcas desplazadas (Firefox, Windows): corregidas, el MP4 de los gráficos sale', g.fixed === 'ok', g.fixed);

  const e3 = await exportClip(null, '^avc1\\.(64|4D)');
  check('Exportación con fotogramas B en High y Main: sale en Baseline', !!e3.ok && e3.profile === 0x42, e3.ok ? NAMES[e3.profile] ?? String(e3.profile) : JSON.stringify(e3));

  // Firefox en Arch Linux (Fat Shark HDO2, 28/11)
  const e5 = await exportClip(null, null, false, FAKE_LINUX(true, false));
  check('Firefox Linux, decodificador por hardware roto: exporta (sin hardware)', !!e5.ok && e5.profile === 0x64 && Math.abs(e5.vStart - e5.aStart) < 0.002, e5.ok ? `${NAMES[e5.profile]}, v ${e5.vStart} a ${e5.aStart}` : JSON.stringify(e5));

  const a7 = await convertAvi(null, 0, null, false, FAKE_LINUX(false, true));
  check('Firefox Linux, AAC roto: el AVI se abre sin sonido y con aviso', a7.ok && !a7.aac && /sin sonido/.test(a7.warning), a7.ok ? `aac ${a7.aac} · ${a7.warning}` : a7.message);
  const a8 = await convertAvi(null, 0, null, false, FAKE_LINUX(false, true, 1));
  check('AAC que pasa la prueba y falla a mitad: el AVI se abre sin sonido y con aviso', a8.ok && !a8.aac && /sin sonido/.test(a8.warning), a8.ok ? `aac ${a8.aac} · ${a8.warning}` : a8.message);
  check('AVI normal: lleva el audio en AAC y sin aviso', a1.ok && a1.aac && !a1.warning, `aac ${a1.aac} · ${a1.warning}`);

  const e6 = await exportClip(null, null, false, FAKE_LINUX(false, true), 's.audio.vol = 150;');
  check('Firefox Linux, AAC roto con audio a limpiar: exporta con el audio original y avisa', !!e6.ok && e6.aStart >= 0 && /(original audio|audio original)/i.test(e6.toasts), e6.ok ? `a ${e6.aStart} · ${e6.toasts}` : JSON.stringify(e6));
} catch (e) {
  check('prueba', false, String(e));
} finally {
  ws.close(); chrome.kill(); stopServer.abort();
  await chrome.status;
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
console.log(failures ? `\n${failures} fallos` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
