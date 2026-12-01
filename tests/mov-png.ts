/* MOV transparente (js/mov-png.js): lo leen ffprobe y ffmpeg, con los fotogramas como Uint8Array o como Blob, y también
   en el formato de más de 4 GB (mdat de 64 bits y co64), forzado aquí con 30 fotogramas.

   deno run -A tests/mov-png.ts                      Requisitos: ffmpeg y ffprobe en el PATH. */
import { movPng } from '../js/mov-png.js';

const TMP = new URL('../tests/tmp/', import.meta.url).pathname;
let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}
async function out(cmd: string, args: string[]) {
  const r = await new Deno.Command(cmd, { args, stdout: 'piped', stderr: 'piped' }).output();
  return { ok: r.success, text: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr).trim() };
}

await Deno.mkdir(TMP + 'movpng', { recursive: true });
await out('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=30', '-frames:v', '30', '-pix_fmt', 'rgba', TMP + 'movpng/%03d.png']);
const pngs = Array.from({ length: 30 }, (_, i) => Deno.readFileSync(TMP + `movpng/${String(i + 1).padStart(3, '0')}.png`));

for (const [name, frames, force64] of [
  ['Uint8Array', pngs, false],
  ['Blob', pngs.map(p => new Blob([p], { type: 'image/png' })), false],
  ['más de 4 GB (forzado: mdat de 64 bits y co64)', pngs.map(p => new Blob([p], { type: 'image/png' })), true],
] as const) {
  const blob = movPng(frames as any, { width: 64, height: 48, fps: 30, force64 });
  const f = TMP + 'movpng/prueba.mov';
  await Deno.writeFile(f, new Uint8Array(await blob.arrayBuffer()));
  const p = await out('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames,pix_fmt:format=duration', '-of', 'compact', f]);
  const dec = await out('ffmpeg', ['-v', 'error', '-i', f, '-f', 'null', '-']);
  const ok = /codec_name=png/.test(p.text) && /width=64\|height=48/.test(p.text) && /nb_read_frames=30/.test(p.text) && /duration=1\.0/.test(p.text) && dec.ok && !dec.err;
  check(`MOV con ${name}: 30 PNG con alfa, 1 s, se decodifica`, ok, (p.text + ' ' + dec.err).slice(0, 200));
  if (force64) {
    const b = new Uint8Array(await blob.arrayBuffer()), s = new TextDecoder('latin1').decode(b);
    check('   con «co64» y mdat de 64 bits', s.includes('co64') && !s.includes('stco') && b[ 20 + 3] === 1, '');
  }
}
await Deno.remove(TMP + 'movpng', { recursive: true }).catch(() => {});
console.log(failures ? `\n${failures} fallos` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
