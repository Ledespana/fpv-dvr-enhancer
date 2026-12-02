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
   'analog': OSD analógico de INAV (MAX7456) en el fotograma reescalado a 640×480, como el Plus Code. INAV no gasta una casilla
   en el punto decimal: lo parte entre dos cifras («-12.3» son cuatro casillas: «-», «1», «2.» y «.3»). Las cifras se comparan
   solo dentro del recuadro del carácter (sin la escena de alrededor ni el medio punto) y el punto se busca aparte, en el borde
   entre dos casillas; después se lee como las demás (shape, variants, Viterbi). Tres DVR de aviones, Skyzone O4X Pro, 2/12.
   Falta Betaflight analógico con LAT/LON (otros símbolos y un punto con casilla propia): sin vídeos de prueba.
   ========================================================================== */
import { PLANTILLAS_HD } from './mapa-plantillas-hd.js';
import { PLANTILLAS_HD_ARDU } from './mapa-plantillas-hd-ardu.js';
import { PLANTILLAS_INAV } from './mapa-plantillas-inav.js';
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
/** INAV analógico. halfDot: el punto partido entre dos cifras (se busca en los bordes entre casillas). cells: celdas en el
    fotograma de 640×480 (PAL ~30 px de alto, NTSC ~36; algo más estrechas en los DVR que recortan los bordes).
    decimalsPerRow: INAV rellena hasta 9 cifras, así que los decimales dependen de la parte entera (-12.345678: 6;
    51.5012345: 7); se cuentan en cada fila. Con el ruido del analógico el 6, el 8 y el 9 se confunden a menudo en un
    fotograma suelto: más dudas, pero solo hasta el 4.º decimal (~10 m; los de detrás no mueven la ruta), el principio
    votado hasta el 2.º decimal (~1 km: «-12.34», «56.78») y sin excursiones. */
const INAV = { name: 'inav', lat: 'L', lon: 'N', alt: null, skip: 1, dotMin: 0.45, maxDec: 7, prefixVote: true, prefixDec: 1, doubtMargin: 0.15, doubtMax: 3, doubtUpTo: 4, fixedDp: false, dropExcursions: false, halfDot: true, decimalsPerRow: true, smoothS: 1.0, alwaysAlt: [3, 4], smoothCells: [1.5, 0.4], coarse: 2, candidates: 10, cells: [[22.3, 30], [22.3, 36]] };
/** Plantillas int8 (base64) → Float32Array normalizadas (media 0, norma 1), K de D valores. */
function normTemplates(int8, K, D) {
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
  return T;
}
const fontRules = sym => ({ skip: sym.skip, dotMin: sym.dotMin, maxDec: sym.maxDec, prefixVote: sym.prefixVote, prefixDec: sym.prefixDec || 1, doubtMargin: sym.doubtMargin, doubtMax: sym.doubtMax, doubtUpTo: sym.doubtUpTo, fixedDp: sym.fixedDp, dropExcursions: sym.dropExcursions, scales: sym.scales, cells: sym.cells, halfDot: !!sym.halfDot, decimalsPerRow: !!sym.decimalsPerRow, coarse: sym.coarse, candidates: sym.candidates, smoothS: sym.smoothS || 0, alwaysAlt: sym.alwaysAlt || null, smoothCells: sym.smoothCells || null, name: sym.name });
function loadTemplates(P, sym = BETAFLIGHT) {
  const { chars, tw, th, int8 } = P, D = tw * th, K = chars.length;
  const T = normTemplates(int8, K, D);
  const idx = c => chars.indexOf(c);
  return { T, K, D, tw, th, chars, lat: idx(sym.lat), lon: idx(sym.lon), alt: sym.alt ? idx(sym.alt) : -1, dig: [...DIG].map(idx), dot: idx('.'), ...fontRules(sym) };
}
/** INAV: los símbolos (celda entera) son las plantillas principales (T, para localizar); las cifras y el «-» van aparte
    (digT: solo el recuadro del carácter dentro de la celda) y también el medio punto (dotT, centrado en el borde). */
function loadInav(P = PLANTILLAS_INAV, sym = INAV) {
  const S = P.symbols, Dg = P.digits, Dt = P.dot, [cw, ch] = P.cell;
  const T = normTemplates(S.int8, S.chars.length, S.tw * S.th);
  const T0 = normTemplates(Dg.int8, Dg.chars.length, Dg.tw * Dg.th);
  // las mismas con el medio punto delante (1.ª cifra decimal) o detrás (última entera): para leer esas casillas en la media
  const lead = P.lead ? normTemplates(P.lead.int8, Dg.chars.length, Dg.tw * Dg.th) : T0, trail = P.trail ? normTemplates(P.trail.int8, Dg.chars.length, Dg.tw * Dg.th) : T0;
  const digT = { T: T0.slice(), T0, lead, trail, D: Dg.tw * Dg.th, tw: Dg.tw, th: Dg.th, fx: Dg.x / cw, fy: Dg.y / ch, fw: Dg.tw / cw, fh: Dg.th / ch };
  const dotT = { T: normTemplates(Dt.int8, 1, Dt.tw * Dt.th), D: Dt.tw * Dt.th, tw: Dt.tw, th: Dt.th, fx: Dt.x / cw, fy: Dt.y / ch, fw: Dt.tw / cw, fh: Dt.th / ch };
  // índices de las cifras en el orden de siempre (0–9, «.», «-»): el punto no tiene plantilla de cifra (-1)
  // varias plantillas por cifra (una por estilo de DVR): la lista de las de cada una
  const dig = [...DIG].map(c => (c === '.' ? -1 : [...Dg.chars].flatMap((x, i) => (x === c ? [i] : []))));
  const TT = { T, K: S.chars.length, D: S.tw * S.th, tw: S.tw, th: S.th, chars: S.chars, lat: S.chars.indexOf(sym.lat), lon: S.chars.indexOf(sym.lon), alt: -1, dig, dot: -1, digT, dotT, ...fontRules(sym) };
  TT.symMask = [...S.chars].map((c, k) => symbolMask(T.subarray(k * TT.D, (k + 1) * TT.D), TT.D));
  // las cifras también, solo con sus píxeles: sobre el ala blanca de un avión el hueco abierto del 6 se fundía con el fondo
  // y casaba con el 8 (el borde negro de esa esquina del 8 es lo que los distingue)
  const masks = TT0 => Array.from({ length: Dg.chars.length }, (_, k) => symbolMask(TT0.subarray(k * digT.D, (k + 1) * digT.D), digT.D));
  digT.M0 = masks(T0); digT.M = masks(digT.T); digT.Ml = masks(lead); digT.Mt = masks(trail); digT.remask = () => { digT.M = masks(digT.T); };
  return TT;
}

/** Píxeles del propio carácter en una plantilla normalizada (las letras blancas y su borde negro: lo que se aparta mucho de
    la media) y sus valores, normalizados sobre ellos. El fondo (lo transparente del OSD: cielo, ala, ciudad) no cuenta: con
    el icono LON sobre el ala blanca de un avión, la celda entera casaba 0,43; solo el carácter, 0,88. */
function symbolMask(t, D, thr = 0.8) {
  const k = Math.sqrt(D), idx = [];
  for (let i = 0; i < D; i++) if (Math.abs(t[i] * k) > thr) idx.push(i);
  const vals = new Float32Array(idx.length);
  let m = 0;
  for (let j = 0; j < idx.length; j++) { vals[j] = t[idx[j]]; m += vals[j]; }
  m /= idx.length;
  let n = 0;
  for (let j = 0; j < vals.length; j++) { vals[j] -= m; n += vals[j] ** 2; }
  n = Math.sqrt(n) || 1;
  for (let j = 0; j < vals.length; j++) vals[j] /= n;
  return { idx: Int32Array.from(idx), vals };
}

/** Correlación de la celda ya muestreada (p, como la deja patch) con el símbolo, solo en sus píxeles (máscara M). */
function maskedDot(M, p) {
  let m = 0;
  for (let j = 0; j < M.idx.length; j++) m += p[M.idx[j]];
  m /= M.idx.length;
  let d = 0, n = 0;
  for (let j = 0; j < M.idx.length; j++) { const v = p[M.idx[j]] - m; d += v * M.vals[j]; n += v * v; }
  return n > 0 ? d / Math.sqrt(n) : -1;
}
/** Nota del símbolo k en la celda muestreada: con máscara si la fuente la tiene (INAV), si no la de siempre. */
const symDot = (TT, k, p) => (TT.symMask ? maskedDot(TT.symMask[k], p) : dot(TT.T, k, TT.D, p));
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
/** La mejor nota con máscara entre las plantillas ks (INAV: masks[k] de cada una). */
const maskedAny = (masks, ks, p) => { let b = -1; for (const k of [].concat(ks)) { const v = maskedDot(masks[k], p); if (v > b) b = v; } return b; };
/** La mejor nota entre las plantillas ks (un índice o varios: INAV tiene una por estilo de DVR). */
const dotAny = (T, ks, D, p) => { if (!Array.isArray(ks)) return dot(T, ks, D, p); let b = -1; for (const k of ks) { const v = dot(T, k, D, p); if (v > b) b = v; } return b; };
/** ¿La celda cabe en el fotograma? Fuera, patch() recorta en el borde y da la misma nota que en el borde: al ajustar la
    posición ganaba el primer empate (2 px fuera) y todas las cifras quedaban corridas (INAV con LAT pegado al borde). */
const inside = (x, y, cw, ch, w, h) => x >= -0.5 && y >= -0.5 && x + cw <= w + 0.5 && y + ch <= h + 0.5;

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
  // INAV: las cifras, solo dentro del recuadro del carácter (sin la escena de alrededor ni el medio punto)
  const P = TT.digT || null, X = P ? x + P.fx * cw : x, Y = P ? y + P.fy * ch : y, W = P ? P.fw * cw : cw, H = P ? P.fh * ch : ch;
  const T = P ? P.T : TT.T, D = P ? P.D : TT.D, nx = P ? P.tw : TT.tw, ny = P ? P.th : TT.th;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    const vr = patch(g, w, h, X + dx, Y + dy, W, H, nx, ny, tmp);
    if (vr > vmax) vmax = vr;
    // INAV: la media de la nota de la casilla (recuadro del carácter) y la de solo sus píxeles (sobre fondos claros)
    for (let i = 0; i < ks.length; i++) { if (ks[i] === -1) continue; const v = P && P.M ? 0.5 * (maskedAny(P.M, ks[i], tmp) + dotAny(T, ks[i], D, tmp)) : dotAny(T, ks[i], D, tmp); if (v > s[i]) s[i] = v; }
  }
  return { s, blank: vmax < MINVAR };
}

/** INAV: nota del medio punto justo en el borde izquierdo de la casilla que empieza en x (sin buscar alrededor). */
function dotAt(g, w, h, TT, x, y, cw, ch, tmp) {
  const P = TT.dotT;
  if (patch(g, w, h, x + P.fx * cw, y + P.fy * ch, P.fw * cw, P.fh * ch, P.tw, P.th, tmp) < MINVAR) return -1;
  return dot(P.T, 0, P.D, tmp);
}

/** INAV: nota del medio punto en el borde izquierdo de la casilla que empieza en x (mejor alineación a ±1 px). */
function dotScore(g, w, h, TT, x, y, cw, ch, tmp) {
  const P = TT.dotT;
  let best = -1;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (patch(g, w, h, x + P.fx * cw + dx, y + P.fy * ch + dy, P.fw * cw, P.fh * ch, P.tw, P.th, tmp) < MINVAR) continue;
    const v = dot(P.T, 0, P.D, tmp);
    if (v > best) best = v;
  }
  return best;
}

/** INAV: con el punto partido entre dos cifras, se busca en los bordes (después de 1–4 casillas: «5», «-31», «-115») y se
    inserta una casilla de punto donde mejor casa, para leer el número como en las demás fuentes. Sin punto, sin cambios. */
function withHalfDot(g, w, h, TT, x0, y, pw, ch, cells, tmp) {
  let bj = -1, bs = TT.dotMin;
  for (let j = 1; j <= Math.min(4, cells.length - 1); j++) {
    const s = dotScore(g, w, h, TT, x0 + j * pw, y, pw, ch, tmp);
    if (s > bs) { bs = s; bj = j; }
  }
  if (bj < 0) return cells;
  const dp = new Float32Array(DIG.length).fill(-1); dp[DIG.indexOf('.')] = bs;
  return [...cells.slice(0, bj), dp, ...cells.slice(bj)];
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
  return TT.halfDot ? withHalfDot(g, w, h, TT, x + (lead + 1) * pw, y, pw, ch, out, tmp) : out;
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
  // búsqueda gruesa a media resolución de la plantilla (INAV: a un cuarto; luego se afina a 1 px y se comprueba el número)
  const q = TT.coarse || 2, nx = Math.round(TT.tw / q), ny = Math.round(TT.th / q);
  const st = new Float32Array(nx * ny);
  { const src = new Float32Array(TT.D); for (let i = 0; i < TT.D; i++) src[i] = TT.T[k * TT.D + i]; patch(src, TT.tw, TT.th, 0, 0, TT.tw, TT.th, nx, ny, st); }
  const fx = nx / cw, fy = ny / ch, sw = Math.round(w * fx), sh = Math.round(h * fy), I = resize(g, w, h, sw, sh);
  const S1 = new Float64Array((sw + 1) * (sh + 1)), S2 = new Float64Array((sw + 1) * (sh + 1));
  for (let y = 0; y < sh; y++) { let a = 0, b = 0; for (let x = 0; x < sw; x++) { const v = I[y * sw + x]; a += v; b += v * v; S1[(y + 1) * (sw + 1) + x + 1] = S1[y * (sw + 1) + x + 1] + a; S2[(y + 1) * (sw + 1) + x + 1] = S2[y * (sw + 1) + x + 1] + b; } }
  const N = nx * ny, cand = [];
  if (TT.symMask) {
    // INAV: solo los píxeles del carácter (el fondo no cuenta); a media resolución, la máscara de la plantilla reducida
    const M = symbolMask(st, N), off = Int32Array.from(M.idx, i => Math.floor(i / nx) * sw + (i % nx)), L = off.length;
    for (let y = 0; y + ny <= sh; y++) for (let x = 0; x + nx <= sw; x++) {
      const r0 = y * sw + x;
      let m = 0;
      for (let j = 0; j < L; j++) m += I[r0 + off[j]];
      m /= L;
      let d = 0, n = 0;
      for (let j = 0; j < L; j++) { const v = I[r0 + off[j]] - m; d += v * M.vals[j]; n += v * v; }
      if (n < MINVAR * L) continue;
      const ncc = d / Math.sqrt(n);
      if (ncc > 0.6) cand.push([ncc, x / fx, y / fy]);
    }
  } else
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
  const maxC = TT.candidates || 6;
  for (const c of cand) { if (picked.every(q => Math.abs(q[1] - c[1]) > cw || Math.abs(q[2] - c[2]) > ch)) picked.push(c); if (picked.length >= maxC) break; }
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
  // analógico (INAV): las celdas del MAX7456 en el fotograma de 640×480
  const sizes = TT.cells || (TT.scales || [1, 0.9, 1.1, 0.8, 1.25]).map(sc => [bw * sc, bh * sc]);
  let best = null;
  for (const [cw, ch] of sizes) {
    const found = {};
    for (const [name, k] of [['lat', TT.lat], ['lon', TT.lon]]) {
      let top = null;
      for (const [, cx, cy] of findSymbol(g, w, h, TT, k, cw, ch)) {
        // afinar a 1 px y comprobar el número de la derecha
        let bp = [-1, cx, cy];
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          if (!inside(cx + dx, cy + dy, cw, ch, w, h)) continue;
          patch(g, w, h, cx + dx, cy + dy, cw, ch, TT.tw, TT.th, tmp);
          const s = symDot(TT, k, tmp);
          if (s > bp[0]) bp = [s, cx + dx, cy + dy];
        }
        if (bp[0] < (TT.symMask ? 0.75 : 0.7)) continue;   // con máscara, fuera de un OSD de INAV no pasa de ~0,65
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
  if (fuente !== 'hd' && fuente !== 'analog') throw new Error('Fuente de OSD no disponible: ' + fuente);
  // 'hd': fotograma completo de las gafas digitales; 'analog': el fotograma reescalado a 640×480 (mapa-worker.js)
  const fonts = fuente === 'analog' ? [loadInav()] : [loadTemplates(PLANTILLAS_HD), loadTemplates(PLANTILLAS_HD_ARDU, ARDUPILOT)];
  let TT = fonts[0];   // la fuente con la que se localizó (hasta entonces, Betaflight)
  let loc = null, prev = null;
  const pending = [], frames = [];
  let tries = 0, since = 0, prevTry = 0;
  const tmp = new Float32Array(TT.D);
  // INAV: media de las primeras casillas de cada número (las del principio no cambian en un vuelo; en la media del vídeo
  // el 8 y el 9 se distinguen bien, fotograma a fotograma no)
  const NPRE = 7, means = { lat: { sum: null, n: 0 }, lon: { sum: null, n: 0 } };
  // hasta adaptar las plantillas (ADAPT_N fotogramas leídos y ADAPT_S s de vídeo) se guardan los fotogramas para releerlos
  // después (a 5 por segundo, 60 fotogramas de 640×480: 18 MB un momento)
  const ADAPT_N = 40, ADAPT_S = 12, early = [];
  let adapted = !TT.halfDot;

  function refinePitch() {
    // INAV: el número se coloca por sus cifras, no por el símbolo (con LAT medio cortado por el borde y comparando solo el
    // carácter, el símbolo caía 2 px a la derecha, las cifras se leían corridas y el paso de celda se torcía para compensar)
    if (TT.symMask) for (const [s, k] of [[loc.lat, TT.lat], [loc.lon, TT.lon]]) {
      // localizado mirando solo el carácter: la referencia de las cifras es la celda entera (±2 px, con los guardados)
      let bs = [-Infinity, 0, 0];
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        if (!inside(s.x + dx, s.y + dy, loc.pw, loc.ch, pending[0].w, pending[0].h)) continue;
        let sum = 0;
        for (const p of pending) { patch(p.g, p.w, p.h, s.x + dx, s.y + dy, loc.pw, loc.ch, TT.tw, TT.th, tmp); sum += dot(TT.T, k, TT.D, tmp); }
        if (sum > bs[0]) bs = [sum, dx, dy];
      }
      s.x += bs[1]; s.y += bs[2];
    }
    if (TT.halfDot) for (const s of [loc.lat, loc.lon]) {
      // cada cifra se busca además a ±1 px: entre las que casan casi igual (1 %), la más cercana al símbolo
      const sc = [];
      for (let ox = -3; ox <= 3; ox++) {
        let sum = 0;
        // nota media de las 7 primeras cifras (no por lo largo: corrido, se leía una casilla de más y salía ganando)
        for (const p of pending.slice(-4)) {
          const cells = readNumber(p.g, p.w, p.h, TT, s.x + ox, s.y, loc.pw, loc.ch, tmp).filter(c => c[10] <= 0).slice(0, 7);
          for (const c of cells) sum += Math.max(c[11], ...c.slice(0, 10)) / 7;
        }
        sc.push([sum, ox]);
      }
      const top = Math.max(...sc.map(c => c[0]));
      s.ox = sc.filter(c => c[0] >= top * 0.99).sort((a, b) => Math.abs(a[1]) - Math.abs(b[1]))[0][1];
    }
    let best = [-1, loc.pw];
    // INAV: pasos del doble (con 21 pasos, localizar costaba ~1 s en el worker y la app ya iba 30 s de vídeo por delante)
    for (let pw = loc.pw * 0.97; pw <= loc.pw * 1.03; pw += loc.pw * (TT.halfDot ? 0.006 : 0.003)) {
      let sum = 0;
      for (const p of pending) for (const s of [loc.lat, loc.lon]) {
        const cells = readNumber(p.g, p.w, p.h, TT, s.x + (s.ox || 0), s.y, pw, loc.ch, tmp), sh = shape(cells, TT);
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

  /** INAV: plantillas de este vídeo (adaptTemplates) y relectura de lo leído hasta ahora con ellas. */
  function adaptNow() {
    adapted = true;
    const dpOf = key => { const m = new Map(); for (const f of frames) { const sh = f[key] && shape(f[key], TT); if (sh) m.set(sh.dp, (m.get(sh.dp) || 0) + 1); } let b = -1, bn = 0; for (const [d, n] of m) if (n > bn) { bn = n; b = d; } return b; };
    if (!adaptTemplates(TT, means, { lat: dpOf('lat'), lon: dpOf('lon') })) { early.length = 0; return; }
    frames.length = 0; means.lat = { sum: null, n: 0 }; means.lon = { sum: null, n: 0 };
    for (const p of early) readFrame(p.g, p.w, p.h, p.t);
    early.length = 0;
  }

  function readFrame(g, w, h, t) {
    const f = { t };
    for (const name of ['lat', 'lon']) {
      const s = loc[name];
      // desplazamiento del símbolo en este fotograma (el OSD de las gafas puede moverse 1–2 px)
      let bp = [-1, 0, 0], bm = -1;
      const k = name === 'lat' ? TT.lat : TT.lon;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        if (!inside(s.x + dx, s.y + dy, loc.pw, loc.ch, w, h)) continue;
        patch(g, w, h, s.x + dx, s.y + dy, loc.pw, loc.ch, TT.tw, TT.th, tmp);
        const v = dot(TT.T, k, TT.D, tmp);
        if (v > bp[0]) bp = [v, dx, dy];
        if (TT.symMask) bm = Math.max(bm, maskedDot(TT.symMask[k], tmp));
      }
      // el ajuste, con la celda entera (las cifras van referidas a ella); para dar el fotograma por bueno, INAV mira también
      // solo el carácter (sobre un fondo claro, la celda entera casa mal aunque el símbolo esté)
      if (bp[0] < 0.5 && bm < 0.6) return;
      const nx = s.x + bp[1] + (s.ox || 0), ny = s.y + bp[2];
      f[name] = readNumber(g, w, h, TT, nx, ny, loc.pw, loc.ch, tmp);
      if (TT.halfDot) {
        const M = means[name];
        if (!M.sum) M.sum = new Float64Array(NPRE * TT.D);
        for (let j = 0; j < NPRE; j++) {
          if (!inside(nx + (j + 1) * loc.pw, ny, loc.pw, loc.ch, w, h)) break;
          patch(g, w, h, nx + (j + 1) * loc.pw, ny, loc.pw, loc.ch, TT.tw, TT.th, tmp);
          for (let i = 0; i < TT.D; i++) M.sum[j * TT.D + i] += tmp[i];
        }
        M.n++;
      }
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
    // visto hace poco (en los últimos 4 intentos) y falta confirmarlo en el mismo sitio: una falsa alarma caduca sola
    get hinted() { return !!loc || (!!prev && tries - prevTry <= 4); },
    get count() { return frames.length; },
    push(g, w, h, t) {
      if (loc) {
        if (!adapted) early.push({ g: g.slice(), w, h, t });
        readFrame(g, w, h, t);
        if (!adapted && means.lat.n >= ADAPT_N && early.length && t - early[0].t >= ADAPT_S) adaptNow();
        return;
      }
      pending.push({ g: g.slice(), w, h, t });
      if (pending.length > 8) pending.shift();
      if (tries < 150 && (++since) >= 6) {
        since = 0; tries++;
        // ArduPilot, uno de cada dos intentos: mientras no hay posición, el worker pasa cada fotograma por los dos lectores
        // (Plus Code y decimal) y, si tarda, la app lee menos fotogramas del analógico (1 por segundo hasta «encontrada»)
        const r = locateAny(g, w, h, tries & 1 ? fonts : fonts.slice(0, 1));
        if (!r) return;
        const same = prev && prev.TT === r.TT && Math.abs(prev.lat.x - r.lat.x) < 4 && Math.abs(prev.lat.y - r.lat.y) < 4 && Math.abs(prev.lon.x - r.lon.x) < 4;
        prev = r; prevTry = tries;
        if (!same) return;
        loc = r; TT = r.TT; refinePitch(); locateAlt();
        loc.dp = { lat: r.lat.dp, lon: r.lon.dp };   // posición del punto en cada fila (para las fuentes con fixedDp)
        for (const p of pending) { if (!adapted) early.push(p); readFrame(p.g, p.w, p.h, p.t); }
        pending.length = 0;
      }
    },
    finish() { if (!adapted && loc) adaptNow(); return decodeDec(frames, loc, TT.halfDot ? means : null); },
  };
}

/** Lecturas posibles de un número: la mejor y variantes con los dígitos más dudosos cambiados. */
function variants(cells, nDec, TT, dpHint) {
  const sh = shape(cells, TT, dpHint);
  if (!sh) return null;
  const { dp } = sh;
  if (cells.length < dp + 1 + nDec) return null;
  // sin cifras antes del punto («-.316…»: el punto visto justo detrás del signo) no es una coordenada; en el recorrido,
  // un punto así a miles de km arrastraba la ruta hacia él
  if (dp === 1 && Math.max(...cells[0].slice(0, 10)) < cells[0][11]) return null;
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
  let doubt = pos.map(([j, o]) => [j, o[0][1] - o[1][1], o[1][0]]).filter(d => d[1] < MARG && d[0] <= upTo).sort((a, b) => a[1] - b[1]).slice(0, ND);
  // INAV: la segunda opción de estos decimales se prueba siempre (con el ruido del analógico el 8 se lee 6 con margen
  // de sobra; si es un error, la ruta lo delata: 100 m de salto en 0,2 s)
  if (TT && TT.alwaysAlt) for (const k of TT.alwaysAlt) {
    const e = pos.find(([j]) => j === dp + k);
    if (e && !doubt.some(d => d[0] === e[0])) doubt.push([e[0], e[1][0][1] - e[1][1][1], e[1][1][0]]);
  }
  for (let mask = 1; mask < 1 << doubt.length; mask++) {
    const v = new Map(base); let pen = 0;
    doubt.forEach(([j, m, c], i) => { if (mask & (1 << i)) { v.set(j, c); pen += m; } });
    out.push({ s: str(v), pen });
  }
  return out;
}

/** INAV: principio del número (hasta prefixDec decimales) leído de la media de sus casillas en todo el vídeo. M: suma de
    las celdas (22×30, normalizadas) de las primeras casillas; dp: casillas antes del punto. null si no se puede. */
function prefixFromMeans(TT, M, dp, full = false, nDec = TT.prefixDec) {
  if (!M || !M.sum || M.n < 10) return null;
  const P = TT.digT, CW = TT.tw, D = TT.D, ox0 = Math.round(P.fx * CW), oy0 = Math.round(P.fy * TT.th), win = new Float32Array(P.D);
  let str = '';
  const cells = [];
  for (let j = 0; j < dp + nDec; j++) {
    if ((j + 1) * D > M.sum.length) return null;
    let best = [-2, '', null], second = -2;
    const TS = j === dp ? P.Ml : j === dp - 1 ? P.Mt : P.M0;   // con el medio punto delante o detrás, o sin él (máscaras)
    // la media, con el recuadro del carácter corrido hasta ±2 px (el número no siempre cae igual en la celda)
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      let m = 0, k = 0;
      for (let y = 0; y < P.th; y++) for (let x = 0; x < P.tw; x++, k++) {
        const yy = Math.min(TT.th - 1, Math.max(0, oy0 + dy + y)), xx = Math.min(CW - 1, Math.max(0, ox0 + dx + x));
        win[k] = M.sum[j * D + yy * CW + xx]; m += win[k];
      }
      m /= k; let n = 0;
      for (let i = 0; i < k; i++) { win[i] -= m; n += win[i] * win[i]; }
      n = Math.sqrt(n) || 1;
      for (let i = 0; i < k; i++) win[i] /= n;
      // con las plantillas genéricas (las adaptadas a este vídeo salen de estas mismas medias: se darían la razón)
      for (let c = 0; c < 10; c++) { const v = maskedAny(TS, TT.dig[c], win); if (v > best[0]) { second = Math.max(second, best[1] !== String(c) ? best[0] : second); best = [v, String(c), win.slice()]; } else if (best[1] !== String(c)) second = Math.max(second, v); }
      if (j === 0) { const v = maskedAny(TS, TT.dig[11], win); if (v > best[0]) { second = Math.max(second, best[0]); best = [v, '-', win.slice()]; } }
    }
    if (j === dp) str += '.';
    str += best[1];
    cells.push({ ch: best[1], win: best[2], score: best[0], margin: best[0] - second, half: j === dp || j === dp - 1 });
  }
  return full ? { str, cells } : str;
}

/** INAV: plantillas de este vídeo. Cada DVR dibuja la fuente a su manera (más o menos borrosa, con más o menos realce) y
    con las genéricas el 8 y el 9 de uno se leían 6. Las cifras del principio de los números (no cambian en un vuelo) dan
    su dibujo en este vídeo: se mezclan a medias con las genéricas. */
function adaptTemplates(TT, means, dps) {
  const P = TT.digT, done = new Set();
  for (const key of ['lat', 'lon']) {
    // hasta el 2.º decimal (~1 km): puede cambiar en el vuelo, pero entonces su media mezcla dos cifras y casa peor
    const r = dps[key] > 0 ? prefixFromMeans(TT, means[key], dps[key], true, 2) : null;
    if (!r) continue;
    for (const c of r.cells) {
      const ks = c.ch === '-' ? TT.dig[11] : TT.dig[DIG.indexOf(c.ch)];
      // solo medias claras y sin medio punto (las plantillas son de cifras sin él)
      if (ks === -1 || c.half || done.has(c.ch) || c.score < 0.8 || c.margin < 0.03) continue;
      done.add(c.ch);
      for (const k of [].concat(ks)) {   // todas las variantes de esa cifra
        const o = k * P.D;
        let n = 0;
        for (let i = 0; i < P.D; i++) { P.T[o + i] = 0.5 * P.T[o + i] + 0.5 * c.win[i]; n += P.T[o + i] ** 2; }
        n = Math.sqrt(n) || 1;
        for (let i = 0; i < P.D; i++) P.T[o + i] /= n;
      }
    }
  }
  if (done.size && P.remask) P.remask();   // las máscaras, de las plantillas adaptadas
  return done.size;
}

function decodeDec(frames, loc, means = null) {
  if (!loc || frames.length < 10) return null;
  frames.sort((a, b) => a.t - b.t);
  // número de decimales (7 por defecto en Betaflight, 4 con «4 decimales»): ¿hay dígitos tras el 5.º decimal?
  let n7 = 0, n4 = 0;
  for (const f of frames) for (const c of [f.lat, f.lon]) {
    const sh = shape(c, loc.TT); if (!sh) continue;
    if (c.length >= sh.dp + 8) n7++; else if (c.length >= sh.dp + 5) n4++;
  }
  const TT = loc.TT;
  // INAV: los decimales de cada fila, los que más se repiten (rellena hasta 9 cifras: depende de la parte entera)
  const rowDec = key => {
    const m = new Map();
    for (const f of frames) {
      const c = f[key], sh = shape(c, TT);
      if (!sh) continue;
      // solo las casillas seguidas que parecen una cifra (detrás del número, la escena puede tener contraste)
      let d = 0;
      while (sh.dp + 1 + d < c.length && d < (TT.maxDec || 7) && Math.max(...c[sh.dp + 1 + d].slice(0, 10)) >= 0.55) d++;
      if (d >= 4) m.set(d, (m.get(d) || 0) + 1);
    }
    let best = 4, bn = 0;
    for (const [d, n] of m) if (n > bn) { bn = n; best = d; }
    return best;
  };
  const nDec = n7 >= n4 ? 7 : 4;
  const dec = TT.decimalsPerRow ? { lat: rowDec('lat'), lon: rowDec('lon') } : { lat: nDec, lon: nDec };
  // principio votado (solo en las fuentes que lo piden): penaliza las lecturas que no empiezan así y añade la que sí
  const vote = key => {
    if (!TT.prefixVote) return null;
    const m = new Map();
    for (const f of frames) { const v = variants(f[key], dec[key], TT); if (v) { const p = v[0].s.slice(0, v[0].s.indexOf('.') + 1 + TT.prefixDec); m.set(p, (m.get(p) || 0) + 1); } }
    let best = null, bn = 0;
    for (const [p, n] of m) if (n > bn) { bn = n; best = p; }
    return best;
  };
  // INAV: el principio, de la media de las casillas (con el punto donde más veces se ve); si no, votado
  const dpMode = key => { const m = new Map(); for (const f of frames) { const sh = shape(f[key], TT); if (sh) m.set(sh.dp, (m.get(sh.dp) || 0) + 1); } let b = -1, bn = 0; for (const [d, n] of m) if (n > bn) { bn = n; b = d; } return b; };
  const fromMeans = key => { if (!means) return null; const d = dpMode(key); return d > 0 ? prefixFromMeans(TT, means[key], d) : null; };
  const pre = { lat: fromMeans('lat') || vote('lat'), lon: fromMeans('lon') || vote('lon') };
  // INAV: también el 2.º decimal de la media, como alternativa suave (puede cambiar en el vuelo: 1 km de cuadrícula)
  // solo si la media de esa casilla es clara: si la cifra cambia en el vuelo, la media mezcla dos y casa peor (0,78 frente a
  // 0,93–0,99 de las demás) y gana cualquiera
  const clear = key => { const d = dpMode(key), r = d > 0 && prefixFromMeans(TT, means[key], d, true, 2), c = r && r.cells[r.cells.length - 1]; return c && c.score >= 0.9 && c.margin >= 0.02 ? r.str : null; };
  const soft = TT.halfDot && means ? { lat: clear('lat'), lon: clear('lon') } : {};
  const withPrefix = (V, p, p2) => {
    if (!V || !p) return V;
    const out = [], seen = new Set(), add = v => { if (!seen.has(v.s)) { seen.add(v.s); out.push(v); } };
    const ip = p.slice(0, p.indexOf('.') + 1);   // parte entera con el punto: «-31.»
    for (const v of V) {
      if (v.s.startsWith(p)) { add(v); continue; }
      // INAV: la parte entera no cambia en un vuelo (1° = 111 km); otra es una lectura mala: solo la corregida
      if (TT.halfDot && !v.s.startsWith(ip)) { if (v.s.indexOf('.') === p.indexOf('.')) add({ s: p + v.s.slice(p.length), pen: v.pen + 0.15 }); continue; }
      add({ s: v.s, pen: v.pen + 0.3 });
      if (v.s.indexOf('.') === p.indexOf('.')) add({ s: p + v.s.slice(p.length), pen: v.pen + 0.15 });
    }
    // alternativa suave: con el principio más largo de la media, sin penalizar las demás
    if (p2) for (const v of out.slice()) if (!v.s.startsWith(p2) && v.s.indexOf('.') === p2.indexOf('.')) add({ s: p2 + v.s.slice(p2.length), pen: v.pen + 0.1 });
    return out;
  };
  // INAV: notas de las primeras cifras promediadas con las de los fotogramas cercanos (con el punto en la misma casilla):
  // el 3.er decimal (111 m) cambia cada varios segundos y el 4.º (11 m) cada medio; una lectura suelta con ruido falla a menudo
  if (TT.smoothCells) for (const key of ['lat', 'lon']) {
    const info = frames.map(f => { const sh = f[key] && shape(f[key], TT); return sh ? sh.dp : -1; });
    const sm = frames.map((f, i) => {
      if (info[i] < 0) return f[key];
      const dp = info[i], c = f[key], out = c.map(x => x);
      for (let j = 0; j < c.length && j <= dp + 4; j++) {
        if (j === dp) continue;
        const R = j <= dp + 3 ? TT.smoothCells[0] : TT.smoothCells[1], acc = new Float32Array(c[j].length);
        let n = 0;
        for (let k = i; k >= 0 && f.t - frames[k].t <= R; k--) if (info[k] === dp && frames[k][key].length > j) { const q = frames[k][key][j]; for (let e = 0; e < acc.length; e++) acc[e] += q[e]; n++; }
        for (let k = i + 1; k < frames.length && frames[k].t - f.t <= R; k++) if (info[k] === dp && frames[k][key].length > j) { const q = frames[k][key][j]; for (let e = 0; e < acc.length; e++) acc[e] += q[e]; n++; }
        for (let e = 0; e < acc.length; e++) acc[e] /= n;
        out[j] = acc;
      }
      return out;
    });
    sm.forEach((c, i) => { frames[i]['s' + key] = c; });
  }
  const cands = [];
  for (const f of frames) {
    const A = withPrefix(variants(f.slat || f.lat, dec.lat, TT, loc.dp && loc.dp.lat), pre.lat, soft.lat), B = withPrefix(variants(f.slon || f.lon, dec.lon, TT, loc.dp && loc.dp.lon), pre.lon, soft.lon);
    if (!A || !B) continue;
    const list = [];
    for (const a of A) for (const b of B) {
      const lat = parseFloat(a.s), lng = parseFloat(b.s);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) continue;
      list.push({ lat, lng, code: a.s + ',' + b.s, pen: a.pen + b.pen });
    }
    if (list.length) cands.push({ t: f.t, list });
  }
  let flights = trackFromCands(cands, { hardJump: !!TT.halfDot });
  if (flights && TT.dropExcursions) flights = dropExcursions(flights);
  // INAV: la ruta nunca une dos puntos a una velocidad imposible (cleanChain)
  if (flights && TT.halfDot) flights = cleanChain(flights);
  if (flights && TT.smoothS) flights = smoothFlights(flights, TT.smoothS);
  if (!flights) return null;
  // INAV: control de calidad. Con un DVR que dibuja la fuente muy distinto, las cifras fallan, los filtros tiran casi todo y lo
  // que queda puede estar mal: si la ruta no llega a un cuarto de lo leído (o a 50 puntos), mejor no enseñar ninguna
  if (TT.halfDot) {
    const n = flights.reduce((a, f) => a + f.points.length, 0);
    if (n < Math.max(50, 0.25 * frames.length)) return null;
  }
  return { format: 'dec', font: loc.TT.name, decimals: TT.decimalsPerRow ? Math.min(dec.lat, dec.lon) : nDec, row: { lat: loc.lat, lon: loc.lon, pw: loc.pw, ch: loc.ch }, frames: frames.length, prefix: pre, flights, alt: altTrack(frames) };
}

/** INAV analógico: una cifra mal leída varios segundos seguidos deja trozos de ruta coherentes pero en otro sitio; la app los
    unía con rectas (900 m en 0,2 s en un DVR real). Se corta en los saltos imposibles y en los huecos de más de GAP s; los trozos
    largos (ANCHOR s) mandan, salvo uno que no encaje con ninguno de sus dos vecinos cuando estos encajan entre sí; un trozo
    corto se queda solo si se llega a él desde lo anterior y desde él a lo siguiente a VMAX m/s como mucho. Solo se unen en
    un vuelo los trozos con un hueco que se puede volar (y de JOIN s como mucho); si no, van en vuelos separados (sin recta). */
function cleanChain(flights, { VMAX = 40, GAP = 3, ANCHOR = 8, JOIN = 8 } = {}) {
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
      if (!reach(last(pcs[j]), first(pcs[i])) && !reach(last(pcs[i]), first(pcs[k])) && reach(last(pcs[j]), first(pcs[k]))) { keep[i] = false; changed = true; }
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

/** Mediana móvil (±r s) de la latitud y la longitud de cada vuelo: en el analógico de INAV quedan lecturas a 10–25 m de
    sus vecinas (una cifra del 4.º decimal mal leída) que dibujaban la ruta en zigzag. */
function smoothFlights(flights, r) {
  const med = a => { const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
  return flights.map(f => {
    const P = f.points, out = [];
    for (let i = 0, a = 0, b = 0; i < P.length; i++) {
      while (P[i].t - P[a].t > r) a++;
      while (b + 1 < P.length && P[b + 1].t - P[i].t <= r) b++;
      const W = P.slice(a, b + 1);
      out.push({ ...P[i], lat: med(W.map(p => p.lat)), lng: med(W.map(p => p.lng)) });
    }
    return { ...f, home: { lat: out[0].lat, lng: out[0].lng }, points: out };
  });
}

/** Un dígito mal leído durante 1–3 s (el 5 y el 6 de ArduPilot) deja una excursión: unos puntos desplazados 60–130 m.
    Se corta la ruta en los saltos de más de 45 m/s y en los huecos de más de 2 s, y se quitan los trozos de menos de
    4 s: en medio, si lo de antes y lo de después encajan entre sí (a 40 m/s como mucho); en un extremo, siempre que
    quede un trozo largo (la mayoría manda). */
/** opts (INAV analógico): split(d, dt) dónde cortar (por defecto, más de 45 m/s o 2 s sin posición) y minRun (s). En el
    analógico hay lecturas a 10–20 m de sus vecinas cada poco: a 45 m/s se cortaba la ruta en trocitos; ahí solo se corta en
    los saltos imposibles (un dígito del 3.er decimal, 111 m en 0,2 s). */
function dropExcursions(flights, opts = {}) {
  const split = opts.split || ((d, dt) => dt > 2 || d / Math.max(0.05, dt) > 45), minRun = opts.minRun || 4;
  const out = [];
  for (const f of flights) {
    const P = f.points, kx = 111320 * Math.cos(P[0].lat * Math.PI / 180), ky = 110540;
    const d = (a, b) => Math.hypot((b.lng - a.lng) * kx, (b.lat - a.lat) * ky);
    const runs = [[P[0]]];
    for (let i = 1; i < P.length; i++) {
      const dt = P[i].t - P[i - 1].t;
      if (split(d(P[i - 1], P[i]), dt)) runs.push([P[i]]); else runs[runs.length - 1].push(P[i]);
    }
    const long = r => r[r.length - 1].t - r[0].t >= minRun;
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

/** Solo para pruebas: localiza y lee LAT/LON en un único fotograma ('analog': INAV en el fotograma de 640×480). */
export function debugReadDec(g, w, h, fuente = 'hd') {
  const loc = locateAny(g, w, h, fuente === 'analog' ? [loadInav()] : [loadTemplates(PLANTILLAS_HD), loadTemplates(PLANTILLAS_HD_ARDU, ARDUPILOT)]);
  if (!loc) return null;
  const TT = loc.TT, tmp = new Float32Array(TT.D), rd = s => {
    const c = readNumber(g, w, h, TT, s.x, s.y, loc.pw, loc.ch, tmp), v = variants(c, 7, TT) || variants(c, 6, TT) || variants(c, 5, TT) || variants(c, 4, TT);
    return v ? v[0].s : null;
  };
  return { loc, lat: rd(loc.lat), lon: rd(loc.lon) };
}
