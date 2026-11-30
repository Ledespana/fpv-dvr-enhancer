/* Textos de la herramienta sin traducción al inglés (pasarla antes de publicar):
     deno run -A tests/i18n.ts
   Atributos title / placeholder / data-tip / aria-label / alt de index.html, el texto visible de la herramienta y
   las ayudas de los ajustes (TIPS). Falla si alguno no está en EN ni lo cubre un patrón de EN_PATTERNS. */
import * as M from '../js/i18n-en.js';
import { TIPS } from '../js/estado.js';

const EN: Record<string, string> = (M as any).EN, PAT: [RegExp, unknown][] = (M as any).EN_PATTERNS;
// iguales en los dos idiomas (marcas, números, siglas) o a propósito en español (el enlace para cambiar de idioma)
const SAME = new Set(['Ver en español', 'FPV DVR Enhancer', 'ES', 'beta', 'Beta', 'i', 'Mist', 'Auto', 'Ko-fi', '720p',
  '16:9 2K', '4:3 2K', '+0.000 s', '−1 s', '+1 s', '20 Mbps', '40 Mbps', '80 Mbps', '@captainmarbella',
  'Betaflight: GPS latitude → Using Open Location Code']);
const ok = (s: string) => {
  const c = s.trim();
  return !c || !/[a-záéíóúñ]/i.test(c) || SAME.has(c) || EN[c] !== undefined || PAT.some(([re]) => re.test(c));
};
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");

const html = await Deno.readTextFile(new URL('../index.html', import.meta.url));
const missing = new Set<string>();
for (const m of html.matchAll(/\s(title|placeholder|data-tip|aria-label|alt)="([^"]*)"/g)) if (!ok(decode(m[2]))) missing.add(`[${m[1]}] ${decode(m[2])}`);
const app = html.slice(html.indexOf('<div class="app" id="app">')).replace(/<script[\s\S]*?<\/script>/g, '');
for (const m of app.matchAll(/>([^<>]+)</g)) { const t = decode(m[1]); if (!ok(t)) missing.add(`[texto] ${t.trim()}`); }
for (const [k, v] of Object.entries(TIPS)) if (!ok(v as string)) missing.add(`[TIPS.${k}] ${v}`);

for (const s of missing) console.log('✗ ' + s.slice(0, 200));
console.log(missing.size ? `\n${missing.size} sin traducir` : '✓ todo traducido');
Deno.exit(missing.size ? 1 : 0);
