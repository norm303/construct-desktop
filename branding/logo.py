"""Construct's logo. By the user's choice (2026-12-03) Construct uses the Electron atom
(branding/src/electron-1024.png, from Electron's own app icon) everywhere: app_icon() is that
icon, and glyph() is its line art alone for the menu bar, shortcut tiles and the web page.
The original "C ring around a cube" drawing is kept below as draw_mark() / cube_icon().

    /opt/anaconda3/bin/python3 branding/logo.py
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
BG, BG2 = (36, 41, 56), (24, 27, 38)       # dark circle, top to bottom
INK = (160, 236, 250)                        # light cyan line art


def geometry(S):
    """Shared shapes in an SxS box: ring arc, cube edges, nodes."""
    c = S / 2
    ring_r = S * 0.335
    cube_r = S * 0.17                         # centre to a corner of the hexagon outline
    pts = [(c + cube_r * math.cos(math.radians(a)), c - cube_r * math.sin(math.radians(a)))
           for a in (90, 30, -30, -90, -150, 150)]   # top, upper-right, lower-right, bottom, lower-left, upper-left
    centre = (c, c)
    edges = [(pts[i], pts[(i + 1) % 6]) for i in range(6)] + [(centre, pts[1]), (centre, pts[3]), (centre, pts[5])]
    return c, ring_r, pts, centre, edges


def draw_mark(d, S, color, width, node, gap_deg=58, with_nodes=True, cube_scale=1.0):
    c, R, pts, centre, edges = geometry(S)
    if cube_scale != 1.0:
        sc = lambda p: (c + (p[0] - c) * cube_scale, c + (p[1] - c) * cube_scale)
        pts = [sc(p) for p in pts]
        edges = [(sc(a), sc(b)) for a, b in edges]
    # ring, open on the right like a C (PIL angles run clockwise from 3 o'clock)
    d.arc([c - R, c - R, c + R, c + R], start=gap_deg / 2, end=360 - gap_deg / 2, fill=color, width=int(width))
    for a, b in edges:
        d.line([a, b], fill=color, width=int(width * 0.8))
    if with_nodes:
        for p in (pts[0], pts[2], pts[4], centre):
            d.ellipse([p[0] - node, p[1] - node, p[0] + node, p[1] + node], fill=color)
        # the ring's two ends get nodes too
        for ang in (gap_deg / 2, -gap_deg / 2):
            x, y = c + R * math.cos(math.radians(ang)), c + R * math.sin(math.radians(ang))
            d.ellipse([x - node, y - node, x + node, y + node], fill=color)


def cube_icon(size=1024):
    S = size * 4
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    pad = S * 0.09
    # dark circle with a soft vertical gradient and a faint shadow
    shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).ellipse([pad, pad + S * 0.015, S - pad, S - pad + S * 0.015], fill=(0, 0, 0, 90))
    img = Image.alpha_composite(img, shadow.filter(ImageFilter.GaussianBlur(S * 0.012)))
    grad = Image.new("RGBA", (S, S))
    gd = ImageDraw.Draw(grad)
    for y in range(S):
        t = y / S
        gd.line([(0, y), (S, y)], fill=tuple(int(BG[i] + (BG2[i] - BG[i]) * t) for i in range(3)) + (255,))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).ellipse([pad, pad, S - pad, S - pad], fill=255)
    img.paste(grad, (0, 0), mask)
    # glow under the line art
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    draw_mark(ImageDraw.Draw(glow), S, INK + (120,), S * 0.05, S * 0.034)
    img = Image.alpha_composite(img, glow.filter(ImageFilter.GaussianBlur(S * 0.02)))
    draw_mark(ImageDraw.Draw(img), S, INK + (255,), S * 0.03, S * 0.026)
    return img.resize((size, size), Image.LANCZOS)


def cube_glyph(size, color=(0, 0, 0, 255)):
    """The line art alone (transparent background) for small sizes like the menu bar: the
    ring fills the box, the cube is a bit smaller and has no nodes, so it stays crisp."""
    S = size * 8
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    big = Image.new("RGBA", (int(S / 0.8), int(S / 0.8)), (0, 0, 0, 0))   # ring spans ~84% of the box
    B = big.size[0]
    draw_mark(ImageDraw.Draw(big), B, color, B * 0.06, B * 0.045, with_nodes=False, cube_scale=0.92)
    off = (B - S) // 2
    img = big.crop((off, off, off + S, off + S))
    return img.resize((size, size), Image.LANCZOS)


SOURCE = HERE / "src" / "electron-1024.png"


def app_icon(size=1024):
    return Image.open(SOURCE).convert("RGBA").resize((size, size), Image.LANCZOS)


def glyph(size, color=(0, 0, 0, 255)):
    """The atom's light line art as a one-colour shape (alpha = how bright the line is),
    cropped so the atom fills the box."""
    im = Image.open(SOURCE).convert("RGBA")
    lum = im.convert("L")
    # lines are near-white cyan, the disc is dark: map brightness 90..200 to 0..255
    mask = lum.point(lambda v: max(0, min(255, int((v - 90) * 255 / 110))))
    mask = Image.composite(mask, Image.new("L", im.size, 0), im.getchannel("A"))
    box = mask.point(lambda v: 255 if v > 40 else 0).getbbox()
    side = max(box[2] - box[0], box[3] - box[1])
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    sq = (int(cx - side / 2), int(cy - side / 2), int(cx + side / 2), int(cy + side / 2))
    mask = mask.crop(sq).resize((size, size), Image.LANCZOS)
    out = Image.new("RGBA", (size, size), color[:3] + (0,))
    solid = Image.new("RGBA", (size, size), color)
    out.paste(solid, (0, 0), mask.point(lambda v: v * color[3] // 255))
    return out


def svg(color="currentColor"):
    S = 100
    c, R, pts, centre, edges = geometry(S)
    gap = 58
    x1, y1 = c + R * math.cos(math.radians(gap / 2)), c + R * math.sin(math.radians(gap / 2))
    x2, y2 = c + R * math.cos(math.radians(-gap / 2)), c + R * math.sin(math.radians(-gap / 2))
    f = lambda v: f"{v:.2f}"
    parts = [f'<path d="M{f(x1)} {f(y1)} A{f(R)} {f(R)} 0 1 1 {f(x2)} {f(y2)}" fill="none" stroke-width="6.5" stroke-linecap="round"/>']
    parts += [f'<line x1="{f(a[0])}" y1="{f(a[1])}" x2="{f(b[0])}" y2="{f(b[1])}" stroke-width="5.2" stroke-linecap="round"/>' for a, b in edges]
    nodes = [pts[0], pts[2], pts[4], centre, (x1, y1), (x2, y2)]
    parts += [f'<circle cx="{f(p[0])}" cy="{f(p[1])}" r="5" stroke="none"/>' for p in nodes]
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" stroke="{color}" fill="{color}">'
            + "".join(parts) + "</svg>")


if __name__ == "__main__":
    out = HERE / "out"
    out.mkdir(exist_ok=True)
    app_icon(1024).save(out / "icon-1024.png")
    glyph(36).save(out / "menubar@2x.png")        # 18 pt menu bar icon
    glyph(18).save(out / "menubar.png")
    glyph(128, (0, 0, 0, 255)).save(out / "mark-128.png")   # web: used as a CSS mask
    print("wrote", sorted(p.name for p in out.iterdir()))
