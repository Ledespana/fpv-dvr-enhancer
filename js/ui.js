import { detectCrop, refreshOsdMask } from './analisis.js';
import { FIXED_FORCE, SLIDERS, TIPS, TOGGLES, bActive, cropRect, derivedSettings, layout, outputSize, loScale, saveFmt, saveSettings, sourceProfile, state, store } from './estado.js';
import { updateSummary } from './exportar.js';
import { mapDragEnd, mapGeom, mapHit, mapMoveTo, mapWheel, profGeom, profHit, profMoveTo, profWheel, spdGeom, spdHit, spdMoveTo, spdWheel } from './mapa.js';
import { bZoomSync, fitSplit, saveB, syncBUI } from './piloto.js';
import { reprocessCurrent, requestRender, rewarmPaused } from './reproduccion.js';
import { ensureFullScan, health, startScan } from './salud.js';
import { $, $$, bindPair, canvas, eachR, rendererLo, toast } from './ui-util.js';
import { refreshTextOverlay } from './texto.js';

/* ==========================================================================
   UI: panel de imagen
   ========================================================================== */
const sliderSync = {};
function buildControls() {
  for (const [grp, key, label, min, max, step] of SLIDERS) {
    const row = document.createElement('div');
    row.className = 'row'; row.dataset.key = key;
    row.innerHTML = `<label><span>${label}${TIPS[key] ? '<i class="info" tabindex="0">i</i>' : ''}</span><span class="reset" title="Valor de Señal + Estilo">restablecer</span></label>
      <input type="range" min="${min}" max="${max}" step="${step}"><input type="number" min="${min}" max="${max}" step="${step}">`;
    const [range, num] = row.querySelectorAll('input');
    if (TIPS[key]) row.querySelector('.info').dataset.tip = TIPS[key];
    sliderSync[key] = bindPair(range, num, () => state.settings[key], v => { state.settings[key] = v; onSettingsChanged(true); });
    row.querySelector('.reset').addEventListener('click', () => {
      const ref = derivedSettings(state.ui);
      state.settings[key] = ref[key]; sliderSync[key](ref[key]); onSettingsChanged(true);
    });
    $('#grp-' + grp).appendChild(row);
  }
  for (const [grp, key, label, hint] of TOGGLES) {
    const el = document.createElement('label');
    el.className = 'toggle';
    el.innerHTML = `<span>${label}<small>${hint}</small></span><span class="switch"><input type="checkbox"><i></i></span>`;
    const cb = el.querySelector('input');
    cb.checked = !!state.settings[key];
    cb.addEventListener('change', () => { state.settings[key] = cb.checked; onSettingsChanged(true); });
    sliderSync[key] = v => { cb.checked = !!v; };
    const g = $('#grp-' + grp);
    const after = key === 'patch' && g.querySelector('[data-key=repair]');
    if (after) after.after(el); else g.insertBefore(el, g.children[1] || null);
  }
}
function syncControls() { for (const k in sliderSync) sliderSync[k](state.settings[k]); }
/** Aplica Señal + Estilo (descarta los retoques de Avanzado). */
function applyLevelStyle() {
  state.settings = derivedSettings(state.ui);
  state.ui.custom = false;
  syncControls(); syncLevelStyleUI(); onSettingsChanged(false);
}
function syncLevelStyleUI() {
  $$('#levelSeg button').forEach(b => b.classList.toggle('active', b.dataset.level === state.ui.level));
  $$('#styleSeg button').forEach(b => b.classList.toggle('active', b.dataset.style === state.ui.style));
  styleAmtSync(state.ui.amt);
  const tag = $('#levelTag');
  tag.textContent = state.ui.auto ? (health ? 'elegida por el análisis' : 'automática') : '';
  tag.className = 'tagline auto' + (tag.textContent ? '' : ' hidden');
  $('#customTag').classList.toggle('hidden', !state.ui.custom);
  $('#btnResetAll').classList.toggle('hidden', !state.ui.custom);
}
/* Fuente de la imagen: Analógico (limpieza completa), Digital (sin limpieza; color y efectos) o Sin cambios */
function syncSourceUI() {
  const none = state.ui.source === 'none', dig = state.ui.source === 'digital';
  $$('#sourceSeg button').forEach(b => b.classList.toggle('active', b.dataset.source === (state.ui.source || 'analog')));
  $('#brandMode').textContent = none ? 'sin cambios' : dig ? 'digital' : 'analógico';   // la fuente, junto al nombre
  $('[data-pane="image"]').classList.toggle('no-proc', none);
  $('[data-pane="image"]').classList.toggle('digital', dig);
  $('[data-pane="image"]').classList.toggle('no-repair', !!state.noRepair);
  $('#repairOn').checked = !state.noRepair;
  $('#repairSub').textContent = state.noRepair ? 'Desactivada: sin limpieza ni fotogramas reconstruidos, solo color y estilo'
    : 'Estática, nieve, arcoíris y fotogramas rotos. Desactívala si se pasa';
}
/* «Reparar» (Analógico): apagado, sin limpieza ni fotogramas rehechos; quedan niveles, estilo y color */
$('#repairOn').addEventListener('change', e => {
  state.noRepair = !e.target.checked;
  syncSourceUI(); updateSummary();
  if (state.vw) reprocessCurrent();
});
$('#sourceSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || b.dataset.source === state.ui.source) return;
  state.ui.source = b.dataset.source;
  sourceChanged();
  if (state.vw) {
    // el tamaño de trabajo depende de la fuente (Digital lo limita; el AVI analógico se amplía)
    const ws = sourceProfile().ws;
    eachR(r => r.setSource(state.vw, state.vh, cropRect(), r === rendererLo ? loScale(ws) : ws));
    reprocessCurrent();
    if (state.ui.source === 'analog') ensureFullScan();   // si solo se había leído el GPS, falta analizar la señal
  }
});
/** Tras cambiar la fuente (a mano o al cargar un vídeo): ajustes derivados e interfaz. */
function sourceChanged() { applyLevelStyle(); syncSourceUI(); updateSummary(); saveSettings(); }
/* Efecto filtro ND (modo Digital) */
bindPair($('#ndAmt'), $('#ndAmtNum'), () => state.nd || 0, v => { state.nd = v; reprocessCurrent(); });
// Efecto brillo (Digital): estilo mist / halación e intensidad
const glowSync = bindPair($('#glowAmt'), $('#glowAmtNum'), () => state.glow || 0, v => { state.glow = v; syncGlowUI(); reprocessCurrent(); });
// el estilo se marca solo con el efecto encendido (a 0 parecía puesto)
// Reducir grano (Digital)
bindPair($('#dnAmt'), $('#dnAmtNum'), () => state.dn || 0, v => { state.dn = v; reprocessCurrent(); });
function syncGlowUI() { $$('#glowSeg button').forEach(b => b.classList.toggle('active', state.glow > 0 && b.dataset.glow === (state.glowType || 'mist'))); }
$('#glowSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.glowType = b.dataset.glow;
  if (!(state.glow > 0)) { state.glow = 0.5; glowSync(0.5); }   // elegir un estilo lo enciende
  syncGlowUI();
  reprocessCurrent();
});
syncGlowUI();
syncSourceUI();
$('#levelSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.ui.level = b.dataset.level; state.ui.auto = false; applyLevelStyle();
});
$('#styleSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.ui.style = b.dataset.style; applyLevelStyle();
});
const styleAmtSync = bindPair($('#styleAmt'), $('#styleAmtNum'), () => state.ui.amt, v => { state.ui.amt = v; applyLevelStyle(); });
/** Tras el análisis de señal: elige la Señal si el usuario no la ha fijado. */
function autoLevelFromHealth() {
  if (!health || !state.ui.auto) { syncLevelStyleUI(); return; }
  const red = health.lvl.reduce((a, v) => a + (v === 2), 0) / health.n;
  const noisy = (state.noise || 0) * 255;
  const level = red > 0.08 || noisy > 4.5 ? 'bad' : red < 0.01 && noisy < 2.2 ? 'light' : 'normal';
  if (level !== state.ui.level || state.ui.custom) { state.ui.level = level; if (!state.ui.custom) applyLevelStyle(); }
  syncLevelStyleUI();
}
function renderPresets() {
  const box = $('#presets');
  box.innerHTML = '';
  const ids = Object.keys(state.custom);
  if (!ids.length) { box.innerHTML = '<div class="hint" style="grid-column:1/-1;margin:0">Guarda aquí tus ajustes para reutilizarlos.</div>'; return; }
  for (const id of ids) {
    const b = document.createElement('button');
    b.className = 'preset';
    b.innerHTML = `<b></b><span></span>`;
    b.querySelector('b').textContent = id.replace(/^c:/, '');
    b.querySelector('span').textContent = 'Personalizado';
    b.addEventListener('click', () => {
      const p = state.custom[id];
      state.ui = { ...state.ui, ...p.ui, auto: false, custom: true };
      state.settings = { ...derivedSettings(state.ui), ...p.settings, ...FIXED_FORCE() };
      syncControls(); syncLevelStyleUI(); onSettingsChanged(false);
    });
    const x = document.createElement('span');
    x.className = 'del'; x.textContent = '×'; x.title = 'Borrar preset';
    x.addEventListener('click', e => { e.stopPropagation(); delete state.custom[id]; store.set('custom2', state.custom); renderPresets(); });
    b.appendChild(x);
    box.appendChild(b);
  }
}
$('#btnSavePreset').addEventListener('click', () => {
  const name = $('#presetName').value.trim();
  if (!name) { toast('Escribe un nombre para el preset.', 'warn'); return; }
  state.custom['c:' + name] = { ui: { level: state.ui.level, style: state.ui.style, amt: state.ui.amt }, settings: { ...state.settings } };
  store.set('custom2', state.custom);
  $('#presetName').value = '';
  renderPresets();
  toast(`Preset "${name}" guardado.`);
});
function onSettingsChanged(manual) {
  if (manual) { state.ui.custom = true; $('#customTag').classList.remove('hidden'); $('#btnResetAll').classList.remove('hidden'); }
  saveSettings();
  requestRender();
  rewarmPaused();   // en pausa, los ajustes del filtro temporal se ven igual que al exportar
  updateSummary();
}

/* ==========================================================================
   UI: formato
   ========================================================================== */
function syncFormatUI() {
  $$('#fmtSeg button').forEach(b => b.classList.toggle('active', b.dataset.fmt === state.fmt.format));
  $$('#aspectSeg button').forEach(b => b.classList.toggle('active', b.dataset.aspect === state.fmt.aspect));
  $$('#fitSeg button').forEach(b => b.classList.toggle('active', b.dataset.fit === state.fmt.fit));
  const orig = state.fmt.format === 'orig';
  $('#framingSection').classList.toggle('hidden', orig);
  $('#blurBg').checked = state.fmt.blurBg;
  $('#blurBgToggle').style.opacity = state.fmt.fit === 'fit' || state.fmt.zoom < 1.001 ? 1 : 1;
  zoomSync(state.fmt.zoom);
  if (state.vw) { const [w, h] = outputSize(); $('#fmtSize').textContent = `Sale a ${w}×${h} · el tamaño se elige en Exportar`; }
  const c = state.crop;
  $('#cropL').value = c.l; $('#cropR').value = c.r; $('#cropT').value = c.t; $('#cropB').value = c.b;
  cshiftSync(state.fmt.chromaShift);
}
$('#fmtSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.fmt.format = b.dataset.fmt; state.fmt.panX = 0; state.fmt.panY = 0; state.fmt.zoom = 1;
  state.fmt.fit = 'fit';   // por defecto encaja: no corta el OSD
  saveFmt(); syncFormatUI(); resizeView();
  if (bActive()) adaptPilotToFormat(true);
  requestRender(); updateSummary();
});
/** Con cámara del piloto: en salidas verticales, apilado ajustado al DVR; en horizontales
    (y Original) no cabe apilar bien, así que se pasa a recuadro. */
function adaptPilotToFormat(notify) {
  const [oW, oH] = outputSize();
  const B = state.b;
  B.panX = 0; B.panY = 0; B.zoom = 1;
  if (oW > oH) {
    if (B.layout !== 'pip') {
      B.layout = 'pip'; B.autoPip = true;   // recordar que el cambio fue automático
      if (!/^b/.test(B.corner)) B.corner = 'br';
      if (notify) toast('En formato horizontal la cámara del piloto pasa a recuadro. Puedes cambiarlo en Formato → Cámara del piloto.', 'info', 'Composición');
    }
  } else {
    // Al volver a un formato vertical, deshacer el recuadro que pusimos nosotros
    if (B.layout === 'pip' && B.autoPip) { B.layout = 'stack'; B.autoPip = false; }
    if (B.layout === 'stack') { B.split = fitSplit(); state.fmt.fit = 'fit'; saveFmt(); syncFormatUI(); }
  }
  saveB(); syncBUI(); resizeView();
}
$('#aspectSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.fmt.aspect = b.dataset.aspect; saveFmt(); syncFormatUI(); resizeView(); requestRender(); updateSummary();
});
$('#fitSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.fmt.fit = b.dataset.fit; state.fmt.panX = 0; state.fmt.panY = 0; state.fmt.zoom = 1;
  saveFmt(); syncFormatUI(); requestRender();
});
$('#blurBg').addEventListener('change', e => { state.fmt.blurBg = e.target.checked; saveFmt(); requestRender(); });
const zoomSync = bindPair($('#zoom'), $('#zoomNum'), () => state.fmt.zoom, v => { state.fmt.zoom = v; requestRender(); });
// Corrección de ojo de pez (Formato → Lente): solo geometría, en la composición
const lensSync = bindPair($('#lens'), $('#lensNum'), () => state.lens || 0, v => { state.lens = v; requestRender(); updateSummary(); });
const cshiftSync = bindPair($('#cshift'), $('#cshiftNum'), () => state.fmt.chromaShift, v => { state.fmt.chromaShift = v; saveFmt(); reprocessCurrent(); });
$('#btnResetFrame').addEventListener('click', () => { state.fmt.panX = 0; state.fmt.panY = 0; state.fmt.zoom = 1; syncFormatUI(); requestRender(); });
for (const id of ['cropL', 'cropR', 'cropT', 'cropB']) {
  $('#' + id).addEventListener('change', () => {
    const v = k => Math.max(0, Math.round((+$('#' + k).value || 0) / 2) * 2);
    state.crop = { l: v('cropL'), r: v('cropR'), t: v('cropT'), b: v('cropB') };
    if (state.vw - state.crop.l - state.crop.r < 64 || state.vh - state.crop.t - state.crop.b < 64) {
      toast('Recorte demasiado grande.', 'warn'); state.crop = { l: 0, r: 0, t: 0, b: 0 };
    }
    applyCrop();
  });
}
$('#btnAutoCrop').addEventListener('click', async () => { await detectCrop(); applyCrop(); toast('Barras detectadas de nuevo.'); });
function applyCrop() {
  syncFormatUI();
  const ws = sourceProfile().ws;
  eachR(r => r.setSource(state.vw, state.vh, cropRect(), r === rendererLo ? loScale(ws) : ws));
  resizeView(); reprocessCurrent(); updateSummary();
  refreshOsdMask(); startScan();
}
function syncQual() { $$('#qualSeg button').forEach(b => b.classList.toggle('active', +b.dataset.mbps === state.bitrate)); }
/* Resolución de salida */
function syncResUI() {
  // 2K y «Original» solo con vídeos de más de 1080p (subir un DVR de 1080p no gana nada); «Original», solo con
  // el formato Original (los demás recortan)
  const big = !state.vw || cropRect().h > 1080, src = big && state.fmt.format === 'orig';
  $('#resSeg [data-res="2k"]').classList.toggle('hidden', !big);
  $('#resSeg [data-res="src"]').classList.toggle('hidden', !src);
  const n = 2 + (big ? 1 : 0) + (src ? 1 : 0);
  ['two', 'three', 'four'].forEach((c, i) => $('#resSeg').classList.toggle(c, n === i + 2));
  const cur = (state.outRes === 'src' && !src) || (state.outRes === '2k' && !big) ? 'fmt' : state.outRes;
  $$('#resSeg button').forEach(b => b.classList.toggle('active', b.dataset.res === cur));
}
$('#resSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.outRes = b.dataset.res; store.set('outRes', state.outRes);
  syncResUI(); syncFormatUI(); resizeView(); requestRender(); updateSummary();
});
$$('.tabs button').forEach(b => b.addEventListener('click', () => { if (b.dataset.tab === 'export') syncResUI(); }));
syncResUI();
/* Fotogramas por segundo de salida */
function syncFpsUI() {
  const src = Math.round(state.fps) || 60, show = !state.vw || src > 31;
  $('#fpsSec').classList.toggle('hidden', !show);
  $$('#fpsSeg button').forEach(b => b.classList.toggle('active', +b.dataset.fps === (state.outFps || 0)));
  $('#fpsSeg [data-fps="0"] b').textContent = state.vw ? `${src} fps` : 'Los del vídeo';
}
$('#fpsSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.outFps = +b.dataset.fps; store.set('outFps', state.outFps);
  syncFpsUI(); updateSummary();
});
$$('.tabs button').forEach(b => b.addEventListener('click', () => { if (b.dataset.tab === 'export') syncFpsUI(); }));
syncFpsUI();
$('#qualSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.bitrate = +b.dataset.mbps; store.set('bitrate', state.bitrate); syncQual(); updateSummary(); });
if (![20, 40, 80].includes(state.bitrate)) state.bitrate = 40;
syncQual();

/* Pestañas */
$$('.tabs button').forEach(b => b.addEventListener('click', () => {
  $$('.tabs button').forEach(x => x.classList.toggle('active', x === b));
  $$('[data-pane]').forEach(p => p.classList.toggle('hidden', p.dataset.pane !== b.dataset.tab));
  if (b.dataset.tab === 'export') updateSummary();   // la copia rápida depende de texto, logo, mapa…
}));
$('#btnResetAll').addEventListener('click', () => { applyLevelStyle(); reprocessCurrent(); });

/* ==========================================================================
   Visor: tamaño, comparador y reencuadre
   ========================================================================== */
function resizeView() {
  if (!state.vw) return;
  const vp = $('#viewport');
  const [oW, oH] = outputSize();
  const pad = window.innerWidth <= 900 ? 20 : 32;
  const maxW = vp.clientWidth - pad, maxH = vp.clientHeight - pad;
  const s = Math.min(maxW / oW, maxH / oH);
  const cw = Math.max(80, Math.floor(oW * s)), ch = Math.max(80, Math.floor(oH * s));
  const wrap = $('#canvasWrap');
  wrap.style.width = cw + 'px'; wrap.style.height = ch + 'px';
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bw = Math.min(oW, Math.round(cw * dpr)), bh = Math.min(oH, Math.round(ch * dpr));
  if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
  updateSplitUI();
  const L = layout(oW, oH);
  const canPan = Math.abs(L.aW - L.iw) > 1 || Math.abs(L.aH - L.ih) > 1 || !!L.b;
  canvas.classList.toggle('nopan', !canPan);
  $('#hud').textContent = `${state.vw}×${state.vh} → ${oW}×${oH}`;
  refreshTextOverlay();   // la capa de texto va al tamaño de la salida
}
window.addEventListener('resize', () => { resizeView(); requestRender(); });

function updateSplitUI() {
  const on = state.compare;
  $('#split').classList.toggle('hidden', !on);
  $('#tagBefore').classList.toggle('hidden', !on);
  $('#tagAfter').classList.toggle('hidden', !on);
  $('#split').style.left = (state.split * 100) + '%';
  $('#btnCompare').classList.toggle('on', on);
}
(() => {
  const h = $('#splitHandle');
  let drag = false;
  h.addEventListener('pointerdown', e => { drag = true; h.setPointerCapture(e.pointerId); e.stopPropagation(); });
  h.addEventListener('pointermove', e => {
    if (!drag) return;
    const r = $('#canvasWrap').getBoundingClientRect();
    state.split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    updateSplitUI(); requestRender();
  });
  h.addEventListener('pointerup', () => { drag = false; });
})();
$('#btnCompare').addEventListener('click', () => { state.compare = !state.compare; updateSplitUI(); requestRender(); });

(() => {
  let drag = null;
  const hitB = e => {
    const [oW, oH] = outputSize(), L = layout(oW, oH);
    if (!L.b) return false;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) * oW / r.width, y = (e.clientY - r.top) * oH / r.height;
    const [bx, by, bw, bh] = L.b.box;
    return x >= bx && y >= by && x <= bx + bw && y <= by + bh;
  };
  /** Puntero en px de salida. */
  const outXY = e => { const [oW, oH] = outputSize(), r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * oW / r.width, (e.clientY - r.top) * oH / r.height, oW, oH]; };
  canvas.addEventListener('pointerdown', e => {
    if (!state.vw) return;
    const [x, y, oW, oH] = outXY(e);
    // minimapa: se arrastra a otra esquina
    if (mapHit(x, y, oW, oH)) { const g = mapGeom(oW, oH); drag = { map: true, dx: x - g.x, dy: y - g.y }; canvas.setPointerCapture(e.pointerId); canvas.classList.add('dragging'); return; }
    // velocímetro y perfil de altitud: también a cualquier sitio
    if (spdHit(x, y, oW, oH)) { const g = spdGeom(oW, oH); drag = { spd: true, dx: x - (g.x + g.w / 2), dy: y - (g.y + g.h / 2) }; canvas.setPointerCapture(e.pointerId); canvas.classList.add('dragging'); return; }
    if (profHit(x, y, oW, oH)) { const g = profGeom(oW, oH); drag = { prof: true, dx: x - (g.x + g.w / 2), dy: y - (g.y + g.h / 2) }; canvas.setPointerCapture(e.pointerId); canvas.classList.add('dragging'); return; }
    const isB = hitB(e);
    // recuadro (piloto o 3D) sin zoom: se arrastra a otra posición; con zoom, se reencuadra como siempre
    if (isB && state.b.layout === 'pip' && state.b.zoom <= 1.001) {
      const [bx, by, bw, bh] = layout(oW, oH).b.box;
      drag = { bmove: true, dx: x - (bx + bw / 2), dy: y - (by + bh / 2) }; canvas.setPointerCapture(e.pointerId); canvas.classList.add('dragging'); return;
    }
    drag = { x: e.clientX, y: e.clientY, b: isB, px: isB ? state.b.panX : state.fmt.panX, py: isB ? state.b.panY : state.fmt.panY };
    canvas.setPointerCapture(e.pointerId); canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', e => {
    if (!drag) return;
    if (drag.map) { const [x, y, w, h] = outXY(e); mapMoveTo(x - drag.dx, y - drag.dy, w, h); return; }
    if (drag.prof) { const [x, y, w, h] = outXY(e); profMoveTo(x - drag.dx, y - drag.dy, w, h); return; }
    if (drag.spd) { const [x, y, w, h] = outXY(e); spdMoveTo(x - drag.dx, y - drag.dy, w, h); return; }
    if (drag.bmove) {   // a cualquier sitio (con imán a márgenes y centro)
      const [x, y, w, h] = outXY(e);
      state.b.pos = [Math.min(1, Math.max(0, (x - drag.dx) / w)), Math.min(1, Math.max(0, (y - drag.dy) / h))];
      requestRender(); return;
    }
    const [oW, oH] = outputSize();
    const L = layout(oW, oH);
    const r = canvas.getBoundingClientRect();
    const k = oW / r.width;
    if (drag.b && L.b) {
      const bex = Math.abs(L.b.box[2] - L.b.bw) / 2, bey = Math.abs(L.b.box[3] - L.b.bh) / 2;
      if (bex > 1) state.b.panX = Math.min(1, Math.max(-1, drag.px + (e.clientX - drag.x) * k / bex));
      if (bey > 1) state.b.panY = Math.min(1, Math.max(-1, drag.py + (e.clientY - drag.y) * k / bey));
      requestRender(); return;
    }
    const ex = Math.abs(L.aW - L.iw) / 2, ey = Math.abs(L.aH - L.ih) / 2;
    if (ex > 1) state.fmt.panX = Math.min(1, Math.max(-1, drag.px + (e.clientX - drag.x) * k / ex));
    if (ey > 1) state.fmt.panY = Math.min(1, Math.max(-1, drag.py + (e.clientY - drag.y) * k / ey));
    requestRender();
  });
  const end = () => {
    if (drag && (drag.map || drag.prof || drag.spd)) mapDragEnd();
    if (drag && drag.bmove) { saveB(); syncBUI(); }
    drag = null; canvas.classList.remove('dragging');
  };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', e => {
    if (!state.vw) return;
    { const [x, y, oW, oH] = outXY(e); if (mapHit(x, y, oW, oH)) { e.preventDefault(); mapWheel(e.deltaY); return; } }
    { const [x, y, oW, oH] = outXY(e); if (profHit(x, y, oW, oH)) { e.preventDefault(); profWheel(e.deltaY); return; } }
    { const [x, y, oW, oH] = outXY(e); if (spdHit(x, y, oW, oH)) { e.preventDefault(); spdWheel(e.deltaY); return; } }
    if (hitB(e)) {
      e.preventDefault();
      state.b.zoom = Math.min(3, Math.max(1, state.b.zoom * Math.exp(-e.deltaY * 0.0015)));
      bZoomSync(+state.b.zoom.toFixed(2)); requestRender(); return;
    }
    if (state.fmt.format === 'orig') return;
    e.preventDefault();
    state.fmt.zoom = Math.min(3, Math.max(1, state.fmt.zoom * Math.exp(-e.deltaY * 0.0015)));
    zoomSync(+state.fmt.zoom.toFixed(2)); requestRender();
  }, { passive: false });
})();

/* ==========================================================================
   Logo / avatar
   ========================================================================== */
let logoCanvas = null;
function logoGeom(oW, oH) {
  if (!state.logo.on || !logoCanvas) return null;
  const short = Math.min(oW, oH);
  const r = state.logo.size * short / 2, m = state.logo.margin * short + r * 1.08;
  const c = state.logo.corner;
  return { c: [c[1] === 'l' ? m : oW - m, c[0] === 't' ? m : oH - m, r], ring: state.logo.ring };
}
/** Recorta la imagen al cuadrado central y la deja en un canvas de 512 px. */
function makeLogoCanvas(img) {
  const s = Math.min(img.width, img.height);
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 512, 512);
  return c;
}
function setLogoCanvas(c) {
  logoCanvas = c;
  eachR(r => r.setLogo(c));
  const prev = $('#logoPrev');
  prev.classList.toggle('has', !!c);
  prev.style.backgroundImage = c ? `url(${c.toDataURL('image/jpeg', 0.8)})` : '';
  $('#btnLogoDel').classList.toggle('hidden', !c);
  $('#logoOpts').classList.toggle('hidden', !c);
  $$('#logoCorner button').forEach(b => b.classList.toggle('active', b.dataset.corner === state.logo.corner));
  $('#logoRing').checked = state.logo.ring;
  requestRender();
}
$('#btnLogo').addEventListener('click', () => $('#logoInput').click());
$('#logoInput').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const img = await createImageBitmap(f);
    const c = makeLogoCanvas(img);
    state.logo.on = true; store.set('logo', state.logo);
    // Guardado reducido para recordarlo la próxima vez
    const small = document.createElement('canvas'); small.width = small.height = 320;
    small.getContext('2d').drawImage(c, 0, 0, 320, 320);
    store.set('logoImg', small.toDataURL('image/jpeg', 0.9));
    setLogoCanvas(c);
  } catch (err) { toast('No se pudo leer la imagen.', 'error'); }
});
$('#btnLogoDel').addEventListener('click', () => { state.logo.on = false; store.set('logo', state.logo); store.set('logoImg', null); setLogoCanvas(null); });
$('#logoCorner').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.logo.corner = b.dataset.corner; store.set('logo', state.logo);
  $$('#logoCorner button').forEach(x => x.classList.toggle('active', x === b)); requestRender();
});
$('#logoRing').addEventListener('change', e => { state.logo.ring = e.target.checked; store.set('logo', state.logo); requestRender(); });
bindPair($('#logoSize'), $('#logoSizeNum'), () => state.logo.size, v => { state.logo.size = v; store.set('logo', state.logo); requestRender(); });
bindPair($('#logoMargin'), $('#logoMarginNum'), () => state.logo.margin, v => { state.logo.margin = v; store.set('logo', state.logo); requestRender(); });
(() => {
  const saved = store.get('logoImg', null);
  if (!saved || !state.logo.on) return;
  const img = new Image();
  img.onload = () => setLogoCanvas(makeLogoCanvas(img));
  img.src = saved;
})();

export {
  sourceChanged,
  lensSync,
  adaptPilotToFormat,
  autoLevelFromHealth,
  buildControls,
  logoCanvas,
  logoGeom,
  renderPresets,
  resizeView,
  syncControls,
  syncFormatUI,
  syncLevelStyleUI,
  updateSplitUI,
};
