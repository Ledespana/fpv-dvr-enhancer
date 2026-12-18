import { detectCrop, measureNoise, refreshOsdMask } from './analisis.js';
import { prepareAudioSoon, refreshSndLabel } from './audio.js';
import { cropRect, loScale, sourceProfile, state } from './estado.js';
import { openModal, updateSummary } from './exportar.js';
import { removeB, syncBUI } from './piloto.js';
import { pause, startPreviewLoop, updateTimeline } from './reproduccion.js';
import { startScan } from './salud.js';
import { $, busy, eachR, initRenderers, renderer, rendererLo, toast, video } from './ui-util.js';
import { lensSync, logoCanvas, resizeView, sourceChanged, syncFormatUI } from './ui.js';
import { isTsName, looksLikeTs, tsToMp4 } from './ts.js';
import { isAviName, looksLikeAvi, aviToMp4 } from './avi.js';
import { bucket, track } from './analitica.js';

const MP4BOX_URL = new URL('./vendor/mp4box.js', import.meta.url).href;   // mp4box 0.5.3, incluido (sin depender de la CDN)

/* ==========================================================================
   Carga del vídeo
   ========================================================================== */
const MAX_SIZE = 4 * 1024 ** 3;
// Android: con «accept» solo de vídeo, Chrome abre el selector de fotos del sistema, que solo enseña lo que la galería
// reconoce: ni los AVI ni los .ts de las gafas, ni lo que hay en un lector de tarjetas USB. Sin filtro abre el
// explorador de archivos; el formato lo comprueba loadFile (y el del vídeo de la cámara, useCameraVideo).
if (/Android/i.test(navigator.userAgent)) for (const id of ['#fileInput', '#camInput']) $(id).removeAttribute('accept');
$('#btnPick').addEventListener('click', () => $('#fileInput').click());
$('#btnOpen').addEventListener('click', () => $('#fileInput').click());
// tocar la zona de soltar también abre el selector (en móvil no se puede arrastrar)
$('#drop').addEventListener('click', e => { if (!e.target.closest('button, a')) $('#fileInput').click(); });
$('#fileInput').addEventListener('change', e => { const f = e.target.files[0]; if (f) loadFile(f); e.target.value = ''; });
(() => {
  const vp = $('#viewport'), drop = $('#drop');
  let depth = 0;
  vp.addEventListener('dragenter', e => { e.preventDefault(); depth++; drop.classList.remove('hidden'); drop.classList.add('over'); });
  vp.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; drop.classList.remove('over'); if (state.vw) drop.classList.add('hidden'); } });
  vp.addEventListener('dragover', e => e.preventDefault());
  vp.addEventListener('drop', e => {
    e.preventDefault(); depth = 0; drop.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) loadFile(f); else if (state.vw) drop.classList.add('hidden');
  });
})();

async function loadFile(file, opts = {}) {
  const orig = file;   // el archivo elegido (un AVI o un .ts se sustituyen por el MP4 convertido)
  const ext = (file.name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || '?').toLowerCase();
  // .ts de las gafas (HDZero y otras): se convierte a MP4 en el navegador, sin recomprimir
  if (isTsName(file.name) || (!/\.(mp4|mov|m4v)$/i.test(file.name) && await looksLikeTs(file).catch(() => false))) {
    if (file.size > MAX_SIZE) { toast('El archivo supera 4 GB. Recórtalo antes (por ejemplo con ffmpeg -ss/-to -c copy).', 'error', 'Archivo demasiado grande'); return; }
    busy(true, 'Preparando el vídeo .ts… 0 %');
    try {
      file = await tsToMp4(file, p => busy(true, `Preparando el vídeo .ts… ${Math.round(p * 100)} %`));
    } catch (e) {
      busy(false); console.error(e); toast(e.message, 'error', 'No se pudo leer el .ts'); return;
    }
  }
  // .avi de gafas y DVR baratos (MJPEG): se convierte a MP4 en el navegador (cada fotograma es un JPEG)
  else if (isAviName(file.name) || (!/\.(mp4|mov|m4v)$/i.test(file.name) && await looksLikeAvi(file).catch(() => false))) {
    if (file.size > MAX_SIZE) { toast('El archivo supera 4 GB. Recórtalo antes (por ejemplo con ffmpeg -ss/-to -c copy).', 'error', 'Archivo demasiado grande'); return; }
    busy(true, 'Preparando el vídeo AVI… 0 %');
    try {
      file = await aviToMp4(file, p => busy(true, `Preparando el vídeo AVI… ${Math.round(p * 100)} %`));
      if (file.warning) toast(file.warning, 'warn', 'Audio', 10000);   // p. ej. sin sonido: el navegador no codifica AAC
    } catch (e) {
      busy(false); console.error(e); toast(e.message, 'error', 'No se pudo leer el AVI'); return;
    }
  }
  if (!/^video\//.test(file.type) && !/\.(mp4|mov|m4v)$/i.test(file.name)) {
    toast('Usa un MP4, MOV, TS o AVI de las gafas.', 'error', 'Formato no soportado'); return;
  }
  if (file.size > MAX_SIZE) {
    toast('El archivo supera 4 GB. Recórtalo antes (por ejemplo con ffmpeg -ss/-to -c copy).', 'error', 'Archivo demasiado grande'); return;
  }
  track('video_load', { ext, size_mb: bucket(file.size / 1e6, [50, 200, 500, 1000, 2000]) });
  pause();
  // Vídeo nuevo tras otro: lo que es de ese vídeo (o de esa cámara) empieza de cero; las preferencias (estilo,
  // efectos, formato, logo, textos, audio, calidad) se mantienen y se avisa de cuáles (keptSummary)
  const prevFile = state.file, restyle = !!prevFile && state.ui.custom;
  if (prevFile) {
    if (state.b.url) removeB();                                   // la cámara del piloto era de otro vuelo
    state.fmt.zoom = 1; state.fmt.panX = 0; state.fmt.panY = 0;    // encuadre
    state.lens = 0; lensSync(0);                                  // la lente es de la cámara
    if (restyle) state.ui.custom = false;                         // ajustes finos (como en la app)
  }
  if (!state.ui.custom) state.ui.auto = true;   // cada vídeo nuevo: Señal elegida por el análisis
  if (state.url) URL.revokeObjectURL(state.url);
  state.file = file; state.url = URL.createObjectURL(file); state.info = null;
  // fecha del archivo elegido (la exportación de la ruta en GPX la usa si el MP4 no trae la suya o es una conversión)
  state.fileDate = { modified: orig.lastModified || null, converted: file !== orig };
  // otro vídeo: sin telemetría, salvo al poner el vídeo de la cámara en lugar del DVR (telemetria.js)
  state.tele = opts.tele || { file: null, name: '', off: 0, status: 'idle', conf: 0 }; dispatchEvent(new Event('tele'));
  $('#fileName').innerHTML = '<b></b> · ' + (file.size / 1024 ** 2).toFixed(0) + ' MB';
  $('#fileName b').textContent = file.name;
  busy(true, 'Cargando vídeo…');
  try {
    await new Promise((res, rej) => {
      const ok = () => { cleanup(); res(); };
      const ko = () => { cleanup(); rej(new Error('decode')); };
      const cleanup = () => { video.removeEventListener('loadeddata', ok); video.removeEventListener('error', ko); };
      video.addEventListener('loadeddata', ok); video.addEventListener('error', ko);
      video.src = state.url; video.load();
    });
  } catch (e) {
    busy(false);
    showPlaybackError();
    return;
  }
  state.vw = video.videoWidth; state.vh = video.videoHeight; state.duration = video.duration;
  state.tIn = 0; state.tOut = state.duration;
  state.segs = [{ a: 0, b: state.duration }]; state.segOrder = null; state.seg = 0; state.tRate = 1; video.playbackRate = 1;
  // Metadatos del contenedor (fps, códec) y compatibilidad de WebCodecs
  // (se espera: los análisis siguientes decodifican con WebCodecs usando el índice del MP4)
  await probeContainer(file).catch(err => console.warn(err));
  // ¿Vídeo digital? Se pone la fuente Digital (sin análisis de la señal ni limpieza analógica). Si no lo parece y
  // la fuente era Digital (del vídeo anterior), vuelve a Analógico.
  const dig = looksDigital(file, state.info), prevSource = state.ui.source;
  if (dig && prevSource !== 'digital' && prevSource !== 'none') state.ui.source = 'digital';
  else if (!dig && prevSource === 'digital') state.ui.source = 'analog';
  busy(true, 'Detectando barras y midiendo ruido…');
  await detectCrop();
  // DJI O4 (no Pro) sin OSD: 1440×1080, ya contrastada y saturada. La lente no depende de la cámara: la corrección
  // del ojo de pez la elige el usuario
  const o4 = dig === 'DJI' && state.vw === 1440 && state.vh === 1080, prevCamera = state.camera;
  state.camera = o4 ? 'o4' : null;   // perfil de la O4: estilos más suaves (derivedSettings)
  await measureNoise();
  try {
    initRenderers();
    const ws = sourceProfile().ws;   // AVI de 480 líneas: se procesa a 720 (perfil de la fuente)
    renderer.setSource(state.vw, state.vh, cropRect(), ws);
    rendererLo.setSource(state.vw, state.vh, cropRect(), loScale(ws));
    eachR(r => { r.maxBlack = state.maxBlack; });
    if (state.lut) eachR(r => r.setLut(state.lut.data, state.lut.n));   // LUT del modo Digital ya cargado
    eachR(r => r.setLogo(logoCanvas));
  } catch (e) {
    busy(false); toast(e.message, 'error', 'Error de GPU', 15000); console.error(e); return;
  }
  $('#drop').classList.add('hidden');
  $('#canvasWrap').classList.remove('hidden');
  $('#btnExport').disabled = false;
  if (state.ui.source !== prevSource || state.camera !== prevCamera || restyle) {
    sourceChanged();
    if (dig && state.ui.source === 'digital' && state.ui.source !== prevSource) toast(`Vídeo digital (${dig}): modo Digital, sin análisis de la señal. Si es analógico, elige «Analógico» en Fuente.`, 'info', 'Fuente', 9000);
  }
  const kept = prevFile ? keptSummary() : '';
  if (kept) toast(`Del vídeo anterior se mantienen: ${kept}. Lo demás (tramos, zoom, cámara del piloto, lente y ajustes finos) empieza de cero.`, 'info', 'Ajustes', 9000);
  if (o4 && prevCamera !== 'o4' && !(state.lens > 0)) toast('DJI O4: estilos más suaves (ya sale contrastada y saturada). Lente muy angular: en Formato → Lente puedes enderezar el ojo de pez.', 'info', 'Lente', 10000);
  syncFormatUI(); resizeView(); updateTimeline(); updateSummary(); syncBUI();
  prepareAudioSoon();
  setTimeout(refreshOsdMask, 300);
  setTimeout(() => { const wait = () => (state.info || state.decoderOk === false) ? startScan() : setTimeout(wait, 300); wait(); }, 2500);
  busy(false);
  startPreviewLoop(Math.min(1, state.duration / 3));
}

/** Preferencias que pasan de un vídeo al siguiente y no son las de partida (para el aviso al cargar). */
function keptSummary() {
  const parts = [], ui = state.ui, num = v => String(+v.toFixed(2)).replace('.', ',');
  const STY = { natural: 'Natural', vivid: 'Vivid', retro: 'Retro' };
  if (ui.style !== 'natural' || ui.amt !== 1) parts.push(`${STY[ui.style] || ui.style}${ui.amt !== 1 ? ` ${Math.round(ui.amt * 100)} %` : ''}`);
  if (ui.source === 'digital' && state.nd > 0) parts.push(`filtro ND ${num(state.nd)}`);
  if (ui.source === 'digital' && state.dn > 0) parts.push(`reducir grano ${num(state.dn)}`);
  if (ui.source === 'digital' && state.glow > 0) parts.push(`${state.glowType === 'halo' ? 'halación' : 'mist'} ${num(state.glow)}`);
  const FMT = { '16x9': '16:9', '4x3': '4:3', '9x16': '9:16', '4x5': '4:5' };
  if (FMT[state.fmt.format]) parts.push(`formato ${FMT[state.fmt.format]}`);
  if (state.logo && state.logo.on) parts.push('logo');
  const nt = (state.texts || []).filter(t => t && (t.kind === 'sticker' ? t.src : (t.text || '').trim())).length;
  if (nt) parts.push(nt === 1 ? '1 texto o pegatina' : `${nt} textos o pegatinas`);
  return parts.join(' · ');
}

/** ¿Parece vídeo digital? Devuelve el motivo (para el aviso) o ''. Los DVR analógicos no pasan de 1080p ni de 60 fps. */
function looksDigital(file, info) {
  const n = (file && file.name) || '', V = info && info.video;
  if (/^DJI_/i.test(n)) return 'DJI';
  if (/^Avatar/i.test(n)) return 'Walksnail';
  if (V && Math.min(V.width, V.height) > 1080) return `${V.width}×${V.height}`;
  if (V && (V.fps || 0) >= 90) return `${Math.round(V.fps)} fps`;
  return '';
}

function ffmpegCmd() {
  const n = state.file ? state.file.name : 'entrada.mp4';
  const base = n.replace(/\.[^.]+$/, '');
  return `ffmpeg -i "${n}" -c:v libx264 -preset slow -crf 12 -pix_fmt yuv420p -c:a copy "${base}_h264.mp4"`;
}
function showPlaybackError() {
  openModal('Tu navegador no puede decodificar este vídeo',
    'Probablemente es H.265/HEVC y este equipo no tiene decodificación por hardware en el navegador. Conviértelo a H.264 con ffmpeg y vuelve a cargarlo:',
    { cmd: ffmpegCmd(), closeLabel: 'Cerrar' });
  $('#drop').classList.remove('hidden');
}

/** Lee solo ftyp+moov (no todo el archivo) y extrae pistas y tablas de muestras. */
async function demux(file) {
  const mod = await import(MP4BOX_URL);
  const MP4Box = mod.default && mod.default.createFile ? mod.default : mod;
  let pos = 0;
  const parts = [];
  let hasMoof = false;
  while (pos < file.size) {
    const h = new DataView(await file.slice(pos, pos + 16).arrayBuffer());
    if (h.byteLength < 8) break;
    let size = h.getUint32(0);
    const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    if (size === 1) size = Number(h.getBigUint64(8));
    else if (size === 0) size = file.size - pos;
    if (size < 8) break;
    if (type === 'ftyp' || type === 'moov') parts.push(await file.slice(pos, pos + size).arrayBuffer());
    if (type === 'moof') hasMoof = true;
    pos += size;
  }
  if (!parts.some(b => new Uint8Array(b, 4, 4).every((c, i) => c === 'moov'.charCodeAt(i)))) throw new Error('No se encontró el índice (moov) del MP4. ¿Archivo incompleto?');
  if (hasMoof) throw new Error('MP4 fragmentado: conviértelo antes con ffmpeg.');
  const total = parts.reduce((a, b) => a + b.byteLength, 0);
  const buf = new Uint8Array(total);
  let o = 0; for (const p of parts) { buf.set(new Uint8Array(p), o); o += p.byteLength; }
  const ab = buf.buffer; ab.fileStart = 0;
  const f = MP4Box.createFile();
  const info = await new Promise((res, rej) => {
    f.onReady = res; f.onError = rej;
    f.appendBuffer(ab); f.flush();
    setTimeout(() => rej(new Error('No se pudo leer el MP4.')), 8000);
  });
  const vt = info.videoTracks[0];
  if (!vt) throw new Error('El archivo no tiene pista de vídeo.');
  /** Aplica la edit list (elst): los MP4 con B-frames retrasan la presentación unos ms; sin esto
      la pista sale desplazada respecto a lo que muestra el reproductor. */
  const applyEdit = trak => {
    let shift = 0;
    try { const e = trak.edts.elst.entries.find(x => x.media_time >= 0); if (e) shift = e.media_time; } catch (err) { shift = 0; }
    if (shift) for (const smp of trak.samples) smp.cts -= shift;
  };
  const vtrak = f.getTrackById(vt.id);
  applyEdit(vtrak);
  let description;
  for (const e of vtrak.mdia.minf.stbl.stsd.entries) {
    const box = e.avcC || e.hvcC || e.vpcC || e.av1C;
    if (box) {
      const ds = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
      box.write(ds);
      description = new Uint8Array(ds.buffer, 8);
    }
  }
  const out = {
    // fecha de creación del MP4 (mvhd; en las gafas DJI, el inicio de la grabación); null si no la trae (1904/1970)
    created: info.created instanceof Date && info.created.getTime() > Date.UTC(2010, 0, 1) ? info.created.getTime() : null,
    video: {
      codec: vt.codec, width: vt.video.width, height: vt.video.height, timescale: vt.timescale,
      samples: vtrak.samples, description, fps: vt.nb_samples / (vt.duration / vt.timescale),
      rotation: (() => { const m = vt.matrix; if (!m) return 0; const r = Math.round(Math.atan2(m[1], m[0]) * 180 / Math.PI); return ((r % 360) + 360) % 360; })(),
    },
    audio: null,
  };
  const at = info.audioTracks[0];
  if (at) {
    const atrak = f.getTrackById(at.id);
    applyEdit(atrak);
    let asc = null;
    try { asc = atrak.mdia.minf.stbl.stsd.entries[0].esds.esd.descs[0].descs[0].data; } catch (e) { asc = null; }
    // MOV de iPhone/QuickTime: el esds va dentro de una caja 'wave' que mp4box no interpreta
    if (!asc) asc = findAscInMoov(buf);
    if (!asc && /^mp4a/.test(at.codec)) asc = makeAacLcAsc(at.audio.sample_rate, at.audio.channel_count);
    if (asc) asc = new Uint8Array(asc);
    let acodec = at.codec;
    if (acodec === 'mp4a' && asc) acodec = 'mp4a.40.' + (asc[0] >> 3);
    out.audio = {
      codec: acodec, sampleRate: at.audio.sample_rate, channels: at.audio.channel_count,
      timescale: at.timescale, samples: atrak.samples, asc,
    };
  }
  return out;
}

/** Busca una caja 'esds' en el moov y devuelve su AudioSpecificConfig (descriptor 0x05). */
function findAscInMoov(buf) {
  const len = d => { let n = 0, i = 0, b; do { b = buf[d.p++]; n = (n << 7) | (b & 0x7f); i++; } while (b & 0x80 && i < 4); return n; };
  for (let i = 4; i + 8 < buf.length; i++) {
    if (buf[i] !== 0x65 || buf[i + 1] !== 0x73 || buf[i + 2] !== 0x64 || buf[i + 3] !== 0x73) continue;   // 'esds'
    try {
      const d = { p: i + 8 };                 // tipo + versión/flags
      if (buf[d.p++] !== 0x03) continue;      // ES_Descriptor
      len(d); d.p += 2;
      const fl = buf[d.p++];
      if (fl & 0x80) d.p += 2;
      if (fl & 0x40) d.p += 1 + buf[d.p];
      if (fl & 0x20) d.p += 2;
      if (buf[d.p++] !== 0x04) continue;      // DecoderConfigDescriptor
      len(d); d.p += 13;
      if (buf[d.p++] !== 0x05) continue;      // DecoderSpecificInfo = AudioSpecificConfig
      const n = len(d);
      if (n > 0 && n < 64) return buf.slice(d.p, d.p + n);
    } catch (e) { /* siguiente coincidencia */ }
  }
  return null;
}
/** AudioSpecificConfig de AAC-LC (último recurso). */
function makeAacLcAsc(sr, ch) {
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const fi = Math.max(0, rates.indexOf(sr));
  return new Uint8Array([(2 << 3) | (fi >> 1), ((fi & 1) << 7) | ((ch & 0xf) << 3)]);
}

async function probeContainer(file) {
  const compat = [];
  try {
    const info = await demux(file);
    if (state.file !== file) return;
    state.info = info;
    // Con audio (AAC, el que se puede exportar), se usa; sin él, «Sin audio». El del piloto, si está elegido, se respeta.
    const src = $('#audioSrc');
    if (src.value !== 'b') {
      const v = info.audio && /^mp4a/.test(info.audio.codec) && info.audio.asc ? 'a' : 'none';
      if (src.value !== v) { src.value = v; src.dispatchEvent(new Event('change')); }
    }
    refreshSndLabel();
    if (isFinite(info.video.fps) && info.video.fps > 10) state.fps = Math.round(info.video.fps * 100) / 100;
    const isHevc = /^(hvc1|hev1)/.test(info.video.codec);
    const pill = $('#codecPill');
    pill.classList.remove('hidden');
    pill.textContent = `${isHevc ? 'H.265' : /^avc/.test(info.video.codec) ? 'H.264' : info.video.codec} · ${Math.round(state.fps)} fps`;
    let decOk = false;
    if ('VideoDecoder' in window) {
      try {
        const r = await VideoDecoder.isConfigSupported({ codec: info.video.codec, codedWidth: info.video.width, codedHeight: info.video.height, description: info.video.description });
        decOk = !!r.supported;
      } catch (e) { decOk = false; }
    }
    state.decoderOk = decOk;
    pill.className = 'pill ' + (decOk ? 'ok' : 'warn');
    pill.title = decOk ? 'Exportación fotograma a fotograma con WebCodecs' : 'WebCodecs no puede decodificar este códec: se usará grabación en tiempo real';
    compat.push(['Decodificador', decOk ? 'WebCodecs ✓' : 'no disponible']);
    compat.push(['Audio', info.audio ? (info.audio.codec + ' · ' + info.audio.sampleRate + ' Hz') : 'sin audio']);
    if (!decOk) toast('Este navegador no decodifica ' + (isHevc ? 'HEVC' : info.video.codec) + ' con WebCodecs. La exportación usará el modo en tiempo real (más lento). Para máxima calidad, convierte antes a H.264.', 'warn', 'Aviso de compatibilidad', 10000);
  } catch (e) {
    state.decoderOk = false;
    compat.push(['Contenedor', e.message]);
    toast(e.message, 'warn', 'No se pudo analizar el MP4');
  }
  compat.push(['Codificador', 'VideoEncoder' in window ? 'WebCodecs ✓' : 'MediaRecorder']);
  $('#compat').innerHTML = compat.map(([k, v]) => `<dt>${k}</dt><dd title="${String(v).replace(/"/g, '')}">${v}</dd>`).join('');
  // Solo se muestra si hay algo que avisar (sin decodificador WebCodecs o sin codificador)
  $('#compatSection').classList.toggle('hidden', !!state.decoderOk && 'VideoEncoder' in window);
}

export {
  MAX_SIZE,
  demux,
  ffmpegCmd,
  loadFile,
  probeContainer,
};
