import { osdScanStart } from './mapa.js';
import { cropRect, state } from './estado.js';
import { makeSampleReader } from './exportar.js';
import { pause } from './reproduccion.js';
import { $, toast, video } from './ui-util.js';
import { autoLevelFromHealth } from './ui.js';

/* ==========================================================================
   Salud de la señal (V2-B): escaneo de todo el clip, franja en la línea de tiempo,
   navegación por fallos, recorte automático y tapado de fallos cortos al exportar
   ========================================================================== */
let health = null;          // { lvl: Uint8Array (0 bien, 1 dudosa, 2 rota), fps, runs: [{a, b, lvl}] }
let healthJob = 0;
function rollingMedian(arr, r) {
  const n = arr.length, out = new Float32Array(n), win = [];
  for (let i = 0; i < n; i++) {
    win.length = 0;
    for (let k = Math.max(0, i - r); k <= Math.min(n - 1, i + r); k++) if (!isNaN(arr[k])) win.push(arr[k]);
    win.sort((p, q) => p - q);
    out[i] = win.length ? win[win.length >> 1] : NaN;
  }
  return out;
}
/* Análisis tras cargar (o al cambiar el recorte). En analógico, completo: señal (fotogramas rotos a reparar) y, con
   los mismos fotogramas, el GPS del OSD para el minimapa. En Digital y Sin cambios no hay nada que reparar: solo
   se lee el GPS. Al pasar a Analógico con el vídeo ya cargado, ensureFullScan() hace lo que falte. */
let scan = { file: null, mode: null, running: false, gpsDone: false };
/** Estado del análisis (pruebas). */
function scanStatus() { return { ...scan }; }
function startScan() { return scanHealth(!state.ui.source || state.ui.source === 'analog' ? 'full' : 'gps'); }
function ensureFullScan() {
  if (!state.vw || health || (scan.running && scan.mode === 'full' && scan.file === state.file)) return;
  scanHealth('full', { gps: !(scan.gpsDone && scan.file === state.file) });
}
async function scanHealth(mode = 'full', { gps = true } = {}) {
  const job = ++healthJob;
  // modo cámara: el GPS sale del DVR de las gafas (telemetria.js), no de este vídeo (que no tiene OSD)
  if (state.tele && state.tele.file) gps = false;
  const gpsOnly = mode === 'gps';
  if (scan.file !== state.file) scan.gpsDone = false;
  scan = { file: state.file, mode, running: true, gpsDone: scan.gpsDone };
  health = null; drawHealth();
  const info = state.info;
  $('#sigRow').classList.toggle('hidden', gpsOnly);
  if (!info || !state.decoderOk || !('VideoDecoder' in window) || typeof OffscreenCanvas === 'undefined') {
    $('#sigStatus').textContent = 'Análisis de señal no disponible en este navegador.'; return;
  }
  const label = gpsOnly ? 'Buscando el GPS en el OSD…' : 'Analizando la señal…';
  const osd = gps ? osdScanStart(state.fps, cropRect()) : null;   // minimapa GPS: lectura del OSD con los mismos fotogramas
  if (gpsOnly && !osd) { scan.running = false; return; }   // sin lector de GPS no hay nada que hacer
  $('#sigStatus').textContent = label + ' 0 %';
  $('#scanBadge').classList.remove('hidden'); $('#scanBadgeText').textContent = label + ' 0 %';
  const V = info.video, S = V.samples, ts = V.timescale, fps = state.fps;
  const n = Math.round(state.duration * fps) + 2;
  const lap = new Float32Array(n).fill(NaN), chroma = new Float32Array(n).fill(NaN), stdy = new Float32Array(n).fill(NaN);
  const um = new Float32Array(n).fill(NaN), vm = new Float32Array(n).fill(NaN);
  // Detalle fino de la luma por franjas horizontales: las roturas a menudo afectan solo a una franja
  const NB = 6, lapB = new Float32Array(n * NB).fill(NaN), chB = new Float32Array(n * NB).fill(NaN);
  // Miniatura YCbCr de 40×24 por fotograma (para detectar destellos de color frente a sus vecinos)
  const TW = 40, TH = 24, TN = TW * TH, thumbs = new Uint8Array(n * TN * 3), hasThumb = new Uint8Array(n);
  const W = 160, H = 96, cv = new OffscreenCanvas(W, H), ctx = cv.getContext('2d', { willReadFrequently: true });
  const { x, y, w, h } = cropRect();
  const Yb = new Float32Array(W * H), Ub = new Float32Array(W * H), Vb = new Float32Array(W * H);
  let err = null;
  const dec = new VideoDecoder({
    output: f => {
      try {
        if (job !== healthJob) return;
        const idx = Math.round(f.timestamp * fps / 1e6);
        if (idx < 0 || idx >= n) return;
        if (osd) osd.push(f);
        if (gpsOnly) return;
        ctx.drawImage(f, x, y, w, h, 0, 0, W, H);
        const d = ctx.getImageData(0, 0, W, H).data;
        let sy = 0, sy2 = 0, sc = 0, su = 0, sv = 0;
        for (let q = 0, k = 0; q < W * H; q++, k += 4) {
          const yy = d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114, u = (d[k + 2] - yy) / 1.772, v = (d[k] - yy) / 1.402;
          Yb[q] = yy; Ub[q] = u; Vb[q] = v; sy += yy; sy2 += yy * yy; sc += Math.hypot(u, v); su += u; sv += v;
        }
        let l = 0;
        const bl = new Float64Array(NB), bcr = new Float64Array(NB), bc = new Float64Array(NB), bandH = H / NB;
        for (let j = 1; j < H - 1; j++) {
          const b = Math.min(NB - 1, Math.floor(j / bandH));
          let lr = 0, cr = 0;
          for (let i = 1; i < W - 1; i++) {
            const q = j * W + i; lr += Math.abs(Yb[q] - 0.25 * (Yb[q - 1] + Yb[q + 1] + Yb[q - W] + Yb[q + W]));
            cr += Math.abs(Ub[q] - Ub[q - 1]) + Math.abs(Vb[q] - Vb[q - 1]);   // confeti de color en horizontal
          }
          l += lr; bl[b] += lr; bcr[b] += cr; bc[b] += W - 2;
        }
        for (let b = 0; b < NB; b++) { lapB[idx * NB + b] = bl[b] / bc[b]; chB[idx * NB + b] = bcr[b] / bc[b]; }
        // miniatura: media de bloques de 4×4
        const base = idx * TN * 3;
        for (let tj = 0; tj < TH; tj++) for (let ti = 0; ti < TW; ti++) {
          let ay = 0, au = 0, av = 0;
          for (let b = 0; b < 4; b++) for (let c2 = 0; c2 < 4; c2++) {
            const k = ((tj * 4 + b) * W + ti * 4 + c2) * 4, yy = d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114;
            ay += yy; au += (d[k + 2] - yy) / 1.772; av += (d[k] - yy) / 1.402;
          }
          const q = base + (tj * TW + ti) * 3;
          thumbs[q] = ay / 16; thumbs[q + 1] = Math.max(0, Math.min(255, au / 16 + 128)); thumbs[q + 2] = Math.max(0, Math.min(255, av / 16 + 128));
        }
        hasThumb[idx] = 1;
        const N = W * H, my = sy / N;
        lap[idx] = l / ((W - 2) * (H - 2)); chroma[idx] = sc / N; stdy[idx] = Math.sqrt(Math.max(0, sy2 / N - my * my));
        um[idx] = su / N; vm[idx] = sv / N;
      } finally { f.close(); }
    },
    error: e => { err = e; },
  });
  dec.configure({ codec: V.codec, codedWidth: V.width, codedHeight: V.height, description: V.description });
  const read = makeSampleReader(state.file, S);
  for (let i = 0; i < S.length; i++) {
    if (job !== healthJob || err) { if (osd) osd.abort(); try { dec.close(); } catch (e) { /* nada */ } if (job === healthJob) $('#scanBadge').classList.add('hidden'); return; }
    while (dec.decodeQueueSize > 8) await new Promise(r => dec.addEventListener('dequeue', r, { once: true }));
    const sm = S[i];
    dec.decode(new EncodedVideoChunk({ type: sm.is_sync ? 'key' : 'delta', timestamp: Math.round(sm.cts * 1e6 / ts), duration: Math.round(sm.duration * 1e6 / ts), data: await read(i) }));
    if (i % 120 === 0) {
      const t = `${label} ${Math.round(i / S.length * 100)} %`;
      $('#sigStatus').textContent = t; $('#scanBadgeText').textContent = t;
      await new Promise(r => setTimeout(r, 0));
    }
  }
  try { await dec.flush(); dec.close(); } catch (e) { if (osd) osd.abort(); $('#scanBadge').classList.add('hidden'); return; }
  if (job !== healthJob) { if (osd) osd.abort(); return; }
  if (osd) { osd.end(); scan.gpsDone = true; }
  scan.running = false;
  $('#scanBadge').classList.add('hidden');
  if (gpsOnly) return;
  // Clasificación (umbrales calibrados con DVR reales): ruido relativo a la mediana del clip,
  // pérdida de color frente a la mediana local, destellos de color y señal plana
  const valid = [...lap].filter(v => !isNaN(v)).sort((a, b) => a - b);
  const medLap = valid[valid.length >> 1] || 1;
  const cmed = rollingMedian(chroma, 60), umed = rollingMedian(um, 3), vmed = rollingMedian(vm, 3);
  const lvl = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    if (isNaN(lap[k])) { lvl[k] = k > 0 ? lvl[k - 1] : 0; continue; }
    const rel = lap[k] / medLap;
    if (rel > 2.4 || stdy[k] < 6) lvl[k] = 2;
    else if (rel > 1.6 || chroma[k] < 0.3 * cmed[k] || Math.hypot(um[k] - umed[k], vm[k] - vmed[k]) > 5) lvl[k] = 1;
  }
  // Fallos cortos reconstruibles: ráfagas de 1–3 fotogramas cuya nieve es un pico claro frente a los
  // dos vecinos (dañado aquí y claramente mejor antes y después). Es lo que tiene sentido rehacer.
  const spikes = new Set();
  for (let k = 1; k < n - 1;) {
    let hit = 0;
    for (let L = 1; L <= 3 && !hit; L++) {
      const a0 = k - 1, b0 = k + L;
      if (b0 >= n || isNaN(lap[a0]) || isNaN(lap[b0]) || spikes.has(a0)) break;
      let mn = Infinity; for (let j = k; j < b0; j++) mn = Math.min(mn, isNaN(lap[j]) ? -1 : lap[j]);
      if (mn > 1.35 * Math.max(lap[a0], lap[b0]) && mn > 1.25 * medLap) hit = L;
    }
    if (hit) { for (let j = k; j < k + hit; j++) { spikes.add(j); lvl[j] = 2; } k += hit; } else k++;
  }
  // Roturas en una franja (confeti o arcoíris arriba, abajo…). Por franja horizontal, frente a los dos
  // vecinos y a lo normal en esa franja a lo largo del clip:
  //  · luma: detalle fino más del doble que en los vecinos y > 1,6× su mediana;
  //  · color: confeti de color > 2,2× los vecinos y > 3× su mediana, con vecinos normales (ni sin color
  //    ni rotos: si los vecinos han perdido el color, el raro no es este fotograma).
  const median = (F, b) => {
    const vals = []; for (let k = 0; k < n; k++) { const v = F[k * NB + b]; if (!isNaN(v)) vals.push(v); }
    vals.sort((p, q) => p - q); return vals[vals.length >> 1] || 1;
  };
  const medB = new Float32Array(NB), medC = new Float32Array(NB);
  for (let b = 0; b < NB; b++) { medB[b] = median(lapB, b); medC[b] = median(chB, b); }
  const colorOk = k => !(chroma[k] < 0.5 * cmed[k]);
  // bandMask: qué franjas están rotas (bit b = franja b, 0 arriba). 63 = todo el fotograma.
  const bandMask = new Map();
  for (const j of spikes) bandMask.set(j, 63);
  let bands = 0;
  for (let k = 1; k < n - 1;) {
    let hit = 0, mask = 0;
    for (let L = 1; L <= 3 && !hit; L++) {
      const a0 = k - 1, b0 = k + L;
      if (b0 >= n || isNaN(lapB[a0 * NB]) || isNaN(lapB[b0 * NB]) || spikes.has(a0)) break;
      const rL = new Float32Array(NB), rC = new Float32Array(NB);   // cuánto peor que los vecinos, por franja
      for (let b = 0; b < NB; b++) {
        let mnL = Infinity, mnC = Infinity;
        for (let j = k; j < b0; j++) {
          const vl = lapB[j * NB + b], vc = chB[j * NB + b];
          mnL = Math.min(mnL, isNaN(vl) ? -1 : vl); mnC = Math.min(mnC, isNaN(vc) ? -1 : vc);
        }
        const la = lapB[a0 * NB + b], lb = lapB[b0 * NB + b], ca = chB[a0 * NB + b], cb = chB[b0 * NB + b];
        rL[b] = mnL / Math.max(1e-6, la, lb); rC[b] = mnC / Math.max(1e-6, ca, cb);
        if (rL[b] > 2.0 && mnL > 1.6 * medB[b]) mask |= 1 << b;
        if (rC[b] > 2.2 && mnC > 3 * medC[b] && Math.min(ca, cb) > 0.5 * medC[b] && Math.max(ca, cb) < 3 * medC[b]
            && colorOk(a0) && colorOk(b0)) mask |= 1 << b;
      }
      if (mask) {
        hit = L;
        // las roturas cruzan a menudo el borde de una franja: se añaden las contiguas que también empeoran
        for (let b = 0; b < NB; b++) {
          if (mask & (1 << b)) continue;
          const nb = ((mask >> (b - 1)) & 1) || ((mask >> (b + 1)) & 1);
          if (nb && (rL[b] > 1.3 || rC[b] > 1.3)) mask |= 1 << b;
        }
      }
    }
    if (hit) {
      for (let j = k; j < k + hit; j++) { if (!spikes.has(j)) { bands++; bandMask.set(j, mask); } spikes.add(j); lvl[j] = 2; }
      k += hit;
    } else k++;
  }
  // Destellos de color: grupos de 1–3 fotogramas cuyo color se aparta claramente de lo esperado entre los
  // vecinos limpios (interpolación), sin que la luma lo explique (no es movimiento). Se reconstruyen igual.
  const dist = (i, j, a0, b0, t, ch) => {   // |thumb_i − interp(a0,b0,t)| medio en luma (ch=0) o color (ch=1)
    let s0 = 0; const bi = i * TN * 3, ba = a0 * TN * 3, bb = b0 * TN * 3;
    for (let q = 0; q < TN; q++) {
      if (ch === 0) { const p0 = q * 3; s0 += Math.abs(thumbs[bi + p0] - (thumbs[ba + p0] + (thumbs[bb + p0] - thumbs[ba + p0]) * t)); }
      else for (let c2 = 1; c2 <= 2; c2++) { const p0 = q * 3 + c2; s0 += Math.abs(thumbs[bi + p0] - (thumbs[ba + p0] + (thumbs[bb + p0] - thumbs[ba + p0]) * t)); }
    }
    return s0 / (ch === 0 ? TN : TN * 2);
  };
  let flashes = 0;
  for (let k = 1; k < n - 1;) {
    let hit = 0;
    for (let L = 1; L <= 3 && !hit; L++) {
      const a0 = k - 1, b0 = k + L;
      if (b0 >= n || !hasThumb[a0] || !hasThumb[b0] || spikes.has(a0)) break;
      const baseC = dist(a0, a0, a0, b0, 1, 1);   // diferencia de color entre los dos vecinos
      let mx = 0, mn = Infinity, my = 0, ok = true;
      for (let j = k; j < b0; j++) {
        if (!hasThumb[j]) { ok = false; break; }
        const t = (j - a0) / (b0 - a0), c = dist(j, 0, a0, b0, t, 1), y = dist(j, 0, a0, b0, t, 0);
        mx = Math.max(mx, c); mn = Math.min(mn, c); my = Math.max(my, y);
      }
      if (ok && mx > Math.max(6, 2.5 * baseC) && mn > Math.max(3, 1.4 * baseC) && mx > 1.2 * my) hit = L;
    }
    if (hit) { for (let j = k; j < k + hit; j++) { if (!spikes.has(j)) flashes++; spikes.add(j); bandMask.set(j, 63); lvl[j] = 2; } k += hit; } else k++;
  }
  // Reparación solo de las franjas rotas: únicamente si lo demás del fotograma encaja con lo esperado entre
  // los vecinos buenos. En muchas pérdidas de señal todo el fotograma cambia de nivel o el OSD se rompe
  // fuera de la franja; entonces se reconstruye entero.
  const bandCheck = new Map();
  for (let [j, mask] of bandMask) {
    if (mask === 63) continue;
    let a0 = j - 1; while (a0 > 0 && spikes.has(a0)) a0--;
    let b0 = j + 1; while (b0 < n - 1 && spikes.has(b0)) b0++;
    if (!hasThumb[a0] || !hasThumb[b0] || !hasThumb[j]) { bandMask.set(j, 63); continue; }
    // una franja con detalle fino o confeti de color por encima de sus vecinos también se reconstruye
    // (daño fino, p. ej. en el OSD, que las miniaturas no ven)
    for (let b = 0; b < NB; b++) {
      if (mask & (1 << b)) continue;
      const rl = lapB[j * NB + b] / Math.max(1e-6, lapB[a0 * NB + b], lapB[b0 * NB + b]);
      const rc = chB[j * NB + b] / Math.max(1e-6, chB[a0 * NB + b], chB[b0 * NB + b]);
      if (rl > 1.25 || rc > 1.5) mask |= 1 << b;
    }
    bandMask.set(j, mask);
    if (mask === 63) continue;
    // franjas que se conservan: ni marcadas ni contiguas a una marcada (allí va el borde suave)
    let keep = 0;
    for (let b = 0; b < NB; b++) if (!(((mask << 1) | mask | (mask >> 1)) & (1 << b))) keep |= 1 << b;
    if (!keep) { bandMask.set(j, 63); continue; }
    const t = (j - a0) / (b0 - a0), rowsPerBand = TH / NB;
    let err = 0, base = 0, cnt = 0;
    for (let tj = 0; tj < TH; tj++) {
      if (!(keep & (1 << Math.floor(tj / rowsPerBand)))) continue;
      for (let ti = 0; ti < TW; ti++) for (let c2 = 0; c2 < 3; c2++) {
        const q = (tj * TW + ti) * 3 + c2, va = thumbs[a0 * TN * 3 + q], vb = thumbs[b0 * TN * 3 + q];
        err += Math.abs(thumbs[j * TN * 3 + q] - (va + (vb - va) * t)); base += Math.abs(vb - va); cnt++;
      }
    }
    err /= cnt; base /= cnt;
    bandCheck.set(j, [+err.toFixed(2), +base.toFixed(2)]);
    if (err > 1 + 0.6 * base) bandMask.set(j, 63);
  }
  // Tramos (se juntan los separados por menos de 0,3 s)
  const runs = [];
  for (let k = 0; k < n;) {
    if (!lvl[k]) { k++; continue; }
    let j = k, worst = 0;
    while (j < n && (lvl[j] || (j + 1 < n && lvl.slice(j, Math.min(n, j + Math.round(0.3 * fps))).some(v => v)))) { worst = Math.max(worst, lvl[j]); j++; }
    runs.push({ a: k, b: j, lvl: worst });
    k = j;
  }
  health = { lvl, fps, runs, n, shortSet: spikes, bandMask, bandCheck };
  autoLevelFromHealth();
  const red = lvl.reduce((a, v) => a + (v === 2), 0), amber = lvl.reduce((a, v) => a + (v === 1), 0);
  $('#sigStatus').textContent = `Señal: ${(red / n * 100).toFixed(1)} % rota · ${(amber / n * 100).toFixed(1)} % dudosa · ${spikes.size} fotogramas a reconstruir (${bands} roturas en franja, ${flashes} destellos de color)`;
  drawHealth();
}
function drawHealth() {
  const cv = $('#tlHealth'), r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(r.width * dpr)); cv.height = Math.max(1, Math.round(r.height * dpr));
  const g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  if (!health || !state.duration) return;
  const { lvl, fps } = health, W = cv.width;
  for (let x = 0; x < W; x++) {
    const a = Math.floor(x / W * state.duration * fps), b = Math.max(a + 1, Math.floor((x + 1) / W * state.duration * fps));
    let m = 0;
    for (let k = a; k < Math.min(b, lvl.length); k++) if (lvl[k] > m) m = lvl[k];
    if (m) { g.fillStyle = m === 2 ? '#ff5d6c' : '#fbbf24'; g.fillRect(x, 0, 1, cv.height); }
  }
}
window.addEventListener('resize', () => drawHealth());
/** Puntos de salto: inicio de cada ráfaga de fotogramas rotos, separadas al menos 0,5 s. */
function badStarts() {
  if (health.starts) return health.starts;
  const { lvl, fps, n } = health, gap = Math.round(0.5 * fps), out = [];
  let last = -1e9;
  for (let k = 0; k < n; k++) if (lvl[k] === 2) { if (k - last > gap) out.push(k); last = k; }
  return (health.starts = out);
}
function jumpBad(dir) {
  if (!health) return;
  const fps = health.fps, lead = Math.round(0.25 * fps);
  // el salto deja el vídeo 0,25 s antes del fallo: se compensa para no repetir el mismo
  const cur = frameAt(video.currentTime, fps) + lead;
  const list = badStarts();
  const target = dir > 0 ? list.find(k => k > cur + 1) : [...list].reverse().find(k => k < cur - 1);
  if (target === undefined) { toast(dir > 0 ? 'No hay más fallos hacia delante.' : 'No hay fallos antes.', 'info'); return; }
  pause();
  video.currentTime = Math.max(0, (target - lead) / fps);
}
$('#btnBadNext').addEventListener('click', () => jumpBad(1));
$('#btnBadPrev').addEventListener('click', () => jumpBad(-1));
/** Índice del fotograma que se ve en el instante t: el último cuyo tiempo de presentación es ≤ t.
    (Redondear falla en pausa: allí currentTime cae en el centro del fotograma, (k + 0,5) / fps.) */
function frameAt(t, fps) { return Math.floor(t * fps + 1e-3); }
/** Confianza reducida en los 3 fotogramas que siguen a una rotura reconstruida (1, 0,66, 0,33): el
    codificador de las gafas los predijo a partir del roto y heredan bloques. fi: índice del fotograma. */
function distrustAfterGlitch(fi, set = health && health.shortSet) {
  if (!set || !state.settings.patch || state.noRepair || set.has(fi)) return 0;
  for (let j = 1; j <= 3; j++) if (set.has(fi - j)) return 1 - (j - 1) / 3;
  return 0;
}
/** Franjas rotas del fotograma fi (bit b = franja b, 0 arriba); 63 = todo el fotograma. */
function glitchBands(fi) { return (health && health.bandMask && health.bandMask.get(fi)) || 63; }
function isShortGlitch(t) {
  if (!health) return false;
  if (!health.shortSet) health.shortSet = shortGlitchSetRaw();
  return health.shortSet.has(frameAt(t, health.fps));
}
function shortGlitchSetRaw() {
  const set = new Set(), { lvl, n } = health;
  for (let k = 0; k < n;) {
    if (lvl[k] !== 2) { k++; continue; }
    let j = k; while (j < n && lvl[j] === 2) j++;
    if (j - k <= 3) for (let i = k; i < j; i++) set.add(i);
    k = j;
  }
  return set;
}
/** Fotogramas a tapar al exportar: ráfagas de 1–3 fotogramas rotos. */
function shortGlitchSet() {
  if (!health || !state.settings.patch || state.noRepair) return null;
  if (health.shortSet) return health.shortSet;
  const set = new Set(), { lvl, n } = health;
  for (let k = 0; k < n;) {
    if (lvl[k] !== 2) { k++; continue; }
    let j = k; while (j < n && lvl[j] === 2) j++;
    if (j - k <= 3) for (let i = k; i < j; i++) set.add(i);
    k = j;
  }
  return set;
}

export {
  ensureFullScan,
  scanStatus,
  startScan,
  glitchBands,
  distrustAfterGlitch,
  frameAt,
  drawHealth,
  health,
  isShortGlitch,
  scanHealth,
  shortGlitchSet,
};
