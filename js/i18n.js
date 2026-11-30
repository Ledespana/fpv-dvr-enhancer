/* ==========================================================================
   Idiomas: inglés por defecto (en /) y español (en /es; /eng redirige a /).
   El texto de la app está escrito en español. En inglés se traduce el documento al cargar y un observador
   traduce al vuelo todo lo que el código escriba después (avisos, estados, ayudas), con un diccionario
   de frases exactas y patrones para las que llevan números.
   En local también vale ?lang=en / ?lang=es.
   ========================================================================== */
import { EN, EN_PATTERNS } from './i18n-en.js';

const params = new URLSearchParams(location.search);
const ON_ES_PATH = /^\/es(\/|$)/.test(location.pathname);
const LANG = params.get('lang') === 'en' || params.get('lang') === 'es' ? params.get('lang') : (ON_ES_PATH ? 'es' : 'en');
const ATTRS = ['title', 'placeholder', 'data-tip', 'aria-label', 'alt'];

/** Traduce una frase (exacta, o por patrón si lleva valores). Sin traducción, la devuelve tal cual. */
function tr(s) {
  if (LANG !== 'en' || !s) return s;
  const core = s.trim();
  if (!core) return s;
  let out = EN[core];
  if (out === undefined) {
    for (const [re, fn] of EN_PATTERNS) { const m = core.match(re); if (m) { out = fn(m); break; } }
  }
  if (out === undefined || out === core) return s;
  const lead = s.slice(0, s.indexOf(core)), trail = s.slice(s.indexOf(core) + core.length);
  return lead + out + trail;
}

function translateNode(n) {
  if (n.nodeType === 3) {
    const p = n.parentNode;
    if (p && (p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE')) return;
    const v = tr(n.data);
    if (v !== n.data) n.data = v;
    return;
  }
  if (n.nodeType !== 1) return;
  for (const a of ATTRS) {
    if (n.hasAttribute(a)) { const v = n.getAttribute(a), t = tr(v); if (t !== v) n.setAttribute(a, t); }
  }
  if (n.nodeName === 'OPTION' || n.childNodes.length) for (const c of n.childNodes) translateNode(c);
}

/** Enlace para cambiar de idioma en la misma vista: / ↔ /es y /app ↔ /es/app en la web publicada; ?lang= en local. */
function otherLangHref() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && !ON_ES_PATH;
  if (local) {
    const q = new URLSearchParams(location.search); q.set('lang', LANG === 'en' ? 'es' : 'en');
    return location.pathname + '?' + q.toString();
  }
  const app = document.documentElement.classList.contains('mode-app');
  return ((LANG === 'en' ? '/es' : '') + (app ? '/app' : '') || '/') + location.search;
}
function refreshLangLink() { document.querySelectorAll('[data-lang-switch]').forEach(sw => { sw.href = otherLangHref(); }); }

if (LANG === 'es') {
  document.documentElement.lang = 'es';
  document.title = 'FPV DVR Enhancer · limpia el DVR analógico y mejora el de DJI y Walksnail';
  const md = document.querySelector('meta[name="description"]');
  if (md) md.content = 'Limpia el DVR de FPV analógico en tu navegador (nieve, estática, arcoíris) y mejora el DVR de las gafas DJI o Walksnail con color, filtro ND y cámara lenta. Gratis, sin subir nada.';
}
if (LANG === 'en') {
  translateNode(document.body);
  new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'characterData') translateNode(m.target);
      else if (m.type === 'attributes') translateNode(m.target);
      else m.addedNodes.forEach(translateNode);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
}

document.documentElement.classList.remove('i18n-pending');

// Selectores de idioma (cabecera de la herramienta y portada)
document.querySelectorAll('[data-lang-switch]').forEach(sw => {
  sw.href = otherLangHref();
  sw.textContent = LANG === 'en' ? 'ES' : 'EN';
  sw.title = LANG === 'en' ? 'Ver en español' : 'View in English';
  sw.addEventListener('click', () => { try { localStorage.setItem('fpvenh.lang', LANG === 'en' ? 'es' : 'en'); } catch (e) { /* nada */ } });
});

/** Sufijo del archivo exportado. */
const OUT_SUFFIX = LANG === 'en' ? '_enhanced' : '_mejorado';

export { refreshLangLink, LANG, tr, OUT_SUFFIX, otherLangHref };
