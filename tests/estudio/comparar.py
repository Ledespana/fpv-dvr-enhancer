"""Estudio AVI vs BoxPro, paso 2: original contra exportado por el motor (mismo tramo).

python3 tests/estudio/comparar.py CARPETA

CARPETA contiene ETIQUETA.mp4 + ETIQUETA.json (de exportar.ts). Para cada una:
- medidas (como caracterizar.py) del original en el tramo y del exportado reducido al tamaño del original (la rejilla 8×8
  del JPEG vuelve a su sitio): bloques, ruido, nitidez, detalle de color, y la diferencia de color medio;
- recortes ampliados lado a lado (original | exportado) de 3 fotogramas en CARPETA/ETIQUETA-recortes.png.
"""
import json, os, subprocess, sys, glob
import numpy as np
sys.path.insert(0, os.path.dirname(__file__))
from caracterizar import blockiness, noise, hf, doubled

def grab(path, t, w, h, vf=''):
    f = f'scale={w}:{h}:flags=bicubic' + (',' + vf if vf else '')
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', path, '-frames:v', '1', '-vf', f,
                          '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).astype(np.float32).reshape(3, h, w)

def rgbmean(path, t, w, h):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', path, '-frames:v', '1', '-vf', f'scale={w}:{h}',
                          '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).astype(np.float32).reshape(h, w, 3).mean(axis=(0, 1))

def metrics(f):
    y, u, v = f
    return dict(blk=blockiness(y), noi=noise(y), sharp=hf(y), chroma=(hf(u) + hf(v)) / 2 / max(hf(y), 1e-6), dbl=doubled(y))

def run(folder):
    rows = []
    for js in sorted(glob.glob(os.path.join(folder, '*.json'))):
        j = json.load(open(js)); tag = os.path.basename(js)[:-5]; out = os.path.join(folder, tag + '.mp4')
        w, h, a, b = j['w'], j['h'], j['a'], j['b']
        ts = [a + (b - a) * (k + 0.5) / 8 for k in range(8)]
        src = [metrics(grab(j['file'], t, w, h)) for t in ts]
        exp = [metrics(grab(out, t - a, w, h)) for t in ts]
        dc = np.mean([rgbmean(out, t - a, 160, 120) - rgbmean(j['file'], t, 160, 120) for t in ts], axis=0)
        med = lambda L, k: float(np.median([x[k] for x in L]))
        r = dict(tag=tag, signal=j.get('signal'), style=j.get('style'), broken=j.get('broken'), rebuild=j.get('rebuild'))
        for k in ['blk', 'noi', 'sharp', 'chroma', 'dbl']:
            r[k] = f"{med(src, k):.2f}→{med(exp, k):.2f}"
        r['ΔRGB'] = ' '.join(f'{x:+.0f}' for x in dc)
        rows.append(r)
        # recortes: centro de la imagen, 3 fotogramas, original | exportado, ampliados ×3 sin suavizar
        cw, ch = w // 4, h // 4
        x0, y0 = (w - cw) // 2, (h - ch) // 2
        panels = []
        for k, t in enumerate([ts[1], ts[4], ts[7]]):
            pa, pb = os.path.join(folder, f'_{tag}_{k}_a.png'), os.path.join(folder, f'_{tag}_{k}_b.png')
            crop = f'crop={cw}:{ch}:{x0}:{y0},scale={cw * 3}:{ch * 3}:flags=neighbor'
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f'{t:.3f}', '-i', j['file'], '-frames:v', '1', '-vf', crop, pa], check=True)
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f'{t - a:.3f}', '-i', out, '-frames:v', '1', '-vf', f'scale={w}:{h}:flags=bicubic,' + crop, pb], check=True)
            panels += [pa, pb]
        rowsimg = [subprocess.run(['magick', panels[i], panels[i + 1], '+append', '-'], capture_output=True, check=True).stdout for i in range(0, 6, 2)]
        tmp = [os.path.join(folder, f'_{tag}_row{i}.png') for i in range(3)]
        for p, d in zip(tmp, rowsimg): open(p, 'wb').write(d)
        subprocess.run(['magick', *tmp, '-append', os.path.join(folder, tag + '-recortes.png')], check=True)
        for p in panels + tmp: os.remove(p)
    cols = ['tag', 'signal', 'style', 'broken', 'rebuild', 'blk', 'noi', 'sharp', 'chroma', 'dbl', 'ΔRGB']
    print(' | '.join(cols))
    for r in rows: print(' | '.join(str(r[c]) for c in cols))

if __name__ == '__main__':
    run(sys.argv[1])
