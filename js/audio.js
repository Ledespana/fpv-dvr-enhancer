import { compress, limit, loudness } from './audio-dsp.js';
import { bActive, bRange, segments, state, store } from './estado.js';
import { makeSampleReader, updateSummary } from './exportar.js';
import { $, $$, bindPair, video } from './ui-util.js';

/* ==========================================================================
   Audio (V4): decodificación, limpieza en un Worker, escucha previa y exportación
   ========================================================================== */
const audio = { cache: new Map(), pending: new Map(), worker: null, reqId: 0, ctx: null, node: null, key: null, startCtx: 0, startSrc: 0, buffers: new Map() };
function saveAudio() { store.set('audio', state.audio); }
/** 'a' (gafas), 'b' (cámara del piloto) o null (sin audio). */
function audioSourceKey() {
  const v = $('#audioSrc').value;
  if (v === 'b') return bActive() && state.b.info && state.b.info.audio ? 'b' : null;
  if (v === 'a') return state.info && state.info.audio ? 'a' : null;
  return null;
}
function audioOffset(key) { return key === 'b' ? state.b.offset : 0; }
function rawFileId(key) { const f = key === 'b' ? state.b.file : state.file; return f ? `${key}:${f.name}:${f.size}:${f.lastModified}` : key; }
/** Identidad del audio de origen: archivo + canal elegido. */
function audioFileId(key) { return rawFileId(key) + ':' + (state.audio.channel || 'both'); }
/** Canal elegido copiado a los dos lados (p. ej. HDZero con el micro en un canal y estática en el otro). */
function pickChannel(data, ch) {
  if (!ch || ch === 'both' || data.chs.length < 2) return data;
  const c = data.chs[ch === 'L' ? 0 : 1];
  return { sr: data.sr, chs: data.chs.map(() => c) };
}
/** Opciones de limpieza (Worker). La normalización y el limitador se aplican después, sobre el tramo recortado. */
function audioOpts() { const a = state.audio; return { wind: !!a.wind, hpf: a.hpf, nr: a.nr, strength: a.strength, declick: a.declick, normalize: false }; }
function audioIsNeutral() { const a = state.audio; return !(a.nr && a.strength > 0) && !a.wind && !a.hpf && !a.normalize && (a.vol ?? 100) === 100 && !a.declick && !a.comp && (a.channel || 'both') === 'both'; }
// Funciones del DSP disponibles también en el hilo principal (sonoridad y limitador)
const DSP = { compress, loudness, limit };
/** ranges: [[t0, t1], …] en segundos de la fuente (los tramos de recorte); la sonoridad se mide sobre todos. */
function finalizeAudio(data, ranges) {
  const sr = data.sr, len = data.chs[0].length;
  const idx = ranges.map(([t0, t1]) => { const a = Math.max(0, Math.round(t0 * sr)); return [a, Math.max(a + 1, Math.min(len, Math.round(t1 * sr)))]; });
  const pick = chs => idx.length === 1 ? chs.map(c => c.subarray(idx[0][0], idx[0][1])) : chs.map(c => {
    const out = new Float32Array(idx.reduce((n, [a, b]) => n + (b - a), 0)); let o = 0;
    for (const [a, b] of idx) { out.set(c.subarray(a, b), o); o += b - a; }
    return out;
  });
  const lufsIn = DSP.loudness(pick(data.chs), sr);
  // Por debajo de −40 LUFS tras limpiar apenas queda sonido útil: subirlo solo amplificaría restos de ruido
  const tooQuiet = !isFinite(lufsIn) || lufsIn < -40;
  // Compresor: acerca las partes flojas a las fuertes; después se recupera el volumen (o se normaliza)
  let src = data.chs, lufsC = lufsIn;
  if (state.audio.comp && !tooQuiet) { src = DSP.compress(data.chs, sr, state.audio.compAmt ?? 0.5, lufsIn); lufsC = DSP.loudness(pick(src), sr); }
  let gdb = 0;
  if (state.audio.normalize && !tooQuiet) gdb = Math.max(-20, Math.min(18, -14 - lufsC));
  else if (src !== data.chs && isFinite(lufsC)) gdb = Math.max(0, Math.min(18, lufsIn - lufsC));
  // el volumen elegido, al final (después de igualar y normalizar, para que siempre se note)
  const g = Math.pow(10, gdb / 20) * (state.audio.vol ?? 100) / 100;
  const chs = src.map(c => { const o = new Float32Array(c.length); for (let i = 0; i < c.length; i++) o[i] = c[i] * g; return o; });
  DSP.limit(chs, sr, -1);
  const lufsOut = DSP.loudness(pick(chs), sr);
  return { sr, chs, stats: { lufsIn, lufsOut, gain: gdb, tooQuiet } };
}
function audioStatus(t) { $('#aStatus').textContent = t; }

/** Decodifica la pista de audio a PCM. WebCodecs primero; si no existe o falla (p. ej. el decodificador AAC
    de iOS, «InternalAudioDecoderCocoa decoding failed»), Web Audio sobre el AAC reempaquetado en ADTS. */
async function decodeAudioTrack(key) {
  const info = key === 'b' ? state.b.info : state.info, file = key === 'b' ? state.b.file : state.file;
  const A = info && info.audio;
  if (!A) throw new Error('Este vídeo no tiene audio.');
  let first = null;
  if ('AudioDecoder' in window) {
    try { return await decodeAudioWC(A, file); } catch (e) { first = e; console.warn('[audio] WebCodecs falló; se prueba Web Audio', e); }
  }
  try { return await decodeAudioWA(A, file); } catch (e) {
    console.warn('[audio] Web Audio falló', e);
    throw new Error('No se pudo decodificar el audio (' + (first ? first.message + ' / ' : '') + (e && e.message || e) + ')');
  }
}
/** Alternativa: AAC en bruto → flujo ADTS → decodeAudioData (Web Audio). */
async function decodeAudioWA(A, file) {
  const asc = A.asc;
  if (!asc || asc.length < 2) throw new Error('falta la configuración AAC');
  const obj = asc[0] >> 3, fi = ((asc[0] & 7) << 1) | (asc[1] >> 7), chCfg = (asc[1] >> 3) & 15;
  const S = A.samples, ts = A.timescale, read = makeSampleReader(file, S);
  const parts = []; let total = 0;
  for (let i = 0; i < S.length; i++) {
    const d = new Uint8Array(await read(i)), L = d.length + 7, h = new Uint8Array(7);
    h[0] = 0xFF; h[1] = 0xF1; h[2] = ((obj - 1) << 6) | (fi << 2) | (chCfg >> 2);
    h[3] = ((chCfg & 3) << 6) | (L >> 11); h[4] = (L >> 3) & 255; h[5] = ((L & 7) << 5) | 0x1F; h[6] = 0xFC;
    parts.push(h, d); total += L;
  }
  const buf = new Uint8Array(total); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  const sr = A.sampleRate, nch = Math.min(2, A.channels || 2);
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(nch, 1, sr);
  const ab = await new Promise((res, rej) => { const p = ctx.decodeAudioData(buf.buffer, res, rej); if (p && p.then) p.then(res, rej); });
  const lastS = S[S.length - 1];
  const len = Math.ceil((lastS.cts + lastS.duration) / ts * sr) + sr;
  const off = Math.round(S[0].cts / ts * sr);
  const chs = Array.from({ length: nch }, (_, c) => {
    const out = new Float32Array(len), src = ab.getChannelData(Math.min(c, ab.numberOfChannels - 1));
    out.set(src.subarray(0, Math.min(src.length, len - off)), off);
    return out;
  });
  return { sr, chs };
}
/** Decodifica la pista AAC con WebCodecs (lee solo las muestras de audio del archivo). */
async function decodeAudioWC(A, file) {
  const sr = A.sampleRate, nch = Math.min(2, A.channels), S = A.samples, ts = A.timescale;
  const lastS = S[S.length - 1];
  const len = Math.ceil((lastS.cts + lastS.duration) / ts * sr) + sr;
  const chs = Array.from({ length: nch }, () => new Float32Array(len));
  let err = null;
  const dec = new AudioDecoder({
    output: ad => {
      try {
        const off = Math.round(ad.timestamp * sr / 1e6), n = ad.numberOfFrames;
        for (let c = 0; c < nch; c++) {
          const tmp = new Float32Array(n);
          ad.copyTo(tmp, { planeIndex: Math.min(c, ad.numberOfChannels - 1), format: 'f32-planar' });
          const s0 = Math.max(0, -off), s1 = Math.min(n, len - off);
          if (s1 > s0) chs[c].set(tmp.subarray(s0, s1), off + s0);
        }
      } finally { ad.close(); }
    },
    error: e => { err = e; },
  });
  dec.configure({ codec: A.codec, sampleRate: sr, numberOfChannels: A.channels, description: A.asc });
  const read = makeSampleReader(file, S);
  for (let i = 0; i < S.length; i++) {
    if (err) throw err;
    const s = S[i];
    dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.cts * 1e6 / ts), duration: Math.round(s.duration * 1e6 / ts), data: await read(i) }));
    if (dec.decodeQueueSize > 64) await new Promise(r => setTimeout(r, 0));
  }
  await dec.flush(); dec.close();
  if (err) throw err;
  return { sr, chs };
}
function runAudioWorker(data, opt, onProgress) {
  if (!audio.worker) {
    audio.worker = new Worker(new URL('./audio-worker.js', import.meta.url), { type: 'module' });
    audio.worker.onmessage = e => { const h = audio.handlers && audio.handlers.get(e.data.id); if (h) h(e.data); };
    audio.handlers = new Map();
  }
  const id = ++audio.reqId;
  return new Promise((res, rej) => {
    audio.handlers.set(id, m => {
      if (m.progress !== undefined && !m.done) { onProgress && onProgress(m.progress); return; }
      audio.handlers.delete(id);
      if (m.error) rej(new Error(m.error)); else res({ sr: data.sr, chs: m.chs, stats: m.stats });
    });
    const copies = data.chs.map(c => c.slice());
    audio.worker.postMessage({ id, chs: copies, sr: data.sr, opt }, copies.map(c => c.buffer));
  });
}
/** Devuelve { sr, chs, stats? }: original, o limpio + normalizado sobre el tramo recortado (con caché). */
async function getAudioData(key, kind, onProgress) {
  return gateB(key, await getAudioDataRaw(key, kind, onProgress));
}
/** Recorte del piloto: sufijo de caché con su tramo ('' si se usa entero o no es el piloto). */
function bGateKey(key) {
  if (key !== 'b') return '';
  const [a, b] = bRange();
  return a > 0.01 || b < state.b.duration - 0.01 ? `|r${a.toFixed(3)}-${b.toFixed(3)}` : '';
}
const gateCache = new WeakMap();
/** Fuera de su tramo [inicio, fin], el audio del piloto se silencia (fundido de 20 ms). No toca los datos en caché. */
function gateB(key, data) {
  const gk = bGateKey(key);
  if (!gk) return data;
  const hit = gateCache.get(data);
  if (hit && hit.gk === gk) return hit.out;
  const [a, b] = bRange(), sr = data.sr, fade = Math.round(0.02 * sr);
  const i0 = Math.round(a * sr), i1 = Math.round(b * sr);
  const chs = data.chs.map(c => {
    const o = new Float32Array(c.length);
    for (let i = Math.max(0, i0); i < Math.min(c.length, i1); i++) {
      const g = Math.min(1, (i - i0) / fade, (i1 - i) / fade);
      o[i] = c[i] * g;
    }
    return o;
  });
  const out = { ...data, chs };
  gateCache.set(data, { gk, out });
  return out;
}
async function getAudioDataRaw(key, kind, onProgress) {
  if (kind === 'orig' || audioIsNeutral()) return getCleanAudio(key, 'orig', onProgress);
  const clean = await getCleanAudio(key, 'proc', onProgress);
  const off = audioOffset(key), ranges = segments().map(g => [g.a + off, g.b + off]);
  const fk = audioFileId(key) + '|' + JSON.stringify(audioOpts()) + '|' + state.audio.normalize + '|' + (state.audio.comp ? state.audio.compAmt : 'nc') + '|v' + (state.audio.vol ?? 100) + '|' + ranges.map(r => r[0].toFixed(3) + '-' + r[1].toFixed(3)).join(',');
  if (audio.final && audio.final.key === fk) return audio.final.data;
  const data = finalizeAudio(clean, ranges);
  audio.final = { key: fk, data };
  audio.buffers.delete('final');
  return data;
}
/** ¿Está ya decodificado/limpio (sin esperar)? */
function audioReady(key, kind) {
  const base = audioFileId(key);
  if (kind === 'orig' || audioIsNeutral()) return audio.cache.has(base + '|orig');
  return audio.cache.has(base + '|' + JSON.stringify(audioOpts()));
}
/** Prepara el audio en segundo plano tras cargar, para que la escucha empiece al instante. */
function prepareAudioSoon() {
  setTimeout(() => {
    const key = audioSourceKey();
    if (key && !state.playing) getAudioData(key, state.audio.ab === 'orig' ? 'orig' : 'proc', audioStatus).then(d => updateAudioInfo(key, d)).catch(() => {});
  }, 1500);
}
function finalCacheKey(key, kind) { return (kind === 'orig' || audioIsNeutral() ? audioFileId(key) + '|orig' : (audio.final ? audio.final.key : 'final')) + bGateKey(key); }
async function getCleanAudio(key, kind, onProgress) {
  const base = audioFileId(key);
  const ck = kind === 'orig' ? base + '|orig' : base + '|' + JSON.stringify(audioOpts());
  if (audio.cache.has(ck)) return audio.cache.get(ck);
  if (audio.pending.has(ck)) return audio.pending.get(ck);
  const pr = (async () => {
    let orig = audio.cache.get(base + '|orig');
    if (!orig) {
      // lo decodificado se guarda una vez por archivo; cambiar de canal no vuelve a decodificar
      const rk = rawFileId(key) + '|raw';
      let raw = audio.cache.get(rk);
      if (!raw) {
        onProgress && onProgress('Decodificando audio…');
        raw = await decodeAudioTrack(key);
        audio.cache.set(rk, raw);
      }
      orig = pickChannel(raw, state.audio.channel);
      audio.cache.set(base + '|orig', orig);
    }
    if (ck === base + '|orig') return orig;
    const r = await runAudioWorker(orig, audioOpts(), p => onProgress && onProgress(`Limpiando audio… ${Math.round(p * 100)} %`));
    // Solo se guarda el último procesado de cada fuente (ahorra memoria)
    for (const k of [...audio.cache.keys()]) if (k.startsWith(base + '|{')) { audio.cache.delete(k); audio.buffers.delete(k); }
    audio.cache.set(ck, r);
    return r;
  })();
  audio.pending.set(ck, pr);
  try { return await pr; } finally { audio.pending.delete(ck); }
}
function audioBufferFor(ck, data) {
  if (audio.buffers.has(ck)) return audio.buffers.get(ck);
  for (const k of [...audio.buffers.keys()]) if (!k.endsWith('|orig')) audio.buffers.delete(k);
  const b = audio.ctx.createBuffer(data.chs.length, data.chs[0].length, data.sr);
  data.chs.forEach((c, i) => b.copyToChannel(c, i));
  audio.buffers.set(ck, b);
  return b;
}
function stopListen() {
  if (audio.node) { try { audio.node.stop(); } catch (e) { /* ya parado */ } audio.node.disconnect(); audio.node = null; }
}
/** Etiqueta corta del botón de sonido en el transporte. */
function sndLabel(t) { $('#sndLabel').textContent = t; }
function refreshSndLabel() {
  if (!state.listen) { sndLabel('Sonido'); $('#vu').classList.add('hidden'); return; }
  $('#vu').classList.remove('hidden');
  const key = audioSourceKey();
  sndLabel(!state.vw || !state.info ? 'Sonido' : !key ? 'Sin audio' : state.audio.ab === 'orig' || audioIsNeutral() ? 'Original' : 'Limpio');
}
/** Medidor de nivel mientras se escucha. */
function vuLoop() {
  if (!state.listen) { $('#vuBar').style.width = '0'; return; }
  if (audio.analyser) {
    const d = audio.vuBuf || (audio.vuBuf = new Float32Array(audio.analyser.fftSize));
    audio.analyser.getFloatTimeDomainData(d);
    let e = 0; for (let i = 0; i < d.length; i++) e += d[i] * d[i];
    const db = 10 * Math.log10(e / d.length + 1e-10);
    audio.level = db;
    $('#vuBar').style.width = Math.max(0, Math.min(100, (db + 60) / 60 * 100)) + '%';
  }
  requestAnimationFrame(vuLoop);
}
let listenGen = 0;
/** (Re)arranca la escucha en la posición actual del vídeo. */
async function startListen() {
  stopListen();
  const gen = ++listenGen;
  if (!state.listen || !state.playing) return;
  const key = audioSourceKey();
  if (!key) { audioStatus('Sin audio: la fuente elegida no tiene sonido.'); return; }
  const kind = state.audio.ab === 'orig' ? 'orig' : 'proc';
  let data;
  if (!audioReady(key, kind)) sndLabel('Preparando…');
  try { data = await getAudioData(key, kind, audioStatus); }
  catch (e) { audioStatus('Error: ' + e.message); sndLabel('Error'); return; }
  refreshSndLabel();
  if (gen !== listenGen || !state.playing || !state.listen) return;
  updateAudioInfo(key, data);
  const buf = audioBufferFor(finalCacheKey(key, kind), data);
  const ctx = audio.ctx;
  if (ctx.state === 'suspended') await ctx.resume();
  const t = video.currentTime + audioOffset(key);
  const node = ctx.createBufferSource();
  if (!audio.analyser) { audio.analyser = ctx.createAnalyser(); audio.analyser.fftSize = 2048; audio.analyser.connect(ctx.destination); }
  node.buffer = buf; node.connect(audio.analyser);
  const when = ctx.currentTime + 0.03;
  if (t >= 0) node.start(when, Math.min(t, buf.duration)); else node.start(when - t, 0);
  audio.node = node; audio.key = key; audio.startCtx = when; audio.startSrc = t;
}
function checkListenDrift() {
  if (!audio.node || !state.playing) return;
  const exp = audio.startSrc + (audio.ctx.currentTime - audio.startCtx);
  const real = video.currentTime + audioOffset(audio.key);
  if (Math.abs(exp - real) > 0.08) startListen();
}
function fmtLufs(v) { return isFinite(v) ? v.toFixed(1) + ' LUFS' : '—'; }
function updateAudioInfo(key, data) {
  const name = key === 'b' ? 'Piloto' : 'Gafas';
  if (data.stats && data.stats.tooQuiet && state.audio.normalize) audioStatus(`${name} · tras limpiar apenas queda sonido (${fmtLufs(data.stats.lufsIn)}); no se sube para no amplificar restos de ruido. Prueba el audio del piloto o "Sin audio".`);
  else if (data.stats) audioStatus(`${name} · tramo ${fmtLufs(data.stats.lufsIn)} → ${fmtLufs(data.stats.lufsOut)}`);
  else audioStatus(`${name} · original`);
}
/** Forma de onda: original (gris) y procesado (verde azulado) del tramo recortado. */
async function drawWave() {
  const key = audioSourceKey();
  const cv = $('#aWave'), g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  if (!key) return;
  let orig, proc;
  try {
    orig = await getAudioData(key, 'orig', audioStatus);
    proc = audioIsNeutral() ? null : await getAudioData(key, 'proc', audioStatus);
  } catch (e) { audioStatus('Error: ' + e.message); return; }
  updateAudioInfo(key, proc || orig);
  const W = cv.width, H = cv.height, sr = orig.sr;
  const t0 = state.tIn + audioOffset(key), t1 = state.tOut + audioOffset(key);
  const draw = (d, color) => {
    g.fillStyle = color;
    const ch = d.chs[0], n0 = Math.round(t0 * sr), n1 = Math.round(t1 * sr), per = Math.max(1, (n1 - n0) / W);
    for (let x = 0; x < W; x++) {
      let mn = 0, mx = 0;
      const a = Math.floor(n0 + x * per), b = Math.floor(n0 + (x + 1) * per);
      for (let i = Math.max(0, a); i < Math.min(ch.length, b); i += 4) { const v = ch[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      const y0 = H / 2 - mx * H / 2, y1 = H / 2 - mn * H / 2;
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
  };
  draw(orig, '#4a5163');
  if (proc) draw(proc, '#37d6c4');
}
let audioTimer = null;
function onAudioSettingsChanged() {
  saveAudio(); refreshSndLabel();
  clearTimeout(audioTimer);
  audioTimer = setTimeout(() => {
    if (state.listen && state.playing) startListen();
    if (!$('[data-pane=audio]').classList.contains('hidden')) drawWave();
    updateSummary();
  }, 350);
}
function syncAudioUI() {
  const a = state.audio;
  $('#aNr').checked = a.nr; $('#aNorm').checked = a.normalize; $('#aDeclick').checked = a.declick; $('#aWind').checked = !!a.wind; $('#aComp').checked = !!a.comp;
  $('#audioCh').value = a.channel || 'both';
  aStrSync(a.strength); aHpfSync(a.hpf); aVolSync(a.vol ?? 100); aCompSync(a.compAmt ?? 0.5);
  $$('#aAB button').forEach(b => b.classList.toggle('active', b.dataset.ab === a.ab));
  $('#audioProc').style.opacity = $('#audioSrc').value === 'none' ? 0.4 : 1;
}
$('#aNr').addEventListener('change', e => { state.audio.nr = e.target.checked; onAudioSettingsChanged(); });
$('#aNorm').addEventListener('change', e => { state.audio.normalize = e.target.checked; onAudioSettingsChanged(); });
$('#aWind').addEventListener('change', e => { state.audio.wind = e.target.checked; onAudioSettingsChanged(); });
$('#aDeclick').addEventListener('change', e => { state.audio.declick = e.target.checked; onAudioSettingsChanged(); });
$('#aComp').addEventListener('change', e => { state.audio.comp = e.target.checked; onAudioSettingsChanged(); });
$('#audioCh').addEventListener('change', e => { state.audio.channel = e.target.value; onAudioSettingsChanged(); });
const aCompSync = bindPair($('#aCompAmt'), $('#aCompAmtNum'), () => state.audio.compAmt ?? 0.5, v => { state.audio.compAmt = v; onAudioSettingsChanged(); });
const aStrSync = bindPair($('#aStr'), $('#aStrNum'), () => state.audio.strength, v => { state.audio.strength = v; onAudioSettingsChanged(); });
const aHpfSync = bindPair($('#aHpf'), $('#aHpfNum'), () => state.audio.hpf, v => { state.audio.hpf = v; onAudioSettingsChanged(); });
const aVolSync = bindPair($('#aVol'), $('#aVolNum'), () => state.audio.vol ?? 100, v => { state.audio.vol = v; onAudioSettingsChanged(); });
$('#aAB').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.audio.ab = b.dataset.ab; syncAudioUI(); saveAudio(); refreshSndLabel();
  if (state.listen && state.playing) startListen();
});
$('#audioSrc').addEventListener('change', () => { syncAudioUI(); onAudioSettingsChanged(); refreshSndLabel(); });
$$('.tabs button').forEach(b => b.addEventListener('click', () => { if (b.dataset.tab === 'audio' && state.vw) drawWave(); }));

export {
  audio,
  audioIsNeutral,
  audioOffset,
  audioSourceKey,
  audioStatus,
  checkListenDrift,
  decodeAudioTrack,
  drawWave,
  getAudioData,
  prepareAudioSoon,
  refreshSndLabel,
  startListen,
  stopListen,
  syncAudioUI,
  updateAudioInfo,
  vuLoop,
};
