import { layout, outputSize, state, store } from './estado.js';
import { requestRender } from './reproduccion.js';
import { $, eachR, setRangeFill } from './ui-util.js';
import { LANG } from './i18n.js';

/* ==========================================================================
   Texto sobre el vídeo (títulos, pies, @usuario…)
   --------------------------------------------------------------------------
   Todas las capas se dibujan con Canvas 2D en una imagen transparente del
   tamaño de la salida; el renderer la mezcla al final (como el logo), así que
   no le afecta ningún procesado y no cuesta nada por fotograma. Las posiciones
   van normalizadas (0–1) respecto a la salida: sirven para cualquier formato.
   Se arrastran con unas cajas invisibles encima de la vista previa.
   ========================================================================== */
const FONTS = {
  sans: { css: '800 {px}px Inter, system-ui, sans-serif', label: 'Moderna' },
  mono: { css: '500 {px}px "JetBrains Mono", ui-monospace, monospace', label: 'OSD' },
  serif: { css: 'italic 700 {px}px Georgia, "Times New Roman", serif', label: 'Clásica' },
};
const COLORS = ['#ffffff', '#ffd400', '#ff7a45', '#37d6c4', '#111111'];
/* Pegatinas incluidas: imagen (img/stickers) o dibujadas por la app ('logo': nuestro logo; 'brand': logo y nombre). */
const STICKERS = {
  logo: { label: 'Logo FPV DVR Enhancer', size: 0.12 },
  brand: { label: 'FPV DVR Enhancer', size: 0.5 },
  betafpv: { src: 'img/stickers/betafpv.png', label: 'BETAFPV', size: 0.42 },
  air65: { src: 'img/stickers/air65.png', label: 'Air65', size: 0.34 },
  m75a: { src: 'img/stickers/meteor75-analog.png', label: 'Meteor75 analógico', size: 0.34 },
  m75d: { src: 'img/stickers/meteor75-dji.png', label: 'Meteor75 DJI', size: 0.34 },
};
const isSticker = t => t.kind === 'sticker';
const hasContent = t => (isSticker(t) ? !!t.src : t.text.trim());

/* Imágenes de las pegatinas: se cargan una vez; al llegar, se vuelve a dibujar la capa. */
const imgCache = new Map();
function stickerImg(src) {
  let im = imgCache.get(src);
  if (!im) {
    im = new Image();
    im.onload = () => refreshTextOverlay();
    im.src = STICKERS[src] ? STICKERS[src].src : src;   // clave de una incluida, o data: URL de una subida
    imgCache.set(src, im);
  }
  return im.complete && im.naturalWidth ? im : null;
}

/** Nuestro logo (y nombre, si withText), dibujado (sin imagen): devuelve { w, h }. */
function drawBrand(ctx, cx, cy, wTarget, measureOnly, withText = true) {
  ctx.save();
  const h0 = 100, fpx = h0 * 0.6, gap = withText ? h0 * 0.28 : 0;
  ctx.font = `800 ${fpx}px Inter, system-ui, sans-serif`;
  const tw = withText ? ctx.measureText('FPV DVR Enhancer').width : 0, w0 = h0 + gap + tw;
  const k = wTarget / w0, w = w0 * k, h = h0 * k;
  if (!measureOnly) {
    ctx.translate(cx - w / 2, cy - h / 2); ctx.scale(k, k);
    ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 14; ctx.shadowOffsetY = 3;
    // marca: cuadrado redondeado, línea naranja y punto turquesa (el icono de la web, en 64 unidades)
    const u = h0 / 64;
    ctx.fillStyle = '#15181e'; ctx.beginPath(); ctx.roundRect(0, 0, h0, h0, 14 * u); ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = '#ff7a45'; ctx.lineWidth = 5 * u; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath(); [[12, 40], [24, 24], [34, 36], [42, 28], [52, 40]].forEach(([x, y], i) => (i ? ctx.lineTo(x * u, y * u) : ctx.moveTo(x * u, y * u))); ctx.stroke();
    ctx.fillStyle = '#37d6c4'; ctx.beginPath(); ctx.arc(46 * u, 18 * u, 5 * u, 0, Math.PI * 2); ctx.fill();
    if (withText) {
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.strokeStyle = 'rgba(0,0,0,.8)'; ctx.lineWidth = fpx * 0.14; ctx.strokeText('FPV DVR Enhancer', h0 + gap, h0 / 2);
    ctx.fillStyle = '#fff'; ctx.fillText('FPV DVR Enhancer', h0 + gap, h0 / 2);
    }
  }
  ctx.restore();
  return { w, h };
}
/** Dibuja una pegatina centrada en (cx, cy) con ancho size·W; devuelve su caja en px (o null si aún no ha cargado). */
function drawSticker(ctx, t, W, H) {
  const cx = t.x * W, cy = t.y * H, w = t.size * W;
  if (t.src === 'brand' || t.src === 'logo') { const r = drawBrand(ctx, cx, cy, w, false, t.src === 'brand'); return { cx, cy, w: r.w, h: r.h }; }
  const im = stickerImg(t.src);
  if (!im) return null;
  const h = w * im.naturalHeight / im.naturalWidth;
  ctx.save();
  if (t.shadow) { ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = w * 0.04; ctx.shadowOffsetY = w * 0.015; }
  ctx.drawImage(im, cx - w / 2, cy - h / 2, w, h);
  ctx.restore();
  return { cx, cy, w, h };
}
const LINE_H = 1.15;

state.texts = (store.get('texts', []) || []).filter(t => t && (typeof t.text === 'string' || (t.kind === 'sticker' && t.src)));
let selId = null;
const save = () => store.set('texts', state.texts);
const fontOf = (t, px) => (FONTS[t.font] || FONTS.sans).css.replace('{px}', px.toFixed(1));

/** Dibuja los textos en ctx (W×H) y devuelve sus cajas normalizadas { id, x, y, w, h }. */
function drawTexts(ctx, W, H) {
  const boxes = [];
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  for (const t of state.texts) {
    if (isSticker(t)) {
      const r = drawSticker(ctx, t, W, H);
      if (r) boxes.push({ id: t.id, x: (r.cx - r.w / 2) / W, y: (r.cy - r.h / 2) / H, w: r.w / W, h: r.h / H });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
      continue;
    }
    if (!t.text.trim()) continue;
    const px = t.size * W, lines = t.text.split('\n'), lh = px * LINE_H;
    ctx.font = fontOf(t, px);
    const cx = t.x * W, cy = t.y * H, top = cy - (lines.length - 1) * lh / 2;
    let wMax = 0;
    lines.forEach((ln, i) => {
      const y = top + i * lh;
      wMax = Math.max(wMax, ctx.measureText(ln).width);
      if (t.outline) {
        ctx.strokeStyle = t.color === '#111111' ? 'rgba(255,255,255,.9)' : 'rgba(0,0,0,.85)';
        ctx.lineWidth = Math.max(2, px * 0.16);
        ctx.strokeText(ln, cx, y);
      } else {
        ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = px * 0.18; ctx.shadowOffsetY = px * 0.05;
      }
      ctx.fillStyle = t.color;
      ctx.fillText(ln, cx, y);
      ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
    });
    const bw = wMax + px * 0.5, bh = lines.length * lh + px * 0.3;
    boxes.push({ id: t.id, x: (cx - bw / 2) / W, y: (cy - bh / 2) / H, w: bw / W, h: bh / H });
  }
  return boxes;
}

/** Imagen de los textos a W×H y sus cajas ({ canvas: null } si no hay ninguno). */
function renderText(W, H) {
  if (!state.texts.some(hasContent)) return { canvas: null, boxes: [] };
  const c = document.createElement('canvas');
  c.width = Math.round(W); c.height = Math.round(H);
  const boxes = drawTexts(c.getContext('2d'), c.width, c.height);
  return { canvas: c, boxes };
}
/** Para la exportación: solo la imagen. */
function renderTextCanvas(W, H) { return renderText(W, H).canvas; }

/** Vuelve a dibujar la capa de texto de la vista previa (al editar o al cambiar de formato). */
function refreshTextOverlay() {
  if (!state.vw) return;
  const [oW, oH] = outputSize();
  // la vista previa no necesita más de ~1440 px en el lado largo
  const k = Math.min(1, 1440 / Math.max(oW, oH));
  const { canvas, boxes } = renderText(oW * k, oH * k);
  eachR(r => r.setOverlay(canvas));
  placeBoxes(boxes);
  requestRender();
}
// Las fuentes web llegan después: al cargarlas se vuelve a dibujar
if (document.fonts) document.fonts.ready.then(() => { if (state.texts.length) refreshTextOverlay(); });
Promise.all(['800 40px Inter', '500 40px "JetBrains Mono"'].map(f => document.fonts?.load(f).catch(() => {}))).then(() => { if (state.texts.length) refreshTextOverlay(); });

/* ---------- Cajas para arrastrar en la vista previa ---------- */
/** Coloca las cajas (reutiliza las que ya existen: así no se pierde el arrastre en curso). */
function placeBoxes(boxes) {
  const wrap = $('#canvasWrap');
  const old = new Map([...wrap.querySelectorAll('.text-box')].map(el => [el.dataset.id, el]));
  for (const b of boxes) {
    let el = old.get(b.id);
    old.delete(b.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'text-box'; el.dataset.id = b.id;
      el.title = 'Arrastra para mover el texto';
      wrap.appendChild(el);
    }
    el.classList.toggle('sel', b.id === selId);
    Object.assign(el.style, { left: b.x * 100 + '%', top: b.y * 100 + '%', width: b.w * 100 + '%', height: b.h * 100 + '%' });
  }
  old.forEach(el => el.remove());
}
(() => {
  const wrap = $('#canvasWrap');
  let drag = null;
  wrap.addEventListener('pointerdown', e => {
    const el = e.target.closest('.text-box');
    if (!el) return;
    e.stopPropagation(); e.preventDefault();
    const t = state.texts.find(x => x.id === el.dataset.id);
    if (!t) return;
    select(t.id);
    const r = wrap.getBoundingClientRect();
    drag = { t, el, r, x: e.clientX, y: e.clientY, tx: t.x, ty: t.y };
    el.setPointerCapture(e.pointerId);
  }, true);
  wrap.addEventListener('pointermove', e => {
    if (!drag) return;
    const { t, r } = drag;
    t.x = Math.min(0.98, Math.max(0.02, drag.tx + (e.clientX - drag.x) / r.width));
    t.y = Math.min(0.98, Math.max(0.02, drag.ty + (e.clientY - drag.y) / r.height));
    refreshTextOverlay();
  });
  const end = () => { if (drag) { drag = null; save(); } };
  wrap.addEventListener('pointerup', end); wrap.addEventListener('pointercancel', end);
})();

/* ---------- Panel (pestaña Formato) ---------- */
/** Centro de los huecos libres arriba y abajo del vídeo (formatos verticales), en 0–1. */
function freeBands() {
  const [oW, oH] = outputSize();
  const L = layout(oW, oH);
  const top = Math.max(0, L.off[1]), bot = Math.max(0, oH - (L.off[1] + L.ih));
  return {
    top: top > oH * 0.06 ? top / 2 / oH : 0.1,
    bottom: bot > oH * 0.06 ? 1 - bot / 2 / oH : 0.9,
  };
}
function addText(tpl) {
  const bands = freeBands();
  const t = {
    id: Math.random().toString(36).slice(2, 9),
    // el texto va al lienzo y al valor del cuadro: el traductor del documento no lo ve
    text: tpl === 'top' ? (LANG === 'en' ? 'My flight' : 'Mi vuelo') : tpl === 'bottom' ? (LANG === 'en' ? '@your_handle' : '@tu_usuario') : (LANG === 'en' ? 'Text' : 'Texto'),
    x: 0.5, y: tpl === 'top' ? bands.top : tpl === 'bottom' ? bands.bottom : 0.5,
    size: tpl === 'top' ? 0.085 : 0.05, color: '#ffffff', font: tpl === 'bottom' ? 'mono' : 'sans', outline: true,
  };
  state.texts.push(t); save();
  selId = t.id;
  buildList(); refreshTextOverlay();
  const ta = $(`#textList [data-id="${t.id}"] textarea`);
  if (ta) { ta.focus(); ta.select(); }
}
function select(id) {
  selId = id;
  document.querySelectorAll('#textList .text-item').forEach(el => el.classList.toggle('sel', el.dataset.id === id));
  document.querySelectorAll('#canvasWrap .text-box').forEach(el => el.classList.toggle('sel', el.dataset.id === id));
}
/** Añade una pegatina (clave de una incluida o data: URL de una imagen subida). */
function addSticker(src) {
  const bands = freeBands();
  const t = { id: Math.random().toString(36).slice(2, 9), kind: 'sticker', src, x: 0.5, y: bands.bottom, size: STICKERS[src] ? STICKERS[src].size : 0.3, shadow: true };
  state.texts.push(t); save();
  selId = t.id;
  buildList(); refreshTextOverlay();
}
/** Tarjeta de una pegatina en la lista: miniatura, tamaño, sombra y ×. */
function stickerItem(t) {
  const el = document.createElement('div');
  el.className = 'text-item sticker-item' + (t.id === selId ? ' sel' : '');
  el.dataset.id = t.id;
  const thumb = STICKERS[t.src] ? (STICKERS[t.src].src || '') : t.src;
  el.innerHTML = `
    ${'<button class="text-del" title="Quitar esta pegatina" aria-label="Quitar esta pegatina"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>'}
    <div class="sticker-head">${thumb ? `<img src="${thumb}" alt="">` : '<span class="brand-thumb"></span>'}<span></span></div>
    <div class="row"><label>Tamaño</label><input type="range" min="0.05" max="0.9" step="0.005"></div>
    ${t.src === 'brand' || t.src === 'logo' ? '' : `<label class="toggle"><span>Sombra</span><span class="switch"><input type="checkbox"${t.shadow ? ' checked' : ''}><i></i></span></label>`}`;
  el.querySelector('.sticker-head span:last-child').textContent = STICKERS[t.src] ? STICKERS[t.src].label : 'Imagen propia';
  const rg = el.querySelector('input[type=range]');
  rg.value = t.size; setRangeFill(rg);
  el.addEventListener('pointerdown', () => select(t.id));
  rg.addEventListener('input', () => { t.size = +rg.value; setRangeFill(rg); save(); refreshTextOverlay(); });
  el.querySelector('input[type=checkbox]')?.addEventListener('change', e => { t.shadow = e.target.checked; save(); refreshTextOverlay(); });
  el.querySelector('.text-del').addEventListener('click', () => { state.texts = state.texts.filter(x => x !== t); save(); buildList(); refreshTextOverlay(); });
  return el;
}
function buildList() {
  const list = $('#textList');
  list.innerHTML = '';
  for (const t of state.texts) {
    if (isSticker(t)) { list.appendChild(stickerItem(t)); continue; }
    const el = document.createElement('div');
    el.className = 'text-item' + (t.id === selId ? ' sel' : '');
    el.dataset.id = t.id;
    el.innerHTML = `
      <button class="text-del" title="Quitar este texto" aria-label="Quitar este texto"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <textarea rows="2" spellcheck="false"></textarea>
      <div class="row"><label>Tamaño</label><input type="range" min="0.02" max="0.16" step="0.002"></div>
      <div class="text-opts">
        <div class="swatches">${COLORS.map(c => `<button class="sw${c === t.color ? ' on' : ''}" data-c="${c}" style="--c:${c}" title="Color"></button>`).join('')}</div>
        <select title="Letra">${Object.entries(FONTS).map(([k, f]) => `<option value="${k}"${k === t.font ? ' selected' : ''}>${f.label}</option>`).join('')}</select>
        <label class="toggle"><span>Contorno</span><span class="switch"><input type="checkbox"${t.outline ? ' checked' : ''}><i></i></span></label>
      </div>`;
    const ta = el.querySelector('textarea'), rg = el.querySelector('input[type=range]');
    ta.value = t.text; rg.value = t.size; setRangeFill(rg);
    el.addEventListener('focusin', () => select(t.id));
    el.addEventListener('pointerdown', () => select(t.id));
    ta.addEventListener('input', () => { t.text = ta.value; save(); refreshTextOverlay(); });
    rg.addEventListener('input', () => { t.size = +rg.value; setRangeFill(rg); save(); refreshTextOverlay(); });
    el.querySelector('.swatches').addEventListener('click', e => {
      const b = e.target.closest('.sw'); if (!b) return;
      t.color = b.dataset.c; save(); refreshTextOverlay();
      el.querySelectorAll('.sw').forEach(s => s.classList.toggle('on', s === b));
    });
    el.querySelector('select').addEventListener('change', e => { t.font = e.target.value; save(); refreshTextOverlay(); });
    el.querySelector('input[type=checkbox]').addEventListener('change', e => { t.outline = e.target.checked; save(); refreshTextOverlay(); });
    el.querySelector('.text-del').addEventListener('click', () => {
      state.texts = state.texts.filter(x => x !== t); save(); buildList(); refreshTextOverlay();
    });
    list.appendChild(el);
  }
}
$('#textAdd').addEventListener('click', e => { const b = e.target.closest('button'); if (b) addText(b.dataset.tpl); });

/* Galería de pegatinas + «Subir imagen…» (se reduce a 600 px y se guarda en el navegador) */
(() => {
  const g = $('#stickerGallery');
  g.innerHTML = Object.entries(STICKERS).map(([k, st]) =>
    `<button data-st="${k}" title="${st.label}">${st.src ? `<img src="${st.src}" alt="${st.label}">` : `<span class="brand-thumb${k === 'brand' ? ' with-text' : ''}"></span>`}</button>`).join('') +
    '<button data-st="upload" class="st-upload" title="Subir imagen (PNG con fondo transparente)"><span>+</span></button>';
  g.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.st === 'upload') $('#stickerInput').click(); else addSticker(b.dataset.st);
  });
  $('#stickerInput').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const bmp = await createImageBitmap(f);
      const k = Math.min(1, 600 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      addSticker(c.toDataURL('image/png'));
    } catch (err) { console.warn('[pegatina]', err); }
  });
})();
buildList();

export { refreshTextOverlay, renderTextCanvas };
