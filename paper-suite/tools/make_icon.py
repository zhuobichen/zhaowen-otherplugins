"""Draw the Paper Suite icon: SVG (for Zotero) plus PNG previews.

One design, two outputs, same geometry, so the vector and the bitmap cannot
drift apart. The shape is deliberately simple — Zotero renders plugin icons at
48px in the add-on list, where a stack of three sheets turns to mush.

    python tools/make_icon.py
"""
from __future__ import annotations

import math
import os

from PIL import Image, ImageDraw

BG = (31, 53, 87)          # #1F3557 deep blue
CARD = (255, 255, 255)
RULE = (201, 212, 228)     # #C9D4E4
ACCENT = (47, 74, 109)     # #2F4A6D category stripe
STAR = (224, 74, 47)       # #E04A2F
STAR_EDGE = (255, 246, 232)

SIZE = 96
SUPERSAMPLE = 8


def star_points(cx: float, cy: float, r_out: float, r_in: float, n: int = 5):
    pts = []
    for i in range(n * 2):
        r = r_out if i % 2 == 0 else r_in
        a = -math.pi / 2 + i * math.pi / n
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return pts


def draw(scale: int) -> Image.Image:
    s = SIZE * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def sc(v: float) -> float:
        return v * scale

    # rounded background
    d.rounded_rectangle([sc(4), sc(4), sc(92), sc(92)], radius=sc(18), fill=BG)

    # the sheet
    d.rounded_rectangle([sc(18), sc(20), sc(68), sc(62)], radius=sc(5), fill=CARD)

    # category stripe down the left edge of the sheet
    d.rounded_rectangle([sc(18), sc(20), sc(26), sc(62)], radius=sc(5), fill=ACCENT)
    d.rectangle([sc(22), sc(20), sc(26), sc(62)], fill=ACCENT)

    # three text rules
    for i, y in enumerate((32, 42, 52)):
        d.rounded_rectangle(
            [sc(34), sc(y), sc(62 if i < 2 else 52), sc(y + 3)],
            radius=sc(1.5), fill=RULE,
        )

    # relevance badge: star with a pale ring so it reads on white and on blue
    cx, cy = 68.0, 63.0
    d.polygon(star_points(sc(cx), sc(cy), sc(15.5), sc(6.4)), fill=STAR_EDGE)
    d.polygon(star_points(sc(cx), sc(cy), sc(13.5), sc(5.6)), fill=STAR)
    return img


def star_svg(cx: float, cy: float, r_out: float, r_in: float) -> str:
    pts = star_points(cx, cy, r_out, r_in)
    return " ".join(f"{x:.2f},{y:.2f}" for x, y in pts)


def write_svg(path: str) -> None:
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96">
  <!-- Paper Suite. One sheet = a library item, the blue stripe = its category,
       the star = how relevant it is to your own paper. Kept to three shapes so
       it still reads at the 48px the add-on list uses. -->
  <rect x="4" y="4" width="88" height="88" rx="18" fill="#1F3557"/>
  <rect x="18" y="20" width="50" height="42" rx="5" fill="#FFFFFF"/>
  <path d="M23 20h3v42h-3a5 5 0 0 1-5-5V25a5 5 0 0 1 5-5z" fill="#2F4A6D"/>
  <g fill="#C9D4E4">
    <rect x="34" y="32" width="28" height="3" rx="1.5"/>
    <rect x="34" y="42" width="28" height="3" rx="1.5"/>
    <rect x="34" y="52" width="18" height="3" rx="1.5"/>
  </g>
  <polygon points="{star_svg(68, 63, 15.5, 6.4)}" fill="#FFF6E8"/>
  <polygon points="{star_svg(68, 63, 13.5, 5.6)}" fill="#E04A2F"/>
</svg>
"""
    with open(path, "w", encoding="utf-8") as f:
        f.write(svg)


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    icons = os.path.join(os.path.dirname(here), "chrome", "content", "icons")
    os.makedirs(icons, exist_ok=True)

    big = draw(SUPERSAMPLE)
    for size in (96, 48, 32):
        out = big.resize((size, size), Image.LANCZOS)
        p = os.path.join(icons, f"suite-{size}.png")
        out.save(p)
        print("wrote", p)

    svg_path = os.path.join(icons, "suite.svg")
    write_svg(svg_path)
    print("wrote", svg_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
