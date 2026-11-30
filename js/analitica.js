/* ==========================================================================
   Analítica: Umami Cloud (gratis, sin cookies, sin banner de consentimiento)
   --------------------------------------------------------------------------
   Solo se cuentan visitas y eventos anónimos (cargar vídeo, exportar…); el vídeo nunca
   sale del dispositivo. Solo carga en la web oficial (HOSTS): ni en local ni en copias
   del código publicadas en otros dominios.
   ========================================================================== */
const UMAMI_ID = '3653d9a3-c92e-44f9-8ec7-7fd2c90c199f';   // cloud.umami.is → Add website → copiar el «Website ID»
const HOSTS = ['fpv-dvr-enhancer.com', 'www.fpv-dvr-enhancer.com'];

const ON = !!UMAMI_ID && HOSTS.includes(location.hostname);
const MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));

if (ON) {
  const s = document.createElement('script');
  s.defer = true;
  s.src = 'https://cloud.umami.is/script.js';
  s.dataset.websiteId = UMAMI_ID;
  document.head.appendChild(s);
}

/** Envía un evento anónimo. Nunca lanza errores ni bloquea la app. */
function track(name, data = {}) {
  try {
    if (!ON) return;
    if (window.umami) window.umami.track(name, { mobile: MOBILE, ...data });
  } catch (_) { /* la analítica nunca rompe la app */ }
}

/** Agrupa tamaños/duraciones en tramos para no enviar valores exactos. */
function bucket(v, steps) {
  for (const s of steps) if (v < s) return '<' + s;
  return '≥' + steps[steps.length - 1];
}

export { MOBILE, bucket, track };
