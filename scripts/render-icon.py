"""Render AGA's icons from the two master SVGs.

    build/icon.svg        navy ground: the app icon (exe, taskbar, desktop shortcut, Dock)
    build/icon-light.svg  white ground: for light pages and documents (README)

    python3 scripts/render-icon.py

Outputs:
    build/icon.png        1024x1024, full-detail icon
    build/icon.ico        16/24/32/48/64/128/256; 16-32 use the simplified "small" variant
    build/icon-light.png  1024x1024, the white-ground icon
    docs/logo-preview.png the icon at 256/64/32/16 px on light and dark backgrounds
    docs/logo-preview-light.png  the same for the white-ground icon

No SVG rasteriser is needed in WSL: the SVG is screenshotted by Windows headless Edge
(set AGA_EDGE to override its path, AGA_WIN_TMP for the Windows-visible scratch dir),
then downsampled with Pillow.

Variants are produced by injecting CSS into the page that hosts the SVG, so the master
stays a single file:
    full   as authored
    small  no glow/bloom/shadows, thicker bars (legible at 16-32 px)
    mark   the bars only on transparency (what web/src/Logo.tsx draws)
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SVG = ROOT / "build" / "icon.svg"
SVG_LIGHT = ROOT / "build" / "icon-light.svg"
EDGE = os.environ.get("AGA_EDGE", "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def win_tmp() -> Path:
    """A scratch dir Windows Edge can read: AGA_WIN_TMP, else %TEMP%\\aga-logo seen from WSL."""
    if os.environ.get("AGA_WIN_TMP"):
        return Path(os.environ["AGA_WIN_TMP"])
    try:
        # run from /mnt/c so cmd.exe doesn't warn about a UNC working directory; its output may be in the Windows code page
        temp = subprocess.run(["cmd.exe", "/c", "echo %TEMP%"], cwd="/mnt/c", capture_output=True, text=True, errors="replace", check=True).stdout.strip()
        return Path(subprocess.run(["wslpath", "-u", temp], capture_output=True, text=True, check=True).stdout.strip()) / "aga-logo"
    except (OSError, subprocess.CalledProcessError):
        sys.exit("Cannot find the Windows temp folder; set AGA_WIN_TMP to a /mnt/c/... directory.")


WIN_TMP = win_tmp()
S = 1024

VARIANTS = {
    "full": "",
    # small sizes: drop the soft effects, fatten the bars so 16 px still reads
    "small": ".fx{display:none} .ground rect{x:8px;y:8px;width:1008px;height:1008px;rx:232px} .shade{filter:none} .bar{stroke-width:126px} .mark{transform:scale(1.2);transform-origin:512px 512px}",
    "mark": ".ground,g.fx{display:none} .shade{filter:none}",
}


def winpath(p: Path) -> str:
    return subprocess.check_output(["wslpath", "-w", str(p)], text=True).strip()


def render(name: str, css: str, svg: Path = SVG) -> Image.Image:
    WIN_TMP.mkdir(parents=True, exist_ok=True)
    html = WIN_TMP / f"{name}.html"
    out = WIN_TMP / f"{name}.png"
    out.unlink(missing_ok=True)
    html.write_text(
        "<!doctype html><html><head><meta charset='utf-8'><style>"
        "html,body{margin:0;padding:0;background:transparent;overflow:hidden}"
        f"svg{{display:block;width:{S}px;height:{S}px}}{css}</style></head><body>"
        + svg.read_text(encoding="utf-8").split("?>")[-1]
        + "</body></html>",
        encoding="utf-8",
    )
    cmd = [
        EDGE, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
        "--default-background-color=00000000", f"--window-size={S},{S}",
        f"--user-data-dir={winpath(WIN_TMP / 'profile')}",
        f"--screenshot={winpath(out)}", "file:///" + winpath(html).replace("\\", "/"),
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
    img = Image.open(out).convert("RGBA")
    if img.size != (S, S):
        img = img.crop((0, 0, S, S))
    return img.copy()


def down(img: Image.Image, size: int) -> Image.Image:
    return img.resize((size, size), Image.LANCZOS, reducing_gap=3.0)


def font(px: int):
    for f in ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "C:/Windows/Fonts/segoeui.ttf"):
        if Path(f).exists():
            return ImageFont.truetype(f, px)
    return ImageFont.load_default()


def write_icns(img: Image.Image, path: Path):
    """Write a macOS .icns with PNG entries. (Pillow's writer gets the total length in the header wrong,
    and macOS then shows a blank app icon.)"""
    import io
    import struct
    entries = [(b"icp4", 16), (b"icp5", 32), (b"ic11", 32), (b"ic12", 64), (b"ic07", 128),
               (b"ic13", 256), (b"ic08", 256), (b"ic14", 512), (b"ic09", 512), (b"ic10", 1024)]
    body = b""
    for kind, size in entries:
        buf = io.BytesIO()
        img.resize((size, size), Image.LANCZOS).save(buf, "PNG", optimize=True)
        data = buf.getvalue()
        body += kind + struct.pack(">I", len(data) + 8) + data
    path.write_bytes(b"icns" + struct.pack(">I", len(body) + 8) + body)


def mac_icon(full: Image.Image) -> Image.Image:
    """Apple's icon grid: the rounded tile is 824 px wide on a 1024 canvas."""
    tile = full.resize((round(S * 824 / 928),) * 2, Image.LANCZOS)
    mac = Image.new("RGBA", (S, S))
    mac.alpha_composite(tile, ((S - tile.width) // 2, (S - tile.height) // 2))
    return mac


def preview(frames: dict, mark: Image.Image, path: Path):
    """Two panels (light / dark): icon at 256/64/32/16, the 16/32 frames zoomed, sidebar mark."""
    pad, gap = 48, 40
    sizes = [256, 64, 32, 16]
    panel_w = pad * 2 + sum(sizes) + gap * (len(sizes) - 1) + gap + 32 * 4 + gap + 16 * 8
    panel_h = pad * 2 + 256 + 70 + 60
    W, H = panel_w, panel_h * 2
    canvas = Image.new("RGBA", (W, H))
    label = font(15)
    small_label = font(13)
    bbox = mark.getbbox()
    mk = mark.crop(bbox)
    for row, (bg, fg) in enumerate([((246, 246, 244, 255), (40, 40, 48)), ((24, 24, 28, 255), (220, 220, 228))]):
        y0 = row * panel_h
        panel = Image.new("RGBA", (W, panel_h), bg)
        d = ImageDraw.Draw(panel)
        x = pad
        base = pad + 256  # bottom-align icons
        for s in sizes:
            im = frames[s]
            panel.alpha_composite(im, (x, base - s))
            d.text((x, base + 12), f"{s}px", fill=fg, font=label)
            x += s + gap
        # zoomed small frames (nearest neighbour) to judge pixel legibility
        x += gap // 2
        for s, z in ((32, 4), (16, 8)):
            zim = frames[s].resize((s * z, s * z), Image.NEAREST)
            panel.alpha_composite(zim, (x, base - s * z))
            d.text((x, base + 12), f"{s}px x{z}", fill=fg, font=label)
            x += s * z + gap
        # sidebar usage: transparent mark + wordmark at 22 px
        ty = base + 52
        for i, h in enumerate((22, 44)):
            w = round(mk.width * h / mk.height)
            m = mk.resize((w, h), Image.LANCZOS)
            mx = pad + i * 220
            panel.alpha_composite(m, (mx, ty))
            d.text((mx + w + 8, ty + h // 2), "AGA", fill=fg, font=font(round(h * 0.62)), anchor="lm")
        d.text((pad + 440, ty + 6), "sidebar mark (transparent) + wordmark", fill=fg, font=small_label)
        canvas.alpha_composite(panel, (0, y0))
    path.parent.mkdir(parents=True, exist_ok=True)
    canvas.convert("RGB").save(path, optimize=True)


def main():
    if not Path(EDGE).exists():
        sys.exit(f"Edge not found at {EDGE} (set AGA_EDGE)")
    imgs = {name: render(name, css) for name, css in VARIANTS.items()}
    full, small = imgs["full"], imgs["small"]

    full.save(ROOT / "build" / "icon.png", optimize=True)
    frames = {s: down(small if s <= 32 else full, s) for s in (16, 24, 32, 48, 64, 128, 256)}
    frames[256].save(
        ROOT / "build" / "icon.ico",
        sizes=[(s, s) for s in frames],
        append_images=[frames[s] for s in frames if s != 256],
    )
    # Linux：hicolor 的 512 尺寸（16–256 从 icon.ico 里取）
    down(full, 512).save(ROOT / "build" / "icon-512.png", optimize=True)
    # macOS：图标放在 Apple 的网格上（1024 画布里 824 的圆角方块），比 Windows 的图标小一圈
    mac = mac_icon(full)
    mac.save(ROOT / "build" / "icon-mac.png", optimize=True)
    write_icns(mac, ROOT / "build" / "icon.icns")
    preview(frames, imgs["mark"], ROOT / "docs" / "logo-preview.png")

    light = {name: render("light-" + name, css, SVG_LIGHT) for name, css in VARIANTS.items()}
    light["full"].save(ROOT / "build" / "icon-light.png", optimize=True)
    lframes = {s: down(light["small"] if s <= 32 else light["full"], s) for s in (16, 32, 64, 256)}
    preview(lframes, light["mark"], ROOT / "docs" / "logo-preview-light.png")
    if not os.environ.get("AGA_KEEP_TMP"):
        shutil.rmtree(WIN_TMP / "profile", ignore_errors=True)
    print("wrote build/icon.png, build/icon.ico, build/icon.icns, build/icon-mac.png, build/icon-light.png, docs/logo-preview.png, docs/logo-preview-light.png")


if __name__ == "__main__":
    main()
