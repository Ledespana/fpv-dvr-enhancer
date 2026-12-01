/* ==========================================================================
   Lectura de la posición GPS del OSD en formato decimal (LAT 46.6304947 / LON 12.3145931) · sin DOM
   --------------------------------------------------------------------------
   Es el formato por defecto de Betaflight («GPS latitude» / «GPS longitude» con 7 o 4 decimales): dos
   elementos, cada uno con su símbolo (LAT / LON) delante del número.
     1. localizar los dos símbolos (correlación normalizada en todo el fotograma, varias escalas) y comprobar
        que a su derecha hay un número con punto decimal
     2. afinar la anchura de celda con los fotogramas guardados
     3. en cada fotograma, puntuar las celdas del número contra las plantillas de 0–9, «.» y «-»
     4. al terminar: varias lecturas posibles por fotograma (los dígitos dudosos) y la misma ruta por Viterbi que
        el Plus Code (trackFromCands)
   Fuentes: 'hd' (gafas DJI, lienzo 53×20, celda de 36×54 px a 1920×1080). Las gafas dibujan el OSD con la fuente de
   cada firmware, así que hay un juego de plantillas por firmware: Betaflight (símbolos «LAT»/«LON» de texto) y
   ArduPilot (globo con «LAT»/«LON» debajo y otras cifras; el número va alineado a la derecha, con huecos antes; DVR de
   un piloto de r/fpv, Goggles 3, 1/12). Se prueba primero Betaflight y, solo si no encuentra nada en ese fotograma, ArduPilot.
   La fuente analógica (MAX7456) necesita sus plantillas de dígitos y de los símbolos: pendiente de vídeos de prueba.
   ========================================================================== */
import { PLANTILLAS_HD } from './mapa-plantillas-hd.js';
import { PLANTILLAS_HD_ARDU } from './mapa-plantillas-hd-ardu.js';
import { trackFromCands } from './mapa-osd.js';

const DIG = '0123456789.-';

/** Símbolos de cada fuente: plantilla de LAT, de LON y de ALT (o null) y cuántas celdas vacías puede haber entre el
    símbolo y el número (Betaflight: ninguna; ArduPilot alinea el número a la derecha). */
/** dotMin: nota mínima del punto decimal; maxDec: decimales como mucho (lo que haya detrás no cuenta). En ArduPilot el
    número va sobre la imagen (en Betaflight, casi siempre sobre la franja negra): el punto sobre el cielo apenas tiene
    contraste (0,5) y, sin hueco detrás del número, se leen también casillas de la escena.
    scales: solo a la escala del lienzo de las gafas (Betaflight prueba 5): con 5, el análisis de los vídeos sin
    posición (todo el analógico) iba 2,5 veces más lento. No se filtra por la forma del vídeo (16:9, 4:3): no es fiable.
    dropExcursions: quita los trozos cortos que saltan y vuelven (un dígito mal leído varios fotogramas seguidos).
    fixedDp: el punto va siempre en la misma casilla de la fila (si no se ve, se usa esa).
    doubtMargin/doubtMax/doubtUpTo: dígitos dudosos que se prueban cambiados (en ArduPilot el 5 y el 6 casan casi igual),
    solo hasta el decimal doubtUpTo (el 5.º, ~1 m: los de detrás son centímetros y gastaban las dudas).
    prefixVote: el principio del número (hasta el primer decimal: «52.5», «-1.6») no cambia en un vuelo; se vota en todo el
    vídeo y pesa en la ruta (en ArduPilot el 5 y el 6 se parecen mucho y sobre el cielo se confunden). */
const BETAFLIGHT = { name: 'betaflight', lat: 'L', lon: 'N', alt: 'A', skip: 0, dotMin: 0.6, maxDec: null, prefixVote: false, doubtMargin: 0.08, doubtMax: 2, doubtUpTo: null, fixedDp: false, dropExcursions: false };
const ARDUPILOT = { name: 'ardupilot', lat: 'a', lon: 'o', alt: null, skip: 4, dotMin: 0.4, maxDec: 7, prefixVote: true, doubtMargin: 0.2, doubtMax: 3, doubtUpTo: 5, fixedDp: true, dropExcursions: true, scales: [1] };
function loadTemplates(P, sym = BETAFLIGHT) {
  const { chars, tw, th, int8 } = P, D = tw * th, K = chars.length;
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
  const idx = c => chars.indexOf(c);
  return { T, K, D, tw, th, chars, lat: idx(sym.lat), lon: idx(sym.lon), alt: sym.alt ? idx(sym.alt) : -1, dig: [...DIG].map(idx), dot: idx('.'), skip: sym.skip, dotMin: sym.dotMin, maxDec: sym.maxDec, prefixVote: sym.prefixVote, doubtMargin: sym.doubtMargin, doubtMax: sym.doubtMax, doubtUpTo: sym.doubtUpTo, fixedDp: sym.fixedDp, dropExcursions: sym.dropExcursions, scales: sym.scales, name: sym.name };
}

/** Celda (x0, y0, cw×ch) de g remuestreada a nx×ny, normalizada. Devuelve la varianza (0 = celda lisa). */
function patch(g, gw, gh, x0, y0, cw, ch, nx, ny, out) {
  const sx = cw / nx, sy = ch / ny;
  let m = 0, k = 0;
  if (Math.abs(sx - 1) < 0.03 && Math.abs(sy - 1) < 0.03) {
    const xi0 = Math.max(0, Math.min(gw - nx, Math.round(x0))), yi0 = Math.max(0, Math.min(gh - ny, Math.round(y0)));
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, k++) { const v = g[(yi0 + j) * gw + xi0 + i]; out[k] = v; m += v; }
  } else {
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * sy - 0.5, yi = Math.max(0, Math.min(gh - 2, Math.floor(y))), fy = Math.min(1, Math.max(0, y - yi));
      for (let i = 0; i < nx; i++, k++) {
        const x = x0 + (i + 0.5) * sx - 0.5, xi = Math.max(0, Math.min(gw - 2, Math.floor(x))), fx = Math.min(1, Math.max(0, x - xi)), p = yi * gw + xi;
        const v = (g[p] * (1 - fx) + g[p + 1] * fx) * (1 - fy) + (g[p + gw] * (1 - fx) + g[p + gw + 1] * fx) * fy;
        out[k] = v; m += v;
      }
    }
  }
  m /= k;
  let n = 0;
  for (let i = 0; i < k; i++) { out[i] -= m; n += out[i] * out[i]; }
  const vr = n / k;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < k; i++) out[i] /= n;
  return vr;
}
const dot = (T, k, D, p) => { let s = 0; const o = k * D; for (let i = 0; i < D; i++) s += T[o + i] * p[i]; return s; };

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

const MINVAR = 60;   // varianza mínima de una celda con carácter (blanco sobre negro: miles)

/** Altitud (ALT, en m, relativa al despegue) leída de las celdas a la derecha del símbolo: «1323.0», «-1.2»
    (una cifra decimal; detrás va la unidad). null si no se lee bien. */
function altValue(cells) {
  const DOT = 10, MINUS = 11;
  if (!cells || cells.length < 3) return null;
  // el punto es diminuto y va sobre la escena: casa peor (~0,5) que en LAT/LON; vale si casa más que cualquier cifra
  let dp = -1, best = 0.4;
  for (let j = 1; j <= Math.min(5, cells.length - 2); j++) {
    const d = cells[j][DOT];
    if (d > best && d > Math.max(...cells[j].slice(0, 10))) { best = d; dp = j; }
  }
  if (dp < 0) return null;
  let str = '';
  for (let j = 0; j <= dp + 1; j++) {
    if (j === dp) { str += '.'; continue; }
    let bk = -1, bv = 0.55;
    for (let k = 0; k < 10; k++) if (cells[j][k] > bv) { bv = cells[j][k]; bk = k; }
    // el «-» (un trazo fino) casa peor con su plantilla: vale si es lo que mejor casa en la primera celda
    if (j === 0 && cells[j][MINUS] > 0.3 && cells[j][MINUS] >= Math.max(...cells[j].slice(0, 10))) { str += '-'; continue; }
    if (bk < 0) return null;
    str += bk;
  }
  const v = parseFloat(str);
  return isFinite(v) ? v : null;
}

/** Puntuaciones de la celda (x, y) contra los caracteres ks, cada uno con su mejor alineación (±r px). */
function scoreCell(g, w, h, TT, x, y, cw, ch, ks, tmp, r = 1) {
  const s = new Float32Array(ks.length).fill(-1);
  let vmax = 0;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    const vr = patch(g, w, h, x + dx, y + dy, cw, ch, TT.tw, TT.th, tmp);
    if (vr > vmax) vmax = vr;
    for (let i = 0; i < ks.length; i++) { const v = dot(TT.T, ks[i], TT.D, tmp); if (v > s[i]) s[i] = v; }
  }
  return { s, blank: vmax < MINVAR };
}

/** Lee el número a la derecha del símbolo (x, y): cadena con los mejores caracteres y la calidad. */
function readNumber(g, w, h, TT, x, y, pw, ch, tmp) {
  const ww = TT.tw * pw / TT.tw, out = [];
  let lead = 0;   // celdas vacías antes del número (ArduPilot: alineado a la derecha)
  for (let j = 1; j <= 12 + lead; j++) {
    const cx = x + j * pw;
    if (cx + pw > w + 2) break;
    const { s, blank } = scoreCell(g, w, h, TT, cx, y, ww, ch, TT.dig, tmp);
    if (blank && !out.length && lead < TT.skip) { lead++; continue; }
    // el punto (diminuto, blanco sobre un cielo claro) puede quedar casi sin contraste: una celda «vacía» entre las
    // primeras, con cifras a los dos lados, cuenta (shape decide si es el punto)
    if (blank && !(out.length && j <= 4 && cx + 2 * pw <= w + 2 && !scoreCell(g, w, h, TT, cx + pw, y, ww, ch, TT.dig, tmp).blank)) break;
    out.push(s);
  }
  return out;
}

/** Número de la altitud a la derecha del símbolo ALT: va alineado a la derecha (con valores pequeños, celdas en
    blanco antes de la cifra), así que se saltan hasta 5 celdas vacías al principio. */
function readAlt(g, w, h, TT, x, y, pw, ch, tmp) {
  const out = [];
  for (let j = 1; j <= 12; j++) {
    const cx = x + j * pw;
    if (cx + pw > w + 2) break;
    const { s, blank } = scoreCell(g, w, h, TT, cx, y, pw, ch, TT.dig, tmp);
    if (blank) {
      if (!out.length && j <= 5) continue;
      // el punto sin contraste (ver readNumber): cuenta si hay cifra detrás
      if (!(out.length && cx + 2 * pw <= w + 2 && !scoreCell(g, w, h, TT, cx + pw, y, pw, ch, TT.dig, tmp).blank)) break;
    }
    out.push(s);
  }
  return out;
}

/** ¿Es una lectura plausible de coordenada? Devuelve {dp, score} (posición del punto, nota media) o null. TT: la fuente
    (umbral del punto y decimales como mucho; sin TT, los de Betaflight). */
function shape(cells, TT, dpHint) {
  if (cells.length < 6) return null;
  const DOT = 10, MINUS = 11;
  let dp = -1, best = TT ? TT.dotMin : 0.6;
  for (let j = 1; j <= Math.min(4, cells.length - 3); j++) if (cells[j][DOT] > best) { best = cells[j][DOT]; dp = j; }
  // sin punto visible: el de siempre en esa fila, si la fuente lo tiene fijo (ArduPilot: 7 decimales alineados)
  if (dp < 0 && TT && TT.fixedDp && dpHint > 0 && cells.length >= dpHint + 1 + (TT.maxDec || 4)) dp = dpHint;
  if (dp < 0) return null;
  const end = TT && TT.maxDec != null ? Math.min(cells.length, dp + 1 + TT.maxDec) : cells.length;
  let sum = 0, n = 0;
  for (let j = 0; j < end; j++) {
    if (j === dp) continue;
    let m = -1;
    for (let k = 0; k < 10; k++) m = Math.max(m, cells[j][k]);
    if (j === 0) m = Math.max(m, cells[j][MINUS]);
    sum += m; n++;
  }
  return { dp, score: sum / n };
}

/** Busca el símbolo k en g con una celda de cw×ch: candidatos [ncc, x, y]. */
function findSymbol(g, w, h, TT, k, cw, ch) {
  const nx = Math.round(TT.tw / 2), ny = Math.round(TT.th / 2);
  const st = new Float32Array(nx * ny);
  { const src = new Float32Array(TT.D); for (let i = 0; i < TT.D; i++) src[i] = TT.T[k * TT.D + i]; patch(src, TT.tw, TT.th, 0, 0, TT.tw, TT.th, nx, ny, st); }
  const fx = nx / cw, fy = ny / ch, sw = Math.round(w * fx), sh = Math.round(h * fy), I = resize(g, w, h, sw, sh);
  const S1 = new Float64Array((sw + 1) * (sh + 1)), S2 = new Float64Array((sw + 1) * (sh + 1));
  for (let y = 0; y < sh; y++) { let a = 0, b = 0; for (let x = 0; x < sw; x++) { const v = I[y * sw + x]; a += v; b += v * v; S1[(y + 1) * (sw + 1) + x + 1] = S1[y * (sw + 1) + x + 1] + a; S2[(y + 1) * (sw + 1) + x + 1] = S2[y * (sw + 1) + x + 1] + b; } }
  const N = nx * ny, cand = [];
  for (let y = 0; y + ny <= sh; y++) for (let x = 0; x + nx <= sw; x++) {
    const i0 = y * (sw + 1) + x, i1 = (y + ny) * (sw + 1) + x;
    const s1 = S1[i1 + nx] - S1[i1] - S1[i0 + nx] + S1[i0], s2 = S2[i1 + nx] - S2[i1] - S2[i0 + nx] + S2[i0];
    const vr = s2 - s1 * s1 / N;
    if (vr < MINVAR * N) continue;
    let d = 0;
    for (let j = 0, q = 0; j < ny; j++) { const r = (y + j) * sw + x; for (let i = 0; i < nx; i++, q++) d += st[q] * I[r + i]; }
    const ncc = d / Math.sqrt(vr);
    if (ncc > 0.6) cand.push([ncc, x / fx, y / fy]);
  }
  cand.sort((a, b) => b[0] - a[0]);
  const picked = [];
  for (const c of cand) { if (picked.every(q => Math.abs(q[1] - c[1]) > cw || Math.abs(q[2] - c[2]) > ch)) picked.push(c); if (picked.length >= 6) break; }
  return picked;
}

/** Localiza LAT y LON con la primera fuente que los encuentre (en orden: Betaflight, ArduPilot). Devuelve lo mismo
    que locateBoth y la fuente (TT), o null. */
function locateAny(g, w, h, fonts) {
  for (const TT of fonts) { const r = locateBoth(g, w, h, TT); if (r) return { ...r, TT }; }
  return null;
}

/** Localiza LAT y LON en un fotograma. Devuelve {lat:{x,y}, lon:{x,y}, pw, ch, score} o null. */
function locateBoth(g, w, h, TT) {
  const tmp = new Float32Array(TT.D);
  // celda base: la del lienzo HD de DJI (36×54 a 1920×1080) a la escala del fotograma, y algo más grande o pequeña
  const bw = w * 18 / 960, bh = h * 27 / 540;
  let best = null;
  for (const sc of TT.scales || [1, 0.9, 1.1, 0.8, 1.25]) {
    const cw = bw * sc, ch = bh * sc, found = {};
    for (const [name, k] of [['lat', TT.lat], ['lon', TT.lon]]) {
      let top = null;
      for (const [, cx, cy] of findSymbol(g, w, h, TT, k, cw, ch)) {
        // afinar a 1 px y comprobar el número de la derecha
        let bp = [-1, cx, cy];
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          patch(g, w, h, cx + dx, cy + dy, cw, ch, TT.tw, TT.th, tmp);
          const s = dot(TT.T, k, TT.D, tmp);
          if (s > bp[0]) bp = [s, cx + dx, cy + dy];
        }
        if (bp[0] < 0.7) continue;
        const sh = shape(readNumber(g, w, h, TT, bp[1], bp[2], cw, ch, tmp), TT);
        if (!sh || sh.score < 0.7) continue;
        const score = 0.4 * bp[0] + 0.6 * sh.score;
        if (!top || score > top.score) top = { x: bp[1], y: bp[2], score, dp: sh.dp };
      }
      if (!top) break;
      found[name] = top;
    }
    if (found.lat && found.lon) {
      const score = (found.lat.score + found.lon.score) / 2;
      if (!best || score > best.score) best = { lat: found.lat, lon: found.lon, pw: cw, ch, score };
    }
  }
  return best;
}

/* ==========================================================================
   Lector: push(g, w, h, t) por fotograma muestreado (fotograma completo en gris), finish() al terminar
   ========================================================================== */
function createDecReader(fuente = 'hd') {
  if (fuente !== 'hd') throw new Error('Fuente de OSD no disponible: ' + fuente);
  const fonts = [loadTemplates(PLANTILLAS_HD), loadTemplates(PLANTILLAS_HD_ARDU, ARDUPILOT)];
  let TT = fonts[0];   // la fuente con la que se localizó (hasta entonces, Betaflight)
  let loc = null, prev = null;
  const pending = [], frames = [];
  let tries = 0, since = 0;
  const tmp = new Float32Array(TT.D);

  function refinePitch() {
    let best = [-1, loc.pw];
    for (let pw = loc.pw * 0.97; pw <= loc.pw * 1.03; pw += loc.pw * 0.003) {
      let sum = 0;
      for (const p of pending) for (const s of [loc.lat, loc.lon]) {
        const cells = readNumber(p.g, p.w, p.h, TT, s.x, s.y, pw, loc.ch, tmp), sh = shape(cells, TT);
        sum += sh ? sh.score * cells.length : 0;
      }
      if (sum > best[0]) best = [sum, pw];
    }
    loc.pw = best[1];
  }

  /** Símbolo ALT (opcional en el OSD): en la rejilla del lienzo (la de LAT/LON), el que mejor casa en los fotogramas
      guardados y con una altitud legible a su derecha en la mayoría. */
  function locateAlt() {
    if (TT.alt < 0 || !pending.length) return;
    // rejilla del lienzo: el paso de columna, con LAT y LON (están en la misma rejilla; el paso afinado con las
    // cifras se desvía un poco y a 40 columnas descolocaba la celda 4 px); la fila, la altura de celda
    const dx = loc.lat.x - loc.lon.x, nc = Math.round(dx / loc.pw), pw = nc ? dx / nc : loc.pw, ch = loc.ch;
    const x0 = loc.lon.x - Math.round(loc.lon.x / pw) * pw, y0 = loc.lat.y - Math.round(loc.lat.y / ch) * ch;
    // media de los fotogramas guardados: el OSD queda y la escena se emborrona
    const W = pending[0].w, H = pending[0].h, G = new Float32Array(W * H);
    for (const p of pending) for (let i = 0; i < G.length; i++) G[i] += p.g[i] / pending.length;
    let best = null;
    for (let y = y0; y + ch <= H + 1; y += ch) for (let x = x0; x + 4 * pw <= W + 1; x += pw) {
      for (let oy = -2; oy <= 2; oy++) for (let ox = -2; ox <= 2; ox++) {
        if (patch(G, W, H, x + ox, y + oy, pw, ch, TT.tw, TT.th, tmp) < MINVAR) continue;
        const sc = dot(TT.T, TT.alt, TT.D, tmp);
        if (sc > 0.7 && (!best || sc > best.score)) best = { x: x + ox, y: y + oy, pw, score: sc };
      }
    }
    if (!best) return;
    let ok = 0;
    for (const p of pending) if (altValue(readAlt(p.g, p.w, p.h, TT, best.x, best.y, pw, ch, tmp)) != null) ok++;
    if (ok * 2 >= pending.length) loc.alt = best;
  }

  function readFrame(g, w, h, t) {
    const f = { t };
    for (const name of ['lat', 'lon']) {
      const s = loc[name];
      // desplazamiento del símbolo en este fotograma (el OSD de las gafas puede moverse 1–2 px)
      let bp = [-1, 0, 0];
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        patch(g, w, h, s.x + dx, s.y + dy, loc.pw, loc.ch, TT.tw, TT.th, tmp);
        const v = dot(TT.T, name === 'lat' ? TT.lat : TT.lon, TT.D, tmp);
        if (v > bp[0]) bp = [v, dx, dy];
      }
      if (bp[0] < 0.5) return;
      f[name] = readNumber(g, w, h, TT, s.x + bp[1], s.y + bp[2], loc.pw, loc.ch, tmp);
    }
    if (loc.alt) {   // altitud: mismo ajuste de 1–2 px que los símbolos
      let bp = [-1, 0, 0];
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        patch(g, w, h, loc.alt.x + dx, loc.alt.y + dy, loc.alt.pw, loc.ch, TT.tw, TT.th, tmp);
        const v = dot(TT.T, TT.alt, TT.D, tmp);
        if (v > bp[0]) bp = [v, dx, dy];
      }
      if (bp[0] >= 0.5) f.alt = altValue(readAlt(g, w, h, TT, loc.alt.x + bp[1], loc.alt.y + bp[2], loc.alt.pw, loc.ch, tmp));
    }
    frames.push(f);
  }

  return {
    get located() { return !!loc; },
    get count() { return frames.length; },
    push(g, w, h, t) {
      if (loc) { readFrame(g, w, h, t); return; }
      pending.push({ g: g.slice(), w, h, t });
      if (pending.length > 8) pending.shift();
      if (tries < 150 && (++since) >= 6) {
        since = 0; tries++;
        // ArduPilot, uno de cada dos intentos: mientras no hay posición, el worker pasa cada fotograma por los dos lectores
        // (Plus Code y decimal) y, si tarda, la app lee menos fotogramas del analógico (1 por segundo hasta «encontrada»)
        const r = locateAny(g, w, h, tries & 1 ? fonts : fonts.slice(0, 1));
        if (!r) return;
        const same = prev && prev.TT === r.TT && Math.abs(prev.lat.x - r.lat.x) < 4 && Math.abs(prev.lat.y - r.lat.y) < 4 && Math.abs(prev.lon.x - r.lon.x) < 4;
        prev = r;
        if (!same) return;
        loc = r; TT = r.TT; refinePitch(); locateAlt();
        loc.dp = { lat: r.lat.dp, lon: r.lon.dp };   // posición del punto en cada fila (para las fuentes con fixedDp)
        for (const p of pending) readFrame(p.g, p.w, p.h, p.t);
        pending.length = 0;
      }
    },
    finish() { return decodeDec(frames, loc); },
  };
}

/** Lecturas posibles de un número: la mejor y variantes con los dígitos más dudosos cambiados. */
function variants(cells, nDec, TT, dpHint) {
  const sh = shape(cells, TT, dpHint);
  if (!sh) return null;
  const { dp } = sh;
  if (cells.length < dp + 1 + nDec) return null;
  const pos = [];      // [j, opciones ordenadas [[char, score]]]
  for (let j = 0; j < dp + 1 + nDec; j++) {
    if (j === dp) continue;
    const opts = [];
    for (let k = 0; k < 10; k++) opts.push([String(k), cells[j][k]]);
    // el «-» (un trazo fino) casa peor con su plantilla: vale si es lo que mejor casa en la primera celda
    const minus = j === 0 && cells[j][11] > 0.3 && cells[j][11] >= Math.max(...cells[j].slice(0, 10));
    if (j === 0) opts.push(['-', minus ? Math.max(0.55, cells[j][11]) : cells[j][11]]);
    opts.sort((a, b) => b[1] - a[1]);
    if (opts[0][1] < 0.55) return null;       // celda ilegible (tapada, desenfocada)
    pos.push([j, opts]);
  }
  const base = new Map(pos.map(([j, o]) => [j, o[0][0]]));
  const str = m => { let s = ''; for (let j = 0; j < dp + 1 + nDec; j++) s += j === dp ? '.' : m.get(j); return s; };
  const out = [{ s: str(base), pen: 0 }];
  // los dígitos con menos margen, si es pequeño (Betaflight: 2 por debajo de 0,08; ArduPilot: 3 por debajo de 0,2), y
  // todas sus combinaciones (con 2: cada uno y los dos juntos, en ese orden)
  const MARG = TT ? TT.doubtMargin : 0.08, ND = TT ? TT.doubtMax : 2, upTo = TT && TT.doubtUpTo ? dp + TT.doubtUpTo : Infinity;
  const doubt = pos.map(([j, o]) => [j, o[0][1] - o[1][1], o[1][0]]).filter(d => d[1] < MARG && d[0] <= upTo).sort((a, b) => a[1] - b[1]).slice(0, ND);
  for (let mask = 1; mask < 1 << doubt.length; mask++) {
    const v = new Map(base); let pen = 0;
    doubt.forEach(([j, m, c], i) => { if (mask & (1 << i)) { v.set(j, c); pen += m; } });
    out.push({ s: str(v), pen });
  }
  return out;
}

function decodeDec(frames, loc) {
  if (!loc || frames.length < 10) return null;
  frames.sort((a, b) => a.t - b.t);
  // número de decimales (7 por defecto en Betaflight, 4 con «4 decimales»): ¿hay dígitos tras el 5.º decimal?
  let n7 = 0, n4 = 0;
  for (const f of frames) for (const c of [f.lat, f.lon]) {
    const sh = shape(c, loc.TT); if (!sh) continue;
    if (c.length >= sh.dp + 8) n7++; else if (c.length >= sh.dp + 5) n4++;
  }
  const nDec = n7 >= n4 ? 7 : 4;
  // principio votado (solo en las fuentes que lo piden): penaliza las lecturas que no empiezan así y añade la que sí
  const TT = loc.TT;
  const vote = key => {
    if (!TT.prefixVote) return null;
    const m = new Map();
    for (const f of frames) { const v = variants(f[key], nDec, TT); if (v) { const p = v[0].s.slice(0, v[0].s.indexOf('.') + 2); m.set(p, (m.get(p) || 0) + 1); } }
    let best = null, bn = 0;
    for (const [p, n] of m) if (n > bn) { bn = n; best = p; }
    return best;
  };
  const pre = { lat: vote('lat'), lon: vote('lon') };
  const withPrefix = (V, p) => {
    if (!V || !p) return V;
    const out = [], seen = new Set(), add = v => { if (!seen.has(v.s)) { seen.add(v.s); out.push(v); } };
    for (const v of V) {
      if (v.s.startsWith(p)) { add(v); continue; }
      add({ s: v.s, pen: v.pen + 0.3 });
      if (v.s.indexOf('.') === p.indexOf('.')) add({ s: p + v.s.slice(p.length), pen: v.pen + 0.15 });
    }
    return out;
  };
  const cands = [];
  for (const f of frames) {
    const A = withPrefix(variants(f.lat, nDec, TT, loc.dp && loc.dp.lat), pre.lat), B = withPrefix(variants(f.lon, nDec, TT, loc.dp && loc.dp.lon), pre.lon);
    if (!A || !B) continue;
    const list = [];
    for (const a of A) for (const b of B) {
      const lat = parseFloat(a.s), lng = parseFloat(b.s);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) continue;
      list.push({ lat, lng, code: a.s + ',' + b.s, pen: a.pen + b.pen });
    }
    if (list.length) cands.push({ t: f.t, list });
  }
  let flights = trackFromCands(cands);
  if (flights && TT.dropExcursions) flights = dropExcursions(flights);
  if (!flights) return null;
  return { format: 'dec', font: loc.TT.name, decimals: nDec, row: { lat: loc.lat, lon: loc.lon, pw: loc.pw, ch: loc.ch }, frames: frames.length, flights, alt: altTrack(frames) };
}

/** Un dígito mal leído durante 1–3 s (el 5 y el 6 de ArduPilot) deja una excursión: unos puntos desplazados 60–130 m.
    Se corta la ruta en los saltos de más de 45 m/s y en los huecos de más de 2 s, y se quitan los trozos de menos de
    4 s: en medio, si lo de antes y lo de después encajan entre sí (a 40 m/s como mucho); en un extremo, siempre que
    quede un trozo largo (la mayoría manda). */
function dropExcursions(flights) {
  const out = [];
  for (const f of flights) {
    const P = f.points, kx = 111320 * Math.cos(P[0].lat * Math.PI / 180), ky = 110540;
    const d = (a, b) => Math.hypot((b.lng - a.lng) * kx, (b.lat - a.lat) * ky);
    const runs = [[P[0]]];
    for (let i = 1; i < P.length; i++) {
      const dt = P[i].t - P[i - 1].t;
      if (dt > 2 || d(P[i - 1], P[i]) / Math.max(0.05, dt) > 45) runs.push([P[i]]); else runs[runs.length - 1].push(P[i]);
    }
    const long = r => r[r.length - 1].t - r[0].t >= 4;
    if (!runs.some(long)) { out.push(f); continue; }
    const keep = runs.filter((r, i) => {
      if (long(r)) return true;
      // los trozos largos más cercanos a cada lado (los cortos de en medio pueden ser también excursiones)
      let i0 = i - 1; while (i0 >= 0 && !long(runs[i0])) i0--;
      let i1 = i + 1; while (i1 < runs.length && !long(runs[i1])) i1++;
      if (i0 < 0 || i1 >= runs.length) return false;   // en un extremo: manda lo largo
      const a = runs[i0][runs[i0].length - 1], b = runs[i1][0];
      return d(a, b) / Math.max(0.2, b.t - a.t) > 40;   // lo de alrededor no encaja: no es una excursión
    });
    const pts = keep.flat();
    if (pts.length >= 25) out.push({ ...f, t0: pts[0].t, t1: pts[pts.length - 1].t, points: pts });
  }
  return out.length ? out : null;
}

/** Altitud del OSD a lo largo del vuelo [{t, a}] (m, relativa al despegue), sin las lecturas que se salen de la
    mediana de su entorno (un dígito mal leído); null si no hay ALT o se lee en muy pocos fotogramas. */
function altTrack(frames) {
  const P = frames.filter(f => f.alt != null).map(f => ({ t: f.t, a: f.alt }));
  if (P.length < 20 || P.length < 0.3 * frames.length) return null;
  // Una lectura mala (un dígito cambiado) se sale de la recta de sus vecinas (±2 s). Pendiente robusta (mediana de
  // las de lecturas seguidas) y valor esperado (mediana de lo que predice cada vecina): sube y baja rápido sin
  // descartar las buenas. Con la ALT parpadeando (alarma de altitud de Betaflight) hay la mitad de lecturas.
  const med = a => { const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
  const out = [];
  for (let i = 0; i < P.length; i++) {
    let nb = [];
    for (const R of [2, 6]) {   // con pocas lecturas cerca (parpadeo, escena muy clara), una ventana más ancha
      nb = [];
      for (let j = i - 1; j >= 0 && P[i].t - P[j].t <= R; j--) nb.unshift(P[j]);
      for (let j = i + 1; j < P.length && P[j].t - P[i].t <= R; j++) nb.push(P[j]);
      if (nb.length >= 3) break;
    }
    if (nb.length < 3) continue;
    const sl = [];
    for (let j = 1; j < nb.length; j++) if (nb[j].t > nb[j - 1].t) sl.push((nb[j].a - nb[j - 1].a) / (nb[j].t - nb[j - 1].t));
    const slope = sl.length ? med(sl) : 0, pred = med(nb.map(q => q.a + slope * (P[i].t - q.t)));
    if (Math.abs(P[i].a - pred) <= Math.max(6, 0.02 * Math.abs(pred))) out.push(P[i]);
  }
  return out.length >= 20 ? out : null;
}

export { createDecReader, altValue };

/** Solo para pruebas: localiza y lee LAT/LON en un único fotograma. */
export function debugReadDec(g, w, h) {
  const loc = locateAny(g, w, h, [loadTemplates(PLANTILLAS_HD), loadTemplates(PLANTILLAS_HD_ARDU, ARDUPILOT)]);
  if (!loc) return null;
  const TT = loc.TT, tmp = new Float32Array(TT.D), rd = s => {
    const c = readNumber(g, w, h, TT, s.x, s.y, loc.pw, loc.ch, tmp), v = variants(c, 7, TT) || variants(c, 4, TT);
    return v ? v[0].s : null;
  };
  return { loc, lat: rd(loc.lat), lon: rd(loc.lon) };
}
