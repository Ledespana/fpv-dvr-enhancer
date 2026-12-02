/* Worker del lector de la posición GPS del OSD (módulo). Recibe fotogramas completos en gris y prueba a la vez
   los formatos: Plus Code de Betaflight (OSD analógico, mapa-osd.js), coordenadas decimales LAT/LON del OSD HD de las
   gafas digitales (Betaflight y ArduPilot, mapa-dec.js) y LAT/LON del OSD analógico de INAV (mapa-dec.js, 'analog', con
   el fotograma reescalado a 640×480 como el Plus Code). En cuanto uno encuentra su sitio en el OSD, solo sigue ese. */
import { createOsdReader, OSD_W, OSD_H } from './mapa-osd.js';
import { createDecReader } from './mapa-dec.js';

let readers = null, chosen = null, located = false, noGpsS = Infinity, done = 0;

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
      readers = { olc: createOsdReader('analog'), dec: createDecReader('hd'), inav: createDecReader('analog') };
      chosen = null; located = false; noGpsS = m.noGpsS ?? Infinity; done = 0;
    } else if (m.type === 'frame' && readers) {
      const g = new Uint8Array(m.g), { w, h, t } = m, c = m.crop || { x: 0, y: 0, w, h };
      // sin posición en el OSD en los primeros segundos de vídeo: no hay GPS. Lo decide el worker con los fotogramas
      // que de verdad ha leído (el hilo principal decodifica más deprisa y no sabe por dónde va la lectura)
      if (!chosen && t > noGpsS) { readers = null; self.postMessage({ type: 'none' }); return; }
      const a = !chosen || chosen === 'olc' || chosen === 'inav' ? toAnalog(g, w, h, c) : null;
      if (!chosen || chosen === 'olc') readers.olc.push(a, t);
      // si un lector ya ha visto su firma una vez (falta confirmarla), el otro de coordenadas decimales solo mira uno de cada
      // cuatro fotogramas: con DJI + ArduPilot, el de INAV retrasaba el aviso de «encontrada» y la app bajaba antes a 1 fps
      const dh = readers.dec.hinted, ih = readers.inav.hinted, every4 = done % 4 === 0;
      if (!chosen ? !ih || dh || every4 : chosen === 'dec') readers.dec.push(g, w, h, t);
      if (!chosen ? !dh || ih || every4 : chosen === 'inav') readers.inav.push(a, OSD_W, OSD_H, t);
      if (!chosen) chosen = readers.olc.located ? 'olc' : readers.dec.located ? 'dec' : readers.inav.located ? 'inav' : null;
      if (!located && chosen) { located = true; self.postMessage({ type: 'located', format: chosen }); }
      // por dónde va la lectura (el hilo principal decodifica más deprisa): para frenar cuando el lector, y no el
      // vídeo, lleve un rato sin posición (mapa.js)
      if (++done % 10 === 0 && !located) self.postMessage({ type: 'progress', t, n: done, hint: readers.olc.hinted || readers.dec.hinted || readers.inav.hinted });
    } else if (m.type === 'finish') {
      let res = null;
      if (readers) res = chosen ? readers[chosen].finish() : null;
      readers = null;
      self.postMessage({ type: 'done', res });
    }
  } catch (err) { self.postMessage({ type: 'error', error: String(err && err.message || err) }); }
};
