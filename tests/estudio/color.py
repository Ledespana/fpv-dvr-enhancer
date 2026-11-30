"""Estudio AVI vs BoxPro: cuánto cambia el color cada variante respecto al original.

python3 tests/estudio/color.py ORIGINAL INICIO EXPORTADO [EXPORTADO…]

Sobre 6 fotogramas del tramo (el exportado empieza en 0 = INICIO del original), reducidos a 320×240:
- media R G B y su desvío respecto al original (dominante de color);
- saturación media (|Cb,Cr| en 0–255) y en el 10 % de píxeles más saturados (objetos de color);
- luma media.
"""
import subprocess, sys, os
import numpy as np

def rgb(path, t, w=320, h=240):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', path, '-frames:v', '1', '-vf', f'scale={w}:{h}',
                          '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).astype(np.float32).reshape(h, w, 3)

def stats(frames):
    x = np.stack(frames).reshape(-1, 3)
    y = x @ np.array([0.299, 0.587, 0.114])
    cb = (x[:, 2] - y) / 1.772; cr = (x[:, 0] - y) / 1.402
    s = np.hypot(cb, cr)
    return x.mean(0), y.mean(), s.mean(), np.percentile(s, 90)

src, a, outs = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
ts = [0.25 + k * 0.45 for k in range(6)]
m0, y0, s0, p0 = stats([rgb(src, a + t) for t in ts])
print(f'{"variante":24} {"R G B (desvío)":22} {"luma":>6} {"sat":>6} {"sat p90":>8}')
print(f'{"original":24} {" ".join(f"{v:.0f}" for v in m0):22} {y0:6.1f} {s0:6.1f} {p0:8.1f}')
for o in outs:
    m, y, s, p = stats([rgb(o, t) for t in ts])
    d = m - m0; d -= d.mean()          # dominante: desvío de cada canal quitando el cambio de brillo
    print(f'{os.path.basename(o)[:-4]:24} {" ".join(f"{v:+.0f}" for v in d):22} {y:6.1f} {s:6.1f} {p:8.1f}')
