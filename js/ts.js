/* ==========================================================================
   .ts (MPEG-TS, el formato que graban HDZero y otras gafas) → MP4, sin recomprimir.
   Se extraen el vídeo (H.264 / H.265) y el audio AAC tal cual y se meten en un MP4 en memoria; a partir
   de ahí la app trabaja igual que con un MP4. Un final cortado (gafas apagadas) no impide la conversión:
   las unidades incompletas o con paquetes perdidos se descartan.
   ========================================================================== */
import { BlobSink } from './salida.js';

const MUXER_URL = new URL('./vendor/mp4-muxer.js', import.meta.url).href;   // mp4-muxer 5.2.2, incluido (sin depender de la CDN)
const PKT = 188, CHUNK = PKT * 22000;      // ~4 MB por lectura

function isTsName(name) { return /\.(ts|m2ts|mts|tsv)$/i.test(name || ''); }
/** ¿Parece MPEG-TS? (byte de sincronía 0x47 cada 188 bytes) */
async function looksLikeTs(file) {
  const b = new Uint8Array(await file.slice(0, PKT * 4).arrayBuffer());
  for (let o = 0; o < PKT; o++) if (b[o] === 0x47 && b[o + PKT] === 0x47 && b[o + 2 * PKT] === 0x47) return true;
  return false;
}

/* ---------- utilidades de bitstream ---------- */
function unescapeRbsp(nal) {      // quita los bytes de prevención de emulación (00 00 03)
  const out = new Uint8Array(nal.length); let n = 0, z = 0;
  for (let i = 0; i < nal.length; i++) {
    const v = nal[i];
    if (z >= 2 && v === 3) { z = 0; continue; }
    out[n++] = v; z = v === 0 ? z + 1 : 0;
  }
  return out.subarray(0, n);
}
class Bits {
  constructor(b, byteOffset = 0) { this.b = b; this.p = byteOffset * 8; }
  u(n) { let v = 0; for (let i = 0; i < n; i++) { v = v * 2 + ((this.b[this.p >> 3] >> (7 - (this.p & 7))) & 1); this.p++; } return v; }
  ue() { let z = 0; while (this.u(1) === 0 && z < 32) z++; return (2 ** z - 1) + (z ? this.u(z) : 0); }
  se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -k / 2; }
}
function splitAnnexB(d) {
  const nals = []; let i = 0, start = -1;
  while (i + 2 < d.length) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
      if (start >= 0) { let e = i; while (e > start && d[e - 1] === 0) e--; if (e > start) nals.push(d.subarray(start, e)); }
      i += 3; start = i;
    } else i++;
  }
  if (start >= 0 && start < d.length) nals.push(d.subarray(start));
  return nals;
}

/* ---------- parámetros del vídeo ---------- */
function hevcSpsInfo(sps) {
  const r = unescapeRbsp(sps), bs = new Bits(r, 2);
  bs.u(4); const maxSub = bs.u(3); bs.u(1);
  bs.u(2); bs.u(1); const profile = bs.u(5); bs.u(32); bs.u(48); bs.u(8);   // perfil general
  const spPresent = [], slPresent = [];
  for (let i = 0; i < maxSub; i++) { spPresent.push(bs.u(1)); slPresent.push(bs.u(1)); }
  if (maxSub > 0) for (let i = maxSub; i < 8; i++) bs.u(2);
  for (let i = 0; i < maxSub; i++) { if (spPresent[i]) { bs.u(32); bs.u(32); bs.u(24); } if (slPresent[i]) bs.u(8); }
  bs.ue(); const chroma = bs.ue(); if (chroma === 3) bs.u(1);
  let w = bs.ue(), h = bs.ue();
  if (bs.u(1)) {
    const sx = chroma === 1 || chroma === 2 ? 2 : 1, sy = chroma === 1 ? 2 : 1;
    const l = bs.ue(), rr = bs.ue(), t = bs.ue(), bo = bs.ue();
    w -= (l + rr) * sx; h -= (t + bo) * sy;
  }
  const bitDepthL = bs.ue() + 8, bitDepthC = bs.ue() + 8;
  return { w, h, chroma, profile, bitDepthL, bitDepthC, ptl: r.subarray(3, 15) };
}
function hvcC(vps, sps, pps, info) {
  const arrays = [[32, vps], [33, sps], [34, pps]];
  const len = 23 + arrays.reduce((a, [, n]) => a + 5 + n.length, 0);
  const o = new Uint8Array(len); let p = 0;
  o[p++] = 1;
  o.set(info.ptl.subarray(0, 12), p); p += 12;        // espacio/tier/perfil, compatibilidad, restricciones, nivel
  o[p++] = 0xF0; o[p++] = 0x00;                       // min_spatial_segmentation_idc = 0
  o[p++] = 0xFC;                                      // parallelismType = 0
  o[p++] = 0xFC | (info.chroma & 3);
  o[p++] = 0xF8 | ((info.bitDepthL - 8) & 7);
  o[p++] = 0xF8 | ((info.bitDepthC - 8) & 7);
  o[p++] = 0; o[p++] = 0;                             // avgFrameRate
  o[p++] = (1 << 3) | (1 << 2) | 3;                   // 1 capa temporal, anidada, longitudes de 4 bytes
  o[p++] = arrays.length;
  for (const [type, n] of arrays) {
    o[p++] = 0x80 | type; o[p++] = 0; o[p++] = 1; o[p++] = n.length >> 8; o[p++] = n.length & 255;
    o.set(n, p); p += n.length;
  }
  return o;
}
function avcSpsInfo(sps) {
  const r = unescapeRbsp(sps), bs = new Bits(r, 1);
  const profile = bs.u(8); bs.u(8); bs.u(8); bs.ue();
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = bs.ue(); if (chroma === 3) bs.u(1);
    bs.ue(); bs.ue(); bs.u(1);
    if (bs.u(1)) {
      for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) if (bs.u(1)) {
        let last = 8, next = 8; const size = i < 6 ? 16 : 64;
        for (let j = 0; j < size; j++) { if (next !== 0) next = (last + bs.se() + 256) % 256; last = next === 0 ? last : next; }
      }
    }
  }
  bs.ue();
  const poc = bs.ue();
  if (poc === 0) bs.ue();
  else if (poc === 1) { bs.u(1); bs.se(); bs.se(); const n = bs.ue(); for (let i = 0; i < n; i++) bs.se(); }
  bs.ue(); bs.u(1);
  const wm = bs.ue() + 1, hm = bs.ue() + 1, frameMbsOnly = bs.u(1);
  if (!frameMbsOnly) bs.u(1);
  bs.u(1);
  let w = wm * 16, h = hm * 16 * (2 - frameMbsOnly);
  if (bs.u(1)) {
    const cx = chroma === 0 ? 1 : 2, cy = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
    const l = bs.ue(), rr = bs.ue(), t = bs.ue(), bo = bs.ue();
    w -= (l + rr) * cx; h -= (t + bo) * cy;
  }
  return { w, h };
}
function avcC(sps, pps) {
  const o = new Uint8Array(11 + sps.length + pps.length); let p = 0;
  o[p++] = 1; o[p++] = sps[1]; o[p++] = sps[2]; o[p++] = sps[3]; o[p++] = 0xFF; o[p++] = 0xE1;
  o[p++] = sps.length >> 8; o[p++] = sps.length & 255; o.set(sps, p); p += sps.length;
  o[p++] = 1; o[p++] = pps.length >> 8; o[p++] = pps.length & 255; o.set(pps, p);
  return o;
}
function lengthPrefixed(nals) {
  const o = new Uint8Array(nals.reduce((a, n) => a + 4 + n.length, 0)); let p = 0;
  for (const n of nals) { o[p++] = n.length >>> 24; o[p++] = (n.length >> 16) & 255; o[p++] = (n.length >> 8) & 255; o[p++] = n.length & 255; o.set(n, p); p += n.length; }
  return o;
}

/* ---------- conversión ---------- */
async function tsToMp4(file, onProgress) {
  const { Muxer, StreamTarget } = await import(MUXER_URL);
  const pes = new Map();          // pid → { parts, size, bad }
  const cc = new Map();
  let pmtPid = -1, vPid = -1, aPid = -1, vType = 0;
  const vAUs = [], aFrames = [];  // se guardan los datos (sin copias grandes) hasta conocer los parámetros
  let lastPts = new Map();

  const unwrap = (pid, pts) => {   // contador de 33 bits a 90 kHz que da la vuelta
    const prev = lastPts.get(pid);
    if (prev !== undefined) { while (pts - prev < -(2 ** 32)) pts += 2 ** 33; while (pts - prev > 2 ** 32) pts -= 2 ** 33; }
    lastPts.set(pid, pts); return pts;
  };
  const finishPes = pid => {
    const p = pes.get(pid); if (!p || !p.parts.length) return;
    pes.delete(pid);
    if (p.bad) return;                                    // paquetes perdidos: unidad descartada
    const d = new Uint8Array(p.size); let o = 0; for (const x of p.parts) { d.set(x, o); o += x.length; }
    if (d.length < 9 || d[0] !== 0 || d[1] !== 0 || d[2] !== 1) return;
    const len = (d[4] << 8) | d[5];
    if (len && d.length < 6 + len) return;               // incompleta (final cortado)
    const flags = d[7], hl = d[8];
    let pts = null;
    if (flags & 0x80) pts = ((d[9] >> 1) & 7) * 2 ** 30 + (((d[10] << 8) | d[11]) >> 1) * 2 ** 15 + (((d[12] << 8) | d[13]) >> 1);
    const payload = d.subarray(9 + hl, len ? 6 + len : d.length);
    if (pts === null) return;
    pts = unwrap(pid, pts);
    if (pid === vPid) vAUs.push({ pts, data: payload });
    else if (pid === aPid) aFrames.push({ pts, data: payload });
  };

  let carry = new Uint8Array(0);
  for (let pos = 0; pos < file.size; pos += CHUNK) {
    const chunk = new Uint8Array(await file.slice(pos, Math.min(file.size, pos + CHUNK)).arrayBuffer());
    let buf = chunk;
    if (carry.length) { buf = new Uint8Array(carry.length + chunk.length); buf.set(carry); buf.set(chunk, carry.length); }
    let i = 0;
    while (i + PKT <= buf.length) {
      if (buf[i] !== 0x47) { i++; continue; }            // resincronización
      const pk = buf.subarray(i, i + PKT); i += PKT;
      const pid = ((pk[1] & 0x1F) << 8) | pk[2], pusi = pk[1] & 0x40, afc = (pk[3] >> 4) & 3, c = pk[3] & 15;
      if (pk[1] & 0x80) { if (pes.has(pid)) pes.get(pid).bad = true; continue; }   // error de transporte
      let off = 4;
      if (afc & 2) off += 1 + pk[4];
      if (!(afc & 1) || off >= PKT) continue;
      const pay = pk.subarray(off);
      if (afc & 1) {
        const prev = cc.get(pid);
        if (prev !== undefined && c !== ((prev + 1) & 15) && c !== prev && pes.has(pid)) pes.get(pid).bad = true;
        cc.set(pid, c);
      }
      if (pid === 0) {                                     // PAT
        if (!pusi) continue;
        const s = pay.subarray(1 + pay[0]); const secLen = ((s[1] & 15) << 8) | s[2];
        for (let k = 8; k + 4 <= 3 + secLen - 4; k += 4) { const prog = (s[k] << 8) | s[k + 1]; if (prog) { pmtPid = ((s[k + 2] & 0x1F) << 8) | s[k + 3]; break; } }
        continue;
      }
      if (pid === pmtPid) {                                // PMT
        if (!pusi) continue;
        const s = pay.subarray(1 + pay[0]); const secLen = ((s[1] & 15) << 8) | s[2];
        const infoLen = ((s[10] & 15) << 8) | s[11];
        for (let k = 12 + infoLen; k + 5 <= 3 + secLen - 4;) {
          const st = s[k], epid = ((s[k + 1] & 0x1F) << 8) | s[k + 2], esl = ((s[k + 3] & 15) << 8) | s[k + 4];
          if ((st === 0x1B || st === 0x24) && vPid < 0) { vPid = epid; vType = st; }
          if (st === 0x0F && aPid < 0) aPid = epid;
          k += 5 + esl;
        }
        continue;
      }
      if (pid !== vPid && pid !== aPid) continue;
      if (pusi) { finishPes(pid); pes.set(pid, { parts: [], size: 0, bad: false }); }
      const p = pes.get(pid); if (!p) continue;            // datos antes del primer inicio de unidad
      p.parts.push(pay.slice()); p.size += pay.length;
    }
    carry = buf.slice(i);
    if (onProgress) onProgress(Math.min(1, (pos + CHUNK) / file.size));
    await new Promise(r => setTimeout(r, 0));
  }
  finishPes(vPid); finishPes(aPid);
  if (vPid < 0 || !vAUs.length) throw new Error('El archivo .ts no tiene vídeo H.264/H.265.');

  // Vídeo: parámetros, fotogramas clave y muestras con longitud delante de cada NAL
  const hevc = vType === 0x24;
  let vps = null, sps = null, pps = null;
  const samples = [];
  for (let ai = 0; ai < vAUs.length; ai++) {
    const au = vAUs[ai]; vAUs[ai] = null;               // memoria: cada unidad se libera al copiarla
    const nals = splitAnnexB(au.data), keep = [];
    let key = false;
    for (const n of nals) {
      const t = hevc ? (n[0] >> 1) & 0x3F : n[0] & 0x1F;
      if (hevc) {
        if (t === 32) { vps = n; continue; } if (t === 33) { sps = n; continue; } if (t === 34) { pps = n; continue; }
        if (t === 35) continue; if (t >= 16 && t <= 21) key = true;
      } else {
        if (t === 7) { sps = n; continue; } if (t === 8) { pps = n; continue; }
        if (t === 9) continue; if (t === 5) key = true;
      }
      keep.push(n);
    }
    if (!keep.length) continue;
    if (!samples.length && (!key || !sps || !pps || (hevc && !vps))) continue;   // se empieza en un fotograma clave
    samples.push({ pts: au.pts, key, data: lengthPrefixed(keep) });
  }
  if (!samples.length) throw new Error('No se encontró ningún fotograma clave en el .ts.');
  samples.sort((a, b) => a.pts - b.pts);
  const info = hevc ? hevcSpsInfo(sps) : avcSpsInfo(sps);
  const description = hevc ? hvcC(vps, sps, pps, info) : avcC(sps, pps);
  const frameDur = samples.length > 1 ? Math.round((samples[samples.length - 1].pts - samples[0].pts) / (samples.length - 1)) : 1500;
  const fps = Math.round(90000 / frameDur);

  // Audio AAC (ADTS → AAC en bruto)
  const aac = [];
  let asc = null, sr = 48000, ch = 2;
  const SR = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  for (const fr of aFrames) {
    const d = fr.data; let k = 0, n = 0;
    while (k + 7 <= d.length) {
      if (d[k] !== 0xFF || (d[k + 1] & 0xF0) !== 0xF0) { k++; continue; }
      const prot = !(d[k + 1] & 1), prof = (d[k + 2] >> 6) & 3, fi = (d[k + 2] >> 2) & 15;
      const chan = ((d[k + 2] & 1) << 2) | (d[k + 3] >> 6), flen = ((d[k + 3] & 3) << 11) | (d[k + 4] << 3) | (d[k + 5] >> 5);
      if (flen < 7 || k + flen > d.length) break;
      if (!asc) { sr = SR[fi] || 48000; ch = chan || 2; asc = new Uint8Array([((prof + 1) << 3) | (fi >> 1), ((fi & 1) << 7) | (chan << 3)]); }
      const hdr = prot ? 9 : 7;
      aac.push({ pts: fr.pts + n * 1024 * 90000 / sr, data: d.slice(k + hdr, k + flen) });
      k += flen; n++;
    }
  }

  const sink = new BlobSink();
  const muxer = new Muxer({
    target: sink.target(StreamTarget), fastStart: false, firstTimestampBehavior: 'cross-track-offset',
    video: { codec: hevc ? 'hevc' : 'avc', width: info.w, height: info.h, frameRate: fps },
    audio: asc ? { codec: 'aac', sampleRate: sr, numberOfChannels: ch } : undefined,
  });
  const us = pts => Math.round(pts / 90000 * 1e6);
  const vMeta = { decoderConfig: { codec: hevc ? 'hvc1' : 'avc1', codedWidth: info.w, codedHeight: info.h, description } };
  samples.forEach((s, i) => {
    const dur = i + 1 < samples.length ? samples[i + 1].pts - s.pts : frameDur;
    muxer.addVideoChunkRaw(s.data, s.key ? 'key' : 'delta', us(s.pts), us(dur), i === 0 ? vMeta : undefined);
    s.data = null;
  });
  if (asc) {
    const aDur = us(1024 * 90000 / sr);
    aac.sort((a, b) => a.pts - b.pts);
    aac.forEach((a, i) => muxer.addAudioChunkRaw(a.data, 'key', us(a.pts), aDur,
      i === 0 ? { decoderConfig: { codec: 'mp4a.40.2', sampleRate: sr, numberOfChannels: ch, description: asc } } : undefined));
  }
  muxer.finalize();
  const name = (file.name || 'video.ts').replace(/\.(ts|m2ts|mts|tsv)$/i, '') + '.mp4';
  return new File([sink.blob('video/mp4')], name, { type: 'video/mp4' });
}

export { isTsName, looksLikeTs, tsToMp4 };
