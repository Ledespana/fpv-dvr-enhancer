/* ==========================================================================
   Gráficos por separado (beta): un archivo por pieza (minimapa, perfil de altitud, velocímetro, vuelo 3D), del
   tamaño de la pieza y con la misma duración que la exportación, para montarlos sobre el vídeo de la cámara en un
   editor. No hace falta decodificar ni procesar el vídeo: cada fotograma se dibuja con los datos del GPS.
   --------------------------------------------------------------------------
   · MP4 H.264, cada gráfico diseñado para llenar su rectángulo (el MP4 no tiene transparencia): el minimapa
     cuadrado de borde a borde y el velocímetro y el perfil sobre un panel oscuro. En el editor se ponen como un
     recuadro, sin máscaras, fusiones ni croma.
   · MOV transparente (códec PNG, mov-png.js): el minimapa redondo, el velocímetro y el perfil con su panel
     semitransparente. Lo abren DaVinci Resolve, Premiere, Final Cut y After Effects; el reproductor del sistema no.
     Pesa bastante más (PNG por fotograma).
   · El vuelo 3D es opaco (cielo y terreno): siempre MP4.
   ========================================================================== */
import { segments, state } from './estado.js';
import { drawGraphic, mapa, profAvailable } from './mapa.js';
import { init3D, render3DAt, VIEW3D_H, VIEW3D_W } from './mapa3d.js';
import { $, $$, busy, DEV, toast } from './ui-util.js';
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4Target } from './vendor/mp4-muxer.js';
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
  return { mini: has, prof: has && profAvailable(), spd: has, v3d: has };
}
function syncUI() {
  const av = available(), any = av.mini;
  $('#gSec').classList.toggle('hidden', !any);
  $$('#gKinds button').forEach(b => b.classList.toggle('hidden', !av[b.dataset.gk]));
}

/** Instantes de la exportación (s del vídeo), como la exportación normal: los tramos uno tras otro, a 30 fps.
    Los tramos a otra velocidad van al 100 % (se avisa). */
function frameTimes() {
  const S = segments(), ts = [];
  for (const g of S) for (let t = g.a; t < g.b - 1e-6; t += 1 / FPS) ts.push(t);
  return { ts, speed: S.some(g => (g.r || 1) !== 1) };
}

/** Codificador de una pieza: MP4 H.264, sobre negro (o la imagen tal cual en el vuelo 3D). El perfil se prueba de
    verdad (js/h264.js): Firefox puede decir que admite High y fallar al codificar. */
async function makeTrack(w, h) {
  const base = { width: w, height: h, bitrate: Math.round(w * h * 8) };
  const codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
  const cfg = await pickH264(codecs.map(codec => ({ ...base, codec, framerate: FPS })));
  if (!cfg) throw new Error('Este navegador no puede codificar H.264. Prueba con Chrome o Edge.');
  const out = { w, h, err: null };
  const muxer = new Mp4Muxer({ target: new Mp4Target(), fastStart: 'in-memory', video: { codec: 'avc', width: w, height: h } });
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
    enc.close(); muxer.finalize(); return new Blob([muxer.target.buffer], { type: 'video/mp4' });
  };
  return out;
}

/** MOV transparente (códec PNG): cada fotograma, un PNG con alfa. Para editores (DaVinci, Premiere, Final Cut). */
function makeMovTrack(w, h) {
  const out = { w, h, err: null, frames: [] };
  const cv = new OffscreenCanvas(w, h), cg = cv.getContext('2d');
  out.add = async src => {
    cg.clearRect(0, 0, w, h);
    if (src) cg.drawImage(src, 0, 0, w, h);
    out.frames.push(new Uint8Array(await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer()));
  };
  out.end = async () => { const b = movPng(out.frames, { width: w, height: h, fps: FPS }); out.frames = []; return b; };
  return out;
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
  if (!('VideoEncoder' in window)) { toast('Este navegador no puede codificar vídeo (WebCodecs). Usa Chrome o Edge.', 'error', 'Gráficos'); return; }
  const av = available(), kinds = Object.keys(PIECES).filter(k => av[k] && $(`#gKinds button[data-gk="${k}"]`).classList.contains('active'));
  if (!kinds.length) { toast('Elige al menos un gráfico.', 'warn', 'Gráficos'); return; }
  const mov = state.gFmt === 'mov';   // MOV transparente para editores; si no, MP4
  const { ts, speed } = frameTimes();
  if (!ts.length) return;
  if (speed) toast('Los tramos a otra velocidad salen al 100 % en los gráficos por separado.', 'info', 'Gráficos', 7000);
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
$$('#gKinds button').forEach(b => b.addEventListener('click', () => b.classList.toggle('active')));
$$('#gFmtSeg button').forEach(b => b.addEventListener('click', () => {
  state.gFmt = b.dataset.gfmt; $$('#gFmtSeg button').forEach(x => x.classList.toggle('active', x === b));
  $('#gMovNote').classList.toggle('hidden', state.gFmt !== 'mov');
}));
addEventListener('momentos', syncUI);   // tras leer el GPS (también en modo cámara)

export { exportGraphics, syncUI as syncGraphicsUI };
