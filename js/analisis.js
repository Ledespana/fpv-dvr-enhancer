import { cropRect, state } from './estado.js';
import { requestRender } from './reproduccion.js';
import { makeSampleReader } from './exportar.js';
import { eachR, video } from './ui-util.js';

/* ==========================================================================
   Análisis: barras negras, ruido y Auto
   ========================================================================== */
function makeProbeVideo() {
  const v = document.createElement('video');
  // Safari pide vídeo silenciado y en línea para cargar datos sin un toque del usuario
  v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
  v.preload = 'auto'; v.src = state.url;
  try { v.load(); } catch (e) { /* nada */ }
  return new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('El vídeo de análisis no cargó')), 8000);
    v.onloadeddata = () => { clearTimeout(to); res(v); };
    v.onerror = () => { clearTimeout(to); rej(new Error('No se pudo leer el vídeo')); };
  });
}
function seekTo(v, t) {
  return new Promise(res => {
    const done = () => { v.removeEventListener('seeked', done); res(); };
    v.addEventListener('seeked', done); v.currentTime = t;
    setTimeout(done, 1500);
  });
}
/* Muestras de n instantes repartidos por el clip para los análisis (barras, ruido, máscara del OSD).
   1) WebCodecs: decodifica los fotogramas exactos desde el archivo (no depende de que el navegador cargue
      un <video> oculto; Safari en iPhone a veces no lo hace sin un toque del usuario).
   2) Sin WebCodecs: un <video> oculto.  3) Si tampoco carga: el propio vídeo de la vista previa. */
async function sampleFrames(n, cb) {
  const c = document.createElement('canvas');
  c.width = state.vw; c.height = state.vh;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (state.info && state.decoderOk !== false && 'VideoDecoder' in window) {
    try { if (await sampleFramesWC(n, ctx, cb)) return; } catch (e) { console.warn('[muestras] WebCodecs', e); }
  }
  let v = null, own = true;
  try { v = await makeProbeVideo(); } catch (e) { console.warn('[muestras]', e.message); v = video; own = false; }
  const t0 = v.currentTime;
  let got = 0;
  for (let i = 0; i < n; i++) {
    await seekTo(v, state.duration * (i + 0.5) / n);
    if (v.readyState < 2) continue;      // sin imagen: no se usa un fotograma negro como si fuera real
    ctx.drawImage(v, 0, 0, c.width, c.height);
    cb(ctx, got++);
  }
  if (own) { v.removeAttribute('src'); v.load(); } else v.currentTime = t0;
  if (!got) throw new Error('No se pudieron tomar muestras del vídeo');
}
async function sampleFramesWC(n, ctx, cb) {
  const V = state.info.video, S = V.samples, ts = V.timescale;
  const us = s => Math.round(s.cts * 1e6 / ts);
  const targets = [];
  for (let i = 0; i < n; i++) {
    const t = state.duration * (i + 0.5) / n * 1e6;
    let best = 0;
    for (let k = 0; k < S.length; k++) if (Math.abs(us(S[k]) - t) < Math.abs(us(S[best]) - t)) best = k;
    let key = best; while (key > 0 && !S[key].is_sync) key--;
    targets.push({ ts: us(S[best]), key, end: best });
  }
  const read = makeSampleReader(state.file, S);
  let got = 0;
  for (const tg of targets) {
    let frame = null, err = null;
    const dec = new VideoDecoder({
      output: f => { if (f.timestamp === tg.ts && !frame) frame = f; else f.close(); },
      error: e => { err = e; },
    });
    dec.configure({ codec: V.codec, codedWidth: V.width, codedHeight: V.height, description: V.description });
    // hasta el fotograma buscado y unos pocos más (con fotogramas B la salida va en otro orden)
    const last = Math.min(S.length - 1, tg.end + 4);
    for (let k = tg.key; k <= last; k++) {
      if (k > tg.key && S[k].is_sync) break;
      dec.decode(new EncodedVideoChunk({ type: S[k].is_sync ? 'key' : 'delta', timestamp: us(S[k]), data: await read(k) }));
    }
    try { await dec.flush(); } finally { try { dec.close(); } catch (e) { /* ya cerrado */ } }
    if (err) throw err;
    if (!frame) continue;
    ctx.drawImage(frame, 0, 0, ctx.canvas.width, ctx.canvas.height);
    frame.close();
    cb(ctx, got++);
  }
  return got >= Math.min(n, 3);
}
/** Detecta barras negras: columnas/filas cuyo percentil alto de luma es casi negro en todos los fotogramas. */
async function detectCrop() {
  const W = state.vw, H = state.vh;
  const colMax = new Float32Array(W), rowMax = new Float32Array(H);
  // Fracción de píxeles oscuros por columna y fila: las bandas negras de las gafas digitales llevan OSD encima (el
  // máximo no sirve), pero siguen siendo negras casi enteras. Delimitan la imagen para el filtro ND.
  const colDark = new Float32Array(W), rowDark = new Float32Array(H);
  let frames = 0;
  let barSum = 0, barN = 0;   // luma de las 3 columnas de cada borde: si hay barras, es su negro
  // Perfil de luma por las 4 diagonales (0 = centro, 1 = esquina): lentes muy angulares (DJI O4) no llegan a las
  // esquinas (anillo oscuro). Su radio limita el zoom al corregir el ojo de pez.
  const NK = 64, diag = new Float32Array(NK);
  try {
    await sampleFrames(6, ctx => {
      const d = ctx.getImageData(0, 0, W, H).data;
      frames++;
      for (let x = 0; x < W; x++) {
        let m = 0, dk = 0;
        for (let y = 0; y < H; y += 4) { const i = (y * W + x) * 4; const l = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; if (l > m) m = l; if (l < 24) dk++; }
        colMax[x] = Math.max(colMax[x], m); colDark[x] += dk;
      }
      for (const x of [0, 1, 2, W - 3, W - 2, W - 1]) for (let y = 0; y < H; y += 8) { const i = (y * W + x) * 4; barSum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; barN++; }
      for (let y = 0; y < H; y++) {
        let m = 0, dk = 0;
        for (let x = 0; x < W; x += 4) { const i = (y * W + x) * 4; const l = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; if (l > m) m = l; if (l < 24) dk++; }
        rowMax[y] = Math.max(rowMax[y], m); rowDark[y] += dk;
      }
      for (let k = 0; k < NK; k++) {
        const f = k / (NK - 1);
        for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
          const x = Math.min(W - 1, Math.max(0, Math.round(W / 2 + sx * f * (W / 2 - 1)))), y = Math.min(H - 1, Math.max(0, Math.round(H / 2 + sy * f * (H / 2 - 1))));
          const i = (y * W + x) * 4; diag[k] += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        }
      }
    });
  } catch (e) { state.crop = { l: 0, r: 0, t: 0, b: 0 }; state.content = null; state.maxBlack = 0.15; return; }
  // Bandas negras con o sin OSD encima (columnas / filas oscuras en más del 80 % de los puntos)
  const nC = frames * Math.ceil(H / 4), nR = frames * Math.ceil(W / 4);
  const barC = x => colDark[x] > 0.8 * nC, barR = y => rowDark[y] > 0.8 * nR;
  let cl = 0; while (cl < W / 3 && barC(cl)) cl++;
  let cr = 0; while (cr < W / 3 && barC(W - 1 - cr)) cr++;
  let ct = 0; while (ct < H / 3 && barR(ct)) ct++;
  let cb = 0; while (cb < H / 3 && barR(H - 1 - cb)) cb++;
  state.content = frames ? { l: cl, r: cr, t: ct, b: cb } : null;
  state.lensCircle = frames && !(cl || cr || ct || cb) ? lensCircle(diag, W, H) : 0;
  const th = 28;
  let l = 0; while (l < W / 3 && colMax[l] < th) l++;
  let r = 0; while (r < W / 3 && colMax[W - 1 - r] < th) r++;
  let t = 0; while (t < H / 3 && rowMax[t] < th) t++;
  let b = 0; while (b < H / 3 && rowMax[H - 1 - b] < th) b++;
  const even = v => (v >= 4 ? Math.ceil(v / 2) * 2 : 0);
  state.crop = { l: even(l), r: even(r), t: even(t), b: even(b) };
  // Las barras son el negro real de la señal analógica: los niveles automáticos no ponen el negro por encima.
  // Sin esto, al quitar las barras lo más oscuro de la escena pasa a ser negro y la imagen se oscurece.
  // Barras grises (el negro analógico, ~0,12): ese es el límite. Barras de negro puro (añadidas por el DVR) o sin barras:
  // como mucho 0,15 (antes 0,35, que oscurecía y empastaba la imagen cuando lo más oscuro de la escena es gris).
  const barLuma = (state.crop.l || state.crop.r) && barN ? barSum / barN / 255 : 0;
  state.maxBlack = barLuma > 0.05 ? Math.min(0.35, barLuma + 0.01) : 0.15;
}
/** Radio de la imagen útil de una lente que no llega a las esquinas, en fracción del ancho (0 si llega). Por las
    diagonales: caída fuerte de la luma respecto a la zona media (0,45–0,6 del radio), con margen. */
function lensCircle(diag, W, H) {
  const NK = diag.length;
  let inner = 0, ni = 0; for (let k = 0; k < NK; k++) { const f = k / (NK - 1); if (f >= 0.45 && f <= 0.6) { inner += diag[k]; ni++; } }
  inner /= ni || 1;
  let mn = Infinity; for (let k = Math.round(0.65 * (NK - 1)); k < NK; k++) mn = Math.min(mn, diag[k]);
  if (!(inner > 0) || mn > 0.45 * inner) return 0;
  const thr = (inner + mn) / 2;
  for (let k = Math.round(0.6 * (NK - 1)); k < NK; k++) {
    if (diag[k] < thr) return 0.95 * (k / (NK - 1)) * Math.hypot(W, H) / 2 / W;
  }
  return 0;
}
/** Máscara del OSD para todo el clip: en la media de ~24 fotogramas repartidos por el vuelo el OSD
    sigue nítido (está siempre en el mismo sitio) y la escena se emborrona (cambia). */
let osdMaskCanvas = null;
async function buildOsdMask() {
  const { x, y, w, h } = cropRect();
  const W2 = w >> 1, H2 = h >> 1, N = 24, n = W2 * H2;
  const sum = new Float32Array(n), full = new Float32Array(w * h);
  // Votos por fotograma: el OSD de verdad está en casi todos; textos temporales (la pantalla de
  // estadísticas al aterrizar, avisos) solo en unos pocos y no deben entrar en la máscara
  const votes = new Uint8Array(n), lum = new Float32Array(n), integ = new Float64Array((W2 + 1) * (H2 + 1));
  let got = 0;
  try {
    await sampleFrames(N, ctx => {
      const d = ctx.getImageData(x, y, w, h).data;
      for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) {
        const k = ((j * 2) * w + i * 2) * 4, l = d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114, q = j * W2 + i;
        sum[q] += l; lum[q] = l;
      }
      // paso alto local del fotograma (caja 9×9 con imagen integral) → ¿parece texto del OSD aquí?
      for (let j = 0; j < H2; j++) { let row = 0; for (let i = 0; i < W2; i++) { row += lum[j * W2 + i]; integ[(j + 1) * (W2 + 1) + i + 1] = integ[j * (W2 + 1) + i + 1] + row; } }
      const R4 = 4;
      for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) {
        const q = j * W2 + i, l = lum[q];
        if (l < 120) continue;
        const x0 = Math.max(0, i - R4), x1 = Math.min(W2, i + R4 + 1), y0 = Math.max(0, j - R4), y1 = Math.min(H2, j + R4 + 1);
        const box = (integ[y1 * (W2 + 1) + x1] - integ[y0 * (W2 + 1) + x1] - integ[y1 * (W2 + 1) + x0] + integ[y0 * (W2 + 1) + x0]) / ((x1 - x0) * (y1 - y0));
        if (l - box > 25) votes[q]++;
      }
      for (let q = 0, k = 0; q < w * h; q++, k += 4) full[q] += (d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114) / 255;
      got++;
    });
  } catch (e) { return null; }
  if (got < 8) return null;
  // El OSD queda nítido en la imagen media; la escena, que cambia, se emborrona.
  // Criterio: paso alto de la media (media − gaussiana σ=3) alto y píxel claro.
  const mean = new Float32Array(n), tmp = new Float32Array(n), blur = new Float32Array(n), cand = new Uint8Array(n);
  for (let q = 0; q < n; q++) mean[q] = sum[q] / got;
  const R = 9, ker = []; let ks = 0;
  for (let k = -R; k <= R; k++) { const v = Math.exp(-k * k / 18); ker.push(v); ks += v; }
  for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) {
    let a = 0; for (let k = -R; k <= R; k++) a += ker[k + R] * mean[j * W2 + Math.min(W2 - 1, Math.max(0, i + k))];
    tmp[j * W2 + i] = a / ks;
  }
  for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) {
    let a = 0; for (let k = -R; k <= R; k++) a += ker[k + R] * tmp[Math.min(H2 - 1, Math.max(0, j + k)) * W2 + i];
    blur[j * W2 + i] = a / ks;
  }
  // Votos con margen de ±1 px (el temblor de campos mueve el OSD) y exigencia de mayoría
  const need = Math.ceil(got * 0.55);
  for (let j = 1; j < H2 - 1; j++) for (let i = 1; i < W2 - 1; i++) {
    const q = j * W2 + i;
    if (!(mean[q] - blur[q] > 22 && mean[q] > 120)) continue;
    let v = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) v = Math.max(v, votes[q + b * W2 + a]);
    if (v >= need) cand[q] = 1;
  }
  // Máscara con la forma de las letras: dilatación pequeña (contorno negro y dígitos cercanos)
  // y borde suave, para que la transición con la imagen corregida no se vea
  const dil = new Float32Array(n);
  for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) {
    let on = 0;
    for (let b = -2; b <= 2 && !on; b++) for (let a = -3; a <= 3; a++) {
      const jj = j + b, ii = i + a;
      if (jj >= 0 && jj < H2 && ii >= 0 && ii < W2 && cand[jj * W2 + ii]) { on = 1; break; }
    }
    dil[j * W2 + i] = on;
  }
  // Zona amplia (G): la línea de texto entera ±24 px en horizontal y ±6 en vertical, con borde suave.
  // Cubre los dígitos que cambian (voltaje, tiempo…), que no siempre entran en la máscara fina.
  const wide = new Float32Array(n), tmpW = new Float32Array(n);
  const RX = 24, RY = 6;
  for (let j = 0; j < H2; j++) { let run = 0; for (let i = -RX; i < W2; i++) { if (i + RX < W2) run += cand[j * W2 + i + RX]; if (i - RX - 1 >= 0) run -= cand[j * W2 + i - RX - 1]; if (i >= 0) tmpW[j * W2 + i] = run > 0 ? 1 : 0; } }
  for (let i = 0; i < W2; i++) { let run = 0; for (let j = -RY; j < H2; j++) { if (j + RY < H2) run += tmpW[(j + RY) * W2 + i]; if (j - RY - 1 >= 0) run -= tmpW[(j - RY - 1) * W2 + i]; if (j >= 0) wide[j * W2 + i] = run > 0 ? 1 : 0; } }
  const soft = new Float32Array(n), BR = 6;
  for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) { let a = 0, c = 0; for (let k = -BR; k <= BR; k++) { const ii = i + k; if (ii >= 0 && ii < W2) { a += wide[j * W2 + ii]; c++; } } tmpW[j * W2 + i] = a / c; }
  for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) { let a = 0, c = 0; for (let k = -BR; k <= BR; k++) { const jj = j + k; if (jj >= 0 && jj < H2) { a += tmpW[jj * W2 + i]; c++; } } soft[j * W2 + i] = a / c; }
  const out = document.createElement('canvas'); out.width = W2; out.height = H2;
  const g = out.getContext('2d'), img = g.createImageData(W2, H2);
  for (let j = 0; j < H2; j++) for (let i = 0; i < W2; i++) {
    let a = 0, c = 0;
    for (let b = -1; b <= 1; b++) for (let e = -1; e <= 1; e++) { const jj = j + b, ii = i + e; if (jj >= 0 && jj < H2 && ii >= 0 && ii < W2) { a += dil[jj * W2 + ii]; c++; } }
    const v = Math.round(a / c * 255), k = (j * W2 + i) * 4;
    img.data[k] = img.data[k + 2] = v; img.data[k + 1] = Math.round(soft[j * W2 + i] * 255); img.data[k + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  // Perfil vertical medio del OSD (referencia para el anti-temblor de campos). Como los fotogramas
  // muestreados caen en campos al azar, la media queda centrada entre los dos campos.
  const profile = new Float32Array(h);
  let rowsWith = 0;
  for (let yy = 0; yy < h; yy++) {
    let a = 0, ws = 0;
    const mj = Math.min(H2 - 1, yy >> 1);
    for (let xx = 0; xx < w; xx++) {
      const m = img.data[(mj * W2 + Math.min(W2 - 1, xx >> 1)) * 4] / 255;
      if (m < 0.02) continue;
      a += m * full[yy * w + xx] / got; ws += m;
    }
    profile[yy] = ws > 0.5 ? a / ws : 0;
    if (ws > 0.5) rowsWith++;
  }
  out.profile = rowsWith > 20 ? profile : null;
  return out;
}
async function refreshOsdMask() {
  osdMaskCanvas = await buildOsdMask();
  eachR(r => r.setOsdMask(osdMaskCanvas, osdMaskCanvas && osdMaskCanvas.profile));
  requestRender();
}

/** Estima la desviación del ruido de luma (MAD del residuo laplaciano en zonas planas). */
async function measureNoise() {
  const vals = [];
  const { x, y, w, h } = cropRect();
  try {
    await sampleFrames(5, ctx => {
      const cw = Math.min(480, w - 4), ch = Math.min(320, h - 4);
      const ox = x + ((w - cw) >> 1), oy = y + ((h - ch) >> 1);
      const d = ctx.getImageData(ox, oy, cw, ch).data;
      const Y = new Float32Array(cw * ch);
      for (let i = 0; i < cw * ch; i++) Y[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
      const res = [];
      for (let j = 2; j < ch - 2; j += 2) for (let i = 2; i < cw - 2; i += 2) {
        const k = j * cw + i;
        const gx = Math.abs(Y[k + 2] - Y[k - 2]), gy = Math.abs(Y[k + 2 * cw] - Y[k - 2 * cw]);
        if (gx + gy > 12) continue;
        res.push(Math.abs(Y[k] - 0.25 * (Y[k - 1] + Y[k + 1] + Y[k - cw] + Y[k + cw])));
      }
      if (res.length > 200) { res.sort((a, b) => a - b); vals.push(res[res.length >> 1] * 1.4826 / Math.sqrt(1.25)); }
    });
  } catch (e) { /* valor por defecto */ }
  if (vals.length) { vals.sort((a, b) => a - b); state.noise = Math.min(0.05, Math.max(0.004, vals[vals.length >> 1] / 255)); }
}

export {
  detectCrop,
  measureNoise,
  osdMaskCanvas,
  refreshOsdMask,
  seekTo,
};
