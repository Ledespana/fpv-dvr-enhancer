/* ==========================================================================
   Gráficos por separado (beta): un archivo por pieza (minimapa, perfil de altitud, velocímetro, vuelo 3D), del
   tamaño de la pieza y con la duración del vídeo entero (desde el segundo 0, sin los tramos ni sus velocidades: el
   vuelo entero, decisión del dueño 1/12), para montarlos sobre el vídeo original o el de la cámara en un editor. No hace falta decodificar ni procesar el vídeo: cada fotograma se dibuja con los datos del GPS.
   --------------------------------------------------------------------------
   · MP4 H.264, cada gráfico diseñado para llenar su rectángulo (el MP4 no tiene transparencia): el minimapa
     cuadrado de borde a borde y el velocímetro y el perfil sobre un panel oscuro. En el editor se ponen como un
     recuadro, sin máscaras, fusiones ni croma.
   · MOV transparente (códec PNG, mov-png.js): el minimapa redondo, el velocímetro y el perfil con su panel
     semitransparente. Lo abren DaVinci Resolve, Premiere, Final Cut y After Effects; el reproductor del sistema no.
     Pesa bastante más (PNG por fotograma).
   · El vuelo 3D es opaco (cielo y terreno): siempre MP4.
   · GPX: la ruta del vuelo entero (no los tramos), para Google Earth, Strava o una herramienta de telemetría. La hora
     sale de la fecha del vídeo (aproximada: las gafas no graban una hora fiable). No necesita codificar vídeo.
   ========================================================================== */
import { state } from './estado.js';
import { drawGraphic, mapa, profAvailable, routeGpx } from './mapa.js';
import { tr } from './i18n.js';
import { init3D, render3DAt, VIEW3D_H, VIEW3D_W } from './mapa3d.js';
import { $, $$, busy, DEV, toast } from './ui-util.js';
import { Muxer as Mp4Muxer, StreamTarget } from './vendor/mp4-muxer.js';
import { BlobSink } from './salida.js';
import { movPng } from './mov-png.js';
import { avcOutput, checkEncoder, encoderError, pickH264, reasonOf } from './h264.js';

const FPS = 30;
const KEY_EVERY = 60;
const DUR = Math.round(1e6 / FPS);   // duración de cada fotograma (µs; el muxer de MP4 la exige)
const BG = '#121418';   // panel oscuro y opaco: el velocímetro y el perfil salen como una tarjeta que llena el marco
// tamaño de salida de cada pieza (px, pares para el códec)
const PIECES = {
  mini: { label: 'minimapa', file: 'minimap', w: 600, h: 600 },
  prof: { label: 'perfil de altitud', file: 'altitude', w: 1200, h: 400 },
  spd: { label: 'velocímetro', file: 'speedometer', w: 480, h: 480 },
  v3d: { label: 'vuelo 3D', file: '3d-flight', w: VIEW3D_W, h: VIEW3D_H },
};
const even = v => Math.max(2, Math.round(v / 2) * 2);

function available() {
  const has = !!(mapa.flights && mapa.flights.length);
  return { mini: has, prof: has && profAvailable(), spd: has, v3d: has, gpx: has && !!mapa.res };
}
function syncUI() {
  const av = available(), any = av.mini;
  $('#gSec').classList.toggle('hidden', !any);
  $$('#gKinds button').forEach(b => b.classList.toggle('hidden', !av[b.dataset.gk]));
  movSize();
}
/** Tamaño aproximado del MOV transparente con este vídeo (vuelo entero): ~0,6 bytes por píxel y fotograma (medido:
    149 MB los 25 s del minimapa de 600×600 de un vuelo real; depende del relieve); el 3D va siempre en MP4. */
function movSize() {
  const el = $('#gMovSize'); if (!el) return;
  const av = available(), d = state.duration || 0;
  const px = Object.keys(PIECES).filter(k => k !== 'v3d' && av[k] && $(`#gKinds button[data-gk="${k}"]`).classList.contains('active'))
    .reduce((s, k) => s + even(PIECES[k].w) * even(PIECES[k].h), 0);
  const bytes = px * 0.6 * d * FPS;
  el.textContent = !d || !px ? '' : `Con este vídeo (${d >= 60 ? Math.round(d / 60) + ' min' : Math.round(d) + ' s'}), unos ${bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(bytes / 1e6)) + ' MB'}.`;
}

/** Instantes de los gráficos (s del vídeo): el vídeo entero desde el 0, a 30 fps (se ponen en el segundo 0 del vídeo
    original; antes del despegue, el dron en casa). */
function frameTimes() {
  const ts = [], d = state.duration || 0;
  for (let i = 0; i / FPS < d - 1e-6; i++) ts.push(i / FPS);
  return ts;
}

/** Codificador de una pieza: MP4 H.264, sobre negro (o la imagen tal cual en el vuelo 3D). El perfil se prueba de
    verdad (js/h264.js): Firefox puede decir que admite High y fallar al codificar. */
async function makeTrack(w, h) {
  const base = { width: w, height: h, bitrate: Math.round(w * h * 8) };
  const codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
  const cfg = await pickH264(codecs.map(codec => ({ ...base, codec, framerate: FPS })));
  if (!cfg) throw new Error('Este navegador no puede codificar H.264. Prueba con Chrome o Edge.');
  const out = { w, h, err: null };
  // por trozos (BlobSink, como la exportación normal): con el vuelo entero, un gráfico de varios minutos no cabe en un
  // ArrayBuffer de la página
  const sink = new BlobSink();
  const muxer = new Mp4Muxer({ target: sink.target(StreamTarget), fastStart: false, video: { codec: 'avc', width: w, height: h } });
  const enc = new VideoEncoder({ output: avcOutput(cfg, (chunk, meta, ts) => muxer.addVideoChunk(chunk, meta, ts)), error: e => { out.err = out.err || encoderError(cfg.codec, reasonOf(e)); } });
  enc.configure(cfg);
  const cv = new OffscreenCanvas(w, h), cg = cv.getContext('2d');
  out.add = async (src, i) => {
    checkEncoder(enc, cfg.codec, out.err);
    cg.fillStyle = BG; cg.fillRect(0, 0, w, h);
    if (src) cg.drawImage(src, 0, 0, w, h);
    const f = new VideoFrame(cv, { timestamp: Math.round(i * 1e6 / FPS), duration: DUR, alpha: 'discard' });
    enc.encode(f, { keyFrame: i % KEY_EVERY === 0 }); f.close();
    while (enc.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 2));
  };
  out.end = async () => {
    await enc.flush().catch(e => { throw out.err || encoderError(cfg.codec, reasonOf(e)); });
    enc.close(); muxer.finalize(); return sink.blob('video/mp4');
  };
  return out;
}

/** MOV transparente (códec PNG): cada fotograma, un PNG con alfa. Para editores (DaVinci, Premiere, Final Cut).
    Cada PNG se guarda como Blob (el navegador lo puede pasar a disco): con el vuelo entero son varios GB. */
function makeMovTrack(w, h) {
  const out = { w, h, err: null, frames: [] };
  const cv = new OffscreenCanvas(w, h), cg = cv.getContext('2d');
  out.add = async src => {
    cg.clearRect(0, 0, w, h);
    if (src) cg.drawImage(src, 0, 0, w, h);
    out.frames.push(await cv.convertToBlob({ type: 'image/png' }));
  };
  out.end = async () => { const b = movPng(out.frames, { width: w, height: h, fps: FPS }); out.frames = []; return b; };
  return out;
}

/** Instante 0 del vídeo, aproximado: la fecha de creación del MP4 (las gafas DJI ponen el inicio de la grabación) o,
    si no la trae o es una conversión (AVI, .ts), la fecha del archivo menos la duración (se guarda al terminar de
    grabar); si tampoco es creíble, ahora. */
function videoStart() {
  const d = state.fileDate || {}, created = state.info && state.info.created;
  const ok = t => t && t > Date.UTC(2010, 0, 1) && t < Date.now() + 864e5;
  if (!d.converted && ok(created)) return new Date(created);
  if (ok(d.modified)) return new Date(d.modified - (state.duration || 0) * 1000);
  return new Date();
}
/** El archivo .gpx de la ruta (nombre del vídeo con .gpx). */
function gpxFile() {
  const base = (state.file && state.file.name || 'ruta').replace(/\.[^.]+$/, '');
  const xml = routeGpx(videoStart(), base, tr('Ruta leída del vídeo con FPV DVR Enhancer. La hora es aproximada: las gafas no graban una hora fiable.'));
  return xml ? { name: base + '.gpx', blob: new Blob([xml], { type: 'application/gpx+xml' }) } : null;
}

/** Guarda varios archivos: en una carpeta elegida (Chrome) o descargándolos uno a uno. */
async function saveAll(files) {
  if (DEV && window.__noDownload) { window.__lastGraphics = files; return 'test'; }
  if (window.showDirectoryPicker) {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'readwrite', id: 'fpv-graficos' });
      for (const f of files) { const h = await dir.getFileHandle(f.name, { create: true }), w = await h.createWritable(); await w.write(f.blob); await w.close(); }
      return 'folder';
    } catch (e) { if (e && e.name === 'AbortError') return 'cancel'; /* sin permiso: descargas sueltas */ }
  }
  for (const f of files) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(f.blob); a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    await new Promise(r => setTimeout(r, 400));
  }
  return 'downloads';
}

let running = false;
async function exportGraphics() {
  if (running) return;
  const av = available(), on = k => av[k] && $(`#gKinds button[data-gk="${k}"]`).classList.contains('active');
  const kinds = Object.keys(PIECES).filter(on), wantGpx = on('gpx');
  if (!kinds.length && !wantGpx) { toast('Elige al menos un gráfico.', 'warn', 'Gráficos'); return; }
  if (kinds.length && !('VideoEncoder' in window)) { toast('Este navegador no puede codificar vídeo (WebCodecs). Usa Chrome o Edge.', 'error', 'Gráficos'); return; }
  const mov = state.gFmt === 'mov';   // MOV transparente para editores; si no, MP4
  const ts = kinds.length ? frameTimes() : [];
  if (kinds.length && !ts.length) return;
  running = true;
  try {
    busy(true, 'Preparando los gráficos…');
    if (kinds.includes('v3d')) { if (mapa.tilesReady) await mapa.tilesReady; await init3D(); }
    const tracks = {};
    for (const k of kinds) {
      const P = PIECES[k], w = even(P.w), h = even(P.h);
      tracks[k] = mov && k !== 'v3d' ? makeMovTrack(w, h) : await makeTrack(w, h);   // el 3D, siempre MP4 (lleva cielo y terreno)
    }
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      for (const k of kinds) {
        const T = tracks[k];
        if (T.err) throw T.err;
        const src = k === 'v3d' ? render3DAt(t) : drawGraphic(k, t, T.w, T.h, !mov);
        await T.add(src, i);
      }
      if (i % 15 === 0) { busy(true, `Exportando los gráficos… ${Math.round(i / ts.length * 100)} %`); await new Promise(r => setTimeout(r, 0)); }
    }
    busy(true, 'Guardando…');
    const files = [];
    if (wantGpx) { const g = gpxFile(); if (g) files.push(g); }
    // nombre solo del gráfico (sin el del vídeo de origen): minimap.mp4, altitude.mp4…
    for (const k of kinds) files.push({ name: `${PIECES[k].file}.${tracks[k].frames ? 'mov' : 'mp4'}`, blob: await tracks[k].end() });
    busy(false);
    const how = await saveAll(files);
    if (how === 'folder') toast(`${files.length === 1 ? 'Guardado 1 archivo' : `Guardados ${files.length} archivos`} en la carpeta elegida.`, 'info', 'Gráficos');
    else if (how === 'downloads') toast(`${files.length === 1 ? '1 archivo descargado' : `${files.length} archivos descargados`}.`, 'info', 'Gráficos');
  } catch (e) {
    busy(false); console.error('[gráficos]', e); toast('No se pudieron exportar los gráficos: ' + (e.message || e), 'error', 'Gráficos');
  } finally { running = false; }
}

$('#gExport').addEventListener('click', exportGraphics);
$$('#gKinds button').forEach(b => b.addEventListener('click', () => { b.classList.toggle('active'); movSize(); }));
$$('#gFmtSeg button').forEach(b => b.addEventListener('click', () => {
  state.gFmt = b.dataset.gfmt; $$('#gFmtSeg button').forEach(x => x.classList.toggle('active', x === b));
  $('#gMovNote').classList.toggle('hidden', state.gFmt !== 'mov');
}));
addEventListener('momentos', syncUI);   // tras leer el GPS (también en modo cámara)

export { exportGraphics, syncUI as syncGraphicsUI };
