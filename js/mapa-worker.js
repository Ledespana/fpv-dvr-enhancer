/* Worker del lector de la posición GPS del OSD (módulo). Recibe fotogramas completos en gris y prueba a la vez
   los formatos de Betaflight: Plus Code (OSD analógico, mapa-osd.js) y coordenadas decimales LAT/LON (OSD HD de
   las gafas digitales, mapa-dec.js). En cuanto uno encuentra su sitio en el OSD, solo sigue ese. */
import { createOsdReader, OSD_W, OSD_H } from './mapa-osd.js';
import { createDecReader } from './mapa-dec.js';

let readers = null, chosen = null, located = false, noGpsS = Infinity;

/** Zona útil (crop) del fotograma reescalada a 640×480 para el lector analógico (como hacía el hilo principal). */
function toAnalog(g, w, h, c) {
  const fw = c.w, fh = c.h, out = new Uint8Array(OSD_W * OSD_H);
  if (fw === OSD_W && fh === OSD_H) { for (let y = 0; y < OSD_H; y++) out.set(g.subarray((c.y + y) * w + c.x, (c.y + y) * w + c.x + OSD_W), y * OSD_W); return out; }
  const sx = fw / OSD_W, sy = fh / OSD_H;
  for (let y = 0; y < OSD_H; y++) {
    const yy = (y + 0.5) * sy - 0.5, y0 = Math.max(0, Math.min(fh - 2, Math.floor(yy))), fy = Math.min(1, Math.max(0, yy - y0));
    for (let x = 0; x < OSD_W; x++) {
      const xx = (x + 0.5) * sx - 0.5, x0 = Math.max(0, Math.min(fw - 2, Math.floor(xx))), fx = Math.min(1, Math.max(0, xx - x0)), p = (c.y + y0) * w + c.x + x0;
      out[y * OSD_W + x] = (g[p] * (1 - fx) + g[p + 1] * fx) * (1 - fy) + (g[p + w] * (1 - fx) + g[p + w + 1] * fx) * fy;
    }
  }
  return out;
}

self.onmessage = e => {
  const m = e.data;
  try {
    if (m.type === 'start') {
      readers = { olc: createOsdReader('analog'), dec: createDecReader('hd') };
      chosen = null; located = false; noGpsS = m.noGpsS ?? Infinity;
    } else if (m.type === 'frame' && readers) {
      const g = new Uint8Array(m.g), { w, h, t } = m, c = m.crop || { x: 0, y: 0, w, h };
      // sin posición en el OSD en los primeros segundos de vídeo: no hay GPS. Lo decide el worker con los fotogramas
      // que de verdad ha leído (el hilo principal decodifica más deprisa y no sabe por dónde va la lectura)
      if (!chosen && t > noGpsS) { readers = null; self.postMessage({ type: 'none' }); return; }
      if (!chosen || chosen === 'olc') readers.olc.push(toAnalog(g, w, h, c), t);
      if (!chosen || chosen === 'dec') readers.dec.push(g, w, h, t);
      if (!chosen) chosen = readers.olc.located ? 'olc' : readers.dec.located ? 'dec' : null;
      if (!located && chosen) { located = true; self.postMessage({ type: 'located', format: chosen }); }
    } else if (m.type === 'finish') {
      let res = null;
      if (readers) res = chosen ? readers[chosen].finish() : null;
      readers = null;
      self.postMessage({ type: 'done', res });
    }
  } catch (err) { self.postMessage({ type: 'error', error: String(err && err.message || err) }); }
};
