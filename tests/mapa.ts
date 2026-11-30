// Prueba del lector de Plus Code del OSD con un DVR real:
//   deno run -A tests/mapa.ts VIDEO [referencia track.json del pipeline de Python]
import { createOsdReader, decodeOLC, OSD_W, OSD_H } from '../js/mapa-osd.js';
const [video, ref] = Deno.args;
const t0 = performance.now();
const p = new Deno.Command('ffmpeg', { args: ['-v', 'error', '-i', video, '-vf', `fps=5,scale=${OSD_W}:${OSD_H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], stdout: 'piped' }).spawn();
const reader = createOsdReader('analog');
const FS = OSD_W * OSD_H;
let buf = new Uint8Array(0), n = 0, tPush = 0;
for await (const chunk of p.stdout) {
  const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb;
  while (buf.length >= FS) {
    const a = performance.now();
    reader.push(buf.slice(0, FS), n / 5); n++;
    tPush += performance.now() - a;
    buf = buf.slice(FS);
  }
}
const a = performance.now();
const res = reader.finish();
const tFin = performance.now() - a;
console.log(`frames ${n}, leídos ${reader.count}, push ${(tPush / 1000).toFixed(1)} s (${(tPush / n).toFixed(1)} ms/fot), finish ${(tFin / 1000).toFixed(1)} s, total ${((performance.now() - t0) / 1000).toFixed(1)} s`);
if (!res) { console.log('SIN POSICIÓN'); Deno.exit(1); }
if (Deno.env.get('DUMPCODES')) { const all = res.flights.flatMap(f => f.points); for (const t of Deno.env.get('DUMPCODES')!.split(',').map(Number)) { const q = all.reduce((b, p) => Math.abs(p.t - t) < Math.abs(b.t - t) ? p : b, all[0]); console.log('code', t, q.code.slice(0, 8) + '+' + q.code.slice(8), '@' + q.t); } }
if (Deno.env.get('DUMPJSON')) Deno.writeTextFileSync(Deno.env.get('DUMPJSON')!, JSON.stringify(res.flights.flatMap(f => f.points)));
console.log('prefijo', res.prefix, 'fila', res.row, 'vuelos', res.flights.map(f => [f.t0, f.t1, f.points.length]));
if (ref) {
  const R = JSON.parse(Deno.readTextFileSync(ref)).flights.flatMap((f: any) => f.points);
  const byT = new Map(R.map((q: any) => [Math.round(q.t * 5), q]));
  const kx = 111320 * Math.cos(R[0].lat * Math.PI / 180), ky = 110540, d: number[] = [];
  for (const f of res.flights) for (const q of f.points) { const r: any = byT.get(Math.round(q.t * 5)); if (r) d.push(Math.hypot((q.lng - r.lng) * kx, (q.lat - r.lat) * ky)); }
  d.sort((x, y) => x - y);
  console.log(`vs Python: n=${d.length} mediana ${d[d.length >> 1].toFixed(1)} m, p90 ${d[Math.floor(d.length * 0.9)].toFixed(1)} m, >50 m: ${d.filter(x => x > 50).length}`);
}
const gtPath = Deno.args[2];
if (gtPath) {
  const GT = JSON.parse(Deno.readTextFileSync(gtPath));
  const all = res.flights.flatMap(f => f.points);
  let ok = 0, tot = 0; const errs: number[] = [];
  for (const [t, [code]] of Object.entries(GT) as any) {
    const q = all.reduce((b, p) => Math.abs(p.t - +t) < Math.abs(b.t - +t) ? p : b, all[0]);
    const want = code.replace('+', '');
    const good = q && Math.abs(q.t - +t) < 0.3 && [...want].every((c, i) => c === '?' || c === q.code[i]);
    tot++; ok += good ? 1 : 0;
    const w = want.replace('?', '2'), [la, lo] = decodeOLC(w.length === 11 ? w : w + '2');
    const e = q ? Math.hypot((q.lng - lo) * 111320 * Math.cos(la * Math.PI / 180), (q.lat - la) * 110540) : NaN;
    errs.push(e);
    console.log(t, code, q ? `${q.code.slice(0, 8)}+${q.code.slice(8)} @${q.t}` : '-', `${e.toFixed(1)} m`, good ? 'OK' : '');
  }
  errs.sort((a, b) => a - b);
  console.log(`códigos exactos: ${ok}/${tot} · error frente a la lectura a ojo: mediana ${errs[errs.length >> 1].toFixed(1)} m, máx ${errs[errs.length - 1].toFixed(1)} m`);
}
