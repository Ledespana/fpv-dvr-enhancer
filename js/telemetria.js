/* ==========================================================================
   Modo cámara (beta): «Usar el vídeo de la cámara» (pestaña Imagen). Con el DVR de las gafas abierto y su GPS leído,
   el vídeo de la cámara del dron (DJI O4 Pro, GoPro…) pasa a ser la imagen y el DVR se queda como fuente del GPS.
   --------------------------------------------------------------------------
   · tiempo del DVR = tiempo de la cámara + state.tele.off: flightAt / sampleF (mapa.js) lo aplican, así que el
     minimapa, el perfil, el velocímetro, el vuelo 3D, los mejores momentos y la exportación van a la vez.
   · Sincronización automática al cambiar: el DVR es la imagen en directo de la misma cámara, así que se mueven igual.
     Curvas de movimiento de los dos (miniaturas cada 0,2 s, en log y sin la tendencia lenta) y el desfase con más
     correlación. Coloca la barra «GPS» de la línea de tiempo; si no cuadra, se arrastra (como la cámara del piloto).
   · El GPS siempre sale del DVR de las gafas (no del vídeo de la cámara).
   ========================================================================== */
import { loadFile } from './carga.js';
import { state } from './estado.js';
import { makeSampleReader } from './exportar.js';
import { computeMoments, mapa } from './mapa.js';
import { requestRender } from './reproduccion.js';
import { $, toast, video } from './ui-util.js';

const SFPS = 5, STEP = 1 / SFPS, TW = 48, TH = 27;
let job = 0;
let camCurve = null;   // { file, m } movimiento del vídeo de la cámara, una muestra cada 0,2 s

/** Recorre los fotogramas de un vídeo (VideoDecoder) y llama a onFrame(frame, t) unas 5 veces por segundo (el frame
    se cierra después). Devuelve false si se canceló o falló. */
async function eachFrame(file, info, onFrame, onProgress, my) {
  const V = info.video, S = V.samples, ts = V.timescale;
  let err = null, next = -1;
  const dec = new VideoDecoder({
    output: f => {
      try {
        if (my !== job) return;
        const t = f.timestamp / 1e6;
        if (t >= next) { next = t + STEP * 0.9; onFrame(f, t); }
      } finally { f.close(); }
    },
    error: e => { err = e; },
  });
  dec.configure({ codec: V.codec, codedWidth: V.width, codedHeight: V.height, description: V.description });
  const read = makeSampleReader(file, S);
  for (let i = 0; i < S.length; i++) {
    if (my !== job || err) { try { dec.close(); } catch { /* ya cerrado */ } return false; }
    while (dec.decodeQueueSize > 8) await new Promise(r => dec.addEventListener('dequeue', r, { once: true }));
    const sm = S[i];
    dec.decode(new EncodedVideoChunk({ type: sm.is_sync ? 'key' : 'delta', timestamp: Math.round(sm.cts * 1e6 / ts), duration: Math.round(sm.duration * 1e6 / ts), data: await read(i) }));
    if (i % 90 === 0) { onProgress(i / S.length); await new Promise(r => setTimeout(r, 0)); }
  }
  try { await dec.flush(); dec.close(); } catch { return false; }
  return my === job && !err;
}

/** Curva de movimiento: diferencia media entre miniaturas grises (48×27) de muestras seguidas, cada 0,2 s. */
function motionMeter() {
  const cv = new OffscreenCanvas(TW, TH), ctx = cv.getContext('2d', { willReadFrequently: true });
  let prev = null;
  const out = [];
  return {
    push(f, t) {
      ctx.drawImage(f, 0, 0, TW, TH);
      const d = ctx.getImageData(0, 0, TW, TH).data, g = new Float32Array(TW * TH);
      for (let i = 0, k = 0; i < g.length; i++, k += 4) g[i] = d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114;
      if (prev) { let s = 0; for (let i = 0; i < g.length; i++) s += Math.abs(g[i] - prev[i]); out.push({ t, m: s / g.length }); }
      prev = g;
    },
    curve: () => out,
  };
}
/** Curva {t, m}[] → muestras cada 0,2 s desde 0 (NaN donde no hay), en log, sin la tendencia lenta y normalizada. */
function binned(pts, dur) {
  const n = Math.max(1, Math.ceil(dur / STEP)), A = new Float32Array(n).fill(NaN);
  for (const p of pts) { const i = Math.round(p.t / STEP); if (i >= 0 && i < n) A[i] = Math.log(0.5 + p.m); }
  // sin la tendencia lenta (media móvil de ±1 s): quedan los cambios bruscos (giros, sacudidas), que dan un pico
  // de correlación estrecho y preciso; un crucero largo y suave casi no cuenta
  const R = 5, H = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (isNaN(A[i])) continue;
    let ss = 0, cc = 0;
    for (let k = Math.max(0, i - R); k <= Math.min(n - 1, i + R); k++) if (!isNaN(A[k])) { ss += A[k]; cc++; }
    H[i] = A[i] - ss / cc;
  }
  A.set(H);
  let s = 0, s2 = 0, c = 0;
  for (const v of A) if (!isNaN(v)) { s += v; s2 += v * v; c++; }
  const mu = c ? s / c : 0, sd = c ? Math.sqrt(Math.max(1e-9, s2 / c - mu * mu)) : 1;
  for (let i = 0; i < n; i++) if (!isNaN(A[i])) A[i] = (A[i] - mu) / sd;
  return A;
}
/** Desfase (s) que mejor alinea las dos curvas: tiempo del DVR = tiempo de la cámara + off. Con su confianza. */
function bestOffset(cam, dvr) {
  const C = cam, D = dvr, minOv = Math.max(25, Math.round(0.3 * Math.min(C.length, D.length)));
  const lags = [], corr = [];
  for (let L = -(C.length - minOv); L <= D.length - minOv; L++) {
    let s = 0, c = 0;
    const i0 = Math.max(0, -L), i1 = Math.min(C.length, D.length - L);
    for (let i = i0; i < i1; i++) { const a = C[i], b = D[i + L]; if (!isNaN(a) && !isNaN(b)) { s += a * b; c++; } }
    lags.push(L); corr.push(c >= minOv ? s / c : -Infinity);
  }
  let k = 0; for (let i = 1; i < corr.length; i++) if (corr[i] > corr[k]) k = i;
  if (!isFinite(corr[k])) return null;
  // afinado por debajo de 0,2 s: parábola por el pico y sus vecinos
  let frac = 0;
  if (k > 0 && k < corr.length - 1 && isFinite(corr[k - 1]) && isFinite(corr[k + 1])) {
    const a = corr[k - 1], b = corr[k], c = corr[k + 1], den = a - 2 * b + c;
    if (den < 0) frac = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den));
  }
  // confianza: el pico frente al segundo mejor lejos de él (a más de 2 s)
  let second = -Infinity;
  for (let i = 0; i < corr.length; i++) if (Math.abs(i - k) > 2 / STEP && corr[i] > second) second = corr[i];
  const conf = isFinite(second) ? Math.max(0, Math.min(1, (corr[k] - second) / Math.max(0.05, corr[k]))) : 0.5;
  return { off: (lags[k] + frac) * STEP, r: corr[k], conf };
}

/* ---------- interfaz ---------- */
const fmtOff = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1) + ' s';
function syncUI() {
  const T = state.tele, has = !!T.file, gps = has || mapa.status === 'found';
  // con un DVR digital la tarjeta aparece ya mientras se busca el GPS (el botón, cuando se encuentra)
  const looking = state.ui.source === 'digital' && (mapa.status === 'scan' || mapa.status === 'reading');
  $('#camSec').classList.toggle('hidden', !state.vw || !(gps || looking));
  $('#camBtn').classList.toggle('hidden', has);
  $('#camBtn').disabled = !gps;
  $('#camOn').classList.toggle('hidden', !has);
  $('#camSub').textContent = has ? state.file.name : gps ? 'O4 Pro, GoPro…: mejor imagen, con el GPS de tus gafas' : 'Esperando al GPS del DVR…';
  $('#tlGRow').classList.toggle('hidden', !has);
  $('#tlMainName').textContent = has ? 'Cámara' : 'Gafas';
  // el audio del vídeo principal es el de la cámara, no el de las gafas
  const ao = $('#audioSrc option[value="a"]');
  if (ao) ao.textContent = has ? 'Audio de la cámara' : 'Audio de las gafas';
  $('#teleStatus').textContent = !has ? '' : T.status === 'syncing' ? `GPS de ${T.name} · sincronizando…`
    : `GPS de ${T.name} · ${fmtOff(T.off || 0)} · ${T.conf >= 0.25 ? 'para ajustarlo, arrastra la barra GPS' : 'revísalo arrastrando la barra GPS'}`;
  updateTrack();
}
/** Barra del DVR en la línea de tiempo: su duración, colocada en el tiempo de la cámara según el desfase. */
function updateTrack() {
  const T = state.tele, d = state.duration;
  if (!T.file || !d) return;
  const x0 = -(T.off || 0), w = mapa.srcDur || d, clip = $('#tlGClip');
  clip.style.left = (x0 / d * 100) + '%'; clip.style.width = (w / d * 100) + '%';
  $('#tlGLabel').textContent = 'GPS · gafas ' + fmtOff(T.off || 0);
  const trackW = $('#tlG').getBoundingClientRect().width || 1;
  $('#tlGLabel').style.paddingLeft = (Math.max(0, (-x0 / d) * trackW) + 6) + 'px';
  $('#tlGHead').style.left = (video.currentTime / d * 100) + '%';
}
addEventListener('tele', syncUI);
addEventListener('mapastatus', syncUI);
$('#sourceSeg').addEventListener('click', () => setTimeout(syncUI, 0));   // la tarjeta depende de la fuente
addEventListener('momentos', syncUI);   // al terminar de leer el GPS del DVR aparece el botón
video.addEventListener('timeupdate', updateTrack);
video.addEventListener('seeked', updateTrack);

/** Curva de movimiento del vídeo principal (la cámara), una vez por archivo. */
async function cameraCurve(my) {
  if (camCurve && camCurve.file === state.file) return camCurve.m;
  if (!state.info || !state.info.video) return null;
  const mm = motionMeter();
  const ok = await eachFrame(state.file, state.info, (f, t) => mm.push(f, t), () => {}, my);
  if (!ok) return null;
  camCurve = { file: state.file, m: mm.curve() };
  return camCurve.m;
}
async function autoSync(my) {
  const T = state.tele;
  if (!T.file || !mapa.motion || !mapa.motion.length) { T.status = 'ready'; syncUI(); return; }
  T.status = 'syncing'; syncUI();
  const cam = await cameraCurve(my);
  if (my !== job) return;
  const res = cam && cam.length > 10 ? bestOffset(binned(cam, state.duration), binned(mapa.motion, mapa.srcDur || state.duration)) : null;
  if (res) { T.off = Math.round(res.off * 100) / 100; T.conf = res.conf; } else T.conf = 0;
  T.status = 'ready';
  computeMoments(); requestRender(); syncUI();
}

/** El vídeo de la cámara pasa a ser la imagen; el DVR abierto se queda como fuente del GPS. */
async function useCameraVideo(file) {
  if (mapa.status !== 'found' || !state.file) { toast('Abre primero el DVR de las gafas con la posición GPS en el OSD.', 'warn', 'Vídeo de la cámara'); return; }
  const my = ++job, dvr = state.file;
  mapa.srcDur = state.duration;   // la ruta y el movimiento van en el tiempo del DVR
  await loadFile(file, { tele: { file: dvr, name: dvr.name, off: 0, status: 'syncing', conf: 0 } });
  for (let i = 0; i < 300 && my === job && !(state.file === file && state.vw && state.info); i++) await new Promise(r => setTimeout(r, 200));
  if (my !== job || state.file !== file) return;
  // el vídeo de la cámara no necesita la limpieza analógica: color y efectos (el estilo se ajusta aquí)
  if (state.ui.source !== 'digital') { const b = $('#sourceSeg button[data-source="digital"]'); if (b) b.click(); }
  computeMoments(); requestRender(); syncUI();
  // la vista previa se dibuja al cargar, antes de que el vídeo nuevo tenga su tamaño y su primer fotograma: se vuelve a
  // dibujar cuando ya los tiene (si no, hasta acabar la sincronización se veían el perfil en negro y las piezas movidas)
  const redraw = () => { if (my === job) requestRender(); };
  if (video.readyState >= 2) redraw(); else video.addEventListener('loadeddata', redraw, { once: true });
  setTimeout(redraw, 600); setTimeout(redraw, 1500);
  autoSync(my);
}

$('#camBtn').addEventListener('click', () => $('#camInput').click());
$('#camInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) useCameraVideo(f); });
// arrastrar la barra GPS: desfase a mano (como la cámara del piloto)
(() => {
  const clip = $('#tlGClip'), track = $('#tlG');
  let drag = null;
  clip.addEventListener('pointerdown', e => {
    drag = { x: e.clientX, o: state.tele.off || 0 };
    clip.setPointerCapture(e.pointerId); clip.classList.add('dragging'); e.preventDefault();
  });
  clip.addEventListener('pointermove', e => {
    if (!drag) return;
    const dt = (e.clientX - drag.x) / track.getBoundingClientRect().width * state.duration;
    state.tele.off = Math.round((drag.o - dt) * 100) / 100; state.tele.conf = 1;
    updateTrack(); requestRender();
  });
  const end = () => { if (!drag) return; drag = null; clip.classList.remove('dragging'); computeMoments(); syncUI(); };
  clip.addEventListener('pointerup', end); clip.addEventListener('pointercancel', end);
})();

export { bestOffset, binned, useCameraVideo };
