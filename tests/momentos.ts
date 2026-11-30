// Prueba de los mejores momentos (js/momentos.js):
//   deno run -A tests/momentos.ts [ruta.json]   (ruta.json: DUMPJSON de tests/mapa-dec.ts, con la altitud)
// 1) vuelo sintético con un acelerón, un picado y un giro cerrado en instantes conocidos: deben salir esos
// 2) con un vuelo real (si se pasa): se listan los momentos encontrados
import { bestMoments } from '../js/momentos.js';

let fails = 0;
const check = (name: string, ok: boolean, d = '') => { console.log(`${ok ? '✓' : '✗'} ${name}${d ? ' · ' + d : ''}`); if (!ok) fails++; };
const DT = 0.2;

// --- 1) sintético: 120 s, crucero a 50 km/h; acelerón a 130 km/h en 30 s, picado de 25 m/s en 60 s, giro en 90 s
{
  const n = Math.round(120 / DT) + 1, V = new Float32Array(n), H = new Float32Array(n), A = new Float32Array(n);
  let h = 0, a = 100;
  for (let i = 0; i < n; i++) {
    const t = i * DT;
    V[i] = 50 + 80 * Math.exp(-((t - 30) ** 2) / 2);                  // acelerón
    const dive = 25 * Math.exp(-((t - 60) ** 2) / 1.5);                 // m/s de bajada
    a -= dive * DT; A[i] = a;
    h += (2.5 * Math.exp(-((t - 90) ** 2) / 1)) * DT;                   // rad/s de giro
    H[i] = h;
  }
  const ms = bestMoments({ duration: 120, flights: [{ t0: 0, t1: 120, V, H, A }], dt: DT });
  console.log('  sintético:', ms.map(m => `${m.t.toFixed(1)} s ${m.why}`).join(' · '));
  const near = (t: number, why: string) => ms.some(m => Math.abs(m.t - t) < 2 && m.why === why);
  check('acelerón a los 30 s (velocidad)', near(30, 'velocidad'));
  check('picado a los 60 s', near(60, 'picado'));
  check('giro a los 90 s', near(90, 'giro'));
  check('tramos de ~4 s alrededor', ms.every(m => m.b - m.a > 3.5 && m.a <= m.t && m.t <= m.b));
}

// --- 1b) sin GPS: solo movimiento de la imagen, con un pico a los 40 s y quieto al principio
{
  const motion = [];
  for (let t = 0; t < 80; t += 0.2) motion.push({ t, m: t < 10 ? 0.5 : 6 + 20 * Math.exp(-((t - 40) ** 2) / 4) });
  const ms = bestMoments({ duration: 80, motion });
  check('sin GPS: el pico de movimiento', ms.some(m => Math.abs(m.t - 40) < 2 && m.why === 'movimiento'), ms.map(m => m.t.toFixed(1)).join(', '));
  check('sin GPS: nada en los primeros 10 s (quieto)', ms.every(m => m.t > 10));
}

// --- 1c) pasada rasante: vuelo a 60 km/h entre 40 y 60 m sobre el terreno; a los 50 s baja a 3 m sobre una loma
{
  const n = Math.round(100 / DT) + 1, X = new Float32Array(n), Y = new Float32Array(n), V = new Float32Array(n).fill(60), H = new Float32Array(n), A = new Float32Array(n);
  const ground = (x: number) => 20 * Math.sin(x / 40);                 // terreno ondulado (m), según x
  for (let i = 0; i < n; i++) {
    const t = i * DT; X[i] = i; Y[i] = 0;
    const agl = 50 - 47 * Math.exp(-((t - 50) ** 2) / 3) + 10 * Math.sin(t / 7);
    A[i] = ground(X[i]) + agl - ground(0);                              // ALT: sobre el despegue
  }
  const f = { t0: 0, t1: 100, X, Y, V, H, A, home: [0, 0] };
  const ms = bestMoments({ duration: 100, flights: [f], dt: DT, elev: (x: number) => ground(x) });
  check('pasada rasante a los 50 s', ms.some(m => Math.abs(m.t - 50) < 3 && m.why === 'rasante'), ms.map(m => `${m.t.toFixed(1)}:${m.why}`).join(' '));
  const ms2 = bestMoments({ duration: 100, flights: [f], dt: DT });
  check('sin relieve: no hay rasantes', ms2.every(m => m.why !== 'rasante'));
}

// --- 2) vuelo real (DUMPJSON de tests/mapa-dec.ts)
const [file] = Deno.args;
if (file) {
  const res = JSON.parse(await Deno.readTextFile(file));
  const kx = 111320 * Math.cos(res.flights[0].points[0].lat * Math.PI / 180), ky = 110540;
  const flights = res.flights.map((f: any) => {
    const P = f.points, n = Math.max(2, Math.round((f.t1 - f.t0) / DT) + 1);
    const X = new Float32Array(n), Y = new Float32Array(n), V = new Float32Array(n), H = new Float32Array(n), A = new Float32Array(n).fill(NaN);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const t = f.t0 + i * DT;
      while (j < P.length - 2 && P[j + 1].t < t) j++;
      const a = P[j], b = P[Math.min(j + 1, P.length - 1)], u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
      X[i] = (a.lng + (b.lng - a.lng) * u) * kx; Y[i] = -(a.lat + (b.lat - a.lat) * u) * ky;
    }
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3), dx = X[b] - X[a], dy = Y[b] - Y[a];
      V[i] = Math.hypot(dx, dy) / ((b - a) * DT || 1) * 3.6; H[i] = Math.atan2(dx, -dy);
    }
    if (res.alt) {
      let k = 0;
      for (let i = 0; i < n; i++) {
        const t = f.t0 + i * DT;
        while (k < res.alt.length - 2 && res.alt[k + 1].t < t) k++;
        const a = res.alt[k], b = res.alt[Math.min(k + 1, res.alt.length - 1)];
        if (b.t - a.t > 12) continue;
        const u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
        A[i] = a.a + (b.a - a.a) * u;
      }
    }
    return { t0: f.t0, t1: f.t1, V, H, A: res.alt ? A : null };
  });
  const dur = Math.max(...res.flights.map((f: any) => f.t1)) + 1;
  const ms = bestMoments({ duration: dur, flights, dt: DT });
  const mmss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  for (const m of ms) console.log(`  ${mmss(m.t)}  ${m.why.padEnd(10)} ${m.value.toFixed(0).padStart(4)}  tramo ${m.a.toFixed(1)}–${m.b.toFixed(1)} s  (nota ${m.score.toFixed(2)})`);
  check('vuelo real: algún momento', ms.length > 0);
}
console.log(fails ? `✗ ${fails} fallos` : 'Todo bien');
Deno.exit(fails ? 1 : 0);
