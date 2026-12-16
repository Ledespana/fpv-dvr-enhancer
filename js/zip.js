/* ==========================================================================
   ZIP sin comprimir (STORED) · sin DOM (se prueba con Deno)
   --------------------------------------------------------------------------
   Para bajar varios clips en una sola descarga. Los MP4 ya van comprimidos: comprimirlos otra vez no
   ahorra nada y tardaría. El ZIP se arma como Blob con los propios Blobs de los vídeos dentro (no se
   copian en memoria); solo se leen por trozos para el CRC-32. Con más de 4 GB se usa ZIP64.
   ========================================================================== */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(bytes, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
}
const CHUNK = 16 * 1024 * 1024;
async function crc32Blob(blob, onBytes) {
  let crc = 0;
  for (let p = 0; p < blob.size; p += CHUNK) {
    const part = new Uint8Array(await blob.slice(p, p + CHUNK).arrayBuffer());
    crc = crc32(part, crc);
    if (onBytes) onBytes(part.length);
  }
  return crc;
}

const MAX32 = 0xFFFFFFFF;
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * @param {{ name: string, blob: Blob }[]} files
 * @param {{ date?: Date, onProgress?: (p: number) => void }} [opts]
 * @returns {Promise<Blob>} application/zip
 */
async function zipBlobs(files, opts = {}) {
  const enc = new TextEncoder(), { time, date } = dosTime(opts.date || new Date());
  const total = files.reduce((n, f) => n + f.blob.size, 0) || 1;
  let read = 0;
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), size = f.blob.size;
    const crc = await crc32Blob(f.blob, n => { read += n; if (opts.onProgress) opts.onProgress(read / total); });
    const big = size >= MAX32 || offset >= MAX32;
    // Cabecera local: con ZIP64 los tamaños van en el campo extra (0x0001)
    const lh = new DataView(new ArrayBuffer(30 + name.length + (big ? 20 : 0)));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, big ? 45 : 20, true);
    lh.setUint16(6, 0x0800, true);            // nombres en UTF-8
    lh.setUint16(8, 0, true);                 // STORED
    lh.setUint16(10, time, true); lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, big ? MAX32 : size, true); lh.setUint32(22, big ? MAX32 : size, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, big ? 20 : 0, true);
    new Uint8Array(lh.buffer).set(name, 30);
    if (big) {
      const x = 30 + name.length;
      lh.setUint16(x, 0x0001, true); lh.setUint16(x + 2, 16, true);
      lh.setBigUint64(x + 4, BigInt(size), true); lh.setBigUint64(x + 12, BigInt(size), true);
    }
    parts.push(lh.buffer, f.blob);
    central.push({ name, size, crc, offset, big });
    offset += lh.byteLength + size;
  }
  const cdStart = offset;
  for (const e of central) {
    const xl = e.big ? 28 : 0;
    const ch = new DataView(new ArrayBuffer(46 + e.name.length + xl));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 45, true); ch.setUint16(6, e.big ? 45 : 20, true);
    ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, time, true); ch.setUint16(14, date, true);
    ch.setUint32(16, e.crc, true);
    ch.setUint32(20, e.big ? MAX32 : e.size, true); ch.setUint32(24, e.big ? MAX32 : e.size, true);
    ch.setUint16(28, e.name.length, true); ch.setUint16(30, xl, true);
    ch.setUint32(42, e.big ? MAX32 : e.offset, true);
    new Uint8Array(ch.buffer).set(e.name, 46);
    if (e.big) {
      const x = 46 + e.name.length;
      ch.setUint16(x, 0x0001, true); ch.setUint16(x + 2, 24, true);
      ch.setBigUint64(x + 4, BigInt(e.size), true); ch.setBigUint64(x + 12, BigInt(e.size), true);
      ch.setBigUint64(x + 20, BigInt(e.offset), true);
    }
    parts.push(ch.buffer);
    offset += ch.byteLength;
  }
  const cdSize = offset - cdStart, n = central.length;
  if (cdStart >= MAX32 || n >= 0xFFFF) {
    // registro y localizador de fin ZIP64
    const z = new DataView(new ArrayBuffer(56 + 20));
    z.setUint32(0, 0x06064b50, true); z.setBigUint64(4, 44n, true);
    z.setUint16(12, 45, true); z.setUint16(14, 45, true);
    z.setBigUint64(24, BigInt(n), true); z.setBigUint64(32, BigInt(n), true);
    z.setBigUint64(40, BigInt(cdSize), true); z.setBigUint64(48, BigInt(cdStart), true);
    z.setUint32(56, 0x07064b50, true); z.setBigUint64(64, BigInt(offset), true); z.setUint32(72, 1, true);
    parts.push(z.buffer);
  }
  const eo = new DataView(new ArrayBuffer(22));
  eo.setUint32(0, 0x06054b50, true);
  eo.setUint16(8, Math.min(n, 0xFFFF), true); eo.setUint16(10, Math.min(n, 0xFFFF), true);
  eo.setUint32(12, Math.min(cdSize, MAX32), true); eo.setUint32(16, Math.min(cdStart, MAX32), true);
  parts.push(eo.buffer);
  return new Blob(parts, { type: 'application/zip' });
}

export { crc32, zipBlobs };
