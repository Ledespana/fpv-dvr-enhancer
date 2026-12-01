/* Ruta GPX (js/gpx.js): lectura y sincronización con el vídeo.

   deno run -A tests/gpx.ts                     solo la lectura (GPX sintéticos)
   deno run -A tests/gpx.ts DVR.avi [DVR2 …]    además, la sincronización con DVR reales con Plus Code en el OSD

   Sincronización: la verdad es la ruta leída del OSD del propio vídeo (js/mapa-osd.js). Con ella se fabrican GPX a
   1 Hz con ~2,5 m de ruido (5 ruidos distintos), que empiezan 60 s antes del despegue (desfase conocido), y se
   comprueba que syncGpx lo encuentra a partir de las miniaturas del vídeo (80×45 a 5 fps, como la app): al menos 4 de
   5 a menos de 4 s en vuelos de 3 min o más. En vuelos cortos (55 s) suele fallar: solo informativo.
   Requisitos: ffmpeg en el PATH. */
import { parseGpx, syncGpx, videoMeter, GPX_TW, GPX_TH } from '../js/gpx.js';
import { createOsdReader, OSD_W, OSD_H } from '../js/mapa-osd.js';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.UTC(2026, 10, 30, 10, 0, 0);

/* ---------- lectura ---------- */
{
  const pts = Array.from({ length: 20 }, (_, i) => `<trkpt lat="36.5${i}" lon="-4.8${i}"><ele>${100 + i}</ele><time>${iso(T0 + i * 1000)}</time></trkpt>`).join('');
  const r = parseGpx(`<?xml version="1.0"?><gpx version="1.1" creator="test"><trk><trkseg>${pts}</trkseg></trk></gpx>`);
  check('GPX simple: un vuelo de 19 s', r.flights.length === 1 && r.flights[0].t0 === 0 && r.flights[0].t1 === 19 && r.points === 20, JSON.stringify({ n: r.flights.length, t1: r.flights[0].t1 }));
  check('GPX simple: altura sobre el primer punto', !!r.alt && r.alt[0].a === 0 && r.alt[19].a === 19, JSON.stringify(r.alt?.slice(-1)));
}
{
  // prefijo de espacio de nombres, desordenado, dos tramos separados por 2 min, sin altura, milisegundos y zona horaria
  const a = Array.from({ length: 15 }, (_, i) => ({ ms: T0 + i * 1000 }));
  const b = Array.from({ length: 15 }, (_, i) => ({ ms: T0 + 135_000 + i * 200 }));
  const all = [...b, ...a].map((p, i) => `<gpx:trkpt lon="2.${i}" lat="41.${i}"><gpx:time>${new Date(p.ms).toISOString().replace('Z', '+00:00')}</gpx:time></gpx:trkpt>`).join('\n');
  const r = parseGpx(`<gpx:gpx xmlns:gpx="http://www.topografix.com/GPX/1/1"><gpx:trk><gpx:trkseg>${all}</gpx:trkseg></gpx:trk></gpx:gpx>`);
  check('Dos vuelos (2 min entre medias), con prefijo y desordenado', r.flights.length === 2 && r.flights[1].t0 === 135 && Math.abs(r.flights[1].t1 - 137.8) < 1e-6 && !r.alt, JSON.stringify(r.flights.map(f => [f.t0, f.t1])));
}
{
  // Mission Planner (log .bin de ArduPilot → GPX, un piloto de r/fpv, 30/11): hora en segundos enteros con 5 puntos por
  // segundo, a veces un segundo sin puntos, campos de más (course, roll, pitch, mode) y cada punto repetido como wpt
  const secs = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 3, 3];
  const trk = secs.map((sec, i) => `<trkpt lat="52.51${70 + i}" lon="-1.67${30 + i}"><ele>67.9</ele><time>${iso(T0 + sec * 1000).replace('.000Z', '+00:00')}</time><course>260.49</course><roll>3.6</roll><pitch>6.51</pitch><mode /></trkpt>`).join('');
  const wpt = secs.map((_, i) => `<wpt lat="52.51${70 + i}" lon="-1.67${30 + i}"><name>${i}</name></wpt>`).join('');
  const r = parseGpx(`<gpx creator="Mission Planner" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>${trk}</trkseg></trk>${wpt}</gpx>`);
  const ts = r.flights[0].points.map((p: any) => +p.t.toFixed(2));
  check('Mission Planner: los puntos del mismo segundo se reparten dentro de él', r.points === 12 && JSON.stringify(ts) === JSON.stringify([0.1, 0.3, 0.5, 0.7, 0.9, 1.1, 1.3, 1.5, 1.7, 1.9, 3.25, 3.75]), ts.join(' '));
}
{
  let msg = '';
  try { parseGpx(`<gpx><trk><trkseg>${Array.from({ length: 20 }, (_, i) => `<trkpt lat="1.${i}" lon="2.${i}"/>`).join('')}</trkseg></trk></gpx>`); } catch (e) { msg = (e as Error).message; }
  check('Sin hora: lo dice', /no llevan la hora/.test(msg), msg);
  msg = '';
  try { parseGpx('<kml><Document/></kml>'); } catch (e) { msg = (e as Error).message; }
  check('No es un GPX: lo dice', /no parece un GPX/.test(msg), msg);
  msg = '';
  try { parseGpx(`<gpx><wpt lat="1" lon="2"><time>${iso(T0)}</time></wpt></gpx>`); } catch (e) { msg = (e as Error).message; }
  check('Solo waypoints: no hay ruta', /no tiene una ruta/.test(msg), msg);
}

/* ---------- sincronización con DVR reales ---------- */
async function frames(video: string, w: number, h: number, onFrame: (g: Uint8Array, t: number) => void) {
  const p = new Deno.Command('ffmpeg', { args: ['-v', 'quiet', '-i', video, '-vf', `fps=5,scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], stdout: 'piped' }).spawn();
  const FS = w * h;
  let buf = new Uint8Array(0), n = 0;
  for await (const chunk of p.stdout) {
    const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb;
    while (buf.length >= FS) { onFrame(buf.slice(0, FS), n / 5); n++; buf = buf.slice(FS); }
  }
  await p.status;
  return n / 5;
}
let rnd = 1;
const rand = () => (rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648;
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());

for (const video of Deno.args) {
  const name = video.split('/').pop();
  const reader = createOsdReader('analog');
  await frames(video, OSD_W, OSD_H, (g, t) => reader.push(g, t));
  const res = reader.finish();
  if (!res) { check(`${name}: tiene Plus Code en el OSD`, false); continue; }
  const pts = res.flights.flatMap((f: any) => f.points).sort((a: any, b: any) => a.t - b.t);
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t, PRE = 60;
  const at = (t: number) => { let j = 0; while (j < pts.length - 2 && pts[j + 1].t < t) j++; const a = pts[j], b = pts[j + 1] || a, u = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0; return [a.lat + (b.lat - a.lat) * u, a.lng + (b.lng - a.lng) * u]; };
  const ky = 110540, kx = 111320 * Math.cos(pts[0].lat * Math.PI / 180);
  const OFF = PRE - t0;   // tiempo del GPX = tiempo del vídeo + OFF
  const meter = videoMeter();
  const dur = await frames(video, GPX_TW, GPX_TH, (g, t) => meter.push(g, t));
  const errs: number[] = [];
  for (let seed = 1; seed <= 5; seed++) {
    rnd = seed * 7919;   // el mismo ruido en cada ejecución, sea cual sea el orden de los vídeos
    let xml = '<gpx version="1.1"><trk><trkseg>';
    for (let T = 0; T <= PRE + (t1 - t0) + 30; T++) {
      const [lat, lng] = at(Math.min(t1, Math.max(t0, T - OFF)));
      xml += `<trkpt lat="${(lat + gauss() * 2.5 / ky).toFixed(7)}" lon="${(lng + gauss() * 2.5 / kx).toFixed(7)}"><time>${iso(T0 + T * 1000)}</time></trkpt>`;
    }
    const s = syncGpx(parseGpx(xml + '</trkseg></trk></gpx>'), meter.curves(), dur);
    errs.push(s ? s.off - OFF : NaN);
  }
  const good = errs.filter(e => Math.abs(e) < 4).length, long = t1 - t0 >= 180;
  check(`${name}: sincroniza (${(t1 - t0).toFixed(0)} s de vuelo${long ? '' : ', corto: solo informativo'})`, !long || good >= 4,
    `${good}/5 a menos de 4 s · errores ${errs.map(e => (e >= 0 ? '+' : '') + e.toFixed(1)).join(' ')} s`);
}

console.log(failures ? `\n${failures} fallos` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
