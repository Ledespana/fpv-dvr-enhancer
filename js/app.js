/* ==========================================================================
   FPV DVR Enhancer · punto de entrada
   --------------------------------------------------------------------------
   Módulos (ES, sin paso de compilación):
     shaders.js      GLSL de la cadena de procesado
     renderer.js     Renderer WebGL2 (cadena de procesado en GPU; ver cabecera)
     estado.js       estado, ajustes (Señal + Estilo), almacenamiento y geometría de salida
     ui-util.js      $, toasts, modales, lienzo y renderers de la vista previa
     ui.js           paneles Imagen y Formato, visor, logo
     reproduccion.js bucle de vista previa, reconstrucción en pausa, línea de tiempo
     piloto.js       segunda cámara (piloto / mandos)
     audio.js        audio: decodificación, Worker de limpieza, escucha previa
     audio-dsp.js    DSP de audio (también lo usa audio-worker.js)
     salud.js        análisis de la señal de todo el clip y fallos cortos
     carga.js        carga del vídeo y lectura del contenedor (mp4box)
     analisis.js     barras negras, ruido y máscara del OSD
     exportar.js     exportación WebCodecs (y MediaRecorder de reserva)
   Este archivo: ayudas emergentes y arranque.
   ========================================================================== */
import { LANG } from './i18n.js';   // primero: traduce el documento antes de que arranque la app

import { osdMaskCanvas } from './analisis.js';
import { audio, decodeAudioTrack, refreshSndLabel, syncAudioUI } from './audio.js';
import { loadFile } from './carga.js';
import './portada.js';
import { layout, outputSize, params, state } from './estado.js';
import { updateSummary } from './exportar.js';
import { mapa } from './mapa.js';
import './graficos.js';   // gráficos por separado (MP4 o MOV transparente)
import './telemetria.js';   // modo cámara: el vídeo de la cámara con el GPS del DVR de las gafas
import { health, scanStatus } from './salud.js';
import { $, busy, DEV, renderer, toast, video } from './ui-util.js';
import { buildControls, renderPresets, syncControls, syncFormatUI, syncLevelStyleUI, updateSplitUI } from './ui.js';

/* ==========================================================================
   Tooltips de ayuda (iconos "i")
   ========================================================================== */
(() => {
  const tip = document.createElement('div');
  tip.className = 'tip hidden';
  document.body.appendChild(tip);
  let cur = null;
  const show = el => {
    cur = el;
    tip.textContent = el.dataset.tip;
    tip.classList.remove('hidden');
    const r = el.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
    const x = Math.min(window.innerWidth - tw - 8, Math.max(8, r.left + r.width / 2 - tw / 2));
    let y = r.top - th - 8;
    if (y < 8) y = r.bottom + 8;
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  };
  const hide = () => { cur = null; tip.classList.add('hidden'); };
  document.addEventListener('mouseover', e => { const el = e.target.closest('.info'); if (el) show(el); });
  document.addEventListener('mouseout', e => { if (e.target.closest('.info')) hide(); });
  document.addEventListener('focusin', e => { if (e.target.matches('.info')) show(e.target); });
  document.addEventListener('focusout', e => { if (e.target.matches('.info')) hide(); });
  // En móvil: toque para abrir/cerrar; evita que el clic active el control de la etiqueta
  document.addEventListener('click', e => {
    const el = e.target.closest('.info');
    if (el) { e.preventDefault(); e.stopPropagation(); cur === el ? hide() : show(el); }
    else if (cur) hide();
  }, true);
  document.querySelector('.panel-body').addEventListener('scroll', hide, { passive: true });
})();

/* ==========================================================================
   Arranque
   ========================================================================== */
function init() {
  buildControls();
  renderPresets();
  syncControls();
  syncLevelStyleUI();
  syncFormatUI();
  updateSplitUI();
  syncAudioUI();
  // Estado inicial del botón de sonido
  $('#icoMuted').classList.toggle('hidden', state.listen); $('#icoSound').classList.toggle('hidden', !state.listen);
  $('#btnMute').classList.toggle('on', state.listen);
  $('#btnMute').title = 'Activar / silenciar el sonido (limpio u original, según la pestaña Audio)';
  refreshSndLabel();
  updateSummary();
  $('#compat').innerHTML = `<dt>WebGL2</dt><dd>${document.createElement('canvas').getContext('webgl2') ? '✓' : 'no disponible'}</dd>
    <dt>WebCodecs</dt><dd>${'VideoEncoder' in window ? '✓' : 'no disponible'}</dd>`;
  // Navegador en español y sin idioma elegido: se avisa de la versión en español (sin redirigir)
  try {
    if (LANG === 'en' && /^es\b/i.test(navigator.language || '') && !localStorage.getItem('fpvenh.lang'))
      toast('La herramienta también está en español: pulsa ES arriba a la derecha.', 'info', 'Español', 10000);
  } catch (e) { /* almacenamiento no disponible */ }
  // Móvil: funciona, pero está pensada para ordenador (memoria, GPU y exportación)
  if (matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820)
    toast('Funciona mejor en un ordenador con Chrome o Edge. En el móvil puede ir lenta o no poder exportar vídeos largos.', 'info', 'Móvil', 9000);
  if (!('VideoEncoder' in window)) toast('Este navegador no tiene WebCodecs: la exportación será en tiempo real. Recomendado: Chrome o Edge.', 'warn', 'Aviso', 9000);
  // Pruebas en local: ?src=URL carga un vídeo directamente
  const src = DEV && new URLSearchParams(location.search).get('src');
  if (src && /^[\w./-]+$/.test(src) && !src.startsWith('//')) {
    busy(true, 'Descargando vídeo de prueba…');
    fetch(src).then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); })
      .then(b => loadFile(new File([b], src.split('/').pop(), { type: 'video/mp4' })))
      .catch(e => { busy(false); toast(String(e), 'error', 'No se pudo cargar ?src'); });
  }
}
init();
if (DEV) window.__app = { get health() { return health; }, get scan() { return scanStatus(); }, get lastVShift() { return renderer && renderer.debugVShift()[0]; }, state, get renderer() { return renderer; }, video, params, layout, outputSize, decodeAudioTrack, audio, get osdMask() { return osdMaskCanvas; }, mapa };

