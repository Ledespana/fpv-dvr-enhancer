/* LUT 3D de color en formato .cube (Adobe/Resolve), para el modo Digital: p. ej. el LUT oficial de DJI para pasar
   D-Log M a Rec.709. Sin DOM (se prueba con Deno).

   parseCube(texto) → { n, data: Float32Array(n³·3), title } o lanza un Error con un mensaje para el usuario.
   Orden de los datos: R varía más rápido, luego G, luego B (el del .cube y el de texImage3D). */

function parseCube(text) {
  let n = 0, title = '';
  let min = [0, 0, 0], max = [1, 1, 1];
  const vals = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const up = line.toUpperCase();
    if (up.startsWith('TITLE')) { title = line.replace(/^TITLE\s*/i, '').replace(/^"|"$/g, ''); continue; }
    if (up.startsWith('LUT_1D_SIZE')) throw new Error('Es un LUT 1D: hace falta un LUT 3D (.cube con LUT_3D_SIZE).');
    if (up.startsWith('LUT_3D_SIZE')) { n = parseInt(line.split(/\s+/)[1], 10); continue; }
    if (up.startsWith('DOMAIN_MIN')) { min = line.split(/\s+/).slice(1, 4).map(Number); continue; }
    if (up.startsWith('DOMAIN_MAX')) { max = line.split(/\s+/).slice(1, 4).map(Number); continue; }
    if (/^[A-Z_]/.test(up)) continue;   // otras palabras clave (LUT_3D_INPUT_RANGE…)
    const p = line.split(/\s+/);
    if (p.length < 3) continue;
    vals.push(+p[0], +p[1], +p[2]);
  }
  if (!(n >= 2 && n <= 129)) throw new Error('No parece un LUT 3D (.cube): falta LUT_3D_SIZE.');
  if (vals.length !== n * n * n * 3) throw new Error(`El LUT está incompleto: ${vals.length / 3} de ${n * n * n} valores.`);
  if (vals.some(v => !Number.isFinite(v))) throw new Error('El LUT tiene valores no numéricos.');
  // DOMAIN_MIN/MAX: rango de la entrada. Si no es 0..1, la tabla se remuestrea a 0..1 (casi nunca hace falta).
  const data = Float32Array.from(vals);
  const plain = min.every(v => v === 0) && max.every(v => v === 1);
  return { n, title, data: plain ? data : resampleDomain(data, n, min, max) };
}

/** Remuestrea una tabla definida en [min, max] a una definida en [0, 1] (trilineal; fuera del dominio, el borde). */
function resampleDomain(src, n, min, max) {
  const out = new Float32Array(n * n * n * 3);
  const at = (i, j, k, c) => src[((k * n + j) * n + i) * 3 + c];
  const coord = (t, a) => Math.min(n - 1, Math.max(0, (t - min[a]) / (max[a] - min[a]) * (n - 1)));
  for (let k = 0; k < n; k++) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = coord(i / (n - 1), 0), y = coord(j / (n - 1), 1), z = coord(k / (n - 1), 2);
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
    const x1 = Math.min(n - 1, x0 + 1), y1 = Math.min(n - 1, y0 + 1), z1 = Math.min(n - 1, z0 + 1);
    const fx = x - x0, fy = y - y0, fz = z - z0;
    for (let c = 0; c < 3; c++) {
      const v = (1 - fz) * ((1 - fy) * ((1 - fx) * at(x0, y0, z0, c) + fx * at(x1, y0, z0, c)) + fy * ((1 - fx) * at(x0, y1, z0, c) + fx * at(x1, y1, z0, c)))
              + fz * ((1 - fy) * ((1 - fx) * at(x0, y0, z1, c) + fx * at(x1, y0, z1, c)) + fy * ((1 - fx) * at(x0, y1, z1, c) + fx * at(x1, y1, z1, c)));
      out[((k * n + j) * n + i) * 3 + c] = v;
    }
  }
  return out;
}

export { parseCube };
