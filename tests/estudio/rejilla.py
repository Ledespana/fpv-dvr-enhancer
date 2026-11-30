"""Estudio AVI vs BoxPro: rejilla de recortes para comparar variantes a ojo.

python3 tests/estudio/rejilla.py SALIDA.png --t 1.1,2.9 --recorte x,y,w,h --base 640x480 [--cols 3] ETIQUETA=VIDEO[@INICIO] …

Cada vídeo se reduce a --base (el tamaño del original, para que los recortes coincidan) y se recorta;
una fila por instante --t (s desde el inicio del exportado; para un original, se suma su @INICIO).
"""
import argparse, os, subprocess, tempfile

ap = argparse.ArgumentParser()
ap.add_argument('out'); ap.add_argument('items', nargs='+')
ap.add_argument('--t', default='1'); ap.add_argument('--recorte', default=None)
ap.add_argument('--base', default='640x480'); ap.add_argument('--ancho', type=int, default=400)
a = ap.parse_args()
bw, bh = map(int, a.base.split('x'))
x, y, w, h = map(int, a.recorte.split(',')) if a.recorte else (0, 0, bw, bh)
oh = round(a.ancho * h / w)
tmp = tempfile.mkdtemp()
rows = []
for ti, t in enumerate(map(float, a.t.split(','))):
    tiles = []
    for k, it in enumerate(a.items):
        tag, src = it.split('=', 1)
        off = 0.0
        if '@' in src: src, o = src.rsplit('@', 1); off = float(o)
        p = os.path.join(tmp, f'{ti}_{k}.png')
        vf = f'scale={bw}:{bh}:flags=bicubic,crop={w}:{h}:{x}:{y},scale={a.ancho}:{oh}:flags=lanczos'
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f'{t + off:.3f}', '-i', src, '-frames:v', '1', '-vf', vf, p], check=True)
        if ti == 0: subprocess.run(['magick', p, '-fill', 'red', '-pointsize', '20', '-annotate', '+8+24', tag, p], check=True)
        tiles.append(p)
    r = os.path.join(tmp, f'row{ti}.png')
    subprocess.run(['magick', *tiles, '+append', r], check=True); rows.append(r)
subprocess.run(['magick', *rows, '-append', a.out], check=True)
print(a.out)
