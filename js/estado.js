/* ==========================================================================
   Ajustes, presets y almacenamiento
   ========================================================================== */
import { segSpeedMap } from './velocidad.js';
const store = {
  get(k, d) { try { const v = localStorage.getItem('fpvenh.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('fpvenh.' + k, JSON.stringify(v)); } catch (e) { /* almacenamiento no disponible */ } },
};

// [grupo, clave, etiqueta, min, max, paso]
// Textos de ayuda de los iconos "i"
const TIPS = {
  "tnr": "Promedia cada píxel con los fotogramas anteriores siguiendo el movimiento. Quita nieve y arcoíris sin emborronar. Muy alto puede dejar estela en movimientos muy bruscos.",
  "snr": "Suaviza el ruido dentro de cada fotograma respetando los bordes. Actúa menos donde el temporal ya limpió. Demasiado da un aspecto plástico.",
  "cnr": "Limpia el color guiándolo por los bordes de la imagen en blanco y negro: quita manchas de color y lo alinea con los objetos reales.",
"repair": "Franjas horizontales de interferencia (arcoíris, líneas desplazadas, nieve en una banda) que aparecen de golpe mientras el resto de la imagen está bien: se rellenan con la imagen de los fotogramas anteriores, alineada con el movimiento. No actúa si todo el fotograma está roto.",
  "cglitch": "Con señal débil, algunos fotogramas sueltos pierden la referencia de color y aparecen con un tinte verde, magenta o con bandas de arcoíris. Si el brillo no ha cambiado pero el color salta de golpe, se mantiene el color de los fotogramas anteriores.",
  "snow": "Para tramos con poca señal: detecta la nieve (zonas muy ruidosas) y allí promedia más fotogramas, quita los puntos sueltos y vuelve gris la nieve de colores. No afecta a las zonas limpias.",
  "rainbow": "Reduce el arcoíris (cross-color): colores falsos que aparecen en texturas finas, bordes y en el OSD por cómo se transmite el color en analógico.",
  "blacks": "Ajusta dónde empieza el negro. Positivo = negros más profundos; negativo = sombras más abiertas.",
  "gamma": "Aclara (más de 1) u oscurece (menos de 1) los medios tonos sin tocar negros ni blancos.",
  "shadows": "Aclara solo las zonas oscuras (debajo de los árboles, un edificio a contraluz) sin tocar el resto ni lavar los negros. Negativo = sombras más profundas.",
  "highlights": "Baja solo las zonas claras (cielo, nieve) para que no se vean tan quemadas. Lo que ya está blanco del todo no se puede recuperar. Positivo = luces más brillantes.",
  "vibrance": "Satura más los colores apagados que los que ya son intensos. Da vida sin que cielos o pieles se pasen.",
  "temperature": "El analógico suele tirar a azul/cian. Positivo = más cálido; negativo = más frío.",
  "tint": "Corrige dominantes verdes o magentas. Positivo = más magenta; negativo = más verde.",
  "clarity": "Contraste local en zonas amplias: da relieve y quita la neblina típica del analógico. Mucho puede crear halos.",
  "sharpen": "Nitidez aplicada después de escalar, con protección contra halos y sin realzar el ruido fino.",
  "edges": "Concentra la nitidez en los bordes definidos (barandillas, edificios, horizonte) y la reduce en texturas y ruido.",
  "osdSharp": "El OSD (textos e iconos) se limpia: sin arcoíris, blanco y negro puros y bordes afilados. Solo actúa donde la app detecta el OSD de este vídeo; no cambia ningún número.",
  "aberration": "Separa ligeramente rojo y azul hacia los bordes, como una lente vieja. Es un efecto: ningún estilo lo pone.",
  "grain": "Grano de película animado. Es un efecto: ningún estilo lo pone."
};

const SLIDERS = [
  ['clean', 'tnr', 'Denoise temporal', 0, 1, 0.01],
  ['clean', 'snr', 'Denoise espacial', 0, 1, 0.01],
  ['clean', 'cnr', 'Denoise de croma', 0, 1, 0.01],
  ['clean', 'rainbow', 'Anti-arcoíris', 0, 1, 0.01],
  ['clean', 'snow', 'Anti-nieve', 0, 1, 0.01],
  ['clean', 'cglitch', 'Anti-destellos de color', 0, 1, 0.01],
  ['clean', 'repair', 'Reparar franjas', 0, 1, 0.01],
  ['color', 'exposure', 'Brillo', -1, 1, 0.01],
  ['color', 'shadows', 'Sombras', -1, 1, 0.01],
  ['color', 'highlights', 'Luces', -1, 1, 0.01],
  ['color', 'contrast', 'Contraste', 0.5, 1.8, 0.01],
  ['color', 'saturation', 'Saturación', 0, 2, 0.01],
  ['color', 'temperature', 'Temperatura', -1, 1, 0.01],
  ['detail', 'clarity', 'Claridad', 0, 1, 0.01],
  ['detail', 'sharpen', 'Nitidez', 0, 2, 0.01],
  ['detail', 'edges', 'Bordes nítidos', 0, 1, 0.01],
  ['detail', 'osdSharp', 'OSD nítido', 0, 1, 0.01],
  ['look', 'vignette', 'Viñeta', 0, 1, 0.01],
  ['look', 'grain', 'Grano', 0, 1, 0.01],
  ['look', 'aberration', 'Aberración cromática', 0, 1, 0.01],
];
const TOGGLES = [
  ['clean', 'patch', 'Reconstruir fotogramas rotos', 'Ráfagas de 1–3 fotogramas con la señal rota: se rehacen a partir del anterior y el siguiente'],
  ['clean', 'debob', 'Quitar temblor vertical', 'El analógico alterna dos campos desplazados ~1 px; se alinean usando el OSD como referencia'],
  ['color', 'autoLevels', 'Niveles automáticos', 'Negros reales y blancos sin quemar, suavizado en el tiempo'],
];

// Valores fijos (ya no tienen control: los niveles automáticos cubren negros y gamma)
const FIXED = { blacks: 0, gamma: 1.0, tint: 0, autoLevels: true, patch: true, debob: true, osdSharp: 0.2 };   // OSD nítido: más alto convertía brillos del terreno junto al OSD en puntos blancos (DJI Goggles 3, visor mode)
/* Señal: cuánto limpiar. */
const LEVELS = {
  light: { tnr: 0.5, snr: 0.15, cnr: 0.6, rainbow: 0.55, snow: 0.35, cglitch: 0.6, repair: 0.8 },
  normal: { tnr: 0.65, snr: 0.25, cnr: 0.75, rainbow: 0.7, snow: 0.6, cglitch: 0.7, repair: 1 },
  bad: { tnr: 0.95, snr: 0.6, cnr: 1, rainbow: 1, snow: 1, cglitch: 1, repair: 1 },
};
/* Estilo: aspecto final. Con intensidad 0 todos tienden al neutro; con 1, al valor indicado. */
const NEUTRAL = { exposure: 0, shadows: 0, highlights: 0, contrast: 1.0, saturation: 1.0, vibrance: 0, temperature: 0, clarity: 0, sharpen: 0.3, edges: 0.3, vignette: 0, grain: 0, aberration: 0 };
const STYLES = {
  natural: { contrast: 1.08, saturation: 1.15, vibrance: 0.2, clarity: 0.25, sharpen: 0.6, edges: 0.6 },
  vivid: { contrast: 1.25, saturation: 1.4, vibrance: 0.45, clarity: 0.5, sharpen: 0.9, edges: 0.8 },
  retro: { contrast: 1.12, saturation: 0.9, temperature: 0.25, clarity: 0.1, sharpen: 0.3 },
};
function styleValues(style, amt) {
  const out = {}, st = STYLES[style] || STYLES.natural;
  for (const k in NEUTRAL) out[k] = NEUTRAL[k] + ((k in st ? st[k] : NEUTRAL[k]) - NEUTRAL[k]) * amt;
  out.look = style === 'retro' && amt > 0.05;   // negros lavados del look retro
  return out;
}
function derivedSettings(ui) {
  // solo en analógico se rehacen fotogramas rotos (eso es para las roturas de la señal analógica)
  const st = styleValues(ui.style, ui.amt);
  // Digital: la imagen ya llega nítida; la nitidez del estilo, más suave (si no, halos sobre una imagen limpia)
  if (ui.source === 'digital') {
    st.sharpen *= 0.5; st.edges *= 0.4;
    // DJI O4 (no Pro): ya sale contrastada, saturada y con algo de grano: el estilo, más suave (sin apenas nitidez,
    // que marcaba el grano, y con menos contraste y color; Vivid sigue siendo más vivo que Natural)
    if (state.camera === 'o4') {
      st.sharpen *= 0.3; st.edges *= 0.3; st.clarity *= 0.5; st.vibrance *= 0.5;
      st.contrast = 1 + (st.contrast - 1) * 0.4; st.saturation = 1 + (st.saturation - 1) * 0.35;
      st.shadows = 0.2 * ui.amt;   // muy contrastada: un poco de sombras abiertas de serie
    }
  }
  return { ...FIXED, ...LEVELS[ui.level] || LEVELS.normal, ...st, patch: !ui.source || ui.source === 'analog' };
}
/** ¿Imagen sin cambios? (vídeo digital) */
function noProcessing() { return state.ui.source === 'none'; }
/** ¿Vídeo digital (sin limpieza, con color y efectos)? */
function isDigital() { return state.ui.source === 'digital'; }

const FORMATS = {
  orig: { w: 0, h: 1080, label: 'Original' },
  '16x9': { w: 1920, h: 1080, label: '16:9 · 1920×1080' },
  '4x3': { w: 1440, h: 1080, label: '4:3 · 1440×1080' },
  '9x16': { w: 1080, h: 1920, label: '9:16 · 1080×1920' },
  '4x5': { w: 1080, h: 1350, label: '4:5 · 1080×1350' },
};

const state = {
  file: null, url: null, info: null,         // info: datos del demux (si disponible)
  vw: 0, vh: 0, duration: 0, fps: 60,
  crop: { l: 0, r: 0, t: 0, b: 0 },
  maxBlack: 0.15,            // negro máximo de los niveles automáticos: el negro de las barras laterales, si las hay
  // source: tipo de vídeo. 'analog' = limpieza completa; 'none' = imagen sin cambios (vídeo digital: DJI, Walksnail…).
  // Más adelante: 'digital', 'hdzero'.
  ui: { level: 'normal', style: 'natural', amt: 1, auto: true, custom: false, source: 'analog', ...store.get('ui', {}) },
  settings: null,
  custom: store.get('custom2', {}),
  fmt: { format: 'orig', fit: 'fit', blurBg: true, zoom: 1, panX: 0, panY: 0, aspect: 'native', chromaShift: 0, ...store.get('fmt2', {}) },
  b: {
    url: null, file: null, info: null, vw: 0, vh: 0, duration: 0, rot: 0, offset: 0, panX: 0, panY: 0, zoom: 1,
    tIn: 0, tOut: 0,           // inicio y fin propios del vídeo del piloto (s de ese vídeo; tOut 0 = hasta el final)
    layout: 'pip', first: false, split: 0.5, size: 0.34, stackSize: 0.6, corner: 'bl', radius: 0.03, feather: 0, ...store.get('bprefs', {}),
  },
  audio: { nr: true, strength: 0.75, hpf: 80, declick: true, wind: false, normalize: true, gainDb: 0, vol: 100, comp: false, compAmt: 0.5, channel: 'both', ab: 'proc', ...store.get('audio', {}) },
  listen: store.get('listen', true),   // sonido activado por defecto
  logo: { on: false, corner: 'tr', size: 0.14, margin: 0.03, ring: true, ...store.get('logo', {}) },
  // Telemetría de otro vídeo (modo cámara): el GPS sale del OSD del DVR de las gafas y se dibuja sobre el vídeo de la
  // cámara del dron. off: desfase en s (tiempo del DVR = tiempo de la cámara + off); conf: confianza del ajuste automático
  tele: { file: null, name: '', off: 0, status: 'idle', conf: 0 },
  map: { on: true, corner: 'auto', size: 0.28, zoom: 1, bg: true, north: false, view3d: false, cam3d: 'chase', ...store.get('mapa', {}) },   // minimapa GPS (beta)
  bitrate: store.get('bitrate', 40),
  noise: 0.01,
  lut: null,                 // LUT de cámara del modo Digital: { name, n, data, amount }
  nd: 0,                     // efecto filtro ND del modo Digital (obturación: 0.5 = 180°)
  glow: 0,                   // efecto brillo del modo Digital (0 = apagado)
  dn: 0,                     // reducir grano en Digital (filtro temporal con movimiento; 0 = apagado)
  noRepair: false,           // Analógico con «Reparar» apagado: sin limpieza ni fotogramas rehechos; niveles, estilo y color sí
  glowType: 'mist',          // 'mist' (filtro de difusión) | 'halo' (halación de película, CineStill)
  lens: 0,                   // corrección de ojo de pez (0 = no; 1 = rectilínea). No se guarda: es de la cámara
  lensCircle: 0,             // radio de la imagen útil si la lente no llega a las esquinas (fracción del ancho; 0 = llega)
  camera: null,              // cámara reconocida con perfil propio: 'o4' (DJI O4, no Pro)
  outRes: store.get('outRes', 'fmt'),   // resolución de salida: '720' (rápida), 'fmt' (1080p), '2k' (1440p) o 'src' (la del vídeo, p. ej. 4K)
  outFps: store.get('outFps', 0),   // fps de salida: 0 = los del vídeo; 30 = la mitad de fotogramas (exporta más rápido)
  tRate: 1,                  // velocidad del tramo seleccionado (1 = normal, 0.5 = cámara lenta al 50 %, 2 = el doble)
  tIn: 0, tOut: 0,          // tramo activo (el que se edita)
  segs: [], seg: 0,          // todos los tramos de recorte, ordenados y sin solaparse; seg = índice del activo
  segOrder: null,            // orden al unirlos al exportar: índices de segs; null = el del tiempo
  split: 0.5, compare: true,
  playing: false, loop: true,
};
// Los formatos «16:9 2K» y «4:3 2K» de antes: ahora la forma va en Formato y el tamaño en Exportar → Resolución
// «Ganancia extra» (dB, antes de normalizar: con «Volumen para redes» no hacía nada) → «Volumen» (%, al final)
if (state.audio.gainDb) { if (state.audio.vol === 100) state.audio.vol = Math.max(0, Math.min(150, Math.round(100 * Math.pow(10, state.audio.gainDb / 20) / 5) * 5)); state.audio.gainDb = 0; }
if (/qhd$/.test(state.fmt.format)) {
  state.fmt.format = state.fmt.format.replace(/qhd$/, '');
  if (state.outRes === 'fmt') state.outRes = '2k';
  store.set('fmt2', state.fmt); store.set('outRes', state.outRes);
}
if (!FORMATS[state.fmt.format]) state.fmt.format = 'orig';   // formato guardado que ya no existe (p. ej. 3:4)
state.fmt.panX = 0; state.fmt.panY = 0;

/* Perfil de la fuente. El motor se ajustó con la BoxPro (720 líneas, 60 fps) y casi todas sus medidas son
   píxeles y fotogramas fijos. Con otras fuentes (AVI de gafas de caja y DVR baratos: 480 líneas, 25–30 fps)
   esas medidas no encajan, y así se corrige sin tocar la BoxPro (con 720p a 60 fps todo queda igual):
   · menos de 600 líneas → se procesa ampliado a 720 (ws): el OSD, la nieve y los filtros de color ven la
     imagen a la misma escala que en la BoxPro (antes, por ejemplo, los trazos finos del OSD se rompían);
   · menos de 45 fps → filtro temporal más suave (luma ×0,6, anti-nieve ×0,5) y que promedia el mismo
     TIEMPO, no los mismos fotogramas (fpsK): a esa cadencia hay el doble de movimiento entre fotogramas, la
     compensación falla más y dejaba fantasmas de bordes y objetos pequeños sin color.
   Comprobado: la BoxPro sale idéntica bit a bit. Estudio: tests/estudio/ y docs/estudio-avi.md. */
function sourceProfile() {
  const off = typeof window !== 'undefined' && window.__sinPerfil;   // estudio: comparar con y sin perfil
  const h = cropRect().h, fps = state.fps || 60;
  // Digital: nada de esto (no hay limpieza). Solo se limita el tamaño de trabajo a lo que pide la salida (como
  // mucho 1440 líneas, o 2160 si se exporta a la resolución original): procesar un 4K entero para sacar 1080p haría
  // la vista previa y la exportación mucho más lentas.
  if (state.ui.source === 'digital') {
    const cap = Math.min(state.outRes === 'src' ? 2160 : 1440, Math.max(state.outRes === '720' ? 720 : 1080, Math.min(...outputSize())));
    return { ws: h > cap ? cap / h : 1, slow: false, fpsK: 1 };
  }
  return {
    ws: !off && h >= 200 && h < 600 ? 720 / h : 1,
    slow: !off && fps < 45,
    fpsK: !off && fps < 45 ? Math.min(2.5, 60 / Math.max(fps, 10)) : 1,
  };
}
/** Escala de la vista previa mientras se reproduce. Normalmente la mitad (va fluida y el OSD se pinta del
    original, sin color). Con fuentes pequeñas (AVI, ws ≠ 1) a media resolución el OSD no se puede tratar
    (letras de 1–2 px) y el del original trae arcoíris y bloques del JPEG: se reproduce a calidad completa,
    igual que en pausa y al exportar. Cuesta ~1,5 veces la vista previa rápida de la BoxPro (menos píxeles
    y menos fps). */
function loScale(ws) { return ws > 1 ? ws : 0.5 * ws; }   // fuentes pequeñas ampliadas: completa; si no, la mitad
/** Layout (de px de la fuente a px de salida) para un renderer que trabaja a escala ws. */
function workScaleLayout(L, ws) {
  if (ws !== 1) { L.scale = L.scale.map(v => v / ws); L.bgScale = L.bgScale.map(v => v / ws); }
  return L;
}
function params() {
  const p = { ...state.settings, noise: state.noise, chromaShift: state.fmt.chromaShift, fps: state.fps, bypass: state.ui.source === 'none' };
  const sp = sourceProfile();
  if (sp.slow) { p.tnr *= 0.6; p.snow *= 0.5; }
  p.fpsK = sp.fpsK;
  p.lens = state.lens || 0; p.lensR = state.lensCircle || 0;   // corrección de ojo de pez (geometría, en la composición)
  if (p.lens > 0) p.lensBox = contentRect();                  // sobre la imagen sin las bandas negras (aunque lleven OSD)
  p.osdHard = sp.ws > 1;    // OSD de letras pequeñas (fuente ampliada): tratamiento más firme (ver FS_COMPOSITE)
  if ((!state.ui.source || state.ui.source === 'analog') && state.noRepair) {
    // «Reparar» apagado: como Digital (la imagen va directa al etalonado), pero con niveles automáticos y el estilo
    Object.assign(p, { noRepair: true, tnr: 0, snr: 0, cnr: 0, rainbow: 0, snow: 0, cglitch: 0, repair: 0,
      patch: false, debob: false, osdSharp: 0 });
  }
  if (state.ui.source === 'digital') {
    // Digital (DJI, Walksnail…): sin limpieza analógica; solo color, estilo y efectos (camino ligero del renderer)
    // Reducir grano: el filtro temporal del analógico (con movimiento) y un poco de espacial y de croma; nada de lo
    // propio de la señal analógica (nieve, reparación, arcoíris)
    const dn = state.dn || 0;
    Object.assign(p, { digital: true, dn, tnr: dn * 0.8, snr: dn * 0.3, cnr: dn * 0.6, rainbow: 0, snow: 0, cglitch: 0, repair: 0,
      patch: false, debob: false, osdSharp: 0, autoLevels: false, lut: state.lut ? state.lut.amount : 0,
      nd: state.nd || 0, motion: (state.nd || 0) > 0, glow: state.glow || 0, glowType: state.glowType || 'mist',
      content: (state.nd || 0) > 0 || (state.glow || 0) > 0 ? contentRect() : null });
  }
  return p;
}
// Ajustes: se derivan de Señal + Estilo salvo que el usuario los haya tocado en Avanzado
state.settings = state.ui.custom ? { ...derivedSettings(state.ui), ...store.get('settings2', {}), ...FIXED_FORCE() } : derivedSettings(state.ui);
function FIXED_FORCE() { return { blacks: 0, gamma: 1.0, tint: 0 }; }
function saveSettings() { store.set('settings2', state.settings); store.set('ui', state.ui); }
function saveFmt() { const { panX, panY, ...f } = state.fmt; store.set('fmt2', f); }

/* ==========================================================================
   Geometría de salida
   ========================================================================== */
function cropRect() {
  const c = state.crop;
  const x = c.l, y = c.t, w = Math.max(16, state.vw - c.l - c.r), h = Math.max(16, state.vh - c.t - c.b);
  return { x, y, w, h };
}
/** Relación de aspecto de píxel según la cámara elegida. */
function pixelAspect() {
  const { w, h } = cropRect();
  const a = state.fmt.aspect;
  if (a === '16:9') return (16 / 9) / (w / h);
  if (a === '4:3') return (4 / 3) / (w / h);
  return 1;
}
/** Tramos de recorte ordenados ({a, b} en segundos), con el activo al día. Siempre al menos uno. */
function segments() {
  // ease: todos los tramos a otra velocidad entran y salen a velocidad normal con una progresión (velocidad.js)
  const cur = () => ({ a: state.tIn, b: state.tOut, r: state.tRate || 1, ease: true });
  if (!state.segs.length) return [cur()];
  return state.segs.map((s, i) => (i === state.seg ? cur() : { r: 1, ...s, ease: true }));
}
/** Índices de los tramos en el orden en que se unen al exportar (el usuario lo puede cambiar; si no, el del tiempo). */
function segOrderIdx(n = Math.max(1, state.segs.length)) {
  const o = state.segOrder;
  return o && o.length === n ? o : Array.from({ length: n }, (_, i) => i);
}
/** Tramos (segments()) en el orden de exportación. */
function exportSegments() { const S = segments(); return segOrderIdx(S.length).map(i => S[i]); }
/** Nuevo tramo en el índice k (por tiempo): va justo detrás del que tiene delante en el tiempo. */
function segOrderInserted(k) {
  const o = state.segOrder; if (!o) return;
  const p = k === 0 ? 0 : o.indexOf(k - 1) + 1, n = o.map(i => (i >= k ? i + 1 : i));
  n.splice(p, 0, k); state.segOrder = n;
}
/** Tramo k quitado. */
function segOrderRemoved(k) { const o = state.segOrder; if (o) state.segOrder = o.filter(i => i !== k).map(i => (i > k ? i - 1 : i)); }
/** Duración total exportada (suma de los tramos, con su velocidad: un tramo al 50 % dura el doble). */
function segTotal() { const S = exportSegments(); return S.reduce((n, s, i) => n + segSpeedMap(S, i).len, 0); }
/** Zona con imagen (sin las bandas negras de las gafas, aunque lleven OSD), relativa al recorte: [x0, y0, x1, y1] en 0..1. */
function contentRect() {
  const c = state.content, r = cropRect();
  if (!c || !r.w || !r.h) return [0, 0, 1, 1];
  const cl = v => Math.min(1, Math.max(0, v));
  return [cl((c.l - r.x) / r.w), cl((c.t - r.y) / r.h), cl((state.vw - c.r - r.x) / r.w), cl((state.vh - c.b - r.y) / r.h)];
}
/** Fotogramas por segundo del vídeo exportado. */
function outFps() { const src = Math.round(state.fps) || 60; return state.outFps && state.outFps < src - 1 ? state.outFps : src; }
/** ¿Algún tramo con otra velocidad (cámara lenta o acelerado)? */
function hasSpeed() { return segments().some(s => (s.r || 1) !== 1); }

function outputSize() {
  const f = FORMATS[state.fmt.format] || FORMATS.orig, even = v => Math.max(2, Math.round(v / 2) * 2);
  let w = f.w, h = f.h;
  if (state.fmt.format === 'orig') {
    const c = cropRect(), ar = (c.w * pixelAspect()) / c.h;
    w = even(1080 * ar); h = 1080;
    // «Original»: el vídeo de la cámara (2,7K, 4K) a su resolución
    if (state.outRes === 'src' && c.h > 1080) { h = even(c.h); w = even(c.h * ar); }
  }
  // 2K: el lado corto a 1440 (16:9 → 2560×1440, 9:16 → 1440×2560…); con vídeos de más de 1080p
  if (state.outRes === '2k' && cropRect().h > 1080 && Math.min(w, h) < 1440) { const k = 1440 / Math.min(w, h); w = even(w * k); h = even(h * k); }
  // 720p: menos píxeles que procesar y codificar (exporta bastante más rápido)
  if (state.outRes === '720' && Math.min(w, h) > 720) { const k = 720 / Math.min(w, h); w = even(w * k); h = even(h * k); }
  return [w, h];
}
/** ¿Hay segunda cámara activa? */
function bActive() { return !!((state.b.url || state.b.virtual) && state.b.vw && state.vw); }
/** ¿La segunda vista es el vuelo en 3D (sin vídeo del piloto)? */
function bVirtual() { return !!state.b.virtual && !state.b.url; }
/** Tramo usado del vídeo del piloto [inicio, fin] en s de ese vídeo. */
function bRange() {
  const B = state.b, end = B.tOut > 0 ? Math.min(B.tOut, B.duration) : B.duration;
  return [Math.max(0, Math.min(B.tIn || 0, end)), end];
}
/** Tiempo del piloto que corresponde a tA (s del DVR): t = fotograma a mostrar (congelado en los bordes del tramo)
    e inside = si cae dentro del tramo. Fuera, en recuadro la cámara no se dibuja; apilada se queda en el fotograma del borde. */
function bTimeAt(tA) {
  if (bVirtual()) return { t: tA, inside: true };
  const [a, b] = bRange(), raw = tA + state.b.offset;
  return { t: Math.min(b - 0.001, Math.max(a, raw)), inside: raw >= a && raw <= b };
}
/** ¿Se oculta la cámara del piloto en este instante? (solo en recuadro y fuera de su tramo) */
function bHiddenAt(tA) { return state.b.layout === 'pip' && !bTimeAt(tA).inside; }
/** Posición libre de un recuadro (minimapa, piloto / 3D): centro en fracción del lienzo → esquina superior izquierda
    en px, dentro del lienzo con margen m. Cerca de los márgenes o del centro se pega a ellos (imán de 2 %). */
function freePlace(pos, w, h, oW, oH, m) {
  const snap = (v, opts) => { for (const o of opts) if (Math.abs(v - o) < 0.02 * Math.min(oW, oH)) return o; return v; };
  let x = pos[0] * oW - w / 2, y = pos[1] * oH - h / 2;
  x = snap(x, [m, (oW - w) / 2, oW - m - w]); y = snap(y, [m, (oH - h) / 2, oH - m - h]);
  return [Math.min(oW - w, Math.max(0, x)), Math.min(oH - h, Math.max(0, y))];
}
/** Reparte el lienzo entre el DVR (a) y la cámara del piloto (b). */
function boxes(oW, oH) {
  const full = { x: 0, y: 0, w: oW, h: oH };
  if (!bActive()) return { a: full, b: null, r: 0 };
  const B = state.b;
  if (B.layout === 'pip') {
    const ar = B.vw / B.vh;
    let w = B.size * oW, h = w / ar;
    if (h > 0.6 * oH) { h = 0.6 * oH; w = h * ar; }
    const m = 0.03 * Math.min(oW, oH);
    let x = B.corner[1] === 'l' ? m : B.corner[1] === 'c' ? (oW - w) / 2 : oW - m - w;
    let y = B.corner[0] === 't' ? m : oH - m - h;
    if (B.pos) [x, y] = freePlace(B.pos, w, h, oW, oH, m);   // arrastrado a un sitio libre
    return { a: full, b: { x, y, w, h }, r: B.radius * Math.min(oW, oH), f: (B.feather || 0) * 0.25 * Math.min(w, h) };
  }
  // Apilado: el vuelo manda. Las gafas ocupan su franja (completas con "Encajar"); la cámara
  // del piloto se ve entera, sin recorte, con menos superficie que el vuelo; el conjunto va
  // centrado y lo que sobra es fondo desenfocado.
  const { w: cw, h: ch } = cropRect();
  const arD = cw * pixelAspect() / ch, arB = B.vw / B.vh;
  const ha = Math.round(oH * B.split);
  const fill = state.fmt.fit === 'fill';
  const dH = Math.round(fill ? ha : Math.min(ha, oW / arD));
  const dvrArea = (fill ? oW : Math.min(oW, dH * arD)) * dH;
  let ph = oH - dH, pw = ph * arB;
  if (pw > oW) { pw = oW; ph = pw / arB; }
  const maxArea = (B.stackSize || 0.6) * dvrArea;
  if (pw * ph > maxArea) { const k = Math.sqrt(maxArea / (pw * ph)); pw *= k; ph *= k; }
  pw = Math.round(pw); ph = Math.round(ph);
  const y0 = Math.round((oH - dH - ph) / 2);
  const aY = B.first ? y0 + ph : y0, bY = B.first ? y0 : y0 + dH;
  const r = pw < oW - 1 ? B.radius * Math.min(oW, oH) : 0;
  return { a: { x: 0, y: aY, w: oW, h: dH }, b: { x: Math.round((oW - pw) / 2), y: bY, w: pw, h: ph }, r, stack: true };
}
/** Transformación fuente → salida para un lienzo de oW×oH (DVR + cámara del piloto). */
function layout(oW, oH) {
  const { w, h } = cropRect();
  const par = pixelAspect();
  const dW = w * par, dH = h;
  const bx = boxes(oW, oH), A = bx.a;
  const fit = state.fmt.format === 'orig' && !bx.b ? 'fill' : state.fmt.fit;
  const base = fit === 'fill' ? Math.max(A.w / dW, A.h / dH) : Math.min(A.w / dW, A.h / dH);
  const s = base * state.fmt.zoom;
  const iw = dW * s, ih = dH * s;
  const off = [A.x + (A.w - iw) / 2 + state.fmt.panX * Math.abs(A.w - iw) / 2, A.y + (A.h - ih) / 2 + state.fmt.panY * Math.abs(A.h - ih) / 2];
  // Fondo desenfocado: en apilado cubre todo el lienzo (rodea a las dos cámaras)
  const G = bx.stack ? { x: 0, y: 0, w: oW, h: oH } : A;
  const bs = Math.max(G.w / dW, G.h / dH) * 1.08;
  const L = {
    scale: [s * par, s], off, iw, ih, oW, oH, aBox: [A.x, A.y, A.w, A.h], aW: A.w, aH: A.h,
    bgScale: [bs * par, bs], bgOff: [G.x + (G.w - dW * bs) / 2, G.y + (G.h - dH * bs) / 2],
    needBg: iw < A.w - 0.5 || ih < A.h - 0.5 || off[0] > A.x + 0.5 || off[1] > A.y + 0.5
      || (bx.stack && (A.h + bx.b.h < oH - 0.5 || bx.b.w < oW - 0.5)),
    blurBg: state.fmt.blurBg, b: null,
  };
  if (bx.b) {
    const B = state.b, X = bx.b;
    const sb = Math.max(X.w / B.vw, X.h / B.vh) * B.zoom;
    const bw = B.vw * sb, bh = B.vh * sb;
    L.b = {
      box: [X.x, X.y, X.w, X.h], scale: sb, size: [B.vw, B.vh], radius: bx.r, feather: bx.f || 0, bw, bh, analog: !!B.analog,
      off: [X.x + (X.w - bw) / 2 + B.panX * Math.abs(X.w - bw) / 2, X.y + (X.h - bh) / 2 + B.panY * Math.abs(X.h - bh) / 2],
    };
  }
  return L;
}
/** Reescala un layout calculado en px de salida al tamaño real del lienzo. */
function scaleLayout(L, k) {
  const m = v => v.map(x => x * k);
  const out = { ...L, scale: m(L.scale), off: m(L.off), bgScale: m(L.bgScale), bgOff: m(L.bgOff), aBox: m(L.aBox) };
  if (L.b) out.b = { ...L.b, box: m(L.b.box), scale: L.b.scale * k, off: m(L.b.off), radius: L.b.radius * k, feather: (L.b.feather || 0) * k };
  return out;
}

export {
  FIXED_FORCE,
  exportSegments,
  segOrderIdx,
  segOrderInserted,
  segOrderRemoved,
  isDigital,
  hasSpeed,
  outFps,
  bVirtual,
  bHiddenAt,
  bRange,
  bTimeAt,
  noProcessing,
  SLIDERS,
  TIPS,
  TOGGLES,
  bActive,
  cropRect,
  derivedSettings,
  layout,
  loScale,
  outputSize,
  params,
  pixelAspect,
  saveFmt,
  saveSettings,
  scaleLayout,
  segTotal,
  segments,
  sourceProfile,
  state,
  workScaleLayout,
  store, freePlace, boxes
};
