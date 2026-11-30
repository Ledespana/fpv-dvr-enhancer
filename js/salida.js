/* ==========================================================================
   Destino del MP4 por trozos (para mp4-muxer con fastStart: false).
   En vez de un único ArrayBuffer que crece (falla con archivos de más de ~1 GB: «Array buffer
   allocation failed»), los trozos se van pasando a Blobs, que el navegador puede guardar en disco.
   mp4-muxer escribe en orden salvo un parche final pequeño en la cabecera (tamaño del mdat), que cae
   en el primer trozo: ese se conserva modificable.
   ========================================================================== */
const FLUSH = 64 * 1024 * 1024;

class BlobSink {
  constructor() { this.head = null; this.blobs = []; this.pending = []; this.pendingSize = 0; this.end = 0; }
  write(data, pos) {
    if (pos === this.end) {
      const copy = data.slice();
      if (!this.head) this.head = copy;
      else {
        this.pending.push(copy); this.pendingSize += copy.length;
        if (this.pendingSize >= FLUSH) { this.blobs.push(new Blob(this.pending)); this.pending = []; this.pendingSize = 0; }
      }
      this.end += data.length;
      return;
    }
    if (this.head && pos + data.length <= this.head.length) { this.head.set(data, pos); return; }
    // parche dentro de lo aún no volcado
    let off = this.head ? this.head.length : 0;
    for (const b of this.blobs) off += b.size;
    for (const p of this.pending) {
      if (pos >= off && pos + data.length <= off + p.length) { p.set(data, pos - off); return; }
      off += p.length;
    }
    throw new Error('Escritura fuera de orden en el MP4 (posición ' + pos + ')');
  }
  /** Target de mp4-muxer que escribe aquí. */
  target(StreamTarget) { return new StreamTarget({ onData: (d, p) => this.write(d, p), chunked: true }); }
  blob(type = 'video/mp4') { return new Blob([this.head || new Uint8Array(0), ...this.blobs, ...this.pending], { type }); }
}

/** WebKit devuelve en AudioEncoder la «description» como descriptor esds completo (03 … 04 … 05 asc …) en vez
    del AudioSpecificConfig a secas que esperan el MP4 y AudioDecoder. Extrae el ASC si hace falta. */
function aacAsc(desc) {
  if (!desc) return desc;
  const d = desc instanceof Uint8Array ? desc : ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength) : new Uint8Array(desc);
  if (d[0] !== 0x03) return d;
  let p = 0;
  const hdr = () => { const tag = d[p++]; let len = 0, b; do { b = d[p++]; len = (len << 7) | (b & 0x7f); } while (b & 0x80 && p < d.length); return { tag, len }; };
  while (p < d.length) {
    const { tag, len } = hdr();
    if (tag === 0x03) { const fl = d[p + 2]; p += 3; if (fl & 0x80) p += 2; if (fl & 0x40) p += 1 + d[p]; if (fl & 0x20) p += 2; }
    else if (tag === 0x04) p += 13;
    else if (tag === 0x05) return d.slice(p, p + len);
    else p += len;
  }
  return d;
}
const fixAacMeta = meta => (meta && meta.decoderConfig && meta.decoderConfig.description)
  ? { ...meta, decoderConfig: { ...meta.decoderConfig, description: aacAsc(meta.decoderConfig.description) } } : meta;

/** ¿Codifica AAC de verdad con cfg? Firefox en Linux dice que sí en isConfigSupported y luego falla al codificar
    («EncodingError: The given encoding is not supported», Fat Shark HDO2, 28/11): el AVI no se abría y la exportación
    con el audio limpio fallaba. Se codifican 0,25 s y se espera a que salgan. Se recuerda por config. */
const aacProbes = new Map();
function aacEncodes(cfg) {
  const key = JSON.stringify(cfg);
  if (!aacProbes.has(key)) aacProbes.set(key, probeAac(cfg));
  return aacProbes.get(key);
}
async function probeAac(cfg) {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return false;
  try { if (!(await AudioEncoder.isConfigSupported(cfg)).supported) return false; } catch { return false; }
  let err = null, out = 0, enc = null, timer;
  try {
    enc = new AudioEncoder({ output: () => { out++; }, error: e => { err = err || e; } });
    enc.configure(cfg);
    const sr = cfg.sampleRate, ch = cfg.numberOfChannels, n = Math.round(sr * 0.25), data = new Float32Array(n * ch);
    for (let i = 0; i < data.length; i++) data[i] = 0.1 * Math.sin(i * 0.05);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: ch, timestamp: 0, data });
    try { enc.encode(ad); } finally { ad.close(); }
    await Promise.race([enc.flush(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 5000); })]);
    if (err || !out) { console.warn('[aac] el navegador dice que admite', cfg.codec, 'pero falla:', err || 'no devolvió nada'); return false; }
    return true;
  } catch (e) {
    // tardar no es fallar (como en h264.js): se usa igual que antes de probarlo
    if (!err && e && e.message === 'timeout') { console.warn('[aac] la prueba no respondió a tiempo; se usa igualmente'); return true; }
    console.warn('[aac] el navegador dice que admite', cfg.codec, 'pero falla:', err || e);
    return false;
  } finally {
    clearTimeout(timer);
    try { if (enc && enc.state !== 'closed') enc.close(); } catch { /* nada */ }
  }
}

export { BlobSink, aacAsc, aacEncodes, fixAacMeta };
