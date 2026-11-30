/* Pruebas de la velocidad por tramo con rampas suaves (js/velocidad.js), sin navegador.

   deno run -A tests/velocidad.ts

   1. Tramo suelto: duración = longitud / velocidad, sin rampa.
   2. Tramos contiguos 100 % → 50 % → 100 %: rampas de 0,3 s a cada lado de los cortes; la velocidad es continua
      en los cortes, la duración de cada tramo cuadra con la integral numérica y la total no cambia.
   3. Tramos separados (con hueco): sin rampa.
   4. Tramo más corto que dos rampas: la rampa se limita a la mitad del tramo.
   5. «Suave»: el tramo empieza y acaba a velocidad normal con una progresión de 0,8 s (también contiguo), exacta. */
import { rateAt, segSpeedMap } from '../js/velocidad.js';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}
const near = (a: number, b: number, e = 1e-6) => Math.abs(a - b) < e;
/** Integral numérica de 1/r a lo largo del tramo i (para comparar con la exacta). */
function numericLen(segs: { a: number; b: number; r: number; ease?: boolean }[], i: number, steps = 200000) {
  const g = segs[i], m = segSpeedMap(segs, i), h = (g.b - g.a) / steps;
  let o = 0;
  for (let k = 0; k < steps; k++) o += m.slow(g.a + (k + 0.5) * h) * h;
  return o;
}

{
  const S = [{ a: 2, b: 5, r: 0.5 }];
  const m = segSpeedMap(S, 0);
  check('Tramo suelto al 50 %: dura el doble, sin rampa', near(m.len, 6) && !m.ramp, `${m.len} s`);
}
{
  const S = [{ a: 0, b: 5, r: 1 }, { a: 5, b: 8, r: 0.5 }, { a: 8, b: 12, r: 1 }];
  const lens = S.map((_, i) => segSpeedMap(S, i).len), num = S.map((_, i) => numericLen(S, i));
  check('Contiguos 100/50/100: duración exacta = integral numérica', lens.every((l, i) => near(l, num[i], 1e-6)), lens.map(l => l.toFixed(4)).join(' + '));
  // sin rampas, 5 + 6 + 4 = 15 s; la rampa es simétrica respecto al corte (lo que gana un tramo lo pierde el
  // otro), así que la duración total no cambia
  const tot = lens.reduce((a, b) => a + b, 0);
  check('Las rampas no cambian la duración total (15 s)', near(tot, 15), `${tot.toFixed(4)} s`);
  const eps = 1e-9;
  check('Velocidad continua en el corte 5 s', near(rateAt(S, 5 - eps), rateAt(S, 5 + eps), 1e-6), `${rateAt(S, 5 - eps).toFixed(4)} → ${rateAt(S, 5 + eps).toFixed(4)}`);
  check('Velocidad continua en el corte 8 s', near(rateAt(S, 8 - eps), rateAt(S, 8 + eps), 1e-6));
  check('Fuera de las rampas, la velocidad del tramo', near(rateAt(S, 2), 1) && near(rateAt(S, 6.5), 0.5) && near(rateAt(S, 10), 1));
  check('Rampa de 0,3 s: a 4,7 s todavía al 100 %', near(rateAt(S, 4.7), 1) && rateAt(S, 4.85) < 1);
}
{
  const S = [{ a: 0, b: 5, r: 1 }, { a: 5.5, b: 8, r: 0.5 }];
  check('Tramos con hueco: sin rampa', !segSpeedMap(S, 0).ramp && !segSpeedMap(S, 1).ramp && near(segSpeedMap(S, 1).len, 5));
}
{
  const S = [{ a: 0, b: 5, r: 1 }, { a: 5, b: 5.4, r: 0.25 }, { a: 5.4, b: 9, r: 1 }];
  const m = segSpeedMap(S, 1);
  check('Tramo corto: rampa limitada a la mitad', near(m.r1, 0.2) && near(m.r2, 0.2) && near(m.len, numericLen(S, 1), 1e-6), `${m.len.toFixed(4)} s`);
}

{
  // suelto al 50 % con «suave»: de 100 % a 50 % en 0,8 s y vuelta; 3 s del DVR → 0,8·1,5·2 + 1,4·2 = 5,2 s
  const S = [{ a: 2, b: 5, r: 0.5, ease: true }];
  const m = segSpeedMap(S, 0), eps = 1e-9;
  check('Suave: empieza y acaba al 100 %', near(rateAt(S, 2 + eps), 1, 1e-6) && near(rateAt(S, 5 - eps), 1, 1e-6), `${rateAt(S, 2 + eps).toFixed(3)} … ${rateAt(S, 5 - eps).toFixed(3)}`);
  check('Suave: al 50 % pasada la progresión', near(rateAt(S, 2.9), 0.5) && near(rateAt(S, 4.1), 0.5) && rateAt(S, 2.4) > 0.5 && rateAt(S, 2.4) < 1);
  check('Suave: duración exacta (5,2 s) = integral numérica', near(m.len, 5.2) && near(m.len, numericLen(S, 0), 1e-6), `${m.len.toFixed(4)} s`);
}
{
  // contiguo: 100 % (sin rampa) → 50 % suave → 125 % suave
  const S = [{ a: 0, b: 5, r: 1 }, { a: 5, b: 8, r: 0.5, ease: true }, { a: 8, b: 11, r: 1.25, ease: true }], eps = 1e-9;
  check('Suave contiguo: el tramo al 100 % no cambia', !segSpeedMap(S, 0).ramp && near(segSpeedMap(S, 0).len, 5));
  check('Suave contiguo: al 100 % en el corte con el tramo normal', near(rateAt(S, 5 - eps), 1, 1e-6) && near(rateAt(S, 5 + eps), 1, 1e-6));
  // 50 % y 125 %: se unen en la media de las lentitudes (2 y 0,8 → 1,4), continuo, sin pasar por el 100 %
  check('Suave contiguo: entre dos tramos a otra velocidad, la media', near(rateAt(S, 8 - eps), 1 / 1.4, 1e-6) && near(rateAt(S, 8 + eps), 1 / 1.4, 1e-6), `${rateAt(S, 8 - eps).toFixed(3)}`);
  check('Suave contiguo: progresión de 0,8 s', near(segSpeedMap(S, 1).r1, 0.8) && near(segSpeedMap(S, 2).r2, 0.8) && near(rateAt(S, 9.5), 1.25));
  check('Suave contiguo: duraciones exactas', [1, 2].every(i => near(segSpeedMap(S, i).len, numericLen(S, i), 1e-6)));
}
{
  // dos tramos a 800 % seguidos: contiguos (dividido) o con hueco (se juntan al exportar): no frenan en la unión
  for (const [name, S] of [['contiguos', [{ a: 10, b: 20, r: 8, ease: true }, { a: 20, b: 30, r: 8, ease: true }]],
                           ['con hueco', [{ a: 10, b: 20, r: 8, ease: true }, { a: 25, b: 35, r: 8, ease: true }]]] as const) {
    const A = segSpeedMap(S as any, 0), B = segSpeedMap(S as any, 1);
    check(`800 % + 800 % ${name}: sin rampa en la unión`, near(A.r2, 0) && near(B.r1, 0) && near(A.slow(19.99), 0.125) && near(B.slow(S[1].a + 0.01), 0.125));
    check(`800 % + 800 % ${name}: entra y sale desde el 100 % en los extremos`, near(A.slow(10), 1) && near(B.slow(S[1].b), 1) && near(A.r1, 0.8) && near(B.r2, 0.8));
  }
}
{
  const S = [{ a: 0, b: 4, r: 1, ease: true }];
  check('Suave en un tramo al 100 %: nada', !segSpeedMap(S, 0).ramp && near(segSpeedMap(S, 0).len, 4));
}

console.log(failures ? `\n${failures} fallo(s)` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
