/* Pruebas del lector de AVI (js/avi.js), sin navegador.

   deno run -A tests/avi.ts

   1. Estructura: un AVI MJPEG hecho con ffmpeg (720×480, 30 fps, audio PCM 8 kHz) se lee por el índice idx1.
   2. Como los DVR reales (PICTnnnn.AVI de Fat Shark HDO y del módulo analógico de DJI Goggles 2): cada bloque alineado a 512 bytes con relleno basura sin
      declarar entre medias → el índice sigue sirviendo y, sin índice (grabación cortada), recorriendo.
   3. Tablas de Huffman: un JPEG sin DHT (como guardan algunos DVR) con las tablas estándar añadidas decodifica
      igual que el original.
   4. Si existe ~/Downloads/PICT0013.AVI (archivo real de la comunidad), cuenta sus fotogramas y bloques de audio.

   Requisitos: ffmpeg en el PATH. */
import { __avi } from '../js/avi.js';
const { readHeader, chunksFromIdx1, chunksByScan, withHuffman, Reader, Resampler } = __avi as any;

const ROOT = new URL('..', import.meta.url).pathname;
const TMP = ROOT + 'tests/tmp/';
let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}
async function run(cmd: string, args: string[]) {
  const out = await new Deno.Command(cmd, { args, stdout: 'piped', stderr: 'piped' }).output();
  if (!out.success) throw new Error(`${cmd} falló: ${new TextDecoder().decode(out.stderr).slice(-400)}`);
  return out.stdout;
}
const fileOf = async (path: string) => new File([await Deno.readFile(path)], path.split('/').pop()!);
const fcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const w32 = (v: number) => new Uint8Array([v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255]);

async function analyse(file: File) {
  const r = new Reader(file), info = await readHeader(r, file.size);
  const byIdx = info.idx1 ? await chunksFromIdx1(r, info, file.size) : null;
  const byScan = await chunksByScan(r, info, file.size);
  const count = (cs: any[] | null, suf: string) => cs ? cs.filter(c => c.id.endsWith(suf)).length : -1;
  return { info, byIdx, byScan, v: count(byIdx, 'dc'), a: count(byIdx, 'wb'), vs: count(byScan, 'dc'), as: count(byScan, 'wb') };
}

await Deno.mkdir(TMP, { recursive: true });

/* ---------- 1. AVI MJPEG normal ---------- */
const plain = TMP + 'avi-plain.avi';
await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=720x480:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=440:r=8000:d=3',
  '-c:v', 'mjpeg', '-q:v', '6', '-pix_fmt', 'yuvj420p', '-c:a', 'pcm_s16le', '-ac', '1', plain]);
{
  const f = await fileOf(plain), x = await analyse(f);
  const vs = x.info.streams.find((s: any) => s.type === 'vids'), as = x.info.streams.find((s: any) => s.type === 'auds');
  check('AVI normal: cabecera', vs?.handler === 'MJPG' && vs.width === 720 && vs.height === 480 && Math.abs(vs.rate / vs.scale - 30) < 0.01, `${vs?.handler} ${vs?.width}×${vs?.height} ${(vs?.rate / vs?.scale).toFixed(2)} fps`);
  check('AVI normal: audio PCM 8 kHz', as?.format === 1 && as.bits === 16 && as.sampleRate === 8000 && as.channels === 1);
  check('AVI normal: 90 fotogramas por el índice', x.v === 90, `${x.v}`);
  check('AVI normal: el recorrido encuentra lo mismo', x.vs === x.v && x.as === x.a, `vídeo ${x.vs}/${x.v}, audio ${x.as}/${x.a}`);
}

/* ---------- 2. Como esos DVR reales: bloques alineados a 512 con relleno basura ---------- */
async function dvrLike(src: string, dst: string, withIndex: boolean) {
  const d = await Deno.readFile(src);
  // localizar hdrl, movi e idx1 de la RIFF principal
  let p = 12, hdrl: Uint8Array | null = null, movi: [number, number] | null = null;
  while (p + 8 <= d.length) {
    const id = fcc(d, p), sz = u32(d, p + 4);
    if (id === 'LIST' && fcc(d, p + 8) === 'hdrl') hdrl = d.slice(p, p + 8 + sz);
    if (id === 'LIST' && fcc(d, p + 8) === 'movi') movi = [p + 12, p + 8 + sz];
    p += 8 + sz + (sz & 1);
  }
  const chunks: { id: string; data: Uint8Array }[] = [];
  for (let q = movi![0]; q + 8 <= movi![1];) { const id = fcc(d, q), sz = u32(d, q + 4); chunks.push({ id, data: d.slice(q + 8, q + 8 + sz) }); q += 8 + sz + (sz & 1); }
  // nuevo archivo: RIFF + hdrl + LIST movi con cada bloque en múltiplo de 512 y basura (0x66) entre medias
  const parts: Uint8Array[] = [], idx: Uint8Array[] = [];
  let pos = 12 + hdrl!.length;
  const pushPad = (n: number) => { if (n > 0) { parts.push(new Uint8Array(n).fill(0x66)); pos += n; } };
  const moviHdrAt = pos; parts.push(new Uint8Array(12)); pos += 12;            // se rellena al final
  const moviFourcc = moviHdrAt + 8;
  for (const c of chunks) {
    pushPad((512 - (pos % 512)) % 512);
    const hdr = new Uint8Array(8); hdr.set(new TextEncoder().encode(c.id)); hdr.set(w32(c.data.length), 4);
    idx.push(new Uint8Array([...new TextEncoder().encode(c.id), ...w32(0x10), ...w32(pos - moviFourcc), ...w32(c.data.length)]));
    parts.push(hdr, c.data); pos += 8 + c.data.length;
  }
  const moviEnd = pos;
  if ((moviEnd - moviHdrAt - 8) & 1) pushPad(1);                                  // relleno de RIFF tras tamaño impar
  const moviHdr = new Uint8Array(12); moviHdr.set(new TextEncoder().encode('LIST')); moviHdr.set(w32(moviEnd - moviHdrAt - 8), 4); moviHdr.set(new TextEncoder().encode('movi'), 8);
  parts[0] = moviHdr;
  if (withIndex) {
    const body = new Uint8Array(idx.length * 16); idx.forEach((e, i) => body.set(e, i * 16));
    const h = new Uint8Array(8); h.set(new TextEncoder().encode('idx1')); h.set(w32(body.length), 4);
    parts.push(h, body); pos += 8 + body.length;
  }
  const riff = new Uint8Array(12); riff.set(new TextEncoder().encode('RIFF')); riff.set(w32(pos - 8), 4); riff.set(new TextEncoder().encode('AVI '), 8);
  const out = new Uint8Array(pos); let o = 0;
  for (const b of [riff, hdrl!, ...parts]) { out.set(b, o); o += b.length; }
  await Deno.writeFile(dst, out);
  return chunks.filter(c => c.id.endsWith('dc')).length;
}
for (const withIndex of [true, false]) {
  const dst = TMP + `avi-dvr512-${withIndex ? 'idx' : 'noidx'}.avi`;
  const frames = await dvrLike(plain, dst, withIndex);
  const x = await analyse(await fileOf(dst));
  if (withIndex) check('Alineado a 512 con índice: por el índice', x.v === frames, `${x.v}/${frames}`);
  check(`Alineado a 512 ${withIndex ? 'con' : 'sin'} índice: recorriendo`, x.vs === frames && x.as > 0, `vídeo ${x.vs}/${frames}, audio ${x.as}`);
  // los datos que apunta cada bloque son JPEG completos
  const r = new Reader(await fileOf(dst)), cs = (withIndex ? x.byIdx : x.byScan) as any[];
  let jpegOk = 0;
  for (const c of cs.filter(c => c.id.endsWith('dc'))) { const b = await r.bytes(c.pos, c.size); if (b[0] === 0xFF && b[1] === 0xD8 && b[c.size - 2] === 0xFF && b[c.size - 1] === 0xD9) jpegOk++; }
  check(`Alineado a 512 ${withIndex ? 'con' : 'sin'} índice: JPEG completos`, jpegOk === frames, `${jpegOk}/${frames}`);
}

/* ---------- 3. Tablas de Huffman ---------- */
{
  const jpg = TMP + 'avi-frame.jpg', noDht = TMP + 'avi-frame-nodht.jpg', fixed = TMP + 'avi-frame-fixed.jpg';
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=1:d=1', '-frames:v', '1', '-c:v', 'mjpeg', '-huffman', 'default', '-pix_fmt', 'yuvj422p', jpg]);
  const j = await Deno.readFile(jpg);
  // quitar los segmentos DHT (FFC4)
  const keep: number[] = [j[0], j[1]];
  let i = 2;
  while (i + 4 <= j.length) {
    const m = j[i + 1], L = (j[i + 2] << 8) | j[i + 3];
    if (m === 0xDA) { keep.push(...j.subarray(i)); break; }
    if (m !== 0xC4) keep.push(...j.subarray(i, i + 2 + L));
    i += 2 + L;
  }
  const stripped = new Uint8Array(keep);
  await Deno.writeFile(noDht, stripped);
  const repaired = withHuffman(stripped);
  await Deno.writeFile(fixed, repaired);
  const raw = async (p: string) => await run('ffmpeg', ['-v', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const a = await raw(jpg), b = await raw(fixed);
  check('JPEG sin DHT: se añaden las tablas', repaired.length === stripped.length + 420 && withHuffman(j) === j, `${stripped.length} → ${repaired.length} bytes`);
  check('JPEG sin DHT: decodifica igual que el original', a.length === b.length && a.every((v, k) => v === b[k]), `${a.length} bytes`);
}

/* ---------- remuestreo continuo ---------- */
{
  const rs = new Resampler(8000, 48000, 1), sig = new Float32Array(8000).map((_, k) => Math.sin(2 * Math.PI * 440 * k / 8000));
  const outs = [sig.subarray(0, 3000), sig.subarray(3000, 5501), sig.subarray(5501)].map(p => rs.process([p])[0]);
  const total = outs.reduce((n, o) => n + o.length, 0);
  const nan = outs.some(o => o.some(v => !Number.isFinite(v)));
  check('Remuestreo 8 → 48 kHz por bloques', Math.abs(total - 48000) <= 6 && !nan, `${total} muestras`);
}

/* ---------- 4. Archivo real (si está) ---------- */
const real = Deno.env.get('HOME') + '/Downloads/PICT0013.AVI';
try {
  await Deno.stat(real);
  const x = await analyse(await fileOf(real));
  const vs = x.info.streams.find((s: any) => s.type === 'vids');
  check('Real PICT0013: cabecera', vs?.handler === 'MJPG' && vs.width === 640 && vs.height === 480, `${(vs.rate / vs.scale).toFixed(2)} fps`);
  check('Real PICT0013: índice (2475 fotogramas, 41 de audio)', x.v === 2475 && x.a === 41, `${x.v} / ${x.a}`);
  check('Real PICT0013: recorriendo, lo mismo', x.vs === 2475 && x.as === 41, `${x.vs} / ${x.as}`);
} catch { console.log('· (sin ~/Downloads/PICT0013.AVI: se omite la prueba con el archivo real)'); }

console.log(failures ? `\n${failures} fallo(s)` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
