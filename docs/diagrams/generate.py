"""
Draws the README's architecture picture as two static SVG files (light + dark):

    python docs/diagrams/generate.py

Writes docs/architecture-light.svg and docs/architecture-dark.svg. Run it again
whenever the architecture changes. No dependencies: plain Python and SVG text.

How it works (true isometric projection, 30 degrees):
  * every component is a box in a 3D grid (x, y, z), projected to the screen with
        sx = (x - y) * cos(30) * S,   sy = (x + y) * sin(30) * S - z * S
  * a box is three flat polygons: top (lightest), left (mid), right (darkest);
    that shading is what makes it look 3D
  * boxes are drawn back to front (smaller x + y first), so they overlap correctly
  * arrows follow the two grid directions and carry a small protocol label
"""

import math
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent          # the docs/ folder
S = 50                                                  # pixels per grid unit
C30, S30 = math.cos(math.radians(30)), math.sin(math.radians(30))

# ------------------------------------------------------------------ scene ---
# Layers: name, colour key, platform (x0, y0, x1, y1, z), which edge carries the label
LAYERS = [
    ("DATA", "data", (1.6, -4.0, 5.2, -0.7, 0.0), "right"),
    ("SERVER  ·  Python  ·  port 8443", "server", (0.0, 0.0, 10.0, 6.6, 0.0), "right"),
    ("CLIENTS  ·  browsers on the same Wi-Fi", "client", (0.0, 7.4, 10.0, 10.2, 0.0), "front"),
    ("OPTIONAL  ·  share.bat", "external", (11.0, 7.4, 14.6, 10.2, 0.0), "front"),
]
# Components: id, title, detail, colour key, (x, y, w, d, h)  -- names match the code
BOXES = [
    ("auth", "auth.py", "accounts · cookies", "server", (0.4, 0.4, 2.4, 1.4, 0.6)),
    ("net", "network.py", "LAN IP · QR · local CA", "server", (6.8, 0.4, 2.8, 1.4, 0.6)),
    ("core", "messaging.py", "check → store → ACK → deliver", "core", (0.4, 2.6, 5.8, 1.4, 0.75)),
    ("hub", "hub.py", "one queue per socket", "server", (6.8, 2.6, 2.8, 1.4, 0.75)),
    ("ws", "protocol_ws.py", "A: HSP/1.0", "server", (0.4, 4.8, 2.7, 1.4, 0.6)),
    ("http", "protocol_http.py", "B: HTTP + SSE", "server", (3.5, 4.8, 2.7, 1.4, 0.6)),
    ("metrics", "metrics.py", "live numbers", "server", (6.8, 4.8, 2.8, 1.4, 0.6)),
    ("phones", "Phones · app.html", "chat UI · outbox · AES-GCM", "client", (0.4, 7.8, 5.8, 1.8, 0.7)),
    ("dash", "Laptop · /dashboard", "metrics view", "client", (6.8, 7.8, 2.8, 1.8, 0.7)),
    ("tunnel", "cloudflared", "public HTTPS link", "external", (11.4, 7.9, 2.8, 1.6, 0.6)),
]
CYLINDERS = [("db", "SQLite", "handshake.db", "data", (3.4, -2.35, 1.15, 1.1))]   # centre x, y, radius, height

# Arrows: points on the grid (x, y), start/end heights, label, label position (segment index), main path?
ARROWS = [
    ([(1.75, 7.8), (1.75, 6.2)], 0.7, 0.6, "WSS · HSP", True),
    ([(4.85, 7.8), (4.85, 6.2)], 0.7, 0.6, "HTTPS · SSE", False),
    ([(8.2, 7.8), (8.2, 6.2)], 0.7, 0.6, "SSE", False),
    ([(1.75, 4.8), (1.75, 4.0)], 0.6, 0.75, "", True),
    ([(4.85, 4.8), (4.85, 4.0)], 0.6, 0.75, "", False),
    ([(6.2, 3.3), (6.8, 3.3)], 0.75, 0.75, "", False),
    ([(3.4, 2.6), (3.4, -1.2)], 0.75, 1.1, "SQL", True),
    ([(1.6, 0.4), (1.6, -2.35), (2.25, -2.35)], 0.6, 0.6, "SQL", False),
    ([(12.8, 7.9), (12.8, 5.5), (10.0, 5.5)], 0.6, 0.0, "→ :8443", False),
]

THEMES = {
    "light": {"bg": "#f8fafc", "text": "#0f172a", "muted": "#475569", "slab": 0.07, "stroke": "#94a3b8",
              "arrow": "#0f172a", "pill": "#ffffff", "top_mix": 0.62, "left_mix": 0.30, "right_mix": -0.05},
    "dark": {"bg": "#0d1117", "text": "#e6edf3", "muted": "#9da7b3", "slab": 0.10, "stroke": "#3d444d",
             "arrow": "#e6edf3", "pill": "#161b22", "top_mix": 0.55, "left_mix": 0.12, "right_mix": -0.25},
}
HUES = {"client": "#3b82f6", "server": "#8b5cf6", "core": "#f59e0b", "data": "#22c55e", "external": "#9ca3af"}


def mix(hex_color, amount):
    """amount > 0 mixes towards white, < 0 towards black."""
    r, g, b = (int(hex_color[i:i + 2], 16) for i in (1, 3, 5))
    target = 255 if amount > 0 else 0
    a = abs(amount)
    return "#%02x%02x%02x" % tuple(round(c + (target - c) * a) for c in (r, g, b))


def proj(x, y, z=0.0):
    return (x - y) * C30 * S, (x + y) * S30 * S - z * S


def pts(points):
    return " ".join(f"{px:.1f},{py:.1f}" for px, py in points)


def box_faces(x, y, w, d, h):
    p = lambda a, b, c: proj(a, b, c)
    top = [p(x, y, h), p(x + w, y, h), p(x + w, y + d, h), p(x, y + d, h)]
    left = [p(x, y + d, 0), p(x + w, y + d, 0), p(x + w, y + d, h), p(x, y + d, h)]   # faces the viewer, left
    right = [p(x + w, y, 0), p(x + w, y + d, 0), p(x + w, y + d, h), p(x + w, y, h)]  # faces the viewer, right
    return top, left, right


def esc(t):
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def render(theme_name):
    t = THEMES[theme_name]
    parts = []

    # platforms (layers): flat translucent slabs with a label at the front-left edge
    for label, hue, (x0, y0, x1, y1, z), edge in LAYERS:
        c = HUES[hue]
        slab = [proj(x0, y0, z), proj(x1, y0, z), proj(x1, y1, z), proj(x0, y1, z)]
        parts.append(f'<polygon points="{pts(slab)}" fill="{c}" fill-opacity="{t["slab"]}" stroke="{c}" stroke-opacity="0.45" stroke-width="1.2"/>')
        if edge == "front":     # along the front-left edge (the grid's x axis), just outside the slab
            lx, ly = proj(x0 + 0.15, y1 + 0.05, z)
            angle, dy = math.degrees(math.atan2(S30, C30)), 16
        else:                   # along the right edge (the grid's y axis), reading upwards
            lx, ly = proj(x1 + 0.05, min(y1 - 0.15, y0 + 4.6), z)   # start behind the front corner (arrows land there)
            angle, dy = -math.degrees(math.atan2(S30, C30)), 16
        parts.append(f'<text x="{lx:.1f}" y="{ly + dy:.1f}" transform="rotate({angle:.1f} {lx:.1f} {ly + dy:.1f})" '
                     f'font-size="12.5" font-weight="700" letter-spacing="1.2" fill="{c}">{esc(label)}</text>')

    # solids, back to front
    solids = [("box",) + b for b in BOXES] + [("cyl",) + c for c in CYLINDERS]
    def depth(s):
        g = s[5]
        return (g[0] + g[1]) if s[0] == "cyl" else (g[0] + g[2] / 2 + g[1] + g[3] / 2)
    for s in sorted(solids, key=depth):
        kind, cid, title, detail, hue, g = s
        base = HUES[hue]
        if kind == "box":
            x, y, w, d, h = g
            top, left, right = box_faces(x, y, w, d, h)
            parts.append(f'<polygon points="{pts(left)}" fill="{mix(base, t["left_mix"])}"/>')
            parts.append(f'<polygon points="{pts(right)}" fill="{mix(base, t["right_mix"])}"/>')
            glow = ' stroke="#fde68a" stroke-width="2"' if hue == "core" else ""
            parts.append(f'<polygon points="{pts(top)}" fill="{mix(base, t["top_mix"])}"{glow}/>')
            cx, cy = proj(x + w / 2, y + d / 2, h)
        else:
            x, y, r, h = g
            rx, ry = r * S * math.sqrt(2) * C30, r * S * math.sqrt(2) * S30
            bx, by = proj(x, y, 0)
            tx, ty = proj(x, y, h)
            side = (f"M{bx - rx:.1f},{ty:.1f} L{bx - rx:.1f},{by:.1f} A{rx:.1f},{ry:.1f} 0 0 0 {bx + rx:.1f},{by:.1f} "
                    f"L{bx + rx:.1f},{ty:.1f} Z")
            parts.append(f'<path d="{side}" fill="{mix(base, t["left_mix"])}"/>')
            parts.append(f'<ellipse cx="{tx:.1f}" cy="{ty:.1f}" rx="{rx:.1f}" ry="{ry:.1f}" fill="{mix(base, t["top_mix"])}"/>')
            cx, cy = tx, ty
        parts.append(f'<text x="{cx:.1f}" y="{cy - 2:.1f}" text-anchor="middle" font-size="13.5" font-weight="700" fill="#0b1020">{esc(title)}</text>')
        parts.append(f'<text x="{cx:.1f}" y="{cy + 13:.1f}" text-anchor="middle" font-size="11.5" fill="#1e293b">{esc(detail)}</text>')

    # arrows on top, then their label pills
    pills = []
    for path, z0, z1, label, main in ARROWS:
        n = len(path)
        zs = [z0 + (z1 - z0) * i / (n - 1) for i in range(n)]
        screen = [proj(x, y, z) for (x, y), z in zip(path, zs)]
        d = "M" + " L".join(f"{px:.1f},{py:.1f}" for px, py in screen)
        dash = ' stroke-dasharray="7 5"' if main else ""
        anim = '<animate attributeName="stroke-dashoffset" from="24" to="0" dur="0.9s" repeatCount="indefinite"/>' if main else ""
        width = 2.6 if main else 1.8
        parts.append(f'<path d="{d}" fill="none" stroke="{t["arrow"]}" stroke-width="{width}"{dash} marker-end="url(#head)">{anim}</path>')
        if label:
            (ax, ay), (bx, by) = screen[0], screen[1]
            mx, my = (ax + bx) / 2, (ay + by) / 2
            wpx = 7.2 * len(label) + 14
            pills.append(f'<rect x="{mx - wpx / 2:.1f}" y="{my - 10:.1f}" width="{wpx:.1f}" height="19" rx="9.5" fill="{t["pill"]}" stroke="{t["stroke"]}"/>'
                         f'<text x="{mx:.1f}" y="{my + 4:.1f}" text-anchor="middle" font-size="11.5" font-weight="700" fill="{t["text"]}">{esc(label)}</text>')
    parts += pills

    # frame everything: compute the bounds of all projected points
    xs, ys = [], []
    for _, _, (x0, y0, x1, y1, z), _ in LAYERS:
        for px, py in (proj(x0, y0, z), proj(x1, y0, z), proj(x1, y1, z), proj(x0, y1, z)):
            xs.append(px); ys.append(py)
    for *_, (x, y, w, d, h) in BOXES:
        for px, py in box_faces(x, y, w, d, h)[0]:
            xs.append(px); ys.append(py)
    minx, maxx, miny, maxy = min(xs) - 30, max(xs) + 30, min(ys) - 110, max(ys) + 40
    W, H = maxx - minx, maxy - miny

    header = (f'<text x="{minx + 24:.1f}" y="{miny + 40:.1f}" font-size="22" font-weight="800" fill="{t["text"]}">Handshake architecture</text>'
              f'<text x="{minx + 24:.1f}" y="{miny + 62:.1f}" font-size="13" fill="{t["muted"]}">Laptop = server, phones = clients, one Wi-Fi. Two protocols into one core.</text>')
    lx, ly = maxx - 260, miny + 22
    legend = (f'<g font-size="12" fill="{t["text"]}">'
              f'<rect x="{lx}" y="{ly}" width="236" height="92" rx="8" fill="{t["pill"]}" stroke="{t["stroke"]}"/>'
              f'<polygon points="{lx + 14},{ly + 22} {lx + 26},{ly + 15} {lx + 38},{ly + 22} {lx + 26},{ly + 29}" fill="{mix(HUES["server"], t["top_mix"])}"/>'
              f'<text x="{lx + 48}" y="{ly + 26}">box = Python module or client</text>'
              f'<ellipse cx="{lx + 26}" cy="{ly + 46}" rx="12" ry="6" fill="{mix(HUES["data"], t["top_mix"])}"/>'
              f'<text x="{lx + 48}" y="{ly + 50}">cylinder = database</text>'
              f'<path d="M{lx + 12},{ly + 72} L{lx + 40},{ly + 72}" stroke="{t["arrow"]}" stroke-width="2.4" stroke-dasharray="7 5"/>'
              f'<text x="{lx + 48}" y="{ly + 76}">moving = path of one message</text></g>')

    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{minx:.0f} {miny:.0f} {W:.0f} {H:.0f}" '
            f'font-family="system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif" role="img" aria-label="Handshake architecture">'
            f'<defs><marker id="head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            f'<path d="M0,0 L10,5 L0,10 z" fill="{t["arrow"]}"/></marker></defs>'
            f'<rect x="{minx:.0f}" y="{miny:.0f}" width="{W:.0f}" height="{H:.0f}" fill="{t["bg"]}"/>'
            + header + "".join(parts) + legend + "</svg>\n")


if __name__ == "__main__":
    for name in THEMES:
        path = OUT / f"architecture-{name}.svg"
        path.write_text(render(name), encoding="utf-8")
        print(f"wrote {path} ({path.stat().st_size // 1024} KB)")
