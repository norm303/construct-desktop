"""Builds double-clickable Mac shortcuts for Construct, each with its own icon:
Open, Start, Stop, Restart and Status. Output: shortcuts/dist/*.app (drag them anywhere).

    /opt/anaconda3/bin/python3 shortcuts/build.py      (needs Pillow for the icons)
"""
import math
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "branding"))
import logo   # Construct's icon
DIST = HERE / "dist"
AUTOSTART = ROOT / "autostart.sh"

# ---------------------------------------------------------------- the apps
STATUS_PY = r'''
import json, subprocess, urllib.request
def get(u):
    try: return json.load(urllib.request.urlopen(u, timeout=3))
    except Exception: return None
s = get("http://127.0.0.1:8800/api/status")
if not s:
    print("Construct is NOT running.\n\nClick Start Construct to start it."); raise SystemExit
up = lambda b: "running" if b else "NOT running"
lines = [f"Construct: running", f"Ollama (models): {up(s.get('ollama'))}",
         f"Models loaded: {', '.join(m['name'] for m in s.get('running', [])) or 'none'}",
         f"Models installed: {len(s.get('installed', []))}", "",
         f"CPU {s.get('cpu')}%   Memory {s.get('ram')}% of {s.get('ram_total_gb')} GB   Disk {s.get('disk')}% used",
         f"Up {round(s.get('uptime_s', 0) / 86400, 1)} days", "",
         "This Mac:  http://127.0.0.1:8800",
         "Home network:  http://" + (subprocess.run("ipconfig getifaddr en0 || ipconfig getifaddr en1", shell=True, capture_output=True, text=True).stdout.strip() or "(no Wi-Fi)") + ":8800",
         "Home network (by name):  http://Norms-MacBook-Air.local:8800",
         "Tailscale (phone, away):  https://norms-macbook-air.tail0fd6df.ts.net",
         "Tailscale (desktop apps):  http://norms-macbook-air.tail0fd6df.ts.net:8800"]
print("\n".join(lines))
'''

def q(s):  # AppleScript string literal
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'

WAIT_UP = ('repeat 40 times\n'
           '  try\n    do shell script "curl -sf -o /dev/null http://127.0.0.1:8800/api/status"\n    exit repeat\n'
           '  end try\n  delay 0.5\nend repeat')

APPS = {
    "Open Construct": ("open", '#2f6fdb', '#1d4fb0',
        'open location "http://127.0.0.1:8800"'),
    "Start Construct": ("play", '#2e9a5e', '#1d7343', f'''
try
  set msg to do shell script {q(str(AUTOSTART) + " on 2>&1")}
  display notification msg with title "Construct"
on error e
  display alert "Construct didn't start" message e as critical
end try'''),
    "Stop Construct": ("stop", '#c8503c', '#9b3424', f'''
display dialog "Stop Construct and its models?" & return & return & "It stays off, even after a restart, until you open Start Construct." buttons {{"Cancel", "Stop"}} default button "Stop" cancel button "Cancel" with title "Construct" with icon caution
do shell script {q(str(AUTOSTART) + " off 2>&1")}
display notification "Construct is stopped." with title "Construct"'''),
    "Restart Construct": ("restart", '#d9902b', '#a96a12', f'''
try
  do shell script "launchctl kickstart -k gui/$(id -u)/local.construct.ollama; launchctl kickstart -k gui/$(id -u)/local.construct.server"
on error
  display alert "Construct isn't set to run in the background" message "Open Start Construct first." as warning
  return
end try
{WAIT_UP}
display notification "Construct restarted." with title "Construct"'''),
    "Construct Status": ("status", '#5b6b86', '#3a465c', f'''
set info to do shell script "/Users/normwoo/Construct/.venv/bin/python -c " & quoted form of {q(STATUS_PY)}
set b to button returned of (display dialog info buttons {{"Open Construct", "OK"}} default button "OK" with title "Construct status")
if b is "Open Construct" then open location "http://127.0.0.1:8800"'''),
}

# ---------------------------------------------------------------- the icons
def hex2rgb(h):
    return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))

def draw_icon(glyph, top, bottom, size=1024):
    S = size * 4                       # draw big, scale down for smooth edges
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    # macOS-style rounded tile with a vertical gradient
    pad, r = int(S * 0.1), int(S * 0.18)
    grad = Image.new("RGBA", (S, S))
    gd = ImageDraw.Draw(grad)
    a, b = hex2rgb(top), hex2rgb(bottom)
    for y in range(S):
        t = y / S
        gd.line([(0, y), (S, y)], fill=tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3)) + (255,))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([pad, pad, S - pad, S - pad], r, fill=255)
    # soft shadow
    sh = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle([pad, pad + S * 0.012, S - pad, S - pad + S * 0.012], r, fill=(0, 0, 0, 70))
    img = Image.alpha_composite(img, sh)
    img.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(img)
    W = (255, 255, 255, 255)
    cx, cy = S / 2, S * 0.53
    if glyph == "mark":                # the app icon: Construct's own
        return logo.app_icon(size)
    # Construct's mark, small, top-left
    m = int(S * 0.15)
    img.alpha_composite(logo.glyph(m, (255, 255, 255, 235)), (int(pad + S * 0.05), int(pad + S * 0.05)))
    d = ImageDraw.Draw(img)
    u = S * 0.2                        # glyph scale
    if glyph == "play":
        d.polygon([(cx - u * 0.75, cy - u), (cx + u * 1.05, cy), (cx - u * 0.75, cy + u)], fill=W)
    elif glyph == "stop":
        d.rounded_rectangle([cx - u * 0.85, cy - u * 0.85, cx + u * 0.85, cy + u * 0.85], u * 0.18, fill=W)
    elif glyph == "restart":
        R, w = u * 1.0, u * 0.32
        end = 235                      # the arc runs clockwise from -45 degrees round to here
        d.arc([cx - R, cy - R, cx + R, cy + R], start=-45, end=end, fill=W, width=int(w))
        a = math.radians(end - 4)
        px, py = cx + (R - w / 2) * math.cos(a), cy + (R - w / 2) * math.sin(a)   # middle of the stroke
        tx, ty = -math.sin(a), math.cos(a)        # clockwise direction along the circle
        nx, ny = math.cos(a), math.sin(a)         # outward
        h = u * 0.62
        d.polygon([(px + tx * h, py + ty * h), (px + nx * h * 0.75, py + ny * h * 0.75),
                   (px - nx * h * 0.75, py - ny * h * 0.75)], fill=W)
    elif glyph == "status":
        w = u * 0.32                   # three meter bars
        for i, hgt in enumerate((0.9, 1.6, 1.25)):
            x = cx + (i - 1) * u * 0.75
            d.rounded_rectangle([x - w, cy + u * 0.95 - u * hgt, x + w, cy + u * 0.95], w * 0.4, fill=W)
    elif glyph == "open":
        R = u * 1.05                   # a chat bubble
        d.rounded_rectangle([cx - R, cy - R * 0.8, cx + R, cy + R * 0.55], R * 0.35, fill=W)
        d.polygon([(cx - R * 0.45, cy + R * 0.45), (cx - R * 0.6, cy + R * 1.05), (cx - R * 0.0, cy + R * 0.5)], fill=W)
        c = hex2rgb(top) + (255,)
        for k in (-1, 0, 1):
            dr = R * 0.13
            d.ellipse([cx + k * R * 0.45 - dr, cy - R * 0.12 - dr, cx + k * R * 0.45 + dr, cy - R * 0.12 + dr], fill=c)
    return img.resize((size, size), Image.LANCZOS)

def make_icns(img, out):
    with tempfile.TemporaryDirectory() as t:
        iconset = Path(t) / "icon.iconset"
        iconset.mkdir()
        for s in (16, 32, 128, 256, 512):
            img.resize((s, s), Image.LANCZOS).save(iconset / f"icon_{s}x{s}.png")
            img.resize((s * 2, s * 2), Image.LANCZOS).save(iconset / f"icon_{s}x{s}@2x.png")
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(out)], check=True)

# ---------------------------------------------------------------- build
def main():
    shutil.rmtree(DIST, ignore_errors=True)
    DIST.mkdir(parents=True)
    for name, (glyph, top, bottom, script) in APPS.items():
        app = DIST / f"{name}.app"
        with tempfile.NamedTemporaryFile("w", suffix=".applescript", delete=False) as f:
            f.write(script.strip() + "\n")
        subprocess.run(["osacompile", "-o", str(app), f.name], check=True)
        Path(f.name).unlink()
        res = app / "Contents" / "Resources"
        make_icns(draw_icon(glyph, top, bottom), res / "applet.icns")
        draw_icon(glyph, top, bottom, 256).save(HERE / f"{glyph}.png")   # previews
        subprocess.run(["codesign", "--force", "--deep", "-s", "-", str(app)], check=True,
                       capture_output=True)       # re-sign after swapping the icon
        app.touch()
        print("built", app.name)

if __name__ == "__main__":
    main()
