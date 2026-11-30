/* ==========================================================================
   .avi (MJPEG + audio PCM), el formato de las gafas y DVR baratos (Eachine EV800D, BetaFPV VR03/VR04,
   Emax Transporter 2, Fat Shark antiguas, monitores con DVR…; ver docs/formatos-dvr.md) → MP4 H.264.
   Cada fotograma es un JPEG: lo decodifica el navegador y se recodifica con VideoEncoder; el audio PCM
   (u 8 bits, A-law, µ-law) se pasa a 48 kHz y a AAC. A partir de ahí la app trabaja igual que con un MP4.

   Rarezas de DVR reales (PICTnnnn.AVI de unas Fat Shark HDO y de unas DJI Goggles 2 con módulo analógico, 22/11): cada bloque empieza en un múltiplo de 512 bytes
   y entre medias hay relleno sin declarar, así que leer el archivo seguido falla: se usa el índice idx1, y
   si no lo hay (gafas apagadas a mitad de grabación) se recorre buscando el siguiente bloque válido. La
   cabecera guarda la velocidad media real (24,7 o 29,9 fps según el archivo), no una fija.
   ========================================================================== */
import { BlobSink, aacEncodes, fixAacMeta } from './salida.js';
import { avcOutput, checkEncoder, encoderError, pickH264, reasonOf } from './h264.js';

const MUXER_URL = new URL('./vendor/mp4-muxer.js', import.meta.url).href;   // mp4-muxer 5.2.2, incluido (sin depender de la CDN)
const BLOCK = 8 * 1024 * 1024;    // lectura por bloques grandes
const OUT_RATE = 48000;           // AAC a 48 kHz (los codificadores del sistema no siempre aceptan 8 kHz)
const NO_SOUND = 'Este navegador no puede convertir el sonido del AVI: se abre sin sonido.';

const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const DATA_ID = /^(\d\d)(dc|db|wb)$/;      // 00dc = vídeo comprimido, 00db = sin comprimir, 01wb = audio

function isAviName(name) { return /\.avi$/i.test(name || ''); }
/** ¿Parece AVI? («RIFF» … «AVI ») */
async function looksLikeAvi(file) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  return b.length === 12 && fourcc(b, 0) === 'RIFF' && fourcc(b, 8) === 'AVI ';
}

/** Lectura con caché de un bloque grande (muchos trozos pequeños seguidos). */
class Reader {
  constructor(file) { this.file = file; this.pos = 0; this.buf = new Uint8Array(0); }
  async bytes(pos, len) {
    if (pos < 0 || pos >= this.file.size || len <= 0) return new Uint8Array(0);
    if (pos >= this.pos && pos + len <= this.pos + this.buf.length) return this.buf.subarray(pos - this.pos, pos - this.pos + len);
    const end = Math.min(this.file.size, pos + Math.max(len, BLOCK));
    this.buf = new Uint8Array(await this.file.slice(pos, end).arrayBuffer()); this.pos = pos;
    return this.buf.subarray(0, Math.min(len, this.buf.length));
  }
  async copy(pos, len) { return (await this.bytes(pos, len)).slice(); }
}

/* ---------- cabecera: avih, flujos (strl), listas movi e índice idx1 (también AVI 2.0 / OpenDML) ---------- */
function parseStrl(s) {
  const st = {};
  for (let j = 0; j + 8 <= s.length;) {
    const id = fourcc(s, j), sz = u32(s, j + 4), d = s.subarray(j + 8, j + 8 + sz);
    if (id === 'strh' && d.length >= 36) {
      st.type = fourcc(d, 0); st.handler = fourcc(d, 4); st.scale = u32(d, 20); st.rate = u32(d, 24); st.length = u32(d, 32);
    } else if (id === 'strf' && st.type === 'vids' && d.length >= 20) {
      st.width = u32(d, 4); st.height = Math.abs(u32(d, 8) | 0); st.compression = fourcc(d, 16);
    } else if (id === 'strf' && st.type === 'auds' && d.length >= 16) {
      st.format = u16(d, 0); st.channels = u16(d, 2); st.sampleRate = u32(d, 4); st.blockAlign = u16(d, 12); st.bits = u16(d, 14);
    }
    j += 8 + sz + (sz & 1);
  }
  return st;
}
function parseHdrl(h, info) {
  for (let i = 0; i + 8 <= h.length;) {
    const id = fourcc(h, i), sz = u32(h, i + 4);
    if (id === 'avih' && sz >= 40) { info.usPerFrame = u32(h, i + 8); info.width = u32(h, i + 40); info.height = u32(h, i + 44); }
    if (id === 'LIST' && fourcc(h, i + 8) === 'strl') info.streams.push(parseStrl(h.subarray(i + 12, i + 8 + sz)));
    i += 8 + sz + (sz & 1);
  }
}
/** Siguiente bloque tras uno de tamaño impar: lo normal es un byte de relleno, pero hay archivos que no lo ponen. */
async function nextChunk(r, end, odd) {
  if (!odd) return end;
  const b = await r.bytes(end + 1, 4);
  return b.length === 4 && /^[\x20-\x7e]{4}$/.test(fourcc(b, 0)) ? end + 1 : end;
}
async function readHeader(r, size) {
  const info = { streams: [], movi: [], idx1: null };
  for (let o = 0; o + 12 <= size;) {
    const h = await r.bytes(o, 12);
    if (h.length < 12 || fourcc(h, 0) !== 'RIFF') break;
    const sz = u32(h, 4), end = Math.min(size, o + 8 + sz);         // tamaños mayores que el archivo: grabación cortada
    for (let p = o + 12; p + 8 <= end;) {
      const c = await r.bytes(p, 12), id = fourcc(c, 0), cs = u32(c, 4);
      if (id === 'LIST' && fourcc(c, 8) === 'hdrl') parseHdrl(await r.copy(p + 12, Math.min(cs, size - p - 12) - 4), info);
      else if (id === 'LIST' && fourcc(c, 8) === 'movi') info.movi.push({ start: p + 8, end: Math.min(size, p + 8 + cs) });   // start = fourcc «movi»
      else if (id === 'idx1') info.idx1 = { pos: p + 8, size: Math.min(cs, size - p - 8) };
      if (!/^[\x20-\x7e]{4}$/.test(id)) break;                       // basura: se deja de leer esta RIFF
      p = await nextChunk(r, p + 8 + cs, cs & 1);
    }
    o += 8 + sz + (sz & 1);
  }
  return info;
}

/* ---------- lista de bloques de datos: por el índice o recorriendo ---------- */
async function chunksFromIdx1(r, info, size) {
  const raw = await r.copy(info.idx1.pos, info.idx1.size), n = Math.floor(raw.length / 16);
  if (!n || !info.movi.length) return null;
  // Los desplazamientos del índice son relativos al fourcc «movi» (lo normal) o absolutos: se prueba el primero
  let k0 = 0; while (k0 < n && !DATA_ID.test(fourcc(raw, k0 * 16))) k0++;
  if (k0 >= n) return null;
  const firstId = fourcc(raw, k0 * 16), firstOff = u32(raw, k0 * 16 + 8);
  let base = null;
  for (const b of [info.movi[0].start, 0]) {
    const hd = await r.bytes(b + firstOff, 4);
    if (hd.length === 4 && fourcc(hd, 0) === firstId) { base = b; break; }
  }
  if (base === null) return null;
  const out = [];
  for (let k = 0; k < n; k++) {
    const id = fourcc(raw, k * 16);
    if (!DATA_ID.test(id)) continue;                                  // LIST «rec » y otros
    const pos = base + u32(raw, k * 16 + 8) + 8, sz = u32(raw, k * 16 + 12);
    if (pos + sz > size) break;                                       // final cortado
    out.push({ id, pos, size: sz });
  }
  return out;
}
const plausibleAt = (b, i, maxSize) => i + 8 <= b.length && DATA_ID.test(fourcc(b, i)) && u32(b, i + 4) <= maxSize;
async function chunksByScan(r, info, size) {
  const out = [], MAX = 16 * 1024 * 1024;
  let vSum = 0, vN = 0, vId = null;                                   // tamaño medio de los fotogramas (para los huecos)
  for (const m of info.movi) {
    const end = Math.min(size, m.end);
    for (let p = m.start + 4; p + 8 <= end;) {
      const h = await r.bytes(p, 12), id = fourcc(h, 0), sz = u32(h, 4);
      if (id === 'LIST') { p += 12; continue; }                       // LIST «rec »: sus bloques van dentro
      const known = DATA_ID.test(id), skip = id === 'JUNK' || /^ix\d\d$/.test(id);
      if ((known || skip) && sz <= MAX && p + 8 + sz <= size) {
        if (known) {
          out.push({ id, pos: p + 8, size: sz });
          if (!id.endsWith('wb') && sz) { vSum += sz; vN++; vId = id; }
        }
        p += 8 + sz + (sz & 1); continue;
      }
      // Relleno sin declarar o bloque dañado: el siguiente bloque válido (primero en múltiplos de 512)
      const win = await r.copy(p + 1, Math.min(1 << 20, end - p - 1));
      let next = -1;
      for (let q = (512 - ((p + 1) % 512)) % 512; q < win.length; q += 512) if (plausibleAt(win, q, MAX)) { next = q; break; }
      if (next < 0) for (let q = 0; q < win.length; q++) if (plausibleAt(win, q, MAX)) { next = q; break; }
      if (next < 0) break;
      // Una zona dañada (p. ej. la cabecera de un fotograma machacada al escribir la tarjeta) se come fotogramas:
      // se estiman por su tamaño y se marcan vacíos (se repite el anterior), para no desfasar el audio
      const skipped = next + 1, avg = vN ? vSum / vN : 0;
      if (vId && avg && skipped > avg * 0.6) for (let k = Math.round(skipped / (avg + 256)); k > 0; k--) out.push({ id: vId, pos: 0, size: 0 });
      p = p + 1 + next;
    }
  }
  return out;
}

/* ---------- vídeo: JPEG → imagen ---------- */
// Tablas de Huffman estándar (JPEG anexo K): algunos DVR guardan los JPEG sin ellas (MJPEG «AVI1») y el navegador
// no los decodifica. Si un fotograma no trae DHT, se le añade esta.
const DHT = (() => {
  const t = (cls, bits, vals) => [cls, ...bits, ...vals];
  const seq = n => Array.from({ length: n }, (_, i) => i);
  const acL = [0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa];
  const acC = [0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa];
  const body = [
    ...t(0x00, [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], seq(12)),
    ...t(0x10, [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d], acL),
    ...t(0x01, [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], seq(12)),
    ...t(0x11, [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77], acC),
  ];
  const len = body.length + 2;
  return new Uint8Array([0xFF, 0xC4, len >> 8, len & 255, ...body]);
})();
/** El JPEG tal cual si trae tablas de Huffman; si no, con las estándar añadidas tras el SOI. */
function withHuffman(j) {
  if (j.length < 4 || j[0] !== 0xFF || j[1] !== 0xD8) return j;
  for (let i = 2; i + 4 <= j.length;) {
    if (j[i] !== 0xFF) return j;                                     // estructura rara: se deja como está
    const m = j[i + 1];
    if (m === 0xFF) { i++; continue; }                               // relleno
    if (m === 0xC4) return j;
    if (m === 0xDA) {
      const out = new Uint8Array(j.length + DHT.length);
      out.set(j.subarray(0, 2)); out.set(DHT, 2); out.set(j.subarray(2), 2 + DHT.length);
      return out;
    }
    i += 2 + ((j[i + 2] << 8) | j[i + 3]);
  }
  return j;
}
const decodeJpeg = data => createImageBitmap(new Blob([withHuffman(data)], { type: 'image/jpeg' }));
const isMjpeg = st => /^(MJPG|mjpg|AVRn|LJPG|JPEG|jpeg|MJPA|dmb1|AVDJ)$/.test((st.handler || '').trim()) || /^(MJPG|mjpg|JPEG|jpeg|AVRn|MJPA|dmb1|AVDJ)$/.test((st.compression || '').trim());

/* ---------- audio: PCM / A-law / µ-law → float, y a 48 kHz ---------- */
function ulaw(u) { u = ~u & 0xFF; const t = (((u & 15) << 3) + 0x84) << ((u >> 4) & 7); return ((u & 0x80) ? 0x84 - t : t - 0x84) / 32768; }
function alaw(a) { a ^= 0x55; const e = (a >> 4) & 7, m = a & 15; const t = e ? ((m << 4) + 0x108) << (e - 1) : (m << 4) + 8; return ((a & 0x80) ? t : -t) / 32768; }
function pcmToPlanes(b, fmt, bits, ch, outCh) {
  const bps = fmt === 1 && bits === 16 ? 2 : 1, frames = Math.floor(b.length / (bps * ch));
  const planes = Array.from({ length: outCh }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) for (let c = 0; c < outCh; c++) {
    const o = (i * ch + c) * bps;
    planes[c][i] = bps === 2 ? (((b[o] | (b[o + 1] << 8)) << 16) >> 16) / 32768
      : fmt === 6 ? alaw(b[o]) : fmt === 7 ? ulaw(b[o]) : (b[o] - 128) / 128;
  }
  return planes;
}
/** Remuestreo lineal continuo entre bloques (la fuente suele ser voz y motores a 8 kHz). */
class Resampler {
  constructor(inRate, outRate, ch) { this.step = inRate / outRate; this.t = 0; this.prev = new Float32Array(ch); }
  process(planes) {
    const n = planes[0].length; if (!n) return planes.map(() => new Float32Array(0));
    const span = n - 1 - this.t, outN = span > 0 ? Math.floor((span - 1e-9) / this.step) + 1 : 0;   // posiciones < n − 1
    const out = planes.map(() => new Float32Array(outN));
    let t = this.t;
    for (let k = 0; k < outN; k++, t += this.step) {
      const i = Math.max(-1, Math.floor(t)), f = Math.min(1, Math.max(0, t - i));   // la suma acumula error: t puede quedar en −1,0000000005
      for (let c = 0; c < planes.length; c++) {
        const a = i < 0 ? this.prev[c] : planes[c][i], bb = planes[c][i + 1];
        out[c][k] = a + (bb - a) * f;
      }
    }
    this.t = t - n;
    for (let c = 0; c < planes.length; c++) this.prev[c] = planes[c][n - 1];
    return out;
  }
}

/* ---------- conversión ---------- */
/** Primero con el modo «calidad»; después sin latencyMode y con fps entero (algún Firefox solo acepta lo básico).
    Cada uno se prueba de verdad (js/h264.js): Firefox puede decir que admite High y fallar al codificar. */
function pickVideoConfig(w, h, fps) {
  const bitrate = Math.round(w * h * Math.min(60, fps) * 0.5);      // de sobra para conservar el grano que mide el análisis
  const codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
  const base = { width: w, height: h, bitrate, avc: { format: 'avc' } };
  return pickH264([
    ...codecs.map(codec => ({ ...base, codec, framerate: fps, latencyMode: 'quality' })),
    ...codecs.map(codec => ({ ...base, codec, framerate: Math.round(fps) })),
  ]);
}

/** El MP4 convertido. Si el navegador no sabe codificar el sonido en AAC (Firefox en Linux: dice que sí y falla al
    codificar, 28/11), sale sin sonido y con el aviso en file.warning en vez de no abrirse. */
async function aviToMp4(file, onProgress) {
  try { return await convert(file, onProgress, true); }
  catch (e) {
    if (!e || !e.audioFailed) throw e;
    console.warn('[avi] el codificador de audio falló a mitad; se convierte otra vez sin sonido', e.cause || e);
    const out = await convert(file, onProgress, false);
    out.warning = NO_SOUND;
    return out;
  }
}
const audioFailed = e => Object.assign(new Error('audio: ' + reasonOf(e)), { audioFailed: true, cause: e });

async function convert(file, onProgress, withAudio) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') throw new Error('Este navegador no puede convertir AVI. Usa Chrome, Edge o Safari actualizados.');
  const r = new Reader(file), size = file.size;
  const info = await readHeader(r, size);
  const vi = info.streams.findIndex(s => s.type === 'vids'), ai = info.streams.findIndex(s => s.type === 'auds');
  if (vi < 0) throw new Error('El AVI no tiene vídeo.');
  const vs = info.streams[vi], as = ai >= 0 ? info.streams[ai] : null;
  if (!isMjpeg(vs)) throw new Error(`Este AVI usa el formato «${(vs.compression || vs.handler || '?').trim()}». Por ahora se abren los AVI de gafas y DVR en MJPEG.`);
  const fps = vs.rate && vs.scale ? vs.rate / vs.scale : info.usPerFrame ? 1e6 / info.usPerFrame : 30;
  const frameUs = 1e6 / fps;

  let chunks = info.idx1 ? await chunksFromIdx1(r, info, size).catch(() => null) : null;
  if (!chunks || !chunks.length) chunks = await chunksByScan(r, info, size);
  const vTag = String(vi).padStart(2, '0'), aTag = ai >= 0 ? String(ai).padStart(2, '0') : null;
  const isV = c => c.id.startsWith(vTag) && !c.id.endsWith('wb');
  const total = chunks.filter(isV).length;
  if (!total) throw new Error('No se encontró ningún fotograma en el AVI.');

  // Tamaño real: el del primer JPEG que se pueda leer
  let first = null;
  for (const c of chunks.filter(isV).slice(0, 60)) {
    if (!c.size) continue;
    try { first = await decodeJpeg(await r.copy(c.pos, c.size)); break; } catch { /* dañado: el siguiente */ }
  }
  if (!first) throw new Error('No se pudo leer ningún fotograma del AVI.');
  const W = first.width & ~1, H = first.height & ~1; first.close();
  const vCfg = await pickVideoConfig(W, H, fps);
  if (!vCfg) throw new Error('Este navegador no puede codificar H.264. Prueba con Chrome o Edge.');

  // Audio: PCM 8/16 bits, A-law o µ-law → AAC (si el navegador sabe de verdad); si no, el vídeo sale sin audio
  let aCfg = null, warning = '';
  const audioFmtOk = as && (as.format === 6 || as.format === 7 || (as.format === 1 && (as.bits === 8 || as.bits === 16)));
  if (withAudio && audioFmtOk && aTag) {
    const cfg = { codec: 'mp4a.40.2', sampleRate: OUT_RATE, numberOfChannels: Math.min(2, as.channels || 1), bitrate: 96000 };
    if (await aacEncodes(cfg)) aCfg = cfg; else warning = NO_SOUND;
  }

  const { Muxer, StreamTarget } = await import(MUXER_URL);
  const sink = new BlobSink();
  const muxer = new Muxer({
    target: sink.target(StreamTarget), fastStart: false, firstTimestampBehavior: 'offset',
    video: { codec: 'avc', width: W, height: H },
    audio: aCfg ? { codec: 'aac', sampleRate: OUT_RATE, numberOfChannels: aCfg.numberOfChannels } : undefined,
  });
  let encErr = null, aErr = null;   // el primer error del codificador de vídeo / del de audio
  const venc = new VideoEncoder({ output: avcOutput(vCfg, (c, m, ts) => muxer.addVideoChunk(c, m, ts)), error: e => { encErr = encErr || encoderError(vCfg.codec, reasonOf(e)); } });
  venc.configure(vCfg);
  const aenc = aCfg ? new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, fixAacMeta(m)), error: e => { aErr = aErr || e; } }) : null;
  if (aenc) aenc.configure(aCfg);
  const res = aCfg ? new Resampler(as.sampleRate || 8000, OUT_RATE, aCfg.numberOfChannels) : null;

  const gop = Math.max(1, Math.round(fps));
  let frameNo = 0, bad = 0, last = null, aSamples = 0;
  try {
    for (const c of chunks) {
      if (encErr) throw encErr;
      if (isV(c)) {
        // Fotograma vacío o dañado (interferencias): se repite el anterior para no perder la sincronía
        if (c.size) {
          try { const bmp = await decodeJpeg(await r.copy(c.pos, c.size)); if (last) last.close(); last = bmp; } catch { bad++; }
        }
        if (last) {
          checkEncoder(venc, vCfg.codec, encErr);   // tras el await de decodeJpeg el codificador puede haberse cerrado
          const vf = new VideoFrame(last, { timestamp: Math.round(frameNo * frameUs), duration: Math.round(frameUs) });
          venc.encode(vf, { keyFrame: frameNo % gop === 0 }); vf.close();
        }
        frameNo++;
        while (venc.encodeQueueSize > 6) await new Promise(rs => setTimeout(rs, 2));
        if (frameNo % 30 === 0) { if (onProgress) onProgress(Math.min(1, frameNo / total)); await new Promise(rs => setTimeout(rs, 0)); }
      } else if (aenc && c.id.startsWith(aTag) && c.id.endsWith('wb') && c.size) {
        const planes = res.process(pcmToPlanes(await r.copy(c.pos, c.size), as.format, as.bits, as.channels || 1, aCfg.numberOfChannels));
        const n = planes[0].length; if (!n) continue;
        const data = new Float32Array(n * planes.length);
        planes.forEach((p, k) => data.set(p, k * n));
        if (encErr) throw encErr;
        if (aErr || aenc.state !== 'configured') throw audioFailed(aErr || `se cerró (${aenc.state})`);
        const ad = new AudioData({ format: 'f32-planar', sampleRate: OUT_RATE, numberOfFrames: n, numberOfChannels: planes.length, timestamp: Math.round(aSamples / OUT_RATE * 1e6), data });
        aenc.encode(ad); ad.close(); aSamples += n;
      }
    }
    if (bad > total * 0.5) throw new Error('El AVI parece dañado: no se pudo leer la mitad de los fotogramas.');
    await venc.flush().catch(e => { throw encErr || encoderError(vCfg.codec, reasonOf(e)); });
    if (aenc) await aenc.flush().catch(e => { throw audioFailed(aErr || e); });
    if (encErr) throw encErr;
    if (aErr) throw audioFailed(aErr);
  } finally {
    if (last) last.close();
    if (venc.state !== 'closed') venc.close();
    if (aenc && aenc.state !== 'closed') aenc.close();
  }
  muxer.finalize();
  if (onProgress) onProgress(1);
  const name = (file.name || 'video.avi').replace(/\.avi$/i, '') + '.mp4';
  const out = new File([sink.blob('video/mp4')], name, { type: 'video/mp4' });
  if (warning) out.warning = warning;
  return out;
}

export { isAviName, looksLikeAvi, aviToMp4 };
/** Solo para las pruebas (tests/avi.ts). */
export const __avi = { readHeader, chunksFromIdx1, chunksByScan, withHuffman, Reader, Resampler, isMjpeg };
