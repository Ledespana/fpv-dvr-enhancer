/* Plantilla del símbolo ALT de la fuente HD del OSD (gafas DJI) a partir de fotogramas de un DVR con la altitud.
   deno run -A tests/estudio/alt-template.ts COL FILA fotograma1.gray fotograma2.gray …   (1920×1080 en gris)
   COL, FILA: celda del símbolo ALT en el lienzo 53×20 (relativa a la rejilla que da LAT/LON). Promedia la celda
   remuestreada como las demás plantillas (18×27) y escribe el int8 en base64 y una vista previa en PGM. */
import { debugReadDec } from '../../js/mapa-dec.js';

const [col, row, ...files] = Deno.args;
const W = 1920, H = 1080, NX = 18, NY = 27;
function patch(g: Uint8Array, gw: number, gh: number, x0: number, y0: number, cw: number, ch: number, nx: number, ny: number, out: Float32Array) {
  const sx = cw / nx, sy = ch / ny;
  let m = 0, k = 0;
  for (let j = 0; j < ny; j++) {
    const y = y0 + (j + 0.5) * sy - 0.5, yi = Math.max(0, Math.min(gh - 2, Math.floor(y))), fy = Math.min(1, Math.max(0, y - yi));
    for (let i = 0; i < nx; i++, k++) {
      const x = x0 + (i + 0.5) * sx - 0.5, xi = Math.max(0, Math.min(gw - 2, Math.floor(x))), fx = Math.min(1, Math.max(0, x - xi)), p = yi * gw + xi;
      const v = (g[p] * (1 - fx) + g[p + 1] * fx) * (1 - fy) + (g[p + gw] * (1 - fx) + g[p + gw + 1] * fx) * fy;
      out[k] = v; m += v;
    }
  }
  m /= k;
  let n = 0;
  for (let i = 0; i < k; i++) { out[i] -= m; n += out[i] * out[i]; }
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < k; i++) out[i] /= n;
}
const acc = new Float32Array(NX * NY), tmp = new Float32Array(NX * NY);
let used = 0;
for (const f of files) {
  const g = await Deno.readFile(f), r = debugReadDec(g, W, H);
  if (!r) { console.log('sin LAT/LON:', f); continue; }
  const { lat, pw, ch } = r.loc;
  // rejilla: LAT en la columna round((lat.x - x0) / pw); la celda pedida, relativa a ella
  const x0 = lat.x - Math.round(lat.x / pw) * pw, y0 = lat.y - Math.round(lat.y / ch) * ch;
  patch(g, W, H, x0 + +col * pw, y0 + +row * ch, pw, ch, NX, NY, tmp);
  for (let i = 0; i < acc.length; i++) acc[i] += tmp[i];
  used++;
}
let mx = 0;
for (let i = 0; i < acc.length; i++) { acc[i] /= used; mx = Math.max(mx, Math.abs(acc[i])); }
const bytes = new Uint8Array(acc.length);
for (let i = 0; i < acc.length; i++) { const v = Math.round(acc[i] / mx * 127); bytes[i] = v < 0 ? v + 256 : v; }
let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
console.log(`fotogramas: ${used}`);
console.log('B64', btoa(bin));
// vista previa ×8 (PGM)
const S = 8, pgm = new Uint8Array(NX * S * NY * S);
for (let y = 0; y < NY * S; y++) for (let x = 0; x < NX * S; x++) pgm[y * NX * S + x] = Math.round(128 + acc[Math.floor(y / S) * NX + Math.floor(x / S)] / mx * 127);
await Deno.writeFile('tests/tmp/alt-template.pgm', new Uint8Array([...new TextEncoder().encode(`P5 ${NX * S} ${NY * S} 255\n`), ...pgm]));
