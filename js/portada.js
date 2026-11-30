import { loadFile } from './carga.js';
import { LANG, refreshLangLink } from './i18n.js';
import { $ } from './ui-util.js';

/* ==========================================================================
   Portada (/, /es) y herramienta a pantalla completa (/app, /es/app)
   --------------------------------------------------------------------------
   Es la misma página: el modo lo pone la clase «mode-app» de <html> (script del
   <head>). El botón de la portada cambia de vista al instante con pushState; las
   direcciones también funcionan directamente (netlify.toml). En local: ?app.
   ========================================================================== */
const landing = $('#landing');
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const ES = LANG === 'es';
// enlace a la sección del modo cámara de la guía, en el idioma de la portada
{ const g = $('#camGuide'); if (g) g.href = ES ? '/es/guia#es-camera' : '/guide#camera'; }
// «Mándanos el vídeo» (GPS no encontrado): el formulario de la guía con el tipo ya puesto
{ const g = $('#gpsReport'); if (g) g.href = ES ? '/es/guia?kind=gps#es-report' : '/guide?kind=gps#report'; }
function viewUrl(app) {
  if (LOCAL) {
    const q = new URLSearchParams(location.search);
    if (app) q.set('app', ''); else { q.delete('app'); q.delete('src'); }
    const qs = q.toString().replace(/=(&|$)/g, '$1');
    return location.pathname + (qs ? '?' + qs : '');
  }
  return (ES ? '/es' : '') + (app ? '/app' : '') || '/';
}
function setMode(app, push) {
  document.documentElement.classList.toggle('mode-app', app);
  if (push) history.pushState({ app }, '', viewUrl(app));
  refreshLangLink();
  window.scrollTo(0, 0);
  // el lienzo de la vista previa se mide al mostrarse
  if (app) requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
}
const heroBtn = $('#heroOpen'), brand = $('#brandHome');
heroBtn.href = viewUrl(true); brand.href = viewUrl(false);
const plainClick = e => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
heroBtn.addEventListener('click', e => { if (!plainClick(e)) return; e.preventDefault(); setMode(true, true); });
brand.addEventListener('click', e => { if (!plainClick(e)) return; e.preventDefault(); setMode(false, true); });
window.addEventListener('popstate', () => setMode(/\/app\/?$/.test(location.pathname) || /[?&]app\b/.test(location.search), false));

// Arrastrar un vídeo sobre la portada
(() => {
  let depth = 0;
  landing.addEventListener('dragenter', e => { e.preventDefault(); depth++; landing.classList.add('over'); });
  landing.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; landing.classList.remove('over'); } });
  landing.addEventListener('dragover', e => e.preventDefault());
  landing.addEventListener('drop', e => {
    e.preventDefault(); depth = 0; landing.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) { setMode(true, true); loadFile(f); }   // soltar un vídeo en la portada abre la herramienta con él
  });
})();

/* Ejemplos (horizontal y vertical): solo se descargan y reproducen al verlos. Si el navegador bloquea la
   reproducción automática (p. ej. Safari en ahorro de energía), se muestran los controles para que se vea que es un vídeo. */
document.querySelectorAll('.ex-video').forEach(v => {
  new IntersectionObserver(([en]) => {
    if (en.isIntersecting) v.play().catch(() => { v.controls = true; }); else v.pause();
  }, { threshold: 0.3 }).observe(v);
});

/* Minimapa GPS y vuelo 3D: un vídeo y tres botones; cada ejemplo se descarga solo al elegirlo */
(() => {
  const demo = document.getElementById('mapDemo');
  if (!demo) return;
  const btns = document.querySelectorAll('.map-demo-seg button');
  btns.forEach(b => b.addEventListener('click', () => {
    btns.forEach(x => { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', String(x === b)); });
    demo.poster = `img/landing/${b.dataset.demo}.jpg`;
    demo.src = `img/landing/${b.dataset.demo}.mp4`;
    demo.play().catch(() => { demo.controls = true; });
  }));
})();

/* Comparador: dos vídeos sincronizados (img/landing/before.mp4 y after.mp4) y una cortinilla.
   Si los archivos no existen, el comparador sigue oculto y la portada ocupa todo el ancho. */
(async () => {
  const box = $('#compare');
  const vA = box.querySelector('.cmp-after'), vB = box.querySelector('.cmp-before');
  const ok = async url => { try { return (await fetch(url, { method: 'HEAD' })).ok; } catch (e) { return false; } };
  // En pantallas pequeñas o con ahorro de datos, la versión ligera (640×360) si existe
  const small = matchMedia('(max-width: 720px)').matches || (navigator.connection && navigator.connection.saveData);
  let before = box.dataset.before, after = box.dataset.after;
  if (small && box.dataset.beforeSm && (await ok(box.dataset.beforeSm)) && (await ok(box.dataset.afterSm))) { before = box.dataset.beforeSm; after = box.dataset.afterSm; }
  else if (!(await ok(before)) || !(await ok(after))) return;
  vB.src = before; vA.src = after;
  box.classList.remove('hidden');

  // Arrastre con ratón o dedo sobre toda la caja (Safari no agranda la zona táctil de un <input range>
  // estirado, así que no se podía mover). El <input> queda para el teclado y los lectores de pantalla.
  const range = box.querySelector('.cmp-range');
  const setPos = p => { p = Math.min(100, Math.max(0, p)); box.style.setProperty('--pos', p + '%'); range.value = p; };
  const fromEvent = e => { const r = box.getBoundingClientRect(); setPos((e.clientX - r.left) / r.width * 100); };
  let dragging = false;
  box.addEventListener('pointerdown', e => { dragging = true; box.setPointerCapture(e.pointerId); box.classList.add('dragging'); fromEvent(e); });
  box.addEventListener('pointermove', e => { if (dragging) fromEvent(e); });
  const stop = () => { dragging = false; box.classList.remove('dragging'); };
  box.addEventListener('pointerup', stop); box.addEventListener('pointercancel', stop);
  range.addEventListener('input', () => setPos(+range.value));

  // el «antes» sigue al «después» (un solo reloj)
  const sync = () => { if (Math.abs(vB.currentTime - vA.currentTime) > 0.05) vB.currentTime = vA.currentTime; };
  vA.addEventListener('play', () => { sync(); vB.play().catch(() => {}); });
  vA.addEventListener('pause', () => vB.pause());
  vA.addEventListener('seeked', sync);
  vA.addEventListener('timeupdate', sync);

  // solo se reproduce mientras se ve
  new IntersectionObserver(([en]) => {
    if (en.isIntersecting) vA.play().catch(() => {}); else vA.pause();
  }, { threshold: 0.3 }).observe(box);
})();
