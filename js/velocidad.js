/* Velocidad de los tramos (cámara lenta / acelerado) con rampas suaves. Sin DOM (se prueba con Deno).

   Se trabaja con la «lentitud» s = 1/r: tiempo de salida por tiempo del DVR (s = 2: cámara lenta al 50 %).
   - En un corte entre dos tramos contiguos a distinta velocidad, la lentitud pasa de una a otra a lo largo de RAMP a
     cada lado del corte (en el corte vale la media): la velocidad cambia sin saltos.
   - «Suave» (ease) en un tramo a otra velocidad: empieza y acaba a velocidad normal y llega a la suya con una
     progresión de EASE dentro del tramo, para que no se note un salto de velocidad; junto a otro tramo a otra
     velocidad se une con él sin pasar por la normal (ver edge en segSpeedMap).
   Las rampas siguen una curva en S (smoothstep): sin tirones de aceleración al empezar y al acabar. Su integral es
   exacta y la misma que la de una rampa recta (una rampa entre dos tramos contiguos no cambia la duración total).
   Las funciones valen para cualquier unidad de tiempo (segundos en la interfaz, µs al exportar). */
const RAMP = 0.3;   // s del DVR a cada lado de un corte entre tramos contiguos
const EASE = 0.8;   // s del DVR: progresión al principio y al final de un tramo con «suave»

const ss = u => u * u * (3 - 2 * u);              // curva en S de 0 a 1
const SS = u => u * u * u - u * u * u * u / 2;    // su integral de 0 a u (SS(1) = 1/2)

/** Mapa de un tramo [A, B] con lentitud sg; m0 / m1: lentitud en el principio / el final; r1 / r2: largo de cada rampa. */
function speedMap(A, B, sg, m0, m1, r1, r2) {
  /** Lentitud en t. */
  const slow = t => {
    if (r1 > 0 && t < A + r1) return m0 + (sg - m0) * ss(Math.max(0, (t - A) / r1));
    if (r2 > 0 && t > B - r2) return sg + (m1 - sg) * ss(Math.min(1, (t - (B - r2)) / r2));
    return sg;
  };
  /** Tiempo de salida desde el inicio del tramo hasta t (integral de la lentitud). */
  const O = t => {
    t = Math.min(B, Math.max(A, t));
    let o = 0;
    if (r1 > 0) { const u = Math.min(1, (Math.min(t, A + r1) - A) / r1); o += r1 * (m0 * u + (sg - m0) * SS(u)); }
    const e2 = Math.min(t, B - r2);
    if (e2 > A + r1) o += (e2 - (A + r1)) * sg;
    if (r2 > 0 && t > B - r2) { const u = Math.min(1, (t - (B - r2)) / r2); o += r2 * (sg * u + (m1 - sg) * SS(u)); }
    return o;
  };
  return { O, slow, len: O(B), r1, r2, sg, ramp: r1 > 0 || r2 > 0 };
}

/** Mapa de velocidad del tramo i de segs ([{a, b, r, ease}], ordenados), en las unidades de segs (R: RAMP en ellas). */
function segSpeedMap(segs, i, R = RAMP, tol = 0.002) {
  const g = segs[i], p = segs[i - 1], n = segs[i + 1], sg = 1 / (g.r || 1), half = Math.max(0, (g.b - g.a) / 2);
  const E = EASE * R / RAMP;
  const eased = q => !!(q && q.ease && (q.r || 1) !== 1);   // «suave» solo cuenta en un tramo a otra velocidad
  // Velocidad en cada borde. El vecino es el tramo de al lado en el vídeo exportado (contiguo en el DVR o no).
  //  · sin «suave» en ninguno: contiguos → la media (como siempre); con hueco → sin rampa
  //  · con «suave»: si uno de los dos va al 100 %, el otro entra / sale desde la velocidad normal; si los dos van a otra
  //    velocidad, se unen en la media (a la misma velocidad, sin rampa: dos tramos a 800 % no frenan al juntarse)
  //  · primer / último tramo con «suave»: desde / hasta la velocidad normal
  const edge = (q, cont) => {
    const qe = eased(q), ge = eased(g);
    if (q && (cont || qe || ge)) {
      if (!qe && !ge) return (1 / (q.r || 1) + sg) / 2;
      if ((q.r || 1) === 1 || (g.r || 1) === 1) return 1;
      return (1 / (q.r || 1) + sg) / 2;
    }
    return ge ? 1 : sg;
  };
  const m0 = edge(p, !!p && Math.abs(p.b - g.a) < tol), m1 = edge(n, !!n && Math.abs(g.b - n.a) < tol);
  const len = eased(g) ? E : R;
  const r1 = m0 !== sg ? Math.min(len, half) : 0, r2 = m1 !== sg ? Math.min(len, half) : 0;
  return speedMap(g.a, g.b, sg, m0, m1, r1, r2);
}

/** Velocidad (r) en el instante t según los tramos; 1 fuera de ellos. */
function rateAt(segs, t) {
  const i = segs.findIndex(s => t >= s.a && t < s.b);
  return i < 0 ? 1 : 1 / segSpeedMap(segs, i).slow(t);
}

export { RAMP, EASE, rateAt, segSpeedMap, speedMap };
