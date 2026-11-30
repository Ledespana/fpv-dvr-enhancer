/* ==========================================================================
   Puntos de interés (EXPERIMENTO, rama experimento/puntos-interes)
   --------------------------------------------------------------------------
   La única función que necesita internet. La app da por hecho que no hay conexión: al activarla se comprueba
   (navigator.onLine + una petición real con tiempo máximo) y, si no hay, no se puede usar.

   Con la ruta GPS ya leída del OSD:
   - Sugiere puntos cerca de la ruta desde OpenStreetMap (Overpass): picos, torres, faros, castillos, ermitas,
     miradores, puentes, presas, pueblos… y se puede marcar uno en la posición actual del dron.
   - En el vídeo (siempre en inglés, con el nombre inglés de OSM si existe): brújula arriba con los puntos, etiquetas
     «tipo realidad aumentada» colocadas por el rumbo del dron (aproximadas) y aviso al pasar cerca.
   - En el minimapa: chinchetas.

   Robustez (los servidores gratuitos de Overpass van a veces saturados):
   - Varios servidores con «petición de reserva»: si el primero no contesta en HEDGE_MS se lanza el siguiente sin
     cancelar el primero; gana el que conteste antes y los demás se cancelan. Un error (429 ocupado, 504…) pasa al
     siguiente al momento. Una respuesta 200 con «runtime error» de Overpass cuenta como error.
   - Caché en el navegador (localStorage) por zona: un vuelo por una zona ya consultada no vuelve a preguntar.

   Privacidad: solo se envía la zona del vuelo (un rectángulo de coordenadas) a OpenStreetMap; el vídeo nunca sale
   del equipo. La comprobación de conexión pide una tesela del mundo entero (no dice nada de dónde estás).
   Datos © OpenStreetMap contributors (ODbL): se atribuye en el vídeo.
   ========================================================================== */
import { mapa, flightAt, sampleF, profGeom } from './mapa.js';
import { state } from './estado.js';
import { requestRender } from './reproduccion.js';
import { $, video } from './ui-util.js';

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const HEDGE_MS = 6000;         // sin respuesta en este tiempo: se pide también al siguiente servidor
const SERVER_MS = 30000;       // tiempo máximo por servidor
// comprobación de conexión: tesela del mundo entero del relieve que ya usa el minimapa (mismo servicio, sin ubicación)
const PROBE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/0/0/0.png';
const CACHE_KEY = 'fpv-poi-cache-v1', CACHE_MAX = 20, CACHE_DAYS = 30;
const DEG = Math.PI / 180;

const poi = {
  on: false,          // activado (tras comprobar la conexión)
  items: [],          // { id, name, kind, lat, lng, x, y, ele?, show }
  opts: { compass: true, ar: true, near: true, mini: true, fov: 120, horizon: 0.5, nearM: 150 },
  busy: false,
  res: null,          // ruta (mapa.res) para la que se buscaron: otro vídeo → se empieza de cero
};
/* Marcas en el tiempo (sin internet, con o sin GPS): { id, name, t, style, x?, y?, ele? }; style: 'passing' (tarjeta
   con «PASSING» encima del nombre, por defecto) o 'plain' (solo el nombre). En el vídeo, una tarjeta con el
   nombre unos segundos; si había GPS en t, además chincheta en el minimapa y etiqueta en el vuelo 3D. Se vacían al
   abrir otro vídeo. Mismo diseño que en la app de iOS. */
const marks = [];
const MARK = { color: '#c6ff3d', icon: '◆', before: 0.25, after: 3.0 };
/** La marca que se ve en t (la más reciente) y su opacidad (entrada y salida suaves). */
function activeMark(t) {
  let m = null;
  for (const q of marks) if (t >= q.t - MARK.before && t < q.t + MARK.after && (!m || q.t > m.t)) m = q;
  if (!m) return null;
  return { m, a: Math.max(0, Math.min(1, (t - (m.t - MARK.before)) / 0.25, (m.t + MARK.after - t) / 0.5)) };
}
/** Marcas con posición, como puntos (para el minimapa y el 3D). */
const markPoints = () => mapa.flights.length ? marks.filter(q => q.x != null).map(q => ({ id: q.id, name: q.name, kind: 'mark', x: q.x, y: q.y, ele: q.ele, show: true })) : [];

/* ---------- conexión ---------- */
/** ¿Hay internet? navigator.onLine solo dice si hay red local; se confirma con una petición real. */
async function online(ms = 5000) {
  if (!navigator.onLine) return false;
  try { await fetchT(PROBE, {}, ms, null, false); return true; } catch { return false; }   // GET: el HEAD no pasa el CORS de S3
}
/** fetch con tiempo máximo; `outer` (opcional) permite cancelarlo desde fuera. */
async function fetchT(url, init = {}, ms = 15000, outer = null, json = true) {
  if (window.__poiMock) return window.__poiMock(url, init);      // pruebas: respuestas falsas (sin red)
  const c = new AbortController(), to = setTimeout(() => c.abort(), ms);
  const stop = () => c.abort(); outer?.signal.addEventListener('abort', stop);
  try {
    const r = await fetch(url, { ...init, signal: c.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (!json) { c.abort(); return true; }     // solo hacía falta saber que contesta: no se baja el cuerpo
    return await r.json();
  } catch (e) {
    throw e.name === 'AbortError' ? new Error('no responde') : e;
  } finally { clearTimeout(to); outer?.signal.removeEventListener('abort', stop); }
}

/** Consulta a Overpass con servidores de reserva (ver cabecera). */
function overpass(q, onSlow) {
  const init = { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
  return new Promise((resolve, reject) => {
    const ctrls = []; let next = 0, live = 0, done = false, timer = 0, lastErr = null;
    const finish = (ok, v, winner) => {
      if (done) return; done = true; clearTimeout(timer);
      ctrls.forEach(c => c !== winner && c.abort());
      ok ? resolve(v) : reject(v);
    };
    const launch = () => {
      if (done || next >= OVERPASS.length) return;
      const k = next++, c = new AbortController(); ctrls.push(c); live++;
      if (k) onSlow?.(k + 1, OVERPASS.length);
      clearTimeout(timer); timer = setTimeout(launch, HEDGE_MS);
      fetchT(OVERPASS[k], init, SERVER_MS, c).then(res => {
        // Overpass contesta 200 con «remark: runtime error» cuando se queda sin tiempo o memoria
        if (!res || !Array.isArray(res.elements) || (/error/i.test(res.remark || '') && !res.elements.length)) throw new Error(res?.remark || 'respuesta vacía');
        finish(true, res, c);
      }).catch(e => {
        live--; lastErr = e;
        if (done) return;
        if (next < OVERPASS.length) launch();            // falló: el siguiente ya, sin esperar
        else if (!live) finish(false, lastErr);
      });
    };
    launch();
  });
}

/* ---------- caché por zona (localStorage; si no se puede, se trabaja sin ella) ---------- */
function cacheRead() { try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || []; } catch { return []; } }
function cacheGet(box) {
  const now = Date.now(), [s, w, n, e] = box;
  const hit = cacheRead().find(c => now - c.at < CACHE_DAYS * 864e5 && c.box[0] <= s && c.box[1] <= w && c.box[2] >= n && c.box[3] >= e);
  return hit ? { elements: hit.el } : null;
}
function cachePut(box, res) {
  const el = res.elements.map(({ type, id, lat, lon, center, tags }) => ({ type, id, lat, lon, center, tags }));
  let list = [{ box, at: Date.now(), el }, ...cacheRead()].slice(0, CACHE_MAX);
  while (list.length) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(list)); return; } catch { list = list.slice(0, -1); }   // lleno: fuera la más antigua
  }
}

/* ---------- coordenadas ---------- */
const lng2x = (lng, z) => (lng + 180) / 360 * 2 ** z;
const lat2y = (lat, z) => { const r = lat * DEG; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z; };
const toPx = (lat, lng) => [(lng2x(lng, mapa.z) - mapa.X0) * 256, (lat2y(lat, mapa.z) - mapa.Y0) * 256];
/** Zona del vuelo (s, w, n, e) con margen de m metros. */
function flightBox(m = 400) {
  const { bb, lat0 } = mapa, dLat = m / 110540, dLng = m / (111320 * Math.cos(lat0 * DEG));
  return [bb.s - dLat, bb.w - dLng, bb.n + dLat, bb.e + dLng].map(v => +v.toFixed(5));
}

/* ---------- tipos ---------- */
const KINDS = {
  peak: { icon: '▲', label: 'Peak', color: '#e8e1c8' },
  tower: { icon: '┃', label: 'Tower', color: '#ffd166' },
  lighthouse: { icon: '✦', label: 'Lighthouse', color: '#ffd166' },
  castle: { icon: '♜', label: 'Castle', color: '#f4a261' },
  church: { icon: '✝', label: 'Church', color: '#e9c46a' },
  view: { icon: '◉', label: 'Viewpoint', color: '#8ecae6' },
  bridge: { icon: '⌒', label: 'Bridge', color: '#bde0fe' },
  dam: { icon: '▬', label: 'Dam', color: '#90e0ef' },
  water: { icon: '≈', label: 'Water', color: '#48cae4' },
  place: { icon: '●', label: 'Town', color: '#ffffff' },
  sight: { icon: '★', label: 'Place', color: '#ffafcc' },
  mark: { icon: '◆', label: 'Mark', color: '#c6ff3d' },
};
function kindOf(t) {
  if (t.natural === 'peak' || t.natural === 'volcano') return 'peak';
  if (t.man_made === 'lighthouse') return 'lighthouse';
  if (/tower|mast|chimney/.test(t.man_made || '') || t.tower) return 'tower';
  if (t.historic === 'castle' || t.historic === 'fort') return 'castle';
  if (t.amenity === 'place_of_worship' || t.building === 'church' || t.building === 'chapel') return 'church';
  if (t.tourism === 'viewpoint') return 'view';
  if (t.man_made === 'bridge' || t.bridge) return 'bridge';
  if (t.waterway === 'dam' || t.man_made === 'dam') return 'dam';
  if (t.natural === 'water' || t.water || t.waterway) return 'water';
  if (t.place) return 'place';
  return 'sight';
}

/* ---------- OpenStreetMap ---------- */
/** Puntos con nombre de la zona del vuelo (caché o una consulta a Overpass). Devuelve { res, cached }. */
async function fetchOsm(onSlow) {
  const box = flightBox(), hit = cacheGet(box);
  if (hit) return { res: hit, cached: true };
  const b = box.join(',');
  const q = `[out:json][timeout:25];
(
 nwr["natural"~"^(peak|volcano)$"]["name"](${b});
 nwr["man_made"~"^(tower|lighthouse|mast|water_tower|chimney|bridge|dam)$"]["name"](${b});
 nwr["historic"~"^(castle|fort|ruins|monument|tower|church|monastery)$"]["name"](${b});
 nwr["amenity"="place_of_worship"]["name"](${b});
 nwr["tourism"~"^(viewpoint|attraction)$"]["name"](${b});
 nwr["waterway"="dam"]["name"](${b});
 nwr["natural"="water"]["name"](${b});
 node["place"~"^(village|town|hamlet|city)$"]["name"](${b});
);
out center tags 120;`;
  const res = await overpass(q, onSlow);
  cachePut(box, res);
  return { res, cached: false };
}

/** Distancia (px del minimapa) del punto a la ruta más cercana. */
function distToRoute(x, y) {
  let d = Infinity;
  for (const f of mapa.flights) for (let i = 0; i < f.X.length; i += 3) d = Math.min(d, Math.hypot(f.X[i] - x, f.Y[i] - y));
  return d;
}

function parseOsm(res) {
  const items = [];
  for (const e of res.elements || []) {
    const t = e.tags || {};
    const c = e.center || (e.lat != null ? { lat: e.lat, lon: e.lon } : null);
    const name = t['name:en'] || t.name;     // en el vídeo todo en inglés: nombre inglés si OSM lo tiene
    if (!c || !name) continue;
    const [x, y] = toPx(c.lat, c.lon);
    const ele = parseFloat(t.ele);
    items.push({ id: e.type + e.id, name, kind: kindOf(t), lat: c.lat, lng: c.lon, x, y, ele: isFinite(ele) ? ele : null, d: distToRoute(x, y) * mapa.mPerPx, show: true });
  }
  // los más cercanos a la ruta primero; muchos pueblos lejanos sobran
  items.sort((a, b) => a.d - b.d);
  const keep = items.filter((p, i) => i < 25 || p.kind === 'peak' && i < 40);
  keep.forEach((p, i) => { p.show = i < 12 || p.d < 300; });
  return { items: keep };
}

/* ---------- dibujo sobre el vídeo ---------- */
const hud = document.createElement('canvas'), hc = hud.getContext('2d');

/** Estado del dron en t: posición (px del minimapa), rumbo (rad, 0 = norte), velocidad (km/h), altura (m s.n.m. si hay). */
function droneAt(t) {
  const f = flightAt(t);
  if (!f) return null;
  const [x, y, u] = sampleF(f, t), i0 = Math.floor(u), i1 = Math.min(i0 + 1, f.X.length - 1), a = u - i0;
  const v = f.V[i0] + (f.V[i1] - f.V[i0]) * a;
  // rumbo y altura suavizados (media gaussiana de ~±1,5 s): el rumbo leído del GPS tiembla y las etiquetas bailaban.
  // Solo depende de t (la exportación sigue siendo determinista). El rumbo, como suma de vectores (sin salto en ±180°).
  const n = f.H.length, sig = 4, R = sig * 2;
  let sx = 0, sy = 0, sa = 0, sw = 0;
  for (let i = i0 - R; i <= i0 + R + 1; i++) {
    const k = Math.min(n - 1, Math.max(0, i)), w = Math.exp(-((i - u) ** 2) / (2 * sig * sig));
    sx += Math.sin(f.H[k]) * w; sy += Math.cos(f.H[k]) * w;
    if (f.A) sa += f.A[k] * w;
    sw += w;
  }
  const h = Math.atan2(sx, sy);
  const ground0 = mapa.elev ? mapa.elev(f.home[0], f.home[1]) : null;
  const rel = f.A ? sa / sw : 30;   // sin ALT en el OSD: 30 m sobre el despegue
  const ele = ground0 != null ? ground0 + rel : null;
  return { x, y, h, v, ele };
}
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
/** Rumbo (rad, 0 = norte, horario) y distancia (m) del dron al punto. */
const bearing = (d, p) => [Math.atan2(p.x - d.x, -(p.y - d.y)), Math.hypot(p.x - d.x, p.y - d.y) * mapa.mPerPx];
const fmtD = m => m >= 1000 ? (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' km' : Math.round(m / 10) * 10 + ' m';

/** Dibuja la capa (tamaño de salida) del instante t. Devuelve el lienzo o null si no hay nada que dibujar. */
function drawHud(t, W, H) {
  const mk = activeMark(t);
  const usePoi = poi.on && poi.items.length && poi.res === mapa.res && mapa.flights.length;
  const d = usePoi ? droneAt(t) : null;
  if (!mk && !d) return null;
  if (hud.width !== W || hud.height !== H) { hud.width = W; hud.height = H; }
  hc.clearRect(0, 0, W, H);
  const S = Math.min(W, H) / 1080 * 1.25, o = poi.opts, vis = poi.items.filter(p => p.show);
  const font = (w, px) => `${w} ${Math.round(px * S)}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  const moving = !!d && d.v > 8;   // parado o casi: el rumbo de la ruta no dice hacia dónde mira la cámara
  let drew = false, drewPoi = false;

  // 1. Brújula arriba: rumbo y puntos (sus marcas en su dirección)
  if (d && o.compass && moving) {
    // debajo de la primera fila del OSD (DJI y Betaflight la ponen pegada arriba)
    const cw = Math.min(W * 0.62, 900 * S), ch = 34 * S, cx = W / 2, cy = Math.max(26 * S, H * 0.095) + ch / 2, span = 120 * DEG;
    hc.save();
    pill(hc, cx - cw / 2, cy - ch / 2, cw, ch, ch / 2); hc.fillStyle = 'rgba(10,12,16,.55)'; hc.fill();
    hc.beginPath(); hc.rect(cx - cw / 2 + 8 * S, cy - ch / 2, cw - 16 * S, ch); hc.clip();
    hc.textAlign = 'center'; hc.textBaseline = 'middle';
    for (let deg = 0; deg < 360; deg += 15) {
      const da = wrap(deg * DEG - d.h); if (Math.abs(da) > span / 2) continue;
      const x = cx + da / (span / 2) * cw / 2, card = deg % 90 === 0;
      hc.fillStyle = card ? '#fff' : 'rgba(255,255,255,.55)';
      if (deg % 45 === 0) { hc.font = font(card ? 700 : 600, card ? 17 : 13); hc.fillText(['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][deg / 45], x, cy); }
      else hc.fillRect(x - S, cy - 5 * S, 2 * S, 10 * S);
    }
    for (const p of vis) {
      const [b] = bearing(d, p), da = wrap(b - d.h); if (Math.abs(da) > span / 2) continue;
      const x = cx + da / (span / 2) * cw / 2, k = KINDS[p.kind] || KINDS.sight;
      hc.fillStyle = k.color; hc.font = font(700, 14); hc.fillText(k.icon, x, cy + ch / 2 - 7 * S);
    }
    hc.restore();
    hc.fillStyle = '#c6ff3d'; hc.beginPath(); hc.moveTo(cx, cy + ch / 2 + 1 * S); hc.lineTo(cx - 6 * S, cy + ch / 2 + 9 * S); hc.lineTo(cx + 6 * S, cy + ch / 2 + 9 * S); hc.fill();
    drew = true;
  }

  // 2. Etiquetas en la imagen (aproximadas): dirección por el rumbo, altura por la diferencia de cota
  if (d && o.ar && moving) {
    const half = o.fov / 2 * DEG, vfov = 2 * Math.atan(Math.tan(half) * H / W), hy = H * o.horizon;
    const lab = [];
    for (const p of vis) {
      const [b, dist] = bearing(d, p), da = wrap(b - d.h);
      if (dist < 25 || dist > 6000) continue;
      const k = KINDS[p.kind] || KINDS.sight;
      if (Math.abs(da) <= half) {
        let x = W / 2 + da / half * W / 2;   // ojo de pez equidistante (como las cámaras FPV)
        let y = hy;
        const pe = p.ele != null ? p.ele : (mapa.elev ? mapa.elev(p.x, p.y) : null);
        if (pe != null && d.ele != null) y = hy - Math.atan2(pe - d.ele, dist) / (vfov / 2) * H / 2;
        y = Math.min(H * 0.86, Math.max(H * 0.14, y));
        lab.push({ x, y, p, k, dist });
      } else if (Math.abs(da) < 150 * DEG && dist < 1500) {   // fuera de cuadro y cerca: flecha en el borde
        const right = da > 0, x = right ? W - 34 * S : 34 * S, y = hy;
        hc.fillStyle = 'rgba(10,12,16,.55)'; hc.beginPath(); hc.arc(x, y, 18 * S, 0, 7); hc.fill();
        hc.fillStyle = k.color; hc.font = font(700, 18); hc.textAlign = 'center'; hc.textBaseline = 'middle';
        hc.fillText(right ? '›' : '‹', x, y);
        drew = true;
      }
    }
    // Etiqueta = «por ahí», no un punto exacto (el rumbo de la cámara es estimado): sin punto ni palo, solo un pico
    // corto hacia la dirección. Los cercanos tienen prioridad; si una etiqueta pisa otra ya colocada, no se dibuja
    // (antes se empujaban hacia arriba y saltaban de sitio cuando cambiaba el orden).
    lab.sort((a, b) => a.dist - b.dist);
    const placed = [];
    for (const L of lab) {
      hc.font = font(650, 17);
      const t1 = L.p.name.length > 26 ? L.p.name.slice(0, 25) + '…' : L.p.name, t2 = fmtD(L.dist);
      const w = Math.max(hc.measureText(t1).width, 60 * S) + 46 * S, h = 44 * S;
      const x = Math.min(W - w / 2 - 8 * S, Math.max(w / 2 + 8 * S, L.x)), y = Math.max(70 * S, L.y - h - 10 * S);
      if (placed.some(q => Math.abs(q.x - x) < (q.w + w) / 2 + 6 * S && Math.abs(q.y - y) < h + 6 * S)) continue;
      placed.push({ x, y, w });
      hc.globalAlpha = Math.min(1, Math.max(0.55, 1.3 - L.dist / 2500));
      pill(hc, x - w / 2, y, w, h, 10 * S); hc.fillStyle = 'rgba(10,12,16,.66)'; hc.fill();
      hc.strokeStyle = 'rgba(255,255,255,.18)'; hc.lineWidth = S; hc.stroke();
      const cx = Math.min(x + w / 2 - 14 * S, Math.max(x - w / 2 + 14 * S, L.x));   // pico hacia la dirección del sitio
      hc.fillStyle = 'rgba(10,12,16,.66)'; hc.beginPath(); hc.moveTo(cx - 7 * S, y + h); hc.lineTo(cx, y + h + 8 * S); hc.lineTo(cx + 7 * S, y + h); hc.closePath(); hc.fill();
      hc.textAlign = 'left'; hc.textBaseline = 'middle';
      hc.fillStyle = L.k.color; hc.font = font(700, 20); hc.fillText(L.k.icon, x - w / 2 + 12 * S, y + h / 2);
      hc.fillStyle = '#fff'; hc.font = font(650, 17); hc.fillText(t1, x - w / 2 + 36 * S, y + 15 * S);
      hc.fillStyle = 'rgba(255,255,255,.7)'; hc.font = font(500, 13); hc.fillText(t2, x - w / 2 + 36 * S, y + 32 * S);
      hc.globalAlpha = 1;
      drew = true;
    }
  }

  drewPoi = drew;
  // 3. Avisos abajo: la marca de este momento (con o sin GPS) y el punto por el que pasas
  const cards = [];
  if (mk) cards.push({ c: MARK.color, t: mk.m.style === 'plain' ? null : 'Passing', n: mk.m.name.length > 30 ? mk.m.name.slice(0, 29) + '…' : mk.m.name, a: mk.a });
  if (d && o.near) {
    let best = null;
    for (const p of vis) { const [, dist] = bearing(d, p); if (dist < o.nearM && (!best || dist < best.dist)) best = { p, dist }; }
    if (best && !(mk && best.p.kind === 'mark' && best.p.name === mk.m.name)) { const k = KINDS[best.p.kind] || KINDS.sight; cards.push({ c: k.color, t: 'Passing · ' + fmtD(best.dist), n: best.p.name, i: k.icon }); if (best.p.kind !== 'mark') drewPoi = true; }
  }
  // abajo en el centro; si el perfil de altitud está ahí, encima de él
  let cy = H - 40 * S;
  const pg = profGeom(W, H);
  if (pg && pg.y < cy && pg.y + pg.h > H * 0.6 && pg.x < W / 2 + 200 * S && pg.x + pg.w > W / 2 - 200 * S) cy = pg.y - 14 * S;
  for (const c of cards.slice(0, 2)) {
    hc.font = font(700, 22); const w = Math.max(hc.measureText(c.n).width, 160 * S) + 60 * S, h = c.t ? 58 * S : 46 * S;
    const x = W / 2 - w / 2; cy -= h;
    hc.globalAlpha = c.a ?? 1;
    pill(hc, x, cy, w, h, 12 * S); hc.fillStyle = 'rgba(10,12,16,.7)'; hc.fill();
    hc.fillStyle = c.c; hc.fillRect(x + 12 * S, cy + 12 * S, 4 * S, h - 24 * S);
    hc.textAlign = 'left'; hc.textBaseline = 'middle';
    if (c.t) { hc.fillStyle = c.c; hc.font = font(700, 13); hc.fillText(c.t.toUpperCase(), x + 26 * S, cy + 19 * S); }
    hc.fillStyle = '#fff'; hc.font = font(700, 22); hc.fillText(c.n, x + 26 * S, c.t ? cy + 40 * S : cy + h / 2);
    hc.globalAlpha = 1;
    cy -= 8 * S; drew = true;
  }
  if (drewPoi) { hc.fillStyle = 'rgba(255,255,255,.55)'; hc.font = font(500, 11); hc.textAlign = 'right'; hc.textBaseline = 'bottom'; hc.fillText('© OpenStreetMap contributors', W - 10 * S, H - 6 * S); }
  return drew ? hud : null;
}
function pill(g, x, y, w, h, r) { g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, r) : g.rect(x, y, w, h); }

/** Encima del minimapa (se llama dentro de su transformación: px del minimapa girados; k = escala, r = radio).
    Las chinchetas y los nombres se dibujan derechos (sin girar con el mapa): se pasa cada punto a píxeles de pantalla
    con la transformación actual. Los 3 más cercanos llevan nombre; el punto por el que pasas, resaltado; los que
    quedan fuera del mapa y a menos de 2 km, una marca en el borde hacia donde están. */
function drawOnMini(g, k, r, ri = r, sq = false) {
  const vis = [...markPoints(), ...(poi.on && poi.opts.mini && poi.res === mapa.res ? poi.items.filter(p => p.show) : [])];
  if (!vis.length) return;
  const M = g.getTransform(), C = g.canvas.width / 2, R = ri;
  const pin = r * 0.065, fs = Math.max(9, r * 0.075), mpp = mapa.mPerPx;
  const pts = vis.map(p => { const q = M.transformPoint({ x: p.x, y: p.y }); return { p, x: q.x, y: q.y, d: Math.hypot(q.x - C, q.y - C) / k * mpp }; })
    .sort((a, b) => b.d - a.d);   // los lejanos primero: los cercanos quedan encima
  // distancia «de borde»: círculo (minimapa redondo) o cuadrado (versión cuadrada para exportar)
  const edge = (dx, dy) => sq ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy);
  const named = new Set(pts.filter(q => edge(q.x - C, q.y - C) < R - pin).slice(-3).map(q => q.p));
  g.save(); g.setTransform(1, 0, 0, 1, 0, 0);
  g.textBaseline = 'middle'; g.lineJoin = 'round';
  const boxes = [];
  for (const q of pts.slice().reverse()) {
    const kk = KINDS[q.p.kind] || KINDS.sight, dx = q.x - C, dy = q.y - C, dc = edge(dx, dy);
    if (dc > R - pin * 0.6) {   // fuera: marca en el borde
      if (q.d > 2000) continue;
      const ex = C + dx / dc * (R - pin * 0.9), ey = C + dy / dc * (R - pin * 0.9), a = Math.atan2(dy, dx);
      g.save(); g.translate(ex, ey); g.rotate(a);
      g.fillStyle = kk.color; g.strokeStyle = 'rgba(0,0,0,.8)'; g.lineWidth = Math.max(1, r * 0.01);
      g.beginPath(); g.moveTo(pin * 0.7, 0); g.lineTo(-pin * 0.4, -pin * 0.5); g.lineTo(-pin * 0.4, pin * 0.5); g.closePath(); g.fill(); g.stroke();
      g.restore();
      continue;
    }
    const near = q.d < poi.opts.nearM, s = near ? 1.35 : 1;
    // chincheta: círculo oscuro con borde del color del tipo e icono dentro
    if (near) { g.fillStyle = kk.color + '55'; g.beginPath(); g.arc(q.x, q.y, pin * s * 1.7, 0, 7); g.fill(); }
    g.fillStyle = 'rgba(12,14,18,.85)'; g.strokeStyle = near ? '#fff' : kk.color; g.lineWidth = Math.max(1.2, r * 0.016) * s;
    g.beginPath(); g.arc(q.x, q.y, pin * s, 0, 7); g.fill(); g.stroke();
    g.fillStyle = kk.color; g.textAlign = 'center'; g.font = `700 ${pin * 1.15 * s}px system-ui, sans-serif`;
    g.fillText(kk.icon, q.x, q.y + pin * 0.05);
    if (named.has(q.p) || near) {
      const t = q.p.name.length > 18 ? q.p.name.slice(0, 17) + '…' : q.p.name, right = q.x < C + R * 0.35;
      g.font = `650 ${fs}px system-ui, sans-serif`; g.textAlign = right ? 'left' : 'right';
      const tx = q.x + (right ? 1 : -1) * pin * s * 1.45, tw = g.measureText(t).width, x0 = right ? tx : tx - tw;
      if (boxes.some(b => x0 < b[0] + b[2] && x0 + tw > b[0] && Math.abs(q.y - b[1]) < fs * 1.1)) continue;   // no pisar otro nombre
      boxes.push([x0, q.y, tw]);
      g.strokeStyle = 'rgba(0,0,0,.75)'; g.lineWidth = fs * 0.28; g.strokeText(t, tx, q.y);
      g.fillStyle = '#fff'; g.fillText(t, tx, q.y);
    }
  }
  g.restore();
}

/* ---------- interfaz ---------- */
const fmtT = t => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
function renderMarks() {
  const box = $('#markList');
  if (!box) return;
  box.innerHTML = '';
  for (const q of marks) {
    const row = document.createElement('div');
    row.className = 'poi-row mark-row';
    row.innerHTML = `<span class="poi-ic" style="color:${MARK.color}">${MARK.icon}</span><button class="linkbtn poi-n" title="Ir a este momento"></button><button class="mark-style" title="Estilo en el vídeo"></button><small>${fmtT(q.t)}</small><button class="linkbtn" title="Quitar">×</button>`;
    const [go, sty, del] = row.querySelectorAll('button');
    sty.textContent = q.style === 'plain' ? 'Solo nombre' : 'Passing';
    sty.addEventListener('click', () => { q.style = q.style === 'plain' ? 'passing' : 'plain'; renderMarks(); requestRender(); });
    go.textContent = q.name;
    go.addEventListener('click', () => { video.currentTime = Math.max(0, q.t - 1); });
    del.addEventListener('click', () => { marks.splice(marks.indexOf(q), 1); renderMarks(); requestRender(); });
    box.appendChild(row);
  }
  $('#markHint').classList.toggle('hidden', marks.length > 0);
}
function renderList() {
  const box = $('#poiList');
  if (!box) return;
  box.innerHTML = '';
  if (!poi.items.length) { box.innerHTML = '<p class="hint">Sin puntos todavía.</p>'; return; }
  for (const p of poi.items) {
    const k = KINDS[p.kind] || KINDS.sight, row = document.createElement('label');
    row.className = 'poi-row';
    row.innerHTML = `<input type="checkbox" ${p.show ? 'checked' : ''}><span class="poi-ic" style="color:${k.color}">${k.icon}</span><span class="poi-n"></span><small>${fmtD(p.d || 0)}</small><button class="linkbtn" title="Quitar">×</button>`;
    row.querySelector('.poi-n').textContent = p.name;
    row.querySelector('input').addEventListener('change', e => { p.show = e.target.checked; requestRender(); });
    row.querySelector('button').addEventListener('click', e => { e.preventDefault(); poi.items = poi.items.filter(q => q !== p); renderList(); requestRender(); });
    box.appendChild(row);
  }
}
function setStatus(t, err = false) { const s = $('#poiStatus'); if (s) { s.textContent = t; s.classList.toggle('err', err); } }
/** Vídeo nuevo (otra ruta): todo de cero, apagado, sin puntos ni marcas. */
function resetPoi() {
  poi.on = false; poi.items = []; poi.res = null;
  setStatus(''); renderList();
}
function syncPoiUI() {
  if (poi.res && poi.res !== mapa.res) resetPoi();
  const row = $('#poiRow');
  if (!row) return;
  row.classList.toggle('hidden', mapa.status !== 'found');
  $('#poiOn').checked = poi.on;
  $('#poiOpts').classList.toggle('hidden', !poi.on);
}

async function activate() {
  if (poi.busy) return;
  poi.busy = true; $('#poiOn').disabled = true;
  setStatus('Comprobando la conexión…');
  try {
    if (!(await online())) {
      poi.on = false; $('#poiOn').checked = false;
      setStatus('Sin conexión a internet: los puntos de interés necesitan internet y no se pueden usar ahora.', true);
      return;
    }
    setStatus('Buscando puntos cerca de la ruta…');
    let got;
    try { got = await fetchOsm((k, n) => setStatus(`El servidor va lento; preguntando también a otro (${k}/${n})…`)); }
    catch (e) {   // sin puntos sugeridos, pero se pueden marcar los propios
      poi.on = true; poi.res = mapa.res;
      setStatus('No se pudieron buscar los puntos (' + (e.message || e) + '). Prueba otra vez en un rato.', true);
      renderList(); syncPoiUI(); requestRender(); return;
    }
    const { items } = parseOsm(got.res);
    poi.items = items; poi.on = true; poi.res = mapa.res;
    setStatus(items.length ? `${items.length} punto(s) encontrados${got.cached ? ' (guardados de antes)' : ''}. Activa o quita los que quieras.`
      : 'No hay puntos conocidos cerca de la ruta.');
    renderList(); syncPoiUI(); requestRender();
  } finally { poi.busy = false; $('#poiOn').disabled = false; }
}

if ($('#poiOn')) {
  $('#poiOn').addEventListener('change', e => {
    if (e.target.checked) activate();
    else { poi.on = false; syncPoiUI(); requestRender(); setStatus(''); }
  });
  for (const [id, key] of [['poiCompass', 'compass'], ['poiAr', 'ar'], ['poiNear', 'near'], ['poiMini', 'mini']]) {
    $('#' + id).checked = poi.opts[key];
    $('#' + id).addEventListener('change', e => { poi.opts[key] = e.target.checked; requestRender(); });
  }
  $('#poiFov').addEventListener('input', e => { poi.opts.fov = +e.target.value; requestRender(); });
  $('#poiHorizon').addEventListener('input', e => { poi.opts.horizon = +e.target.value; requestRender(); });
  addEventListener('mapastatus', syncPoiUI);
}
// Marcas: siempre disponibles (no dependen del GPS ni de internet)
if ($('#markAdd')) {
  $('#markAdd').addEventListener('click', () => {
    const t = video.currentTime || 0;   // el vídeo de la vista previa (el primer <video> de la página es otro)
    const q = { id: 'm' + Date.now(), name: ($('#markName').value.trim() || 'My spot').slice(0, 40), t, style: 'passing' };
    const f = mapa.flights.length ? flightAt(t) : null;
    if (f) { const d = droneAt(t); if (d) Object.assign(q, { x: d.x, y: d.y, ele: d.ele }); }
    marks.push(q); marks.sort((a, b) => a.t - b.t);
    $('#markName').value = '';
    renderMarks(); requestRender();
  });
  $('#markName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#markAdd').click(); } });
  // otro vídeo: las marcas eran del anterior
  video.addEventListener('emptied', () => { if (marks.length) { marks.length = 0; renderMarks(); requestRender(); } });
  renderMarks();
}

export { poi, marks, markPoints, KINDS, drawHud, drawOnMini, online, parseOsm, syncPoiUI };
// pruebas en localhost
if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) window.__poi = { poi, marks, drawHud, parseOsm, droneAt, activate, CACHE_KEY, overpass, online };
