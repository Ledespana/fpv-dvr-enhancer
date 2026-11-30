/* ==========================================================================
   Mejores momentos del vuelo · sin DOM (se prueba con Deno)
   --------------------------------------------------------------------------
   Una curva de «interés» cada 0,5 s con lo que se sabe del vídeo:
     · movimiento de la imagen (diferencia entre miniaturas de fotogramas seguidos, al cargar): siempre
     · con la ruta GPS del OSD: velocidad, giros cerrados (aceleración lateral v·ω) y picados (bajada de la ALT)
     · con la ALT y el relieve (elev): pasadas rasantes, los tramos más bajos sobre el terreno del vuelo a buena
       velocidad. Comparando dentro del vuelo: la altura sobre el terreno absoluta no es fiable (deriva del
       barómetro y precisión del relieve: ±10 m; en un vuelo real salía hasta −14 m), así que no se dan metros
   Se eligen los picos más altos, separados entre sí, y cada uno da un tramo de ~4 s (más antes que después del
   pico: la entrada a la maniobra cuenta). Parado en el suelo no cuenta.
   ========================================================================== */
const STEP = 0.5;

const pct = (a, p) => { const b = Array.from(a).filter(v => isFinite(v)).sort((x, y) => x - y); return b.length ? b[Math.min(b.length - 1, Math.floor(p * b.length))] : 0; };
function smooth(A, k) {
  const out = new Float32Array(A.length);
  for (let i = 0; i < A.length; i++) { let s = 0, n = 0; for (let q = -k; q <= k; q++) { const v = A[i + q]; if (v === undefined || !isFinite(v)) continue; s += v; n++; } out[i] = n ? s / n : 0; }
  return out;
}

/**
 * @param {{ duration: number, motion?: {t:number,m:number}[], flights?: {t0:number,t1:number,V:Float32Array,H:Float32Array,A?:Float32Array|null}[], dt?: number, n?: number, gap?: number, len?: number }} o
 * @returns {{ t: number, a: number, b: number, score: number, why: string, value: number }[]} ordenados por tiempo
 */
function bestMoments({ duration, motion = [], flights = [], dt = 0.2, n = 5, gap = 8, len = 4, elev = null }) {
  const N = Math.max(1, Math.ceil(duration / STEP));
  // 1) movimiento de la imagen por casilla de 0,5 s, relativo a lo normal del vídeo (percentil 90)
  const M = new Float32Array(N).fill(NaN), mc = new Float32Array(N);
  for (const p of motion) { const i = Math.floor(p.t / STEP); if (i >= 0 && i < N) { M[i] = (isNaN(M[i]) ? 0 : M[i]) + p.m; mc[i]++; } }
  for (let i = 0; i < N; i++) if (mc[i]) M[i] /= mc[i];
  const Ms = smooth(M, 2), m90 = pct(Ms, 0.9) || 1;
  // 2) GPS: velocidad (km/h), aceleración lateral (m/s²) y velocidad de bajada (m/s) en cada casilla
  const V = new Float32Array(N).fill(NaN), LAT = new Float32Array(N).fill(NaN), DIVE = new Float32Array(N).fill(NaN), AGL = new Float32Array(N).fill(NaN);
  for (const f of flights) {
    const base = elev && f.A ? elev(f.home[0], f.home[1]) : null;   // terreno del despegue (la ALT cuenta desde ahí)
    const k = Math.max(1, Math.round(STEP / dt));
    for (let i = 0; i < f.V.length; i += k) {
      const t = f.t0 + i * dt, c = Math.floor(t / STEP);
      if (c < 0 || c >= N) continue;
      const j0 = Math.max(0, i - 2), j1 = Math.min(f.V.length - 1, i + 2), span = (j1 - j0) * dt || 1;
      let dh = f.H[j1] - f.H[j0]; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
      V[c] = f.V[i];
      LAT[c] = Math.abs(dh / span) * f.V[i] / 3.6;
      if (f.A) DIVE[c] = -(f.A[j1] - f.A[j0]) / span;
      if (base !== null) AGL[c] = base + f.A[i] - elev(f.X[i], f.Y[i]);
    }
  }
  // velocidad: cuánto pasa de lo habitual del vuelo (la mediana) hacia lo más rápido (un crucero normal no cuenta)
  const vmed = pct(V, 0.5), vtop = Math.max(vmed + 20, pct(V, 0.99)), lat95 = Math.max(3, pct(LAT, 0.95));
  // rasante: entre lo más bajo del vuelo (percentil 3) y lo bajo (percentil 30); solo si el vuelo tiene desnivel
  const aLo = pct(AGL, 0.03), aHi = pct(AGL, 0.3), aOk = isFinite(aLo) && isFinite(aHi) && aHi - aLo > 5;
  const I = new Float32Array(N), why = new Array(N).fill('');
  const val = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const cand = [];
    if (isFinite(Ms[i]) && Ms[i] > 0) cand.push(['movimiento', 0.6 * Math.min(1.5, Ms[i] / m90), Ms[i] / m90]);
    if (isFinite(V[i])) {
      cand.push(['velocidad', Math.min(1, Math.max(0, (V[i] - vmed) / (vtop - vmed))) ** 1.5, V[i]]);
      if (isFinite(LAT[i])) cand.push(['giro', 0.9 * Math.min(1.2, LAT[i] / lat95), LAT[i]]);
      if (isFinite(DIVE[i]) && DIVE[i] > 3) cand.push(['picado', Math.min(1.3, DIVE[i] / 18), DIVE[i]]);
      if (aOk && isFinite(AGL[i]) && AGL[i] < aHi && V[i] > 35)
        // lo más bajo del vuelo gana al picado que suele llevar hasta ahí; lo solo «bajo» cuenta poco
        cand.push(['rasante', 1.15 * Math.min(1, (aHi - AGL[i]) / (aHi - aLo)) ** 1.5 * Math.min(1, V[i] / 60), V[i]]);
    }
    // parado (en el suelo, en la mano): no cuenta
    const still = isFinite(V[i]) ? V[i] < 12 : isFinite(Ms[i]) && Ms[i] < 0.15 * m90;
    if (still || !cand.length) continue;
    cand.sort((x, y) => y[1] - x[1]);
    I[i] = cand[0][1]; why[i] = cand[0][0]; val[i] = cand[0][2];
  }
  const Is = smooth(I, 1);
  // 3) picos: el más alto, luego el siguiente a más de `gap` s de los elegidos… (ni pegados al principio ni al final)
  // Una maniobra larga (una bajada de un minuto) es un solo momento: al elegir un pico se descarta toda la meseta
  // de interés que lo rodea (mientras siga por encima del 60 % del pico).
  const picked = [], minI = 0.25, used = new Uint8Array(N);
  const order = Array.from(Is.keys()).sort((x, y) => Is[y] - Is[x]);
  for (const i of order) {
    if (picked.length >= n || Is[i] < minI) break;
    const t = (i + 0.5) * STEP;
    if (used[i] || t < 1.5 || t > duration - 1) continue;
    if (picked.some(p => Math.abs(p.t - t) < gap)) continue;
    // variedad: dos del mismo tipo (dos picados de la misma bajada), solo si están a más de 25 s
    const w0 = (() => { let bi = i; for (let q = Math.max(0, i - 2); q <= Math.min(N - 1, i + 2); q++) if (I[q] > I[bi]) bi = q; return why[bi]; })();
    if (picked.some(p => p.why === w0 && Math.abs(p.t - t) < 25)) continue;
    const lim = Math.max(minI, 0.6 * Is[i]);
    for (let j = i; j >= 0 && Is[j] >= lim; j--) used[j] = 1;
    for (let j = i; j < N && Is[j] >= lim; j++) used[j] = 1;
    // el motivo y el valor, de la casilla más fuerte alrededor
    let bi = i; for (let q = Math.max(0, i - 2); q <= Math.min(N - 1, i + 2); q++) if (I[q] > I[bi]) bi = q;
    const a = Math.max(0, t - len * 0.62), b = Math.min(duration, a + len);
    picked.push({ t, a, b, score: Is[i], why: why[bi] || 'movimiento', value: val[bi] });
  }
  return picked.sort((x, y) => x.t - y.t);
}

export { bestMoments };
