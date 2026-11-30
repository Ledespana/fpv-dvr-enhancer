/* ==========================================================================
   Vista 3D del vuelo, estilo Tacview (beta)
   --------------------------------------------------------------------------
   Relieve real (Terrarium, AWS) con la ortofoto del minimapa encima, la ruta coloreada por velocidad,
   el dron y una cámara de persecución. Se dibuja en un lienzo propio (three.js, otro contexto WebGL)
   y entra en la composición como la cámara del piloto (recuadro o apilado), en la vista previa y al exportar.
   Todo depende solo del instante t (exportación determinista). El OSD no da la altura: el dron va a
   unos metros del suelo.
   ========================================================================== */
import { outputSize, state } from './estado.js';
import { flightAt, mapa, sampleF } from './mapa.js';
import { poi, KINDS, markPoints } from './poi.js';

const THREE_URL = new URL('./vendor/three.module.min.js', import.meta.url).href;   // incluido: funciona sin conexión
const OUT_W = 1280, OUT_H = 720, AGL = 8;
let T = null;                 // módulo three
let g3 = null;                // { renderer, scene, cam, drone, tubes, elev, ... }
let building = null;
let cam3dMode = 'chase';
/** Cámara de la vista 3D: 'chase' (persecución), 'high' (alta, 3/4) o 'top' (cenital). */
function setCam3D(m) { cam3dMode = m; }

const lng2x = (lng, z) => (lng + 180) / 360 * 2 ** z;
const lat2y = (lat, z) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z; };
const loadImg = src => new Promise(ok => {
  const im = new Image(), t = setTimeout(() => { im.src = ''; ok(null); }, 8000);
  im.crossOrigin = 'anonymous';
  im.onload = () => { clearTimeout(t); ok(im); }; im.onerror = () => { clearTimeout(t); ok(null); };
  im.src = src;
});

/** Suelo sin conexión: cuadrícula de 50 m (a 1/4 de la resolución de la ortofoto). */
function gridCanvas(tw, th, m) {
  const k = 4, c = document.createElement('canvas'); c.width = Math.max(2, Math.round(tw / k)); c.height = Math.max(2, Math.round(th / k));
  const g = c.getContext('2d'), step = 50 / m / k;
  g.fillStyle = '#3b4a3f'; g.fillRect(0, 0, c.width, c.height);
  g.strokeStyle = 'rgba(255,255,255,.22)'; g.lineWidth = 1.5; g.beginPath();
  for (let x = 0; x < c.width; x += step) { g.moveTo(x, 0); g.lineTo(x, c.height); }
  for (let y = 0; y < c.height; y += step) { g.moveTo(0, y); g.lineTo(c.width, y); }
  g.stroke();
  return c;
}

/** Prepara la escena (una vez por vídeo). */
async function init3D() {
  if (g3 && g3.res === mapa.res) return true;
  if (building) return building;
  building = (async () => {
    T = T || await import(THREE_URL);
    const elev = mapa.elev || (() => 0);   // relieve compartido con el minimapa (sin conexión: suelo plano)
    const m = mapa.mPerPx, f0 = mapa.flights[0], hx = f0.home[0], hy = f0.home[1], e0 = elev(hx, hy);
    const toW = (px, py, y) => new T.Vector3((px - hx) * m, y, (py - hy) * m);
    const canvas = document.createElement('canvas'); canvas.width = OUT_W; canvas.height = OUT_H;
    const renderer = new T.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1); renderer.setSize(OUT_W, OUT_H, false);
    const scene = new T.Scene();
    // cielo: cúpula con degradado (cenit azul → horizonte claro, del color de la niebla: el terreno lejano se funde
    // con el horizonte en vez de acabar en un borde)
    const HORIZON = 0xd4e4ef;
    scene.background = new T.Color(HORIZON); scene.fog = new T.Fog(HORIZON, 400, 2200);
    const sky = new T.Mesh(new T.SphereGeometry(5000, 32, 16), new T.ShaderMaterial({
      side: T.BackSide, depthWrite: false, fog: false,
      uniforms: { top: { value: new T.Color(0x3f7fc4) }, hor: { value: new T.Color(HORIZON) } },
      vertexShader: 'varying vec3 vp; void main() { vp = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'uniform vec3 top, hor; varying vec3 vp; void main() { float h = clamp(vp.y, 0.0, 1.0); gl_FragColor = vec4(mix(hor, top, pow(h, 0.55)), 1.0); }',
    }));
    sky.renderOrder = -10; sky.frustumCulled = false; scene.add(sky);
    // luz: el sol del noroeste, como el sombreado ya pintado en el relieve (antes venía del sureste y se anulaban)
    scene.add(new T.HemisphereLight(0xdfeeff, 0x4a5236, 0.95));
    const sun = new T.DirectionalLight(0xfff4e0, 1.6); sun.position.set(-320, 420, -300); scene.add(sun);
    const cam = new T.PerspectiveCamera(58, OUT_W / OUT_H, 0.5, 12000);
    // relieve con la ortofoto (la misma del minimapa)
    const tw = mapa.mosW, th = mapa.mosH, N = 320;   // malla más fina: la forma del monte se ve mejor de cerca
    const geo = new T.PlaneGeometry(1, 1, N, N), pos = geo.attributes.position, uv = geo.attributes.uv;
    let yMin = Infinity;
    for (let i = 0; i < pos.count; i++) {
      const u = uv.getX(i), v = 1 - uv.getY(i), px = u * tw, py = v * th, yy = elev(px, py) - e0 - 1.5;
      pos.setXYZ(i, (px - hx) * m, yy, (py - hy) * m); if (yy < yMin) yMin = yy;
    }
    geo.computeVertexNormals();
    const grid = gridCanvas(tw, th, m), tex = new T.CanvasTexture(mapa.tiles3d || mapa.tiles || grid);   // relieve en alta (ver loadTiles)
    tex.colorSpace = T.SRGBColorSpace; tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    scene.add(new T.Mesh(geo, new T.MeshLambertMaterial({ map: tex })));
    // suelo alrededor (hasta el horizonte), justo por debajo del punto más bajo del relieve (nunca lo tapa) y del color
    // medio del mapa: sin él, la zona del vuelo era una lámina flotando sobre el cielo
    const avg = (() => { const src = mapa.tiles || grid, c1 = document.createElement('canvas'); c1.width = c1.height = 1; const x1 = c1.getContext('2d'); x1.drawImage(src, 0, 0, 1, 1); const d1 = x1.getImageData(0, 0, 1, 1).data; return new T.Color(d1[0] / 255, d1[1] / 255, d1[2] / 255).convertSRGBToLinear(); })();
    const apron = new T.Mesh(new T.PlaneGeometry(24000, 24000), new T.MeshLambertMaterial({ color: avg }));
    apron.rotation.x = -Math.PI / 2; apron.position.set((tw / 2 - hx) * m, yMin - 3, (th / 2 - hy) * m);
    scene.add(apron);
    // ruta: altura del terreno suavizada + unos metros (el OSD no da la altura)
    const flights = mapa.flights.map(f => {
      const n = f.X.length, Y = new Float32Array(n);
      for (let i = 0; i < n; i++) Y[i] = elev(f.X[i], f.Y[i]) - e0;
      const k = 6, Ys = new Float32Array(n);
      for (let i = 0; i < n; i++) { let s = 0, w = 0; for (let q = -k; q <= k; q++) { const v = Y[i + q]; if (v === undefined) continue; const ww = Math.exp(-(q * q) / (2 * (k / 2) ** 2)); s += v * ww; w += ww; } Ys[i] = Math.max(s / w, Y[i] + 2) + AGL; }
      // altura del OSD (si se leyó y está activada): la del despegue + la ALT, nunca por debajo del terreno
      const useAlt = !!f.A && state.map.altOsd !== false, base = elev(f.home[0], f.home[1]) - e0;
      if (useAlt) for (let i = 0; i < n; i++) Ys[i] = Math.max(base + f.A[i], Y[i] + 2);
      const pts = []; for (let i = 0; i < n; i += 2) pts.push(toW(f.X[i], f.Y[i], Ys[i]));
      if (pts.length < 2) pts.push(pts[0].clone().add(new T.Vector3(0.1, 0, 0)));
      const curve = new T.CatmullRomCurve3(pts), segs = pts.length * 2, RS = 6, P = pts.length;
      // El tubo reparte sus segmentos por longitud de recorrido; las muestras van por tiempo. Para colorear hasta el
      // dron (y por la velocidad de cada punto) hay que pasar de una a otra: antes, al cambiar de velocidad, el tramo
      // coloreado se quedaba atrás del dron (o se adelantaba tras un tramo lento).
      const DIV = Math.max(256, P * 4), L = curve.getLengths(DIV), Ltot = L[DIV] || 1;
      const arcAt = j => {   // fracción de recorrido en el punto j de pts (j = muestra / 2)
        const x = Math.min(1, Math.max(0, j / Math.max(1, P - 1))) * DIV, k = Math.min(DIV - 1, Math.floor(x));
        return (L[k] + (L[k + 1] - L[k]) * (x - k)) / Ltot;
      };
      const dim = new T.Mesh(new T.TubeGeometry(curve, segs, 0.3, RS, false), new T.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35 }));
      const tg = new T.TubeGeometry(curve, segs, 0.65, RS, false), cols = new Float32Array(tg.attributes.position.count * 3), col = new T.Color();
      for (let s = 0; s <= segs; s++) {
        const j = curve.getUtoTmapping(s / segs) * (P - 1);   // punto de pts en ese tramo del tubo
        const v = f.V[Math.min(n - 1, Math.round(j * 2))];
        col.setHSL(0.62 - 0.62 * Math.min(1, v / mapa.vmax), 1, 0.55);
        for (let r = 0; r <= RS; r++) cols.set([col.r, col.g, col.b], (s * (RS + 1) + r) * 3);
      }
      tg.setAttribute('color', new T.BufferAttribute(cols, 3));
      const flown = new T.Mesh(tg, new T.MeshBasicMaterial({ vertexColors: true }));
      scene.add(dim, flown);
      // cortina hasta el suelo bajo el tramo volado (como en Tacview): se lee la altura de un vistazo
      const cv = new Float32Array((P - 1) * 18), cc = new Float32Array((P - 1) * 18);
      const gyAt = j => elev(f.X[Math.min(n - 1, j * 2)], f.Y[Math.min(n - 1, j * 2)]) - e0 - 1;
      for (let j = 0; j < P - 1; j++) {
        const a0 = pts[j], a1 = pts[j + 1], g0 = gyAt(j), g1 = gyAt(j + 1);
        cv.set([a0.x, a0.y, a0.z, a0.x, g0, a0.z, a1.x, a1.y, a1.z, a1.x, a1.y, a1.z, a0.x, g0, a0.z, a1.x, g1, a1.z], j * 18);
        col.setHSL(0.62 - 0.62 * Math.min(1, f.V[Math.min(n - 1, j * 2)] / mapa.vmax), 1, 0.55);
        for (let q = 0; q < 6; q++) cc.set([col.r, col.g, col.b], j * 18 + q * 3);
      }
      const cg = new T.BufferGeometry(); cg.setAttribute('position', new T.BufferAttribute(cv, 3)); cg.setAttribute('color', new T.BufferAttribute(cc, 3));
      const curtain = new T.Mesh(cg, new T.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.2, side: T.DoubleSide, depthWrite: false }));
      curtain.renderOrder = 5; scene.add(curtain);
      const home = new T.Mesh(new T.CylinderGeometry(2.5, 2.5, 0.6, 24), new T.MeshBasicMaterial({ color: 0x22dd66 }));
      home.position.copy(toW(f.home[0], f.home[1], elev(f.home[0], f.home[1]) - e0 + 0.3)); scene.add(home);
      return { f, Ys, flown, segs, RS, P, arcAt, useAlt, curve, cols, curtain };
    });
    // dron: flecha plana (como en el minimapa y en Tacview), siempre visible, con su línea al suelo
    const drone = new T.Group(), body = new T.Group(); drone.add(body);
    const shp = new T.Shape(); shp.moveTo(0, -2.2); shp.lineTo(1.0, 1.1); shp.lineTo(0, 0.5); shp.lineTo(-1.0, 1.1); shp.closePath();
    const arrowGeo = new T.ExtrudeGeometry(shp, { depth: 0.25, bevelEnabled: false }); arrowGeo.rotateX(Math.PI / 2);   // en el plano horizontal, punta hacia -z (adelante)
    const edge = new T.LineSegments(new T.EdgesGeometry(arrowGeo), new T.LineBasicMaterial({ color: 0x000000 }));
    body.add(new T.Mesh(arrowGeo, new T.MeshBasicMaterial({ color: 0xffb020 })), edge);
    drone.traverse(o => { if (o.material) { o.material.depthTest = false; o.material.depthWrite = false; } o.renderOrder = 20; });
    drone.scale.setScalar(5);   // exagerado, como en Tacview: que se vea a distancia
    scene.add(drone);
    const stemGeo = new T.BufferGeometry().setFromPoints([new T.Vector3(), new T.Vector3()]);
    const stem = new T.Line(stemGeo, new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 }));
    scene.add(stem);
    // punta del tramo volado: del final del tubo (avanza de segmento en segmento) hasta el dron, en cada fotograma
    const tip = new T.Mesh(new T.CylinderGeometry(0.65, 0.65, 1, 6, 1, true), new T.MeshBasicMaterial({ color: 0xffffff }));
    scene.add(tip);
    // sombra del dron en el suelo (con la línea, dice a qué altura va y sobre qué punto)
    // sombra suave: degradado radial (borde difuso, sin el disco negro de antes), algo alargada como el dron
    const shc = document.createElement('canvas'); shc.width = shc.height = 128;
    const shg = shc.getContext('2d'), grd = shg.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0, 'rgba(0,0,0,.55)'); grd.addColorStop(0.45, 'rgba(0,0,0,.28)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
    shg.fillStyle = grd; shg.fillRect(0, 0, 128, 128);
    const shadow = new T.Mesh(new T.PlaneGeometry(2, 2), new T.MeshBasicMaterial({ map: new T.CanvasTexture(shc), transparent: true, opacity: 0.6, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 }));
    shadow.renderOrder = 6; scene.add(shadow);
    const poiGroup = new T.Group(); scene.add(poiGroup);
    const out = document.createElement('canvas'); out.width = OUT_W; out.height = OUT_H;
    g3 = { shadow, poiGroup, poiKey: '', poiObjs: [], tw, th, grid, res: mapa.res, renderer, scene, cam, drone, body, stem, tip, flights, elev, e0, hx, hy, m, out, octx: out.getContext('2d'), tex };
    return true;
  })();
  try { return await building; } finally { building = null; }
}

/** Dibuja la vista 3D del instante t (s de vídeo). Devuelve el lienzo (OUT_W×OUT_H) o null. */
function render3DAt(t) {
  if (!g3 || g3.res !== mapa.res) return null;
  const f = flightAt(t); if (!f) return null;
  const F = g3.flights.find(q => q.f === f), { m, hx, hy } = g3;
  const aerial = !!mapa.tiles && state.map.bg !== false, want = aerial ? (mapa.tiles3d || mapa.tiles) : g3.grid;
  if (g3.tex.image !== want) {
    // relieve ↔ cuadrícula: si cambia el tamaño hay que rehacer la textura de la GPU (su tamaño es fijo); si no,
    // solo se actualizaba un trozo y se veía medio relieve, media cuadrícula
    const resized = !g3.tex.image || g3.tex.image.width !== want.width || g3.tex.image.height !== want.height;
    g3.tex.image = want;
    if (resized) g3.tex.dispose();
    g3.tex.needsUpdate = true;
  }
  const [px, py, u] = sampleF(f, t), n = f.X.length, i0 = Math.floor(u), i1 = Math.min(n - 1, i0 + 1), a = u - i0;
  const y = F.Ys[i0] + (F.Ys[i1] - F.Ys[i0]) * a, h = f.H[i0] + (f.H[i1] - f.H[i0]) * a, v = f.V[i0] + (f.V[i1] - f.V[i0]) * a;
  const ia = Math.max(0, i0 - 3), ib = Math.min(n - 1, i0 + 3), rate = (f.H[ib] - f.H[ia]) / (((ib - ia) * 0.2) || 1);
  const P = new T.Vector3((px - hx) * m, y, (py - hy) * m);
  g3.drone.position.copy(P);
  g3.drone.rotation.y = -h;
  g3.body.rotation.set(-Math.min(0.5, v / 3.6 * 0.03), 0, Math.max(-0.45, Math.min(0.45, -rate * v / 3.6 * 0.05)), 'YXZ');
  // línea al suelo
  const gy = g3.elev(px, py) - g3.e0;
  g3.stem.geometry.attributes.position.setXYZ(0, P.x, P.y, P.z); g3.stem.geometry.attributes.position.setXYZ(1, P.x, gy, P.z);
  g3.stem.geometry.attributes.position.needsUpdate = true;
  // cámara: persecución (detrás según el rumbo), alta (3/4 desde detrás) o cenital; en las tres el dron apunta hacia
  // arriba de la pantalla (gira con el rumbo, como en un juego de vuelo), que es lo que se entiende a la primera
  // persecución: rumbo suavizado (±1 s) para que la cámara no dé tirones en los giros; la flecha usa el real
  const hc = smoothHeading(f, u), fw = new T.Vector3(Math.sin(hc), 0, -Math.cos(hc)), mode = cam3dMode;
  let camP, look;
  if (mode === 'high') { camP = P.clone().addScaledVector(fw, -90).add(new T.Vector3(0, 70, 0)); look = P.clone().addScaledVector(fw, 70); }   // mirando más adelante: algo de horizonte
  else if (mode === 'top') { camP = P.clone().addScaledVector(fw, -0.01).add(new T.Vector3(0, 230, 0)); look = P.clone(); }
  else { camP = P.clone().addScaledVector(fw, -38).add(new T.Vector3(0, 16, 0)); look = P.clone().addScaledVector(fw, 45).add(new T.Vector3(0, 4, 0)); }   // más baja y mirando lejos: se ve el horizonte
  const ground = g3.elev(hx + camP.x / m, hy + camP.z / m) - g3.e0 + 3;
  if (camP.y < ground) camP.y = ground;
  g3.cam.up.set(0, 1, 0);
  if (mode === 'top') g3.cam.up.copy(fw);   // el rumbo hacia arriba
  g3.cam.position.copy(camP); g3.cam.lookAt(look);
  const camH = camP.y - (g3.elev(hx + camP.x / m, hy + camP.z / m) - g3.e0);
  g3.scene.fog.near = 300 + camH * 2; g3.scene.fog.far = 1900 + camH * 6;   // desde arriba se ve más lejos
  // sombra: bajo el dron, tumbada sobre la pendiente del terreno; más pequeña y tenue cuanto más alto
  const e1 = g3.elev(px + 2 / m, py) - g3.elev(px - 2 / m, py), e2 = g3.elev(px, py + 2 / m) - g3.elev(px, py - 2 / m);
  const nrm = new T.Vector3(-e1 / 4, 1, -e2 / 4).normalize(), hag = Math.max(0, P.y - gy);
  g3.shadow.position.set(P.x, gy + 0.15, P.z);
  g3.shadow.quaternion.setFromUnitVectors(new T.Vector3(0, 0, 1), nrm).multiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 0, 1), h));
  const ss = 4.5 + hag * 0.03; g3.shadow.scale.set(ss * 0.75, ss, 1);   // más alto: más grande y más difusa
  g3.shadow.material.opacity = Math.max(0.15, 0.6 - hag / 300);
  syncPoi3D(P);
  // tramo volado
  for (const q of g3.flights) {
    // hasta el dron, por recorrido (ver arcAt)
    const s = q === F ? Math.max(0, Math.round(q.arcAt(u / 2) * q.segs)) : (t > q.f.t1 ? q.segs : 0);
    q.flown.geometry.setDrawRange(0, s * q.RS * 6);
    q.curtain.geometry.setDrawRange(0, (q === F ? Math.floor(u / 2) : (t > q.f.t1 ? q.P - 1 : 0)) * 6);
    if (q === F) {   // y la punta, pegada al dron, con el color del final del tubo (sin escalón)
      const a0 = q.curve.getPointAt(s / q.segs), dv = P.clone().sub(a0), dl = dv.length();
      g3.tip.visible = dl > 0.02;
      if (g3.tip.visible) {
        g3.tip.position.copy(a0).add(P).multiplyScalar(0.5); g3.tip.scale.set(1, dl, 1);
        g3.tip.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), dv.divideScalar(dl));
        const c = s * (q.RS + 1) * 3; g3.tip.material.color.setRGB(q.cols[c], q.cols[c + 1], q.cols[c + 2]);
      }
    }
  }
  g3.renderer.render(g3.scene, g3.cam);
  // composición con datos
  const c = g3.octx, S = OUT_H / 720 * textScale();
  c.drawImage(g3.renderer.domElement, 0, 0);
  const dist = Math.hypot(px - f.home[0], py - f.home[1]) * m;
  const alt = F.useAlt ? f.A[i0] + (f.A[i1] - f.A[i0]) * a : null;   // ALT del OSD
  // datos seguidos, cada uno tras el anterior (con 4 cifras se montaban); arriba, sobre el cielo: abajo tapaban el dron
  c.font = `700 ${34 * S}px system-ui, sans-serif`; c.textBaseline = 'middle';
  if (state.map.data3d !== false) {
  const items = [[`${Math.round(v)} km/h`, '#fff'], [`⌂ ${Math.round(dist)} m`, '#22dd66']];
  if (alt != null) items.push([`▲ ${Math.round(alt)} m`, '#9fd3ff']);
  const gap = 22 * S, pad = 16 * S, ws = items.map(([t]) => c.measureText(t).width);
  c.fillStyle = 'rgba(10,12,16,.55)'; c.fillRect(24 * S, 24 * S, pad * 2 + ws.reduce((x, y) => x + y, 0) + gap * (items.length - 1), 68 * S);
  let x = 24 * S + pad;
  items.forEach(([t, col], k) => { c.fillStyle = col; c.fillText(t, x, 58 * S); x += ws[k] + gap; });
  }
  c.fillStyle = 'rgba(255,255,255,.75)'; c.font = `${15 * S}px system-ui, sans-serif`;
  if (mapa.elev) { c.textAlign = 'right'; c.fillText('Relieve: Mapzen / AWS Terrain Tiles', OUT_W - 24 * S, OUT_H - 20 * S); c.textAlign = 'left'; }
  return g3.out;
}

/* ---------- puntos de interés en 3D ---------- */
/** Etiqueta (icono + nombre, en inglés) en un lienzo → textura de un sprite de tamaño fijo en pantalla. */
function poiLabel(p) {
  const k = KINDS[p.kind] || KINDS.sight, c = document.createElement('canvas'), g = c.getContext('2d'), F = 'system-ui, -apple-system, "Segoe UI", sans-serif';
  const name = p.name.length > 24 ? p.name.slice(0, 23) + '…' : p.name;
  g.font = `650 30px ${F}`; const w = Math.ceil(g.measureText(name).width) + 74, h = 52;
  c.width = w; c.height = h + 18;
  g.fillStyle = 'rgba(12,14,18,.78)'; g.beginPath(); g.roundRect(1, 1, w - 2, h - 2, 12); g.fill();
  g.strokeStyle = k.color; g.lineWidth = 2; g.stroke();
  g.beginPath(); g.moveTo(w / 2 - 9, h - 1); g.lineTo(w / 2, h + 14); g.lineTo(w / 2 + 9, h - 1); g.closePath(); g.fillStyle = 'rgba(12,14,18,.78)'; g.fill();
  g.textBaseline = 'middle'; g.fillStyle = k.color; g.font = `700 30px ${F}`; g.fillText(k.icon, 14, h / 2 + 1);
  g.fillStyle = '#fff'; g.font = `650 30px ${F}`; g.fillText(name, 54, h / 2 + 1);
  const tex = new T.CanvasTexture(c); tex.colorSpace = T.SRGBColorSpace;
  return { tex, w: c.width, h: c.height };
}
/** Rehace los objetos 3D de los puntos si cambió la lista; en cada fotograma, solo los 8 más cercanos al dron. */
function syncPoi3D(P) {
  const G = g3.poiGroup, list = [...markPoints(), ...(poi.on ? poi.items : [])].filter(p => p.show && p.x >= 0 && p.y >= 0 && p.x <= g3.tw && p.y <= g3.th);
  const key = list.map(p => p.id + p.name).join('|');
  if (key !== g3.poiKey) {
    for (const o of g3.poiObjs) { o.lab.material.map.dispose(); o.lab.material.dispose(); }
    G.clear(); g3.poiObjs = []; g3.poiKey = key;
    const { m, hx, hy, e0 } = g3;
    for (const p of list) {
      const k = KINDS[p.kind] || KINDS.sight, gy = g3.elev(p.x, p.y) - e0, x = (p.x - hx) * m, z = (p.y - hy) * m, H = 28;
      const pole = new T.Mesh(new T.CylinderGeometry(0.35, 0.35, H, 6), new T.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.75 }));
      pole.position.set(x, gy + H / 2, z);
      const base = new T.Mesh(new T.CylinderGeometry(3, 3, 0.4, 20), new T.MeshBasicMaterial({ color: new T.Color(k.color) }));
      base.position.set(x, gy + 0.2, z);
      const L = poiLabel(p), lab = new T.Sprite(new T.SpriteMaterial({ map: L.tex, depthTest: false, depthWrite: false, sizeAttenuation: false, transparent: true }));
      lab.center.set(0.5, 0); lab.position.set(x, gy + H, z); lab.renderOrder = 30;
      const sh = 0.058; lab.scale.set(sh * L.w / L.h, sh, 1);   // ~4 % del alto de la vista, se vea cerca o lejos
      G.add(pole, base, lab);
      g3.poiObjs.push({ p, pole, base, lab, pos: new T.Vector3(x, gy, z) });
    }
  }
  const near = g3.poiObjs.map(o => [o, o.pos.distanceTo(P)]).sort((a, b) => a[1] - b[1]);
  near.forEach(([o, d], i) => {
    const on = i < 8 && d < 4000;
    o.pole.visible = o.base.visible = o.lab.visible = on;
    if (on) o.lab.material.opacity = Math.min(1, Math.max(0.35, 1.25 - d / 2500));
  });
}

/** Rumbo medio alrededor de la muestra u (fraccionaria): suma de vectores con peso gaussiano (σ ≈ 0,5 s a 5 muestras/s);
    solo depende de t (la exportación sigue siendo determinista). */
function smoothHeading(f, u, sig = 2.5) {
  const n = f.H.length, R = Math.ceil(sig * 2.5), i0 = Math.floor(u);
  let sx = 0, sy = 0;
  for (let i = i0 - R; i <= i0 + R + 1; i++) {
    const k = Math.min(n - 1, Math.max(0, i)), w = Math.exp(-((i - u) ** 2) / (2 * sig * sig));
    sx += Math.sin(f.H[k]) * w; sy += Math.cos(f.H[k]) * w;
  }
  return Math.atan2(sx, sy);
}
/** Tamaño de los datos (velocidad, distancia): en un recuadro pequeño se veían diminutos; se agrandan para que en la
    salida midan ~1,8 % de su altura (hasta 2,4×). Apilado: tal cual. */
function textScale() {
  if (state.b.layout === 'stack') return 1;
  const [oW, oH] = outputSize(), w = (state.b.size || 0.34) * oW;
  return Math.min(2.4, Math.max(1, 0.018 * oH / (34 * w / OUT_W)));
}

function dispose3D() { if (g3) { try { g3.renderer.dispose(); g3.renderer.forceContextLoss(); } catch (e) { /* nada */ } g3 = null; } }

export { init3D, render3DAt, dispose3D, setCam3D, OUT_W as VIEW3D_W, OUT_H as VIEW3D_H };
