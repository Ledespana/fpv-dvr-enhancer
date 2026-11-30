/* ==========================================================================
   H.264 con WebCodecs sin fiarse solo de isConfigSupported.
   Firefox (sobre todo en Linux y Android, donde codifica con lo que trae el sistema) puede decir que admite un perfil
   y luego cerrar el codificador al configurarlo o con el primer fotograma. Desde ahí cada encode() lanza «Encoder must
   be configured first» y el error de verdad se pierde (bug del AVI en Firefox, 27/11). Por eso:
   - pickH264 prueba de verdad cada candidato (configurar, codificar unos fotogramas y vaciar) y pasa al siguiente si
     falla o si los devuelve desordenados (fotogramas B, Firefox en Windows con hardware: el MP4 no los admite);
   - checkEncoder, antes de cada encode(), lanza el error real (o avisa de que se cerró) en vez de dejar que lo tape;
   - los errores dicen el códec y el motivo, y llevan h264 = true para que la interfaz los explique;
   - avcOutput arregla lo que Firefox < 162 saca mal en Windows y Linux: el avcC (vídeo que solo se ve en Firefox) y
     las marcas de tiempo desplazadas una duración.
   ========================================================================== */

const PROBE_MS = 8000;      // si la prueba tarda más que esto, el codificador no responde
const MAX_PROBES = 8;
const picked = new Map();   // lo ya elegido en esta sesión (cada exportación no vuelve a probar)
const SHIFTED = new WeakSet();   // configs cuyo codificador suma la duración a cada marca de tiempo (bug 2082890)
const OK = { why: null };

const PROBE_FRAMES = 8;     // con uno solo no se ve si reordena (fotogramas B)
const REASON_TIMEOUT = 'no responde';
const REASON_BFRAMES = 'usa fotogramas B (los devuelve desordenados)';

function reasonOf(e) {
  if (!e) return 'motivo desconocido';
  const msg = String(e.message || e).trim();
  return e.name && e.name !== 'Error' && !msg.startsWith(e.name) ? `${e.name}: ${msg}` : msg;
}

/** Error del codificador para la interfaz: códec + motivo + qué hacer. */
function encoderError(codec, why) {
  const err = new Error(`El codificador de vídeo del navegador falla (${codec}: ${why}). Prueba con Chrome o Edge.`);
  err.h264 = true;
  return err;
}

/** Codifica unos fotogramas grises con cfg y espera a que salgan: { why } con el motivo si falla (why null si va bien)
    y shifted si devuelve las marcas de tiempo desplazadas una duración.
    Además de que funcione, comprueba que los devuelve en orden: el codificador por hardware de Firefox en Windows usa
    fotogramas B (los saca desordenados: 0, 2, 1…) y el MP4 se para con «Timestamps must be monotonically increasing». */
async function probe(cfg) {
  const w = cfg.width, h = cfg.height, cw = (w + 1) >> 1, ch = (h + 1) >> 1, dur = Math.round(1e6 / (cfg.framerate || 30));
  const buf = new Uint8Array(w * h + 2 * cw * ch).fill(128);
  const frameAt = i => {   // cada uno algo distinto, para que no se salte ninguno
    buf.fill(60 + i * 20, 0, w * h);
    return new VideoFrame(buf, { format: 'I420', codedWidth: w, codedHeight: h, timestamp: i * dur, duration: dur });
  };
  try { frameAt(0).close(); } catch { return OK; }   // no deja crear los fotogramas de prueba: nos fiamos de isConfigSupported
  let err = null, enc = null, timer;
  const out = [];
  try {
    enc = new VideoEncoder({ output: c => out.push(c.timestamp), error: e => { err = err || e; } });
    enc.configure(cfg);
    for (let i = 0; i < PROBE_FRAMES && !err && enc.state === 'configured'; i++) {
      const f = frameAt(i);
      try { enc.encode(f, { keyFrame: i === 0 }); } finally { f.close(); }
    }
    await Promise.race([enc.flush(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(REASON_TIMEOUT)), PROBE_MS); })]);
    if (err) return { why: reasonOf(err) };
    if (!out.length) return { why: 'no devolvió ningún fotograma' };
    if (out.some((t, i) => i && t < out[i - 1])) return { why: REASON_BFRAMES };
    // Firefox en Windows (bug 2082890): a cada marca de tiempo le suma la duración del fotograma
    return { why: null, shifted: out.length === PROBE_FRAMES && out.every((t, i) => t === (i + 1) * dur) };
  } catch (e) {
    return { why: reasonOf(err || e) };
  } finally {
    clearTimeout(timer);
    try { if (enc && enc.state !== 'closed') enc.close(); } catch { /* nada */ }
  }
}

/** Los candidatos que solo cambian de nivel se prueban una vez: si falla uno, fallan todos. */
const familyOf = c => [c.codec.slice(0, 9), c.hardwareAcceleration || '', c.latencyMode || '', c.framerate || ''].join('|');

/**
 * El primer config de cands que el navegador dice admitir y que de verdad codifica (devuelve el config normalizado
 * de isConfigSupported). null si no admite ninguno; si admite alguno pero todos fallan al probarlos, lanza el error
 * (h264 = true) con el códec y el motivo del primero que falló.
 */
async function pickH264(cands) {
  const key = JSON.stringify(cands);
  if (picked.has(key)) return picked.get(key);
  const failed = new Set();
  let first = null, probes = 0;
  for (const cand of cands) {
    if (failed.has(familyOf(cand))) continue;
    let cfg = null;
    try { const r = await VideoEncoder.isConfigSupported(cand); if (r.supported) cfg = r.config || cand; } catch { /* siguiente */ }
    if (!cfg) continue;
    const { why, shifted } = await probe(cfg);
    // tardar no es fallar: un móvil lento puede tardar en arrancar el codificador, y antes se usaba sin probar
    if (!why || why === REASON_TIMEOUT) {
      if (why) console.warn('[h264] la prueba de', cand.codec, 'no respondió a tiempo; se usa igualmente');
      if (shifted) { SHIFTED.add(cfg); console.warn('[h264]', cand.codec, 'desplaza las marcas de tiempo una duración: se corrigen'); }
      picked.set(key, cfg); return cfg;
    }
    console.warn('[h264] el navegador dice que admite', cand.codec, cand.hardwareAcceleration || '', cand.latencyMode || '', 'pero falla:', why);
    failed.add(familyOf(cand));
    if (!first) first = { codec: cand.codec, why };
    if (++probes >= MAX_PROBES) break;
  }
  if (first) throw encoderError(first.codec, first.why);
  return null;
}

/**
 * avcC (AVCDecoderConfigurationRecord) arreglado si viene como lo escribe Firefox < 162 en Windows y Linux (bug 2082867):
 * el primer byte de SPS y PPS repetido (67 67 64… en vez de 67 64…) y los bits reservados a cero. Con eso el vídeo
 * solo se reproduce en Firefox (Windows: «0xc00d5212», Chrome: negro). Si está bien, devuelve el mismo objeto.
 */
function fixAvcC(desc) {
  const b = desc instanceof ArrayBuffer ? new Uint8Array(desc) : ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength) : null;
  if (!b || b.length < 8 || b[0] !== 1) return desc;
  let p = 5;
  const sets = [[], []];   // SPS, PPS
  for (const k of [0, 1]) {
    const n = k === 0 ? b[p++] & 0x1f : b[p++];
    for (let i = 0; i < n; i++) {
      if (p + 2 > b.length) return desc;
      const len = (b[p] << 8) | b[p + 1]; p += 2;
      if (!len || p + len > b.length) return desc;
      sets[k].push(b.subarray(p, p + len)); p += len;
    }
  }
  const sps0 = sets[0][0];
  // en un SPS bueno el segundo byte es el perfil (66, 77, 100…), nunca igual a la cabecera 0x67: señal fiable
  if (!sps0 || sps0.length < 5 || sps0[0] !== sps0[1] || (sps0[0] & 0x1f) !== 7) return desc;
  const strip = u => (u.length > 1 && u[0] === u[1] ? u.subarray(1) : u);
  const S = sets[0].map(strip), P = sets[1].map(strip);
  const out = [1, S[0][1], S[0][2], S[0][3], 0xFC | (b[4] & 3), 0xE0 | S.length];
  for (const u of S) out.push(u.length >> 8, u.length & 255, ...u);
  out.push(P.length);
  for (const u of P) out.push(u.length >> 8, u.length & 255, ...u);
  const rest = [...b.subarray(p)];   // perfiles High: chroma y profundidad, también con sus bits reservados a uno
  if (rest.length >= 3 && [100, 110, 122, 144].includes(S[0][1])) { rest[0] |= 0xFC; rest[1] |= 0xF8; rest[2] |= 0xF8; }
  return new Uint8Array([...out, ...rest]);
}

/**
 * output para un VideoEncoder H.264 que corrige lo que hace mal Firefox: el avcC (bug 2082867) y, si la prueba vio que
 * desplaza las marcas de tiempo (bug 2082890), se la quita. sink(chunk, meta, timestamp µs) → muxer.addVideoChunk.
 */
function avcOutput(cfg, sink) {
  const shifted = SHIFTED.has(cfg);
  return (chunk, meta) => {
    const d = meta && meta.decoderConfig && meta.decoderConfig.description;
    const fixed = d ? fixAvcC(d) : d;
    if (fixed !== d) meta = { ...meta, decoderConfig: { ...meta.decoderConfig, description: fixed } };
    sink(chunk, meta, shifted ? Math.max(0, chunk.timestamp - (chunk.duration || 0)) : chunk.timestamp);
  };
}

/** Antes de cada encode(): el error ya guardado (el del codificador, envuelto con encoderError al recibirlo) o que se
    cerró, en vez de dejar que encode() lance «must be configured first» y lo tape. */
function checkEncoder(enc, codec, err) {
  if (err) throw err;
  if (enc.state !== 'configured') throw encoderError(codec, `se cerró sin dar motivo (${enc.state})`);
}

export { pickH264, checkEncoder, encoderError, reasonOf, avcOutput, fixAvcC };
