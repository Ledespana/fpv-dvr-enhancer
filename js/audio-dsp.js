/* DSP de audio (módulo compartido por el Worker de limpieza y por la exportación).
   process(chs, sr, opt, progress) → { chs, stats }
   opt: { wind: bool, hpf: Hz (0 = off), nr: bool, strength: 0..1, gainDb, normalize: bool, target: LUFS } */

function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const h = len >> 1, tw = TW[len] || (TW[len] = makeTw(len));
    const s = inv ? 1 : -1;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < h; k++) {
        const a = i + k, b = a + h;
        const cr = tw[2 * k], ci = s * tw[2 * k + 1];
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
const TW = {};
function makeTw(len) {
  const t = new Float64Array(len);
  for (let k = 0; k < len / 2; k++) { const a = 2 * Math.PI * k / len; t[2 * k] = Math.cos(a); t[2 * k + 1] = Math.sin(a); }
  return t;
}

/* Biquad (RBJ). Devuelve [b0,b1,b2,a1,a2] normalizado. */
function biquad(type, fc, q, fs, gainDb = 0) {
  const w0 = 2 * Math.PI * fc / fs, cs = Math.cos(w0), al = Math.sin(w0) / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = (1 + cs) / 2; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
  else { // high shelf
    const A = Math.pow(10, gainDb / 40), sq = 2 * Math.sqrt(A) * al;
    b0 = A * ((A + 1) + (A - 1) * cs + sq); b1 = -2 * A * ((A - 1) + (A + 1) * cs); b2 = A * ((A + 1) + (A - 1) * cs - sq);
    a0 = (A + 1) - (A - 1) * cs + sq; a1 = 2 * ((A - 1) - (A + 1) * cs); a2 = (A + 1) - (A - 1) * cs - sq;
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
function filt(x, c) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c[0] * x[i] + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/* Sonoridad integrada (ITU-R BS.1770 / EBU R128) en LUFS. */
function loudness(chs, fs) {
  const s1 = biquad('shelf', 1681.974450955532, 0.7071752369554193, fs, 3.99984385397);
  const s2 = biquad('hp', 38.13547087613982, 0.5003270373253953, fs);
  const k = chs.map(x => filt(filt(x, s1), s2));
  const blk = Math.round(0.4 * fs), hop = Math.round(0.1 * fs);
  const z = [];
  for (let s = 0; s + blk <= k[0].length; s += hop) {
    let sum = 0;
    for (const ch of k) { let a = 0; for (let i = s; i < s + blk; i++) a += ch[i] * ch[i]; sum += a / blk; }
    z.push(sum);
  }
  if (!z.length) return -Infinity;
  const L = v => -0.691 + 10 * Math.log10(v);
  const abs = z.filter(v => L(v) > -70);
  if (!abs.length) return -Infinity;
  const rel = L(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
  const g = abs.filter(v => L(v) > rel);
  return L(g.reduce((a, b) => a + b, 0) / g.length);
}

/* Limitador de picos con anticipación (5 ms) y relajación de 60 ms. */
function limit(chs, fs, ceilDb = -1) {
  const c = Math.pow(10, ceilDb / 20), n = chs[0].length, la = Math.max(1, Math.round(0.005 * fs));
  const rel = Math.exp(-1 / (0.06 * fs));
  const peak = new Float32Array(n);
  for (let i = 0; i < n; i++) { let m = 0; for (const ch of chs) m = Math.max(m, Math.abs(ch[i])); peak[i] = m; }
  // máximo deslizante hacia delante (ventana la) con deque
  const fwd = new Float32Array(n), dq = new Int32Array(n);
  let h = 0, t = 0;
  for (let i = n - 1; i >= 0; i--) {
    while (t > h && peak[dq[t - 1]] <= peak[i]) t--;
    dq[t++] = i;
    while (dq[h] > i + la) h++;
    fwd[i] = peak[dq[h]];
  }
  let g = 1;
  for (let i = 0; i < n; i++) {
    const target = fwd[i] > c ? c / fwd[i] : 1;
    g = target < g ? target : target + (g - target) * rel;
    if (g < 1) for (const ch of chs) ch[i] *= g;
  }
}

/* Compresor (estéreo enlazado, detector RMS de 10 ms, codo suave de 6 dB, ataque 10 ms, relajación 250 ms).
   amt 0…1 fija umbral y ratio respecto a la sonoridad del tramo (refLufs): umbral de −6 a −20 dB bajo ella,
   ratio de 2:1 a 6:1. No compensa la ganancia: lo hace quien llama. La ganancia se calcula cada 8 muestras
   (la envolvente es mucho más lenta) y se interpola: ~4 veces más rápido. */
function compress(chs, fs, amt, refLufs) {
  const n = chs[0].length, B = 8;
  const thr = (isFinite(refLufs) ? refLufs : -30) - 6 - 14 * amt, ratio = 2 + 4 * amt, knee = 6, slope = 1 / ratio - 1;
  const aRms = Math.exp(-1 / (0.01 * fs)), att = Math.exp(-B / (0.01 * fs)), rel = Math.exp(-B / (0.25 * fs));
  const out = chs.map(() => new Float32Array(n));
  let ms = 0, gr = 0, g0 = 1;
  for (let s = 0; s < n; s += B) {
    const e = Math.min(n, s + B);
    for (let i = s; i < e; i++) { let m = 0; for (const ch of chs) { const v = ch[i] * ch[i]; if (v > m) m = v; } ms = aRms * ms + (1 - aRms) * m; }
    const d = 10 * Math.log10(ms + 1e-12) - thr;
    const y = 2 * d < -knee ? 0 : 2 * Math.abs(d) <= knee ? slope * (d + knee / 2) * (d + knee / 2) / (2 * knee) : slope * d;
    gr = y < gr ? att * gr + (1 - att) * y : rel * gr + (1 - rel) * y;
    const g1 = Math.pow(10, gr / 20), k = 1 / (e - s);
    for (let c = 0; c < chs.length; c++) { const x = chs[c], o = out[c]; for (let i = s; i < e; i++) o[i] = x[i] * (g0 + (g1 - g0) * (i - s + 1) * k); }
    g0 = g1;
  }
  return out;
}

/* Reducción de ruido por "spectral gating": perfil de ruido estacionario por banda
   (percentil bajo de la magnitud a lo largo del clip) y máscara suave con suavizado
   en tiempo y frecuencia. Procesa dos canales a la vez empaquetados en una FFT compleja. */
function denoise(chs, fs, strength, progress) {
  const N = 2048, H = N / 2, nb = N / 2 + 1;
  const x = chs[0], y = chs[1] || null, L = x.length;
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = Math.sin(Math.PI * (i + 0.5) / N);   // sqrt-Hann: reconstrucción perfecta al 50 %
  const F = Math.ceil(L / H) + 1;
  const re = new Float64Array(N), im = new Float64Array(N);
  const load = f => {
    const st = f * H - H;
    for (let i = 0; i < N; i++) {
      const p = st + i, ok = p >= 0 && p < L;
      re[i] = ok ? x[p] * w[i] : 0;
      im[i] = ok && y ? y[p] * w[i] : 0;
    }
  };
  const HB = 240, DB0 = -150, DBS = 0.625;   // histograma de -150 a 0 dB
  const hist = [new Uint32Array(nb * HB), new Uint32Array(nb * HB)];
  const nch = y ? 2 : 1;
  let wsum = 0; for (let i = 0; i < N; i++) wsum += w[i];
  const norm = 2 / wsum;   // magnitud en unidades de amplitud (un seno de amplitud A da ≈ A)
  const mag = (k, c) => {   // magnitud del canal c en la banda k (separando la FFT empaquetada)
    const nk = (N - k) % N;
    const xr = (re[k] + re[nk]) / 2, xi = (im[k] - im[nk]) / 2;
    const yr = (im[k] + im[nk]) / 2, yi = -(re[k] - re[nk]) / 2;
    return (c === 0 ? Math.hypot(xr, xi) : Math.hypot(yr, yi)) * norm;
  };
  // Pasada 1: perfil de ruido (cada 2 tramas basta)
  let used = 0;
  for (let f = 0; f < F; f += 2) {
    load(f); fft(re, im, false); used++;
    for (let c = 0; c < nch; c++) for (let k = 0; k < nb; k++) {
      const db = 20 * Math.log10(mag(k, c) + 1e-12);
      const bi = Math.min(HB - 1, Math.max(0, Math.floor((db - DB0) / DBS)));
      hist[c][k * HB + bi]++;
    }
    if (progress && f % 200 === 0) progress(0.3 * f / F);
  }
  // Suelo de ruido por banda: percentil 10 de la magnitud. Para ruido gaussiano la mediana queda
  // ~8,2 dB por encima y la dispersión en dB es ~5,6 dB, así que el umbral es
  // p10 + 8,2 + k·5,6. Un sonido que solo esté parte del tiempo no sube el p10 y se conserva.
  const thrDb = [new Float64Array(nb), new Float64Array(nb)];
  const kStd = 0.5 + 1.5 * strength;
  for (let c = 0; c < nch; c++) for (let k = 0; k < nb; k++) {
    let acc = 0, p10 = DB0;
    for (let b = 0; b < HB; b++) { acc += hist[c][k * HB + b]; if (acc >= used * 0.1) { p10 = DB0 + (b + 0.5) * DBS; break; } }
    thrDb[c][k] = p10 + 8.2 + kStd * 5.6;
  }
  // Pasada 2: máscara y reconstrucción
  const floor = Math.pow(10, -(12 + 28 * strength) / 20);
  const outX = new Float32Array(L), outY = y ? new Float32Array(L) : null;
  const prev = [new Float64Array(nb).fill(1), new Float64Array(nb).fill(1)];
  const m = [new Float64Array(nb), new Float64Array(nb)], g = [new Float64Array(nb), new Float64Array(nb)];
  for (let f = 0; f < F; f++) {
    load(f); fft(re, im, false);
    for (let c = 0; c < nch; c++) {
      for (let k = 0; k < nb; k++) {
        const d = 20 * Math.log10(mag(k, c) + 1e-12) - thrDb[c][k];
        m[c][k] = Math.min(1, Math.max(0, d / 6 + 0.5));
      }
      for (let k = 0; k < nb; k++) {
        const v = (m[c][Math.max(0, k - 1)] + 2 * m[c][k] + m[c][Math.min(nb - 1, k + 1)]) / 4;
        const s = 0.5 * v + 0.5 * prev[c][k];          // suavizado temporal (evita "ruido musical")
        prev[c][k] = v;
        g[c][k] = floor + (1 - floor) * s;
      }
    }
    if (!y) g[1] = g[0];
    for (let k = 0; k < nb; k++) {
      const nk = (N - k) % N;
      const xr = (re[k] + re[nk]) / 2 * g[0][k], xi = (im[k] - im[nk]) / 2 * g[0][k];
      const yr = (im[k] + im[nk]) / 2 * g[1][k], yi = -(re[k] - re[nk]) / 2 * g[1][k];
      re[k] = xr - yi; im[k] = xi + yr;
      if (nk !== k) { re[nk] = xr + yi; im[nk] = yr - xi; }
    }
    fft(re, im, true);
    const st = f * H - H;
    for (let i = 0; i < N; i++) {
      const p = st + i;
      if (p < 0 || p >= L) continue;
      outX[p] += re[i] * w[i];
      if (outY) outY[p] += im[i] * w[i];
    }
    if (progress && f % 200 === 0) progress(0.3 + 0.6 * f / F);
  }
  return { chs: y ? [outX, outY] : [outX] };
}

/* Quitar viento (micro de la cámara: GoPro, DJI Action…). El viento son golpes de banda ancha en los graves (< ~500 Hz),
   irregulares; los motores, armónicos estrechos (líneas que suben y bajan con el gas). Por trama: el «suelo» de banda
   ancha (mediana en ±120 Hz, sin los picos de los motores) se compara con el que cabe esperar a partir del de 700–1500 Hz
   (sin viento): lo que sobra por debajo de 800 Hz se atenúa tipo Wiener, así que los picos de los motores, muy por encima
   del suelo, casi no se tocan. Más un corte bajo 90 Hz (casi todo viento). Ganancias iguales en todos los canales (se
   calculan con la mezcla), así no se mueve la imagen estéreo. Prototipo elegido de oído con una DJI Action 5 (27/11). */
function dewind(chs, fs, progress) {
  const N = 2048, H = N / 4, nb = N / 2 + 1, L = chs[0].length, nch = chs.length, df = fs / N;
  const K = 1.5;                                       // intensidad elegida (la «fuerte» de las pruebas)
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));   // raíz de Hann periódica
  let ola = 0; for (let i = 0; i < N; i += H) ola += w[i] * w[i];   // 4 tramas solapadas: suma de w² constante (= 2)
  const kLow = Math.min(nb - 1, Math.ceil(800 / df)), R = Math.max(1, Math.round(120 / df));
  const r0 = Math.round(700 / df), r1 = Math.min(nb - 1, Math.round(1500 / df));
  const margin = Math.pow(10, (1 - K) * 12 / 10), gmin = Math.pow(10, -30 * K / 20);
  const shape = new Float64Array(kLow), hp = new Float64Array(nb).fill(1);
  for (let k = 0; k < kLow; k++) shape[k] = Math.sqrt(700 / Math.max(k * df, 20)) * margin;
  for (let k = 0; k < nb; k++) {   // corte bajo 90 Hz (−6 dB bajo ~50 Hz, casi todo hacia 70 Hz)
    const f = k * df; if (f >= 90) break;
    const r = Math.pow(Math.max(0, (f - 40) / 50), 2); hp[k] = Math.abs(1 - K * (1 - r));
  }
  const rel = 1 - Math.exp(-H / fs / 0.08);            // relajación ~80 ms (ataque inmediato)
  const F = Math.ceil((L + N) / H);
  const re = new Float64Array(N), im = new Float64Array(N), P = new Float64Array(nb), fl = new Float64Array(kLow);
  const g = new Float64Array(kLow), gs = new Float64Array(kLow), prev = new Float64Array(kLow).fill(1), tmp = [];
  const out = chs.map(() => new Float32Array(L));
  const CR = chs.map(() => new Float64Array(N)), CI = chs.map(() => new Float64Array(N));
  for (let f = 0; f < F; f++) {
    const st = f * H - N;
    // canales de dos en dos en una FFT compleja (re = uno, im = otro); la mezcla sale de sumar sus espectros
    for (let c = 0; c < nch; c += 2) {
      const a = chs[c], b = chs[c + 1];
      for (let i = 0; i < N; i++) { const p = st + i, ok = p >= 0 && p < L; re[i] = ok ? a[p] * w[i] : 0; im[i] = ok && b ? b[p] * w[i] : 0; }
      fft(re, im, false);
      for (let k = 0; k < N; k++) {
        const nk = (N - k) % N;
        CR[c][k] = (re[k] + re[nk]) / 2; CI[c][k] = (im[k] - im[nk]) / 2;
        if (b) { CR[c + 1][k] = (im[k] + im[nk]) / 2; CI[c + 1][k] = -(re[k] - re[nk]) / 2; }
      }
    }
    for (let k = 0; k < nb; k++) {
      let mr = 0, mi = 0; for (let c = 0; c < nch; c++) { mr += CR[c][k]; mi += CI[c][k]; }
      P[k] = (mr * mr + mi * mi) / (nch * nch);
    }
    // suelo de banda ancha: mediana en ±R bandas (con los bordes repetidos)
    for (let k = 0; k < kLow; k++) {
      tmp.length = 0;
      for (let j = k - R; j <= k + R; j++) tmp.push(P[Math.min(nb - 1, Math.max(0, j))]);
      tmp.sort((x, y) => x - y); fl[k] = tmp[R];
    }
    let ref = 0, nr = 0;
    for (let k = r0; k < r1; k++) {
      tmp.length = 0;
      for (let j = k - R; j <= k + R; j++) tmp.push(P[Math.min(nb - 1, j)]);
      tmp.sort((x, y) => x - y); ref += tmp[R]; nr++;
    }
    ref /= Math.max(1, nr);
    for (let k = 0; k < kLow; k++) {
      const ex = Math.max(0, fl[k] - ref * shape[k]);
      g[k] = Math.max(gmin, Math.sqrt(Math.min(1, Math.max(0, 1 - ex / (P[k] + 1e-20)))));
    }
    for (let k = 0; k < kLow; k++) {
      const v = (g[Math.max(0, k - 1)] + g[k] + (k + 1 < kLow ? g[k + 1] : 1)) / 3;   // encima de 800 Hz, 1
      gs[k] = v < prev[k] ? v : prev[k] + (v - prev[k]) * rel;
      prev[k] = gs[k];
    }
    for (let c = 0; c < nch; c += 2) {
      const twoCh = c + 1 < nch;
      for (let k = 0; k < nb; k++) {
        const gk = (k < kLow ? gs[k] : 1) * hp[k], nk = (N - k) % N;
        const xr = CR[c][k] * gk, xi = CI[c][k] * gk;
        const yr = twoCh ? CR[c + 1][k] * gk : 0, yi = twoCh ? CI[c + 1][k] * gk : 0;
        re[k] = xr - yi; im[k] = xi + yr;
        if (nk !== k) { re[nk] = xr + yi; im[nk] = yr - xi; }
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) {
        const p = st + i; if (p < 0 || p >= L) continue;
        out[c][p] += re[i] * w[i] / ola;
        if (twoCh) out[c + 1][p] += im[i] * w[i] / ola;
      }
    }
    if (progress && f % 400 === 0) progress(0.25 * f / F);
  }
  return out;
}

/* Atenuador de chasquidos: ráfagas cortas (< ~60 ms) que sobresalen mucho del nivel local
   (mediana de 300 ms) se bajan a ese nivel. Los sonidos sostenidos no se tocan. */
function declick(chs, fs, amount) {
  const hop = Math.max(1, Math.round(0.005 * fs)), win = 2 * hop, n = chs[0].length;
  const F = Math.ceil(n / hop);
  const env = new Float32Array(F);
  for (let f = 0; f < F; f++) {
    const a = f * hop - hop / 2, b = a + win;
    let e = 0, cnt = 0;
    for (const ch of chs) for (let i = Math.max(0, a); i < Math.min(n, b); i++) { e += ch[i] * ch[i]; cnt++; }
    env[f] = Math.sqrt(e / Math.max(1, cnt));
  }
  const R = 30, T = 2.5, buf = [];
  const gain = new Float32Array(F);
  for (let f = 0; f < F; f++) {
    buf.length = 0;
    for (let k = Math.max(0, f - R); k <= Math.min(F - 1, f + R); k++) buf.push(env[k]);
    buf.sort((x, y) => x - y);
    const med = buf[buf.length >> 1] + 1e-6;
    const r = env[f] / med;
    gain[f] = r > T ? Math.pow((T * med) / env[f], amount) : 1;
  }
  // ataque inmediato (con 1 trama de margen) y relajación de ~25 ms
  const g2 = new Float32Array(F);
  const rel = Math.exp(-hop / (0.025 * fs));
  let g = 1;
  for (let f = 0; f < F; f++) {
    const target = Math.min(gain[f], f + 1 < F ? gain[f + 1] : 1);
    g = target < g ? target : target + (g - target) * rel;
    g2[f] = g;
  }
  for (const ch of chs) for (let i = 0; i < n; i++) {
    const x = i / hop, f0 = Math.min(F - 1, Math.floor(x)), f1 = Math.min(F - 1, f0 + 1), t = x - f0;
    ch[i] *= g2[f0] * (1 - t) + g2[f1] * t;
  }
  return chs;
}

function process(chsIn, fs, opt, progress) {
  let chs = chsIn.map(c => Float32Array.from(c));
  const stats = { lufsIn: loudness(chs, fs) };
  if (opt.wind) chs = dewind(chs, fs, progress);
  if (opt.hpf > 0) {
    const c = biquad('hp', opt.hpf, 0.7071, fs);
    chs = chs.map(x => filt(filt(x, c), c));     // 24 dB/oct
  }
  if (opt.nr && opt.strength > 0) {
    // Hasta 2 canales por pasada; más canales se procesan por pares
    const out = [];
    for (let i = 0; i < chs.length; i += 2) {
      const r = denoise(chs.slice(i, i + 2), fs, opt.strength, progress);
      out.push(...r.chs);
    }
    chs = out;
  }
  if (opt.declick) chs = declick(chs, fs, 0.9);
  if (opt.gainDb) { const g = Math.pow(10, opt.gainDb / 20); for (const ch of chs) for (let i = 0; i < ch.length; i++) ch[i] *= g; }
  if (opt.normalize) {
    const l = loudness(chs, fs);
    stats.lufsPre = l;
    // Si tras limpiar casi no queda sonido, no se sube: solo amplificaría el ruido residual
    if (isFinite(l) && l > -45) {
      const gdb = Math.max(-20, Math.min(15, (opt.target ?? -14) - l));
      const g = Math.pow(10, gdb / 20);
      for (const ch of chs) for (let i = 0; i < ch.length; i++) ch[i] *= g;
      stats.normGain = gdb;
    }
  }
  limit(chs, fs, -1);
  stats.lufsOut = loudness(chs, fs);
  if (progress) progress(1);
  return { chs, stats };
}

export { compress, process, loudness, limit, dewind };
