"""Generate a soft, low-contrast wallpaper suited to a text-heavy Zotero UI.

Usage:
    python make_wallpaper.py                      # writes wallpaper.jpg next to this script
    python make_wallpaper.py --out <path.jpg>    # write to a custom path

Requires Pillow (pip install Pillow). Optional — the repository already ships
a ready-to-use wallpaper.jpg.
"""
from PIL import Image, ImageDraw, ImageFilter
import argparse
import math
import os

W, H = 1920, 1080

DEFAULT_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "wallpaper.jpg")


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def main():
    ap = argparse.ArgumentParser(description="Generate a soft Zotero wallpaper")
    ap.add_argument("--out", default=DEFAULT_OUT, help="output .jpg path")
    args = ap.parse_args()
    out = args.out

    # 1. Soft diagonal gradient, built tiny then upscaled (fast + smooth).
    #    Tweak these four colours to change the whole mood.
    c1 = (170, 196, 232)   # blue
    c2 = (203, 184, 228)   # lilac
    c3 = (176, 219, 222)   # teal
    c4 = (214, 230, 214)   # pale green
    sw, sh = 96, 54
    small = Image.new("RGB", (sw, sh))
    sp = small.load()
    for y in range(sh):
        for x in range(sw):
            t = (x / sw) * 0.55 + (y / sh) * 0.45
            if t < 0.38:
                c = lerp(c1, c2, t / 0.38)
            elif t < 0.72:
                c = lerp(c2, c3, (t - 0.38) / 0.34)
            else:
                c = lerp(c3, c4, (t - 0.72) / 0.28)
            sp[x, y] = c
    base = small.resize((W, H), Image.BICUBIC).convert("RGBA")

    # 2. Very faint light blooms.
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((-260, -340, 980, 520), fill=(255, 255, 255, 46))
    gd.ellipse((1180, 560, 2260, 1480), fill=(255, 255, 255, 34))
    glow = glow.filter(ImageFilter.GaussianBlur(190))

    # 3. Faint flow / contour lines for a little texture.
    lines = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ld = ImageDraw.Draw(lines)
    for k in range(10):
        pts = []
        for x in range(0, W + 1, 10):
            y = 70 + k * 112 + 40 * math.sin(x / 270 + k * 0.55) + 16 * math.sin(x / 96 + k * 1.3)
            pts.append((x, y))
        ld.line(pts, fill=(255, 255, 255, 20), width=2)

    img = Image.alpha_composite(base, glow)
    img = Image.alpha_composite(img, lines)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    img.convert("RGB").save(out, "JPEG", quality=88)
    print("saved:", out, "size:", os.path.getsize(out), "bytes")


if __name__ == "__main__":
    main()
