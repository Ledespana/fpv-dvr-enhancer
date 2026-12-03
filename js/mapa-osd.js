/* ==========================================================================
   Lectura de la posición GPS del OSD (Plus Code) · sin DOM (se prueba con Deno)
   --------------------------------------------------------------------------
   El OSD de Betaflight puede mostrar la posición como Plus Code (p. ej. 8FH4H597+WFR, ±3 m).
   Se lee del propio vídeo, sin ficheros de telemetría:
     1. localizar la fila del Plus Code: se busca el «+» y se comprueba que a su izquierda hay
        8 caracteres del alfabeto y a su derecha 2–3 (rejilla fija del OSD)
     2. en cada fotograma muestreado (~5 por segundo) se guarda la franja de esa fila y se puntúan
        sus 12 celdas contra las plantillas (correlación normalizada, con pequeño desplazamiento)
     3. al terminar: se afinan las plantillas con el prefijo (los 6 primeros caracteres no cambian en
        un vuelo: son muestras etiquetadas gratis del propio vídeo) y se decodifica con Viterbi entre
        varias lecturas posibles por fotograma, eligiendo la secuencia que un dron puede volar.
   Perfiles: 'analog' (MAX7456, fotograma reescalado a 640×480). 'dji' (lienzo HD de las gafas
   digitales) queda previsto para cuando haya grabaciones de prueba.
   ========================================================================== */
import { PLANTILLAS } from './mapa-plantillas.js';

const A = '23456789CFGHJMPQRVWX';            // alfabeto del Plus Code
const OSD_W = 640, OSD_H = 480;
const BASE_CW = 22.8, BASE_CH = 29.9;      // celda con la que se entrenaron las plantillas (23×30 px sin escalar)

const PERFILES = {
  analog: {
    w: OSD_W, h: OSD_H,
    // tamaño de celda en el fotograma de 640×480: PAL (~30 px de alto) y NTSC (~36), y algo más estrecho
    // para DVR que recortan los bordes
    cells: [[22.8, 29.9], [22.8, 35.9], [20.6, 29.9], [20.6, 35.9]],
  },
  dji: null,   // futuro: lienzo HD (53×20) del OSD de Betaflight en las gafas DJI
};

/* ---------- plantillas ---------- */
function loadTemplates() {
  const { chars, tw, th, int8 } = PLANTILLAS, D = tw * th, K = chars.length;
  const bin = typeof atob === 'function' ? atob(int8) : Buffer.from(int8, 'base64').toString('binary');
  const T = new Float32Array(K * D);
  for (let k = 0; k < K; k++) {
    let s = 0, n = 0;
    for (let i = 0; i < D; i++) { let v = bin.charCodeAt(k * D + i); if (v > 127) v -= 256; T[k * D + i] = v; s += v; }
    s /= D;
    for (let i = 0; i < D; i++) { T[k * D + i] -= s; n += T[k * D + i] ** 2; }
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < D; i++) T[k * D + i] /= n;
  }
  return { T, K, D, tw, th, chars, plus: chars.indexOf('+'), alpha: [...A].map(c => chars.indexOf(c)) };
}

/** Celda (x0, y0, cw, ch) del fotograma gris g (ancho gw) remuestreada a nx×ny y normalizada (media 0, norma 1). */
function patch(g, gw, gh, x0, y0, cw, ch, nx, ny, out) {
  const sx = cw / nx, sy = ch / ny;
  let m = 0, k = 0;
  if (Math.abs(sx - 1) < 0.03 && Math.abs(sy - 1) < 0.03) {
    // sin escala: recorte de píxeles enteros (como se entrenaron las plantillas; sin el desenfoque bilineal)
    const xi0 = Math.max(0, Math.min(gw - nx, Math.round(x0))), yi0 = Math.max(0, Math.min(gh - ny, Math.round(y0)));
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, k++) { const v = g[(yi0 + j) * gw + xi0 + i]; out[k] = v; m += v; }
  } else

  for (let j = 0; j < ny; j++) {
    const y = y0 + (j + 0.5) * sy - 0.5, yi = Math.max(0, Math.min(gh - 2, Math.floor(y))), fy = Math.min(1, Math.max(0, y - yi));
    for (let i = 0; i < nx; i++, k++) {
      const x = x0 + (i + 0.5) * sx - 0.5, xi = Math.max(0, Math.min(gw - 2, Math.floor(x))), fx = Math.min(1, Math.max(0, x - xi));
      const p = yi * gw + xi;
      const v = (g[p] * (1 - fx) + g[p + 1] * fx) * (1 - fy) + (g[p + gw] * (1 - fx) + g[p + gw + 1] * fx) * fy;
      out[k] = v; m += v;
    }
  }
  m /= k;
  let n = 0;
  for (let i = 0; i < k; i++) { out[i] -= m; n += out[i] * out[i]; }
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < k; i++) out[i] /= n;
  return out;
}
function dot(T, k, D, p) { let s = 0; const o = k * D; for (let i = 0; i < D; i++) s += T[o + i] * p[i]; return s; }
/** Plantilla k remuestreada a nx×ny (para la búsqueda gruesa a media resolución). */
function smallTemplate(TT, k, nx, ny) {
  const g = new Float32Array(TT.tw * TT.th);
  for (let i = 0; i < g.length; i++) g[i] = TT.T[k * TT.D + i];
  const out = new Float32Array(nx * ny);
  // patch() espera 0..255 pero solo necesita valores: escala lineal no cambia la normalización
  return patch(g, TT.tw, TT.th, 0, 0, TT.tw, TT.th, nx, ny, out);
}

/** Reescalado bilineal de una imagen gris a nw×nh (Float32Array). */
function resize(g, w, h, nw, nh) {
  const out = new Float32Array(nw * nh), sx = w / nw, sy = h / nh;
  for (let j = 0; j < nh; j++) {
    const y = (j + 0.5) * sy - 0.5, yi = Math.max(0, Math.min(h - 2, Math.floor(y))), fy = Math.min(1, Math.max(0, y - yi));
    for (let i = 0; i < nw; i++) {
      const x = (i + 0.5) * sx - 0.5, xi = Math.max(0, Math.min(w - 2, Math.floor(x))), fx = Math.min(1, Math.max(0, x - xi)), p = yi * w + xi;
      out[j * nw + i] = (g[p] * (1 - fx) + g[p + 1] * fx) * (1 - fy) + (g[p + w] * (1 - fx) + g[p + w + 1] * fx) * fy;
    }
  }
  return out;
}

/* ---------- 1. localizar la fila del Plus Code ---------- */
function findRow(g, TT, prof) {
  const { w, h } = prof;
  const best = [];
  const tmp = new Float32Array(TT.D);
  for (const [cw, ch] of prof.cells) {
    // búsqueda gruesa del «+»: imagen reducida para que la celda mida nx×ny y correlación normalizada en
    // cada posición (medias y varianzas con imágenes integrales)
    const nx = Math.round(TT.tw / 2), ny = Math.round(TT.th / 2), st = smallTemplate(TT, TT.plus, nx, ny);
    const fx = nx / (TT.tw * cw / BASE_CW), fy = ny / (TT.th * ch / BASE_CH);
    const sw = Math.round(w * fx), sh = Math.round(h * fy), I = resize(g, w, h, sw, sh);
    const S1 = new Float64Array((sw + 1) * (sh + 1)), S2 = new Float64Array((sw + 1) * (sh + 1));
    for (let y = 0; y < sh; y++) { let a = 0, b = 0; for (let x = 0; x < sw; x++) { const v = I[y * sw + x]; a += v; b += v * v; S1[(y + 1) * (sw + 1) + x + 1] = S1[y * (sw + 1) + x + 1] + a; S2[(y + 1) * (sw + 1) + x + 1] = S2[y * (sw + 1) + x + 1] + b; } }
    const N = nx * ny, cand = [];
    for (let y = 0; y + ny <= sh; y++) for (let x = 0; x + nx <= sw; x++) {
      const i0 = y * (sw + 1) + x, i1 = (y + ny) * (sw + 1) + x;
      const s1 = S1[i1 + nx] - S1[i1] - S1[i0 + nx] + S1[i0], s2 = S2[i1 + nx] - S2[i1] - S2[i0 + nx] + S2[i0];
      const vr = s2 - s1 * s1 / N;
      if (vr < 200 * N) continue;                     // celda lisa: no hay carácter
      let d = 0;
      for (let j = 0, q = 0; j < ny; j++) { const r = (y + j) * sw + x; for (let i = 0; i < nx; i++, q++) d += st[q] * I[r + i]; }
      const ncc = d / Math.sqrt(vr);
      if (ncc > 0.55) cand.push([ncc, x / fx, y / fy]);
    }
    cand.sort((a, b) => b[0] - a[0]);
    const picked = [];
    for (const c of cand) { if (picked.every(q => Math.abs(q[1] - c[1]) > cw || Math.abs(q[2] - c[2]) > ch)) picked.push(c); if (picked.length >= 12) break; }
    for (const [, cx, cy] of picked) {
      // afinar el «+» a 1 px y comprobar la fila con varias anchuras de celda
      let bp = [-1, cx, cy];
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const s = dot(TT.T, TT.plus, TT.D, patch(g, w, h, cx + dx, cy + dy, TT.tw * cw / BASE_CW, TT.th * ch / BASE_CH, TT.tw, TT.th, tmp));
        if (s > bp[0]) bp = [s, cx + dx, cy + dy];
      }
      for (let pw = cw * 0.94; pw <= cw * 1.06; pw += cw * 0.01) {
        let sum = 0, n = 0, ok = true;
        for (const j of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10]) {
          const x = bp[1] + (j - 8) * pw;
          if (x < 0 || x + pw > w) { ok = false; break; }
          patch(g, w, h, x, bp[2], TT.tw * pw / BASE_CW, TT.th * ch / BASE_CH, TT.tw, TT.th, tmp);
          let m = -1; for (const k of TT.alpha) m = Math.max(m, dot(TT.T, k, TT.D, tmp));
          sum += m; n++;
        }
        if (!ok) continue;
        const score = 0.3 * bp[0] + 0.7 * sum / n;
        best.push({ score, x: bp[1], y: bp[2], pw, ch });
      }
    }
  }
  best.sort((a, b) => b.score - a.score);
  return best[0] && best[0].score > 0.6 ? best[0] : null;
}

/* ---------- decodificación del Plus Code ---------- */
function decodeOLC(code) {   // code: 11 caracteres sin «+»
  let lat = -90, lng = -180;
  const res = [20, 1, 0.05, 0.0025, 0.000125];
  for (let p = 0; p < 5; p++) { lat += A.indexOf(code[2 * p]) * res[p]; lng += A.indexOf(code[2 * p + 1]) * res[p]; }
  const d = A.indexOf(code[10]), hh = 0.000125 / 5, ww = 0.000125 / 4;
  return [lat + Math.floor(d / 4) * hh + hh / 2, lng + (d % 4) * ww + ww / 2];
}

/* ==========================================================================
   Lector: push() por fotograma muestreado, finish() al terminar el análisis
   ========================================================================== */
function createOsdReader(perfil = 'analog') {
  const prof = PERFILES[perfil];
  if (!prof) throw new Error('Perfil de OSD no disponible: ' + perfil);
  const TT = loadTemplates();
  const { D, tw, th } = TT;
  let row = null;                 // geometría de la fila del Plus Code
  const pending = [];             // fotogramas anteriores a localizar la fila (se procesan después)
  let tries = 0, sinceTry = 0;
  const frames = [];              // { t, strip, x0, y0, sw, sh, dx: Int8Array(12), dy, S: Float32Array(12*K) }
  const tmp = new Float32Array(D);
  const MARGIN = 2;

  function locate(g) {
    const r = findRow(g, TT, prof);
    if (!r) return false;
    // confirmación: el mismo sitio en otro fotograma reciente
    if (!locate.prev || Math.abs(locate.prev.x - r.x) > 3 || Math.abs(locate.prev.y - r.y) > 3) { locate.prev = r; locate.prevTry = tries; return false; }
    row = r; return true;
  }

  /** Afina la anchura de celda con todos los fotogramas guardados: un error de 0,2 px se acumula a lo largo
      de los 8 caracteres a la izquierda del «+» y confunde letras parecidas (F/P). */
  function refinePitch() {
    const { w, h } = prof, ww0 = tw / BASE_CW, hh = th * row.ch / BASE_CH;
    let best = [-1, row.pw];
    for (let pw = row.pw * 0.96; pw <= row.pw * 1.04; pw += row.pw * 0.002) {
      let sum = 0;
      for (const p of pending) for (const j of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11]) {
        let m = -1;
        for (let dy = -1; dy <= 1; dy++) {
          patch(p.g, w, h, row.x + (j - 8) * pw, row.y + dy, ww0 * pw, hh, tw, th, tmp);
          for (const k of TT.alpha) m = Math.max(m, dot(TT.T, k, D, tmp));
        }
        sum += m;
      }
      if (sum > best[0]) best = [sum, pw];
    }
    row.pw = best[1];
  }

  function readFrame(g, t) {
    const { w, h } = prof, { x, y, pw, ch } = row;
    const cx = j => x + (j - 8) * pw;
    // desplazamiento de la fila en este fotograma, por el «+»
    let bp = [-1, 0, 0];
    for (let dy = -MARGIN; dy <= MARGIN; dy++) for (let dx = -MARGIN; dx <= MARGIN; dx++) {
      const s = dot(TT.T, TT.plus, D, patch(g, w, h, x + dx, y + dy, tw * pw / BASE_CW, th * ch / BASE_CH, tw, th, tmp));
      if (s > bp[0]) bp = [s, dx, dy];
    }
    if (bp[0] < 0.3) return;
    const S = new Float32Array(12 * TT.K).fill(-1);
    const ww = tw * pw / BASE_CW, hh = th * ch / BASE_CH;
    for (let j = 0; j < 12; j++) {
      for (let ddy = -1; ddy <= 1; ddy++) for (let ddx = -1; ddx <= 1; ddx++) {
        patch(g, w, h, cx(j) + bp[1] + ddx, y + bp[2] + ddy, ww, hh, tw, th, tmp);
        for (let k = 0; k < TT.K; k++) {
          const v = dot(TT.T, k, D, tmp);
          if (v > S[j * TT.K + k]) S[j * TT.K + k] = v;      // cada carácter con su mejor alineación
        }
      }
    }
    // franja de la fila (para afinar plantillas al final)
    const x0 = Math.max(0, Math.floor(cx(0) + bp[1]) - 3), x1 = Math.min(w, Math.ceil(cx(12) + bp[1] + tw * pw / BASE_CW - pw) + 3);
    const y0 = Math.max(0, Math.floor(y + bp[2]) - 2), y1 = Math.min(h, Math.ceil(y + bp[2] + th * ch / BASE_CH) + 2);
    const sw = x1 - x0, sh = y1 - y0, strip = new Uint8Array(sw * sh);
    for (let r = 0; r < sh; r++) strip.set(g.subarray((y0 + r) * w + x0, (y0 + r) * w + x1), r * sw);
    frames.push({ t, strip, x0, y0, sw, sh, ox: bp[1], oy: bp[2], plus: bp[0], S });
  }

  return {
    perfil, size: [prof.w, prof.h],
    get located() { return !!row; },
    // visto hace poco (en los últimos 4 intentos) y falta confirmarlo: la app sigue a ritmo normal hasta entonces (mapa.js)
    get hinted() { return !!row || (!!locate.prev && tries - locate.prevTry <= 4); },
    get count() { return frames.length; },
    /** g: luminancia (Uint8Array w×h del perfil), t: segundos de vídeo. */
    push(g, t) {
      if (row) { readFrame(g, t); return; }
      pending.push({ g: g.slice(), t });
      if (pending.length > 12) pending.shift();
      // se intenta localizar cada 4 fotogramas, y se deja de intentar si tras ~2 min no aparece
      if (tries < 150 && (++sinceTry) >= 6) {
        sinceTry = 0;
        tries++;
        if (locate(g)) { refinePitch(); for (const p of pending) readFrame(p.g, p.t); pending.length = 0; }
      }
    },
    finish() { return decodeTrack(frames, row, TT, prof); },
  };
}

/* ---------- 3. afinar plantillas con el prefijo, Viterbi, vuelos ---------- */
function decodeTrack(frames, row, TT, prof) {
  if (!row || frames.length < 10) return null;
  frames.sort((a, b) => a.t - b.t);   // las copias del plano Y pueden llegar desordenadas
  const { K, D, tw, th, alpha } = TT;
  const best = (S, j) => { let mk = alpha[0]; for (const k of alpha) if (S[j * K + k] > S[j * K + mk]) mk = k; return mk; };
  // prefijo: carácter a carácter, el de mayor puntuación sumada en los fotogramas claros (más estable que
  // votar la cadena entera cuando dos letras se parecen)
  const clear = frames.filter(f => f.plus > 0.5);
  const src = clear.length >= 10 ? clear : frames;
  let pre = '';
  for (let j = 0; j < 6; j++) {
    let bk = alpha[0], bv = -Infinity;
    for (const k of alpha) { let s = 0; for (const f of src) s += f.S[j * K + k]; if (s > bv) { bv = s; bk = k; } }
    pre += TT.chars[bk];
  }
  const votes = new Map();
  for (const f of src) { const p = [0, 1, 2, 3, 4, 5].map(j => TT.chars[best(f.S, j)]).join(''); votes.set(p, (votes.get(p) || 0) + 1); }
  // afinar: plantilla = (plantilla · 200 + suma de las celdas del prefijo de este vídeo), normalizada
  const T = TT.T.slice(), acc = new Float64Array(K * D), cnt = new Uint32Array(K);
  const ww = tw * row.pw / BASE_CW, hh = th * row.ch / BASE_CH, cand9 = Array.from({ length: 9 }, () => new Float32Array(D));
  /** Las 9 posiciones (±1 px) de la celda j del fotograma f, desde la franja guardada. */
  const cells9 = (f, j) => {
    let q = 0;
    for (let ddy = -1; ddy <= 1; ddy++) for (let ddx = -1; ddx <= 1; ddx++)
      patch(f.strip, f.sw, f.sh, row.x + (j - 8) * row.pw + f.ox + ddx - f.x0, row.y + f.oy + ddy - f.y0, ww, hh, tw, th, cand9[q++]);
    return cand9;
  };
  for (const f of frames) for (let j = 0; j < 6; j++) {
    const k = TT.chars.indexOf(pre[j]), c9 = cells9(f, j);
    let bi = 0, bv = -2;
    for (let q = 0; q < 9; q++) { const v = dot(TT.T, k, D, c9[q]); if (v > bv) { bv = v; bi = q; } }
    for (let i = 0; i < D; i++) acc[k * D + i] += c9[bi][i];
    cnt[k]++;
  }
  for (let k = 0; k < K; k++) if (cnt[k]) {
    let n = 0;
    for (let i = 0; i < D; i++) { T[k * D + i] = TT.T[k * D + i] * 200 + acc[k * D + i]; n += T[k * D + i] ** 2; }
    n = Math.sqrt(n);
    for (let i = 0; i < D; i++) T[k * D + i] /= n;
  }
  // nuevas puntuaciones de las posiciones que cambian durante el vuelo
  const VAR = [6, 7, 9, 10, 11];
  for (const f of frames) for (const j of VAR) {
    const c9 = cells9(f, j);
    for (let k = 0; k < K; k++) { let m = -1; for (let q = 0; q < 9; q++) m = Math.max(m, dot(T, k, D, c9[q])); f.S[j * K + k] = m; }
  }
  // candidatos por fotograma. Los caracteres 7.º y 8.º (cientos de metros) solo toman 2–3 valores en un vuelo:
  // se prueban siempre todos los que aparecen con frecuencia en el vídeo (un error ahí desplaza el punto
  // cientos de metros y Viterbi lo descarta por imposible). En 10.º y 11.º, los 2 mejores; en el 12.º, el mejor.
  const sc = (f, j) => alpha.map(k => [k, f.S[j * K + k]]).sort((a, b) => b[1] - a[1]);
  const good = frames.filter(f => [...Array(12).keys()].filter(j => j !== 8).map(j => sc(f, j)[0][1]).sort((a, b) => a - b)[5] >= 0.5);
  const vocab = j => {
    const c = new Map(); for (const f of good) { const k = sc(f, j)[0][0]; c.set(k, (c.get(k) || 0) + 1); }
    const v = [...c.entries()].sort((a, b) => b[1] - a[1]);
    return v.filter(([, n], i) => i === 0 || n >= 0.03 * good.length).slice(0, 4).map(([k]) => k);
  };
  const V6 = vocab(6), V7 = vocab(7);
  const cands = [];
  for (const f of good) {
    const opt = (j, ks) => { const s = sc(f, j), top = s[0][1]; return ks.map(k => [TT.chars[k], top - f.S[j * K + k]]); };
    const tops = [opt(6, V6), opt(7, V7), sc(f, 9).slice(0, 2).map(([k, v]) => [TT.chars[k], sc(f, 9)[0][1] - v]),
      sc(f, 10).slice(0, 2).map(([k, v]) => [TT.chars[k], sc(f, 10)[0][1] - v]), [[TT.chars[sc(f, 11)[0][0]], 0]]];
    const list = [];
    for (const a of tops[0]) for (const b of tops[1]) for (const c of tops[2]) for (const d of tops[3]) for (const e of tops[4]) {
      const code = pre + a[0] + b[0] + c[0] + d[0] + e[0];
      const [lat, lng] = decodeOLC(code);
      list.push({ lat, lng, code, pen: a[1] + b[1] + c[1] + d[1] + e[1] });
    }
    cands.push({ t: f.t, list });
  }
  const tr = trackFromCands(cands), out = tr && cleanChain(tr, { VMAX: 55 });   // sin uniones a velocidad imposible
  if (!out) return null;
  const topVotes = [...votes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return { format: 'olc', prefix: pre, votes: topVotes, row: { x: row.x, y: row.y, pw: row.pw, ch: row.ch }, frames: frames.length, flights: out };
}


/** Ruta a partir de varias lecturas posibles por fotograma ({t, list: [{lat, lng, code, pen}]}): Viterbi con la
    velocidad que un dron puede volar, fuera los puntos sueltos, y vuelos separados por huecos. Lo comparten el
    lector de Plus Code y el de coordenadas decimales (mapa-dec.js). */
/** opts.hardJump: un salto imposible (más del doble de VMAX y 25 m) no se paga con un coste grande sino que no se da
    (INAV analógico: un dígito mal leído varios segundos seguidos salía más barato que corregirlo fotograma a fotograma). */
function trackFromCands(cands, opts = {}) {
  if (cands.length < 10) return null;
  const lat0 = cands[0].list[0].lat, lng0 = cands[0].list[0].lng;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
  for (const c of cands) for (const q of c.list) { q.x = (q.lng - lng0) * kx; q.y = (q.lat - lat0) * ky; }
  // Viterbi
  const VMAX = 30;
  let cost = cands[0].list.map(q => q.pen * 12);
  const back = [];
  for (let n = 1; n < cands.length; n++) {
    const dt = cands[n].t - cands[n - 1].t, P = cands[n - 1].list, Q = cands[n].list;
    const nc = new Array(Q.length), bk = new Int16Array(Q.length);
    for (let a = 0; a < Q.length; a++) {
      let bv = Infinity, bi = 0;
      for (let b = 0; b < P.length; b++) {
        const d = Math.hypot(Q[a].x - P[b].x, Q[a].y - P[b].y);
        const tr = dt > 8 ? 0 : opts.hardJump && d > 2 * VMAX * dt + 25 ? 1e5 + d : (Math.max(0, d - VMAX * dt) / 8) ** 2 + d / 40;
        const v = cost[b] + tr;
        if (v < bv) { bv = v; bi = b; }
      }
      nc[a] = bv + Q[a].pen * 12; bk[a] = bi;
    }
    cost = nc; back.push(bk);
  }
  let k = cost.indexOf(Math.min(...cost));
  const path = new Array(cands.length);
  for (let n = cands.length - 1; n >= 0; n--) { path[n] = k; if (n > 0) k = back[n - 1][k]; }
  let pts = cands.map((c, n) => { const q = c.list[path[n]]; return { t: c.t, lat: q.lat, lng: q.lng, x: q.x, y: q.y, code: q.code }; });
  // fuera los puntos que se apartan > 25 m de la mediana de sus vecinos (±1,2 s)
  const med = a => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };
  pts = pts.filter((p, i) => {
    const nb = [];
    for (let j = i - 1; j >= 0 && p.t - pts[j].t <= 1.2; j--) nb.push(pts[j]);
    for (let j = i + 1; j < pts.length && pts[j].t - p.t <= 1.2; j++) nb.push(pts[j]);
    return nb.length >= 2 && Math.hypot(p.x - med(nb.map(q => q.x)), p.y - med(nb.map(q => q.y))) < 25;
  });
  // vuelos: cortes de más de 8 s sin posición
  const flights = [];
  for (const p of pts) {
    const f = flights[flights.length - 1];
    if (f && p.t - f.points[f.points.length - 1].t <= 8) f.points.push(p); else flights.push({ points: [p] });
  }
  const out = flights.filter(f => f.points.length >= 25).map(f => ({
    t0: f.points[0].t, t1: f.points[f.points.length - 1].t,
    home: { lat: f.points[0].lat, lng: f.points[0].lng },
    points: f.points.map(p => ({ t: p.t, lat: p.lat, lng: p.lng, code: p.code })),
  }));
  return out.length ? out : null;
}

/** La ruta nunca une dos puntos a una velocidad imposible. Una lectura mal hecha varios fotogramas seguidos (una cifra del
    INAV analógico, un carácter del Plus Code con ruido) deja trozos de ruta coherentes pero en otro sitio; la app los unía con
    rectas (900 m en 0,2 s en un DVR de INAV; 266 m en 1,6 s y un velocímetro de 500 km/h con Plus Code en PICT0012). Se corta en los saltos imposibles y en los huecos de más de GAP s; los trozos
    largos (ANCHOR s) mandan, salvo uno que no encaje con ninguno de sus dos vecinos cuando estos encajan entre sí; un trozo
    corto se queda solo si se llega a él desde lo anterior y desde él a lo siguiente a VMAX m/s como mucho. Solo se unen en
    un vuelo los trozos con un hueco que se puede volar (y de JOIN s como mucho); si no, van en vuelos separados (sin recta). */
function cleanChain(flights, { VMAX = 40, GAP = 3, ANCHOR = 8, JOIN = 8, SHORT = 20 } = {}) {   // VMAX: aviones 40 m/s, cuadricópteros 55
  const all = flights.flatMap(f => f.points);
  if (all.length < 2) return null;
  const kx = 111320 * Math.cos(all[0].lat * Math.PI / 180), ky = 110540;
  const d = (a, b) => Math.hypot((b.lng - a.lng) * kx, (b.lat - a.lat) * ky);
  const impossible = (a, b) => d(a, b) > 2 * 30 * Math.max(0.2, b.t - a.t) + 25;   // como hardJump (trackFromCands)
  const reach = (a, b) => d(a, b) <= VMAX * Math.max(0.2, b.t - a.t) + 25;
  const pcs = [[all[0]]];
  for (let i = 1; i < all.length; i++) {
    const a = all[i - 1], b = all[i];
    if (b.t - a.t > GAP || impossible(a, b)) pcs.push([b]); else pcs[pcs.length - 1].push(b);
  }
  const first = p => p[0], last = p => p[p.length - 1], dur = p => last(p).t - first(p).t;
  const keep = pcs.map(p => dur(p) >= ANCHOR);
  if (!keep.some(Boolean)) return null;
  const prevK = i => { let j = i - 1; while (j >= 0 && !keep[j]) j--; return j; };
  const nextK = i => { let j = i + 1; while (j < pcs.length && !keep[j]) j++; return j; };
  // trozos largos que no encajan con ninguno de sus vecinos largos, si estos sí encajan entre sí
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < pcs.length; i++) {
      if (!keep[i]) continue;
      const j = prevK(i), k = nextK(i);
      if (j < 0 || k >= pcs.length) continue;
      // nunca el más largo: con Plus Code, el «raro» era el grueso del vuelo de PICT0012 (407 s de 528, con un salto en cada
      // unión) y se tiraba; el fallo estaba en las uniones. Una lectura mala dura segundos entre trozos más largos
      const D = dur(pcs[i]), fromPrev = reach(last(pcs[j]), first(pcs[i])), toNext = reach(last(pcs[i]), first(pcs[k]));
      // no encaja con ninguno de los dos y es más corto que ambos
      const odd = !fromPrev && !toNext && reach(last(pcs[j]), first(pcs[k])) && D < Math.min(dur(pcs[j]), dur(pcs[k]));
      // o, de menos de SHORT s, está pegado (GAP s) con un salto imposible a un vecino más largo: tras un hueco largo «se
      // llega» a todo (686 m en 18 s, INAV), pero no en 0,6 s
      const glued = D < SHORT && ((!fromPrev && first(pcs[i]).t - last(pcs[j]).t <= GAP && D < dur(pcs[j])) || (!toNext && first(pcs[k]).t - last(pcs[i]).t <= GAP && D < dur(pcs[k])));
      if (odd || glued) { keep[i] = false; changed = true; }
    }
  }
  // trozos cortos: se llega a ellos desde lo anterior y de ellos a lo siguiente (lo largo que se queda)
  const anchors = keep.slice();
  for (let i = 0; i < pcs.length; i++) {
    if (anchors[i]) continue;
    let j = i - 1; while (j >= 0 && !anchors[j]) j--;
    let k = i + 1; while (k < pcs.length && !anchors[k]) k++;
    const okPrev = j < 0 || reach(last(pcs[j]), first(pcs[i])), okNext = k >= pcs.length || reach(last(pcs[i]), first(pcs[k]));
    keep[i] = okPrev && okNext && (j >= 0 || k < pcs.length);
  }
  // vuelos: se unen los trozos con un hueco que se puede volar
  const out = [];
  let cur = null;
  for (let i = 0; i < pcs.length; i++) {
    if (!keep[i]) continue;
    const p = pcs[i];
    if (cur && first(p).t - last(cur).t <= JOIN && reach(last(cur), first(p))) cur.push(...p);
    else { if (cur) out.push(cur); cur = p.slice(); }
  }
  if (cur) out.push(cur);
  const fl = out.filter(P => P.length >= 25).map(P => ({ t0: P[0].t, t1: P[P.length - 1].t, home: { lat: P[0].lat, lng: P[0].lng }, points: P }));
  return fl.length ? fl : null;
}

export { createOsdReader, decodeOLC, trackFromCands, cleanChain, OSD_W, OSD_H, PERFILES };

/** Solo para pruebas: lee la fila del Plus Code de un único fotograma (caracteres y puntuaciones por celda). */
export function debugReadFrame(g, perfil = 'analog') {
  const prof = PERFILES[perfil], TT = loadTemplates(), row = findRow(g, TT, prof);
  if (!row) return null;
  const tmp = new Float32Array(TT.D), ww = TT.tw * row.pw / BASE_CW, hh = TT.th * row.ch / BASE_CH, out = [];
  for (let j = 0; j < 12; j++) {
    const sc = new Float32Array(TT.K).fill(-1);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      patch(g, prof.w, prof.h, row.x + (j - 8) * row.pw + dx, row.y + dy, ww, hh, TT.tw, TT.th, tmp);
      for (let k = 0; k < TT.K; k++) sc[k] = Math.max(sc[k], dot(TT.T, k, TT.D, tmp));
    }
    const o = [...sc.keys()].sort((a, b) => sc[b] - sc[a]).slice(0, 3);
    out.push(o.map(k => TT.chars[k] + sc[k].toFixed(2)).join(' '));
  }
  return { row, cells: out };
}
