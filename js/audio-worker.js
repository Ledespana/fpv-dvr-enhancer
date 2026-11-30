/* Worker de limpieza de audio (módulo). */
import { process } from './audio-dsp.js';

self.onmessage = e => {
  const { id, chs, sr, opt } = e.data;
  try {
    const r = process(chs, sr, opt, p => self.postMessage({ id, progress: p }));
    self.postMessage({ id, done: true, chs: r.chs, stats: r.stats }, r.chs.map(c => c.buffer));
  } catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
};
