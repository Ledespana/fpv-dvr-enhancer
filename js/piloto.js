import { audio, startListen } from './audio.js';
import { MAX_SIZE, demux } from './carga.js';
import { bActive, bRange, bTimeAt, bVirtual, cropRect, outputSize, pixelAspect, saveFmt, segments, state, store } from './estado.js';
import { render3DAt } from './mapa3d.js';
import { updateSummary } from './exportar.js';
import { pause, requestRender } from './reproduccion.js';
import { $, $$, activeR, bindPair, busy, eachR, fmtTime, toast, video } from './ui-util.js';
import { adaptPilotToFormat, resizeView, syncFormatUI } from './ui.js';

/* ==========================================================================
   Segunda cámara (piloto / mandos): se compone sin procesar
   ========================================================================== */
const videoB = document.createElement('video');
videoB.muted = true; videoB.playsInline = true; videoB.preload = 'auto';
const bCanvas = document.createElement('canvas');
let bCtx = null;
function saveB() {
  const { layout, first, split, size, stackSize, corner, pos, radius, feather, autoPip, analog } = state.b;
  store.set('bprefs', { layout, first, split, size, stackSize, corner, pos, radius, feather, autoPip, analog });
}
if (state.b.layout !== 'pip') state.b.layout = 'stack';   // el modo lado a lado ya no existe
/** Vista previa: copia el fotograma actual (ya rotado por el navegador) a un canvas reducido y lo sube. */
function uploadPreviewB(R = activeR(), v = videoB) {
  if (R && bVirtual()) { const c = render3DAt(video.currentTime); if (c) R.uploadB(c, 0); return; }
  if (!R || v.readyState < 2) return;
  const vw = v.videoWidth, vh = v.videoHeight;
  const k = Math.min(1, 1280 / Math.max(vw, vh));
  const w = Math.max(2, Math.round(vw * k)), h = Math.max(2, Math.round(vh * k));
  if (bCanvas.width !== w || bCanvas.height !== h) { bCanvas.width = w; bCanvas.height = h; bCtx = null; }
  bCtx = bCtx || bCanvas.getContext('2d');
  bCtx.drawImage(v, 0, 0, w, h);
  R.uploadB(bCanvas, 0);
}
/** Mantiene la cámara del piloto alineada con el DVR (tB = tA + desfase), dentro de su tramo [inicio, fin]:
    fuera se para en el fotograma del borde y, en recuadro, no se dibuja. */
function syncB(force = false) {
  if (!bActive()) return;
  if (bVirtual()) { eachR(r => { r.bHidden = false; }); return; }
  const { t: tc, inside: inRange } = bTimeAt(video.currentTime);
  const hidden = state.b.layout === 'pip' && !inRange;
  eachR(r => { if (r.bHidden !== hidden) { r.bHidden = hidden; requestRender(); } });
  if (state.playing && inRange) {
    if (videoB.paused) { videoB.currentTime = tc; videoB.play().catch(() => {}); }
    else if (Math.abs(videoB.currentTime - tc) > 0.12) videoB.currentTime = tc;
  } else {
    if (!videoB.paused) videoB.pause();
    if (force || Math.abs(videoB.currentTime - tc) > 0.4 / 60) videoB.currentTime = tc;
  }
}
videoB.addEventListener('seeked', () => { if (!state.playing) requestRender(); });

async function loadB(file) {
  if (!state.vw) { toast('Carga primero el DVR de las gafas.', 'warn'); return; }
  if (!/^video\//.test(file.type) && !/\.(mp4|mov|m4v)$/i.test(file.name)) { toast('Usa un MP4 o MOV.', 'error', 'Formato no soportado'); return; }
  if (file.size > MAX_SIZE) { toast('El archivo supera 4 GB.', 'error', 'Archivo demasiado grande'); return; }
  if (state.b.url) URL.revokeObjectURL(state.b.url);
  const url = URL.createObjectURL(file);
  busy(true, 'Cargando cámara del piloto…');
  try {
    await new Promise((res, rej) => {
      videoB.onloadeddata = res; videoB.onerror = () => rej(new Error('El navegador no puede reproducir este vídeo.'));
      videoB.src = url; videoB.load();
    });
  } catch (e) { busy(false); URL.revokeObjectURL(url); toast(e.message, 'error', 'Cámara del piloto'); return; }
  Object.assign(state.b, { url, file, info: null, vw: videoB.videoWidth, vh: videoB.videoHeight, duration: videoB.duration, offset: 0, panX: 0, panY: 0, zoom: 1, rot: 0, tIn: 0, tOut: 0 });
  // Miniatura
  try {
    const c = document.createElement('canvas'); c.width = 192; c.height = Math.round(192 * state.b.vh / state.b.vw);
    c.getContext('2d').drawImage(videoB, 0, 0, c.width, c.height);
    $('#bThumb').style.backgroundImage = `url(${c.toDataURL('image/jpeg', 0.8)})`; $('#bThumb').classList.add('has');
  } catch (e) { /* sin miniatura */ }
  try {
    const info = await demux(file);
    state.b.info = info; state.b.rot = info.video.rotation || 0;
    const aac = info.audio && /^mp4a/.test(info.audio.codec) && info.audio.asc;
    $('#audioSrc option[value=b]').disabled = !aac;
  } catch (e) { toast('No se pudo leer el índice del MP4 de la cámara: la vista previa funciona, pero exportar puede fallar. ' + e.message, 'warn'); }
  busy(false);
  // Por defecto, la cámara del piloto entra en recuadro y el formato del vídeo del dron no se toca:
  // apilarla (y elegir un formato vertical) es decisión del piloto
  state.b.layout = 'pip'; state.b.autoPip = false; saveB();
  syncBUI(); syncFormatUI(); resizeView(); adaptPilotToFormat(false); applyFitSplit(); syncB(true); requestRender(); updateSummary();
}
/** Segunda vista = vuelo en 3D (sin vídeo del piloto): entra por la misma ranura y con la misma colocación. */
function setVirtualB(on, w = 1280, h = 720) {
  if (on && state.b.url) { toast('Quita primero el vídeo del piloto para poner el vuelo en 3D.', 'warn'); return false; }
  if (on) { const [oW, oH] = outputSize(); state.b.layout = oW > oH ? 'pip' : 'stack'; state.b.autoPip = false; }
  if (on) Object.assign(state.b, { virtual: '3d', vw: w, vh: h, offset: 0, panX: 0, panY: 0, zoom: 1, rot: 0, tIn: 0, tOut: 0, duration: state.duration });
  else if (state.b.virtual) { Object.assign(state.b, { virtual: null }); if (!state.b.url) Object.assign(state.b, { vw: 0, vh: 0, duration: 0 }); eachR(r => { r.clearB(); r.bHidden = false; }); }
  syncBUI(); syncFormatUI(); resizeView();
  if (on) { adaptPilotToFormat(false); applyFitSplit(); }
  requestRender(); updateSummary();
  return true;
}
function removeB() {
  videoB.pause(); videoB.removeAttribute('src'); videoB.load();
  if (state.b.url) URL.revokeObjectURL(state.b.url);
  Object.assign(state.b, { url: null, file: null, info: null, vw: 0, vh: 0, duration: 0 });
  eachR(r => { r.clearB(); r.bHidden = false; });
  if ($('#audioSrc').value === 'b') $('#audioSrc').value = 'none';
  $('#audioSrc option[value=b]').disabled = true;
  $('#bThumb').style.backgroundImage = ''; $('#bThumb').classList.remove('has');
  syncBUI(); resizeView(); requestRender(); updateSummary();
}
/** Reparto que hace que el DVR ocupe todo el ancho (apilado) o el alto (lado a lado) sin franjas ni recorte. */
function fitSplit() {
  const [oW, oH] = outputSize();
  const { w, h } = cropRect();
  const ar = (w * pixelAspect()) / h;
  const v = (oW / ar) / oH;
  return Math.round(Math.min(0.8, Math.max(0.25, v)) * 100) / 100;
}
function applyFitSplit() {
  if (state.b.layout === 'pip') return;
  state.b.split = fitSplit(); state.fmt.fit = 'fit'; state.fmt.zoom = 1; state.fmt.panX = 0; state.fmt.panY = 0;
  saveB(); saveFmt(); syncBUI(); syncFormatUI(); requestRender();
}
function fmtOffset(o) { return (o >= 0 ? '+' : '−') + Math.abs(o).toFixed(3) + ' s'; }
function syncBUI() {
  const on = bActive(), B = state.b;
  $('#bOpts').classList.toggle('hidden', !on);
  $('#btnBDel').classList.toggle('hidden', !on);
  $('#tlBRow').classList.toggle('hidden', !on);
  const virt = bVirtual();
  $('#bInfo').textContent = virt ? 'Su hueco lo ocupa ahora el vuelo 3D (pestaña GPS).'
    : on ? `${B.file.name} · ${B.vw}×${B.vh} · ${fmtTime(B.duration)}` : (state.vw ? 'Vídeo de los mandos o del piloto grabado con otra cámara.' : 'Carga primero el DVR de las gafas.');
  $('#btnB').classList.toggle('hidden', virt);
  if (virt) { $('#btnBDel').classList.add('hidden'); $('#tlBRow').classList.add('hidden'); }
  $('#bSyncSec').classList.toggle('hidden', virt);
  $('#bTrimWrap').classList.toggle('hidden', virt);
  $('#bOptsTitle').textContent = virt ? 'Vuelo 3D' : 'Cámara del piloto';
  // sus ajustes, justo debajo de su interruptor (vuelo 3D) o de la fila de la cámara del piloto
  const anchor = virt ? $('#row3d') : $('#btnB').closest('.add-row'), bo = $('#bOpts');
  if (anchor && anchor.nextElementSibling !== bo) anchor.after(bo);
  bo.classList.add('sub-opts');
  $('#on3d').checked = virt;
  $('#bThumb').classList.toggle('dim', virt);
  if (!on) return;
  $$('#bLayoutSeg button').forEach(b => b.classList.toggle('active', b.dataset.bl === B.layout));
  $('#bFirst').checked = B.first;
  $('#bAnalog').checked = !!B.analog;
  $('#bFirstLabel').textContent = virt ? '3D arriba' : 'Piloto arriba';
  $('#bFirstToggle').classList.toggle('hidden', B.layout === 'pip');
  $('#bSplitRow').classList.toggle('hidden', B.layout === 'pip');
  $('#bStackSizeRow').classList.toggle('hidden', B.layout === 'pip');
  $('#btnBFit').classList.toggle('hidden', B.layout === 'pip');
  $('#bPipOpts').classList.toggle('hidden', B.layout !== 'pip');
  $('#bPipSizeRow').classList.toggle('hidden', B.layout !== 'pip');
  $('#bPipLook').classList.toggle('hidden', B.layout !== 'pip');
  bSplitSync(B.split); bStackSizeSync(B.stackSize || 0.6); bSizeSync(B.size); bRadiusSync(B.radius); bFeatherSync(B.feather || 0); bZoomSync(B.zoom);
  updateBTimeline();
}
function updateBTimeline() {
  if (!bActive() || bVirtual() || !state.duration) return;
  const d = state.duration, B = state.b, [a, b] = bRange();
  const clip = $('#tlBClip');
  // la barra es solo el tramo usado del vídeo del piloto, colocado en el tiempo del DVR
  const x0 = a - B.offset, x1 = b - B.offset;
  clip.style.left = (x0 / d * 100) + '%';
  clip.style.width = ((x1 - x0) / d * 100) + '%';
  const trimmed = a > 0.01 || b < B.duration - 0.01;
  $('#tlBLabel').textContent = 'Piloto ' + fmtOffset(B.offset) + (trimmed ? ' · ' + fmtTime(a) + '–' + fmtTime(b) : '');
  // Mantiene la etiqueta visible aunque el clip empiece antes del DVR
  const trackW = $('#tlB').getBoundingClientRect().width || 1;
  $('#tlBLabel').style.paddingLeft = (Math.max(0, (-x0 / d) * trackW) + 6) + 'px';
  // Atenuado: lo que queda fuera de los tramos del vuelo no se exporta (tampoco esa parte del piloto)
  const gaps = [], segs = segments().slice().sort((p, q) => p.a - q.a);
  let last = 0;
  for (const g of segs) { if (g.a > last + 0.001) gaps.push([last, g.a]); last = Math.max(last, g.b); }
  if (last < d - 0.001) gaps.push([last, d]);
  $('#tlBMask').innerHTML = gaps.map(([g0, g1]) => `<div class="tl-bdim" style="left:${g0 / d * 100}%;width:${(g1 - g0) / d * 100}%"></div>`).join('');
  $('#bOffset').textContent = fmtOffset(B.offset);
  $('#tlBHead').style.left = (video.currentTime / d * 100) + '%';
  // Momento del piloto en el instante actual del DVR, e inicio / fin
  const tb = video.currentTime + B.offset;
  $('#bPos').max = B.duration.toFixed(3); $('#bPos').step = (1 / (state.fps || 60)).toFixed(4);
  if (document.activeElement !== $('#bPos')) $('#bPos').value = Math.min(B.duration, Math.max(0, tb)).toFixed(3);
  $('#bPosNum').textContent = tb < 0 || tb > B.duration ? 'fuera del vídeo' : fmtTime(tb);
  $('#bRangeInfo').textContent = trimmed ? `Se usa ${fmtTime(a)} – ${fmtTime(b)} del vídeo del piloto` : 'Se usa todo el vídeo del piloto';
  $('#btnBTrimClear').classList.toggle('hidden', !trimmed);
}
/** Inicio o fin del tramo del piloto en su tiempo (s), sin cruzarse (mínimo 0,2 s). */
function setBRange(which, t) {
  const B = state.b, [a, b] = bRange();
  if (which === 'in') B.tIn = Math.max(0, Math.min(t, b - 0.2));
  else { const v = Math.min(B.duration, Math.max(t, a + 0.2)); B.tOut = v >= B.duration - 0.001 ? 0 : v; }
  updateBTimeline(); syncB(true); requestRender();
  if (audio.key === 'b' && state.playing) startListen();
}
function setOffset(o) {
  state.b.offset = Math.round(o * 1000) / 1000;
  updateBTimeline(); syncB(true);
  if (audio.key === 'b' && state.playing) startListen();
}
// Momento del piloto: recorre todo su vídeo con el DVR quieto (el desfase se ajusta para que en este instante del
// DVR se vea ese momento del piloto). Para sincronizar: pausa el DVR en algo reconocible y busca lo mismo aquí.
$('#bPos').addEventListener('input', e => { pause(); setOffset(+e.target.value - video.currentTime); });
$('#btnBIn').addEventListener('click', () => { pause(); setBRange('in', video.currentTime + state.b.offset); });
$('#btnBOut').addEventListener('click', () => { pause(); setBRange('out', video.currentTime + state.b.offset); });
$('#btnBTrimClear').addEventListener('click', () => { state.b.tIn = 0; state.b.tOut = 0; updateBTimeline(); syncB(true); requestRender(); });
$('#btnB').addEventListener('click', () => $('#bInput').click());
$('#bInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) loadB(f); });
$('#btnBDel').addEventListener('click', removeB);
$('#btnBFit').addEventListener('click', applyFitSplit);
$('#bLayoutSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.b.layout = b.dataset.bl; state.b.autoPip = false; state.b.panX = 0; state.b.panY = 0;
  state.fmt.panX = 0; state.fmt.panY = 0;
  saveB(); syncBUI(); resizeView(); applyFitSplit(); syncB(true); requestRender();
});
// el recuadro se coloca arrastrándolo; esto lo devuelve a su esquina
$('#bCornerReset').addEventListener('click', () => { state.b.pos = null; saveB(); requestRender(); });
$('#bFirst').addEventListener('change', e => { state.b.first = e.target.checked; saveB(); requestRender(); });
$('#bAnalog').addEventListener('change', e => { state.b.analog = e.target.checked; saveB(); requestRender(); });
const bSplitSync = bindPair($('#bSplit'), $('#bSplitNum'), () => state.b.split, v => { state.b.split = v; saveB(); requestRender(); });
const bStackSizeSync = bindPair($('#bStackSize'), $('#bStackSizeNum'), () => state.b.stackSize || 0.6, v => { state.b.stackSize = v; saveB(); requestRender(); });
const bSizeSync = bindPair($('#bSize'), $('#bSizeNum'), () => state.b.size, v => { state.b.size = v; saveB(); requestRender(); });
const bFeatherSync = bindPair($('#bFeather'), $('#bFeatherNum'), () => state.b.feather, v => { state.b.feather = v; saveB(); requestRender(); });
const bRadiusSync = bindPair($('#bRadius'), $('#bRadiusNum'), () => state.b.radius, v => { state.b.radius = v; saveB(); requestRender(); });
const bZoomSync = bindPair($('#bZoom'), $('#bZoomNum'), () => state.b.zoom, v => { state.b.zoom = v; requestRender(); });
$$('[data-nudge]').forEach(btn => btn.addEventListener('click', () => {
  const n = btn.dataset.nudge;
  const d = n.endsWith('f') ? parseFloat(n) / state.fps : parseFloat(n);
  pause(); setOffset(state.b.offset + d);
}));
(() => {
  const clip = $('#tlBClip'), track = $('#tlB');
  let drag = null;
  clip.addEventListener('pointerdown', e => {
    // asas de los extremos: inicio / fin del tramo; el centro: desfase (sincronización)
    const edge = e.target.closest('.tl-trim');
    const [a, b] = bRange();
    drag = { x: e.clientX, o: state.b.offset, a, b, mode: edge ? edge.dataset.edge : 'move' };
    clip.setPointerCapture(e.pointerId); clip.classList.add('dragging'); pause();
    e.preventDefault();
  });
  clip.addEventListener('pointermove', e => {
    if (!drag) return;
    const dt = (e.clientX - drag.x) / track.getBoundingClientRect().width * state.duration;
    if (drag.mode === 'move') setOffset(drag.o - dt);
    else if (drag.mode === 'in') setBRange('in', drag.a + dt);
    else setBRange('out', drag.b + dt);
  });
  const end = () => { drag = null; clip.classList.remove('dragging'); };
  clip.addEventListener('pointerup', end); clip.addEventListener('pointercancel', end);
})();

export {
  setVirtualB,
  bZoomSync,
  fitSplit,
  saveB,
  removeB,
  syncB,
  syncBUI,
  updateBTimeline,
  uploadPreviewB,
};
