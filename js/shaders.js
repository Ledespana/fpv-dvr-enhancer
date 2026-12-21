/* ==========================================================================
   Shaders GLSL (WebGL2) de la cadena de procesado
   ========================================================================== */
const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

/* 1. Vídeo RGB → YCbCr BT.601 rango completo. Croma centrada en 0. */
const FS_INPUT = HEAD + `
uniform sampler2D uVideo;
uniform vec4 uCrop;          // x, y, w, h normalizados en la textura del vídeo
uniform vec2 uSize;          // tamaño de trabajo en píxeles
uniform float uChromaShift;  // desfase horizontal de croma en píxeles
uniform sampler2D uShiftTex; // anti-temblor de campos: desplazamiento vertical (px) calculado en GPU
uniform int uUseShift;
uniform float uShiftScale;   // de px de la fuente (donde se mide) a px de trabajo
out vec4 o;
vec3 toYCC(vec3 c) {
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  return vec3(y, (c.b - y) / 1.772, (c.r - y) / 1.402);
}
void main() {
  float vshift = uUseShift == 1 ? texelFetch(uShiftTex, ivec2(0), 0).r * uShiftScale : 0.0;
  vec2 uv = uCrop.xy + (gl_FragCoord.xy + vec2(0.0, vshift)) / uSize * uCrop.zw;
  vec3 ycc = toYCC(texture(uVideo, uv).rgb);
  if (uChromaShift != 0.0) {
    vec2 uv2 = uv + vec2(uChromaShift / uSize.x * uCrop.z, 0.0);
    ycc.yz = toYCC(texture(uVideo, uv2).rgb).yz;
  }
  o = vec4(ycc, 1.0);
}`;

/* 1b. Anti-temblor de campos: perfil vertical del OSD. Para cada fila, luma media ponderada por la
   máscara del OSD. Comparándolo con el perfil medio del clip se obtiene, con precisión subpíxel,
   cuánto está desplazado este fotograma (el analógico alterna dos campos separados ~1 px). */
// Etapa 1: cada fragmento suma un tramo de 16 px de su fila (muchos hilos en paralelo)
const FS_PROFILE = HEAD + `
uniform sampler2D uVideo, uMask;
uniform vec4 uCrop;
uniform vec2 uSize;
out vec4 o;
void main() {
  float y = gl_FragCoord.y;
  int x0 = int(gl_FragCoord.x) * 16;
  float a = 0.0, ws = 0.0;
  for (int k = 0; k < 16; k++) {
    vec2 pp = vec2(float(x0 + k) + 0.5, y);
    if (pp.x > uSize.x) break;
    float m = texture(uMask, pp / uSize).r;
    if (m < 0.02) continue;
    vec3 c = texture(uVideo, uCrop.xy + pp / uSize * uCrop.zw).rgb;
    a += m * dot(c, vec3(0.299, 0.587, 0.114));
    ws += m;
  }
  o = vec4(a, ws, 0.0, 1.0);
}`;
// Etapa 2: suma de los tramos de cada fila → media ponderada
const FS_PROFILE2 = HEAD + `
uniform sampler2D uSrc;
uniform int uN;
out vec4 o;
void main() {
  int y = int(gl_FragCoord.y);
  float a = 0.0, ws = 0.0;
  for (int i = 0; i < uN; i++) { vec4 v = texelFetch(uSrc, ivec2(i, y), 0); a += v.x; ws += v.y; }
  o = vec4(ws > 0.0 ? a / ws : 0.0, ws, 0.0, 1.0);
}`;

// Etapa 3: correlación normalizada con el perfil medio del clip para 25 desplazamientos (−3…+3 px)
const FS_PCORR = HEAD + `
uniform sampler2D uCur, uRef;   // perfil actual (x = media, y = peso) y de referencia (x = media, y = válido)
uniform int uH;
out vec4 o;
float curAt(float yf) {
  float y0 = floor(yf), f = yf - y0;
  int a = int(y0);
  if (a < 0 || a + 1 >= uH) return -1.0;
  vec4 p0 = texelFetch(uCur, ivec2(0, a), 0), p1 = texelFetch(uCur, ivec2(0, a + 1), 0);
  if (p0.y < 0.5 || p1.y < 0.5) return -1.0;
  return mix(p0.x, p1.x, f);
}
void main() {
  float d = -3.0 + 0.25 * floor(gl_FragCoord.x);
  float n = 0.0, st = 0.0, sp = 0.0, stt = 0.0, spp = 0.0, stp = 0.0;
  for (int y = 4; y < uH - 4; y++) {
    vec4 r = texelFetch(uRef, ivec2(0, y), 0);
    if (r.y < 0.5) continue;
    float v = curAt(float(y) + d);
    if (v < 0.0) continue;
    n += 1.0; st += r.x; sp += v; stt += r.x * r.x; spp += v * v; stp += r.x * v;
  }
  float c = -1.0;
  if (n > 20.0) {
    float cov = stp - st * sp / n, vt = stt - st * st / n, vp = spp - sp * sp / n;
    c = cov / sqrt(max(vt * vp, 1e-12));
  }
  o = vec4(c, 0.0, 0.0, 1.0);
}`;
// Etapa 4: elige el máximo con refinado parabólico → desplazamiento (0 si no hay coincidencia clara)
const FS_PPICK = HEAD + `
uniform sampler2D uCorr;
out vec4 o;
void main() {
  float best = -2.0; int bi = 12;
  for (int i = 0; i < 25; i++) { float c = texelFetch(uCorr, ivec2(i, 0), 0).r; if (c > best) { best = c; bi = i; } }
  float d = -3.0 + 0.25 * float(bi);
  if (bi > 0 && bi < 24) {
    float cl = texelFetch(uCorr, ivec2(bi - 1, 0), 0).r, cr = texelFetch(uCorr, ivec2(bi + 1, 0), 0).r;
    float den = cl - 2.0 * best + cr;
    if (den < -1e-6) d += 0.25 * 0.5 * (cl - cr) / den;
  }
  o = vec4(best >= 0.6 ? clamp(d, -3.0, 3.0) : 0.0, best, 0.0, 1.0);
}`;

/* 2. Reducción 2× de la luma (canal R) con media 2×2. */
const FS_DOWN2 = HEAD + `
uniform sampler2D uSrc;
uniform ivec2 uSrcMax;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2;
  float s = texelFetch(uSrc, min(p, uSrcMax), 0).r
          + texelFetch(uSrc, min(p + ivec2(1, 0), uSrcMax), 0).r
          + texelFetch(uSrc, min(p + ivec2(0, 1), uSrcMax), 0).r
          + texelFetch(uSrc, min(p + ivec2(1, 1), uSrcMax), 0).r;
  o = vec4(s * 0.25, 0.0, 0.0, 1.0);
}`;

/* 3. Estimación de movimiento por bloques (un fragmento = un bloque).
   Vector v tal que cur(x) ≈ prev(x + v). Coste = SAD medio + penalización
   por alejarse del predictor (favorece campos suaves en zonas planas). */
const FS_ME = HEAD + `
uniform sampler2D uCur, uPrev;
uniform ivec2 uLvlMax;
uniform int uBlock, uMargin;
uniform sampler2D uParent;
uniform int uHasParent, uParentDiv, uParentNeighbors;
uniform ivec2 uParentMax;
uniform float uParentScale;
uniform sampler2D uTemporal;
uniform int uHasTemporal, uTempMul, uTempOff;
uniform ivec2 uTempMax;
uniform float uTempScale;
uniform int uSearch, uSubpixel;
uniform float uLambda;
uniform sampler2D uCost;     // costes precalculados por FS_ME_COST (nivel grueso)
out vec4 o;

ivec2 gBase;
int gN;
float cb[144];               // bloque actual precargado (evita releerlo en cada candidato)
float sad(ivec2 d) {
  float s = 0.0;
  ivec2 o0 = gBase - uMargin + d;
  for (int j = 0; j < gN; j++) {
    for (int i = 0; i < gN; i++) {
      s += abs(cb[j * gN + i] - texelFetch(uPrev, clamp(o0 + ivec2(i, j), ivec2(0), uLvlMax), 0).r);
    }
  }
  return s / float(gN * gN);
}
// Memoria de desplazamientos ya evaluados: los candidatos de bloques vecinos y del ajuste subpíxel
// se repiten mucho; así cada desplazamiento se compara una sola vez.
ivec2 mD[48];
float mS[48];
int mN = 0;
float sadM(ivec2 d) {
  for (int k = 0; k < 48; k++) { if (k >= mN) break; if (mD[k] == d) return mS[k]; }
  float v = sad(d);
  if (mN < 48) { mD[mN] = d; mS[mN] = v; mN++; }
  return v;
}

void main() {
  ivec2 b = ivec2(gl_FragCoord.xy);
  gBase = b * uBlock;
  gN = min(uBlock + 2 * uMargin, 12);
  for (int j = 0; j < gN; j++) for (int i = 0; i < gN; i++)
    cb[j * gN + i] = texelFetch(uCur, clamp(gBase - uMargin + ivec2(i, j), ivec2(0), uLvlMax), 0).r;
  vec2 anchor = vec2(0.0);
  float best = 1e9;
  ivec2 bestD = ivec2(0);

  if (uHasParent == 1) {
    ivec2 pb = b / uParentDiv;
    anchor = texelFetch(uParent, clamp(pb, ivec2(0), uParentMax), 0).xy * uParentScale;
    ivec2 offs[5] = ivec2[5](ivec2(0), ivec2(1, 0), ivec2(0, 1), ivec2(-1, 0), ivec2(0, -1));
    for (int k = 0; k < 5; k++) {
      if (k >= uParentNeighbors) break;
      vec2 v = texelFetch(uParent, clamp(pb + offs[k], ivec2(0), uParentMax), 0).xy * uParentScale;
      ivec2 c = ivec2(round(v));
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        ivec2 d = c + ivec2(dx, dy);
        float cost = sadM(d) + uLambda * length(vec2(d) - anchor);
        if (cost < best) { best = cost; bestD = d; }
      }
    }
  } else {
    int S = 2 * uSearch + 1;
    ivec2 c0 = b * S;
    for (int dy = 0; dy < S; dy++) for (int dx = 0; dx < S; dx++) {
      float cost = texelFetch(uCost, c0 + ivec2(dx, dy), 0).r;
      if (cost < best) { best = cost; bestD = ivec2(dx, dy) - uSearch; }
    }
  }

  if (uHasTemporal == 1) {
    ivec2 tb = b * uTempMul + uTempOff;
    vec2 tv = texelFetch(uTemporal, clamp(tb, ivec2(0), uTempMax), 0).xy * uTempScale;
    ivec2 c = ivec2(round(tv));
    for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
      ivec2 d = c + ivec2(dx, dy);
      float cost = sadM(d) + uLambda * length(vec2(d) - anchor);
      if (cost < best) { best = cost; bestD = d; }
    }
  }

  vec2 sub = vec2(0.0);
  if (uSubpixel == 1) {
    float c0 = sadM(bestD);
    float l = sadM(bestD + ivec2(-1, 0)), r = sadM(bestD + ivec2(1, 0));
    float u = sadM(bestD + ivec2(0, -1)), dn = sadM(bestD + ivec2(0, 1));
    float dxx = l - 2.0 * c0 + r, dyy = u - 2.0 * c0 + dn;
    if (dxx > 1e-6) sub.x = clamp(0.5 * (l - r) / dxx, -0.5, 0.5);
    if (dyy > 1e-6) sub.y = clamp(0.5 * (u - dn) / dyy, -0.5, 0.5);
  }
  // Confianza: cuánto mejor encaja el vector que "quieto" (≈0 en zonas lisas y en el OSD)
  float conf = uSubpixel == 1 ? max(sadM(ivec2(0)) - best, 0.0) : 1.0;
  o = vec4(vec2(bestD) + sub, best, conf);
}`;

/* 3b. Búsqueda completa paralela: un fragmento por (bloque, desplazamiento).
   Así el nivel grueso usa toda la GPU en vez de pocos hilos muy largos. */
const FS_ME_COST = HEAD + `
uniform sampler2D uCur, uPrev;
uniform ivec2 uLvlMax;
uniform int uBlock, uMargin, uR;
uniform float uLambda;
out vec4 o;
void main() {
  ivec2 f = ivec2(gl_FragCoord.xy);
  int S = 2 * uR + 1;
  ivec2 b = f / S;
  ivec2 d = f - b * S - uR;
  ivec2 base = b * uBlock;
  float s = 0.0;
  int lo = -uMargin, hi = uBlock + uMargin;
  for (int j = lo; j < hi; j++) for (int i = lo; i < hi; i++) {
    ivec2 p = base + ivec2(i, j);
    s += abs(texelFetch(uCur, clamp(p, ivec2(0), uLvlMax), 0).r - texelFetch(uPrev, clamp(p + d, ivec2(0), uLvlMax), 0).r);
  }
  float n = float(hi - lo);
  o = vec4(s / (n * n) + uLambda * length(vec2(d)), 0.0, 0.0, 1.0);
}`;

/* 4. Mediana vectorial 3×3: elimina vectores aislados erróneos. */
const FS_MVMED = HEAD + `
uniform sampler2D uMV;
uniform ivec2 uMax;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 v[9];
  int k = 0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    v[k] = texelFetch(uMV, clamp(p + ivec2(i, j), ivec2(0), uMax), 0).xy;
    k++;
  }
  float bestS = 1e9; vec2 bv = v[4];
  for (int a = 0; a < 9; a++) {
    float s = 0.0;
    for (int c = 0; c < 9; c++) s += length(v[a] - v[c]);
    if (s < bestS) { bestS = s; bv = v[a]; }
  }
  o = vec4(bv, texelFetch(uMV, p, 0).zw);
}`;

/* 4b. Ruido local (V2 anti-nieve): desviación respecto a las medianas de 5 vertical y
   horizontal (la nieve son rayas horizontales; la interferencia, verticales), recortada para
   que los impulsos no inflen la estimación. R = desviación, G = mediana vertical.
   Se reduce a 1/8 para el mapa de ruido. */
const FS_NOISE = HEAD + `
uniform sampler2D uSrc;
uniform ivec2 uMax;
out vec4 o;
float med5(float v[5]) {
  for (int i = 0; i < 4; i++) for (int j = 0; j < 4 - i; j++) {
    float a = min(v[j], v[j + 1]), b = max(v[j], v[j + 1]); v[j] = a; v[j + 1] = b;
  }
  return v[2];
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float v[5], h[5];
  for (int k = 0; k < 5; k++) {
    v[k] = texelFetch(uSrc, clamp(p + ivec2(0, k - 2), ivec2(0), uMax), 0).r;
    h[k] = texelFetch(uSrc, clamp(p + ivec2(k - 2, 0), ivec2(0), uMax), 0).r;
  }
  float y = texelFetch(uSrc, p, 0).r;
  float mv = med5(v), mh = med5(h);
  // La nieve forma rayas horizontales y la interferencia, rayas verticales: se miden ambas
  float dev = max(abs(y - mv), 0.8 * abs(y - mh));
  o = vec4(min(dev, 0.04), mv, 0.0, 1.0);
}`;

/* 4d. Reparación de franjas de interferencia. Por cada fila se cuenta qué parte de su ancho no
   encaja con la predicción compensada en movimiento (luma o color muy distintos). Una franja de
   recepción falla en casi toda la fila mientras el resto del fotograma encaja; un objeto que se
   mueve solo ocupa parte de la fila. Etapa 1: tramos de 16 px; etapa 2: suma por fila. */
const FS_ROWERR = HEAD + `
uniform sampler2D uCur, uAcc, uMV;
uniform vec2 uSize, uMVNorm;
uniform float uThrY, uThrC;
out vec4 o;
void main() {
  float y = gl_FragCoord.y;
  int x0 = int(gl_FragCoord.x) * 16;
  float bad = 0.0, cnt = 0.0;
  for (int k = 0; k < 16; k++) {
    vec2 p = vec2(float(x0 + k) + 0.5, y);
    if (p.x > uSize.x) break;
    vec4 c = texelFetch(uCur, ivec2(p), 0);
    vec2 mv = texture(uMV, p * uMVNorm).xy;
    vec4 pr = texture(uAcc, (p + mv) / uSize);
    if (abs(c.x - pr.x) > uThrY || length(c.yz - pr.yz) > uThrC) bad += 1.0;
    cnt += 1.0;
  }
  o = vec4(bad, cnt, 0.0, 1.0);
}`;
const FS_ROWSUM = HEAD + `
uniform sampler2D uSrc;
uniform int uN;
out vec4 o;
void main() {
  int y = int(gl_FragCoord.y);
  float b = 0.0, c = 0.0;
  for (int i = 0; i < uN; i++) { vec4 v = texelFetch(uSrc, ivec2(i, y), 0); b += v.x; c += v.y; }
  o = vec4(c > 0.0 ? b / c : 0.0, 0.0, 0.0, 1.0);
}`;
/* Peso de reparación por fila (0..1): fila mala si falla en ≥ 55 % de su ancho, bastante más que la
   media del fotograma y solo si el fotograma no está roto entero (eso lo tapa la exportación).
   Se ensancha ±3 filas para cubrir los bordes de la franja. */
const FS_ROWFLAG = HEAD + `
uniform sampler2D uRow, uRawRow;
uniform int uH;
uniform float uStrength;
out vec4 o;
float rowAt(int y) { return texelFetch(uRow, ivec2(0, clamp(y, 0, uH - 1)), 0).r; }
// Una fila que no encaja con la imagen anterior ya limpia, pero bastante mejor (menos de la mitad de fallos) con el
// fotograma ORIGINAL anterior (sin reparar), es escena de verdad: un giro brusco o un cambio rápido de exposición
// (p. ej. del cielo quemado al suelo), no interferencia (una franja rota no encaja con el original anterior, que
// estaba limpio o tenía otro ruido: ahí los dos fallos son parecidos). Rellenarla con la imagen anterior dejaba
// manchas de la escena anterior (cielo pegado, suelo deformado) tras los giros.
bool sceneRow(int y, float f) { return texelFetch(uRawRow, ivec2(0, clamp(y, 0, uH - 1)), 0).r < 0.5 * f; }
float raw(int y, float g) {
  float f = rowAt(y);
  float band = smoothstep(0.45, 0.7, f) * step(2.0 * g + 0.1, f);
  if (band > 0.0 && sceneRow(y, f)) band = 0.0;
  // Línea fina (1–4 filas) de trazos con huecos: falla mucho más que las filas de alrededor
  float around = max(max(rowAt(y - 6), rowAt(y + 6)), max(rowAt(y - 9), rowAt(y + 9)));
  float line = smoothstep(0.22, 0.4, f - around) * step(1.5 * g + 0.08, f);
  return max(band, line);
}
void main() {
  int y = int(gl_FragCoord.y);
  float g = 0.0;
  for (int i = 0; i < uH; i += 2) g += texelFetch(uRow, ivec2(0, i), 0).r;
  g /= float((uH + 1) / 2);
  float w = 0.0;
  if (g < 0.35) for (int d = -3; d <= 3; d++) w = max(w, raw(y + d, g) * (1.0 - 0.12 * float(abs(d))));
  o = vec4(w * uStrength, g, 0.0, 1.0);
}`;

/* 4e. Fotograma intermedio compensado en movimiento (para sustituir fotogramas rotos al exportar).
   v lleva del fotograma siguiente (cur) al anterior (prev). En el instante t un punto está en
   x + v·(1−t): se lee prev en p + v·t y cur en p − v·(1−t). Si ambas lecturas no se parecen
   (oclusión o vector malo) se usa la del fotograma más cercano en el tiempo. */
const FS_INTERP = HEAD + `
uniform sampler2D uPrev, uCur, uMV, uOsd;
uniform int uOsdOn;
uniform vec2 uSize, uMVNorm;
uniform float uT;
out vec4 o;
void main() {
  vec2 p = gl_FragCoord.xy;
  vec2 v = texture(uMV, p * uMVNorm).xy;
  // El OSD no se mueve con la escena: ahí no se desplaza (se toma el vecino más cercano en el tiempo)
  if (uOsdOn == 1) v *= 1.0 - smoothstep(0.05, 0.6, texture(uOsd, p / uSize).g);
  vec4 a = texture(uPrev, (p + v * uT) / uSize);
  vec4 b = texture(uCur, (p - v * (1.0 - uT)) / uSize);
  float d = length(a.rgb - b.rgb);
  float w = mix(uT, step(0.5, uT), smoothstep(0.12, 0.3, d));
  if (uOsdOn == 1) w = mix(w, step(0.5, uT), smoothstep(0.2, 0.6, texture(uOsd, p / uSize).r));
  o = mix(a, b, w);
}`;

/* Efecto filtro ND (modo Digital): desenfoque de movimiento como con una obturación más lenta. Cada píxel se
   promedia a lo largo de su vector de movimiento (el del filtro temporal, entre el fotograma anterior y este),
   centrado en el instante del fotograma. uShutter: fracción del intervalo entre fotogramas (0.5 = 180°, lo
   natural en cine). Las letras del OSD no se desenfocan ni se arrastran; la escena alrededor sí. */
const FS_MBLUR = HEAD + `
uniform sampler2D uS, uMV, uOsd;
uniform int uOsdOn;
uniform vec2 uSize, uMVNorm;
uniform float uShutter;
uniform vec4 uContent;   // zona con imagen (sin las bandas negras de las gafas), en px de trabajo
out vec4 o;
const vec3 LW = vec3(0.299, 0.587, 0.114);
float zone(vec2 q) { return uOsdOn == 1 ? texture(uOsd, q / uSize).g : 0.0; }
// Trazo de OSD: blanco y sin color
float whiteness(vec3 c) {
  float ch = max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b);
  return smoothstep(0.70, 0.85, dot(c, LW)) * (1.0 - smoothstep(0.08, 0.18, ch));
}
// Trazo: además, más claro que lo de alrededor (sobre nieve o roca clara la zona del OSD entera es blanca)
float strokeAt(vec2 q, vec3 c) {
  float r = max(2.0, uSize.y / 270.0);
  float m = min(min(dot(texture(uS, (q + vec2(r, 0.0)) / uSize).rgb, LW), dot(texture(uS, (q - vec2(r, 0.0)) / uSize).rgb, LW)),
                min(dot(texture(uS, (q + vec2(0.0, r)) / uSize).rgb, LW), dot(texture(uS, (q - vec2(0.0, r)) / uSize).rgb, LW)));
  return whiteness(c) * smoothstep(0.08, 0.22, dot(c, LW) - m);
}
// ¿OSD en q? Letras fijas de la máscara del clip o, dentro de la zona del OSD, trazo blanco en este fotograma
// (números que cambian, batería…: no están en la máscara, que solo recoge lo que no se mueve)
float osdAt(vec2 q, vec3 c) {
  if (uOsdOn != 1) return 0.0;
  vec4 m = texture(uOsd, q / uSize);
  float z = smoothstep(0.05, 0.3, m.g);
  return max(smoothstep(0.2, 0.55, m.r), z > 0.0 ? z * strokeAt(q, c) : 0.0);
}
// Dentro de la zona con imagen. Las bandas negras se delimitan al cargar (por columnas y filas), no píxel a píxel:
// junto al borde de la imagen la compresión deja «ruido» en el negro, y tomarlo por imagen dejaba el borde dentado.
float valid(vec2 q) {
  vec4 r = uContent + vec4(1.5, 1.5, -1.5, -1.5);
  return step(r.x, q.x) * step(r.y, q.y) * step(q.x, r.z) * step(q.y, r.w);
}
void main() {
  vec2 p = gl_FragCoord.xy;
  vec4 c0 = texelFetch(uS, ivec2(p), 0);
  if (valid(p) < 0.5) { o = c0; return; }   // banda negra (o su borde): nada que desenfocar
  // Protección del píxel: OSD (también su borde negro: oscuro junto a un trazo blanco)
  float zp = zone(p);
  float prot = osdAt(p, c0.rgb);
  if (zp > 0.05 && dot(c0.rgb, LW) < 0.3) {
    float nb = 0.0;
    for (int k = 0; k < 8; k++) {
      float a = float(k) * 0.7854;
      vec2 q = p + vec2(cos(a), sin(a)) * max(2.0, uSize.y / 400.0);
      nb = max(nb, whiteness(texture(uS, q / uSize).rgb));
    }
    prot = max(prot, smoothstep(0.05, 0.3, zp) * nb);
  }
  vec2 v = texture(uMV, p * uMVNorm).xy;
  // Junto al OSD el vector de movimiento no sirve (el OSD está quieto y frena los bloques que lo tocan): se toma
  // el movimiento de alrededor, fuera de la zona del OSD
  if (zp > 0.02) {
    vec2 sum = vec2(0.0); float nw = 0.0;
    for (int k = 0; k < 16; k++) {
      float a = float(k) * 0.39270;
      vec2 q = p + vec2(cos(a), sin(a)) * uSize.y * (k % 2 == 0 ? 0.045 : 0.09);
      float w = (1.0 - smoothstep(0.02, 0.2, zone(q))) * valid(q);
      sum += texture(uMV, q * uMVNorm).xy * w; nw += w;
    }
    if (nw > 0.5) v = mix(v, sum / nw, smoothstep(0.02, 0.25, zp));
  }
  v *= uShutter;
  float len = length(v);
  if (len < 0.75 || prot > 0.99) { o = c0; return; }
  int n = int(clamp(ceil(len * 0.75), 3.0, 24.0));
  vec3 acc = vec3(0.0); float ws = 0.0;
  for (int k = 0; k < 24; k++) {
    if (k >= n) break;
    float s = (float(k) + 0.5) / float(n) - 0.5;
    vec2 q = p + v * s;
    vec3 c = texture(uS, q / uSize).rgb;
    float w = valid(q) * (1.0 - osdAt(q, c));   // ni el OSD ni las bandas negras se arrastran sobre la escena
    acc += c * w; ws += w;
  }
  vec3 blurred = ws > 0.05 ? acc / ws : c0.rgb;
  o = vec4(mix(blurred, c0.rgb, prot), c0.a);
}`;

/* Efecto brillo (Digital): las altas luces se desenfocan y se suman, como la luz que se difunde en un filtro «mist»
   o la halación de la película (CineStill: la luz atraviesa la emulsión, rebota en el dorso y vuelve roja).
   1) GLOW_PREP: altas luces a 1/4 de resolución, en luz lineal, sin el OSD (las letras blancas no deben brillar)
   ni las bandas negras. 2) GAUSS a dos escalas (halo corto A, largo B). 3) GLOW: se suman con el estilo elegido. */
const GLOW_OSD = `
const vec3 LW = vec3(0.299, 0.587, 0.114);
float whiteness(vec3 c) {
  float ch = max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b);
  return smoothstep(0.70, 0.85, dot(c, LW)) * (1.0 - smoothstep(0.08, 0.18, ch));
}
// Trazo de OSD: blanco, sin color y más claro que lo de alrededor. Sobre nieve o roca clara toda la zona del OSD es
// blanca y sin color, pero no es un trazo (antes quedaba un recuadro sin brillo / sin desenfoque alrededor de la cruz)
float strokeAt(vec2 q, vec3 c) {
  float r = max(2.0, uSize.y / 270.0);
  float m = min(min(dot(texture(uS, (q + vec2(r, 0.0)) / uSize).rgb, LW), dot(texture(uS, (q - vec2(r, 0.0)) / uSize).rgb, LW)),
                min(dot(texture(uS, (q + vec2(0.0, r)) / uSize).rgb, LW), dot(texture(uS, (q - vec2(0.0, r)) / uSize).rgb, LW)));
  return whiteness(c) * smoothstep(0.08, 0.22, dot(c, LW) - m);
}
// OSD en q: letras fijas de la máscara o, dentro de la zona del OSD, trazo blanco de este fotograma (como FS_MBLUR)
float osdAt(vec2 q, vec3 c) {
  if (uOsdOn != 1) return 0.0;
  vec4 m = texture(uOsd, q / uSize);
  float z = smoothstep(0.05, 0.3, m.g);
  return max(smoothstep(0.2, 0.55, m.r), z > 0.0 ? z * strokeAt(q, c) : 0.0);
}
float inside(vec2 q, float m) {
  vec4 r = uContent + vec4(m, m, -m, -m);
  return step(r.x, q.x) * step(r.y, q.y) * step(q.x, r.z) * step(q.y, r.w);
}`;
const FS_GLOW_PREP = HEAD + `
uniform sampler2D uS, uOsd;
uniform int uOsdOn;
uniform vec2 uSize;      // tamaño de S (px de trabajo)
uniform vec4 uContent;   // zona con imagen, en px de trabajo
uniform float uThr;      // umbral de luminancia de las luces que brillan
out vec4 o;
${GLOW_OSD}
void main() {
  vec2 base = floor(gl_FragCoord.xy) * 4.0;
  // rgb: luces; a: parte con imagen válida (sin bandas negras ni OSD). Al desenfocar se divide por a
  // (convolución normalizada): el borde de la imagen y las letras del OSD no cuentan como zonas oscuras.
  vec4 acc = vec4(0.0);
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    vec2 q = base + vec2(float(i), float(j)) * 2.0 + 1.0;   // media de 2×2 con una muestra bilineal
    vec3 c = texture(uS, q / uSize).rgb;
    float v = inside(q, 0.0) * (1.0 - osdAt(q, c));
    acc += vec4(pow(c, vec3(2.2)) * smoothstep(uThr, 1.0, dot(c, LW)) * v, v);
  }
  o = acc * 0.25;
}`;
const FS_GLOW = HEAD + `
uniform sampler2D uS, uA, uB, uOsd;
uniform int uOsdOn, uType;   // 0 = mist, 1 = halación
uniform vec2 uSize;
uniform vec4 uContent;
uniform float uAmt, uThr;
out vec4 o;
${GLOW_OSD}
void main() {
  vec2 p = gl_FragCoord.xy;
  vec4 c0 = texelFetch(uS, ivec2(p), 0);
  if (inside(p, 1.5) < 0.5) { o = c0; return; }   // las bandas negras siguen negras
  vec2 uv = p / uSize;
  vec4 A = texture(uA, uv), B = texture(uB, uv);
  vec3 a = A.rgb / max(A.a, 0.05), b = B.rgb / max(B.a, 0.05);
  vec3 lin = pow(c0.rgb, vec3(2.2));
  float prot = osdAt(p, c0.rgb);
  // Luces de este píxel (lo mismo que GLOW_PREP, a resolución completa)
  vec3 h0 = lin * smoothstep(uThr, 1.0, dot(c0.rgb, LW)) * (1.0 - prot);
  if (uType == 0) {
    // Mist: la luz que dispersa el filtro sale de las luces y cae alrededor (se conserva: un cielo claro y uniforme
    // queda igual y el brillo aparece en los bordes y en las luces pequeñas), con un velo que baja el contraste
    vec3 g = 0.5 * a + 0.5 * b;
    lin = max(lin + (g - h0) * (0.55 * uAmt) + g * (0.5 * uAmt), 0.0);
    lin = lin * (1.0 - 0.10 * uAmt) + 0.012 * uAmt;
  } else {
    // Halación: halo rojo-anaranjado alrededor de las luces fuertes (no encima: ahí la película ya está saturada)
    vec3 ha = max(a - 0.9 * h0, 0.0), hb = max(b - 0.9 * h0, 0.0);
    lin += (hb * vec3(1.0, 0.28, 0.08) * 2.6 + ha * vec3(1.0, 0.50, 0.30) * 0.5) * uAmt;
  }
  // Las luces se saturan suave (sin recorte duro al sumar el brillo)
  vec3 k = max(lin - 0.8, 0.0);
  lin = min(lin, vec3(0.8)) + 0.2 * (1.0 - exp(-k / 0.2));
  o = vec4(mix(pow(lin, vec3(1.0 / 2.2)), c0.rgb, prot), c0.a);   // el OSD sigue nítido
}`;

/* Hyperlapse: media de los fotogramas de un intervalo (exposición larga). uW = peso del nuevo (1/n). */
const FS_ACCUM = HEAD + `
uniform sampler2D uAcc, uS;
uniform float uW;
out vec4 o;
void main() { ivec2 p = ivec2(gl_FragCoord.xy); o = mix(texelFetch(uAcc, p, 0), texelFetch(uS, p, 0), uW); }`;

/* Reparación por franjas: la versión interpolada solo en las franjas rotas (6 franjas horizontales,
   0 = arriba, como en el análisis de señal), con borde suave; el fotograma real en lo demás. */
const FS_BANDMIX = HEAD + `
uniform sampler2D uReal, uInterp, uOsd;
uniform int uOsdOn;
uniform vec2 uSize;
uniform vec3 uMaskA, uMaskB;   // franjas 0–2 y 3–5 (1 = rota)
uniform float uFeather;
out vec4 o;
void main() {
  vec2 p = gl_FragCoord.xy;
  float y = p.y, bh = uSize.y / 6.0, m = 0.0;
  for (int b = 0; b < 6; b++) {
    float mb = b < 3 ? uMaskA[b] : uMaskB[b - 3];
    if (mb < 0.5) continue;
    float d = max(0.0, max(float(b) * bh - y, y - float(b + 1) * bh));
    m = max(m, 1.0 - smoothstep(0.0, uFeather, d));
  }
  // El OSD es fijo: se toma siempre de los vecinos (el del fotograma roto puede traer confeti fino)
  if (uOsdOn == 1) m = max(m, smoothstep(0.2, 0.6, texture(uOsd, p / uSize).r));
  ivec2 ip = ivec2(p);
  o = mix(texelFetch(uReal, ip, 0), texelFetch(uInterp, ip, 0), m);
}`;

/* 5. Filtro temporal recursivo con compensación de movimiento.
   Dos hipótesis por píxel: historial desplazado según el vector (escena que se
   mueve) o historial en el mismo sitio (OSD quemado, que no se mueve). Se
   queda con la que mejor encaja con el fotograma actual. Si ninguna encaja
   (oclusión, cambio brusco) el píxel se rechaza y se reinicia su historial.
   La croma se promedia más que la luma: el arcoíris del analógico invierte su
   fase en cada fotograma, así que promediar lo cancela.
   Canal w = nº de fotogramas acumulados en ese píxel. */
const FS_TEMPORAL = HEAD + `
uniform sampler2D uCur, uAcc, uMV, uNoiseMap, uNoiseFull, uOsdM, uRowFlag;
uniform int uOsdMOn, uRepairOn;
uniform vec2 uSize;
uniform vec2 uMVNorm;
uniform float uSigma, uTk, uMinAY, uMinAC, uSnow, uCGlitch;
uniform float uDistrust;   // 0..1: fotograma justo después de una rotura (bloques de compresión heredados)
uniform int uReset;
out vec4 o;

vec4 catmullRom(sampler2D t, vec2 pos) {
  vec2 tp1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - tp1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t0 = (tp1 - 1.0) / uSize, t3 = (tp1 + 2.0) / uSize, t12 = (tp1 + w2 / w12) / uSize;
  vec4 r = vec4(0.0);
  r += texture(t, vec2(t0.x, t0.y)) * w0.x * w0.y;
  r += texture(t, vec2(t12.x, t0.y)) * w12.x * w0.y;
  r += texture(t, vec2(t3.x, t0.y)) * w3.x * w0.y;
  r += texture(t, vec2(t0.x, t12.y)) * w0.x * w12.y;
  r += texture(t, vec2(t12.x, t12.y)) * w12.x * w12.y;
  r += texture(t, vec2(t3.x, t12.y)) * w3.x * w12.y;
  r += texture(t, vec2(t0.x, t3.y)) * w0.x * w3.y;
  r += texture(t, vec2(t12.x, t3.y)) * w12.x * w3.y;
  r += texture(t, vec2(t3.x, t3.y)) * w3.x * w3.y;
  return r;
}

void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec2 p = gl_FragCoord.xy;
  vec4 cur = texelFetch(uCur, ip, 0);
  if (uReset == 1) { o = vec4(cur.xyz, 0.0); return; }
  ivec2 mx = ivec2(uSize) - 1;
  ivec2 e1 = ivec2(1, 0), e2 = ivec2(0, 1);

  float cy = (cur.x + texelFetch(uCur, clamp(ip + e1, ivec2(0), mx), 0).x + texelFetch(uCur, clamp(ip - e1, ivec2(0), mx), 0).x
            + texelFetch(uCur, clamp(ip + e2, ivec2(0), mx), 0).x + texelFetch(uCur, clamp(ip - e2, ivec2(0), mx), 0).x) * 0.2;

  // Hipótesis estática (OSD)
  vec4 z = texelFetch(uAcc, ip, 0);
  float zy = (z.x + texelFetch(uAcc, clamp(ip + e1, ivec2(0), mx), 0).x + texelFetch(uAcc, clamp(ip - e1, ivec2(0), mx), 0).x
            + texelFetch(uAcc, clamp(ip + e2, ivec2(0), mx), 0).x + texelFetch(uAcc, clamp(ip - e2, ivec2(0), mx), 0).x) * 0.2;
  float dZ = abs(cy - zy);

  // Hipótesis compensada en movimiento
  vec2 mv = texture(uMV, p * uMVNorm).xy;
  vec2 q = p + mv;
  bool inside = q.x >= 1.0 && q.y >= 1.0 && q.x <= uSize.x - 1.0 && q.y <= uSize.y - 1.0;
  vec2 inv = 1.0 / uSize;
  vec4 mb = texture(uAcc, q * inv);
  float my = (mb.x + texture(uAcc, (q + vec2(1, 0)) * inv).x + texture(uAcc, (q - vec2(1, 0)) * inv).x
            + texture(uAcc, (q + vec2(0, 1)) * inv).x + texture(uAcc, (q - vec2(0, 1)) * inv).x) * 0.2;
  float dM = inside ? abs(cy - my) : 1e3;

  float wM = inside ? smoothstep(-0.003, 0.003, dZ - dM) : 0.0;
  vec4 m = z;
  if (inside && wM > 0.0) { m = catmullRom(uAcc, q); m.w = mb.w; }
  vec4 cand = mix(z, m, wM);
  float d = mix(dZ, dM, wM);
  float n = max(cand.w, 0.0);

  // Ruido local: con nieve los umbrales suben y se promedia más (anti-nieve)
  float nz = texture(uNoiseMap, p / uSize).r;
  float sigL = max(uSigma, mix(uSigma, 1.2 * nz, uSnow));
  float kS = uSnow * smoothstep(0.015, 0.06, nz);
  float tLow = sigL * uTk, tHigh = tLow * 3.2 + 0.012;
  // Tras una rotura, el codificador de las gafas predijo este fotograma a partir del roto: trae escalones
  // de bloque pequeños. Se confía más en el historial (limpio) para que se promedien.
  tLow *= 1.0 + 2.5 * uDistrust; tHigh *= 1.0 + 2.5 * uDistrust;
  // Impulsos claros (lejos de su mediana vertical y de la predicción): se sustituyen
  bool speck = false;
  if (uSnow > 0.0) {
    float med = texelFetch(uNoiseFull, ip, 0).g;
    float thrI = max(0.05, 2.0 * sigL);
    if (abs(cur.x - med) > thrI && abs(cur.x - cand.x) > thrI) cur.x = mix(med, cand.x, 0.5);

    // Puntos de señal débil (2–5 px, un solo fotograma, en sitios distintos cada vez): la mediana vertical
    // cae dentro del propio punto y no los ve. Se compara con un anillo de 8 muestras a 4–5 px, fuera del punto.
    // Solo en zonas lisas (cielo, paredes) y si el historial coincide con el entorno: así un detalle real
    // pequeño que ya estaba en el historial no se toca, y la hierba o los bordes tampoco.
    if (n >= 1.0) {
      float s[8];
      s[0] = texelFetch(uCur, clamp(ip + ivec2(4, 0), ivec2(0), mx), 0).x;
      s[1] = texelFetch(uCur, clamp(ip - ivec2(4, 0), ivec2(0), mx), 0).x;
      // en vertical a 5 px: los puntos suelen ser rayitas de 2×4–6 px
      s[2] = texelFetch(uCur, clamp(ip + ivec2(0, 5), ivec2(0), mx), 0).x;
      s[3] = texelFetch(uCur, clamp(ip - ivec2(0, 5), ivec2(0), mx), 0).x;
      s[4] = texelFetch(uCur, clamp(ip + ivec2(3, 4), ivec2(0), mx), 0).x;
      s[5] = texelFetch(uCur, clamp(ip - ivec2(3, 4), ivec2(0), mx), 0).x;
      s[6] = texelFetch(uCur, clamp(ip + ivec2(3, -4), ivec2(0), mx), 0).x;
      s[7] = texelFetch(uCur, clamp(ip + ivec2(-3, 4), ivec2(0), mx), 0).x;
      for (int i = 0; i < 7; i++) for (int j = 0; j < 7 - i; j++) {
        float a = min(s[j], s[j + 1]), b = max(s[j], s[j + 1]); s[j] = a; s[j + 1] = b;
      }
      // rango sin las dos muestras extremas de cada lado: donde hay muchos puntos, el anillo cae sobre otros
      float ring = 0.5 * (s[3] + s[4]), spread = s[5] - s[2];
      // Contraste medido en hdz_0022 (cielo con nieve): la mayoría de los puntos son solo un 6–15 % más
      // oscuros que su entorno (el etalonado los marca después). Umbral fijo y bajo; la tolerancia del
      // historial sí crece con la nieve (el anillo, con ruido, se mueve más).
      float thrS = 0.045;
      float thrH = max(0.05, 1.5 * sigL);
      bool liso = spread < max(0.07, 3.0 * sigL);
      if (liso && abs(cur.x - ring) > thrS && abs(cur.x - cand.x) > thrS && abs(cand.x - ring) < thrH) {
        cur = vec4(cand.xyz, cur.w);
        speck = true;
      }
    }
  }
  // El punto se ha sustituido por el historial: no es movimiento (si no, se descartaría el historial limpio)
  if (speck) d = 0.0;

  float motion = smoothstep(tLow, tHigh, d);
  float motionC = smoothstep(tLow * 1.6, tHigh * 1.6, d);
  float base = 1.0 / (n + 1.0);
  float aY = mix(max(base, mix(uMinAY, uMinAY * 0.55, kS)), 1.0, motion);
  float aC = mix(max(base, mix(uMinAC, uMinAC * 0.5, kS)), 1.0, motionC);
  if (uDistrust > 0.0) {
    aY = mix(aY, min(aY, 0.12), uDistrust * (1.0 - motion));
    aC = mix(aC, min(aC, 0.10), uDistrust * (1.0 - motionC));
  }
  // Anti-destellos de color: si la luma coincide con la predicción (no hay movimiento) pero el color
  // salta mucho, es un fallo de la señal de color (fotogramas sueltos con tinte o bandas): se mantiene
  // el color del historial. Si el cambio fuera real y persistiera, se adopta poco a poco.
  if (uCGlitch > 0.0 && n >= 2.0) {
    float dC = length(cur.yz - cand.yz);
    float thrC = mix(0.12, 0.03, uCGlitch);
    float g = (1.0 - motion) * smoothstep(thrC, thrC * 2.0, dC);
    aC = mix(aC, min(aC, 0.06), g);
  }
  // OSD: ya es nítido; promediarlo deja fantasmas cuando cambian los dígitos
  if (uOsdMOn == 1) {
    float om = smoothstep(0.2, 0.7, texture(uOsdM, p / uSize).r);
    aY = mix(aY, 1.0, om); aC = mix(aC, max(aC, 0.5), om);
  }
  // Franja de interferencia: en esas filas se usa la predicción (imagen anterior alineada)
  if (uRepairOn == 1) {
    float rf = texelFetch(uRowFlag, ivec2(0, ip.y), 0).r;
    if (rf > 0.0) { aY = mix(aY, 0.0, rf); aC = mix(aC, 0.0, rf); motion *= 1.0 - rf; }
  }
  float nn = min((n + 1.0) * (1.0 - motion), 60.0);
  o = vec4(mix(cand.x, cur.x, aY), mix(cand.yz, cur.yz, aC), nn);
}`;

/* 6. Bilateral 5×5 de luma. Su fuerza baja donde el temporal ya promedió
   muchos fotogramas (el ruido residual es menor). */
const FS_BILATERAL = HEAD + `
uniform sampler2D uSrc, uNoiseMap;
uniform ivec2 uMax;
uniform vec2 uSize;
uniform float uSigR, uMinA, uSigma, uSnow;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = texelFetch(uSrc, p, 0);
  if (uSigR <= 0.0) { o = c; return; }
  float nEff = min(c.w + 1.0, (2.0 - uMinA) / uMinA);
  float nz = texture(uNoiseMap, gl_FragCoord.xy / uSize).r;
  float boost = mix(1.0, max(1.0, 1.2 * nz / uSigma), uSnow);
  float sr = max(uSigR * boost / sqrt(nEff), 1e-4);
  float kr = -0.5 / (sr * sr);
  float ws = 0.0, ys = 0.0, gs = 0.0, gw = 0.0;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    float y = texelFetch(uSrc, clamp(p + ivec2(i, j), ivec2(0), uMax), 0).x;
    float dd = y - c.x;
    float sw = exp(float(i * i + j * j) * (-0.5 / 2.25));
    float w = sw * exp(dd * dd * kr);
    ws += w; ys += w * y; gw += sw; gs += sw * y;
  }
  // En nieve la señal ya no es fiable: se suaviza también sin respetar bordes
  float kS = uSnow * smoothstep(0.02, 0.07, nz);
  o = vec4(mix(ys / ws, gs / gw, 0.6 * kS), c.yzw);
}`;

/* 7a. Guided filter: preparación a media resolución (I = luma centrada). */
const FS_GF_PREP = HEAD + `
uniform sampler2D uSrc;
uniform ivec2 uMax;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2;
  vec3 s = (texelFetch(uSrc, min(p, uMax), 0).xyz + texelFetch(uSrc, min(p + ivec2(1, 0), uMax), 0).xyz
          + texelFetch(uSrc, min(p + ivec2(0, 1), uMax), 0).xyz + texelFetch(uSrc, min(p + ivec2(1, 1), uMax), 0).xyz) * 0.25;
  float I = s.x - 0.5;
  o0 = vec4(I, s.y, s.z, I * I);
  o1 = vec4(I * s.y, I * s.z, 0.0, 0.0);
}`;

/* 7b. Media de caja separable sobre dos texturas a la vez (MRT). */
const FS_BOX = HEAD + `
uniform sampler2D uA, uB;
uniform ivec2 uDir, uMax;
uniform int uR;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 a = vec4(0.0), b = vec4(0.0);
  for (int k = -uR; k <= uR; k++) {
    ivec2 q = clamp(p + uDir * k, ivec2(0), uMax);
    a += texelFetch(uA, q, 0);
    b += texelFetch(uB, q, 0);
  }
  float n = float(2 * uR + 1);
  o0 = a / n; o1 = b / n;
}`;

/* 7c. Coeficientes lineales Cb = a·I + b (y Cr) + medias de croma. */
const FS_GF_COEF = HEAD + `
uniform sampler2D uA, uB;
uniform float uEps;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 a = texelFetch(uA, p, 0);
  vec4 b = texelFetch(uB, p, 0);
  float mI = a.x;
  float varI = max(a.w - mI * mI, 0.0);
  float aB = (b.x - mI * a.y) / (varI + uEps);
  float aR = (b.y - mI * a.z) / (varI + uEps);
  o0 = vec4(aB, a.y - aB * mI, aR, a.z - aR * mI);
  o1 = vec4(a.y, a.z, mI, varI);
}`;

/* 8. Desenfoque gaussiano separable genérico. */
const FS_GAUSS = HEAD + `
uniform sampler2D uSrc;
uniform ivec2 uDir, uMax;
uniform float uSigma;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int R = int(ceil(uSigma * 2.5));
  float k = -0.5 / (uSigma * uSigma);
  vec4 s = vec4(0.0); float ws = 0.0;
  for (int i = -R; i <= R; i++) {
    float w = exp(float(i * i) * k);
    s += texelFetch(uSrc, clamp(p + uDir * i, ivec2(0), uMax), 0) * w;
    ws += w;
  }
  o = s / ws;
}`;

/* Reducción 8× (media de 8×8 con 16 muestras bilineales) para el fondo. */
const FS_DOWN8 = HEAD + `
uniform sampler2D uSrc;
uniform vec2 uSrcSize;
out vec4 o;
void main() {
  vec2 base = floor(gl_FragCoord.xy) * 8.0;
  vec4 s = vec4(0.0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++)
    s += texture(uSrc, (base + vec2(float(i), float(j)) * 2.0 + 1.0) / uSrcSize);
  o = s / 16.0;
}`;

/* 9. Etalonado. Croma del guided filter + supresión de arcoíris (en zonas con
   mucha textura fina de luma el croma de alta frecuencia es casi siempre
   cross-color, no color real), niveles, claridad, gamma, contraste, color. */
const FS_GRADE = HEAD + `
uniform sampler2D uD, uA, uM, uClar, uNoiseMap;
uniform float uSnow;
uniform vec2 uSize;
uniform ivec2 uMax;
uniform int uGF;
uniform float uBlack, uWhite, uExposure, uGamma, uContrast, uSat, uVib, uTemp, uTint, uClarity, uRainbow, uLook;
uniform float uShadows, uHighlights;   // sombras / luces (-1..1), por zonas (luma desenfocada)
// LUT 3D de cámara (modo Digital: p. ej. D-Log M → Rec.709). uLutMix = 0: sin LUT.
uniform mediump sampler3D uLut;
uniform float uLutMix, uLutN;
out vec4 o;
void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec2 uv = gl_FragCoord.xy / uSize;
  vec4 d = texelFetch(uD, ip, 0);
  float Y = d.x;
  vec2 C = d.yz;
  if (uLutMix > 0.0) {
    vec3 c0 = clamp(vec3(Y + 1.402 * C.y, Y - 0.344136 * C.x - 0.714136 * C.y, Y + 1.772 * C.x), 0.0, 1.0);
    vec3 c1 = mix(c0, texture(uLut, c0 * ((uLutN - 1.0) / uLutN) + 0.5 / uLutN).rgb, uLutMix);
    Y = dot(c1, vec3(0.299, 0.587, 0.114));
    C = vec2((c1.b - Y) / 1.772, (c1.r - Y) / 1.402);
  }

  if (uGF == 1) {
    vec4 A = texture(uA, uv);
    vec4 M = texture(uM, uv);
    float I = Y - 0.5;
    C = vec2(A.x * I + A.y, A.z * I + A.w);
    float bs = 0.0;
    for (int j = -1; j <= 1; j++) for (int i = -2; i <= 2; i++)
      bs += texelFetch(uD, clamp(ip + ivec2(i, j), ivec2(0), uMax), 0).x;
    float hf = abs(Y - bs / 15.0);
    float k = uRainbow * smoothstep(0.008, 0.045, hf);
    C = mix(C, M.xy, k) * (1.0 - 0.3 * k);
  }
  // Anti-nieve: el color de la nieve es basura → croma muy suavizada y desaturada (nieve gris)
  if (uSnow > 0.0) {
    float kC = uSnow * smoothstep(0.02, 0.07, texture(uNoiseMap, uv).r);
    vec2 Cw = uGF == 1 ? texture(uM, uv).xy : C;
    C = mix(C, Cw * 0.55, kC);
  }

  // Niveles + claridad
  float range = max(uWhite - uBlack, 0.08);
  float y = (Y - uBlack) / range;
  float yb = (texture(uClar, uv).x - uBlack) / range;
  float yc0 = clamp(y, 0.0, 1.0);
  float kSn = uSnow * smoothstep(0.02, 0.07, texture(uNoiseMap, uv).r);
  y += uClarity * (1.0 - 0.8 * kSn) * 1.4 * (y - yb) * (1.0 - 0.7 * abs(2.0 * yc0 - 1.0));
  y *= exp2(uExposure);
  // Sombras / luces: ganancia por zonas según la luma desenfocada (mezclada con la del píxel para no dejar halos);
  // multiplica, así el negro sigue negro. Hasta +1,3 EV en las sombras y −0,8 EV en las luces. El color, con la
  // raíz de la ganancia (las sombras aclaradas no se quedan grises ni se dispara el ruido de color).
  float gEV = 0.0;
  if (uShadows != 0.0 || uHighlights != 0.0) {
    float zb = clamp(mix(y, yb * exp2(uExposure), 0.65), 0.0, 1.0);
    float ws = 1.0 - smoothstep(0.0, 0.55, zb), wh = smoothstep(0.45, 1.0, zb);
    gEV = uShadows * (uShadows > 0.0 ? 1.3 : 0.6) * ws * ws + uHighlights * (uHighlights < 0.0 ? 0.8 : 0.5) * wh * wh;
    y *= exp2(gEV);
  }
  y = pow(max(y, 0.0), 1.0 / uGamma);

  // Contraste (curva en S que conserva los extremos)
  float yc = clamp(y, 0.0, 1.0);
  float s = yc * yc * (3.0 - 2.0 * yc);
  y = uContrast >= 1.0 ? y + (s - yc) * (uContrast - 1.0) * 2.0 : 0.5 + (y - 0.5) * uContrast;
  // Hombro suave en altas luces
  if (y > 0.8) y = 0.8 + 0.2 * tanh((y - 0.8) / 0.2);
  y = max(y, 0.0);

  // Croma
  C *= uSat * sqrt(1.0 / range);
  if (gEV != 0.0) C *= exp2(0.5 * gEV);   // (exp2(0) en la GPU no siempre es 1 exacto)
  float sat = length(C);
  C *= 1.0 + uVib * (1.0 - smoothstep(0.0, 0.18, sat));
  C *= mix(0.35, 1.0, smoothstep(0.0, 0.15, y));   // ruido de croma en sombras

  vec3 rgb = vec3(y + 1.402 * C.y, y - 0.344136 * C.x - 0.714136 * C.y, y + 1.772 * C.x);

  // Temperatura / tinte conservando la luminancia
  vec3 lw = vec3(0.299, 0.587, 0.114);
  float l0 = dot(rgb, lw);
  rgb *= vec3(1.0 + 0.12 * uTemp + 0.04 * uTint, 1.0 - 0.09 * uTint, 1.0 - 0.12 * uTemp + 0.04 * uTint);
  rgb *= l0 / max(dot(rgb, lw), 1e-4);

  // Look analógico: negros ligeramente lavados y tono cálido en luces
  rgb = mix(rgb, rgb * vec3(0.95, 0.92, 0.86) + vec3(0.045, 0.035, 0.055), uLook);

  o = vec4(clamp(rgb, 0.0, 1.0), 1.0 - kSn);   // alpha = "limpieza" (reduce la nitidez en la nieve)
}`;

/* 10. Composición en el lienzo de salida. Lanczos-3 (con kernel ensanchado al
   reducir para evitar aliasing) + anti-ringing contra los 4 vecinos.
   La segunda cámara (piloto) se pinta tal cual, sin ningún procesado.
   Alpha: 1 = DVR procesado, 0.5 = lado "antes", 0.25 = cámara del piloto, 0 = fondo. */
const FS_COMPOSITE = HEAD + `
uniform sampler2D uS, uRaw, uBG, uBTex, uOsd;
uniform int uOsdOn;
uniform float uOsdSharp;     // 0..1: OSD nítido (sin color, blanco y negro puros, bordes afilados)
uniform int uOsdFull;        // 0 = media resolución (reproducción): solo quitar el color; 2 = fuente pequeña (AVI)
uniform vec2 uSrcSize, uOutSize;
uniform vec4 uCrop;
uniform vec2 uOff, uScale, uBgOff, uBgScale;
uniform int uBgMode;
uniform float uSplit;
uniform vec4 uABox;          // recuadro del DVR (x, y, w, h en px de salida)
uniform int uBOn, uBRot;
uniform vec4 uBBox;          // recuadro de la cámara del piloto
uniform vec2 uBOff, uBSize;
uniform float uBScale, uBRad, uBFeather;
uniform int uBAnalog;         // cámara del piloto con aspecto analógico (para que case con el DVR)
uniform float uBFrame;
uniform vec4 uLens;          // corrección de ojo de pez: (fuerza, focal en px de trabajo, zoom, activa)
uniform vec2 uLensC;         // su centro (el de la imagen sin bandas negras), en px de trabajo
out vec4 o;

/* Ojo de pez: el punto de salida (s, en px de trabajo antes de la lente) se trata como una proyección entre
   equidistante (fuerza 0, la del vídeo) y rectilínea (fuerza 1): tan(a·θ)/a = ρ, y se lee del vídeo en r = f·θ
   (lente equidistante, calibrada con la DJI O4). Con zoom para no estirar demasiado los bordes. */
vec2 lensMap(vec2 s) {
  if (uLens.w < 0.5) return s;
  vec2 c = uLensC, d = (s - c) / uLens.z;
  float dl = length(d);
  if (dl < 1e-4) return c;
  float rho = dl / uLens.y, a = uLens.x;
  float th = a > 1e-3 ? atan(a * rho) / a : rho;
  return c + d * (uLens.y * th / dl);
}

/* OSD de fuentes pequeñas (uOsdFull == 2): carrera continua desde c del mismo lado del umbral (trazo claro o
   borde oscuro), en horizontal (d = (1,0)) o vertical, hasta 6 px. */
float osdRun(ivec2 c, ivec2 d, ivec2 lim, float thr) {
  bool side = dot(texelFetch(uS, clamp(c, ivec2(0), lim), 0).rgb, vec3(0.299, 0.587, 0.114)) >= thr;
  float n = 1.0; bool a = true, b = true;
  for (int k = 1; k <= 6; k++) {
    if (a) { if ((dot(texelFetch(uS, clamp(c + d * k, ivec2(0), lim), 0).rgb, vec3(0.299, 0.587, 0.114)) >= thr) == side) n += 1.0; else a = false; }
    if (b) { if ((dot(texelFetch(uS, clamp(c - d * k, ivec2(0), lim), 0).rgb, vec3(0.299, 0.587, 0.114)) >= thr) == side) n += 1.0; else b = false; }
  }
  return n;
}
float rrect(vec2 p, vec4 box, float r) {
  vec2 q = abs(p - (box.xy + box.zw * 0.5)) - box.zw * 0.5 + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
vec2 rotUV(vec2 uv, int rot) {
  if (rot == 90) return vec2(uv.y, 1.0 - uv.x);
  if (rot == 180) return 1.0 - uv;
  if (rot == 270) return vec2(1.0 - uv.y, uv.x);
  return uv;
}

vec3 sampleB(vec2 q) {
  return texture(uBTex, rotUV(clamp((q - uBOff) / uBScale / uBSize, 0.0, 1.0), uBRot)).rgb;
}
float hashB(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
/* Aspecto analógico para la cámara digital: ~450 muestras de luma por línea, croma ~4 veces más borrosa y
   algo desplazada, un poco de mezcla vertical, color apagado, negros lavados y ruido animado. */
vec3 analogB(vec2 op) {
  vec2 img = uBSize * uBScale;                  // tamaño de la imagen del piloto en px de salida
  float lx = img.x / 450.0, cx = img.x / 110.0, vy = img.y / 480.0;
  const vec3 LW = vec3(0.299, 0.587, 0.114);
  float y = 0.0, wy = 0.0;
  for (int k = -3; k <= 3; k++) {
    float w = exp(-float(k * k) / 4.5);
    vec2 d = vec2(float(k) * lx * 0.5, 0.0);
    y += w * dot(sampleB(op + d) + sampleB(op + d + vec2(0.0, vy * 0.5)), LW) * 0.5; wy += w;
  }
  y /= wy;
  vec2 uv = vec2(0.0); float wc = 0.0;
  for (int k = -4; k <= 4; k++) {
    float w = exp(-float(k * k) / 8.0);
    vec3 c = sampleB(op + vec2(float(k) * cx * 0.35 + cx * 0.4, 0.0));
    float cy = dot(c, LW);
    uv += w * vec2(c.b - cy, c.r - cy); wc += w;
  }
  uv = uv / wc * 0.82;                           // color algo apagado
  vec3 rgb = vec3(y + uv.y, y - 0.194 * uv.x - 0.509 * uv.y, y + uv.x);
  rgb = mix(vec3(0.045), vec3(0.96), rgb);       // negros lavados y blancos sin quemar
  float n = hashB(vec3(floor(op / max(1.0, img.y / 540.0)), uBFrame)) + hashB(vec3(floor(op) + 7.0, uBFrame + 3.0)) - 1.0;
  return rgb + n * 0.035;
}

float lz(float x) {
  x = abs(x);
  if (x < 1e-5) return 1.0;
  if (x >= 3.0) return 0.0;
  float px = 3.14159265 * x;
  return 3.0 * sin(px) * sin(px / 3.0) / (px * px);
}

vec3 lanczos(vec2 s) {
  vec2 st = clamp(1.0 / uScale, vec2(1.0), vec2(2.0));
  vec2 R = 3.0 * st;
  vec2 c = s - 0.5;
  ivec2 i0 = ivec2(floor(c - R)) + 1, i1 = ivec2(floor(c + R));
  ivec2 mx = ivec2(uSrcSize) - 1;
  vec3 acc = vec3(0.0); float ws = 0.0;
  for (int y = i0.y; y <= i1.y; y++) {
    float wy = lz((float(y) - c.y) / st.y);
    if (wy == 0.0) continue;
    for (int x = i0.x; x <= i1.x; x++) {
      float w = lz((float(x) - c.x) / st.x) * wy;
      acc += texelFetch(uS, clamp(ivec2(x, y), ivec2(0), mx), 0).rgb * w;
      ws += w;
    }
  }
  vec3 r = acc / ws;
  ivec2 b = ivec2(floor(c));
  vec3 t00 = texelFetch(uS, clamp(b, ivec2(0), mx), 0).rgb;
  vec3 t10 = texelFetch(uS, clamp(b + ivec2(1, 0), ivec2(0), mx), 0).rgb;
  vec3 t01 = texelFetch(uS, clamp(b + ivec2(0, 1), ivec2(0), mx), 0).rgb;
  vec3 t11 = texelFetch(uS, clamp(b + ivec2(1, 1), ivec2(0), mx), 0).rgb;
  vec3 mn = min(min(t00, t10), min(t01, t11)), mxv = max(max(t00, t10), max(t01, t11));
  return mix(r, clamp(r, mn, mxv), 0.7);
}

void main() {
  vec2 op = gl_FragCoord.xy;
  // s0: el punto del vídeo sin la lente. Con la lente, la imagen se queda en su rectángulo (s0 dentro del vídeo): sin
  // esto, fuera de él (bandas de un formato más alto o más ancho) la lente traía vídeo con el borde curvado
  vec2 s0 = (op - uOff) / uScale, s = lensMap(s0);
  bool inBox = op.x >= uABox.x && op.y >= uABox.y && op.x <= uABox.x + uABox.z && op.y <= uABox.y + uABox.w;
  bool inside = inBox && s0.x >= 0.0 && s0.y >= 0.0 && s0.x <= uSrcSize.x && s0.y <= uSrcSize.y
    && s.x >= 0.0 && s.y >= 0.0 && s.x <= uSrcSize.x && s.y <= uSrcSize.y;
  vec3 col; float a = 0.0; float osdPx = 0.0;
  if (inside) {
    if (op.x < uSplit) {
      col = texture(uRaw, uCrop.xy + s / uSrcSize * uCrop.zw).rgb;
      a = 0.5;
    } else {
      col = lanczos(s);
      ivec2 sp = clamp(ivec2(s), ivec2(0), ivec2(uSrcSize) - 1);
      a = 0.76 + 0.24 * texelFetch(uS, sp, 0).a;
      // OSD nítido: el OSD analógico es siempre trazo blanco con borde negro. Donde lo hay (máscara del clip,
      // o texto que aparece ahora en la zona del OSD), se quita el color y una curva fuerte lo deja en blanco
      // y negro puros; aplicada tras el escalado, la curva afila el borde a la resolución de salida.
      if (uOsdOn == 1) {
        vec4 om = texture(uOsd, s / uSrcSize);
        float presence = max(smoothstep(0.15, 0.5, om.r), smoothstep(0.3, 0.7, om.g));
        if (presence > 0.0) {
          ivec2 lim = ivec2(uSrcSize) - 1;
          ivec2 c0 = ivec2(floor(s - 0.5));
          // tonos de alrededor (3×3 de la fuente): trazo = máximo, fondo/borde = mínimo
          float mxY = 0.0, mnY = 1.0;
          vec3 av = vec3(0.0);
          for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
            vec3 cc = texelFetch(uS, clamp(c0 + ivec2(i, j), ivec2(0), lim), 0).rgb;
            float yy = dot(cc, vec3(0.299, 0.587, 0.114));
            mxY = max(mxY, yy); mnY = min(mnY, yy); av += cc;
          }
          // Fuera de las celdas fijas del OSD (solo en la zona donde aparece texto que cambia), un brillo con color
          // uniforme alrededor es terreno (hierba o tierra al sol), no OSD: el arcoíris del OSD alterna tonos y se
          // anula al promediar. Sin esto, esos brillos salían como puntos blancos junto a las letras.
          av /= 9.0;
          float avChroma = length(av - vec3(dot(av, vec3(0.299, 0.587, 0.114))));
          float terrain = (1.0 - smoothstep(0.15, 0.5, om.r)) * smoothstep(0.16, 0.24, avChroma);
          // trazo fino: el claro no se extiende más de ~5 px en horizontal Y en vertical (una lámpara o el
          // cielo sí); así solo se tocan letras e iconos del OSD
          float hb = 0.0, vb = 0.0, thr = mix(mnY, mxY, 0.6);
          for (int k = -6; k <= 6; k++) {
            hb += step(thr, dot(texelFetch(uS, clamp(c0 + ivec2(k, 0), ivec2(0), lim), 0).rgb, vec3(0.299, 0.587, 0.114)));
            vb += step(thr, dot(texelFetch(uS, clamp(c0 + ivec2(0, k), ivec2(0), lim), 0).rgb, vec3(0.299, 0.587, 0.114)));
          }
          float thin = 1.0 - smoothstep(5.0, 8.0, min(hb, vb));
          // Fuentes pequeñas (AVI, perfil de la fuente): con fondo claro el recuento ve claro alrededor y no
          // reconocía el OSD (dígitos huecos y con color). La carrera continua se corta en el borde negro.
          if (uOsdFull == 2) thin = max(thin, 1.0 - smoothstep(5.0, 8.0, min(osdRun(c0, ivec2(1, 0), lim, thr), osdRun(c0, ivec2(0, 1), lim, thr))));
          float osdLike = presence * smoothstep(0.68, 0.82, mxY) * smoothstep(0.12, 0.25, mxY - mnY) * thin * (1.0 - terrain);
          osdPx = osdLike;   // el OSD nunca recibe la nitidez general (le crea halos), esté o no activado
          // Reproducción a media resolución: las letras quedan de 1–2 px y se deforman al escalar. Allí se usa el
          // fotograma original a resolución completa (sin color), que conserva su forma.
          if (uOsdFull == 0 && osdLike > 0.0) {
            vec3 raw = texture(uRaw, uCrop.xy + s / uSrcSize * uCrop.zw).rgb;
            col = mix(col, vec3(dot(raw, vec3(0.299, 0.587, 0.114))), smoothstep(0.0, 0.5, osdLike));
          }
          float w = osdLike * uOsdSharp;
          if (w > 0.0) {
            float y = dot(col, vec3(0.299, 0.587, 0.114));
            // 1) sin color (quita el arcoíris): completo
            col = mix(col, vec3(y), w);
            // 2) borde más definido SIN engordar: el pivote alto deja el trazo de su grosor original, y la
            //    transición suave evita que el borde salte de un fotograma a otro
            if (uOsdFull == 1) {
              float piv = mix(mnY, mxY, 0.68), hw = 0.22 * (mxY - mnY);
              float t = smoothstep(piv - hw, piv + hw, y);
              col = mix(col, vec3(mix(mnY, mxY, t)), 0.7 * w);
            } else if (uOsdFull == 2) {
              // fuentes pequeñas: blanco y negro más firmes (borde oscuro de verdad, trazo blanco, transición corta)
              float piv = mix(mnY, mxY, 0.6), hw = 0.12 * (mxY - mnY);
              float t = smoothstep(piv - hw, piv + hw, y);
              col = mix(vec3(dot(col, vec3(0.299, 0.587, 0.114))), vec3(mix(mnY * 0.45, max(mxY, 0.94), t)), min(1.0, 1.25 * w));
            }
          }
        }
      }
    }
  } else if (uBgMode == 1) {
    vec2 bs = (op - uBgOff) / uBgScale;
    col = texture(uBG, bs / uSrcSize).rgb;
    col = mix(vec3(dot(col, vec3(0.299, 0.587, 0.114))), col, 0.85) * 0.55;
  } else {
    col = vec3(0.0);
  }
  // OSD tratado: se marca para que el paso final no le aplique nitidez ni realce de bordes otra vez
  if (osdPx > 0.3) a = 0.70;
  if (uBOn == 1) {
    // Borde nítido (antialias de 1 px) o difuminado hacia dentro del recuadro
    float dd = rrect(op, uBBox, uBRad);
    float cov = uBFeather > 0.5 ? 1.0 - smoothstep(-uBFeather, 0.0, dd) : clamp(0.5 - dd, 0.0, 1.0);
    if (cov > 0.0) {
      vec3 bc = uBAnalog == 1 ? analogB(op) : sampleB(op);
      col = mix(col, bc, cov);
      if (cov > 0.5) a = 0.25;
    }
  }
  o = vec4(col, a);
}`;

/* 11. Nitidez tras el reescalado + efectos + logo + dither → canvas.
   El logo se dibuja al final: no le afecta ningún procesado. */
const FS_FINAL = HEAD + `
uniform sampler2D uO, uLogo, uOv, uMap;
uniform vec2 uOutSize;
uniform vec3 uMapC;      // minimapa: centro x, centro y, semilado de la textura (px de salida, origen arriba)
uniform sampler2D uProf, uSpd, uHud;
uniform int uHudOn;     // EXPERIMENTO: capa de puntos de interés (tamaño de salida)
uniform vec4 uSpdR;      // velocímetro: x, y, ancho, alto (px de salida)
uniform int uSpdOn;
uniform vec4 uProfR;     // perfil de altitud: x, y (esquina superior izquierda), ancho, alto (px de salida)
uniform int uProfOn;
uniform int uMapOn;
uniform float uSharp, uSharpSigma, uVignette, uGrain, uCA, uFrame, uSplit, uEdges;
uniform vec3 uLogoC;     // centro x, centro y, radio (px de salida, origen arriba)
uniform int uLogoOn, uLogoRing, uOvOn;
out vec4 o;
float hash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
void main() {
  vec2 fc = vec2(gl_FragCoord.x, uOutSize.y - gl_FragCoord.y);
  ivec2 ip = ivec2(fc);
  ivec2 mx = ivec2(uOutSize) - 1;
  vec4 c0 = texelFetch(uO, ip, 0);
  vec3 col = c0.rgb;
  vec3 lw = vec3(0.299, 0.587, 0.114);
  bool isB = abs(c0.a - 0.25) < 0.05;     // cámara del piloto: sin efectos
  bool after = fc.x >= uSplit && !isB;

  if (after) {
    if (uCA > 0.0) {
      vec2 dir = (fc - uOutSize * 0.5) / uOutSize.y;
      vec2 off = dir * uCA * 7.0 * (uOutSize.y / 1080.0);
      col.r = texture(uO, (fc + off) / uOutSize).r;
      col.b = texture(uO, (fc - off) / uOutSize).b;
    }
    if (uSharp > 0.0 && c0.a > 0.75) {
      int R = int(ceil(uSharpSigma * 2.0));
      float k = -0.5 / (uSharpSigma * uSharpSigma);
      float ws = 0.0, ys = 0.0, mn = 1e3, mxv = -1e3;
      for (int j = -R; j <= R; j++) for (int i = -R; i <= R; i++) {
        float y = dot(texelFetch(uO, clamp(ip + ivec2(i, j), ivec2(0), mx), 0).rgb, lw);
        float w = exp(float(i * i + j * j) * k);
        ws += w; ys += w * y;
        if (abs(i) <= 1 && abs(j) <= 1) { mn = min(mn, y); mxv = max(mxv, y); }
      }
      float y0 = dot(c0.rgb, lw);
      float det = y0 - ys / ws;
      // Bordes nítidos: más nitidez en bordes definidos (barandillas, edificios), menos en texturas y ruido.
      // Coherencia del gradiente (tensor de estructura) en un entorno de 5×5.
      float edgeK = 1.0;
      if (uEdges > 0.0) {
        float jxx = 0.0, jyy = 0.0, jxy = 0.0;
        for (int j = -2; j <= 2; j += 2) for (int i = -2; i <= 2; i += 2) {
          ivec2 q = ip + ivec2(i, j);
          float gx = dot(texelFetch(uO, clamp(q + ivec2(1, 0), ivec2(0), mx), 0).rgb - texelFetch(uO, clamp(q - ivec2(1, 0), ivec2(0), mx), 0).rgb, lw);
          float gy = dot(texelFetch(uO, clamp(q + ivec2(0, 1), ivec2(0), mx), 0).rgb - texelFetch(uO, clamp(q - ivec2(0, 1), ivec2(0), mx), 0).rgb, lw);
          jxx += gx * gx; jyy += gy * gy; jxy += gx * gy;
        }
        float tr = jxx + jyy, dt = sqrt(max((jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy, 0.0));
        float coh = tr > 1e-6 ? dt / tr : 0.0;                      // 1 = borde en una dirección
        float strong = smoothstep(0.004, 0.03, tr / 9.0);           // borde con contraste suficiente
        edgeK = mix(1.0 - 0.6 * uEdges, 1.0 + 2.0 * uEdges, coh * coh * strong);
      }
      det *= edgeK;
      det = sign(det) * max(abs(det) - 0.004, 0.0);
      float clean = clamp((c0.a - 0.76) / 0.24, 0.0, 1.0);
      float yn = clamp(y0 + uSharp * mix(0.2, 1.0, clean) * det, mn - 0.03, mxv + 0.03);
      col += yn - y0;
    }
    if (uVignette > 0.0) {
      vec2 q = fc / uOutSize - 0.5;
      q.x *= uOutSize.x / uOutSize.y;
      float r = length(q) / (0.5 * length(vec2(uOutSize.x / uOutSize.y, 1.0)));
      col *= 1.0 - uVignette * 0.7 * smoothstep(0.3, 1.1, r);
    }
    if (uGrain > 0.0) {
      float gs = max(1.0, uOutSize.y / 820.0);
      vec2 g = fc / gs;
      float n = hash(vec3(floor(g), uFrame)) + hash(vec3(floor(g) + 17.0, uFrame + 7.0)) - 1.0;
      float yl = clamp(dot(col, lw), 0.0, 1.0);
      col += n * uGrain * 0.11 * (0.35 + 0.65 * (1.0 - abs(2.0 * yl - 1.0)));
    }
  }
  col += (hash(vec3(fc, uFrame + 3.0)) - 0.5) / 255.0;
  col = clamp(col, 0.0, 1.0);

  if (uLogoOn == 1) {
    vec2 dv = fc - uLogoC.xy;
    float dist = length(dv);
    float r = uLogoC.z;
    float ring = uLogoRing == 1 ? max(1.5, r * 0.06) : 0.0;
    // sombra suave
    float sh = (1.0 - smoothstep(r + ring, r + ring + r * 0.25, length(dv - vec2(0.0, r * 0.06)))) * 0.35;
    col *= 1.0 - sh;
    if (ring > 0.0) col = mix(col, vec3(1.0), 1.0 - smoothstep(r + ring - 1.0, r + ring, dist));
    vec3 lc = texture(uLogo, dv / (2.0 * r) + 0.5).rgb;
    col = mix(col, lc, 1.0 - smoothstep(r - 1.0, r, dist));
  }
  // minimapa GPS (alfa premultiplicado)
  if (uMapOn == 1) {
    vec2 dm = fc - uMapC.xy;
    if (abs(dm.x) < uMapC.z && abs(dm.y) < uMapC.z) {
      vec4 m = texture(uMap, dm / (2.0 * uMapC.z) + 0.5);
      col = col * (1.0 - m.a) + m.rgb;
    }
  }
  // perfil de altitud (alfa premultiplicado)
  if (uProfOn == 1) {
    vec2 dp = fc - uProfR.xy;
    if (dp.x >= 0.0 && dp.y >= 0.0 && dp.x < uProfR.z && dp.y < uProfR.w) {
      vec4 m = texture(uProf, dp / uProfR.zw);
      col = col * (1.0 - m.a) + m.rgb;
    }
  }
  // velocímetro (alfa premultiplicado)
  if (uSpdOn == 1) {
    vec2 ds = fc - uSpdR.xy;
    if (ds.x >= 0.0 && ds.y >= 0.0 && ds.x < uSpdR.z && ds.y < uSpdR.w) {
      vec4 m = texture(uSpd, ds / uSpdR.zw);
      col = col * (1.0 - m.a) + m.rgb;
    }
  }
  // EXPERIMENTO: puntos de interés (alfa premultiplicado)
  if (uHudOn == 1) {
    vec4 hu = texture(uHud, fc / uOutSize);
    col = col * (1.0 - hu.a) + hu.rgb;
  }
  // capa de texto (alfa premultiplicado), encima de todo
  if (uOvOn == 1) {
    vec4 ov = texture(uOv, fc / uOutSize);
    col = col * (1.0 - ov.a) + ov.rgb;
  }
  o = vec4(col, 1.0);
}`;

export {
  FS_MBLUR, FS_GLOW_PREP, FS_GLOW, FS_ACCUM,
  VS, HEAD, FS_INPUT, FS_PROFILE, FS_PROFILE2, FS_PCORR, FS_PPICK, FS_DOWN2, FS_ME, FS_ME_COST, FS_MVMED, FS_NOISE, FS_ROWERR, FS_ROWSUM, FS_ROWFLAG, FS_INTERP, FS_TEMPORAL, FS_BILATERAL, FS_GF_PREP, FS_BOX, FS_GF_COEF, FS_GAUSS, FS_DOWN8, FS_GRADE, FS_COMPOSITE, FS_FINAL,
  FS_BANDMIX,
};
