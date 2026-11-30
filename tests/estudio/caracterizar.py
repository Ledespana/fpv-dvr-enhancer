"""Estudio AVI vs BoxPro, paso 1: caracterizar los vídeos de origen (sin pasar por el motor).

python3 tests/estudio/caracterizar.py ARCHIVO [ARCHIVO…]

Por archivo, sobre ~40 fotogramas repartidos (y sus siguientes, para el movimiento):
- bloques: |salto| en los bordes de la rejilla 8×8 / |salto| dentro de los bloques (luma). 1 = sin bloques.
- ruido: desviación del ruido (Immerkaer) en luma 0–255.
- nitidez: gradiente medio de la luma.
- detalle de color: energía de alta frecuencia de Cb/Cr respecto a la de Y.
- líneas dobladas: diferencia media entre filas 2k y 2k+1 respecto a filas 2k+1 y 2k+2 (≈0 = líneas repetidas, un solo campo).
- movimiento: diferencia media de luma entre un fotograma y el siguiente.
- bpp: bits por píxel y fotograma (tamaño / duración / (ancho·alto·fps)).
"""
import json, os, subprocess, sys
import numpy as np

def probe(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                          'stream=width,height,avg_frame_rate,codec_name:format=duration,size', '-of', 'json', path],
                         capture_output=True, text=True, check=True).stdout
    j = json.loads(out); s = j['streams'][0]; n, d = s['avg_frame_rate'].split('/')
    return dict(w=s['width'], h=s['height'], fps=float(n) / float(d), codec=s['codec_name'],
                dur=float(j['format']['duration']), size=int(j['format']['size']))

def frames(path, w, h, t, n=2):
    """n fotogramas seguidos desde t, en YUV 4:4:4 (planos Y, U, V float)."""
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', path, '-frames:v', str(n),
                          '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-'], capture_output=True, check=True).stdout
    fs = np.frombuffer(raw, np.uint8).astype(np.float32).reshape(-1, 3, h, w)
    return fs

def blockiness(y):
    dx = np.abs(np.diff(y, axis=1))                       # saltos horizontales entre columnas x y x+1
    bx = dx[:, 7::8].mean(); ix = np.delete(dx, np.s_[7::8], axis=1).mean()
    dy = np.abs(np.diff(y, axis=0))
    by = dy[7::8, :].mean(); iy = np.delete(dy, np.s_[7::8], axis=0).mean()
    return ((bx / max(ix, 1e-6)) + (by / max(iy, 1e-6))) / 2

def noise(y):
    k = (y[:-2, :-2] - 2 * y[:-2, 1:-1] + y[:-2, 2:] - 2 * y[1:-1, :-2] + 4 * y[1:-1, 1:-1]
         - 2 * y[1:-1, 2:] + y[2:, :-2] - 2 * y[2:, 1:-1] + y[2:, 2:])
    return np.sqrt(np.pi / 2) * np.abs(k).mean() / 6

def hf(p):
    return (np.abs(np.diff(p, axis=1)).mean() + np.abs(np.diff(p, axis=0)).mean()) / 2

def doubled(y):
    a = np.abs(y[0:-1:2] - y[1::2]).mean()                 # filas 2k vs 2k+1
    b = np.abs(y[1:-1:2] - y[2::2]).mean()                 # filas 2k+1 vs 2k+2
    return a / max(b, 1e-6)

def analyse(path, n=40):
    p = probe(path)
    w, h = p['w'], p['h']
    m = dict(blk=[], noi=[], sharp=[], chroma=[], dbl=[], mot=[])
    for i in range(n):
        t = p['dur'] * (i + 0.5) / n
        try: fs = frames(path, w, h, t)
        except Exception: continue
        if len(fs) < 2: continue
        y, u, v = fs[0]
        m['blk'].append(blockiness(y)); m['noi'].append(noise(y)); m['sharp'].append(hf(y))
        m['chroma'].append((hf(u) + hf(v)) / 2 / max(hf(y), 1e-6)); m['dbl'].append(doubled(y))
        m['mot'].append(np.abs(fs[1][0] - y).mean())
    bpp = p['size'] * 8 / p['dur'] / (w * h * p['fps'])
    r = {k: float(np.median(v)) for k, v in m.items()}
    return dict(name=os.path.basename(path), res=f"{w}×{h}", fps=round(p['fps'], 2), codec=p['codec'], bpp=round(bpp, 3), **{k: round(v, 3) for k, v in r.items()})

if __name__ == '__main__':
    rows = [analyse(a) for a in sys.argv[1:]]
    cols = ['name', 'res', 'fps', 'codec', 'bpp', 'blk', 'noi', 'sharp', 'chroma', 'dbl', 'mot']
    print(' | '.join(cols))
    for r in rows: print(' | '.join(str(r[c]) for c in cols))
    print(json.dumps(rows))
