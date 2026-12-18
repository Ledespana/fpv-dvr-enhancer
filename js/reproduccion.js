import { prepareMap, momentsProgress } from './mapa.js';
import { audio, audioSourceKey, audioStatus, checkListenDrift, drawWave, getAudioData, refreshSndLabel, startListen, stopListen, updateAudioInfo, vuLoop } from './audio.js';
import { bActive, exportSegments, hasSpeed, layout, outputSize, params, scaleLayout, segOrderIdx, segOrderInserted, segOrderRemoved, segments, segTotal, state, store } from './estado.js';
import { makeSampleReader, updateSummary } from './exportar.js';
import { rateAt } from './velocidad.js';
import { syncB, updateBTimeline, uploadPreviewB } from './piloto.js';
import { distrustAfterGlitch, drawHealth, frameAt, glitchBands, health, isShortGlitch } from './salud.js';
import { $, activeR, canvas, fmtTime, renderer, rendererLo, toast, video } from './ui-util.js';
import { logoGeom, updateSplitUI } from './ui.js';

let segsBeforeBest = null;   // tus tramos antes de «▲ Momentos» (para volver a ellos)

/* ==========================================================================
   Reproducción y renderizado de la vista previa
   ========================================================================== */
let lastMediaTime = -1, renderQueued = false, rvfcActive = false, lastR = null;

/** ¿Se rehacen fotogramas rotos? Solo en analógico (no en Digital ni en Sin cambios). */
function patchOn() { return !!state.settings.patch && !state.noRepair && (!state.ui.source || state.ui.source === 'analog'); }
function previewRender() {
  const R = activeR();
  if (!R || !R.hasPrev) return;
  const [oW, oH] = outputSize();
  const L = layout(oW, oH);
  // El layout se calcula en px de salida; se reescala al tamaño del lienzo
  const Lc = scaleLayout(L, canvas.width / oW);
  if (Lc.b) uploadPreviewB();
  const ks = 1 / (R.workScale || 1);   // el layout está en px de la fuente completa
  if (ks !== 1) { Lc.scale = Lc.scale.map(v => v * ks); Lc.bgScale = Lc.bgScale.map(v => v * ks); }
  const ro = { split: state.compare ? state.split * canvas.width : 0, logo: logoGeom(canvas.width, canvas.height), map: prepareMap(R, video.currentTime, canvas.width, canvas.height) };
  if (!state.playing && R.reconT != null) R.renderInterp(params(), Lc, R.reconT, { ...ro, band: R.reconBand });
  else R.render(params(), Lc, ro);
}

/** Arranca (una vez) el bucle de vista previa ligado a los fotogramas del <video>. */
function startPreviewLoop(t) {
  lastMediaTime = -1;
  video.currentTime = t;
  if ('requestVideoFrameCallback' in video) { if (!rvfcActive) { rvfcActive = true; video.requestVideoFrameCallback(onVideoFrame); } }
  else toast('Tu navegador no soporta requestVideoFrameCallback; la vista previa puede ir a saltos.', 'warn');
}
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; safePreview(previewRender); });
}
/** Procesa el fotograma actual del <video>. reset=true reinicia el filtro temporal. */
function processVideoFrame(mediaTime, forceReset = false) {
  if (!renderer || video.readyState < 2) return;
  const gap = mediaTime - lastMediaTime;
  // Solo se reinicia el filtro temporal en saltos reales (hacia atrás o > 0,25 s). Si el equipo no llega
  // a 60 fps el navegador se salta fotogramas sueltos; la compensación de movimiento lo absorbe.
  const R = activeR();
  if (R !== lastR) { forceReset = true; lastR = R; }   // cambio pausa ↔ reproducción: otro historial
  const reset = forceReset || !(gap > 0 && gap < 0.25);
  R.upload(video);
  // Fallo corto conocido (análisis de señal): nunca entra en el historial del filtro temporal (si entrara,
  // su color roto se arrastraría a los fotogramas siguientes). Al reproducir se mantiene el último bueno;
  // en pausa, reconstructPaused() muestra el fotograma reconstruido, como al exportar.
  if (patchOn() && isShortGlitch(mediaTime)) {
    lastMediaTime = reset ? -1 : mediaTime;   // tras un salto, el siguiente bueno reinicia el historial
  } else {
    R.processFrame(params(), reset, distrustAfterGlitch(frameAt(mediaTime, state.fps)));
    lastMediaTime = mediaTime;
    warmCount = R === renderer ? (reset ? 1 : warmCount + 1) : 0;
  }
  previewRender();
}
/* En pausa sobre un fallo corto se muestra exactamente lo que se exportará: el fotograma reconstruido
   entre el anterior y el siguiente buenos. Los vecinos se decodifican con WebCodecs desde el archivo
   (exacto al fotograma; un <video> oculto puede quedarse en el fotograma clave anterior tras un salto). */
let reconGen = 0;
/* Vista previa en pausa = exportación. El filtro temporal necesita historial: tras un salto, al pausar o al
   cambiar un ajuste, el fotograma se procesaría solo (sin la limpieza temporal: nieve, arcoíris, destellos).
   Se decodifican los WARM fotogramas anteriores con WebCodecs y se pasan por el filtro, como al exportar. */
const WARM = 8;
let warmCount = 0;          // fotogramas seguidos en el historial del renderer de pausa
async function refinePaused() {
  if (state.playing || !renderer || !state.info || !state.decoderOk) return;
  if (health && patchOn() && isShortGlitch(video.currentTime)) return reconstructPaused();
  if (warmCount >= WARM) return;
  const gen = ++reconGen;
  await new Promise(r => setTimeout(r, 120));   // al arrastrar un ajuste, solo el último
  if (gen !== reconGen || state.playing) return;
  const fps = state.fps, k = frameAt(video.currentTime, fps), first = Math.max(0, k - WARM);
  const frames = await decodeFrameRange(first, k);
  try {
    if (gen !== reconGen || state.playing || frameAt(video.currentTime, fps) !== k || !frames.get(k)) return;
    const P = params(), R = renderer, set = health && patchOn() ? health.shortSet : null;
    let fst = true;
    for (let i = first; i <= k; i++) {
      const f = frames.get(i);
      if (!f || (set && set.has(i) && i !== k)) continue;   // los fallos conocidos no entran en el historial
      R.upload(f); R.processFrame(P, fst, distrustAfterGlitch(i)); fst = false;
    }
    lastR = R; warmCount = WARM;
    lastMediaTime = frames.get(k).timestamp / 1e6;   // el siguiente paso (→) sigue desde aquí
    previewRender();
  } finally { frames.forEach(f => f.close()); }
}
/** Decodifica los fotogramas de índices [i0, i1] (a state.fps) y devuelve un Map índice → VideoFrame. */
async function decodeFrameRange(i0, i1) {
  const V = state.info.video, S = V.samples, ts = V.timescale, fps = state.fps;
  const us = sm => sm.cts * 1e6 / ts, want = new Map();
  let start = 0, end = S.length - 1;
  for (let i = 0; i < S.length; i++) { if (us(S[i]) <= (i0 / fps) * 1e6 + 1000 && S[i].is_sync) start = i; if (us(S[i]) > (i1 + 1) / fps * 1e6) { end = i; break; } }
  let err = null;
  const dec = new VideoDecoder({
    output: f => { const k = Math.round(f.timestamp * fps / 1e6); if (k >= i0 && k <= i1 && !want.has(k)) want.set(k, f); else f.close(); },
    error: e => { err = e; },
  });
  dec.configure({ codec: V.codec, codedWidth: V.width, codedHeight: V.height, description: V.description });
  const read = makeSampleReader(state.file, S);
  for (let i = start; i <= end; i++) {
    const sm = S[i];
    dec.decode(new EncodedVideoChunk({ type: sm.is_sync ? 'key' : 'delta', timestamp: Math.round(us(sm)), duration: Math.round(sm.duration * 1e6 / ts), data: await read(i) }));
  }
  await dec.flush(); dec.close();
  if (err) { want.forEach(f => f.close()); throw err; }
  return want;
}
async function reconstructPaused() {
  const gen = ++reconGen;
  if (state.playing || !renderer || !health || !patchOn() || !state.info || !state.decoderOk) return;
  const t = video.currentTime;
  if (!isShortGlitch(t)) return;
  const fps = health.fps, k = frameAt(t, fps), set = health.shortSet;
  let a = k - 1; while (a > 0 && set.has(a)) a--;
  let b = k + 1; while (b < health.n && set.has(b)) b++;
  const first = Math.max(0, a - 6);
  const frames = await decodeFrameRange(first, b);
  try {
    if (gen !== reconGen || state.playing) return;
    const P = params(), R = renderer;
    // historial del filtro temporal como en la exportación: unos fotogramas antes del bueno anterior
    for (let i = first, fst = true; i <= a; i++, fst = false) {
      const f = frames.get(i); if (!f) continue;
      R.upload(f); R.processFrame(P, fst);
    }
    const [oW, oH] = outputSize(), L = scaleLayout(layout(oW, oH), canvas.width / oW);
    R.render(P, L, { split: 0 }); R.keepS();
    // Si solo están rotas algunas franjas, el fotograma roto se procesa aparte para conservar lo bueno
    const fk0 = frames.get(k), mask = glitchBands(k);
    const band = fk0 && mask !== 63 ? (R.upload(fk0), R.processFrame(P, false, 0, false), R.keepGlitch(P, 0) ? { mask, j: 0 } : null) : null;
    const fb = frames.get(b); if (!fb) return;
    R.upload(fb); R.processFrame(P, false, distrustAfterGlitch(b));
    R.render(P, L, { split: 0 });
    // el lado "Antes" muestra el fotograma roto real, decodificado aquí mismo (el <video> puede no haber
    // terminado aún de decodificar el salto)
    const fk = frames.get(k); R.upload(fk || video);
    R.reconT = (k - a) / (b - a);
    R.reconBand = band;
    R.renderInterp(P, L, R.reconT, { split: state.compare ? state.split * canvas.width : 0, logo: logoGeom(canvas.width, canvas.height), map: prepareMap(R, video.currentTime, canvas.width, canvas.height), band });
    // El historial del filtro ya contiene el siguiente fotograma bueno (b): si el usuario avanza a él,
    // se sigue sin reiniciar (reiniciar dejaba la imagen sin limpiar y con bloques en ese paso)
    lastMediaTime = (b - 1) / fps; warmCount = WARM;
  } finally { frames.forEach(f => f.close()); }
}
let previewErrShown = false;
/** Ejecuta un paso de la vista previa sin dejar que un error detenga el bucle de reproducción. */
function safePreview(fn) {
  try { fn(); }
  catch (e) {
    console.error('[preview]', e);
    if (!previewErrShown) { previewErrShown = true; toast(String(e && e.message || e), 'error', 'Error en la vista previa (avísame con este texto)', 20000); }
  }
}
/** Un ajuste del filtro temporal cambió: en pausa se rehace el historial (sin parpadeo intermedio). */
function rewarmPaused() { if (!state.playing) { warmCount = 0; refinePaused(); } }
function reprocessCurrent() {
  if (!renderer || !state.vw) return;
  // Respuesta inmediata con el fotograma solo; en pausa, refinePaused() rehace el historial enseguida
  processVideoFrame(video.currentTime, true);
  if (!state.playing) refinePaused();
}
function onVideoFrame(now, meta) {
  // Se vuelve a pedir el siguiente fotograma ANTES de nada: un error no puede parar el bucle
  video.requestVideoFrameCallback(onVideoFrame);
  safePreview(() => { if (meta.mediaTime !== lastMediaTime) processVideoFrame(meta.mediaTime); });
  safePreview(() => {
    updateTimeUI();
    if (bActive()) { syncB(); $('#tlBHead').style.left = (video.currentTime / state.duration * 100) + '%'; }
    checkListenDrift();
    // velocidad del tramo, con las rampas suaves entre tramos contiguos (como al exportar)
    if (state.playing && hasSpeed()) { const r = rateAt(exportSegments(), video.currentTime); if (Math.abs(video.playbackRate - r) > 0.01) video.playbackRate = r; }
    if (state.playing && video.currentTime >= state.tOut - 0.5 / state.fps) {
      // varios tramos: se reproducen seguidos, como quedarán al exportar (en su orden)
      const o = segOrderIdx(), p = o.indexOf(state.seg), last = p >= o.length - 1;
      if (!last) { selectSeg(o[p + 1]); video.currentTime = state.tIn; }
      else if (state.loop) { if (state.segs.length > 1) selectSeg(o[0]); video.currentTime = state.tIn; }
      else { pause(); }
    }
  });
}
/** Al reproducir, la vista previa usa el renderer de media resolución (fluida): se avisa unos segundos de que
    en pausa y al exportar se ve con la calidad completa (si no, parece que el vídeo saldrá peor). */
let playHintTimer = 0;
function showPlayHint(on) {
  clearTimeout(playHintTimer);
  const lo = on && rendererLo && renderer && (rendererLo.workScale || 1) < (renderer.workScale || 1) * 0.99;
  $('#hudPlay').classList.toggle('hidden', !lo);
  if (lo) playHintTimer = setTimeout(() => $('#hudPlay').classList.add('hidden'), 5000);
}
/** iOS: Web Audio se silencia con el interruptor de silencio salvo que la sesión sea de «reproducción» (como un vídeo). */
function playbackSession() { try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) { /* nada */ } }
function play() {
  if (!state.vw) return;
  // El botón de reproducir es un gesto del usuario: aquí se puede crear/reanudar el audio
  if (state.listen) {
    if (!audio.ctx) { playbackSession(); audio.ctx = new AudioContext(); }
    if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    requestAnimationFrame(vuLoop);
  }
  if (video.currentTime < state.tIn || video.currentTime >= state.tOut - 1 / state.fps) {
    // con varios tramos: el que contiene el cursor, o el activo desde su inicio
    const i = segments().findIndex(s => video.currentTime >= s.a && video.currentTime < s.b - 1 / state.fps);
    if (i >= 0) selectSeg(i); else video.currentTime = state.tIn;
  }
  video.play().catch(err => toast(err.message, 'error', 'No se pudo reproducir'));
}
function pause() { video.pause(); }
video.addEventListener('play', () => { state.playing = true; syncB(true); startListen(); $('#icoPlay').classList.add('hidden'); $('#icoPause').classList.remove('hidden'); showPlayHint(true); });
function onPaused() { state.playing = false; showPlayHint(false); syncB(true); stopListen(); setTimeout(() => safePreview(() => { reprocessCurrent(); }), 30); $('#icoPlay').classList.remove('hidden'); $('#icoPause').classList.add('hidden'); }
video.addEventListener('pause', onPaused);
// Al cambiar de vídeo mientras se reproduce, el navegador lo para sin el evento «pause» (solo «emptied»)
video.addEventListener('emptied', () => { if (state.playing) onPaused(); });
video.addEventListener('seeked', () => {
  // Cuando está en pausa, procesa el nuevo fotograma (continuidad si es avance de 1 fotograma)
  if (!state.playing) setTimeout(() => safePreview(() => { if (Math.abs(video.currentTime - lastMediaTime) > 1e-4) processVideoFrame(video.currentTime); refinePaused(); }), 30);
  updateTimeUI();
  if (bActive()) { syncB(true); updateBTimeline(); }
  if (state.playing && state.listen) startListen();
});
function step(dir) {
  if (!state.vw) return;
  pause();
  // Al centro del fotograma siguiente/anterior: sin ambigüedad sobre cuál se ve
  const k = frameAt(video.currentTime, state.fps) + dir;
  video.currentTime = Math.min(state.duration, Math.max(0, (k + 0.5) / state.fps));
}
$('#btnPlay').addEventListener('click', () => (video.paused ? play() : pause()));
$('#btnPrev').addEventListener('click', () => step(-1));
$('#btnNext').addEventListener('click', () => step(1));
$('#btnLoop').addEventListener('click', () => { state.loop = !state.loop; $('#btnLoop').classList.toggle('on', state.loop); });
// El altavoz activa la escucha por WebAudio (original o procesado), sincronizada con el vídeo
$('#btnMute').addEventListener('click', () => {
  state.listen = !state.listen;
  store.set('listen', state.listen);
  if (state.listen && !audio.ctx) { playbackSession(); audio.ctx = new AudioContext(); }   // necesita el gesto del usuario
  $('#icoMuted').classList.toggle('hidden', state.listen); $('#icoSound').classList.toggle('hidden', !state.listen);
  $('#btnMute').classList.toggle('on', state.listen);
  refreshSndLabel();
  if (state.listen) requestAnimationFrame(vuLoop);
  if (state.listen) { if (state.playing) startListen(); else if (audioSourceKey()) getAudioData(audioSourceKey(), state.audio.ab, audioStatus).then(d => updateAudioInfo(audioSourceKey(), d)).catch(e => audioStatus('Error: ' + e.message)); }
  else stopListen();
});
$('#btnSegCut').addEventListener('click', () => cutSeg(video.currentTime));
$('#btnSegDel').addEventListener('click', () => removeSeg());
/** Mueve el tramo elegido un puesto antes (d = −1) o después (+1) al unirlos. */
function moveSeg(d) {
  const o = segOrderIdx().slice(), p = o.indexOf(state.seg);
  if (p < 0 || p + d < 0 || p + d >= o.length) return;
  [o[p], o[p + d]] = [o[p + d], o[p]];
  state.segOrder = o.every((v, i) => v === i) ? null : o;
  updateTimeline(); updateSummary();
}
$('#btnSegEarlier').addEventListener('click', () => moveSeg(-1));
$('#btnSegLater').addEventListener('click', () => moveSeg(1));
$('#btnSegTimeOrder').addEventListener('click', () => { state.segOrder = null; updateTimeline(); updateSummary(); });
/* Tramos: cada uno queda entre el anterior y el siguiente (sin solaparse). */
function segLo() { return state.seg > 0 ? state.segs[state.seg - 1].b : 0; }
function segHi() { return state.seg < state.segs.length - 1 ? state.segs[state.seg + 1].a : state.duration; }
function commitSeg() {
  if (state.segs[state.seg]) state.segs[state.seg] = { a: state.tIn, b: state.tOut, r: state.tRate || 1 };
  updateTimeline(); updateSummary(); trimChangedAudio();
}
function setIn(t) { state.tIn = Math.max(segLo(), Math.min(t, state.tOut - 0.1)); commitSeg(); }
function setOut(t) { state.tOut = Math.min(segHi(), Math.max(t, state.tIn + 0.1)); commitSeg(); }
function selectSeg(i) {
  if (i === state.seg || !state.segs[i]) return;
  state.seg = i; state.tIn = state.segs[i].a; state.tOut = state.segs[i].b; state.tRate = state.segs[i].r || 1;
  applyRate();
  updateTimeline(); updateSummary(); trimChangedAudio();
}
/* Velocidad del tramo (cámara lenta / acelerado). En la vista previa, con la velocidad de reproducción del vídeo;
   al exportar, con fotogramas intermedios que siguen el movimiento (ver exportWebCodecs). */
function applyRate() {
  video.playbackRate = state.tRate || 1;
  const sel = $('#segRate'); if (sel) sel.value = String(state.tRate || 1);
}
$('#segRate').addEventListener('change', e => {
  state.tRate = +e.target.value || 1;
  commitSeg(); applyRate();
});
/* ---------- Mejores momentos (momentos.js) ---------- */
/** Botón de los momentos: mientras se buscan, con el avance (para que se sepa que van a salir) */
function syncBestBtn() {
  const btn = $('#btnSegBest'), ms = state.moments || [], p = ms.length < 2 ? momentsProgress() : null;
  btn.classList.toggle('hidden', ms.length < 2 && p === null);
  btn.classList.toggle('on', !!segsBeforeBest);
  btn.disabled = p !== null;
  const txt = p !== null ? `▲ Momentos… ${Math.round(p * 100)} %` : '▲ Momentos';
  if (btn.textContent !== txt) btn.textContent = txt;
}
setInterval(() => { if (momentsProgress() !== null || $('#btnSegBest').disabled) syncBestBtn(); }, 1000);
addEventListener('momentos', () => { if (!(state.moments || []).length) segsBeforeBest = null; updateTimeline(); });
/** Tramo de ~4 s alrededor de un momento: si solo está el vídeo entero, lo sustituye; si cae en un tramo, lo elige. */
function addMoment(m) {
  if (!m) return;
  let segs = segments();
  const whole = segs.length === 1 && segs[0].a <= 0.05 && segs[0].b >= state.duration - 0.05 && (segs[0].r || 1) === 1;
  if (whole) segs = [];
  const inside = segs.findIndex(s => m.t >= s.a && m.t < s.b);
  if (inside >= 0) { state.seg = -1; selectSeg(inside); seekPreview(state.tIn); return; }
  const prev = segs.filter(s => s.b <= m.t).pop(), next = segs.find(s => s.a > m.t);
  const a = Math.max(m.a, prev ? prev.b : 0), b = Math.min(m.b, next ? next.a : state.duration);
  if (b - a < 1) { toast('No cabe un tramo aquí: está pegado a otro.', 'warn'); return; }
  segs.push({ a, b, r: 1 }); segs.sort((x, y) => x.a - y.a);
  state.segs = segs; state.seg = -1; segOrderInserted(segs.findIndex(s => s.a === a)); selectSeg(segs.findIndex(s => s.a === a)); seekPreview(a);
}
$('#btnSegBest').addEventListener('click', () => {
  if (segsBeforeBest) {   // otra vez: vuelven tus tramos
    state.segs = segsBeforeBest; segsBeforeBest = null; state.segOrder = null; state.seg = -1; selectSeg(0); seekPreview(state.tIn);
    toast('Vuelven tus tramos.', 'info'); return;
  }
  const ms = state.moments || [];
  if (!ms.length) return;
  segsBeforeBest = segments().map(s => ({ ...s }));
  state.segs = ms.map(m => ({ a: m.a, b: m.b, r: 1 })); state.segOrder = null; state.seg = -1; selectSeg(0); seekPreview(state.tIn);
  toast(`${ms.length} mejores momentos, un tramo de ~4 s cada uno. Ajústalos o ponles cámara lenta; pulsa «▲ Momentos» otra vez para volver a tus tramos.`, 'info', 'Mejores momentos', 9000);
});

/** Divide el tramo seleccionado en el cursor: para poner a otra velocidad solo una parte (p. ej. un picado a cámara lenta). */
function splitSeg(t) {
  if (!state.vw) return;
  if (t <= state.tIn + 0.2 || t >= state.tOut - 0.2) { toast('Pon el cursor dentro del tramo seleccionado (a más de 0,2 s de su inicio y su fin) y vuelve a pulsar «✂ Tramo».', 'warn'); return; }
  const segs = segments(), i = Math.max(0, state.seg), s = segs[i];
  segs.splice(i, 1, { a: s.a, b: t, r: s.r || 1 }, { a: t, b: s.b, r: s.r || 1 });
  state.segs = segs; state.seg = -1; segOrderInserted(i + 1);
  selectSeg(i + 1);
  toast(`Tramo dividido: ahora tienes ${segs.length}. Elige la velocidad del tramo seleccionado (p. ej. 50 % para cámara lenta).`, 'info');
}
/** «✂ Tramo»: dentro de un tramo lo divide en el cursor (p. ej. para poner un picado a cámara lenta); fuera, crea uno nuevo. */
function cutSeg(t) {
  if (!state.vw) return;
  const i = segments().findIndex(s => t > s.a && t < s.b);
  if (i < 0) { addSeg(t); return; }
  if (i !== state.seg) selectSeg(i);
  splitSeg(t);
}
/** Nuevo tramo en el cursor: hasta 5 s o hasta el siguiente tramo. */
function addSeg(t) {
  if (!state.vw) return;
  const segs = segments();
  if (segs.some(s => t >= s.a && t < s.b)) { toast('Mueve el cursor fuera de los tramos que ya tienes y vuelve a pulsar «✂ Tramo».', 'warn'); return; }
  const next = segs.find(s => s.a > t), b = Math.min(next ? next.a : state.duration, t + 5);
  if (b - t < 0.2) { toast('No cabe otro tramo aquí.', 'warn'); return; }
  segs.push({ a: t, b, r: 1 }); segs.sort((x, y) => x.a - y.a);
  state.segs = segs; state.seg = segs.findIndex(s => s.a === t); segOrderInserted(state.seg);
  state.tIn = t; state.tOut = b; state.tRate = 1; applyRate();
  updateTimeline(); updateSummary(); trimChangedAudio();
  toast(`Tramo ${state.seg + 1} de ${segs.length}: ajusta su inicio y fin. Se exportan unidos.`, 'info');
}
function removeSeg() {
  if (state.segs.length < 2) return;
  state.segs = segments(); state.segs.splice(state.seg, 1); segOrderRemoved(state.seg);
  const i = Math.min(state.seg, state.segs.length - 1);
  state.seg = -1; selectSeg(i);
}
let trimAudioTimer = null;
/** La normalización se mide sobre el tramo: al cambiarlo se recalcula (sin volver a limpiar). */
function trimChangedAudio() {
  clearTimeout(trimAudioTimer);
  trimAudioTimer = setTimeout(() => { if (!$('[data-pane=audio]').classList.contains('hidden')) drawWave(); }, 400);
}

document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea') || !state.vw) return;
  if (e.code === 'Space') { e.preventDefault(); video.paused ? play() : pause(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  else if (e.key === 'i' || e.key === 'I') setIn(video.currentTime);
  else if (e.key === 'o' || e.key === 'O') setOut(video.currentTime);
  else if (e.key === 'n' || e.key === 'N') cutSeg(video.currentTime);
  else if (e.key === 'c' || e.key === 'C') { state.compare = !state.compare; updateSplitUI(); requestRender(); }
});

/* Línea de tiempo */
function updateTimeUI() {
  $('#tCur').textContent = fmtTime(video.currentTime);
  if (state.duration) $('#tlHead').style.left = (video.currentTime / state.duration * 100) + '%';
}
function updateTimeline() {
  const d = state.duration || 1;
  const a = state.tIn / d * 100, b = state.tOut / d * 100;
  $('#tlIn').style.left = a + '%'; $('#tlOut').style.left = b + '%';
  if (health) requestAnimationFrame(drawHealth);
  $('#tlRange').style.left = a + '%'; $('#tlRange').style.width = (b - a) + '%';
  // tramos no activos (numerados) y número del activo
  const multi = state.segs.length > 1;
  const pct = r => (r && r !== 1 ? ` · ${Math.round(r * 100)} %` : '');
  const o = segOrderIdx(), num = i => o.indexOf(i) + 1;   // número: su puesto al unirlos (por defecto, el del tiempo)
  const timeOrder = o.every((v, i) => v === i);
  $('#tlSegs').innerHTML = multi ? state.segs.map((s, i) => i === state.seg ? '' :
    `<div class="tl-seg${s.r && s.r !== 1 ? ' tl-rate' : ''}" data-i="${i}" style="left:${s.a / d * 100}%;width:${(s.b - s.a) / d * 100}%"><span class="tl-num">${num(i)}${pct(s.r)}</span></div>`).join('') : '';
  $('#tlRange').innerHTML = multi || state.tRate !== 1 ? `<span class="tl-num">${multi ? num(state.seg) : ''}${pct(state.tRate)}</span>` : '';
  $('#tlRange').classList.toggle('tl-rate', (state.tRate || 1) !== 1);
  // mejores momentos: marcas ▲ (tocar una crea un tramo alrededor) y el botón de todos
  const ms = state.moments || [], WHY = { velocidad: 'Velocidad', giro: 'Giro cerrado', picado: 'Picado', rasante: 'Pasada rasante', movimiento: 'Mucho movimiento' };
  $('#tlMarks').innerHTML = ms.map((m, i) => `<button class="tl-mark" data-m="${i}" style="left:${m.t / d * 100}%" title="${WHY[m.why] || m.why}${m.why === 'velocidad' || m.why === 'rasante' ? ` (${Math.round(m.value)} km/h)` : ''} · ${fmtTime(m.t)}: toca para crear un tramo">▲</button>`).join('');
  syncBestBtn();
  $('#btnSegDel').classList.toggle('hidden', !multi);
  // orden al unirlos: mover el tramo elegido antes o después; «Por tiempo» lo deshace
  $('#btnSegEarlier').classList.toggle('hidden', !multi); $('#btnSegLater').classList.toggle('hidden', !multi);
  $('#btnSegEarlier').disabled = o.indexOf(state.seg) <= 0; $('#btnSegLater').disabled = o.indexOf(state.seg) >= o.length - 1;
  $('#btnSegTimeOrder').classList.toggle('hidden', !multi || timeOrder);
  $('#lblIn').textContent = fmtTime(state.tIn); $('#lblOut').textContent = fmtTime(state.tOut);
  $('#lblLen').textContent = multi ? `Tramo ${num(state.seg)}/${state.segs.length} · total ${fmtTime(segTotal())}` : 'Duración ' + fmtTime(segTotal());
  $('#tDur').textContent = fmtTime(state.duration);
  if (bActive()) updateBTimeline();   // la barra Piloto atenúa lo que queda fuera de los tramos
  updateTimeUI();
}
(() => {
  const tl = $('#timeline');
  let mode = null;
  const tAt = e => { const r = tl.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * state.duration; };
  tl.addEventListener('pointerdown', e => {
    if (!state.duration) return;
    const mk = e.target.closest('.tl-mark');
    if (mk) { e.stopPropagation(); addMoment((state.moments || [])[+mk.dataset.m]); return; }
    const seg = e.target.closest('.tl-seg');
    if (seg) { selectSeg(+seg.dataset.i); seekPreview(state.tIn); return; }   // elegir otro tramo
    mode = e.target.id === 'tlIn' ? 'in' : e.target.id === 'tlOut' ? 'out' : 'seek';
    tl.setPointerCapture(e.pointerId);
    move(e);
  });
  const move = e => {
    if (!mode) return;
    const t = tAt(e);
    if (mode === 'in') { setIn(t); seekPreview(state.tIn); }
    else if (mode === 'out') { setOut(t); seekPreview(state.tOut); }
    else seekPreview(t);
  };
  tl.addEventListener('pointermove', move);
  tl.addEventListener('pointerup', () => { mode = null; });
})();
let seekTimer = null;
function seekPreview(t) {
  clearTimeout(seekTimer);
  seekTimer = setTimeout(() => { video.currentTime = t; }, 15);
  $('#tlHead').style.left = (t / state.duration * 100) + '%';
}

export {
  rewarmPaused,
  pause,
  reprocessCurrent,
  requestRender,
  startPreviewLoop,
  updateTimeline,
};
