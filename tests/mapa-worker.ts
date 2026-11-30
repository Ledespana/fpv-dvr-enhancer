// Prueba del worker del mapa con fotogramas como los manda la web (gris completo; > 1280 px, a la mitad; zona útil):
//   deno run -A tests/mapa-worker.ts VIDEO [esperado: olc|dec|none] [segundos]
// Comprueba que el worker elige el formato correcto (Plus Code o LAT/LON) y devuelve una ruta, o ninguna.
// DUMPJSON=ruta.json guarda la ruta que devuelve (para compararla con el lector de la app de iOS).
const [video, expect = '', dur = ''] = Deno.args;
const probe = JSON.parse(new TextDecoder().decode((await new Deno.Command('ffprobe', { args: ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', video], stdout: 'piped' }).output()).stdout)).streams[0];
const k = probe.width > 1280 ? 2 : 1, W = Math.floor(probe.width / k / 2) * 2, H = Math.floor(probe.height / k / 2) * 2, FS = W * H;
const worker = new Worker(new URL('../js/mapa-worker.js', import.meta.url), { type: 'module' });
const done = new Promise<any>((res, rej) => { worker.onmessage = e => { if (e.data.type === 'located') console.log('   localizado:', e.data.format); if (e.data.type === 'done') res(e.data.res); if (e.data.type === 'error') rej(new Error(e.data.error)); }; });
worker.postMessage({ type: 'start' });
const t0 = performance.now();
const p = new Deno.Command('ffmpeg', { args: ['-v', 'error', ...(dur ? ['-t', dur] : []), '-i', video, '-vf', `fps=5,scale=${W}:${H}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], stdout: 'piped' }).spawn();
let buf = new Uint8Array(0), n = 0;
for await (const chunk of p.stdout) {
  const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb;
  while (buf.length >= FS) { const g = buf.slice(0, FS); worker.postMessage({ type: 'frame', g: g.buffer, w: W, h: H, crop: { x: 0, y: 0, w: W, h: H }, t: n / 5 }, [g.buffer]); n++; buf = buf.slice(FS); }
}
worker.postMessage({ type: 'finish' });
const res = await done; worker.terminate();
if (Deno.env.get('DUMPJSON') && res) Deno.writeTextFileSync(Deno.env.get('DUMPJSON')!, JSON.stringify(res));
const got = res ? res.format : 'none', pts = res ? res.flights.reduce((s: number, f: any) => s + f.points.length, 0) : 0;
console.log(`${expect && got !== expect ? '✗' : '✓'} ${video.split('/').pop()}: ${got}, ${pts} puntos de ${n} fotogramas (${W}×${H}), ${((performance.now() - t0) / 1000).toFixed(0)} s`);
Deno.exit(expect && got !== expect ? 1 : 0);
