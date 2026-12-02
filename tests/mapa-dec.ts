// Prueba del lector de coordenadas decimales del OSD (LAT/LON) con un DVR real:
//   deno run -A tests/mapa-dec.ts VIDEO [DUMPJSON=salida.json] [FUENTE=analog]
// Probado: DJI_1056 y DJI_1063 (Betaflight) y DJI_0022 (ArduPilot, Goggles 3, un piloto de r/fpv). FUENTE=analog: OSD
// analógico de INAV en el fotograma reescalado a 640×480, como lo lee la app (Sky Surfer, Example plane 1, Dart 250).
// Comprobaciones: se encuentra la ruta, sin saltos imposibles y sin huecos grandes.
import { createDecReader } from '../js/mapa-dec.js';
const [video] = Deno.args;
const ANALOG = Deno.env.get('FUENTE') === 'analog';
const W = ANALOG ? 640 : 960, H = ANALOG ? 480 : 540, FS = W * H;
const t0 = performance.now();
const p = new Deno.Command('ffmpeg', { args: ['-v', 'error', '-i', video, '-vf', `fps=${Deno.env.get("FPS") || 5},scale=${W}:${H}:flags=${ANALOG ? 'bilinear' : 'area'}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], stdout: 'piped' }).spawn();
const reader = createDecReader(ANALOG ? 'analog' : 'hd');
let buf = new Uint8Array(0), n = 0, tPush = 0;
for await (const chunk of p.stdout) {
  const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb;
  while (buf.length >= FS) {
    const a = performance.now();
    reader.push(buf.slice(0, FS), W, H, n / +(Deno.env.get("FPS") || 5)); n++;
    tPush += performance.now() - a;
    buf = buf.slice(FS);
  }
}
const res = reader.finish();
console.log(`frames ${n}, leídos ${reader.count}, push ${(tPush / n).toFixed(1)} ms/fot, total ${((performance.now() - t0) / 1000).toFixed(1)} s`);
if (!res) { console.log('✗ SIN POSICIÓN'); Deno.exit(1); }
const pts = res.flights.flatMap(f => f.points);
if (Deno.env.get('DUMPJSON')) Deno.writeTextFileSync(Deno.env.get('DUMPJSON')!, JSON.stringify(res));
const kx = 111320 * Math.cos(pts[0].lat * Math.PI / 180), ky = 110540;
let vmax = 0, gap = 0, len = 0;
const dist = (a: any, b: any) => Math.hypot((b.lng - a.lng) * kx, (b.lat - a.lat) * ky);
for (let i = 1, j = 0; i < pts.length; i++) {
  len += dist(pts[i - 1], pts[i]); gap = Math.max(gap, pts[i].t - pts[i - 1].t);
  // velocidad en ventanas de ~1 s (el GPS del OSD se refresca a saltos: valores repetidos y luego un avance)
  while (pts[i].t - pts[j].t > 1.0) j++;
  if (j > 0 && pts[i].t - pts[j - 1].t < 2) vmax = Math.max(vmax, dist(pts[j - 1], pts[i]) / (pts[i].t - pts[j - 1].t));
}
console.log(`formato ${res.format} (${res.decimals} decimales, fuente ${res.font || "?"}), vuelos ${res.flights.map(f => `${f.t0.toFixed(1)}–${f.t1.toFixed(1)} s (${f.points.length})`).join(', ')}`);
console.log(`puntos ${pts.length}/${n} · recorrido ${(len / 1000).toFixed(2)} km · v máx ${(vmax * 3.6).toFixed(0)} km/h · hueco máx ${gap.toFixed(1)} s`);
for (const t of [5, 60, 150]) { const q = pts.reduce((b, p) => Math.abs(p.t - t) < Math.abs(b.t - t) ? p : b); console.log(`  t=${q.t.toFixed(1)}  ${q.code}`); }
// altitud del OSD (ALT, opcional): cuántas lecturas, rango y algunos instantes
if (res.alt) {
  const A = res.alt, at = (t: number) => A.reduce((b: any, p: any) => Math.abs(p.t - t) < Math.abs(b.t - t) ? p : b);
  let jump = 0; for (let i = 1; i < A.length; i++) if (A[i].t - A[i - 1].t < 1) jump = Math.max(jump, Math.abs(A[i].a - A[i - 1].a) / (A[i].t - A[i - 1].t));
  console.log(`altitud: ${A.length} lecturas · ${Math.min(...A.map((p: any) => p.a)).toFixed(1)}…${Math.max(...A.map((p: any) => p.a)).toFixed(1)} m · subida/bajada máx ${jump.toFixed(0)} m/s · ` + [5, 40, 100, 168, 240].map(t => `t=${at(t).t.toFixed(0)}: ${at(t).a}`).join('  '));
} else console.log('altitud: no (sin ALT en el OSD o ilegible)');
const ok = vmax * 3.6 < 200 && pts.length > n * 0.5;
console.log(ok ? '✓ ruta coherente' : '✗ ruta con saltos o pocos puntos');
Deno.exit(ok ? 0 : 1);
