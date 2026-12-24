"""Fits the 96 small filters of Efficient and prints them for shaders.js.

    python tools/eco-fit.py <folder with pictures>

Every pixel of the small picture belongs to one of 96 kinds: 8 directions, 4
strengths and 3 clearnesses of the edge around it. Each kind gets the filter of
13 pixels that comes closest to the original, by least squares. adaptive in shaders.js does
the same sums. Half of the pictures are compressed with x264 first (needs ffmpeg).
The filters in the app come from frames of Big Buck Bunny and Sintel, photos from
scikit-image and scikit-learn, and drawn text."""
import base64
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2 as cv
import numpy as np

LUMA = np.float32([.0722, .7152, .2126])
CUBIC = np.float32([-9, 111, 29, -3])/128  # right half of a pixel
STRONG, CLEAR, KINDS = np.float32([.012, .035, .1]), (.25, .55), 96
NEAR = [(a, b) for b in range(-2, 3) for a in range(-2, 3) if abs(a)+abs(b) < 3]
TAPS = len(NEAR)


def kinds(y):
    p = np.pad(y, 3, 'edge')
    gx, gy = (p[1:-1, 2:]-p[1:-1, :-2])/2, (p[2:, 1:-1]-p[:-2, 1:-1])/2
    k = np.float32([1, 2, 1])/4
    xx, yy, xy = (cv.sepFilter2D(a, -1, k, k)[2:-2, 2:-2] for a in (gx*gx, gy*gy, gx*gy))
    r = np.sqrt((xx-yy)**2+4*xy*xy)
    a, b = (np.sqrt(np.maximum((xx+yy+s*r)/2, 0)) for s in (1, -1))
    turn = np.floor((np.arctan2(2*xy, xx-yy)/2/np.pi+1)*8+.5).astype(int)%8
    clear = (a-b)/(a+b+1e-4)
    return turn+8*(np.searchsorted(STRONG, a.ravel()).reshape(a.shape)+4*((clear > CLEAR[0]).astype(int)+(clear > CLEAR[1])))


def cleaned(rgb, level=.28):
    """The light cleanup of Efficient, clean in shaders.js."""
    c = rgb.astype(np.float32)/255@LUMA
    h, w = c.shape
    total, mean, p = np.ones_like(c), c.copy(), np.pad(c, 2, 'edge')
    yy, xx = np.mgrid[:h, :w]
    for i, (x, y) in enumerate([(1, 0), (0, 1), (-1, 0), (0, -1), (2, 0), (0, 2), (-2, 0), (0, -2)]):
        a = p[2+y:2+y+h, 2+x:2+x+w]
        border = ((xx+x)//8 != xx//8) | ((yy+y)//8 != yy//8)
        t = np.clip((np.abs(a-c)-.004)/((.025+.025*level)*np.where(border, 1.45, 1)-.004), 0, 1)
        weight = (1-t*t*(3-2*t))*(.4 if i > 3 else 1)
        mean += a*weight
        total += weight
    return (c+(mean/total-c)*level).astype(np.float32)


def compressed(rgb, crf):
    with tempfile.TemporaryDirectory() as t:
        cv.imwrite(f'{t}/a.png', rgb)
        subprocess.run(f'ffmpeg -v error -y -loop 1 -i {t}/a.png -frames:v 3 -c:v libx264 -crf {crf} -pix_fmt yuv420p {t}/a.mp4 && '
                       f'ffmpeg -v error -y -sseof -0.05 -i {t}/a.mp4 -update 1 {t}/b.png', shell=True, check=True)
        return cv.imread(f'{t}/b.png')


def main():
    q, v = np.zeros((KINDS, TAPS, TAPS)), np.zeros((KINDS, TAPS, 4))
    for file in sorted(Path(sys.argv[1]).iterdir()):
        sharp = cv.imread(str(file))
        if sharp is None:
            continue
        sharp = sharp[:sharp.shape[0]//8*8, :sharp.shape[1]//8*8]
        small = cv.resize(sharp, None, fx=.5, fy=.5, interpolation=cv.INTER_AREA)
        for crf in (None, 20, 28):
            y, goal = cleaned(small if crf is None else compressed(small, crf)), sharp.astype(np.float32)/255@LUMA
            for t in range(8):  # mirrored and turned
                def turn(a):
                    a = a[:, ::-1] if t & 1 else a
                    a = a[::-1] if t & 2 else a
                    return np.ascontiguousarray(a.T if t & 4 else a)
                s, g = turn(y), turn(goal)
                h, w = s.shape
                p = np.pad(s, 2, 'edge')
                x = np.stack([p[2+b:2+b+h, 2+a:2+a+w] for a, b in NEAR], -1)-s[..., None]
                out = np.stack([g[::2, ::2], g[1::2, ::2], g[::2, 1::2], g[1::2, 1::2]], -1)-s[..., None]
                kind = kinds(s)
                for k in range(KINDS):
                    m = kind == k
                    q[k] += x[m].T@x[m]
                    v[k] += x[m].T@out[m]
        print(file.name, file=sys.stderr)
    # Kinds with few examples stay close to the sharp cubic.
    half = [np.append(CUBIC[::-1], 0), np.insert(CUBIC, 0, 0)]
    cubic = np.stack([[np.outer(half[b], half[a])[y+2, x+2] for x, y in NEAR] for a in (0, 1) for b in (0, 1)], -1)
    table = np.stack([np.linalg.solve(q[k]+(1e-4*np.trace(q[k])/TAPS+2e-3)*np.eye(TAPS), v[k]+2e-3*cubic) for k in range(KINDS)])
    print(base64.b64encode(np.round(table*8192).astype('<i2').tobytes()).decode())


main()
