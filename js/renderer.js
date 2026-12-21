import {
  FS_MBLUR, FS_GLOW_PREP, FS_GLOW, FS_ACCUM, FS_BANDMIX, VS, FS_INPUT, FS_PROFILE, FS_PROFILE2, FS_PCORR, FS_PPICK, FS_DOWN2, FS_ME, FS_ME_COST, FS_MVMED, FS_NOISE, FS_ROWERR, FS_ROWSUM, FS_ROWFLAG, FS_INTERP, FS_TEMPORAL, FS_BILATERAL, FS_GF_PREP, FS_BOX, FS_GF_COEF, FS_GAUSS, FS_DOWN8, FS_GRADE, FS_COMPOSITE, FS_FINAL,
} from './shaders.js';

/** El peso mínimo del fotograma nuevo en el filtro temporal se fijó a 60 fps. Con menos fps cada fotograma
    dura más: se ajusta para promediar el mismo TIEMPO (P.fpsK = 60 / fps; con 1 no cambia nada). */
function perTime(a, P) {
  const k = P.fpsK || 1;
  return k === 1 ? a : 1 - Math.pow(1 - a, k);
}

/* ==========================================================================
   FPV DVR Enhancer · cadena de procesado
   --------------------------------------------------------------------------
   Pipeline GPU (WebGL2). Por cada fotograma nuevo (etapa A):
     1. INPUT     vídeo RGB → YCbCr (recorte de barras, desfase de croma)
     2. DOWN2     pirámide de luma 1/2, 1/4, 1/8
     3. ME        estimación de movimiento jerárquica por bloques
                  (búsqueda completa en 1/8 + refinado en 1/4, 1/2 y 1/1 con subpíxel)
     4. MVMED     mediana vectorial 3×3 del campo de movimiento
     5. TEMPORAL  filtro recursivo con doble hipótesis: historial compensado
                  en movimiento (escena) o estático (OSD), con rechazo por umbral
   En cada render (etapa B; también al tocar un ajuste en pausa):
     6. BILATERAL denoise espacial de luma, adaptado a lo que ya limpió el temporal
     7. GF_*      fast guided filter de croma guiado por la luma (media resolución)
     8. GAUSS     desenfoque grande de luma para la claridad (contraste local)
     9. GRADE     anti-arcoíris, niveles, claridad, gamma, contraste, color → RGB
    10. COMPOSITE reencuadre + Lanczos-3 con anti-ringing + fondo desenfocado
    11. FINAL     nitidez (unsharp con coring y anti-halo) tras el reescalado,
                  aberración, viñeta, grano y dither → canvas
   ========================================================================== */

/* ==========================================================================
   Renderer WebGL2
   ========================================================================== */
class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: false, alpha: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('Tu navegador no soporta WebGL2.');
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Tu GPU no soporta render a texturas float (EXT_color_buffer_float).');
    gl.getExtension('OES_texture_float_linear');
    this.gl = gl;
    this.vao = gl.createVertexArray();
    this.p = {
      input: this._prog(FS_INPUT), profile: this._prog(FS_PROFILE), profile2: this._prog(FS_PROFILE2),
      pcorr: this._prog(FS_PCORR), ppick: this._prog(FS_PPICK),
      interp: this._prog(FS_INTERP), bandmix: this._prog(FS_BANDMIX), mblur: this._prog(FS_MBLUR), glowPrep: this._prog(FS_GLOW_PREP), glow: this._prog(FS_GLOW), accum: this._prog(FS_ACCUM), rowerr: this._prog(FS_ROWERR), rowsum: this._prog(FS_ROWSUM), rowflag: this._prog(FS_ROWFLAG), down2: this._prog(FS_DOWN2), me: this._prog(FS_ME), meCost: this._prog(FS_ME_COST), mvmed: this._prog(FS_MVMED),
      temporal: this._prog(FS_TEMPORAL), noise: this._prog(FS_NOISE), bilateral: this._prog(FS_BILATERAL), gfPrep: this._prog(FS_GF_PREP),
      box: this._prog(FS_BOX), gfCoef: this._prog(FS_GF_COEF), gauss: this._prog(FS_GAUSS), down8: this._prog(FS_DOWN8),
      grade: this._prog(FS_GRADE), composite: this._prog(FS_COMPOSITE), final: this._prog(FS_FINAL),
    };
    this.videoTex = this._tex(2, 2, 'rgba8', true);
    this.dummy = this._tex(1, 1, 'rgba8', false);
    this.W = 0; this.H = 0;
    this.cur = 0; this.hasPrev = false; this.hasPrevMV = false;
    this.black = 0.06; this.white = 0.94; this.statsReady = false; this.frameCount = 0;
    this.out = null;
  }

  /* ---------- utilidades GL ---------- */
  _shader(type, src) {
    const gl = this.gl, s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      throw new Error('Error compilando shader: ' + log);
    }
    return s;
  }
  _prog(fs) {
    const gl = this.gl, p = gl.createProgram();
    gl.attachShader(p, this._shader(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, this._shader(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Error enlazando shader: ' + gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      const name = info.name.replace(/\[0\]$/, '');
      u[name] = { loc: gl.getUniformLocation(p, info.name), type: info.type };
    }
    return { p, u };
  }
  _tex(w, h, fmt, linear) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    const F = { rgba8: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE], '16f': [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT], '32f': [gl.RGBA32F, gl.RGBA, gl.FLOAT] }[fmt];
    gl.texImage2D(gl.TEXTURE_2D, 0, F[0], w, h, 0, F[1], F[2], null);
    const f = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    t.w = w; t.h = h;
    this._all = this._all || [];
    this._all.push(t);
    return t;
  }
  /** Render target: n texturas del mismo tamaño enlazadas a un framebuffer. */
  _target(w, h, fmt, linear, n = 1) {
    const gl = this.gl;
    w = Math.max(1, w | 0); h = Math.max(1, h | 0);
    const texs = [];
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    for (let i = 0; i < n; i++) {
      const t = this._tex(w, h, fmt, linear);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      texs.push(t);
    }
    gl.drawBuffers(texs.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Framebuffer incompleto (' + fmt + ')');
    this._fbs = this._fbs || [];
    this._fbs.push(fb);
    return { fb, w, h, tex: texs[0], texs };
  }
  _run(prog, target, uniforms) {
    const gl = this.gl;
    gl.useProgram(prog.p);
    if (target) { gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb); gl.viewport(0, 0, target.w, target.h); }
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.canvas.width, this.canvas.height); }
    let unit = 0;
    for (const name in prog.u) {
      const u = prog.u[name];
      if (u.type === gl.SAMPLER_2D) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, uniforms[name] || this.dummy);
        gl.uniform1i(u.loc, unit++);
        continue;
      }
      if (u.type === gl.SAMPLER_3D) {   // LUT de color (modo Digital)
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_3D, uniforms[name] || this._dummy3());
        gl.uniform1i(u.loc, unit++);
        continue;
      }
      const v = uniforms[name];
      if (v === undefined) continue;
      switch (u.type) {
        case gl.FLOAT: gl.uniform1f(u.loc, v); break;
        case gl.FLOAT_VEC2: gl.uniform2f(u.loc, v[0], v[1]); break;
        case gl.FLOAT_VEC3: gl.uniform3f(u.loc, v[0], v[1], v[2]); break;
        case gl.FLOAT_VEC4: gl.uniform4f(u.loc, v[0], v[1], v[2], v[3]); break;
        case gl.INT: case gl.BOOL: gl.uniform1i(u.loc, v); break;
        case gl.INT_VEC2: gl.uniform2i(u.loc, v[0], v[1]); break;
      }
    }
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  _freeAll() {
    const gl = this.gl;
    // texturas propias (no dependen del tamaño de trabajo): se conservan. Faltaban el perfil y el velocímetro: al
    // cambiar de tamaño (p. ej. del DVR a la cámara 4K) se borraban y se dibujaba basura de la GPU en su recuadro
    const keep = [this.videoTex, this.dummy, this.logoTex, this.ovTex, this.bTex, this.osdStatic, this.osdProfTexObj, this.mapTex, this.profTex, this.spdTex, this.hudTex].filter(Boolean);
    (this._all || []).forEach(t => { if (!keep.includes(t)) gl.deleteTexture(t); });
    (this._fbs || []).forEach(f => gl.deleteFramebuffer(f));
    this._all = keep; this._fbs = [];
    this.out = null;
  }

  /* ---------- tamaño de trabajo ---------- */
  setSource(vw, vh, crop, scale = 1) {
    this.workScale = scale;
    const W = Math.max(16, Math.round(crop.w * scale / 2) * 2), H = Math.max(16, Math.round(crop.h * scale / 2) * 2);
    this.vw = vw; this.vh = vh;
    this.crop = [crop.x / vw, crop.y / vh, crop.w / vw, crop.h / vh];
    if (W === this.W && H === this.H) { this.reset(); return; }
    this._freeAll();
    this.W = W; this.H = H;
    const T = (w, h, f, l, n) => this._target(w, h, f, l, n);
    const w1 = W >> 1, h1 = H >> 1, w2 = w1 >> 1, h2 = h1 >> 1, w3 = w2 >> 1, h3 = h2 >> 1;
    this.lv = [[W, H], [w1, h1], [w2, h2], [w3, h3]];
    this.inputs = [T(W, H, '16f', true), T(W, H, '16f', true)];
    this.pyr = [0, 1].map(() => [T(w1, h1, '16f', true), T(w2, h2, '16f', true), T(w3, h3, '16f', true)]);
    this.g3 = [Math.ceil(w3 / 4), Math.ceil(h3 / 4)];
    this.g2 = [Math.ceil(w2 / 4), Math.ceil(h2 / 4)];
    this.g1 = [Math.ceil(w1 / 4), Math.ceil(h1 / 4)];
    this.g0 = [Math.ceil(W / 8), Math.ceil(H / 8)];
    this.meCostT = T(this.g3[0] * 15, this.g3[1] * 15, '32f', false);
    this.mv3 = T(...this.g3, '16f', false);
    this.mv2 = T(...this.g2, '16f', false);
    this.mv1 = T(...this.g1, '16f', false);
    this.mv0 = T(...this.g0, '16f', false);
    this.mvF = [T(...this.g0, '16f', true), T(...this.g0, '16f', true)];
    this.acc = [T(W, H, '16f', true), T(W, H, '16f', true)];
    this.noiseFull = T(W, H, '16f', false);
    // Anti-temblor de campos: se mide siempre a resolución completa de la fuente (a media resolución el
    // temblor de ~1 px queda por debajo de un píxel y no se puede medir bien)
    this.PW = Math.max(16, Math.round(crop.w / 2) * 2); this.PH = Math.max(16, Math.round(crop.h / 2) * 2);
    this.profA = T(Math.ceil(this.PW / 16), this.PH, '32f', false);
    this.profT = T(1, this.PH, '32f', false);
    this.pcorrT = T(25, 1, '32f', false);
    this.rowA = T(Math.ceil(W / 16), H, '32f', false);
    this.rowS = T(1, H, '32f', false);
    this.rowF = T(1, H, '32f', false);
    this.rowA2 = T(Math.ceil(W / 16), H, '32f', false);   // fallo por fila frente al fotograma original anterior
    this.rowS2 = T(1, H, '32f', false);
    this.shiftT = T(1, 1, '32f', false);
    this.nz = [T(w1, h1, '16f', false), T(w2, h2, '16f', false), T(w3, h3, '16f', true)];
    this.den = T(W, H, '16f', false);
    const hw = Math.max(1, W >> 1), hh = Math.max(1, H >> 1);
    this.gfHalf = [hw, hh];
    this.gfP = T(hw, hh, '32f', false, 2);
    this.gfT = T(hw, hh, '32f', false, 2);
    this.gfB = T(hw, hh, '32f', false, 2);
    this.gfC = T(hw, hh, '32f', false, 2);
    this.gfF = T(hw, hh, '16f', true, 2);
    this.clarT = T(w3, h3, '16f', false);
    this.clar = T(w3, h3, '16f', true);
    this.S = T(W, H, '16f', true);
    this.Sprev = T(W, H, '16f', true);
    this.Smid = T(W, H, '16f', true);
    // Fotogramas rotos procesados aparte (fuera del historial) y su mezcla por franjas
    this.Sg = [T(W, H, '16f', true), T(W, H, '16f', true), T(W, H, '16f', true)];
    this.Smix = T(W, H, '16f', true);
    this.Sblur = T(W, H, '16f', true);   // efecto filtro ND
    // efecto brillo (mist / halación): altas luces a 1/4 y sus dos desenfoques
    const gw = Math.max(1, W >> 2), gh = Math.max(1, H >> 2);
    this.glowD = T(gw, gh, '16f', false); this.glowT = T(gw, gh, '16f', false);
    this.glowA = T(gw, gh, '16f', true); this.glowB = T(gw, gh, '16f', true);
    this.Sglow = T(W, H, '16f', true);
    // hyperlapse: media de los fotogramas de cada intervalo (dos, alternos)
    this.Sacc = [T(W, H, '16f', true), T(W, H, '16f', true)]; this.accI = 0; this.accN = 0;
    this.sPrevValid = false;
    this.bgD = T(W >> 3, H >> 3, '16f', false);
    this.bgT = T(W >> 3, H >> 3, '16f', false);
    this.bg = T(W >> 3, H >> 3, '16f', true);
    this.statsBuf = new Float32Array(w3 * h3 * 4);
    this.reset();
  }
  reset() {
    this.hasPrev = false; this.hasPrevMV = false; this.statsReady = false; this.frameCount = 0;
    if (this.statsFence) { this.gl.deleteSync(this.statsFence); this.statsFence = null; }
  }

  upload(source) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  /* ---------- Etapa A: entrada, movimiento y temporal ---------- */
  /** distrust (0..1): fotograma justo después de una rotura; se apoya más en el historial.
      commit = false: se procesa en el búfer libre sin convertirse en historial (fotograma roto que solo se
      quiere conservar en parte); el siguiente fotograma vuelve a escribir en ese mismo búfer. */
  processFrame(P, reset, distrust = 0, commit = true) {
    if (!this.W) return;
    this.reconT = null;
    if (reset) this.reset();
    const c = this.cur, pv = 1 - c;
    const [W, H] = [this.W, this.H];
    // Anti-temblor de campos: se mide la posición vertical del OSD y se centra el fotograma.
    // Todo en GPU (sin leer a la CPU), para no frenar el pipeline.
    const debob = !!(P.debob && this.osdStatic && this.osdProfTex && this.osdProfH === this.PH);
    if (debob) {
      this._run(this.p.profile, this.profA, { uVideo: this.videoTex, uMask: this.osdStatic, uCrop: this.crop, uSize: [this.PW, this.PH] });
      this._run(this.p.profile2, this.profT, { uSrc: this.profA.tex, uN: this.profA.w });
      this._run(this.p.pcorr, this.pcorrT, { uCur: this.profT.tex, uRef: this.osdProfTex, uH: this.PH });
      this._run(this.p.ppick, this.shiftT, { uCorr: this.pcorrT.tex });
    }
    this._run(this.p.input, this.inputs[c], { uVideo: this.videoTex, uCrop: this.crop, uSize: [W, H], uChromaShift: P.chromaShift || 0, uShiftTex: this.shiftT.tex, uUseShift: debob ? 1 : 0, uShiftScale: H / this.PH });
    // Pirámide de luma
    let src = this.inputs[c], sw = W, sh = H;
    for (let l = 0; l < 3; l++) {
      this._run(this.p.down2, this.pyr[c][l], { uSrc: src.tex, uSrcMax: [sw - 1, sh - 1] });
      src = this.pyr[c][l]; sw = src.w; sh = src.h;
    }

    // Digital (DJI, Walksnail…): la imagen llega limpia. Sin estimación de movimiento, temporal, reparación ni mapa
    // de ruido: _computeS etalona directamente la entrada. Mucho más rápido que la cadena analógica.
    // «Sin cambios» (bypass) también: se muestra el vídeo original, el resultado de la limpieza no se usaría
    // Digital con «Reducir grano» (P.dn): sigue por la cadena temporal de abajo (con los ajustes de la señal a 0)
    // Analógico con «Reparar» apagado (P.noRepair): igual, con los niveles automáticos
    if ((P.digital && !(P.dn > 0)) || P.bypass || P.noRepair) {
      if (P.motion && this.hasPrev) this._motion(c, pv);   // cámara lenta: fotogramas intermedios
      if (!commit) { this.scratch = c; return; }
      this.scratch = null;
      if (P.autoLevels) this._updateStats(c);
      this.hasPrev = true; this.cur = pv; this.last = c; this.frameCount++;
      return;
    }

    const tStrength = Math.max(P.tnr, P.cnr * 0.85);
    const doTemporal = this.hasPrev && tStrength > 0.001;
    if (doTemporal) this._motion(c, pv);

    // Reparación de franjas de interferencia (necesita la predicción y los vectores de movimiento)
    const repair = doTemporal && P.repair > 0;
    if (repair) {
      const sig = Math.max(0.004, P.noise || 0.01), mvn = [1 / (8 * this.g0[0]), 1 / (8 * this.g0[1])];
      this._run(this.p.rowerr, this.rowA, { uCur: this.inputs[c].tex, uAcc: this.acc[pv].tex, uMV: this.mvF[c].tex, uSize: [W, H], uMVNorm: mvn, uThrY: Math.max(0.06, 4 * sig), uThrC: 0.06 });
      this._run(this.p.rowsum, this.rowS, { uSrc: this.rowA.tex, uN: this.rowA.w });
      // y frente al fotograma original anterior (sin reparar): distingue un giro brusco de una franja rota
      this._run(this.p.rowerr, this.rowA2, { uCur: this.inputs[c].tex, uAcc: this.inputs[pv].tex, uMV: this.mvF[c].tex, uSize: [W, H], uMVNorm: mvn, uThrY: Math.max(0.06, 4 * sig), uThrC: 0.06 });
      this._run(this.p.rowsum, this.rowS2, { uSrc: this.rowA2.tex, uN: this.rowA2.w });
      this._run(this.p.rowflag, this.rowF, { uRow: this.rowS.tex, uRawRow: this.rowS2.tex, uH: H, uStrength: P.repair });
    }
    // Mapa de ruido local (anti-nieve): desviación respecto a la mediana vertical, reducida a 1/8
    this._run(this.p.noise, this.noiseFull, { uSrc: this.inputs[c].tex, uMax: [W - 1, H - 1] });
    let ns = this.noiseFull, nw = W, nh = H;
    for (let l = 0; l < 3; l++) {
      this._run(this.p.down2, this.nz[l], { uSrc: ns.tex, uSrcMax: [nw - 1, nh - 1] });
      ns = this.nz[l]; nw = ns.w; nh = ns.h;
    }
    // Umbrales relativos al ruido medido en el clip y al ruido local
    const sigma = Math.max(0.004, P.noise || 0.01);
    this._run(this.p.temporal, this.acc[c], {
      uCur: this.inputs[c].tex, uAcc: this.acc[pv].tex, uMV: this.mvF[c].tex,
      uNoiseMap: this.nz[2].tex, uNoiseFull: this.noiseFull.tex, uSnow: P.snow || 0, uCGlitch: P.cglitch || 0, uDistrust: reset ? 0 : distrust,
      uOsdM: this.osdStatic || null, uOsdMOn: this.osdStatic ? 1 : 0,
      uRowFlag: this.rowF.tex, uRepairOn: repair ? 1 : 0,
      uSize: [W, H], uMVNorm: [1 / (8 * this.g0[0]), 1 / (8 * this.g0[1])],
      uSigma: sigma, uTk: 0.9 + 1.8 * P.tnr,
      uMinAY: perTime(1 - 0.8 * P.tnr, P), uMinAC: perTime(1 - 0.9 * tStrength, P),
      uReset: doTemporal ? 0 : 1,
    });

    if (!commit) { this.scratch = c; return; }
    this.scratch = null;
    this._updateStats(c);
    this.hasPrev = true;
    this.cur = pv;           // el siguiente fotograma escribe en el otro buffer
    this.last = c;           // índice del fotograma recién procesado
    this.frameCount++;
  }

  /** Estimación de movimiento entre el fotograma anterior (pv) y el actual (c) → this.mvF[c]. La usan el filtro
      temporal, la reparación de franjas y los fotogramas intermedios (fallos cortos y cámara lenta). */
  _motion(c, pv) {
    const [L0, L1, L2, L3] = this.lv;
    const lam = 0.0004;
    const tp = this.hasPrevMV ? 1 : 0;
    const tmpMax = [this.g0[0] - 1, this.g0[1] - 1];
    // Nivel 1/8: búsqueda completa ±7 (≈ ±56 px a resolución completa), en paralelo
    this._run(this.p.meCost, this.meCostT, {
      uCur: this.pyr[c][2].tex, uPrev: this.pyr[pv][2].tex, uLvlMax: [L3[0] - 1, L3[1] - 1], uBlock: 4, uMargin: 2, uR: 7, uLambda: lam,
    });
    this._run(this.p.me, this.mv3, {
      uCur: this.pyr[c][2].tex, uPrev: this.pyr[pv][2].tex, uLvlMax: [L3[0] - 1, L3[1] - 1], uBlock: 4, uMargin: 2,
      uHasParent: 0, uSearch: 7, uCost: this.meCostT.tex, uLambda: lam, uSubpixel: 0,
      uHasTemporal: 0, uTemporal: this.mvF[pv].tex, uTempMul: 4, uTempOff: 2, uTempMax: tmpMax, uTempScale: 1 / 8,
    });
    this._run(this.p.me, this.mv2, {
      uCur: this.pyr[c][1].tex, uPrev: this.pyr[pv][1].tex, uLvlMax: [L2[0] - 1, L2[1] - 1], uBlock: 4, uMargin: 2,
      uHasParent: 1, uParent: this.mv3.tex, uParentDiv: 2, uParentNeighbors: 3, uParentMax: [this.g3[0] - 1, this.g3[1] - 1], uParentScale: 2,
      uLambda: lam, uSubpixel: 0,
      uHasTemporal: tp, uTemporal: this.mvF[pv].tex, uTempMul: 2, uTempOff: 1, uTempMax: tmpMax, uTempScale: 1 / 4,
    });
    this._run(this.p.me, this.mv1, {
      uCur: this.pyr[c][0].tex, uPrev: this.pyr[pv][0].tex, uLvlMax: [L1[0] - 1, L1[1] - 1], uBlock: 4, uMargin: 1,
      uHasParent: 1, uParent: this.mv2.tex, uParentDiv: 2, uParentNeighbors: 3, uParentMax: [this.g2[0] - 1, this.g2[1] - 1], uParentScale: 2,
      uLambda: lam, uSubpixel: 0, uHasTemporal: 0,
    });
    this._run(this.p.me, this.mv0, {
      uCur: this.inputs[c].tex, uPrev: this.inputs[pv].tex, uLvlMax: [L0[0] - 1, L0[1] - 1], uBlock: 8, uMargin: 1,
      uHasParent: 1, uParent: this.mv1.tex, uParentDiv: 1, uParentNeighbors: 1, uParentMax: [this.g1[0] - 1, this.g1[1] - 1], uParentScale: 2,
      uLambda: lam, uSubpixel: 1, uHasTemporal: 0,
    });
    this._run(this.p.mvmed, this.mvF[c], { uMV: this.mv0.tex, uMax: [this.g0[0] - 1, this.g0[1] - 1] });
    this.hasPrevMV = true;
  }
  /** Histograma de luma (en 1/8 de resolución) para los niveles automáticos. */
  _updateStats(c) {
    const gl = this.gl, t = this.pyr[c][2];
    // Exportación (syncStats): lectura síncrona cada 4 fotogramas. La asíncrona llega con un retraso que
    // depende de la GPU, y dos exportaciones del mismo vídeo salían algo distintas (PSNR 38–51 dB).
    if (this.syncStats) {
      if (this.statsReady && this.frameCount % 4 !== 0) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.FLOAT, this.statsBuf);
      this._applyStats(t.w * t.h);
      return;
    }
    if (!this.statsReady) {
      // Primer fotograma: lectura síncrona para arrancar con niveles correctos
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.FLOAT, this.statsBuf);
      this._applyStats(t.w * t.h);
      return;
    }
    // Resto: lectura asíncrona con PBO + fence, sin bloquear la GPU
    if (this.statsFence) {
      const st = gl.clientWaitSync(this.statsFence, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(this.statsFence); this.statsFence = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.statsPbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.statsBuf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this._applyStats(t.w * t.h);
      return;
    }
    if (this.frameCount % 4 !== 0) return;
    if (!this.statsPbo) this.statsPbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.statsPbo);
    if (this.statsPboSize !== this.statsBuf.byteLength) { gl.bufferData(gl.PIXEL_PACK_BUFFER, this.statsBuf.byteLength, gl.STREAM_READ); this.statsPboSize = this.statsBuf.byteLength; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.FLOAT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.statsFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  }
  _applyStats(n) {
    const ys = new Float32Array(n);
    for (let i = 0; i < n; i++) ys[i] = this.statsBuf[i * 4];
    ys.sort();
    const pct = q => ys[Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))))];
    let b = pct(0.004), w = pct(0.997);
    b = Math.min(Math.max(b, 0), this.maxBlack ?? 0.15);
    w = Math.max(Math.min(w, 1), 0.6);
    if (w - b < 0.4) { const m = (w + b) / 2; b = m - 0.2; w = m + 0.2; }
    // Margen: negros a ~1.5 % y blancos sin quemar
    b = b - 0.01; w = w + 0.015;
    if (!this.statsReady) { this.black = b; this.white = w; this.statsReady = true; }
    else { const a = 0.18; this.black += (b - this.black) * a; this.white += (w - this.white) * a; }
  }

  /* ---------- Etapa B: limpieza espacial, color, composición ---------- */
  ensureOut(w, h) {
    if (this.out && this.out.w === w && this.out.h === h) return;
    if (this.out) { this.gl.deleteTexture(this.out.tex); this.gl.deleteFramebuffer(this.out.fb); }
    this.out = this._target(w, h, '16f', true);
  }

  /** Fotograma intermedio entre el último bueno guardado (Sprev) y el actual (S), en t ∈ (0,1),
      y su composición en el lienzo. Para sustituir fotogramas rotos al exportar. */
  /** Hyperlapse: suma la imagen etalonada del fotograma recién procesado a la media del intervalo (exposición larga:
      lo que se mueve deja estela y lo quieto, como el OSD, sigue nítido). */
  accumulate(P) {
    this._computeS(P, this.last, this.S);
    const n = this.accN, dst = this.Sacc[1 - this.accI];
    this._run(this.p.accum, dst, { uAcc: this.Sacc[this.accI].tex, uS: this.S.tex, uW: 1 / (n + 1) });
    this.accI = 1 - this.accI; this.accN = n + 1;
  }
  /** Dibuja la media acumulada y empieza otro intervalo. */
  renderAccum(P, L, opts = {}) { this.render(P, L, { ...opts, sTex: this.Sacc[this.accI] }); this.accN = 0; }

  renderInterp(P, L, t, opts = {}) {
    const [W, H] = [this.W, this.H];
    this._run(this.p.interp, this.Smid, { uPrev: this.Sprev.tex, uCur: this.S.tex, uMV: this.mvF[this.last].tex, uSize: [W, H],
      uMVNorm: [1 / (8 * this.g0[0]), 1 / (8 * this.g0[1])], uT: t, uOsd: this.osdStatic || null, uOsdOn: this.osdStatic ? 1 : 0 });
    let sTex = this.Smid;
    // Solo las franjas rotas: el resto, del fotograma real (procesado aparte con keepGlitch)
    if (opts.band && opts.band.mask && opts.band.mask !== 63 && this.Sg[opts.band.j]) {
      const m = [0, 1, 2, 3, 4, 5].map(b => (opts.band.mask >> b) & 1);
      this._run(this.p.bandmix, this.Smix, { uReal: this.Sg[opts.band.j].tex, uInterp: this.Smid.tex, uOsd: this.osdStatic || null, uOsdOn: this.osdStatic ? 1 : 0, uSize: [W, H], uMaskA: m.slice(0, 3), uMaskB: m.slice(3), uFeather: H / 12 });
      sTex = this.Smix;
    }
    this.render(P, L, { ...opts, sTex });
  }
  /** Guarda la imagen etalonada actual como "último fotograma bueno". */
  keepS() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.S.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.Sprev.fb);
    gl.blitFramebuffer(0, 0, this.W, this.H, 0, 0, this.W, this.H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    this.sPrevValid = true;
  }

  /** Etapa B hasta la imagen etalonada (denoise espacial, croma, claridad, color) del búfer c → target. */
  _computeS(P, c, target) {
    const [W, H] = [this.W, this.H];

    // Digital: se etalona la entrada tal cual (sin denoise espacial ni filtro de croma)
    const dig = !!((P.digital && !(P.dn > 0)) || P.bypass || P.noRepair);   // en «Sin cambios» solo se usa para el fondo desenfocado
    // Denoise espacial
    const sigma = Math.max(0.004, P.noise || 0.01);
    if (!dig) this._run(this.p.bilateral, this.den, {
      uSrc: this.acc[c].tex, uMax: [W - 1, H - 1], uSigR: P.snr > 0 ? sigma * (0.6 + 5 * P.snr) : 0, uMinA: Math.max(0.05, 1 - 0.8 * P.tnr),
      uNoiseMap: this.nz[2].tex, uSize: [W, H], uSigma: sigma, uSnow: P.snow || 0,
    });

    // Guided filter de croma (media resolución)
    const gf = !dig && P.cnr > 0.001 ? 1 : 0;
    if (gf) {
      const [hw, hh] = this.gfHalf, mx = [hw - 1, hh - 1];
      const rx = Math.round(2 + 5 * P.cnr), ry = Math.round(1 + 2 * P.cnr);
      const eps = 0.0002 + 0.004 * P.cnr * P.cnr;
      this._run(this.p.gfPrep, this.gfP, { uSrc: this.den.tex, uMax: [W - 1, H - 1] });
      this._run(this.p.box, this.gfT, { uA: this.gfP.texs[0], uB: this.gfP.texs[1], uDir: [1, 0], uMax: mx, uR: rx });
      this._run(this.p.box, this.gfB, { uA: this.gfT.texs[0], uB: this.gfT.texs[1], uDir: [0, 1], uMax: mx, uR: ry });
      this._run(this.p.gfCoef, this.gfC, { uA: this.gfB.texs[0], uB: this.gfB.texs[1], uEps: eps });
      this._run(this.p.box, this.gfT, { uA: this.gfC.texs[0], uB: this.gfC.texs[1], uDir: [1, 0], uMax: mx, uR: rx });
      this._run(this.p.box, this.gfF, { uA: this.gfT.texs[0], uB: this.gfT.texs[1], uDir: [0, 1], uMax: mx, uR: ry });
    }

    // Luma muy desenfocada para la claridad
    const l3 = this.pyr[c][2];
    this._run(this.p.gauss, this.clarT, { uSrc: l3.tex, uDir: [1, 0], uMax: [l3.w - 1, l3.h - 1], uSigma: 3 });
    this._run(this.p.gauss, this.clar, { uSrc: this.clarT.tex, uDir: [0, 1], uMax: [l3.w - 1, l3.h - 1], uSigma: 3 });

    const auto = P.autoLevels;
    const black = (auto ? this.black : 0.0) + P.blacks * 0.08;
    const white = auto ? this.white : 1.0;
    this._run(this.p.grade, target, {
      uD: dig ? this.inputs[c].tex : this.den.tex, uA: this.gfF.texs[0], uM: this.gfF.texs[1], uClar: this.clar.tex,
      uNoiseMap: this.nz[2].tex, uSnow: dig ? 0 : P.snow || 0,
      uLut: this.lutTex || null, uLutMix: P.digital && this.lutTex ? P.lut || 0 : 0, uLutN: this.lutN || 2,
      uSize: [W, H], uMax: [W - 1, H - 1], uGF: gf,
      uBlack: black, uWhite: white, uExposure: P.exposure, uGamma: P.gamma, uContrast: P.contrast,
      uSat: P.saturation, uVib: P.vibrance, uTemp: P.temperature, uTint: P.tint, uClarity: P.clarity,
      uRainbow: P.rainbow, uLook: P.look ? 1 : 0, uShadows: P.shadows || 0, uHighlights: P.highlights || 0,
    });

  }
  /** Guarda la imagen etalonada del fotograma roto procesado con commit = false (j: 0..2). */
  keepGlitch(P, j) {
    if (this.scratch == null || !this.Sg[j]) return false;
    this._computeS(P, this.scratch, this.Sg[j]);
    return true;
  }

  render(P, L, opts = {}) {
    if (!this.W || !this.hasPrev) return;
    // Fuente «Sin cambios»: el vídeo original en todo el lienzo (como el lado «Antes»), con formato, piloto, logo y texto
    if (P.bypass) opts = { ...opts, split: 1e9 };
    const c = this.last, [W, H] = [this.W, this.H];
    const oW = this.canvas.width, oH = this.canvas.height;
    this.ensureOut(oW, oH);
    let S = opts.sTex || this.S;
    // Fondo desenfocado (solo si hace falta)
    const bgMode = L.needBg && L.blurBg ? 1 : 0;
    // «Sin cambios»: la composición usa el vídeo original; la imagen etalonada solo hace falta para el fondo
    if (!opts.sTex && (!P.bypass || bgMode)) this._computeS(P, c, this.S);
    // Efecto filtro ND: desenfoque a lo largo del movimiento (hace falta el movimiento de este fotograma)
    if (P.nd > 0 && !P.bypass && this.hasPrevMV && this.mvF) {
      this._run(this.p.mblur, this.Sblur, { uS: S.tex, uMV: this.mvF[c].tex, uOsd: this.osdStatic || null, uOsdOn: this.osdStatic ? 1 : 0,
        uSize: [W, H], uMVNorm: [1 / (8 * this.g0[0]), 1 / (8 * this.g0[1])], uShutter: P.nd,
        uContent: P.content ? [P.content[0] * W, P.content[1] * H, P.content[2] * W, P.content[3] * H] : [0, 0, W, H] });
      S = this.Sblur;
    }
    // Efecto brillo (Digital): las altas luces desenfocadas a dos escalas y sumadas (mist: blanco y suave con velo;
    // halación: halo rojo-anaranjado). Tamaños relativos a la altura: igual en la vista previa y al exportar.
    if (P.glow > 0 && !P.bypass && this.glowD) {
      const g = this.glowD, m = [g.w - 1, g.h - 1], halo = P.glowType === 'halo';
      const osd = { uOsd: this.osdStatic || null, uOsdOn: this.osdStatic ? 1 : 0 };
      const cont = P.content ? [P.content[0] * W, P.content[1] * H, P.content[2] * W, P.content[3] * H] : [0, 0, W, H];
      this._run(this.p.glowPrep, g, { uS: S.tex, ...osd, uSize: [W, H], uContent: cont, uThr: halo ? 0.72 : 0.5 });
      const sA = Math.max(0.8, g.h * (halo ? 0.006 : 0.010)), sB = Math.max(2, g.h * (halo ? 0.020 : 0.045));
      this._run(this.p.gauss, this.glowT, { uSrc: g.tex, uDir: [1, 0], uMax: m, uSigma: sA });
      this._run(this.p.gauss, this.glowA, { uSrc: this.glowT.tex, uDir: [0, 1], uMax: m, uSigma: sA });
      this._run(this.p.gauss, this.glowT, { uSrc: g.tex, uDir: [1, 0], uMax: m, uSigma: sB });
      this._run(this.p.gauss, this.glowB, { uSrc: this.glowT.tex, uDir: [0, 1], uMax: m, uSigma: sB });
      this._run(this.p.glow, this.Sglow, { uS: S.tex, uA: this.glowA.tex, uB: this.glowB.tex, ...osd, uSize: [W, H],
        uContent: cont, uAmt: P.glow, uType: halo ? 1 : 0, uThr: halo ? 0.72 : 0.5 });
      S = this.Sglow;
    }
    if (bgMode) {
      this._run(this.p.down8, this.bgD, { uSrc: S.tex, uSrcSize: [W, H] });
      const m = [this.bgD.w - 1, this.bgD.h - 1];
      this._run(this.p.gauss, this.bgT, { uSrc: this.bgD.tex, uDir: [1, 0], uMax: m, uSigma: 4 });
      this._run(this.p.gauss, this.bg, { uSrc: this.bgT.tex, uDir: [0, 1], uMax: m, uSigma: 4 });
    }

    const split = opts.split || 0;
    // Corrección de ojo de pez (lensMap en FS_COMPOSITE): focal calibrada con la DJI O4 (500 px en 1440 de ancho), medida
    // sobre la imagen sin las bandas negras de las gafas (P.lensBox: la imagen 4:3 de un vídeo de 16:9 con OSD) y centrada
    // en ella: vale igual para cualquier cámara. Zoom mínimo para que las esquinas del recuadro del DVR no deformen
    // demasiado los bordes (a·θ ≤ 0,887: estiramiento radial ≤ 2,5×) ni lleguen al anillo oscuro de una lente que no
    // llega a las esquinas (si se midió, lensR). Nunca se aleja (zoom ≥ 1): así no sale del vídeo.
    let lensU = [0, 1, 1, 0], lensC = [W / 2, H / 2];
    if (P.lens > 0) {
      const lb = P.lensBox || [0, 0, 1, 1], x0 = lb[0] * W, y0 = lb[1] * H, x1 = lb[2] * W, y1 = lb[3] * H;
      const a = P.lens, f = 0.347 * (x1 - x0), box = L.aBox || [0, 0, oW, oH];
      lensC = [(x0 + x1) / 2, (y0 + y1) / 2];
      let Rc = 0;
      for (const [x, y] of [[box[0], box[1]], [box[0] + box[2], box[1]], [box[0], box[1] + box[3]], [box[0] + box[2], box[1] + box[3]]]) {
        const sx = Math.min(x1, Math.max(x0, (x - L.off[0]) / L.scale[0])), sy = Math.min(y1, Math.max(y0, (y - L.off[1]) / L.scale[1]));
        Rc = Math.max(Rc, Math.hypot(sx - lensC[0], sy - lensC[1]));
      }
      let th = P.lensR > 0 ? P.lensR * W / f : Infinity;
      if (a > 1e-3) th = Math.min(th, 0.887 / a);
      const rhoMax = a > 1e-3 ? Math.tan(a * th) / a : th;
      lensU = [a, f, Math.max(1, Rc / f / rhoMax), 1];
    }
    this._run(this.p.composite, this.out, {
      uLens: lensU, uLensC: lensC,
      uS: S.tex, uRaw: this.videoTex, uBG: this.bg.tex,
      uSrcSize: [W, H], uOutSize: [oW, oH], uCrop: this.crop,
      uOff: L.off, uScale: L.scale, uBgOff: L.bgOff, uBgScale: L.bgScale, uBgMode: bgMode, uSplit: split,
      uABox: L.aBox || [0, 0, oW, oH],
      uOsd: this.osdStatic || null, uOsdOn: this.osdStatic && !P.digital ? 1 : 0, uOsdSharp: P.osdSharp || 0, uOsdFull: (this.workScale || 1) > 0.9 ? (P.osdHard ? 2 : 1) : 0,
      uBOn: L.b && this.bTex && !this.bHidden ? 1 : 0, uBTex: this.bTex,
      uBBox: L.b ? L.b.box : [0, 0, 0, 0], uBOff: L.b ? L.b.off : [0, 0], uBSize: L.b ? L.b.size : [1, 1],
      uBScale: L.b ? L.b.scale : 1, uBRad: L.b ? L.b.radius : 0, uBFeather: L.b ? L.b.feather || 0 : 0, uBRot: this.bRot || 0,
      uBAnalog: L.b && L.b.analog ? 1 : 0, uBFrame: (this.frameCount % 997) + 1,
    });

    const up = L.scale[1];
    this._run(this.p.final, null, {
      uO: this.out.tex, uOutSize: [oW, oH],
      uSharp: P.sharpen, uEdges: P.edges || 0, uSharpSigma: Math.min(3.2, 0.6 * Math.max(1, up)),
      uVignette: P.vignette, uGrain: P.grain, uCA: P.aberration,
      uFrame: (this.frameCount % 997) + 1, uSplit: split,
      uLogo: this.logoTex, uLogoOn: this.logoTex && opts.logo ? 1 : 0,
      uLogoC: opts.logo ? opts.logo.c : [0, 0, 1], uLogoRing: opts.logo && opts.logo.ring ? 1 : 0,
      uOv: this.ovTex && this.ovOn ? this.ovTex : null, uOvOn: this.ovTex && this.ovOn ? 1 : 0,
      uMap: this.mapTex && this.mapOn && opts.map && opts.map.c ? this.mapTex : null, uMapOn: this.mapTex && this.mapOn && opts.map && opts.map.c ? 1 : 0,
      uMapC: opts.map && opts.map.c ? opts.map.c : [0, 0, 1],
      uProf: this.profTex && this.profOn && opts.map && opts.map.p ? this.profTex : null, uProfOn: this.profTex && this.profOn && opts.map && opts.map.p ? 1 : 0,
      uProfR: opts.map && opts.map.p ? opts.map.p : [0, 0, 1, 1],
      uSpd: this.spdTex && this.spdOn && opts.map && opts.map.s ? this.spdTex : null, uSpdOn: this.spdTex && this.spdOn && opts.map && opts.map.s ? 1 : 0,
      uSpdR: opts.map && opts.map.s ? opts.map.s : [0, 0, 1, 1],
      uHud: this.hudTex && this.hudOn && opts.map && opts.map.h ? this.hudTex : null, uHudOn: this.hudTex && this.hudOn && opts.map && opts.map.h ? 1 : 0,
    });
  }

  /** LUT 3D de color (.cube) para el modo Digital, p. ej. el oficial de DJI de D-Log M a Rec.709.
      rgb: Float32Array con N³ tripletas (R varía más rápido, como en el .cube), valores 0..1. null = quitarlo. */
  setLut(rgb, n) {
    const gl = this.gl;
    if (!rgb) { if (this.lutTex) gl.deleteTexture(this.lutTex); this.lutTex = null; this.lutN = 0; return; }
    const rgba = new Float32Array(n * n * n * 4);
    for (let i = 0, j = 0; i < n * n * n; i++, j += 3) { rgba[i * 4] = rgb[j]; rgba[i * 4 + 1] = rgb[j + 1]; rgba[i * 4 + 2] = rgb[j + 2]; rgba[i * 4 + 3] = 1; }
    if (!this.lutTex) this.lutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, rgba);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
    this.lutN = n;
  }
  _dummy3() {
    if (this.dummy3) return this.dummy3;
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return (this.dummy3 = t);
  }

  /** Sube un fotograma de la cámara del piloto (sin procesar). rot: rotación de pantalla en grados. */
  uploadB(source, rot = 0) {
    const gl = this.gl;
    if (!this.bTex) this.bTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.bTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    this.bRot = rot;
  }
  clearB() { this.bTex = null; }
  /** Máscara del OSD calculada para todo el clip (canvas en escala de grises, resolución de trabajo/2). */
  setOsdMask(source, profile) {
    const gl = this.gl;
    this.osdProfTex = null; this.osdProfH = 0;
    if (profile) {
      const H = profile.length, data = new Float32Array(H * 4);
      for (let y = 0; y < H; y++) { data[y * 4] = profile[y]; data[y * 4 + 1] = profile[y] > 0 ? 1 : 0; data[y * 4 + 3] = 1; }
      if (!this.osdProfTexObj) this.osdProfTexObj = this._tex(1, 1, '32f', false);
      gl.bindTexture(gl.TEXTURE_2D, this.osdProfTexObj);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, H, 0, gl.RGBA, gl.FLOAT, data);
      this.osdProfTex = this.osdProfTexObj; this.osdProfH = H;
    }
    if (!source) { this.osdStatic = null; return; }
    if (!this.osdStatic) this.osdStatic = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.osdStatic);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  /** Sube (o quita) la imagen del logo. source: canvas cuadrado o null. */
  setLogo(source) {
    const gl = this.gl;
    if (!source) { this.logoTex = null; return; }
    if (!this.logoTex) this.logoTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.logoTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  }

  /** Minimapa GPS (canvas cuadrado con transparencia, o null): círculo en uMapC, entre el logo y el texto. */
  setMap(source) {
    const gl = this.gl;
    this.mapOn = !!source;
    if (!source) return;
    if (!this.mapTex) this.mapTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.mapTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  /** Perfil de altitud (canvas con transparencia, o null): rectángulo uProfR, después del minimapa. */
  setProfile(source) {
    const gl = this.gl;
    this.profOn = !!source;
    if (!source) return;
    if (!this.profTex) this.profTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.profTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  /** Velocímetro (canvas cuadrado con transparencia, o null): rectángulo uSpdR, después del perfil. */
  setSpeedo(source) {
    const gl = this.gl;
    this.spdOn = !!source;
    if (!source) return;
    if (!this.spdTex) this.spdTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.spdTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  /** EXPERIMENTO: capa de puntos de interés (canvas transparente del tamaño de la salida, o null). */
  setHud(source) {
    const gl = this.gl;
    this.hudOn = !!source;
    if (!source) return;
    if (!this.hudTex) this.hudTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.hudTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  /** Capa de texto (canvas transparente del tamaño de la salida, o null): se mezcla al final, sobre el logo. */
  setOverlay(source) {
    const gl = this.gl;
    this.ovOn = !!source;
    if (!source) return;
    if (!this.ovTex) this.ovTex = this._tex(2, 2, 'rgba8', true);
    gl.bindTexture(gl.TEXTURE_2D, this.ovTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);   // alfa premultiplicado: bordes sin halo al reducir
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  }

  dispose() {
    try { this._freeAll(); this.gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch (e) { /* nada */ }
  }
}

export { Renderer };
