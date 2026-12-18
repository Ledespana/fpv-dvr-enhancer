import { mapGeom, prepareMap, profGeom, spdGeom } from './mapa.js';
import { render3DAt } from './mapa3d.js';
import { marks } from './poi.js';
import { osdMaskCanvas, seekTo } from './analisis.js';
import { audioIsNeutral, audioOffset, audioSourceKey, getAudioData } from './audio.js';
import { ffmpegCmd, probeContainer } from './carga.js';
import { bActive, bRange, bTimeAt, bVirtual, cropRect, exportSegments, hasSpeed, outFps, layout, outputSize, params, segments, segTotal, sourceProfile, state, store, workScaleLayout } from './estado.js';
import { uploadPreviewB } from './piloto.js';
import { Renderer } from './renderer.js';
import { pause, reprocessCurrent } from './reproduccion.js';
import { distrustAfterGlitch, glitchBands, health, shortGlitchSet } from './salud.js';
import { $, $$, DEV, fmtTime, toast } from './ui-util.js';
import { logoCanvas, logoGeom } from './ui.js';
import { OUT_SUFFIX } from './i18n.js';
import { BlobSink, aacAsc, aacEncodes, fixAacMeta } from './salida.js';
import { zipBlobs } from './zip.js';
import { avcOutput, checkEncoder, encoderError, pickH264, reasonOf } from './h264.js';
import { RAMP, segSpeedMap } from './velocidad.js';
import { renderTextCanvas } from './texto.js';
import { MOBILE, bucket, track } from './analitica.js';

const MUXER_URL = new URL('./vendor/mp4-muxer.js', import.meta.url).href;   // mp4-muxer 5.2.2, incluido (sin depender de la CDN)

/* ==========================================================================
   Exportación
   ========================================================================== */
function updateSummary() {
  if (!state.vw) { $('#exportSummary').innerHTML = '<dt>—</dt><dd>Carga un vídeo</dd>'; return; }
  const [w, h] = outputSize();
  const len = segTotal();
  // El bitrate elegido es un techo (VBR): el DVR suele comprimir por debajo, sobre todo en Máxima.
  // Sin medidas se muestra el máximo; tras exportar, se usa la proporción real medida en este equipo.
  const ratio = (store.get('realRate', {}) || {})[state.bitrate];
  const mb = (state.bitrate * (ratio || 1) + 0.2) * len / 8;
  const why = state.info ? copyBlocker() : 'codec', copy = !why;
  // En «Sin cambios» se explica qué impide la copia rápida (con el DVR de DJI suele ser el recorte automático
  // de las barras o el minimapa GPS, que la app pone sola)
  const whyText = COPY_WHY[why] || '';
  $('#fastCopySec').classList.toggle('hidden', !copy && !whyText);
  $('#fastCopyRow').classList.toggle('hidden', !copy);
  $('#fastCopyWhy').classList.toggle('hidden', copy || !whyText);
  $('#fastCopyWhy').textContent = whyText ? 'No disponible: ' + whyText + '. Sin eso, el vídeo se copia tal cual en segundos, con la calidad original.' : '';
  $('#qualSec').classList.toggle('hidden', copy && canCopy());
  const fast = copy && canCopy(), V = state.info && state.info.video;
  // copia: tamaño ≈ bitrate medio del original
  const srcMb = fast && state.file && state.duration ? state.file.size / 1e6 / state.duration * len : 0;
  const rows = fast ? [
    ['Salida', `${V.width}×${V.height} · ${Math.round(state.fps)} fps · original`],
    ['Códec', (/^(hvc1|hev1)/.test(V.codec) ? 'H.265' : 'H.264') + ' · copia sin recodificar'],
    ['Duración', fmtTime(len)],
    ['Tamaño aprox.', srcMb > 1000 ? (srcMb / 1000).toFixed(2) + ' GB' : srcMb.toFixed(0) + ' MB'],
  ] : [
    ['Salida', `${w}×${h} · ${outFps()} fps`],
    ['Códec', 'H.264 High · MP4'],
    ['Duración', fmtTime(len)],
    [ratio ? 'Tamaño aprox.' : 'Tamaño máx.', mb > 1000 ? (mb / 1000).toFixed(2) + ' GB' : mb.toFixed(0) + ' MB'],
    ['Audio', $('#audioSrc').value === 'none' ? 'sin audio' : ($('#audioSrc').value === 'b' ? 'piloto' : 'gafas') + (audioIsNeutral() ? ' · original' : ' · limpio, AAC 192k')],
    ['Archivo', (state.file?.name || '').replace(/\.[^.]+$/, '') + OUT_SUFFIX + '.mp4'],
  ];
  // Varios tramos: un archivo por tramo, todos en un ZIP
  const nSegs = segments().length, split = nSegs > 1 && splitOn();
  $('#splitSec').classList.toggle('hidden', nSegs < 2);
  if (split) {
    const i = rows.findIndex(r => r[0] === 'Archivo'), row = ['Archivos', `${nSegs} vídeos en un ZIP`];
    if (i >= 0) rows[i] = row; else rows.push(row);
  }
  $('#exportSummary').innerHTML = rows.map(([k]) => `<dt>${k}</dt><dd></dd>`).join('');
  $$('#exportSummary dd').forEach((dd, i) => { dd.textContent = rows[i][1]; dd.title = rows[i][1]; });
}

let exportJob = null;
/* Un archivo por tramo: se exporta cada tramo por separado (como si fuera el único) y se juntan en un ZIP.
   collector: { i, n, files } mientras dura; finishDownload guarda ahí cada vídeo en vez de descargarlo. */
const splitOn = () => store.get('splitSegs', false);
let collector = null;
function openModal(title, text, opts = {}) {
  $('#modal').classList.remove('hidden');
  $('#mTitle').textContent = collector && opts.progress ? `Clip ${collector.i}/${collector.n} · ${title}` : title; $('#mText').textContent = text;
  $('#mProgress').classList.toggle('hidden', !opts.progress);
  const box = opts.cmd || opts.details;
  $('#mCmd').classList.toggle('hidden', !box); $('#mCopy').classList.toggle('hidden', !box);
  if (box) $('#mCmd').textContent = opts.details ? opts.details + (opts.cmd ? '\n\n' + opts.cmd : '') : opts.cmd;
  $('#mCopy').textContent = opts.details ? 'Copiar detalles' : 'Copiar comando';
  $('#mCancel').textContent = opts.closeLabel || 'Cancelar';
  $('#mSave').classList.toggle('hidden', !opts.save); $('#mDl').classList.toggle('hidden', !opts.save);
  $('#mSave').textContent = opts.many ? 'Guardar vídeos' : 'Guardar vídeo';
  $('#mDl').textContent = opts.many ? 'Descargar ZIP' : 'Descargar archivo';
  // aviso en móvil mientras se exporta: con la pantalla apagada el navegador congela la pestaña
  $('#mNote').classList.toggle('hidden', !(exportJob && MOBILE && opts.progress));
  setProgress(0, '', '');
}

/* Pantalla encendida durante la exportación (Screen Wake Lock: iOS 16.4+, Chrome/Edge).
   El sistema suelta el bloqueo al ocultar la pestaña; se vuelve a pedir al volver. */
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !document.hidden) {
      if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock.request('screen');
    } else if (!on && wakeLock) { const w = wakeLock; wakeLock = null; await w.release(); }
  } catch (e) { console.warn('[export] wake lock', e); }
}
document.addEventListener('visibilitychange', () => {
  if (!exportJob) return;
  if (document.hidden) exportJob.wentHidden = true;
  else keepAwake(true);
});

function closeModal() { $('#modal').classList.add('hidden'); }
function setProgress(p, fps, eta) {
  $('#mBar').style.width = (p * 100).toFixed(1) + '%';
  $('#mPct').textContent = (p * 100).toFixed(1) + '%';
  $('#mFps').textContent = fps; $('#mEta').textContent = eta;
}
$('#mCopy').addEventListener('click', () => {
  navigator.clipboard?.writeText($('#mCmd').textContent).then(() => toast('Copiado.'), () => toast('No se pudo copiar.', 'warn'));
});
$('#mCancel').addEventListener('click', () => { if (exportJob) exportJob.cancel = true; else closeModal(); });
$('#btnExport').addEventListener('click', startExport);

let lastOutBytes = 0;
function downloadBlob(blob, name) {
  lastOutBytes = blob.size;
  if (DEV && window.__noDownload) { window.__lastExport = { blob, name }; return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
/* Móvil: un enlace de descarga guarda el vídeo en Archivos (iOS) o Descargas. Con la hoja de compartir
   (Web Share) se puede «Guardar vídeo» en Fotos / Galería o mandarlo directo a Instagram, TikTok…
   Compartir exige un toque reciente del usuario, y tras exportar ya ha caducado: por eso se muestra un botón. */
let pendingSave = null;
function finishDownload(blob, name) {
  if (collector) { lastOutBytes = blob.size; collector.files.push({ blob, name }); return; }
  let file = null;
  try { file = new File([blob], name, { type: blob.type || 'video/mp4' }); } catch (_) { /* sin File */ }
  if (MOBILE && file && navigator.canShare && navigator.canShare({ files: [file] })) {
    lastOutBytes = blob.size;
    pendingSave = { blob, name, files: [file] };
    if (DEV && window.__noDownload) window.__lastExport = { blob, name };   // gancho de pruebas (solo localhost)
    openModal('Vídeo listo', 'Toca «Guardar vídeo» y elige «Guardar vídeo» (o tu galería) para tenerlo en Fotos, o compártelo directamente en Instagram, TikTok…', { closeLabel: 'Cerrar', save: true });
    return;
  }
  downloadBlob(blob, name);
  closeModal();
}
$('#mSave').addEventListener('click', async () => {
  if (!pendingSave) return;
  try {
    await navigator.share({ files: pendingSave.files });
    track('export_save', { via: 'share' });
    pendingSave = null; closeModal();
  } catch (e) {
    if (e && e.name === 'AbortError') return;   // cerró la hoja sin elegir: puede volver a intentarlo
    console.warn('[export] share', e);
    toast('No se pudo abrir el menú de compartir: se descarga el archivo.', 'warn');
    $('#mDl').click();
  }
});
$('#mDl').addEventListener('click', () => {
  if (!pendingSave) return;
  downloadBlob(pendingSave.blob, pendingSave.name);
  track('export_save', { via: 'download' });
  pendingSave = null; closeModal();
});
$('#mCancel').addEventListener('click', () => { if (!exportJob) pendingSave = null; });

function outName(ext = 'mp4') {
  const n = collector ? '-' + String(collector.i).padStart(Math.max(2, String(collector.n).length), '0') : '';   // -01, -02…
  return (state.file?.name || 'video').replace(/\.[^.]+$/, '') + OUT_SUFFIX + n + '.' + ext;
}

/** Todos los clips exportados: un ZIP (una sola descarga). En el móvil, además, la hoja de compartir con
    todos los vídeos a la vez (para «Guardar en Fotos»: un ZIP no llega a la galería). */
async function finishMany(files) {
  openModal('Preparando el ZIP…', `${files.length} vídeos en un solo archivo.`, { progress: true });
  const zip = await zipBlobs(files, { onProgress: p => setProgress(p, '', '') });
  const name = outName('zip').replace(/\.zip$/, '-clips.zip');
  if (DEV) window.__lastExportFiles = files;
  let shareFiles = null;
  try { shareFiles = files.map(f => new File([f.blob], f.name, { type: f.blob.type || 'video/mp4' })); } catch (_) { /* sin File */ }
  if (MOBILE && shareFiles && navigator.canShare && navigator.canShare({ files: shareFiles })) {
    lastOutBytes = zip.size;
    pendingSave = { blob: zip, name, files: shareFiles };
    if (DEV && window.__noDownload) window.__lastExport = { blob: zip, name };
    openModal('Vídeos listos', `Toca «Guardar vídeos» para tener los ${files.length} clips en Fotos o compartirlos. «Descargar ZIP» los baja juntos en un archivo.`, { closeLabel: 'Cerrar', save: true, many: true });
    return;
  }
  downloadBlob(zip, name);
  closeModal();
}

/** Datos para depurar un error (se muestran y se pueden copiar). */
function errorDetails(e, job) {
  const i = state.info, V = i && i.video, A = i && i.audio;
  const hex = b => b ? Array.from(b.subarray ? b : new Uint8Array(b)).slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join('') : '-';
  const [oW, oH] = state.vw ? outputSize() : [0, 0];
  return [
    `Error: ${e && e.name || 'Error'}: ${e && e.message || e}`,
    `Paso: ${job && job.stage || '-'}`,
    `Navegador: ${navigator.userAgent}`,
    `WebCodecs: VideoDecoder ${'VideoDecoder' in window ? 'sí' : 'no'} · VideoEncoder ${'VideoEncoder' in window ? 'sí' : 'no'} · AudioDecoder ${'AudioDecoder' in window ? 'sí' : 'no'} · AudioEncoder ${'AudioEncoder' in window ? 'sí' : 'no'}`,
    `Vídeo: ${V ? `${V.codec} ${V.width}×${V.height} ${V.samples.length} muestras` : '-'} · ${state.file ? (state.file.size / 1e6).toFixed(0) + ' MB' : ''}`,
    `Audio: ${A ? `${A.codec} ${A.sampleRate} Hz ${A.channels} canales asc=${hex(A.asc)}` : 'ninguno'} · fuente ${$('#audioSrc').value}`,
    `Salida: ${oW}×${oH} ${state.fps} fps ${state.bitrate} Mbps · tramos ${exportSegments().map(g => g.a.toFixed(2) + '–' + g.b.toFixed(2)).join(', ')} s`,
    `Pila: ${(e && e.stack || '').split('\n').slice(0, 4).join(' | ')}`,
  ].join('\n');
}
/** Exporta los tramos actuales (todos unidos) por la mejor vía posible. Devuelve la vía, o null si no hay ninguna. */
async function runExport(job, nSegs) {
  const canWebCodecs = 'VideoEncoder' in window && 'VideoDecoder' in window && typeof OffscreenCanvas !== 'undefined';
  lastOutBytes = 0;
  if (canWebCodecs) {
    if (!state.info) {
      openModal('Preparando…', 'Leyendo el índice del MP4.', { progress: true });
      await probeContainer(state.file);
    }
    if (state.info && canCopy()) {
      try { await exportCopy(job); }
      catch (e) { if (e.message === 'cancelado' || job.cancel) { job.cancel = true; closeModal(); toast('Exportación cancelada.', 'warn'); } else throw e; }
      return 'copy';
    }
    if (state.info && state.decoderOk) { await exportWebCodecs(job); return 'webcodecs'; }
  }
  if (typeof MediaRecorder !== 'undefined' && HTMLCanvasElement.prototype.captureStream) {
    if (!collector || collector.i === 1) {
      if (hasSpeed()) toast('Este navegador exporta en tiempo real y así no puede hacer cámara lenta: el vídeo sale a velocidad normal. Usa Chrome o Edge.', 'warn', 'Velocidad', 10000);
      if (nSegs > 1) toast(`Este vídeo se exporta grabándolo en tiempo real, y así solo se puede exportar un tramo: se exporta el ${state.seg + 1}.`, 'warn', 'Varios tramos', 10000);
    }
    await exportRealtime(job);
    return 'realtime';
  }
  return null;
}

async function startExport() {
  if (!state.vw || exportJob) return;
  pause();
  const job = exportJob = { cancel: false };
  // analítica: cuántas exportaciones empiezan, terminan o fallan (y en qué paso), sobre todo en móvil
  const tStart = performance.now(), len = segTotal(), all = exportSegments(), nSegs = all.length;   // en el orden de exportación
  const split = nSegs > 1 && splitOn();
  const ev = () => ({ quality: state.bitrate + 'Mbps', clip_s: bucket(len, [30, 60, 180, 600]), mins: +((performance.now() - tStart) / 60000).toFixed(1), segs: nSegs, split, minimap: !!mapGeom(...outputSize()), view3d: bVirtual() });
  track('export_start', ev());
  keepAwake(true);
  // un archivo por tramo: cada tramo se exporta como si fuera el único, y al final se restauran los tramos
  const saved = split ? { segs: state.segs.map(s => ({ ...s })), seg: state.seg, tIn: state.tIn, tOut: state.tOut, tRate: state.tRate } : null;
  try {
    let path = null, bytes = 0;
    if (!split) {
      path = await runExport(job, nSegs);
      bytes = lastOutBytes;
    } else {
      collector = { i: 0, n: nSegs, files: [] };
      for (const g of all) {
        collector.i++;
        state.segs = [{ a: g.a, b: g.b, r: g.r || 1 }]; state.seg = 0; state.tIn = g.a; state.tOut = g.b; state.tRate = g.r || 1;
        path = await runExport(job, 1);
        if (!path || job.cancel || !lastOutBytes) break;
        bytes += lastOutBytes;
      }
      const files = collector.files;
      collector = null;
      if (path && !job.cancel && files.length === nSegs) await finishMany(files);
      else bytes = 0;
    }
    if (!path) {
      track('export_unsupported');
      openModal('No es posible exportar en este navegador', 'Faltan WebCodecs y MediaRecorder. Usa Chrome o Edge actualizados, o convierte con ffmpeg:', { cmd: ffmpegCmd(), closeLabel: 'Cerrar' });
      return;
    }
    if (job.cancel || !bytes) { track('export_cancel', ev()); return; }
    track('export_done', { ...ev(), path, real_mbps: path === 'webcodecs' ? learnRealRate(bytes, len) : 0 });
    if (split) toast(`${nSegs} vídeos en un ZIP → ${outName('zip').replace(/\.zip$/, '-clips.zip')}`, 'info', 'Exportación completada', 9000);
  } catch (e) {
    console.error(e);
    track(job.cancel ? 'export_cancel' : 'export_fail', { ...ev(), stage: job.stage || '-', hidden: !!job.wentHidden, error: String(e && e.message || e).slice(0, 120) });
    if (job.cancel) { closeModal(); toast('Exportación cancelada.', 'warn'); }
    else if (job.wentHidden) openModal('La exportación se ha detenido', 'La pantalla se apagó o cambiaste de app, y el navegador detuvo la exportación. Vuelve a exportar dejando la pantalla encendida y esta pestaña abierta (o exporta el vuelo en tramos más cortos con Inicio y Fin).', { closeLabel: 'Cerrar', details: errorDetails(e, job) });
    else if (e instanceof RangeError || /allocation|memory|memoria/i.test(e.message)) openModal('No hay memoria suficiente', 'El equipo se ha quedado sin memoria al exportar. Cierra otras pestañas o exporta el vuelo en tramos más cortos (marca Inicio y Fin).', { closeLabel: 'Cerrar', details: errorDetails(e, job) });
    else if (e && e.h264) openModal('Este navegador no puede exportar el vídeo', e.message, { details: errorDetails(e, job), closeLabel: 'Cerrar' });
    else {
      // el comando de ffmpeg solo ayuda si el problema es decodificar el vídeo
      const videoIssue = /decod|codec|códec/i.test(e.message) && !/audio/i.test(e.message + (job.stage || ''));
      openModal('Error al exportar', videoIssue ? 'El navegador no pudo decodificar el vídeo. Copia los detalles si quieres reportarlo, o conviértelo a H.264 con ffmpeg:' : 'Copia los detalles y envíalos para poder arreglarlo:', { cmd: videoIssue ? ffmpegCmd() : '', details: errorDetails(e, job), closeLabel: 'Cerrar' });
    }
  } finally {
    collector = null;
    if (saved) Object.assign(state, saved);
    exportJob = null;
    keepAwake(false);
    reprocessCurrent();
  }
}

/** Guarda cuánto llena el codificador el bitrate elegido (real / elegido), para estimar el tamaño. */
function learnRealRate(bytes, len) {
  const real = (bytes * 8 / len / 1e6) - 0.2;   // menos el audio (~192 kbps)
  if (len >= 3) {
    const rates = store.get('realRate', {}) || {};
    const r = Math.min(1.1, Math.max(0.05, real / state.bitrate));
    rates[state.bitrate] = rates[state.bitrate] ? rates[state.bitrate] * 0.5 + r * 0.5 : r;
    store.set('realRate', rates);
    updateSummary();
  }
  return +real.toFixed(1);
}

/** Elige un perfil H.264 High (o el mejor disponible) que el codificador acepte y que de verdad codifique: Firefox puede
    decir que admite un perfil y fallar al usarlo, así que cada uno se prueba con un fotograma (js/h264.js). */
async function pickEncoder(w, h, bitrate, fps) {
  const mbps = Math.ceil(w / 16) * Math.ceil(h / 16) * fps;
  const levels = mbps <= 522240 && w * h <= 2228224 ? ['2A', '32', '33', '34'] : ['33', '34', '3C', '3D'];
  const cands = [...levels.map(l => 'avc1.6400' + l), ...levels.map(l => 'avc1.4D40' + l), ...levels.map(l => 'avc1.4240' + l)];
  const base = { width: w, height: h, bitrate, avc: { format: 'avc' } }, list = [];
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
    for (const codec of cands) list.push({ ...base, codec, framerate: fps, latencyMode: 'quality', bitrateMode: 'variable', hardwareAcceleration });
  }
  // lo básico, por si el navegador solo acepta eso (algún Firefox): sin latencyMode ni bitrateMode y con fps entero
  for (const codec of cands) list.push({ ...base, codec, framerate: Math.round(fps) });
  const cfg = await pickH264(list);
  if (!cfg) throw new Error(`El codificador H.264 del navegador no admite ${w}×${h} a ${fps} fps.`);
  return cfg;
}

/** Lector por lotes de muestras desde el File (sin cargar el archivo entero). */
function makeSampleReader(file, samples) {
  let cache = null;
  return async (i) => {
    const s = samples[i];
    if (!cache || s.offset < cache.start || s.offset + s.size > cache.end) {
      let end = s.offset + s.size, j = i;
      while (j + 1 < samples.length && samples[j + 1].offset >= s.offset && samples[j + 1].offset + samples[j + 1].size - s.offset < 8 * 1024 * 1024) { j++; end = Math.max(end, samples[j].offset + samples[j].size); }
      cache = { start: s.offset, end, buf: new Uint8Array(await file.slice(s.offset, end).arrayBuffer()) };
    }
    return cache.buf.subarray(s.offset - cache.start, s.offset - cache.start + s.size);
  };
}

/** Config del VideoDecoder para exportar: por hardware solo si de verdad decodifica. Firefox en Linux dice que sí y
    falla con el primer fotograma («EncodingError: The given encoding is not supported», Fat Shark HDO2, 28/11: la
    carga y la vista previa iban, porque no lo piden, y la exportación fallaba). Se decodifican los primeros fotogramas
    desde el primero clave; si falla, no sale ninguno o no responde, sin hardwareAcceleration (como la carga).
    Se recuerda por vídeo (V). */
const hwDecodes = new WeakMap();
async function exportDecoderConfig(V, file, extra = {}) {
  const base = { codec: V.codec, codedWidth: V.width, codedHeight: V.height, description: V.description, ...extra };
  const hw = { ...base, hardwareAcceleration: 'prefer-hardware' };
  if (!hwDecodes.has(V)) hwDecodes.set(V, probeDecoder(hw, V, file));
  return (await hwDecodes.get(V)) ? hw : base;
}
async function probeDecoder(cfg, V, file) {
  try { if (!(await VideoDecoder.isConfigSupported(cfg)).supported) return false; } catch { return false; }
  const S = V.samples, k = S.findIndex(sm => sm.is_sync);
  if (k < 0) return false;
  const read = makeSampleReader(file, S), us = t => Math.round(t * 1e6 / V.timescale);
  let err = null, out = 0, dec = null, timer;
  try {
    dec = new VideoDecoder({ output: f => { out++; f.close(); }, error: e => { err = err || e; } });
    dec.configure(cfg);
    for (let i = k; i < Math.min(S.length, k + 8) && !err && dec.state === 'configured'; i++) {
      const sm = S[i], data = await read(i);
      if (err || dec.state !== 'configured') break;
      dec.decode(new EncodedVideoChunk({ type: sm.is_sync ? 'key' : 'delta', timestamp: us(sm.cts), duration: us(sm.duration), data }));
    }
    if (!err && dec.state === 'configured') await Promise.race([dec.flush(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('no responde')), 5000); })]);
    if (err || !out) { console.warn('[export] el decodificador por hardware falla; se decodifica sin él:', err ? reasonOf(err) : 'no devolvió ningún fotograma'); return false; }
    return true;
  } catch (e) {
    console.warn('[export] el decodificador por hardware falla; se decodifica sin él:', reasonOf(err || e));
    return false;
  } finally {
    clearTimeout(timer);
    try { if (dec && dec.state !== 'closed') dec.close(); } catch { /* nada */ }
  }
}

/** WebKit (Safari, y todos los navegadores de iOS) entrega los fotogramas de VideoDecoder en orden de
    decodificación, no de presentación, si el vídeo tiene B-frames. Este búfer los reordena: retiene unos
    pocos y suelta siempre el de menor marca de tiempo. Los que llegan tarde (anteriores al último soltado) se tiran. */
const WEBKIT = /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Chromium|Edg\//.test(navigator.userAgent);
function makeReorder(emit, depth = WEBKIT ? 6 : 0) {
  const buf = []; let last = -Infinity;
  const out = f => { if (f.timestamp < last) { f.close(); return; } last = f.timestamp; emit(f); };
  return {
    push(f) {
      let i = buf.length; while (i > 0 && buf[i - 1].timestamp > f.timestamp) i--;
      buf.splice(i, 0, f);
      if (buf.length > depth) out(buf.shift());
    },
    /** Tras decoder.flush(): suelta todo lo retenido y empieza de cero (siguiente tramo). */
    drain() { while (buf.length) out(buf.shift()); last = -Infinity; },
    close() { buf.forEach(f => { try { f.close(); } catch (_) { /* ya cerrado */ } }); buf.length = 0; },
  };
}


/** Retardo inicial ("priming") del codificador AAC del navegador, medido codificando y
    decodificando un clic. Sin compensarlo, el audio exportado sale retrasado (~44 ms en Mac). */
const aacDelayCache = new Map();
async function aacEncoderDelay(cfg) {
  const key = cfg.sampleRate + ':' + cfg.numberOfChannels;
  if (aacDelayCache.has(key)) return aacDelayCache.get(key);
  let delay;
  try { delay = await measureAacDelay(cfg); } catch (e) {
    // iOS: el AudioDecoder AAC falla («InternalAudioDecoderCocoa decoding failed»). El codificador es el de
    // Apple, cuyo retardo estándar es de 2112 muestras (~44 ms a 48 kHz): se usa ese valor en vez de abortar.
    console.warn('[export] no se pudo medir el retardo AAC; se usa 2112', e);
    delay = 2112;
  }
  aacDelayCache.set(key, delay);
  return delay;
}
async function measureAacDelay(cfg) {
  const sr = cfg.sampleRate, nch = cfg.numberOfChannels, n = Math.round(sr * 0.5), at = Math.round(sr * 0.1);
  const chunks = []; let desc = null;
  const enc = new AudioEncoder({ output: (c, m) => { chunks.push(c); if (m && m.decoderConfig) desc = aacAsc(m.decoderConfig.description); }, error: () => {} });
  enc.configure(cfg);
  const buf = new Float32Array(n * nch);
  for (let c = 0; c < nch; c++) buf[c * n + at] = 0.8;
  const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: nch, timestamp: 0, data: buf });
  enc.encode(ad); ad.close();
  await enc.flush(); enc.close();
  const parts = [];
  const dec = new AudioDecoder({ output: d => {
    const tmp = new Float32Array(d.numberOfFrames);
    d.copyTo(tmp, { planeIndex: 0, format: 'f32-planar' });
    parts.push(tmp); d.close();
  }, error: () => {} });
  dec.configure({ codec: cfg.codec, sampleRate: sr, numberOfChannels: nch, description: desc || undefined });
  try { chunks.forEach(c => dec.decode(c)); await dec.flush(); } finally { if (dec.state !== 'closed') dec.close(); }
  const out = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  let best = 0, pos = at;
  for (let i = 0; i < out.length; i++) if (Math.abs(out[i]) > best) { best = Math.abs(out[i]); pos = i; }
  if (!best) throw new Error('sin salida del decodificador');
  return Math.max(0, pos - at);
}

/** Codifica en AAC el tramo [srcStart, srcStart+len) del audio procesado y lo añade al MP4 (t=0 = inicio del recorte). */
/** Partes de audio de los tramos (s): a velocidad normal, el sonido; en cámara lenta, acelerado o en las rampas,
    silencio con la duración que tienen en la salida. */
function audioParts(segs, off) {
  const out = [];
  for (const g of segs) {
    if (!g.tick) { out.push({ start: g.inUs / 1e6 + off, len: (g.outUs - g.inUs) / 1e6 }); continue; }
    const { O, r1, r2 } = g.sm, A = g.inUs, B = g.outUs, s = us => us / 1e6;
    if (r1 > 0) out.push({ start: s(A) + off, len: s(r1), out: s(O(A + r1)), mute: true });
    out.push({ start: s(A + r1) + off, len: s(B - r2 - A - r1), out: s(O(B - r2) - O(A + r1)), mute: g.r !== 1 });
    if (r2 > 0) out.push({ start: s(B - r2) + off, len: s(r2), out: s(O(B) - O(B - r2)), mute: true });
  }
  return out;
}

async function encodeProcessedAudio(pa, muxer, parts) {
  const { sr, chs } = pa.data, nch = pa.cfg.numberOfChannels;
  // El decodificador devuelve la entrada retrasada D muestras (priming del codificador). Alimentando
  // la muestra de salida i + D, la muestra decodificada j coincide con la de salida j.
  const D = await aacEncoderDelay(pa.cfg);
  // Tramos seguidos: salida [o0, o0+n) ← fuente [s0, s0+n); fundido de 5 ms en cada corte (sin chasquidos)
  // out: duración en la salida (si no, len / r); mute: en silencio (tramos y rampas a otra velocidad)
  let o = 0;
  const map = parts.map(p => {
    const r = p.r || 1, n = Math.round((p.out != null ? p.out : p.len / r) * sr);
    const m = { o0: o, n, s0: Math.round(p.start * sr), mute: p.mute != null ? p.mute : r !== 1 };
    o += n; return m;
  });
  const total = o, FADE = Math.round(sr * 0.005), multi = map.length > 1;
  const srcAt = (src, k) => {
    if (k < 0 || k >= total) return 0;
    let lo = 0, hi = map.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (map[mid].o0 <= k) lo = mid; else hi = mid - 1; }
    const m = map[lo], r = k - m.o0, si = m.s0 + r;
    if (m.mute) return 0;
    let v = si >= 0 && si < src.length ? src[si] : 0;
    if (multi) { const e = Math.min(r, m.n - 1 - r); if (e < FADE) v *= e / FADE; }
    return v;
  };
  let err = null;
  const enc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, fixAacMeta(meta)), error: e => { err = e; } });
  enc.configure(pa.cfg);
  const BL = 4096;
  for (let i = 0; i < total; i += BL) {
    if (err) throw err;
    const n = Math.min(BL, total - i);
    const buf = new Float32Array(n * nch);
    for (let c = 0; c < nch; c++) {
      const src = chs[Math.min(c, chs.length - 1)];
      for (let j = 0; j < n; j++) buf[c * n + j] = srcAt(src, i + j + D);
    }
    const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: nch, timestamp: Math.round(i / sr * 1e6), data: buf });
    enc.encode(ad); ad.close();
    if (enc.encodeQueueSize > 32) await new Promise(r => setTimeout(r, 0));
  }
  await enc.flush(); enc.close();
  if (err) throw err;
}

/** Fuente de fotogramas de la cámara del piloto para la exportación:
    decodifica bajo demanda y devuelve el fotograma visible en el instante pedido. */
async function makeBSource(startUs) {
  const V = state.b.info.video, ts = V.timescale, S = V.samples;
  const us = s => Math.round(s.cts * 1e6 / ts);
  const first = us(S[0]), last = us(S[S.length - 1]);
  const t0 = Math.min(last, Math.max(first, startUs));
  let idx = 0;
  for (let i = 0; i < S.length; i++) { if (us(S[i]) > t0) break; if (S[i].is_sync) idx = i; }
  const queue = [];
  let waiters = [], err = null, flushed = false;
  const wake = () => { const w = waiters; waiters = []; w.forEach(r => r()); };
  // en orden de presentación aunque el decodificador (WebKit) los entregue en orden de decodificación
  const dec = new VideoDecoder({ output: f => { let i = queue.length; while (i > 0 && queue[i - 1].timestamp > f.timestamp) i--; queue.splice(i, 0, f); wake(); }, error: e => { err = e; wake(); } });
  const cfg = await exportDecoderConfig(V, state.b.file);
  try { if (!(await VideoDecoder.isConfigSupported(cfg)).supported) throw new Error(); }
  catch (e) { throw new Error('Este navegador no puede decodificar el vídeo de la cámara del piloto (' + V.codec + '). Conviértelo a H.264.'); }
  dec.configure(cfg);
  const read = makeSampleReader(state.b.file, S);
  const wait = () => new Promise(r => { waiters.push(r); dec.addEventListener('dequeue', wake, { once: true }); setTimeout(r, 100); });
  return {
    async frameAt(t) {
      t = Math.min(last, Math.max(first, t));
      for (;;) {
        if (err) throw err;
        while (queue.length >= 2 && queue[1].timestamp <= t) queue.shift().close();
        if (queue.length && (queue[queue.length - 1].timestamp >= t || flushed)) return queue[0];
        if (idx < S.length) {
          if (dec.decodeQueueSize >= 4) { await wait(); continue; }
          const sm = S[idx];
          const data = await read(idx);
          dec.decode(new EncodedVideoChunk({ type: sm.is_sync ? 'key' : 'delta', timestamp: us(sm), duration: Math.round(sm.duration * 1e6 / ts), data }));
          idx++;
          if (queue.length === 0 || dec.decodeQueueSize >= 2) await wait();
        } else if (!flushed) { await dec.flush(); flushed = true; }
        else return queue[0] || null;
      }
    },
    close() { queue.forEach(f => { try { f.close(); } catch (e) { /* ya cerrado */ } }); try { if (dec.state !== 'closed') dec.close(); } catch (e) { /* nada */ } },
  };
}

/* ==========================================================================
   Exportación rápida: recortar sin recodificar
   Si la imagen no cambia en nada (fuente «Sin cambios», formato Original sin recorte, sin cámara del piloto,
   texto, logo ni minimapa), el vídeo se copia tal cual entre los cortes: segundos en vez de minutos, con la
   calidad y la resolución originales (un 4K sigue en 4K). Cada tramo empieza en el fotograma clave anterior
   a su inicio (no se puede empezar a mitad de un grupo de fotogramas sin recodificar).
   ========================================================================== */
/** Motivo por el que no se puede copiar sin recodificar, o '' si se puede. */
const COPY_WHY = {
  format: 'el formato no es «Original» o hay zoom, proporción cambiada o corrección de lente (pestaña Formato)',
  crop: 'hay recorte de barras (Formato → Recorte de barras: ponlo a 0)',
  pilot: 'hay cámara del piloto',
  overlay: 'hay texto, pegatinas o logo',
  map: 'el minimapa GPS está activado (pestaña GPS)',
  speed: 'hay tramos a otra velocidad',
  fps: 'has elegido exportar a 30 fps',
};
function copyBlocker() {
  const V = state.info && state.info.video;
  if (state.ui.source !== 'none') return 'source';
  if (!V || !/^(avc[13]|hvc1|hev1)\./.test(V.codec || '') || !V.description) return 'codec';
  const f = state.fmt, c = state.crop;
  if (f.format !== 'orig' || (f.aspect && f.aspect !== 'native') || (f.zoom || 1) !== 1 || f.chromaShift || state.lens > 0) return 'format';
  if (c && (c.l || c.r || c.t || c.b)) return 'crop';
  if (bActive()) return 'pilot';
  if (state.logo.on || (state.texts || []).some(t => t && (t.kind === 'sticker' ? t.src : (t.text || '').trim()))) return 'overlay';
  if (mapGeom(...outputSize()) || profGeom(...outputSize()) || spdGeom(...outputSize())) return 'map';
  if (marks.length) return 'overlay';   // marcas en el tiempo
  if (hasSpeed()) return 'speed';
  if (outFps() !== (Math.round(state.fps) || 60)) return 'fps';
  return '';
}
function canCopy() { return !copyBlocker() && state.fastCopy !== false; }

async function exportCopy(job) {
  const info = state.info, V = info.video, ts = V.timescale;
  const { Muxer, StreamTarget } = await import(MUXER_URL);
  const usOf = (s, scale) => Math.round(s.cts * 1e6 / scale);
  const dtsOf = s => Math.round(s.dts * 1e6 / ts);
  // Tramos: del fotograma clave anterior al inicio hasta el último fotograma antes del fin (en orden de
  // decodificación se incluye todo lo que hace falta para decodificarlos)
  const segs = exportSegments().filter(g => g.b - g.a > 0.05).map(g => {
    const inUs = Math.round(g.a * 1e6), outUs = Math.round(g.b * 1e6);
    let startIdx = 0;
    for (let i = 0; i < V.samples.length; i++) { if (V.samples[i].is_sync && usOf(V.samples[i], ts) <= inUs + 1000) startIdx = i; else if (usOf(V.samples[i], ts) > inUs + 1e6) break; }
    let endIdx = startIdx;
    for (let i = startIdx; i < V.samples.length; i++) if (usOf(V.samples[i], ts) < outUs) endIdx = i;
    let startUs = Infinity, endUs = 0;
    for (let i = startIdx; i <= endIdx; i++) { const s = V.samples[i], t = usOf(s, ts); startUs = Math.min(startUs, t); endUs = Math.max(endUs, t + Math.round(s.duration * 1e6 / ts)); }
    return { startIdx, endIdx, startUs, endUs };
  });
  if (!segs.length) throw new Error('No se generó ningún fotograma. Revisa el rango de recorte.');
  let base = 0;
  for (const g of segs) { g.baseUs = base; base += g.endUs - g.startUs; }
  // Retardo de decodificación (B-frames): la marca de decodificación nunca puede ir por delante de la de presentación
  let delay = 0;
  for (const g of segs) {
    const d0 = dtsOf(V.samples[g.startIdx]);
    for (let i = g.startIdx; i <= g.endIdx; i++) {
      const s = V.samples[i];
      delay = Math.max(delay, (dtsOf(s) - d0 + g.baseUs) - (usOf(s, ts) - g.startUs + g.baseUs));
    }
  }

  // Audio: AAC de las gafas, copiado tal cual o limpio (si hay ajustes de audio)
  const A = $('#audioSrc').value === 'a' && info.audio && /^mp4a/.test(info.audio.codec) && info.audio.asc ? info.audio : null;
  if ($('#audioSrc').value === 'a' && info.audio && !A) toast('El audio no es AAC; se exporta sin audio.', 'warn');
  let procAudio = null;
  if (A && !audioIsNeutral() && 'AudioEncoder' in window) {
    const c = { codec: 'mp4a.40.2', sampleRate: A.sampleRate, numberOfChannels: Math.min(2, A.channels), bitrate: 192000 };
    const ok = await aacEncodes(c);
    if (!ok && (!collector || collector.i === 1)) toast('Este navegador no puede codificar AAC: se exporta el audio original sin limpiar.', 'warn', 'Audio', 9000);
    else {
      openModal('Preparando audio…', 'Decodificando y limpiando el sonido.', { progress: true });
      job.stage = 'audio (decodificar y limpiar)';
      try { procAudio = { cfg: c, data: await getAudioData('a', 'proc', t => { $('#mText').textContent = t; }) }; }
      catch (e) { console.warn('[export] audio', e); toast('No se pudo limpiar el audio en este navegador: se exporta el audio original. (' + e.message + ')', 'warn', 'Audio', 12000); }
    }
  }

  const sink = new BlobSink();
  const hevc = /^(hvc1|hev1)/.test(V.codec);
  const muxer = new Muxer({
    target: sink.target(StreamTarget), fastStart: false, firstTimestampBehavior: 'cross-track-offset',
    video: { codec: hevc ? 'hevc' : 'avc', width: V.width, height: V.height, rotation: [0, 90, 180, 270].includes(V.rotation) ? V.rotation : 0 },
    audio: procAudio ? { codec: 'aac', sampleRate: procAudio.cfg.sampleRate, numberOfChannels: procAudio.cfg.numberOfChannels }
         : A ? { codec: 'aac', sampleRate: A.sampleRate, numberOfChannels: A.channels } : undefined,
  });
  if (procAudio) await encodeProcessedAudio(procAudio, muxer, segs.map(g => ({ start: g.startUs / 1e6 + audioOffset('a'), len: (g.endUs - g.startUs) / 1e6 })));

  job.stage = 'copiar el vídeo';
  openModal('Exportando…', `Copia rápida sin recodificar · ${V.width}×${V.height}`, { progress: true });
  const t0 = performance.now();
  const readVideo = makeSampleReader(state.file, V.samples);
  const readAudio = A && !procAudio ? makeSampleReader(state.file, A.samples) : null;
  const total = segs.reduce((n, g) => n + g.endIdx - g.startIdx + 1, 0);
  let done = 0, metaSent = false, audioMetaSent = false, lastUi = 0;
  for (const g of segs) {
    const d0 = dtsOf(V.samples[g.startIdx]), lenUs = g.endUs - g.startUs;
    let ai = 0;
    if (readAudio) while (ai < A.samples.length && usOf(A.samples[ai], A.timescale) < g.startUs) ai++;
    for (let i = g.startIdx; i <= g.endIdx; i++) {
      if (job.cancel) throw new Error('cancelado');
      const s = V.samples[i];
      const pts = usOf(s, ts) - g.startUs + g.baseUs + delay;
      const dts = dtsOf(s) - d0 + g.baseUs;
      const data = await readVideo(i);
      const meta = metaSent ? undefined : { decoderConfig: { codec: V.codec, codedWidth: V.width, codedHeight: V.height, description: V.description } };
      muxer.addVideoChunkRaw(new Uint8Array(data), s.is_sync ? 'key' : 'delta', pts, Math.round(s.duration * 1e6 / ts), meta, pts - dts);
      metaSent = true;
      // audio original hasta el instante de este fotograma
      if (readAudio) {
        const until = usOf(s, ts) - g.startUs;
        while (ai < A.samples.length) {
          const a = A.samples[ai], t = usOf(a, A.timescale) - g.startUs;
          if (t > until || t >= lenUs) break;
          const ad = await readAudio(ai);
          const am = audioMetaSent ? undefined : { decoderConfig: { codec: 'mp4a.40.2', sampleRate: A.sampleRate, numberOfChannels: A.channels, description: A.asc } };
          muxer.addAudioChunkRaw(new Uint8Array(ad), 'key', t + g.baseUs + delay, Math.round(a.duration * 1e6 / A.timescale), am);
          audioMetaSent = true;
          ai++;
        }
      }
      done++;
      const now = performance.now();
      if (now - lastUi > 150) {
        lastUi = now;
        const p = done / total, el = (now - t0) / 1000, eta = p > 0.02 ? el / p - el : NaN;
        setProgress(p, '', isFinite(eta) ? `quedan ${fmtTime(eta).replace(/\.\d+$/, '')}` : 'calculando…');
        await new Promise(r => setTimeout(r, 0));
      }
    }
    // resto del audio del tramo
    if (readAudio) {
      while (ai < A.samples.length) {
        const a = A.samples[ai], t = usOf(a, A.timescale) - g.startUs;
        if (t >= lenUs) break;
        const ad = await readAudio(ai);
        muxer.addAudioChunkRaw(new Uint8Array(ad), 'key', t + g.baseUs + delay, Math.round(a.duration * 1e6 / A.timescale), audioMetaSent ? undefined : { decoderConfig: { codec: 'mp4a.40.2', sampleRate: A.sampleRate, numberOfChannels: A.channels, description: A.asc } });
        audioMetaSent = true;
        ai++;
      }
    }
  }
  job.stage = 'cerrar el MP4';
  muxer.finalize();
  setProgress(1, '', 'listo');
  finishDownload(sink.blob('video/mp4'), outName());
  const secs = (performance.now() - t0) / 1000;
  console.log('[export]', JSON.stringify({ copy: true, frames: done, secs: +secs.toFixed(2), w: V.width, h: V.height }));
  const lead = segs[0].startUs < Math.round(exportSegments()[0].a * 1e6) - 20000 ? ` · empieza ${((Math.round(exportSegments()[0].a * 1e6) - segs[0].startUs) / 1e6).toFixed(1)} s antes (fotograma clave)` : '';
  if (!collector) toast(`Copia rápida: ${done} fotogramas en ${secs.toFixed(1)} s → ${outName()}${lead}`, 'info', 'Exportación completada', 9000);
}

async function exportWebCodecs(job) {
  const info = state.info;
  const { Muxer, StreamTarget } = await import(MUXER_URL);
  const [oW, oH] = outputSize();
  // fps: los del vídeo exportado (30 si se eligió exportar más rápido); srcFps: los del DVR
  const srcFps = Math.round(state.fps) || 60, fps = outFps();
  const bitrate = Math.round(state.bitrate * 1e6);
  const encCfg = await pickEncoder(oW, oH, bitrate, fps);

  const V = info.video, ts = V.timescale;
  const usOf = (s, scale) => Math.round(s.cts * 1e6 / scale);
  // Tramos de recorte: se exportan seguidos en un solo MP4 (mismo codificador; el tiempo de salida se acumula)
  // r: velocidad del tramo (0.5 = cámara lenta al 50 %). sm: mapa de velocidad (con rampas suaves en los cortes
  // con tramos contiguos a otra velocidad, ver velocidad.js). tick: el tramo se emite a ritmo fijo de salida, con
  // fotogramas intermedios donde va lento; los tramos normales siguen el camino de siempre (un fotograma por fotograma).
  // en el orden de exportación (el usuario puede cambiarlo): cada tramo se lee desde su fotograma clave
  const segs = exportSegments().filter(g => g.b - g.a > 0.05).map(g => ({ inUs: Math.round(g.a * 1e6), outUs: Math.round(g.b * 1e6), r: g.r || 1, ease: g.ease !== false }));
  const speedOn = segs.some(g => g.r !== 1);
  const spd = segs.map(g => ({ a: g.inUs, b: g.outUs, r: g.r, ease: g.ease }));
  // a menos fps que el DVR, todos los tramos se emiten a ritmo fijo (se toma el fotograma real más cercano)
  // blend: hyperlapse (más del 200 %): cada fotograma de salida es la media de los del DVR de su intervalo
  segs.forEach((g, i) => { g.sm = segSpeedMap(spd, i, RAMP * 1e6, 2000); g.tick = g.r !== 1 || g.sm.ramp || fps !== srcFps; g.blend = g.r > 2; });
  let base = 0;
  for (const g of segs) {
    g.baseUs = base; base += g.tick ? Math.round(g.sm.len) : g.outUs - g.inUs;
    // Arranca en el keyframe previo (con margen para calentar el filtro temporal)
    const warmUs = g.inUs - 300000;
    g.startIdx = 0;
    for (let i = 0; i < V.samples.length; i++) {
      if (usOf(V.samples[i], ts) > Math.max(0, warmUs)) break;
      if (V.samples[i].is_sync) g.startIdx = i;
    }
    // Contexto tras el corte: unos fotogramas más allá del final, para reconstruir un fallo que caiga justo
    // al final con el siguiente fotograma bueno (en vez de repetir el anterior)
    const tailUs = g.outUs + Math.round(4 * 1e6 / srcFps);
    g.endIdx = V.samples.length - 1;
    for (let i = g.startIdx; i < V.samples.length; i++) { if (usOf(V.samples[i], ts) >= tailUs) { g.endIdx = Math.min(V.samples.length - 1, i + 3); break; } }
  }
  const totalUs = base;
  // fotogramas de salida (con la velocidad de cada tramo), para la barra de progreso
  const totalFrames = Math.max(1, Math.round(segs.reduce((n, g) => n + (g.tick ? g.sm.len * fps / 1e6 : V.samples.filter(s => { const t = usOf(s, ts); return t >= g.inUs - 1000 && t < g.outUs; }).length), 0)));
  // Tramo en curso (se reasignan en cada vuelta del bucle de tramos)
  let tInUs = segs[0].inUs, tOutUs = segs[0].outUs, baseUs = 0, segFresh = true, forceKey = false, cur = segs[0];
  // Tramos a otra velocidad: último fotograma real (prevT), el que hay guardado como «anterior» para interpolar
  // (sPrevT) y el siguiente fotograma de salida por emitir (nextTick, en fotogramas desde el inicio del tramo)
  let prevT = null, sPrevT = null, nextTick = 0;
  /** Tiempo de salida (µs) de un instante t del DVR dentro del tramo en curso. */
  // nunca negativo: con 59,94 fps (cámaras DJI…) un fotograma puede caer unos µs antes del inicio del tramo (se acepta
  // hasta 1 ms antes) y el muxer rechaza las marcas negativas; si es el primero, el MP4 se queda sin configuración
  const outTs = t => (cur.tick ? Math.round(cur.sm.O(t)) : Math.max(0, t - tInUs)) + baseUs;

  // Segunda cámara
  const virtB = bVirtual();   // vuelo en 3D en lugar del vídeo del piloto
  const useB = bActive() && (!!state.b.info || virtB);
  if (bActive() && !state.b.info && !virtB) throw new Error('No se pudo leer el MP4 de la cámara del piloto, así que no se puede exportar con ella. Quítala o conviértela a MP4 H.264.');
  const offUs = Math.round(state.b.offset * 1e6);
  // Audio: de las gafas, de la cámara del piloto o ninguno. La pista se desplaza para que su t=0 sea el inicio del recorte.
  const asrc = $('#audioSrc').value;
  const srcInfo = asrc === 'b' && useB ? state.b.info : asrc === 'a' ? info : null;
  const A = srcInfo && srcInfo.audio && /^mp4a/.test(srcInfo.audio.codec) && srcInfo.audio.asc ? srcInfo.audio : null;
  if (srcInfo && srcInfo.audio && !A) toast('El audio no es AAC; se exporta sin audio.', 'warn');
  const audioFile = asrc === 'b' && useB ? state.b.file : state.file;
  const audioOff = asrc === 'b' && useB ? offUs : 0;   // tiempo de salida = t_fuente − (inicio del tramo + desfase) + base
  let audioShiftUs = tInUs + audioOff;

  // Audio procesado (V4): se limpia y se recodifica en AAC. Si no hay ajustes, se copia tal cual.
  let procAudio = null;
  const akey = A ? (asrc === 'b' ? 'b' : 'a') : null;
  // Audio del piloto recortado: no se puede copiar tal cual (sonaría fuera de su tramo), se recodifica silenciado fuera
  const pilotTrimmed = akey === 'b' && (() => { const [a, b] = bRange(); return a > 0.01 || b < state.b.duration - 0.01; })();
  if (akey && (!audioIsNeutral() || pilotTrimmed || speedOn)) {
    let cfg = null;
    if ('AudioEncoder' in window) {
      const c = { codec: 'mp4a.40.2', sampleRate: A.sampleRate, numberOfChannels: Math.min(2, A.channels), bitrate: 192000 };
      if (await aacEncodes(c)) cfg = c;
    }
    if (!cfg) toast('Este navegador no puede codificar AAC: se exporta el audio original sin limpiar.', 'warn', 'Audio', 9000);
    else {
      openModal('Preparando audio…', 'Decodificando y limpiando el sonido.', { progress: true });
      job.stage = 'audio (decodificar y limpiar)';
      try {
        const d = await getAudioData(akey, 'proc', t => { $('#mText').textContent = t; });
        procAudio = { cfg, data: d };
      } catch (e) {
        // un problema de audio nunca impide exportar: se copia el audio original sin limpiar
        console.warn('[export] audio', e);
        toast('No se pudo limpiar el audio en este navegador: se exporta el audio original. (' + e.message + ')', 'warn', 'Audio', 12000);
      }
    }
  }

  // El MP4 se escribe por trozos (archivos de varios GB sin agotar la memoria)
  const sink = new BlobSink();
  // con cámara lenta el audio original no sirve tal cual: si no se pudo rehacer, se exporta sin audio
  const rawAudio = A && !procAudio && !speedOn;
  if (A && !procAudio && speedOn) toast('Con cámara lenta hay que rehacer el audio y este navegador no puede: se exporta sin audio.', 'warn', 'Audio', 9000);
  const muxer = new Muxer({
    target: sink.target(StreamTarget), fastStart: false, firstTimestampBehavior: 'cross-track-offset',
    video: { codec: 'avc', width: oW, height: oH, frameRate: fps },
    audio: procAudio ? { codec: 'aac', sampleRate: procAudio.cfg.sampleRate, numberOfChannels: procAudio.cfg.numberOfChannels }
         : rawAudio ? { codec: 'aac', sampleRate: A.sampleRate, numberOfChannels: A.channels } : undefined,
  });
  if (procAudio) await encodeProcessedAudio(procAudio, muxer, audioParts(segs, audioOffset(akey)));

  // Renderer de exportación a resolución completa
  const off = new OffscreenCanvas(oW, oH);
  const R = new Renderer(off);
  // Escala de trabajo del perfil de la fuente (AVI de 480 líneas → 720; la BoxPro, 1)
  const ws = sourceProfile().ws;
  R.setSource(state.vw, state.vh, cropRect(), ws);
  R.maxBlack = state.maxBlack;
  R.syncStats = true;   // exportación determinista (niveles automáticos)
  R.setLogo(logoCanvas);
  R.setOverlay(renderTextCanvas(oW, oH));
  R.setOsdMask(osdMaskCanvas, osdMaskCanvas && osdMaskCanvas.profile);
  if (state.lut) R.setLut(state.lut.data, state.lut.n);   // LUT de cámara (modo Digital)
  const P = params();
  if (segs.some(g => g.r < 1)) P.motion = true;   // fotogramas intermedios de la cámara lenta (también en Digital)
  const L = layout(oW, oH);
  workScaleLayout(L, ws);
  const LG = logoGeom(oW, oH);

  let encodeError = null, decodeError = null;
  // si el muxer rechaza un trozo, se para con ese error (si no, se perdía y fallaba después al cerrar el MP4)
  const encoder = new VideoEncoder({ output: avcOutput(encCfg, (chunk, meta, ts) => { try { muxer.addVideoChunk(chunk, meta, ts); } catch (e) { encodeError = encodeError || e; } }), error: e => { encodeError = encodeError || encoderError(encCfg.codec, reasonOf(e)); } });
  encoder.configure(encCfg);
  /** encode() con el error real delante: si el codificador se ha cerrado, sale su motivo y no «must be configured first». */
  const encode = (vf, keyFrame) => {
    try { checkEncoder(encoder, encCfg.codec, encodeError); } catch (e) { vf.close(); throw e; }
    encoder.encode(vf, { keyFrame });
  };

  let audioIdx = 0, audioMetaSent = false, lenUs = tOutUs - tInUs;
  const readAudio = A ? makeSampleReader(audioFile, A.samples) : null;
  /** Coloca la lectura del audio original al inicio del tramo en curso. */
  function seekAudio() {
    audioIdx = 0;
    if (A) while (audioIdx < A.samples.length && usOf(A.samples[audioIdx], A.timescale) - audioShiftUs < 0) audioIdx++;
  }
  // untilUs: tiempo dentro del tramo (0 = su inicio)
  async function pumpAudio(untilUs) {
    if (!rawAudio) return;
    while (audioIdx < A.samples.length) {
      const s = A.samples[audioIdx];
      const t = usOf(s, A.timescale) - audioShiftUs;
      if (t > untilUs || t >= lenUs) break;
      const data = await readAudio(audioIdx);
      const meta = audioMetaSent ? undefined : { decoderConfig: { codec: 'mp4a.40.2', sampleRate: A.sampleRate, numberOfChannels: A.channels, description: A.asc } };
      muxer.addAudioChunkRaw(new Uint8Array(data), 'key', t + baseUs, Math.round(s.duration * 1e6 / A.timescale), meta);
      audioMetaSent = true;
      audioIdx++;
    }
  }

  job.stage = 'vídeo (decodificar, procesar y codificar)';
  let encoded = 0, lastVideoUs = tInUs;
  const t0 = performance.now();
  openModal('Exportando…', `${oW}×${oH} · ${fps} fps · H.264 ${state.bitrate} Mbps`, { progress: true });

  let bsrc = null;
  /** Fotograma del piloto para t (µs del DVR): dentro de su tramo, o congelado en el borde; en recuadro, fuera del tramo
      no se dibuja. */
  const pilotFrame = async t => {
    const bt = bTimeAt(t / 1e6);
    R.bHidden = state.b.layout === 'pip' && !bt.inside;
    const bf = await bsrc.frameAt(Math.round(bt.t * 1e6));
    if (bf) R.uploadB(bf, state.b.rot);
  };
  const aQueue = [];
  let wakeLoop = null;
  const notify = () => { if (wakeLoop) { const w = wakeLoop; wakeLoop = null; w(); } };
  const reorder = makeReorder(frame => { aQueue.push(frame); notify(); });
  const decoder = new VideoDecoder({ output: frame => reorder.push(frame), error: e => { decodeError = e; notify(); } });
  /** Procesa un fotograma del DVR: limpieza, composición con la cámara del piloto y codificación. */
  const patchSet = P.patch && !P.bypass && !P.digital ? shortGlitchSet() : null;   // solo en analógico se rehacen fotogramas
  let patched = 0;
  const held = [];          // marcas de tiempo de fotogramas rotos esperando al siguiente bueno
  const heldBand = [];      // por cada uno: { mask, j } si se conserva lo bueno (solo franjas rotas), o null
  const frameDur = Math.round(1e6 / fps);
  async function encodeCanvas(ts) {
    const vf = new VideoFrame(off, { timestamp: outTs(ts), duration: frameDur });
    encode(vf, forceKey || encoded % (fps * 2) === 0);
    forceKey = false;
    vf.close();
    encoded++;
  }
  /** Fotogramas rotos sin siguiente bueno (final del tramo): se repite el último bueno. */
  async function flushHeldAsRepeat() {
    for (const ht of held) { await encodeCanvas(ht); patched++; }
    held.length = 0; heldBand.length = 0;
  }
  async function handleA(frame) {
    const t = frame.timestamp;
    if (job.cancel) { frame.close(); return; }
    const fi = Math.round(t * (health ? health.fps : srcFps) / 1e6);
    if (t >= tOutUs) {
      // Tramo a otra velocidad: el primer fotograma tras el corte completa los intermedios que faltan hasta el final
      if (cur.tick && !held.length && prevT != null && nextTick * frameDur < cur.sm.len - frameDur * 0.01) {
        R.upload(frame); frame.close();
        R.processFrame(P, false);
        await emitTicks(t, cur.sm.len + (t - tOutUs) * cur.sm.slow(tOutUs), true);
        return;
      }
      // Después del corte: solo sirve como "siguiente bueno" de fallos pendientes; no se codifica
      if (!held.length || (patchSet && patchSet.has(fi))) { frame.close(); return; }
      R.upload(frame); frame.close();
      R.processFrame(P, false);
      R.render(P, L, { split: 0, logo: LG, map: prepareMap(R, t / 1e6, oW, oH) });
      const t0 = held[0] - frameDur, span = t - t0;
      for (let h = 0; h < held.length; h++) {
        const ht = held[h];
        if (bsrc) await pilotFrame(ht);
        R.renderInterp(P, L, (ht - t0) / span, { split: 0, logo: LG, map: prepareMap(R, ht / 1e6, oW, oH), band: heldBand[h] });
        await encodeCanvas(ht); patched++;
      }
      held.length = 0; heldBand.length = 0;
      return;
    }
    // Tramos a ritmo fijo: el fotograma roto no se usa; el siguiente bueno (o un intermedio) ocupa su lugar
    if (cur.tick && patchSet && patchSet.has(fi) && t >= tInUs - 1000) { frame.close(); patched++; return; }
    if (patchSet && !cur.tick && patchSet.has(fi) && t >= tInUs - 1000 && R.sPrevValid) {
      // Fallo corto: se reconstruye cuando llegue el siguiente fotograma bueno. Si solo están rotas
      // algunas franjas, el fotograma se procesa aparte (sin entrar en el historial) para conservar el resto.
      const mask = glitchBands(fi), j = held.length;
      let band = null;
      if (mask !== 63 && j < 3) {
        R.upload(frame);
        R.processFrame(P, false, 0, false);
        if (R.keepGlitch(P, j)) band = { mask, j };
      }
      frame.close(); held.push(t); heldBand.push(band); return;
    }
    // Digital / Sin cambios a ritmo fijo (30 fps, acelerado): los fotogramas que no se van a usar ni se procesan
    // (sin filtro temporal no hace falta verlos todos; y el movimiento del filtro ND se mide entre los que salen)
    if (cur.tick && !cur.blend && ((P.digital && !(P.dn > 0)) || P.bypass) && !segFresh && t >= tInUs - 1000 && !needFrame(t)) { frame.close(); prevT = t; lastVideoUs = t; return; }
    R.upload(frame);
    frame.close();
    // al empezar cada tramo se vacía el historial del filtro temporal (es otra escena)
    R.processFrame(P, R.frameCount === 0 || segFresh, patchSet ? distrustAfterGlitch(fi, patchSet) : 0);
    segFresh = false;
    if (t < tInUs - 1000) return;   // fotogramas de calentamiento del temporal
    // Tramo a otra velocidad (o con rampa): fotogramas de salida a ritmo fijo
    if (cur.tick) { await emitTicks(t, cur.sm.O(t), false); return; }
    if (bsrc) await pilotFrame(t);
    R.render(P, L, { split: 0, logo: LG, map: prepareMap(R, t / 1e6, oW, oH) });
    if (held.length) {
      // El actual se guarda; antes se escriben los intermedios (orden de tiempo correcto)
      const vfCur = new VideoFrame(off, { timestamp: outTs(t), duration: frameDur });
      const t0 = held[0] - frameDur, span = t - t0;
      for (let h = 0; h < held.length; h++) {
        const ht = held[h];
        if (bsrc) await pilotFrame(ht);
        R.renderInterp(P, L, (ht - t0) / span, { split: 0, logo: LG, map: prepareMap(R, ht / 1e6, oW, oH), band: heldBand[h] });
        await encodeCanvas(ht); patched++;
      }
      held.length = 0; heldBand.length = 0;
      encode(vfCur, forceKey || encoded % (fps * 2) === 0); vfCur.close(); encoded++; forceKey = false;
    } else {
      await encodeCanvas(t);
    }
    R.keepS();
    lastVideoUs = t;
  }
  /** Tramo a otra velocidad: emite los fotogramas de salida (cada frameDur) que caen entre el fotograma real
      anterior (prevT) y este (t, en oCur µs de salida desde el inicio del tramo). Donde va lento (más de un
      fotograma de salida por fotograma real) los intermedios se interpolan siguiendo el movimiento; donde va
      rápido se toma el fotograma real más cercano (y se saltan los que no hacen falta). after: t ya está tras el
      corte (solo completa los que faltan hasta el final del tramo). */
  /** ¿Hace falta este fotograma del DVR en un tramo a ritmo fijo? (le toca un fotograma de salida o va lento) */
  function needFrame(t) {
    const oCur = cur.sm.O(t), T = nextTick * frameDur;
    if (T <= oCur + frameDur * 0.01 && T < cur.sm.len - frameDur * 0.01) return true;
    return prevT != null && oCur - cur.sm.O(prevT) > frameDur * 1.01;
  }
  async function emitTicks(t, oCur, after) {
    const oPrev = prevT == null ? null : cur.sm.O(prevT), endT = cur.sm.len;
    const list = [];
    for (;;) {
      const T = nextTick * frameDur;
      if (T > oCur + frameDur * 0.01 || T >= endT - frameDur * 0.01) break;
      list.push(T); nextTick++;
    }
    const span = oPrev == null ? 0 : oCur - oPrev;
    const slow = span > frameDur * 1.01;
    // Hyperlapse: todos los fotogramas del intervalo se promedian (si en una rampa va lento, intermedios como siempre)
    if (cur.blend && !slow) {
      if (!after) R.accumulate(P);
      if (!list.length) { prevT = t; lastVideoUs = t; return; }
      if (bsrc) await pilotFrame(t);
      const ro = { split: 0, logo: LG, map: prepareMap(R, t / 1e6, oW, oH) };
      if (R.accN) R.renderAccum(P, L, ro); else R.render(P, L, ro);
      for (const T of list) {
        const vf = new VideoFrame(off, { timestamp: baseUs + T, duration: frameDur }), k = forceKey || encoded % (fps * 2) === 0;
        forceKey = false; encode(vf, k); vf.close(); encoded++;
      }
      if (!after) { R.keepS(); sPrevT = t; prevT = t; lastVideoUs = t; }
      return;
    }
    R.accN = 0;
    if (!list.length && !slow) { prevT = t; lastVideoUs = t; return; }   // acelerado: este no hace falta
    if (bsrc) await pilotFrame(t);
    R.render(P, L, { split: 0, logo: LG, map: prepareMap(R, t / 1e6, oW, oH) });
    const canInterp = slow && sPrevT != null && sPrevT === prevT && R.sPrevValid;
    const frac = T => (span > 0 ? Math.min(1, Math.max(0, (T - oPrev) / span)) : 1);
    const key = () => { const k = forceKey || encoded % (fps * 2) === 0; forceKey = false; return k; };
    // el real se guarda antes de dibujar los intermedios (que van antes en el tiempo)
    const lastReal = list.length && (!canInterp || frac(list[list.length - 1]) > 0.999);
    const vfCur = lastReal ? new VideoFrame(off, { timestamp: baseUs + list[list.length - 1], duration: frameDur }) : null;
    for (let k = 0; k < list.length - (lastReal ? 1 : 0); k++) {
      const T = list[k];
      if (canInterp) {
        const f = frac(T), tk = prevT + (t - prevT) * f;
        if (bsrc) await pilotFrame(tk);
        R.renderInterp(P, L, f, { split: 0, logo: LG, map: prepareMap(R, tk / 1e6, oW, oH) });
      }
      const vf = new VideoFrame(off, { timestamp: baseUs + T, duration: frameDur });
      encode(vf, key()); vf.close(); encoded++;
    }
    if (vfCur) { encode(vfCur, key()); vfCur.close(); encoded++; }
    if (!after) { R.keepS(); sPrevT = t; prevT = t; lastVideoUs = t; }
  }
  // Perfil de la exportación (en qué se va el tiempo): procesar y dibujar, esperar a las colas, leer el archivo
  const prof = { handle: 0, wait: 0, read: 0, waitDec: 0, waitEnc: 0, waitA: 0 };
  async function drainA() {
    while (aQueue.length) {
      const f = aQueue.shift(), t0p = performance.now();
      try { await handleA(f); } catch (e) { try { f.close(); } catch (_) { /* ya cerrado */ } throw e; }
      prof.handle += performance.now() - t0p;
    }
  }
  const decCfg = await exportDecoderConfig(V, state.file, { optimizeForLatency: false });
  decoder.configure(decCfg);

  const readVideo = makeSampleReader(state.file, V.samples);
  // Espera por eventos 'dequeue' (sin sondeo con setTimeout, que añade ~4 ms por vuelta)
  const QMAX = 8;
  const roomAvailable = () => decoder.decodeQueueSize < QMAX && encoder.encodeQueueSize < QMAX && aQueue.length < 4;
  // Se despierta con cualquier evento (fotograma decodificado, hueco en las colas) o a los 50 ms; el bucle reevalúa
  const waitRoom = () => new Promise(res => {
    const done = () => { decoder.removeEventListener('dequeue', done); encoder.removeEventListener('dequeue', done); clearTimeout(to); wakeLoop = null; res(); };
    const to = setTimeout(done, 50);
    wakeLoop = done;
    decoder.addEventListener('dequeue', done); encoder.addEventListener('dequeue', done);
  });
  let lastUi = 0;
  try {
   for (const g of segs) {
    tInUs = g.inUs; tOutUs = g.outUs; baseUs = g.baseUs; lenUs = tOutUs - tInUs; cur = g; prevT = null; sPrevT = null; nextTick = 0;
    audioShiftUs = tInUs + audioOff; seekAudio();
    lastVideoUs = tInUs; segFresh = true; forceKey = true;
    if (useB) { if (bsrc) bsrc.close(); bsrc = virtB ? { frameAt: async t => render3DAt(t / 1e6), close() {} } : await makeBSource(Math.round(bTimeAt(tInUs / 1e6 - 0.3).t * 1e6)); }
    for (let i = g.startIdx; i <= g.endIdx; i++) {
      if (job.cancel) throw new Error('cancelado');
      if (decodeError) throw decodeError;
      if (encodeError) throw encodeError;
      while (!roomAvailable()) {
        await drainA();
        if (roomAvailable()) break;
        if (decoder.decodeQueueSize >= QMAX) prof.waitDec++; if (encoder.encodeQueueSize >= QMAX) prof.waitEnc++; if (aQueue.length >= 4) prof.waitA++;
        const tw = performance.now();
        await waitRoom();
        prof.wait += performance.now() - tw;
        if (job.cancel) throw new Error('cancelado');
        if (decodeError || encodeError) break;
      }
      const s = V.samples[i], tr = performance.now();
      const data = await readVideo(i);
      prof.read += performance.now() - tr;
      decoder.decode(new EncodedVideoChunk({ type: s.is_sync ? 'key' : 'delta', timestamp: usOf(s, ts), duration: Math.round(s.duration * 1e6 / ts), data }));
      await drainA();
      await pumpAudio(lastVideoUs - tInUs);
      const now = performance.now();
      if (now - lastUi > 200) {
        lastUi = now;
        const p = encoded / totalFrames;
        const el = (now - t0) / 1000, speed = encoded / el;
        const eta = p > 0.01 ? (el / p - el) : NaN;
        setProgress(Math.min(1, p), speed > 0 ? `${speed.toFixed(0)} fps` : '', isFinite(eta) ? `quedan ${fmtTime(eta).replace(/\.\d+$/, '')}` : 'calculando…');
      }
    }
    await decoder.flush();   // tras vaciarlo, el siguiente tramo empieza en su keyframe
    if (decodeError) throw decodeError;
    reorder.drain();
    await drainA();
    await flushHeldAsRepeat();
    await pumpAudio(lenUs);
   }
    await encoder.flush().catch(e => { throw encodeError || encoderError(encCfg.codec, reasonOf(e)); });
    if (encodeError) throw encodeError;
    if (encoded === 0) throw new Error('No se generó ningún fotograma. Revisa el rango de recorte.');
    job.stage = 'cerrar el MP4';
    muxer.finalize();
    setProgress(1, '', 'listo');
    finishDownload(sink.blob('video/mp4'), outName());
    const secs = (performance.now() - t0) / 1000;
    const pf = Object.fromEntries(Object.entries(prof).map(([k, v]) => [k, k.startsWith('wait') && k !== 'wait' ? v : +(v / 1000).toFixed(2)]));
    console.log('[export]', JSON.stringify({ frames: encoded, secs: +secs.toFixed(2), fps: +(encoded / secs).toFixed(1), w: oW, h: oH, prof: pf }));
    if (DEV) window.__exportProf = { frames: encoded, secs: +secs.toFixed(2), ...pf, enc: encCfg.hardwareAcceleration || '', codec: encCfg.codec };
    if (!collector) toast(`${encoded} fotogramas en ${secs.toFixed(0)} s → ${outName()}` + (patched ? ` · ${patched} fallos cortos tapados` : ''), 'info', 'Exportación completada', 9000);
  } catch (e) {
    if (e.message === 'cancelado' || job.cancel) { closeModal(); toast('Exportación cancelada.', 'warn'); }
    else throw e;
  } finally {
    try { if (decoder.state !== 'closed') decoder.close(); } catch (_) { /* nada */ }
    reorder.close();
    try { if (encoder.state !== 'closed') encoder.close(); } catch (_) { /* nada */ }
    aQueue.forEach(f => { try { f.close(); } catch (_) { /* nada */ } });
    if (bsrc) bsrc.close();
    R.dispose();
  }
}

/** Plan B: reproduce el clip en tiempo real y graba el canvas con MediaRecorder. */
async function exportRealtime(job) {
  const [oW, oH] = outputSize();
  const fps = Math.round(state.fps) || 60;
  const types = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
  const mime = types.find(t => MediaRecorder.isTypeSupported(t));
  if (!mime) throw new Error('MediaRecorder no admite ningún formato de vídeo.');
  const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
  openModal('Exportando en tiempo real…', `WebCodecs no puede decodificar este vídeo, así que se reproduce y se graba (${ext.toUpperCase()}). Tardará lo mismo que dura el clip; no cambies de pestaña.`, { progress: true });

  const cv = document.createElement('canvas');
  cv.width = oW; cv.height = oH;
  cv.style.cssText = 'position:fixed;left:-99999px;top:0;width:2px;height:2px';
  document.body.appendChild(cv);
  const R = new Renderer(cv);
  const ws = sourceProfile().ws;
  R.setSource(state.vw, state.vh, cropRect(), ws);
  R.maxBlack = state.maxBlack;
  R.syncStats = true;   // exportación determinista (niveles automáticos)
  R.setLogo(logoCanvas);
  R.setOverlay(renderTextCanvas(oW, oH));
  R.setOsdMask(osdMaskCanvas, osdMaskCanvas && osdMaskCanvas.profile);
  if (state.lut) R.setLut(state.lut.data, state.lut.n);   // LUT de cámara (modo Digital)
  const P = params(), L = workScaleLayout(layout(oW, oH), ws), LG = logoGeom(oW, oH);

  const v = document.createElement('video');
  v.src = state.url; v.playsInline = true; v.preload = 'auto';
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('No se pudo reproducir el vídeo.')); });
  // Segunda cámara: otro <video> que se mantiene sincronizado
  let vB = null;
  if (bActive() && !bVirtual()) {
    vB = document.createElement('video');
    vB.src = state.b.url; vB.playsInline = true; vB.preload = 'auto'; vB.muted = $('#audioSrc').value !== 'b';
    await new Promise((res, rej) => { vB.onloadeddata = res; vB.onerror = () => rej(new Error('No se pudo reproducir la cámara del piloto.')); });
  }
  const stream = cv.captureStream(fps);
  let actx = null;
  const audioEl = $('#audioSrc').value === 'b' && vB ? vB : $('#audioSrc').value === 'a' ? v : null;
  const rkey = audioSourceKey();
  let procNode = null, procOff = 0;
  if (rkey && !audioIsNeutral()) {
    try {
      const d = await getAudioData(rkey, 'proc', t => { $('#mText').textContent = t; });
      actx = new AudioContext();
      const dst = actx.createMediaStreamDestination();
      const b = actx.createBuffer(d.chs.length, d.chs[0].length, d.sr);
      d.chs.forEach((c, i) => b.copyToChannel(c, i));
      procNode = actx.createBufferSource(); procNode.buffer = b; procNode.connect(dst);
      procOff = audioOffset(rkey);
      dst.stream.getAudioTracks().forEach(t => stream.addTrack(t));
    } catch (e) { console.warn('Audio procesado no disponible', e); procNode = null; }
  }
  if (procNode && vB) vB.muted = true;
  if (audioEl && !procNode) {
    try {
      actx = new AudioContext();
      const src = actx.createMediaElementSource(audioEl);
      const dst = actx.createMediaStreamDestination();
      src.connect(dst);   // no se conecta a los altavoces: graba sin sonar
      dst.stream.getAudioTracks().forEach(t => stream.addTrack(t));
    } catch (e) { console.warn('Sin audio', e); }
  }
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.round(state.bitrate * 1e6) });
  const chunks = [];
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  await seekTo(v, Math.max(0, state.tIn - 0.3));
  let lastT = -1;
  const len = state.tOut - state.tIn;
  const done = new Promise((resolve) => {
    const onFrame = (now, meta) => {
      if (job.cancel || meta.mediaTime >= state.tOut || v.ended) { resolve(); return; }
      const gap = meta.mediaTime - lastT;
      R.upload(v); R.processFrame(P, !(gap > 0 && gap < 4.5 / fps)); lastT = meta.mediaTime;
      if (meta.mediaTime >= state.tIn) {
        if (rec.state === 'inactive') {
          rec.start(500);
          if (procNode) procNode.start(0, Math.max(0, meta.mediaTime + procOff));
        }
        if (vB) {
          const bt = bTimeAt(meta.mediaTime), tb = bt.t;
          R.bHidden = state.b.layout === 'pip' && !bt.inside;
          if (Math.abs(vB.currentTime - tb) > 0.1) vB.currentTime = tb;
          if (vB.paused) vB.play().catch(() => {});
          uploadPreviewB(R, vB);
        }
        if (bVirtual()) { const c3 = render3DAt(meta.mediaTime); if (c3) R.uploadB(c3, 0); }
        R.render(P, L, { split: 0, logo: LG, map: prepareMap(R, meta.mediaTime, oW, oH) });
        const p = (meta.mediaTime - state.tIn) / len;
        setProgress(Math.min(1, p), 'tiempo real', `quedan ${fmtTime((1 - p) * len).replace(/\.\d+$/, '')}`);
      }
      v.requestVideoFrameCallback(onFrame);
    };
    v.requestVideoFrameCallback(onFrame);
  });
  if (actx) await actx.resume();
  await v.play();
  await done;
  v.pause(); if (vB) { vB.pause(); vB.removeAttribute('src'); }
  const stopped = new Promise(r => { rec.onstop = r; });
  if (rec.state !== 'inactive') rec.stop(); else chunks.length = 0;
  await stopped.catch(() => {});
  R.dispose(); cv.remove(); if (actx) actx.close();
  if (job.cancel) { closeModal(); toast('Exportación cancelada.', 'warn'); return; }
  if (!chunks.length) throw new Error('La grabación no produjo datos.');
  finishDownload(new Blob(chunks, { type: mime.split(';')[0] }), outName(ext));
  if (!collector) toast(`Guardado ${outName(ext)}`, 'info', 'Exportación completada (tiempo real)', 9000);
}

$('#fastCopy').addEventListener('change', e => { state.fastCopy = e.target.checked; updateSummary(); });
$('#splitSegs').checked = splitOn();
$('#splitSegs').addEventListener('change', e => { store.set('splitSegs', e.target.checked); updateSummary(); });

export {
  makeSampleReader,
  openModal,
  updateSummary,
};
