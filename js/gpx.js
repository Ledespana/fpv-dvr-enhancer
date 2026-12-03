/* ==========================================================================
   Ruta GPX → la misma forma que la lectura del OSD (mapa.js: buildFlights) · sin DOM (se prueba con Deno)
   --------------------------------------------------------------------------
   Para quien no tiene la posición en el OSD: el log de ArduPilot o INAV (Mission Planner y Blackbox Explorer lo
   exportan a GPX), un registrador GPS o una app del móvil (r/fpv, 30/11). Solo cuentan los puntos de track (trkpt)
   con hora: la hora es lo que permite colocar la ruta en el tiempo del vídeo.
   Tiempo: segundos desde el primer punto con hora (tiempo del GPS). tiempo del GPS = tiempo del vídeo + desfase
   (state.tele.off, como el modo cámara).
   ========================================================================== */

const GAP_S = 30;          // más de esto sin puntos: otro vuelo (o el registrador en pausa)
const MAX_S = 12 * 3600;   // un día de registrador como mucho

/** { flights: [{ t0, t1, points: [{ t, lat, lng }] }], alt: [{ t, a }] | null, start: Date, dur } o lanza un Error con el
    motivo (en español, para el aviso). */
function parseGpx(text) {
  if (!/<(?:\w+:)?gpx[\s>]/i.test(text)) throw new Error('El archivo no parece un GPX.');
  const raw = [];
  const re = /<(?:\w+:)?trkpt\b([^>]*?)(\/?)>([\s\S]*?)(?:<\/(?:\w+:)?trkpt>|(?=<(?:\w+:)?trkpt\b)|$)/gi;
  let m, withoutTime = 0;
  while ((m = re.exec(text))) {
    const attrs = m[1], body = m[2] === '/' ? '' : m[3];
    const lat = num(attr(attrs, 'lat')), lng = num(attr(attrs, 'lon'));
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) continue;
    const time = tag(body, 'time'), ms = time ? Date.parse(time) : NaN;
    if (!isFinite(ms)) { withoutTime++; continue; }
    raw.push({ ms, lat, lng, ele: num(tag(body, 'ele')) });
  }
  if (raw.length < 10) {
    throw new Error(withoutTime ? 'Los puntos del GPX no llevan la hora, y sin ella no se puede colocar la ruta en el vídeo.'
      : 'El GPX no tiene una ruta (puntos de track con hora).');
  }
  raw.sort((a, b) => a.ms - b.ms);   // estable: los de la misma hora quedan en el orden del archivo
  // Mission Planner (logs de ArduPilot) escribe la hora en segundos enteros: 5 puntos seguidos con el mismo segundo.
  // Se reparten dentro de ese segundo (la hora real está entre S y S+1) en vez de quedarse con uno.
  const t0ms = raw[0].ms, pts = [];
  for (let i = 0; i < raw.length;) {
    let j = i; while (j < raw.length && raw[j].ms === raw[i].ms) j++;
    const k = j - i, span = k > 1 ? Math.min(1000, j < raw.length ? raw[j].ms - raw[i].ms : 1000) : 0;
    for (let q = i; q < j; q++) {
      const t = (raw[q].ms - t0ms + (k > 1 ? span * (q - i + 0.5) / k : 0)) / 1000;
      if (t > MAX_S) break;
      if (pts.length && t <= pts[pts.length - 1].t) continue;
      pts.push({ t, lat: raw[q].lat, lng: raw[q].lng, ele: raw[q].ele });
    }
    i = j;
  }
  const flights = [];
  let cur = null;
  for (const p of pts) {
    if (!cur || p.t - cur.points[cur.points.length - 1].t > GAP_S) { cur = { points: [] }; flights.push(cur); }
    cur.points.push({ t: p.t, lat: p.lat, lng: p.lng });
  }
  for (const f of flights) { f.t0 = f.points[0].t; f.t1 = f.points[f.points.length - 1].t; }
  const real = flights.filter(f => f.points.length >= 2 && f.t1 - f.t0 >= 2);
  if (!real.length) throw new Error('El GPX no tiene una ruta (puntos de track con hora).');
  // altitud sobre el primer punto (el despegue), como la ALT del OSD; null si el GPX no la lleva
  const withEle = pts.filter(p => isFinite(p.ele));
  const alt = withEle.length >= pts.length * 0.5 ? withEle.map(p => ({ t: p.t, a: p.ele - withEle[0].ele })) : null;
  return { flights: real, alt, start: new Date(t0ms), dur: pts[pts.length - 1].t, points: pts.length };
}

function attr(s, name) { const m = new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']*)["\']', 'i').exec(s); return m ? m[1] : null; }
function tag(s, name) { const m = new RegExp('<(?:\\w+:)?' + name + '\\b[^>]*>([^<]*)<', 'i').exec(s); return m ? m[1].trim() : null; }
function num(s) { return s === null || s === undefined || s === '' ? NaN : +s; }

/* ---------- sincronización con el vídeo ----------
   El DVR no suele llevar una hora fiable, así que la ruta se coloca comparando curvas (prototipo con 4 DVR con Plus
   Code, 30/11: el GPX sacado de la propia ruta del OSD, a 1 o 5 Hz, con ruido de 1–5 m, empezando antes o después del
   vídeo): el GIRO de la imagen (desplazamiento horizontal: al girar, la imagen se mueve de lado) frente al cambio de
   rumbo del GPS, con signo y sin él, y, con menos peso, el movimiento de la imagen frente a la velocidad. En 3 vuelos
   de 4–9 min, con 10 ruidos distintos cada uno: dentro de ±4 s (casi siempre ±1 s) en 30/30 con GPX a 5 Hz y ±1 m
   (lo típico de un log de la controladora), 29/30 a 1 Hz y ±2,5 m, 27/30 con ±5 m. En un vuelo de 55 s, 1–6 de 10:
   ahí se arrastra la barra GPS. La velocidad sola o el movimiento solo no sirven (el ruido del analógico también
   «se mueve»); filtrar más el rumbo del GPS o cambiar los pesos no mejoró nada. */
const STEP = 0.2;
const TW = 80, TH = 45, MAXD = 24;   // miniaturas del vídeo y desplazamiento máximo buscado (px por muestra)
const TURN_LAG = 1.3;                // el rumbo del GPS va por detrás del giro de la cámara: ~1,8 s en cuadricópteros, ~0,8 s en el avión de ArduPilot

/** Perfil de columnas (suma de cada columna, sin las filas de los bordes) de una miniatura gris TW×TH. */
function colProfile(g) {
  const p = new Float64Array(TW);
  // sin las 9 filas de arriba y de abajo: ahí suele ir el OSD, que no se mueve y tira hacia «sin giro»
  for (let x = 0; x < TW; x++) { let s = 0; for (let y = 9; y < TH - 9; y++) s += g[y * TW + x]; p[x] = s; }
  let m = 0; for (const v of p) m += v; m /= TW;
  for (let x = 0; x < TW; x++) p[x] -= m;
  return p;
}
/** Desplazamiento horizontal (px) entre dos perfiles: el de más correlación, afinado con una parábola; 0 si no se parece. */
function shiftOf(a, b) {
  let bd = 0, bc = -Infinity; const cs = [];
  for (let d = -MAXD; d <= MAXD; d++) {
    let s = 0, a2 = 0, b2 = 0;
    for (let x = Math.max(0, -d); x < Math.min(TW, TW - d); x++) { const u = a[x], v = b[x + d]; s += u * v; a2 += u * u; b2 += v * v; }
    const c = s / Math.sqrt(a2 * b2 + 1e-9); cs.push(c); if (c > bc) { bc = c; bd = d; }
  }
  const i = bd + MAXD; let fx = 0;
  if (i > 0 && i < cs.length - 1) { const den = cs[i - 1] - 2 * cs[i] + cs[i + 1]; if (den < 0) fx = 0.5 * (cs[i - 1] - cs[i + 1]) / den; }
  return bc > 0.5 ? bd + fx : 0;
}
/** Curvas del vídeo desde miniaturas grises TW×TH (unas 5 por segundo, en orden): giro (px/s, con signo: girar a la
    derecha mueve la imagen a la izquierda, así que se cambia el signo) y movimiento (diferencia media). */
function videoMeter() {
  let prevG = null, prevP = null, prevT = 0;
  const turn = [], motion = [];
  return {
    push(g, t) {
      const p = colProfile(g);
      if (prevP && t > prevT) {
        turn.push({ t, v: -shiftOf(prevP, p) / (t - prevT) });
        let s = 0; for (let i = 0; i < g.length; i++) s += Math.abs(g[i] - prevG[i]);
        motion.push({ t, m: s / g.length });
      }
      prevG = g; prevP = p; prevT = t;
    },
    curves: () => ({ turn, motion }),
  };
}

/** Suavizado gaussiano que se salta los huecos (NaN). */
function smooth(A, sig) {
  const k = Math.ceil(3 * sig / STEP), out = new Float64Array(A.length), w = [];
  for (let q = -k; q <= k; q++) w.push(Math.exp(-((q * STEP) ** 2) / (2 * sig * sig)));
  for (let i = 0; i < A.length; i++) {
    let s = 0, ws = 0;
    for (let q = -k; q <= k; q++) { const v = A[i + q]; if (v === undefined || isNaN(v)) continue; s += v * w[q + k]; ws += w[q + k]; }
    out[i] = ws ? s / ws : NaN;
  }
  return out;
}
/** Curvas del GPS cada STEP desde t = 0: giro con signo (°/s, D), giro sin signo (°/s, W) y velocidad (m/s, V); NaN entre vuelos. */
function gpsCurves(res) {
  const all = res.flights.flatMap(f => f.points);
  const lat0 = all.reduce((s, p) => s + p.lat, 0) / all.length;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
  const end = Math.max(...res.flights.map(f => f.t1)), n = Math.ceil(end / STEP) + 1;
  const X = new Float64Array(n).fill(NaN), Y = new Float64Array(n).fill(NaN);
  for (const f of res.flights) {
    const P = f.points;
    let j = 0;
    for (let i = Math.ceil(f.t0 / STEP); i <= Math.floor(f.t1 / STEP) && i < n; i++) {
      const t = i * STEP;
      while (j < P.length - 2 && P[j + 1].t < t) j++;
      const a = P[j], b = P[Math.min(j + 1, P.length - 1)], u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
      X[i] = (a.lng + (b.lng - a.lng) * u) * kx; Y[i] = (a.lat + (b.lat - a.lat) * u) * ky;
    }
  }
  const SX = smooth(X, 1), SY = smooth(Y, 1), V = new Float64Array(n).fill(NaN), H = new Float64Array(n).fill(NaN);
  const D = new Float64Array(n).fill(NaN), W = new Float64Array(n).fill(NaN);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    if (isNaN(X[i])) continue;
    const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3);
    if (isNaN(X[a]) || isNaN(X[b])) { H[i] = prev; V[i] = 0; continue; }
    const dx = SX[b] - SX[a], dy = SY[b] - SY[a];
    V[i] = Math.hypot(dx, dy) / ((b - a) * STEP || 1);
    let h = V[i] > 1.5 ? Math.atan2(dx, dy) : prev;   // parado: se mantiene el rumbo
    h = prev + Math.atan2(Math.sin(h - prev), Math.cos(h - prev)); H[i] = prev = h;
  }
  const rate = (i, r) => { const a = Math.max(0, i - r), b = Math.min(n - 1, i + r); return isNaN(H[a]) || isNaN(H[b]) || b === a ? NaN : (H[b] - H[a]) / ((b - a) * STEP) * 180 / Math.PI; };
  for (let i = 0; i < n; i++) { if (isNaN(H[i])) continue; D[i] = rate(i, 2); W[i] = Math.abs(rate(i, 3)); }
  return { D: smooth(D, 0.4), W: smooth(W, 0.6), V: smooth(V, 0.6), n };
}
/** Curva {t, valor}[] → muestras cada STEP desde 0 (NaN donde no hay). */
function onGrid(pts, key, n) {
  const A = new Float64Array(n).fill(NaN);
  for (const p of pts) { const i = Math.round(p.t / STEP); if (i >= 0 && i < n) A[i] = p[key]; }
  return A;
}
/** Correlación (Pearson en el solape) para cada desfase L en muestras: tiempo del GPS = tiempo del vídeo + L·STEP. */
function corrCurve(vid, gps) {
  const minOv = Math.round(0.8 * Math.min(vid.length, gps.length)), L0 = -(vid.length - minOv), out = [];
  for (let L = L0; L <= gps.length - minOv; L++) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, c = 0;
    const i0 = Math.max(0, -L), i1 = Math.min(vid.length, gps.length - L);
    for (let i = i0; i < i1; i++) { const a = vid[i], b = gps[i + L]; if (isNaN(a) || isNaN(b)) continue; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; c++; }
    let r = NaN;
    if (c >= minOv * 0.5) { const cov = sab / c - sa / c * sb / c, va = saa / c - (sa / c) ** 2, vb = sbb / c - (sb / c) ** 2; r = cov / Math.sqrt(Math.max(1e-12, va * vb)); }
    out.push(r);
  }
  return { L0, r: out };
}
/** Desfase (s) que mejor coloca la ruta: tiempo del GPS = tiempo del vídeo + off, con su confianza (0–1); null si no
    hay con qué. video: { turn, motion } de videoMeter; dur: duración del vídeo (s). */
function syncGpx(res, video, dur) {
  const G = gpsCurves(res), nV = Math.max(1, Math.ceil(dur / STEP));
  if (video.turn.length < 25 || G.n < 25) return null;
  const T = smooth(onGrid(video.turn, 'v', nV), 1), GD = smooth(G.D, 1);
  const c1 = corrCurve(T, GD);
  const c2 = corrCurve(T.map(Math.abs), GD.map(Math.abs));
  const M = onGrid(video.motion, 'm', nV).map(v => Math.log(0.5 + v));
  const F = G.V.map((v, i) => Math.log(1 + v) + Math.log(1 + G.W[i] / 10));
  const c3 = corrCurve(smooth(M, 2), smooth(F, 2));
  const val = r => (isFinite(r) ? r : -1);
  const S = c1.r.map((r, i) => val(r) + val(c2.r[i]) + 0.5 * val(c3.r[i]));
  let k = 0; for (let i = 1; i < S.length; i++) if (S[i] > S[k]) k = i;
  if (!(S[k] > 0)) return null;
  let frac = 0;
  if (k > 0 && k < S.length - 1) { const a = S[k - 1], b = S[k], c = S[k + 1], den = a - 2 * b + c; if (den < 0) frac = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)); }
  let second = -Infinity; for (let i = 0; i < S.length; i++) if (Math.abs(i - k) > 2 / STEP && S[i] > second) second = S[i];
  const conf = isFinite(second) ? Math.max(0, Math.min(1, (S[k] - second) / S[k])) : 0.5;
  return { off: (c1.L0 + k + frac) * STEP - TURN_LAG, conf, score: S[k] };
}

/** Retraso del rumbo de una ruta frente al giro de la imagen, en s (la ruta va «lag» por detrás: tiempo de la ruta =
    tiempo del vídeo + lag). En la ruta leída del OSD el minimapa giraba 1–2,5 s después que la imagen en cuadricópteros
    (la cámara gira y la trayectoria la sigue después; más el retraso del GPS y del OSD): «GPS is delayed with the
    video» (formulario, 30/11). Pico de la correlación del giro con signo entre −1 y 4 s; null si no es claro (r < 0,3:
    pocos giros) o no hay con qué. res: ruta en el tiempo del vídeo; video: videoMeter().curves(). */
function turnLag(res, video, dur) {
  const nV = Math.max(1, Math.ceil(dur / STEP));
  if (!res || !res.flights || !res.flights.length || video.turn.length < 50) return null;
  const G = gpsCurves(res), T = smooth(onGrid(video.turn, 'v', nV), 1), GD = smooth(G.D, 1);
  const pear = L => {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, c = 0;
    for (let i = Math.max(0, -L); i < T.length && i + L < GD.length; i++) {
      const a = T[i], b = GD[i + L]; if (isNaN(a) || isNaN(b)) continue;
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; c++;
    }
    if (c < 50) return NaN;
    const v = (saa / c - (sa / c) ** 2) * (sbb / c - (sb / c) ** 2);
    return v > 0 ? (sab / c - sa / c * sb / c) / Math.sqrt(v) : NaN;
  };
  let best = null;
  for (let L = -5; L <= 20; L++) { const r = pear(L); if (isFinite(r) && (!best || r > best.r)) best = { L, r }; }
  if (!best || best.r < 0.3) return null;
  const a = pear(best.L - 1), b = best.r, c = pear(best.L + 1), den = a - 2 * b + c;
  const frac = isFinite(a) && isFinite(c) && den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
  return { lag: (best.L + frac) * STEP, r: best.r };
}

/** Lado mayor de la zona de la ruta, en km. */
function extentKm(res) {
  const all = res.flights.flatMap(f => f.points);
  let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
  for (const p of all) { a = Math.min(a, p.lat); b = Math.max(b, p.lat); c = Math.min(c, p.lng); d = Math.max(d, p.lng); }
  return Math.max((b - a) * 110.54, (d - c) * 111.32 * Math.cos((a + b) / 2 * Math.PI / 180));
}
/** La ruta solo entre t0 y t1 (tiempo del GPS); null si no queda nada. Para un registrador que lleva también el viaje
    en coche: el relieve de toda la zona serían miles de teselas. */
function cropGpx(res, t0, t1) {
  const flights = res.flights.map(f => ({ points: f.points.filter(p => p.t >= t0 && p.t <= t1) }))
    .filter(f => f.points.length >= 2).map(f => ({ ...f, t0: f.points[0].t, t1: f.points[f.points.length - 1].t }));
  if (!flights.length) return null;
  return { ...res, flights, alt: res.alt ? res.alt.filter(p => p.t >= t0 && p.t <= t1) : null };
}

export { cropGpx, extentKm, parseGpx, syncGpx, turnLag, videoMeter, TW as GPX_TW, TH as GPX_TH };
