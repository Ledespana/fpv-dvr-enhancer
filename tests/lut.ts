/* Pruebas del lector de LUT .cube (js/lut.js), sin navegador.

   deno run -A tests/lut.ts

   1. LUT identidad 2×2×2 y 17³: los datos salen en el orden del .cube (R más rápido).
   2. Palabras clave y comentarios: TITLE, DOMAIN_MIN/MAX, líneas en blanco, «#».
   3. Errores claros: LUT 1D, sin LUT_3D_SIZE, incompleto.
   4. DOMAIN_MIN/MAX distinto de 0..1: la tabla se remuestrea (identidad en [0, 2] → mitad en [0, 1]). */
import { parseCube } from '../js/lut.js';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}
function identityCube(n: number, extra = '', scale = 1) {
  const lines = [`TITLE "identidad ${n}"`, `LUT_3D_SIZE ${n}`, extra];
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++)
    lines.push([r, g, b].map(v => (v / (n - 1) * scale).toFixed(6)).join(' '));
  return lines.join('\n');
}

{
  const { n, data, title } = parseCube(identityCube(2));
  check('Identidad 2³: tamaño y título', n === 2 && data.length === 24 && title === 'identidad 2', `${n} · ${title}`);
  check('Identidad 2³: orden R más rápido', data[3] === 1 && data[4] === 0 && data[5] === 0 && data[21] === 1 && data[22] === 1 && data[23] === 1);
}
{
  const { n, data } = parseCube('# comentario\n\n' + identityCube(17, 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1'));
  let maxErr = 0;
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const i = ((b * n + g) * n + r) * 3;
    maxErr = Math.max(maxErr, Math.abs(data[i] - r / 16), Math.abs(data[i + 1] - g / 16), Math.abs(data[i + 2] - b / 16));
  }
  check('Identidad 17³ con comentarios y DOMAIN 0..1', n === 17 && maxErr < 1e-5, `error máx. ${maxErr.toExponential(1)}`);
}
for (const [name, text, needle] of [
  ['LUT 1D', 'LUT_1D_SIZE 1024\n0 0 0', '1D'],
  ['Sin LUT_3D_SIZE', '0 0 0\n1 1 1', 'LUT_3D_SIZE'],
  ['Incompleto', 'LUT_3D_SIZE 2\n0 0 0\n1 0 0', 'incompleto'],
] as const) {
  let msg = '';
  try { parseCube(text); } catch (e) { msg = String((e as Error).message); }
  check(`Error claro: ${name}`, msg.includes(needle), msg);
}
{
  // identidad definida en [0, 2]: en [0, 1] equivale a tomar la mitad inferior de la tabla → salida = entrada
  const { n, data } = parseCube(identityCube(9, 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2', 2));
  let maxErr = 0;
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const i = ((b * n + g) * n + r) * 3;
    maxErr = Math.max(maxErr, Math.abs(data[i] - r / 8), Math.abs(data[i + 1] - g / 8), Math.abs(data[i + 2] - b / 8));
  }
  check('DOMAIN 0..2 remuestreado a 0..1', maxErr < 1e-5, `error máx. ${maxErr.toExponential(1)}`);
}

console.log(failures ? `\n${failures} fallo(s)` : '\nTodo bien');
Deno.exit(failures ? 1 : 0);
