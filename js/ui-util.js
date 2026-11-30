import { state } from './estado.js';
import { Renderer } from './renderer.js';

/* ==========================================================================
   UI: utilidades
   ========================================================================== */
/** Entorno local de desarrollo: solo aquí se exponen los ganchos de prueba (window.__app, ?src=…). */
const DEV = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const video = $('#video');
const canvas = $('#view');
let renderer = null;        // calidad completa (pausa y exportación)
let rendererLo = null;      // reproducción fluida a media resolución (mismo lienzo y contexto GL)
/** Aplica una operación a los dos renderers de la vista previa. */
/** Crea los dos renderers sobre el lienzo de la vista previa (solo la primera vez). */
function initRenderers() {
  if (!renderer) {
    renderer = new Renderer(canvas);
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); toast('La GPU ha reiniciado el contexto WebGL. Recarga la página.', 'error', 'WebGL perdido', 15000); });
  }
  if (!rendererLo) rendererLo = new Renderer(canvas);
}
function eachR(fn) { if (renderer) fn(renderer); if (rendererLo) fn(rendererLo); }
/** Renderer activo: media resolución mientras se reproduce, completo en pausa. */
function activeR() { return state.playing && rendererLo ? rendererLo : renderer; }

function toast(msg, kind = 'info', title = '', ms = 6000) {
  const el = document.createElement('div');
  el.className = 'toast t-' + kind;   // t-: «.info» ya es el icono de ayuda (círculo de 15 px)
  el.innerHTML = (title ? `<b></b>` : '') + '<span></span>';
  if (title) el.querySelector('b').textContent = title;
  el.querySelector('span').textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}
function fmtTime(t) {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}
function busy(on, text) { $('#busy').classList.toggle('hidden', !on); if (text) $('#busyText').textContent = text; }
function setRangeFill(input) {
  const p = (input.value - input.min) / (input.max - input.min) * 100;
  input.style.setProperty('--p', p + '%');
}
function bindPair(range, num, get, set) {
  const sync = v => { range.value = v; num.value = v; setRangeFill(range); };
  range.addEventListener('input', () => { set(+range.value); num.value = range.value; setRangeFill(range); });
  num.addEventListener('change', () => {
    let v = +num.value; if (!isFinite(v)) v = get();
    v = Math.min(+num.max, Math.max(+num.min, v)); set(v); sync(v);
  });
  sync(get());
  return sync;
}

export {
  DEV,
  $,
  $$,
  activeR,
  bindPair,
  busy,
  canvas,
  eachR,
  fmtTime,
  initRenderers,
  renderer,
  rendererLo,
  setRangeFill,
  toast,
  video,
};
