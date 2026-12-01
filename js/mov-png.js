/* ==========================================================================
   MOV de QuickTime con el códec PNG: vídeo con transparencia que leen DaVinci Resolve, Premiere, Final Cut y After
   Effects. Cada fotograma es un PNG con canal alfa (canvas.toBlob('image/png')): no hace falta codificador de vídeo,
   solo escribir el contenedor. Sin dependencias; se prueba también con Deno.
   Estructura: ftyp · mdat (los PNG seguidos) · moov (mvhd, trak: tkhd, mdia: mdhd, hdlr, minf: vmhd, hdlr, dinf, stbl).
   Cada fotograma es su propio «chunk» (stco con un desplazamiento por fotograma); todos son clave (sin stss).
   Con el vuelo entero (graficos.js, 1/12) pasa de 4 GB en vídeos de ~8 min: entonces mdat de 64 bits («largesize»)
   y co64 en vez de stco, como QuickTime. Los fotogramas pueden ser Blob (no ocupan la memoria de la página).
   ========================================================================== */
const enc = new TextEncoder();
const u32 = v => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u16 = v => [(v >>> 8) & 255, v & 255];
const u64 = v => [...u32(Math.floor(v / 0x100000000)), ...u32(v >>> 0)];
const len = f => (f.size !== undefined ? f.size : f.length);   // Blob o Uint8Array
const str = s => [...enc.encode(s)];
/** Caja: tamaño (4) + tipo (4) + contenido (bytes o cajas anidadas). */
function box(type, ...parts) {
  const body = parts.flat(Infinity);
  return [...u32(8 + body.length), ...str(type), ...body];
}
const MATRIX = [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)];

/** frames: (Blob | Uint8Array)[] (PNG); width, height, fps. Devuelve un Blob video/quicktime. */
function movPng(frames, { width, height, fps = 30, force64 = false }) {   // force64: solo para la prueba
  const TS = fps * 1000, DUR_F = 1000, n = frames.length, dur = n * DUR_F;
  const ftyp = box('ftyp', str('qt  '), u32(0x200), str('qt  '));
  // mdat: cabecera de 8 bytes o, si pasa de 4 GB, de 16 (tamaño 1 + tamaño de 64 bits); los PNG seguidos
  let data = 0; for (const f of frames) data += len(f);
  const big = force64 || data + 16 > 0xFFFFFFFF, hdr = big ? 16 : 8;
  const mdatHead = big ? [...u32(1), ...str('mdat'), ...u64(data + 16)] : [...u32(data + 8), ...str('mdat')];
  const offsets = []; let off = ftyp.length + hdr;
  for (const f of frames) { offsets.push(off); off += len(f); }

  const mvhd = box('mvhd', u32(0), u32(0), u32(0), u32(TS), u32(dur), u32(0x10000), u16(0x100), new Array(10).fill(0), MATRIX, new Array(24).fill(0), u32(2));
  const tkhd = box('tkhd', u32(3), u32(0), u32(0), u32(1), u32(0), u32(dur), new Array(8).fill(0), u16(0), u16(0), u16(0), u16(0), MATRIX, u32(width << 16), u32(height << 16));
  const mdhd = box('mdhd', u32(0), u32(0), u32(0), u32(TS), u32(dur), u16(0), u16(0));
  const hdlrM = box('hdlr', u32(0), str('mhlr'), str('vide'), u32(0), u32(0), u32(0), [5], str('Video'));
  const vmhd = box('vmhd', u32(1), u16(0x40), u16(0x8000), u16(0x8000), u16(0x8000));
  const hdlrD = box('hdlr', u32(0), str('dhlr'), str('alis'), u32(0), u32(0), u32(0), [4], str('Data'));
  const dinf = box('dinf', box('dref', u32(0), u32(1), box('alis', u32(1))));
  const name = 'PNG', cname = [name.length, ...str(name), ...new Array(31 - name.length).fill(0)];
  const pngEntry = box('png ', new Array(6).fill(0), u16(1),   // reservado + índice de referencia de datos
    u16(0), u16(0), str('appl'), u32(0), u32(512),               // versión, revisión, fabricante, calidad temporal y espacial
    u16(width), u16(height), u32(72 << 16), u32(72 << 16), u32(0), u16(1), cname, u16(32), u16(0xFFFF));   // 32 bits: con alfa
  const stsd = box('stsd', u32(0), u32(1), pngEntry);
  const stts = box('stts', u32(0), u32(1), u32(n), u32(DUR_F));
  const stsc = box('stsc', u32(0), u32(1), u32(1), u32(1), u32(1));
  const stsz = box('stsz', u32(0), u32(0), u32(n), frames.map(f => u32(len(f))));
  const stco = big ? box('co64', u32(0), u32(n), offsets.map(o => u64(o))) : box('stco', u32(0), u32(n), offsets.map(o => u32(o)));
  const stbl = box('stbl', stsd, stts, stsc, stsz, stco);
  const moov = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlrM, box('minf', vmhd, hdlrD, dinf, stbl))));

  return new Blob([new Uint8Array(ftyp), new Uint8Array(mdatHead), ...frames, new Uint8Array(moov)], { type: 'video/quicktime' });
}

export { movPng };
