/* ==========================================================================
   Minimapa GPS (beta)
   --------------------------------------------------------------------------
   Mientras se analiza la señal (salud.js), ~5 fotogramas por segundo pasan a gris y se mandan a un Worker
   que lee la posición del OSD: Plus Code (mapa-osd.js) o coordenadas decimales LAT/LON (mapa-dec.js). Si hay posición, se descarga la
   relieve de la zona (datos de elevación abiertos) y se dibuja un minimapa circular
   que gira con el rumbo del dron, en la vista previa y en el vídeo exportado (shader final, como el logo).
   ========================================================================== */
import { osdMaskCanvas } from './analisis.js';
import { boxes, freePlace, state, store } from './estado.js';
import { dispose3D, init3D, setCam3D, VIEW3D_H, VIEW3D_W } from './mapa3d.js';
import { setVirtualB } from './piloto.js';
import { requestRender } from './reproduccion.js';
import { bucket, track } from './analitica.js';
import { bestMoments } from './momentos.js';
import { drawHud, drawOnMini } from './poi.js';   // EXPERIMENTO: puntos de interés
import { GPX_TH, GPX_TW, turnLag, videoMeter } from './gpx.js';
import { $, $$, bindPair, busy, DEV, toast } from './ui-util.js';

const SAMPLE_FPS = 5;
// Beta: activo para todos; ?mapa=0 lo apaga (no se lee el OSD ni se descarga nada)
const ENABLED = new URLSearchParams(location.search).get('mapa') !== '0';
const mapa = { status: 'idle', res: null, flights: [], tiles: null, frames: 0 };
// El GPS puede tardar minutos en tener posición (p. ej. un DVR analógico donde aparece en el 1:50), así que se busca
// en todo el vídeo. Pasados los primeros segundos sin encontrarla, se mira solo un fotograma por segundo (leer el OSD
// es lo más caro); en cuanto aparece, se vuelve al ritmo normal para leer la ruta entera.
// Sin posición pasados SLOW_AFTER_S s de vídeo: un fotograma por segundo al lector, salvo si un lector acaba de ver su firma
// (falta confirmarla): entonces a ritmo normal mientras la cola del worker no pase de HINT_QUEUE_MB. Con INAV analógico el
// aviso de «encontrada» llegaba con la app 100 s por delante y la ruta salía a 1 por segundo; con DJI y ArduPilot (GPS desde
// el segundo 50) la pista vuelve al ritmo normal en cuanto aparece la posición y se confirma antes.
const SLOW_AFTER_S = 30, SLOW_STEP_S = 1, HINT_QUEUE_MB = 150;
let worker = null, job = 0;
let tilesJob = 0;   // relieve de la ruta actual (cambia con otro vídeo o al poner o quitar una ruta GPX)

/* ---------- lectura durante el análisis de la señal ---------- */
/** Empieza una lectura. Devuelve { push(VideoFrame), end(), abort() } ligada a esta lectura (o null si no se puede). */
/** crop: zona útil del fotograma (sin bandas negras), la que se reduce a 640×480 para leer el OSD. */
function osdScanStart(fps, crop = null) {
  if (!ENABLED) return null;
  const my = ++job; tilesJob++;
  mapa.status = 'scan'; mapa.res = null; mapa.flights = []; mapa.tiles = null; mapa.tiles3d = null; mapa.frames = 0;
  mapa.motion = []; mPrev = null; setMoments([]); mapa.scanning = true; mapa.srcDur = null;   // hasta tener los mejores momentos
  mapa.gpx = null; mapa.osdRes = null;   // otro vídeo: sin ruta GPX (telemetria.js)
  mapa.turnMeter = videoMeter(); mapa.osdLag = 0;   // giro de la imagen: para medir el retraso del rumbo del OSD
  if (state.b.virtual) setVirtualB(false);
  if (worker) { worker.terminate(); worker = null; }
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') { mapa.status = 'na'; syncMapUI(); return null; }
  worker = new Worker(new URL('./mapa-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = e => onWorker(e.data, my);
  worker.onerror = () => { if (my === job) { mapa.status = 'error'; syncMapUI(); } };
  worker.postMessage({ type: 'start', perfil: 'analog' });
  syncMapUI();
  let cv = null, ctx = null;
  const step = 1e6 / SAMPLE_FPS;
  let next = -1, pendingCopies = 0, yPlane = true, nextSlow = 0;
  // zona útil (sin bandas negras) con bordes pares (el croma de NV12/I420 va a media resolución)
  const ev = v => Math.max(0, Math.floor(v / 2) * 2);
  /** Fotograma completo en gris (el OSD HD de las gafas digitales va también sobre las bandas negras) y la zona
      útil, que el worker reduce a 640×480 para el OSD analógico. Por encima de 1280 px se reduce a la mitad. */
  const cropIn = (fw, fh, k) => {
    if (!crop) return { x: 0, y: 0, w: fw, h: fh };
    const x = Math.min(fw - 16, Math.floor(ev(crop.x) / k)), y = Math.min(fh - 16, Math.floor(ev(crop.y) / k));
    return { x, y, w: Math.min(fw - x, Math.floor(ev(crop.w) / k)), h: Math.min(fh - y, Math.floor(ev(crop.h) / k)) };
  };
  /** Luminancia directa del VideoFrame (plano Y, como ffmpeg). Sin pasar por RGB: la ida y vuelta YUV→RGB→gris
      altera el brillo de los caracteres con ruido de color del analógico. */
  const toGray = async fc => {
    try {
      const vr = fc.visibleRect, rect = { x: vr.x, y: vr.y, width: ev(vr.width), height: ev(vr.height) };
      const buf = new Uint8Array(fc.allocationSize({ rect }));
      const layout = await fc.copyTo(buf, { rect });
      const { offset, stride } = layout[0];
      const k = rect.width > 1280 ? 2 : 1, w = rect.width / k, h = rect.height / k, g = new Uint8Array(w * h);
      if (k === 1) for (let y = 0; y < h; y++) g.set(buf.subarray(offset + y * stride, offset + y * stride + w), y * w);
      else for (let y = 0; y < h; y++) {
        const r0 = offset + 2 * y * stride, r1 = r0 + stride;
        for (let x = 0; x < w; x++) g[y * w + x] = (buf[r0 + 2 * x] + buf[r0 + 2 * x + 1] + buf[r1 + 2 * x] + buf[r1 + 2 * x + 1] + 2) >> 2;
      }
      return { g, w, h, crop: cropIn(w, h, k) };
    } finally { fc.close(); }
  };
  const viaCanvas = frame => {
    const fw = frame.displayWidth, fh = frame.displayHeight, k = fw > 1280 ? 2 : 1, w = ev(fw / k), h = ev(fh / k);
    if (!cv || cv.width !== w || cv.height !== h) { cv = new OffscreenCanvas(w, h); ctx = cv.getContext('2d', { willReadFrequently: true }); }
    ctx.drawImage(frame, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
    return { g, w, h, crop: cropIn(w, h, fw / w) };
  };
  const send = (r, t) => {
    if (my !== job) return;
    motionSample(r, t);
    turnSample(r, t);   // antes de mandar el fotograma (el envío se lleva el búfer)
    if (!worker || worker.noGps) return;   // sin GPS (el worker avisó «none»): ya no se lee el OSD, solo el movimiento
    // aún sin posición pasados los primeros segundos y sin pista (o con la cola del lector llena): uno por segundo
    const slow = !worker.hint || (mapa.frames - (worker.done || 0)) * r.g.byteLength > HINT_QUEUE_MB * 1e6;
    if (mapa.status === 'scan' && t > SLOW_AFTER_S && slow) { if (t < nextSlow) return; nextSlow = t + SLOW_STEP_S * 0.95; }
    worker.postMessage({ type: 'frame', g: r.g.buffer, w: r.w, h: r.h, crop: r.crop, t }, [r.g.buffer]); mapa.frames++;
  };
  const push = frame => {
    if (my !== job || frame.timestamp < next) return;
    next = frame.timestamp + step * 0.9;
    const t = frame.timestamp / 1e6;
    if (yPlane && frame.format && /^(I4|NV12)/.test(frame.format)) {
      pendingCopies++;
      // si la copia del plano falla (navegador sin soporte), los siguientes fotogramas van por el canvas
      toGray(frame.clone()).then(g => send(g, t), () => { yPlane = false; }).finally(() => { pendingCopies--; });
    } else send(viaCanvas(frame), t);
  };
  return {
    push,
    async end() {
      while (pendingCopies > 0 && my === job) await new Promise(r => setTimeout(r, 20));   // copias del plano Y en curso
      if (my !== job) return;
      if (!worker) computeMoments();
      else if (worker.noGps) { worker.terminate(); worker = null; computeMoments(); }   // sin GPS: momentos solo con el movimiento
      else worker.postMessage({ type: 'finish' });   // si llega «none» después, el worker responde «done» sin ruta
    },
    abort() {
      if (my !== job) return;          // ya hay otra lectura (otro vídeo): no se toca
      job++; if (worker) { worker.terminate(); worker = null; }
      mapa.scanning = false;
      mapa.status = 'idle'; syncMapUI();
    },
  };
}

function onWorker(m, my) {
  if (my !== job) return;
  // con una ruta GPX puesta manda ella: la lectura del OSD sigue (movimiento y su ruta, por si se quita el GPX)
  if (m.type === 'progress') { if (worker) { worker.readT = m.t; worker.done = m.n; worker.hint = m.hint; } return; }
  if (mapa.gpx && m.type !== 'done') { if (m.type === 'none') worker.noGps = true; return; }
  if (m.type === 'located') { mapa.status = 'reading'; syncMapUI(); return; }
  if (m.type === 'error') { console.warn('[mapa]', m.error); mapa.status = 'error'; mapa.scanning = false; syncMapUI(); return; }
  // sin posición en el OSD en los primeros segundos (lo decide el worker): el resto del vídeo, solo movimiento
  if (m.type === 'none') { worker.noGps = true; mapa.status = 'none'; syncMapUI(); track('map_none'); return; }
  if (m.type !== 'done') return;
  worker.terminate(); worker = null;
  mapa.osdRes = m.res || null;
  // el rumbo del OSD va por detrás de la imagen (1–2,5 s en cuadricópteros): se mide aquí y la ruta se adelanta eso
  if (m.res && mapa.turnMeter) {
    const tl = turnLag(m.res, mapa.turnMeter.curves(), state.duration);
    mapa.osdLag = tl ? Math.round(Math.min(3, Math.max(0, tl.lag)) * 100) / 100 : 0;
    if (DEV) console.log('[mapa] retraso del rumbo del OSD', tl ? `${tl.lag.toFixed(2)} s (r ${tl.r.toFixed(2)})` : 'sin medir', '→ se adelanta', mapa.osdLag, 's');
  }
  if (mapa.gpx) { computeMoments(); return; }
  if (!m.res) { mapa.status = 'none'; syncMapUI(); track('map_none'); computeMoments(); return; }
  mapa.res = m.res;
  buildFlights(m.res);
  computeMoments();
  mapa.status = 'found';
  syncMapUI();
  track('map_found', { flights: mapa.flights.length, dur: bucket(mapa.flights.reduce((t, f) => t + f.t1 - f.t0, 0), [30, 60, 180, 600]) });
  const tj = ++tilesJob;
  mapa.tilesReady = loadTiles(tj).then(() => {
    if (tj !== tilesJob) return;
    if (my === job && mapa.elev && mapa.flights.some(f => f.A)) computeMoments();   // con el relieve: pasadas rasantes
    syncMapUI(); requestRender(); if (my === job && state.map.view3d && !state.b.url) enable3D();
  });
  requestRender();
}

/* ---------- mejores momentos (momentos.js): movimiento de la imagen + ruta GPS, al terminar la lectura ---------- */
let mPrev = null;
/** Movimiento de la imagen: diferencia media entre miniaturas 48×27 (zona útil) de fotogramas seguidos. */
function motionSample(r, t) {
  const TW = 48, TH = 27, { g, w, crop: c } = r, th = new Float32Array(TW * TH);
  for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) {
    const sx = Math.floor(c.x + (x + 0.5) * c.w / TW), sy = Math.floor(c.y + (y + 0.5) * c.h / TH), p = sy * w + sx;
    th[y * TW + x] = (g[p] + g[p + 1] + g[p + w] + g[p + w + 1]) / 4;
  }
  if (mPrev) { let s = 0; for (let i = 0; i < th.length; i++) s += Math.abs(th[i] - mPrev[i]); mapa.motion.push({ t, m: s / th.length }); }
  mPrev = th;
}
/** Giro de la imagen (gpx.js: videoMeter) con el mismo fotograma: miniatura GPX_TW×GPX_TH de la zona útil, media de un
    píxel de cada 2×2 de cada celda (barato: ~1/4 de los píxeles). */
function turnSample(r, t) {
  if (!mapa.turnMeter) return;
  const { g, w, crop: c } = r, th = new Uint8Array(GPX_TW * GPX_TH), bw = c.w / GPX_TW, bh = c.h / GPX_TH;
  for (let y = 0; y < GPX_TH; y++) {
    const y0 = Math.floor(c.y + y * bh), y1 = Math.max(y0 + 1, Math.floor(c.y + (y + 1) * bh));
    for (let x = 0; x < GPX_TW; x++) {
      const x0 = Math.floor(c.x + x * bw), x1 = Math.max(x0 + 1, Math.floor(c.x + (x + 1) * bw));
      let s = 0, n = 0;
      for (let yy = y0; yy < y1; yy += 2) for (let xx = x0; xx < x1; xx += 2) { s += g[yy * w + xx]; n++; }
      th[y * GPX_TW + x] = s / n;
    }
  }
  mapa.turnMeter.push(th, t);
}
/** Mientras se buscan los mejores momentos: qué parte del vídeo se ha mirado (0..1); si no, null. */
function momentsProgress() {
  if (!mapa.scanning || !state.duration) return null;
  const last = mapa.motion.length ? mapa.motion[mapa.motion.length - 1].t : 0;
  return Math.min(0.99, last / state.duration);
}
function setMoments(ms) { state.moments = ms; dispatchEvent(new Event('momentos')); }
function computeMoments() {
  mapa.scanning = false;
  try {
    let motion = mapa.motion.slice().sort((a, b) => a.t - b.t);
    // en modo cámara la ruta y el movimiento van en el tiempo del DVR: se buscan ahí y se pasan al de la cámara
    const tele = !!(state.tele && state.tele.file), off = teleOff(), dur = tele ? (mapa.srcDur || state.duration) : state.duration;
    // el movimiento va en el tiempo del vídeo (del DVR en el modo cámara) y la ruta en el suyo: con una ruta GPX, su
    // desfase; con la del OSD, el retraso de su rumbo
    const mShift = mapa.gpx ? off : mapa.osdLag || 0;
    if (mShift) motion = motion.map(p => ({ t: p.t + mShift, m: p.m }));
    let ms = bestMoments({ duration: dur, motion, flights: mapa.flights, dt: DT, elev: mapa.elev || null });
    if (off) ms = ms.map(m => ({ ...m, t: m.t - off, a: m.a - off, b: m.b - off })).filter(m => m.t >= 0 && m.t <= state.duration);
    setMoments(ms);
  } catch (e) { console.warn('[momentos]', e); }
}

/* ---------- ruta: píxeles de la ortofoto, remuestreo uniforme y suavizado ---------- */
const lng2x = (lng, z) => (lng + 180) / 360 * 2 ** z;
const lat2y = (lat, z) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z; };
const DT = 0.2;

function buildFlights(res) {
  const all = res.flights.flatMap(f => f.points);
  const lat0 = all.reduce((s, p) => s + p.lat, 0) / all.length;
  let la1 = Infinity, la2 = -Infinity, lo1 = Infinity, lo2 = -Infinity;
  for (const p of all) { la1 = Math.min(la1, p.lat); la2 = Math.max(la2, p.lat); lo1 = Math.min(lo1, p.lng); lo2 = Math.max(lo2, p.lng); }
  const mLat = 300 / 110540, mLng = 300 / (111320 * Math.cos(lat0 * Math.PI / 180));
  const bb = { s: la1 - mLat, n: la2 + mLat, w: lo1 - mLng, e: lo2 + mLng };
  // zoom 18 (~0,5 m/px) salvo vuelos muy grandes: como mucho ~20×20 teselas
  let z = 18;
  while (z > 14 && (Math.floor(lng2x(bb.e, z)) - Math.floor(lng2x(bb.w, z)) + 1) * (Math.floor(lat2y(bb.s, z)) - Math.floor(lat2y(bb.n, z)) + 1) > 400) z--;
  const X0 = Math.floor(lng2x(bb.w, z)), Y0 = Math.floor(lat2y(bb.n, z));
  mapa.z = z; mapa.X0 = X0; mapa.Y0 = Y0; mapa.bb = bb; mapa.lat0 = lat0;
  mapa.mosW = (Math.floor(lng2x(bb.e, z)) - X0 + 1) * 256; mapa.mosH = (Math.floor(lat2y(bb.s, z)) - Y0 + 1) * 256;
  mapa.mPerPx = 156543.03 * Math.cos(lat0 * Math.PI / 180) / 2 ** z;
  mapa.flights = res.flights.map(f => {
    const P = f.points.map(p => ({ t: p.t, x: (lng2x(p.lng, z) - X0) * 256, y: (lat2y(p.lat, z) - Y0) * 256 }));
    const n = Math.max(2, Math.round((f.t1 - f.t0) / DT) + 1), X = new Float32Array(n), Y = new Float32Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const t = f.t0 + i * DT;
      while (j < P.length - 2 && P[j + 1].t < t) j++;
      const a = P[j], b = P[Math.min(j + 1, P.length - 1)], u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
      X[i] = a.x + (b.x - a.x) * u; Y[i] = a.y + (b.y - a.y) * u;
    }
    const gs = (A, sig) => { const k = Math.ceil(3 * sig / DT), out = new Float32Array(A.length); for (let i = 0; i < A.length; i++) { let s = 0, w = 0; for (let q = -k; q <= k; q++) { const v = A[i + q]; if (v === undefined) continue; const ww = Math.exp(-((q * DT) ** 2) / (2 * sig * sig)); s += v * ww; w += ww; } out[i] = s / w; } return out; };
    const SX = gs(X, 0.5), SY = gs(Y, 0.5), V = new Float32Array(n);
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 2); V[i] = Math.hypot(SX[b] - SX[a], SY[b] - SY[a]) * mapa.mPerPx / ((b - a) * DT || 1) * 3.6; }
    // rumbo (0 = norte, horario) desde la ruta suavizada; se mantiene el anterior si va casi parado;
    // desenrollado y suavizado. Zoom del minimapa según la velocidad, muy suavizado.
    const Hd = new Float32Array(n); let prev = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 4), dx = SX[b] - SX[a], dy = SY[b] - SY[a];
      let h = Math.hypot(dx, dy) * mapa.mPerPx / ((b - a) * DT || 1) > 1.2 ? Math.atan2(dx, -dy) : prev;
      h = prev + Math.atan2(Math.sin(h - prev), Math.cos(h - prev)); Hd[i] = prev = h;
    }
    const HS = gs(Hd, 0.35), Z = gs(V.map(v => 60 + v / 3.6 * 5), 1.5);
    return { t0: f.t0, t1: f.t1, X: SX, Y: SY, V, H: HS, Z, home: [SX[0], SY[0]], A: altSamples(res.alt, f.t0, n, gs) };
  });
  mapa.vmax = Math.max(30, ...mapa.flights.map(f => Math.max(...f.V)));
}

/** Altitud del OSD (ALT, m sobre el despegue) en las muestras del vuelo: interpolada entre lecturas (huecos de hasta
    12 s: la ALT parpadea por encima de la alarma de altitud) y suavizada; null si no hay o falta en media ruta. */
function altSamples(AL, t0, n, gs) {
  if (!AL || AL.length < 2) return null;
  const A = new Float32Array(n).fill(NaN);
  let k = 0, got = 0;
  for (let i = 0; i < n; i++) {
    const t = t0 + i * DT;
    while (k < AL.length - 2 && AL[k + 1].t < t) k++;
    const a = AL[k], b = AL[Math.min(k + 1, AL.length - 1)];
    if (t < a.t - 2 || t > b.t + 2 || b.t - a.t > 12) continue;
    const u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    A[i] = a.a + (b.a - a.a) * u; got++;
  }
  if (got < n * 0.5) return null;
  // los huecos que quedan, con el valor más cercano (para el suavizado)
  let last = NaN; for (let i = 0; i < n; i++) { if (isNaN(A[i])) A[i] = last; else last = A[i]; }
  last = NaN; for (let i = n - 1; i >= 0; i--) { if (isNaN(A[i])) A[i] = last; else last = A[i]; }
  return gs(A, 0.6);
}

/** Ruta de un GPX (gpx.js, en el tiempo del GPS: state.tele.off la coloca) en lugar de la del OSD; null la quita y
    vuelve a la del OSD si la había. */
function setGpxTrack(res) {
  const tj = ++tilesJob;   // el relieve de la ruta anterior ya no vale (la lectura del OSD, si sigue, no se toca)
  mapa.gpx = res || null;
  mapa.srcDur = res ? res.dur : null;
  mapa.tiles = null; mapa.tiles3d = null; mapa.elev = null; mapa.tilesReady = null;
  const src = mapa.gpx || mapa.osdRes;
  if (!src) {
    mapa.res = null; mapa.flights = [];
    mapa.status = worker ? 'scan' : 'none';
    computeMoments(); syncMapUI(); requestRender();
    return;
  }
  mapa.res = src;
  buildFlights(src);
  mapa.status = 'found';
  computeMoments(); syncMapUI();
  mapa.tilesReady = loadTiles(tj).then(() => {
    if (tj !== tilesJob) return;
    if (mapa.elev && mapa.flights.some(f => f.A)) computeMoments();
    syncMapUI(); requestRender(); if (state.map.view3d && !state.b.url) enable3D();
  });
  requestRender();
}

/** La ruta del GPS en GPX 1.1: todos los vuelos enteros (sin recortar a los tramos), un trkseg por vuelo. La hora de
    cada punto: start (Date del instante 0 del vídeo, aproximada) + su tiempo en el vídeo. Altura: la del terreno en el
    despegue (relieve) más la ALT del OSD; sin relieve o sin ALT, sin altura. desc va en el archivo tal cual. */
function routeGpx(start, name, desc) {
  const res = mapa.res;
  if (!res || !res.flights || !res.flights.length) return null;
  const off = teleOffRaw(), t0 = start.getTime(), AL = res.alt && res.alt.length >= 2 ? res.alt : null;
  const altAt = t => {   // ALT interpolada (huecos de hasta 12 s, como altSamples); null fuera
    let lo = 0, hi = AL.length - 1;
    if (t < AL[0].t - 2 || t > AL[hi].t + 2) return null;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (AL[m].t <= t) lo = m; else hi = m; }
    const a = AL[lo], b = AL[hi];
    if (b.t - a.t > 12) return null;
    const u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    return a.a + (b.a - a.a) * u;
  };
  const esc = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
  let segs = '';
  res.flights.forEach((f, k) => {
    const F = mapa.flights[k], g = mapa.elev && F ? mapa.elev(F.home[0], F.home[1]) : NaN;
    segs += '<trkseg>\n';
    for (const p of f.points) {
      const a = AL && isFinite(g) ? altAt(p.t) : null;
      segs += `<trkpt lat="${p.lat.toFixed(7)}" lon="${p.lng.toFixed(7)}">${a == null ? '' : `<ele>${(g + a).toFixed(1)}</ele>`}<time>${new Date(t0 + (p.t - off) * 1000).toISOString()}</time></trkpt>\n`;
    }
    segs += '</trkseg>\n';
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="FPV DVR Enhancer" xmlns="http://www.topografix.com/GPX/1/1">\n`
    + `<metadata><name>${esc(name)}</name><desc>${esc(desc)}</desc><time>${start.toISOString()}</time></metadata>\n`
    + `<trk><name>${esc(name)}</name>\n${segs}</trk>\n</gpx>\n`;
}

/** Vuelo del instante t; fuera de todos, el más cercano (antes del despegue se ve el dron en casa,
    después se queda en la última posición). */
/** Desfase de la telemetría (modo cámara): el GPS va en el tiempo del DVR y el vídeo es el de la cámara. */
/** Tiempo de la ruta = tiempo del vídeo + teleOff(). Ruta GPX: su desfase. Ruta del OSD: el retraso medido de su
    rumbo (osdLag) y, en el modo cámara, además el desfase entre el DVR y el vídeo de la cámara. */
const teleOff = () => {
  if (state.tele && state.tele.kind === 'gpx') return state.tele.off || 0;
  return (state.tele && state.tele.file ? state.tele.off || 0 : 0) + (mapa.gpx ? 0 : mapa.osdLag || 0);
};
/** El de teleOff sin el retraso del rumbo (para el GPX exportado: la hora de cada posición tal y como la dio el OSD). */
const teleOffRaw = () => teleOff() - (mapa.gpx || (state.tele && state.tele.kind === 'gpx') ? 0 : mapa.osdLag || 0);
function flightAt(t) {
  t += teleOff();
  let best = null, bd = Infinity;
  for (const f of mapa.flights) {
    const d = t < f.t0 ? f.t0 - t : t > f.t1 ? t - f.t1 : 0;
    if (d < bd) { bd = d; best = f; }
  }
  return best;
}
function sampleF(f, t) {
  t += teleOff();
  const u = Math.min(f.X.length - 1, Math.max(0, (t - f.t0) / DT)), i = Math.floor(u), k = Math.min(i + 1, f.X.length - 1), a = u - i;
  return [f.X[i] + (f.X[k] - f.X[i]) * a, f.Y[i] + (f.Y[k] - f.Y[i]) * a, u];
}

/* ---------- ortofoto ---------- */
/* Fondo del mapa: relieve generado aquí con datos de elevación abiertos (AWS Terrain Tiles / Mapzen, uso libre
   también comercial, sin clave): sombreado, color por altura y curvas de nivel. Sin conexión: cuadrícula. */
/** Carga una imagen; sin conexión (error o 8 s sin respuesta) devuelve null. */
const loadImg = src => new Promise(ok => {
  const im = new Image(), t = setTimeout(() => { im.src = ''; ok(null); }, 8000);
  im.crossOrigin = 'anonymous';
  im.onload = () => { clearTimeout(t); ok(im); }; im.onerror = () => { clearTimeout(t); ok(null); };
  im.src = src;
});
const DEM_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const RELIEF_K = 4;   // el relieve se dibuja a 1/4 de la resolución de la rejilla del minimapa

/** Elevación de la zona (teselas z15) → elev(px, py) en px del minimapa, en metros; null sin conexión. */
async function loadDem() {
  const ZD = 15, { z, X0, Y0, bb } = mapa, k = 2 ** (z - ZD);
  const DX0 = Math.floor(lng2x(bb.w, ZD)), DX1 = Math.floor(lng2x(bb.e, ZD)), DY0 = Math.floor(lat2y(bb.n, ZD)), DY1 = Math.floor(lat2y(bb.s, ZD));
  const c = document.createElement('canvas'); c.width = (DX1 - DX0 + 1) * 256; c.height = (DY1 - DY0 + 1) * 256;
  const g = c.getContext('2d', { willReadFrequently: true });
  const jobs = []; let got = 0;
  for (let x = DX0; x <= DX1; x++) for (let y = DY0; y <= DY1; y++)
    // una tesela que falla (red lenta) se reintenta una vez
    jobs.push(loadImg(DEM_URL(ZD, x, y)).then(im => im || loadImg(DEM_URL(ZD, x, y))).then(im => { if (im) { got++; g.drawImage(im, (x - DX0) * 256, (y - DY0) * 256); } }));
  await Promise.all(jobs);
  if (!got) return null;
  const d = g.getImageData(0, 0, c.width, c.height).data, W = c.width, H = c.height;
  // Teselas que no llegaron: sus píxeles están vacíos (alfa 0) y se leerían como −32768 m (el perfil marcaba
  // «ALT −32766 m» y el relieve salía mal). No cuentan: se usan los vecinos válidos o, si no hay, la media de la zona.
  let sum = 0, cnt = 0;
  for (let i = 0; i < d.length; i += 4 * 97) if (d[i + 3]) { sum += d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768; cnt++; }
  const mean = cnt ? sum / cnt : 0;
  const hAt = (x, y) => { x = Math.max(0, Math.min(W - 1, x)); y = Math.max(0, Math.min(H - 1, y)); const i = (y * W + x) * 4; return d[i + 3] ? d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768 : NaN; };
  return (px, py) => {
    const gx = ((X0 * 256 + px) / k) - DX0 * 256, gy = ((Y0 * 256 + py) / k) - DY0 * 256;
    const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
    const v = [[hAt(x0, y0), (1 - fx) * (1 - fy)], [hAt(x0 + 1, y0), fx * (1 - fy)], [hAt(x0, y0 + 1), (1 - fx) * fy], [hAt(x0 + 1, y0 + 1), fx * fy]];
    let e = 0, w = 0;
    for (const [h, k2] of v) if (!isNaN(h)) { e += h * k2; w += k2; }
    return w > 1e-6 ? e / w : mean;
  };
}

/** Mapa de relieve (canvas a 1/K): color por altura × sombreado (sol al noroeste) + curvas de nivel. grain: grano fino
    (para el vuelo 3D: a ras de suelo da sensación de velocidad). */
function reliefCanvas(elev, K = RELIEF_K, grain = 0) {
  const W = Math.max(2, Math.round(mapa.mosW / K)), H = Math.max(2, Math.round(mapa.mosH / K));
  const E = new Float32Array(W * H);
  let lo = Infinity, hi = -Infinity;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const e = elev((x + 0.5) * K, (y + 0.5) * K); E[y * W + x] = e; if (e < lo) lo = e; if (e > hi) hi = e; }
  const span = Math.max(1, hi - lo), cell = mapa.mPerPx * K;
  const step = [5, 10, 20, 25, 50, 100, 200].find(v => span / v <= 16) || 250;   // ~10–16 curvas en la zona
  const stops = [[0, [122, 160, 98]], [0.4, [196, 196, 140]], [0.75, [190, 160, 120]], [1, [244, 242, 236]]];
  const tint = t => { for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) { const [a, ca] = stops[i - 1], [b, cb] = stops[i], u = (t - a) / (b - a); return ca.map((v, j) => v + (cb[j] - v) * u); } return stops[stops.length - 1][1]; };
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'), img = g.createImageData(W, H), px = img.data;
  const Z = 3, L = [-0.55, -0.55, 0.63], ln = Math.hypot(...L);   // relieve exagerado ×3; sol al noroeste
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, e = E[i];
    const ex = (E[y * W + Math.min(W - 1, x + 1)] - E[y * W + Math.max(0, x - 1)]) / (2 * cell);
    const ey = (E[Math.min(H - 1, y + 1) * W + x] - E[Math.max(0, y - 1) * W + x]) / (2 * cell);
    const nz = 1 / Math.hypot(ex * Z, ey * Z, 1), nx = -ex * Z * nz, ny = -ey * Z * nz;
    const shade = Math.max(0, (nx * L[0] + ny * L[1] + nz * L[2]) / ln);
    let [r, gg, b] = tint((e - lo) / span).map(v => v * (0.3 + 0.95 * shade));
    // curvas de nivel suavizadas: distancia a la curva más cercana en píxeles (desnivel ÷ pendiente por píxel)
    const grad = Math.hypot(ex, ey) * cell, f = e / step, dist = Math.abs(f - Math.round(f)) * step / Math.max(grad, 1e-3);
    const major = Math.round(f) % 5 === 0, w = major ? 1.1 : 0.7, a = Math.max(0, 1 - dist / w) * (major ? 0.5 : 0.32);
    r *= 1 - a; gg *= 1 - a; b *= 1 - a;
    if (grain) { const h = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453, nz2 = 1 + grain * ((h - Math.floor(h)) * 2 - 1); r *= nz2; gg *= nz2; b *= nz2; }
    px[i * 4] = Math.min(255, r); px[i * 4 + 1] = Math.min(255, gg); px[i * 4 + 2] = Math.min(255, b); px[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

async function loadTiles(tj) {
  const elev = await loadDem();
  if (tj !== tilesJob) return;
  mapa.elev = elev;                       // también lo usa el vuelo 3D
  mapa.offline = !elev;
  mapa.tiles = elev ? reliefCanvas(elev) : null;
  // vuelo 3D: el mismo relieve a más resolución (de cerca se veía borroso), hasta 4096 px de lado, con grano fino
  const K3 = Math.max(1, Math.ceil(Math.max(mapa.mosW, mapa.mosH) / 4096));
  mapa.tiles3d = elev && K3 < RELIEF_K ? reliefCanvas(elev, K3, 0.035) : null;
  mapa.attrib = elev ? 'Relieve: Mapzen / AWS Terrain Tiles' : '';
}

/* ---------- dibujo del minimapa ---------- */
const mini = document.createElement('canvas'), mc = mini.getContext('2d');

/** Geometría del minimapa en px de salida (centro y radio de la textura, sombra incluida) o null. */
function mapGeom(oW, oH) {
  if (!state.map.on || !mapa.flights.length) return null;
  const short = Math.min(oW, oH), r = state.map.size * short / 2, m = 0.03 * short + r * 1.12;
  if (state.map.pos) {   // arrastrado a un sitio libre (con la sombra dentro del lienzo)
    const [x, y] = freePlace(state.map.pos, 2 * r * 1.12, 2 * r * 1.12, oW, oH, 0.03 * short);
    return { x: x + r * 1.12, y: y + r * 1.12, r };
  }
  const c = state.map.corner === 'auto' ? autoCorner(oW, oH, r, m) : state.map.corner;
  return { x: c[1] === 'l' ? m : oW - m, y: c[0] === 't' ? m : oH - m, r };
}
/** Esquina «automática»: la que menos OSD tapa (máscara del OSD del análisis), sin pisar el logo. */
let autoCache = null;
function autoCorner(oW, oH, r, m) {
  // tampoco encima del velocímetro ni del perfil (con el vídeo de una cámara, sin OSD, todas las esquinas valen igual)
  // ni encima del recuadro del piloto / vuelo 3D
  const others = [spdGeom(oW, oH), profGeom(oW, oH), boxes(oW, oH).b].filter(Boolean);
  const key = [oW, oH, Math.round(r), osdMaskCanvas, state.logo.on && state.logo.corner, ...others.map(o => [o.x, o.y, o.w, o.h].map(Math.round).join(','))].join('|');
  if (autoCache && autoCache.key === key) return autoCache.c;
  let best = 'br', bv = Infinity;
  const mk = osdMaskCanvas, mw = mk ? mk.width : 0, mh = mk ? mk.height : 0;
  const d = mk ? mk.getContext('2d').getImageData(0, 0, mw, mh).data : null;
  for (const c of ['bl', 'br', 'tl', 'tr']) {
    if (state.logo.on && state.logo.corner === c) continue;
    const cx = (c[1] === 'l' ? m : oW - m) / oW, cy = (c[0] === 't' ? m : oH - m) / oH;
    let v = 0;
    if (d) {
      const rx = r / oW * mw, ry = r / oH * mh, x0 = cx * mw, y0 = cy * mh;
      for (let y = Math.max(0, Math.floor(y0 - ry)); y < Math.min(mh, y0 + ry); y++)
        for (let x = Math.max(0, Math.floor(x0 - rx)); x < Math.min(mw, x0 + rx); x++)
          if (((x - x0) / rx) ** 2 + ((y - y0) / ry) ** 2 <= 1) v += d[(y * mw + x) * 4];
    }
    const px = cx * oW, py = cy * oH, rr = r * 1.12;
    for (const o of others) {
      const nx = Math.max(o.x, Math.min(px, o.x + o.w)), ny = Math.max(o.y, Math.min(py, o.y + o.h));
      if ((nx - px) ** 2 + (ny - py) ** 2 < rr * rr) v += 1e9;
    }
    v += { br: 0, bl: 1, tr: 2, tl: 3 }[c];   // a igualdad: abajo a la derecha
    if (v < bv) { bv = v; best = c; }
  }
  autoCache = { key, c: best };
  return best;
}

/** sq: versión cuadrada para exportar por separado (graficos.js): el mapa ocupa todo el cuadrado, sin anillo. */
function drawMini(t, r, sq = false) {
  const f = flightAt(t);
  if (!f) return false;
  const pad = sq ? 0 : Math.ceil(r * 0.12), S = Math.ceil(2 * (r + pad));
  if (mini.width !== S) { mini.width = mini.height = S; }
  const C = S / 2, ring = Math.max(2, r * 0.07), ri = sq ? r : r - ring;
  const [x, y, u] = sampleF(f, t), i0 = Math.floor(u), i1 = Math.min(i0 + 1, f.X.length - 1), a = u - i0;
  const heading = f.H[i0] + (f.H[i1] - f.H[i0]) * a, zoomM = f.Z[i0] + (f.Z[i1] - f.Z[i0]) * a;
  const k = ri / (zoomM / (state.map.zoom || 1) / mapa.mPerPx), rot = state.map.north ? 0 : -heading;   // zoom: >1 más cerca
  mc.clearRect(0, 0, S, S);
  // sombra y fondo
  if (sq) { mc.fillStyle = '#12161a'; mc.fillRect(0, 0, S, S); }
  else { mc.save(); mc.shadowColor = 'rgba(0,0,0,.55)'; mc.shadowBlur = pad * 0.9; mc.shadowOffsetY = pad * 0.25;
  mc.fillStyle = '#12161a'; mc.beginPath(); mc.arc(C, C, r, 0, 7); mc.fill(); mc.restore(); }
  // mapa (recortado al círculo, girado con el rumbo)
  mc.save(); mc.beginPath(); if (sq) mc.rect(0, 0, S, S); else mc.arc(C, C, ri, 0, 7); mc.clip();
  mc.translate(C, C); mc.rotate(rot); mc.scale(k, k); mc.translate(-x, -y);
  const aerial = mapa.tiles && state.map.bg !== false;
  if (aerial) mc.drawImage(mapa.tiles, 0, 0, mapa.mosW, mapa.mosH);
  else {
    // sin imagen aérea: fondo liso con una línea cada 50 m (se nota el movimiento y la escala)
    const span = (zoomM / (state.map.zoom || 1)) / mapa.mPerPx * 1.6, step = 50 / mapa.mPerPx;
    mc.fillStyle = '#1d2a24'; mc.fillRect(x - span, y - span, 2 * span, 2 * span);
    mc.strokeStyle = 'rgba(255,255,255,.10)'; mc.lineWidth = Math.max(1, r * 0.008) / k; mc.beginPath();
    for (let gx = Math.floor((x - span) / step) * step; gx <= x + span; gx += step) { mc.moveTo(gx, y - span); mc.lineTo(gx, y + span); }
    for (let gy = Math.floor((y - span) / step) * step; gy <= y + span; gy += step) { mc.moveTo(x - span, gy); mc.lineTo(x + span, gy); }
    mc.stroke();
  }
  mc.setTransform(1, 0, 0, 1, 0, 0); mc.fillStyle = 'rgba(8,14,20,.22)'; mc.fillRect(0, 0, S, S);
  mc.translate(C, C); mc.rotate(rot); mc.scale(k, k); mc.translate(-x, -y);
  mc.lineCap = mc.lineJoin = 'round';
  // ruta completa tenue y tramo volado coloreado por velocidad
  mc.strokeStyle = 'rgba(255,255,255,.4)'; mc.lineWidth = r * 0.025 / k; mc.beginPath();
  for (let i = 0; i < f.X.length; i += 2) i ? mc.lineTo(f.X[i], f.Y[i]) : mc.moveTo(f.X[i], f.Y[i]);
  mc.stroke();
  mc.lineWidth = r * 0.045 / k;
  const n = Math.floor(u);
  for (let i = 1; i <= n; i++) { mc.strokeStyle = `hsl(${(0.62 - 0.62 * Math.min(1, f.V[i] / mapa.vmax)) * 360},100%,55%)`; mc.beginPath(); mc.moveTo(f.X[i - 1], f.Y[i - 1]); mc.lineTo(f.X[i], f.Y[i]); mc.stroke(); }
  mc.fillStyle = '#22dd66'; mc.strokeStyle = '#fff'; mc.lineWidth = r * 0.02 / k;
  mc.beginPath(); mc.arc(f.home[0], f.home[1], r * 0.05 / k, 0, 7); mc.fill(); mc.stroke();
  drawOnMini(mc, k, r, ri, sq);
  mc.restore();
  if (sq) {   // cuadrado: norte en el borde, casa en el borde si queda fuera, créditos abajo
    const hx0 = (f.home[0] - x) * k, hy0 = (f.home[1] - y) * k, cs = Math.cos(rot), sn = Math.sin(rot);
    const hx = hx0 * cs - hy0 * sn, hy = hx0 * sn + hy0 * cs, lim = C - ring * 0.6, out = Math.max(Math.abs(hx), Math.abs(hy));
    if (out > lim) { mc.fillStyle = '#22dd66'; mc.strokeStyle = '#fff'; mc.lineWidth = Math.max(1, r * 0.01); mc.beginPath(); mc.arc(C + hx / out * lim, C + hy / out * lim, ring * 0.32, 0, 7); mc.fill(); mc.stroke(); }
    const na = -Math.PI / 2 + rot, nd = Math.min(C / Math.max(Math.abs(Math.cos(na)), Math.abs(Math.sin(na))), C * 1.5) - ring * 0.75;
    mc.fillStyle = 'rgba(14,16,20,.75)'; mc.beginPath(); mc.arc(C + Math.cos(na) * nd, C + Math.sin(na) * nd, ring * 0.62, 0, 7); mc.fill();
    mc.fillStyle = '#fff'; mc.font = `700 ${ring * 0.78}px system-ui, sans-serif`; mc.textAlign = 'center'; mc.textBaseline = 'middle';
    mc.fillText('N', C + Math.cos(na) * nd, C + Math.sin(na) * nd);
    mc.font = `${ring * 0.42}px system-ui, sans-serif`; mc.fillStyle = 'rgba(255,255,255,.7)';
    mc.fillText(aerial ? '© Mapzen' : '', C, S - ring * 0.5);
  } else {
  // anillo, casa fuera del mapa, norte
  mc.lineWidth = ring; mc.strokeStyle = 'rgba(14,16,20,.92)'; mc.beginPath(); mc.arc(C, C, r - ring / 2, 0, 7); mc.stroke();
  mc.lineWidth = Math.max(1, r * 0.012); mc.strokeStyle = 'rgba(255,255,255,.75)'; mc.beginPath(); mc.arc(C, C, ri, 0, 7); mc.stroke();
  const hx0 = (f.home[0] - x) * k, hy0 = (f.home[1] - y) * k, cs = Math.cos(rot), sn = Math.sin(rot);
  const hx = hx0 * cs - hy0 * sn, hy = hx0 * sn + hy0 * cs, hd = Math.hypot(hx, hy);
  if (hd > ri) { mc.fillStyle = '#22dd66'; mc.beginPath(); mc.arc(C + hx / hd * (r - ring / 2), C + hy / hd * (r - ring / 2), ring * 0.34, 0, 7); mc.fill(); }
  const na = -Math.PI / 2 + rot;
  mc.fillStyle = '#fff'; mc.font = `700 ${ring * 0.78}px system-ui, sans-serif`; mc.textAlign = 'center'; mc.textBaseline = 'middle';
  mc.fillText('N', C + Math.cos(na) * (r - ring / 2), C + Math.sin(na) * (r - ring / 2));
  mc.font = `${ring * 0.42}px system-ui, sans-serif`; mc.fillStyle = 'rgba(255,255,255,.7)';
  mc.fillText(aerial ? '© Mapzen' : '', C, C + r - ring / 2);
  }
  // dron (flecha hacia el rumbo)
  const A = r * 0.09;
  mc.save(); mc.translate(C, C); mc.rotate(state.map.north ? heading : 0);
  mc.fillStyle = '#ffb020'; mc.strokeStyle = '#000'; mc.lineWidth = Math.max(1, r * 0.012);
  mc.beginPath(); mc.moveTo(0, -A * 1.3); mc.lineTo(A * 0.9, A); mc.lineTo(0, A * 0.45); mc.lineTo(-A * 0.9, A); mc.closePath(); mc.fill(); mc.stroke();
  mc.restore();
  return true;
}

/** Dibuja el minimapa y el perfil de altitud del instante t (segundos de vídeo) y los sube al renderer. Devuelve la
    geometría para render() ({ c: minimapa, p: perfil }) o null. */
/** Una pieza suelta para exportarla por separado (graficos.js): 'mini' (S×S), 'prof' (w×h) o 'spd' (d×d), en el
    instante t del vídeo. Devuelve su lienzo (transparente fuera de la pieza) o null si en t no hay ruta. */
/** sq: versión cuadrada del minimapa (MP4, sin transparencia); si no, la redonda con su sombra (MOV transparente). */
function drawGraphic(kind, t, w, h, sq = true) {
  if (kind === 'mini') return (sq ? drawMini(t, Math.floor(w / 2), true) : drawMini(t, Math.floor(w / 2 / 1.12) - 1)) ? mini : null;
  if (kind === 'prof') return profAvailable() && drawProfile(t, w, h) ? prof : null;
  if (kind === 'spd') return drawSpeedo(t, w) ? spd : null;
  return null;
}
function prepareMap(R, t, oW, oH) {
  const g = mapGeom(oW, oH), okMap = !!g && drawMini(t, g.r);
  R.setMap(okMap ? mini : null);
  const pg = profGeom(oW, oH), okProf = !!pg && drawProfile(t, pg.w, pg.h);
  if (R.setProfile) R.setProfile(okProf ? prof : null);
  const sg = spdGeom(oW, oH), okSpd = !!sg && drawSpeedo(t, sg.w);
  if (R.setSpeedo) R.setSpeedo(okSpd ? spd : null);
  const hud = drawHud(t, oW, oH);   // marcas (siempre) y puntos de interés (con ruta GPS)
  if (R.setHud) R.setHud(hud);
  if (!okMap && !okProf && !okSpd && !hud) return null;
  return { c: okMap ? [g.x, g.y, mini.width / 2] : null, p: okProf ? [pg.x, pg.y, pg.w, pg.h] : null, s: okSpd ? [sg.x, sg.y, sg.w, sg.h] : null, h: !!hud };
}

/* Aspecto de las piezas (perfil, velocímetro): sobrio, como las apps de telemetría que quedan bien: panel oscuro
   translúcido con un filo claro, líneas finas blancas, tipografía del sistema (seminegrita) y etiquetas pequeñas en
   mayúsculas espaciadas. Sin degradados de colores ni brillos; un solo acento para la máxima. */
const W_FONT = 'system-ui, -apple-system, "SF Pro Display", "Segoe UI", Roboto, sans-serif';
function glassPanel(g, x, y, w, h, r) {
  g.fillStyle = 'rgba(16, 17, 19, 0.46)'; g.beginPath(); g.roundRect(x, y, w, h, r); g.fill();
  g.strokeStyle = 'rgba(255, 255, 255, 0.16)'; g.lineWidth = Math.max(1, Math.min(w, h) * 0.006);
  g.beginPath(); g.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, r); g.stroke();
}
function label(g, txt, x, y, size, align = 'left') {
  g.font = `600 ${Math.round(size)}px ${W_FONT}`; g.fillStyle = 'rgba(255, 255, 255, 0.62)'; g.textAlign = align;
  if (g.letterSpacing !== undefined) g.letterSpacing = `${(size * 0.12).toFixed(1)}px`;
  g.fillText(txt, x, y);
  if (g.letterSpacing !== undefined) g.letterSpacing = '0px';
}
/* ---------- perfil de altitud (vuelos de montaña): terreno a lo largo de la ruta y altura del dron ---------- */
const prof = document.createElement('canvas'), pc = prof.getContext('2d');
/** ¿Hay con qué dibujarlo? El relieve (altura del terreno) o la ALT del OSD. */
function profAvailable() { return mapa.flights.length > 0 && (!!mapa.elev || mapa.flights.some(f => f.A)); }
/** Rectángulo del perfil en px de salida: abajo en el centro (o donde se arrastró). */
function profGeom(oW, oH) {
  if (!state.map.profile || !profAvailable()) return null;
  const short = Math.min(oW, oH), m = 0.03 * short;
  const k = state.map.profSize || 1;   // tamaño (deslizador o rueda sobre el perfil)
  const w = Math.round(Math.min(oW - 2 * m, oW * (oW > oH ? 0.42 : 0.84) * k)), h = Math.round(Math.min(w * 0.26, oH * 0.22 * k, oH - 2 * m));
  let x = (oW - w) / 2, y = oH - m - h;
  if (state.map.profPos) [x, y] = freePlace(state.map.profPos, w, h, oW, oH, m);
  return { x: Math.round(x), y: Math.round(y), w, h };
}
/** Datos de un vuelo (en caché): terreno bajo la ruta y altura del dron (despegue + ALT), extremos y desnivel. */
const profCache = new Map();
function profData(f) {
  const c = profCache.get(f);
  if (c && c.elev === mapa.elev && c.alt === (state.map.altOsd !== false)) return c;
  const n = f.X.length, E = mapa.elev, useA = !!f.A && state.map.altOsd !== false;
  const ground = E ? Float32Array.from({ length: n }, (_, i) => E(f.X[i], f.Y[i])) : null;
  const base = E ? E(f.home[0], f.home[1]) : 0;
  const drone = useA ? Float32Array.from({ length: n }, (_, i) => base + f.A[i]) : null;
  const alt = drone || ground;
  let lo = Infinity, hi = -Infinity;
  for (const a of [ground, drone]) if (a) for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; }
  // desnivel acumulado: subidas de la altura suavizada (1 s), sin contar el ruido de unos pocos metros
  let climb = 0, ref = null;
  for (let i = 0; i < n; i++) {
    let s = 0, k = 0; for (let q = Math.max(0, i - 2); q <= Math.min(n - 1, i + 2); q++) { s += alt[q]; k++; }
    const v = s / k;
    if (ref === null) ref = v; else if (v > ref + 3) { climb += v - ref; ref = v; } else if (v < ref - 3) ref = v;
  }
  const d = { elev: mapa.elev, alt: state.map.altOsd !== false, ground, drone, lo, hi, climb, top: hi };
  profCache.set(f, d);
  return d;
}
/** Dibuja el perfil del instante t en un canvas de w×h (px de salida). */
function drawProfile(t, w, h) {
  const f = flightAt(t); if (!f) return false;
  const D = profData(f), alt = D.drone || D.ground; if (!alt) return false;
  if (prof.width !== w || prof.height !== h) { prof.width = w; prof.height = h; }
  const g = pc, n = alt.length;
  g.clearRect(0, 0, w, h);
  glassPanel(g, 0, 0, w, h, h * 0.16);
  const pad = h * 0.12, x0 = pad, x1 = w - pad, y0 = h * 0.46, y1 = h - pad * 0.9;
  const span = Math.max(10, D.hi - D.lo), lo = D.lo - span * 0.08, hi = D.hi + span * 0.08;
  const X = i => x0 + (i / Math.max(1, n - 1)) * (x1 - x0), Y = v => y1 - (v - lo) / (hi - lo) * (y1 - y0);
  const sm = (a, i) => { let s = 0, k = 0; for (let q = Math.max(0, i - 3); q <= Math.min(n - 1, i + 3); q++) { s += a[q]; k++; } return s / k; };
  const [, , u] = sampleF(f, t), ui = Math.max(0, Math.min(n - 1, u)), step = Math.max(1, Math.floor(n / 500));
  const trace = (a, from, to) => { g.moveTo(X(from), Y(sm(a, from))); for (let i = from + step; i < to; i += step) g.lineTo(X(i), Y(sm(a, i))); g.lineTo(X(to), Y(sm(a, to))); };
  // terreno (si lo hay) como una sombra plana bajo la línea
  if (D.ground) {
    g.beginPath(); trace(D.ground, 0, n - 1); g.lineTo(X(n - 1), y1); g.lineTo(X(0), y1); g.closePath();
    g.fillStyle = 'rgba(255, 255, 255, 0.10)'; g.fill();
  }
  const line = D.drone || D.ground, upto = Math.max(1, Math.round(ui));
  g.lineJoin = 'round'; g.lineCap = 'round'; g.lineWidth = Math.max(1.5, h * 0.014);
  g.strokeStyle = 'rgba(255, 255, 255, 0.32)'; g.beginPath(); trace(line, upto, n - 1); g.stroke();
  g.strokeStyle = 'rgba(255, 255, 255, 0.95)'; g.beginPath(); trace(line, 0, upto); g.stroke();
  // cima: banderita en el punto más alto
  let iTop = 0; for (let i = 1; i < n; i++) if (line[i] > line[iTop]) iTop = i;
  const fx = Math.round(X(iTop)) + 0.5, fy = Y(sm(line, iTop)), fh = h * 0.15;
  g.strokeStyle = 'rgba(255, 255, 255, 0.85)'; g.lineWidth = Math.max(1, h * 0.008);
  g.beginPath(); g.moveTo(fx, fy - h * 0.015); g.lineTo(fx, fy - fh); g.stroke();
  g.fillStyle = '#ff8a3d'; g.beginPath(); g.moveTo(fx, fy - fh); g.lineTo(fx + fh * 0.5, fy - fh * 0.83); g.lineTo(fx, fy - fh * 0.66); g.closePath(); g.fill();
  // línea base y cursor
  g.strokeStyle = 'rgba(255, 255, 255, 0.12)'; g.lineWidth = 1; g.beginPath(); g.moveTo(x0, y1 + 0.5); g.lineTo(x1, y1 + 0.5); g.stroke();
  const i0 = Math.floor(ui), i1 = Math.min(n - 1, i0 + 1), a = ui - i0, vNow = alt[i0] + (alt[i1] - alt[i0]) * a, xn = X(ui), yn = Y(sm(line, Math.round(ui)));
  g.strokeStyle = 'rgba(255, 255, 255, 0.45)'; g.lineWidth = 1; g.beginPath(); g.moveTo(xn + 0.5, y0); g.lineTo(xn + 0.5, y1); g.stroke();
  g.fillStyle = 'rgba(0, 0, 0, 0.45)'; g.beginPath(); g.arc(xn, yn, Math.max(4, h * 0.042), 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fff'; g.beginPath(); g.arc(xn, yn, Math.max(2.5, h * 0.026), 0, Math.PI * 2); g.fill();
  // cifras: ALT grande a la izquierda; MAX y GAIN a la derecha
  g.textBaseline = 'alphabetic'; g.shadowColor = 'rgba(0, 0, 0, 0.35)'; g.shadowBlur = h * 0.03;
  const ls = h * 0.075, yl = pad + ls * 0.85, yv = yl + h * 0.21;
  label(g, D.drone ? 'ALT' : 'ELEV', x0, yl, ls);   // sin ALT en el OSD: la altura del terreno bajo el dron
  const num = String(Math.round(vNow));
  g.font = `600 ${Math.round(h * 0.2)}px ${W_FONT}`; g.fillStyle = '#fff'; g.textAlign = 'left'; g.fillText(num, x0, yv);
  const nw = g.measureText(num).width;
  g.font = `500 ${Math.round(h * 0.1)}px ${W_FONT}`; g.fillStyle = 'rgba(255, 255, 255, 0.7)'; g.fillText(' m', x0 + nw, yv);
  const stat = (lab, val, x) => { label(g, lab, x, yl, ls, 'right'); g.font = `600 ${Math.round(h * 0.12)}px ${W_FONT}`; g.fillStyle = '#fff'; g.textAlign = 'right'; g.fillText(val, x, yv - h * 0.02); };
  const gain = `+${Math.round(D.climb)} m`, top = `${Math.round(D.top)} m`;
  g.font = `600 ${Math.round(h * 0.12)}px ${W_FONT}`;
  const gw = Math.max(g.measureText(gain).width, ls * 3);
  stat('GAIN', gain, x1);
  stat('MAX', top, x1 - gw - h * 0.22);
  g.shadowBlur = 0;
  return true;
}

function profWheel(dy) {
  state.map.profSize = Math.min(1.8, Math.max(0.5, (state.map.profSize || 1) * Math.exp(-dy * 0.0015)));
  profSizeSync(+state.map.profSize.toFixed(2)); saveMap(); requestRender();
}
/* ---------- velocímetro: esfera con la velocidad del GPS, el arco coloreado como la ruta y la máxima del vuelo ---------- */
const spd = document.createElement('canvas'), sc = spd.getContext('2d');
/** Cuadrado del velocímetro en px de salida: abajo a la derecha (o donde se arrastró). */
function spdGeom(oW, oH) {
  if (!state.map.speedo || !mapa.flights.length) return null;
  const short = Math.min(oW, oH), m = 0.03 * short;
  const d = Math.round(Math.min(short * 0.24 * (state.map.speedoSize || 1), short - 2 * m));
  let x = oW - m - d, y = oH - m - d;
  if (state.map.speedoPos) [x, y] = freePlace(state.map.speedoPos, d, d, oW, oH, m);
  return { x: Math.round(x), y: Math.round(y), w: d, h: d };
}
const vmaxOf = new WeakMap();
function drawSpeedo(t, d) {
  const f = flightAt(t); if (!f) return false;
  if (spd.width !== d) { spd.width = d; spd.height = d; }
  const g = sc, n = f.V.length, [, , u] = sampleF(f, t), i0 = Math.max(0, Math.min(n - 1, Math.floor(u))), i1 = Math.min(n - 1, i0 + 1), a = u - i0;
  const v = Math.max(0, f.V[i0] + (f.V[i1] - f.V[i0]) * a);
  if (!vmaxOf.has(f)) vmaxOf.set(f, f.V.reduce((m, x) => Math.max(m, x), 0));
  const vTop = vmaxOf.get(f), scale = Math.max(60, Math.ceil(vTop * 1.1 / 20) * 20);
  const c = d / 2, a0 = 0.75 * Math.PI, sweep = 1.5 * Math.PI, ang = x => a0 + Math.min(1, x / scale) * sweep;
  g.clearRect(0, 0, d, d);
  // disco de cristal oscuro con su filo
  g.fillStyle = 'rgba(16, 17, 19, 0.46)'; g.beginPath(); g.arc(c, c, c - 1, 0, Math.PI * 2); g.fill();
  g.strokeStyle = 'rgba(255, 255, 255, 0.16)'; g.lineWidth = Math.max(1, d * 0.006); g.beginPath(); g.arc(c, c, c - 1.5, 0, Math.PI * 2); g.stroke();
  // anillo fino: pista tenue y la velocidad en blanco
  const ra = d * 0.39, lw = Math.max(2, d * 0.03);
  g.lineCap = 'round'; g.lineWidth = lw;
  g.strokeStyle = 'rgba(255, 255, 255, 0.14)'; g.beginPath(); g.arc(c, c, ra, a0, a0 + sweep); g.stroke();
  if (v > 0.5) { g.strokeStyle = 'rgba(255, 255, 255, 0.95)'; g.beginPath(); g.arc(c, c, ra, a0, ang(v)); g.stroke(); }
  // la máxima del vuelo: un punto de acento sobre el anillo
  const tm = ang(vTop);
  g.fillStyle = '#ff8a3d'; g.beginPath(); g.arc(c + Math.cos(tm) * ra, c + Math.sin(tm) * ra, lw * 0.42, 0, Math.PI * 2); g.fill();
  // cifra, unidad y máxima
  g.textAlign = 'center'; g.textBaseline = 'alphabetic'; g.shadowColor = 'rgba(0, 0, 0, 0.35)'; g.shadowBlur = d * 0.02;
  g.font = `600 ${Math.round(d * 0.27)}px ${W_FONT}`; g.fillStyle = '#fff'; g.fillText(String(Math.round(v)), c, c + d * 0.08);
  label(g, 'KM/H', c, c + d * 0.19, d * 0.058, 'center');
  label(g, `MAX ${Math.round(vTop)}`, c, c + d * 0.4, d * 0.055, 'center');
  g.shadowBlur = 0;
  return true;
}

function spdHit(x, y, oW, oH) { const g = spdGeom(oW, oH); return !!g && Math.hypot(x - (g.x + g.w / 2), y - (g.y + g.h / 2)) <= g.w / 2; }
function spdMoveTo(x, y, oW, oH) { state.map.speedoPos = [Math.min(1, Math.max(0, x / oW)), Math.min(1, Math.max(0, y / oH))]; requestRender(); }
function spdWheel(dy) {
  state.map.speedoSize = Math.min(1.8, Math.max(0.5, (state.map.speedoSize || 1) * Math.exp(-dy * 0.0015)));
  spdSizeSync(+state.map.speedoSize.toFixed(2)); saveMap(); requestRender();
}
function profHit(x, y, oW, oH) { const g = profGeom(oW, oH); return !!g && x >= g.x && y >= g.y && x <= g.x + g.w && y <= g.y + g.h; }
/** Mientras se arrastra: el centro del perfil en (x, y) px de salida. */
function profMoveTo(x, y, oW, oH) { state.map.profPos = [Math.min(1, Math.max(0, x / oW)), Math.min(1, Math.max(0, y / oH))]; requestRender(); }

/* ---------- interfaz (pestaña Mapa) ---------- */
function fmtDur(s) { const m = Math.floor(s / 60), r = Math.round(s % 60); return m ? `${m} min ${r} s` : `${r} s`; }
function syncMapUI() {
  const st = $('#mapStatus');
  if (!st) return;
  const T = {
    idle: 'Carga un DVR: la posición GPS se busca en el OSD mientras se analiza la señal.',
    scan: 'Buscando la posición GPS en el OSD…',
    reading: 'Posición GPS encontrada en el OSD. Leyendo la ruta…',
    none: 'No se ha encontrado la posición GPS en el OSD de este vídeo. Mira «Cómo activarlo» o carga una ruta GPX.',
    na: 'Este navegador no puede leer el OSD (necesita Web Workers y OffscreenCanvas).',
    error: 'No se pudo leer el OSD de este vídeo.',
  };
  if (mapa.status === 'found' && mapa.gpx) {
    const dur = mapa.flights.reduce((s, f) => s + f.t1 - f.t0, 0), n = mapa.flights.length;
    st.textContent = `Ruta GPX: ${fmtDur(dur)}${n > 1 ? ` en ${n} tramos` : ''}.`;
  } else if (mapa.status === 'found') {
    const dur = mapa.flights.reduce((s, f) => s + f.t1 - f.t0, 0);
    const clock = x => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
    st.textContent = `Posición GPS encontrada: ${mapa.flights.length === 1 ? '1 vuelo' : mapa.flights.length + ' vuelos'}, ${fmtDur(dur)} con posición (${mapa.flights.map(f => clock(f.t0) + '–' + clock(f.t1)).join(', ')}).`;
  } else st.textContent = T[mapa.status] || '';
  st.classList.toggle('hidden', mapa.status === 'found' && state.map.on);
  $('#mapOpts').classList.toggle('hidden', mapa.status !== 'found' || !state.map.on);
  $('#row3d').classList.toggle('hidden', !ENABLED || mapa.status !== 'found');
  $('#rowMap').classList.toggle('hidden', !ENABLED);
  $('#mapNeed').classList.toggle('hidden', mapa.status === 'found');
  if (mapa.status === 'none') $('#mapNeed details').open = true;
  $('#gpsReportP').classList.toggle('hidden', mapa.status !== 'none');
  $('#mapOn').disabled = mapa.status !== 'found';
  $('#mapOn').checked = state.map.on && mapa.status === 'found';
  dispatchEvent(new Event('mapastatus'));   // la tarjeta del vídeo de la cámara (Imagen) sigue la lectura del GPS
  $('#profRow').classList.toggle('hidden', !ENABLED || mapa.status !== 'found' || !profAvailable());
  $('#profOn').checked = !!state.map.profile;
  $('#profOpts').classList.toggle('hidden', !state.map.profile || mapa.status !== 'found' || !profAvailable());
  $('#spdRow').classList.toggle('hidden', !ENABLED || mapa.status !== 'found');
  $('#spdOn').checked = !!state.map.speedo;
  $('#spdOpts').classList.toggle('hidden', !state.map.speedo || mapa.status !== 'found');
  $('#mapNorth').checked = state.map.north;
  $('#mapBg').checked = state.map.bg !== false; $('#bg3d').checked = state.map.bg !== false;
}
if (ENABLED) $('#mapSection').classList.remove('hidden');

/* ---------- segunda vista: vídeo del piloto o vuelo en 3D ---------- */
async function enable3D() {
  if (!mapa.flights.length) return;
  busy(true, 'Preparando el vuelo en 3D…');
  try { if (mapa.tilesReady) await mapa.tilesReady; await init3D(); }
  catch (e) { busy(false); console.warn('[3d]', e); toast('No se pudo preparar la vista 3D: ' + e.message, 'error', 'Vuelo 3D'); return; }
  busy(false);
  if (setVirtualB(true, VIEW3D_W, VIEW3D_H)) { state.map.view3d = true; saveMap(); track('map_3d_on'); }
  syncCam3D();
}
function syncCam3D() {
  setCam3D(state.map.cam3d);
  $('#cam3dSeg').classList.toggle('hidden', !state.b.virtual || !!state.b.url);
  $('#bg3dRow').classList.toggle('hidden', !state.b.virtual || !!state.b.url);
  $('#data3dRow').classList.toggle('hidden', !state.b.virtual || !!state.b.url);
  $('#data3d').checked = state.map.data3d !== false;
  // altura del OSD: solo si se ha leído la ALT (opcional en el OSD)
  $('#alt3dRow').classList.toggle('hidden', !state.b.virtual || !!state.b.url || !mapa.flights.some(f => f.A));
  $('#alt3d').checked = state.map.altOsd !== false;
  $$('#cam3dSeg button').forEach(b => b.classList.toggle('active', b.dataset.cam === state.map.cam3d));
}
$('#cam3dSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.map.cam3d = b.dataset.cam; saveMap(); syncCam3D(); requestRender();
});
$('#on3d').addEventListener('change', e => {
  if (e.target.checked) enable3D().then(() => { e.target.checked = !!state.b.virtual; });
  else { setVirtualB(false); state.map.view3d = false; saveMap(); syncCam3D(); }
});
const saveMap = () => store.set('mapa', state.map);
/** Relieve o cuadrícula (mismo ajuste para el minimapa y el vuelo 3D). */
function setBg(on) { state.map.bg = on; saveMap(); $('#mapBg').checked = on; $('#bg3d').checked = on; requestRender(); }
$('#mapBg').addEventListener('change', e => setBg(e.target.checked));
$('#bg3d').addEventListener('change', e => setBg(e.target.checked));
// datos del vuelo 3D (velocidad, distancia a casa, altura): se pueden quitar
$('#data3d').addEventListener('change', e => { state.map.data3d = e.target.checked; saveMap(); requestRender(); });
// Altura del OSD en el vuelo 3D: cambia la ruta, así que se rehace la escena
$('#alt3d').addEventListener('change', async e => {
  state.map.altOsd = e.target.checked; saveMap();
  dispose3D(); await init3D().catch(err => console.warn('[3d]', err)); requestRender();
});
$('#mapOn').addEventListener('change', e => { state.map.on = e.target.checked; saveMap(); syncMapUI(); requestRender(); });
$('#profOn').addEventListener('change', e => { state.map.profile = e.target.checked; saveMap(); syncMapUI(); requestRender(); track('map_profile', { on: e.target.checked }); });
$('#profReset').addEventListener('click', () => { state.map.profPos = null; saveMap(); requestRender(); });
$('#spdOn').addEventListener('change', e => { state.map.speedo = e.target.checked; saveMap(); syncMapUI(); requestRender(); track('map_speedo', { on: e.target.checked }); });
$('#spdReset').addEventListener('click', () => { state.map.speedoPos = null; saveMap(); requestRender(); });
const spdSizeSync = bindPair($('#spdSize'), $('#spdSizeNum'), () => state.map.speedoSize || 1, v => { state.map.speedoSize = v; saveMap(); requestRender(); });
const profSizeSync = bindPair($('#profSize'), $('#profSizeNum'), () => state.map.profSize || 1, v => { state.map.profSize = v; saveMap(); requestRender(); });
$('#mapNorth').addEventListener('change', e => { state.map.north = e.target.checked; saveMap(); requestRender(); });
// el minimapa se coloca arrastrándolo; esto vuelve a la esquina automática (la que menos OSD tapa)
$('#mapAutoPos').addEventListener('click', () => { state.map.corner = 'auto'; state.map.pos = null; saveMap(); requestRender(); });
bindPair($('#mapSize'), $('#mapSizeNum'), () => state.map.size, v => { state.map.size = v; saveMap(); requestRender(); });
const mapZoomSync = bindPair($('#mapZoom'), $('#mapZoomNum'), () => state.map.zoom || 1, v => { state.map.zoom = v; saveMap(); requestRender(); });

/* ---------- arrastrar y rueda sobre el minimapa en la vista previa (x, y en px de salida) ---------- */
function mapHit(x, y, oW, oH) { const g = mapGeom(oW, oH); return !!g && Math.hypot(x - g.x, y - g.y) <= g.r; }
/** Mientras se arrastra: el centro del minimapa en (x, y) px de salida (posición libre). */
function mapMoveTo(x, y, oW, oH) {
  state.map.pos = [Math.min(1, Math.max(0, x / oW)), Math.min(1, Math.max(0, y / oH))];
  requestRender();
}
function mapDragEnd() { saveMap(); syncMapUI(); }
function mapWheel(dy) {
  state.map.zoom = Math.min(4, Math.max(0.3, (state.map.zoom || 1) * Math.exp(-dy * 0.0015)));
  mapZoomSync(+state.map.zoom.toFixed(2)); saveMap(); requestRender();
}
syncMapUI();

export { setGpxTrack, routeGpx, computeMoments, drawGraphic, profAvailable, mapa, momentsProgress, osdScanStart, profGeom, profHit, profMoveTo, profWheel, spdGeom, spdHit, spdMoveTo, spdWheel, prepareMap, mapGeom, flightAt, sampleF, mapHit, mapMoveTo, mapDragEnd, mapWheel };
