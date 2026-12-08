"""Generate MoneyPrinterProMaxPlus master PNG and web icon assets using Pillow."""

from __future__ import annotations

import argparse
from pathlib import Path
from PIL import Image, ImageDraw

BRANDING_DIR = Path(__file__).resolve().parent
MASTER_PNG = BRANDING_DIR / "icon-1024.png"
WEB_PUBLIC_DIR = BRANDING_DIR.parent / "web" / "public"

BG = (17, 19, 21)       # #111315
FRAME = (38, 43, 51)    # #262B33
GOLD = (242, 194, 0)    # #F2C200
WHITE = (243, 244, 246) # #F3F4F6


def render_master(output_path: Path = MASTER_PNG) -> None:
    size = 4096
    img = Image.new("RGB", (size, size), BG)
    draw = ImageDraw.Draw(img)

    draw.rounded_rectangle((360, 360, 3736, 3736), radius=240, outline=FRAME, width=32)
    draw.rounded_rectangle((840, 1080, 2560, 3360), radius=140, fill=WHITE)
    draw.rounded_rectangle((1016, 796, 2884, 3224), radius=196, fill=BG)
    draw.rounded_rectangle((1088, 868, 2812, 3152), radius=148, fill=GOLD)

    for y0 in (1146, 1666, 2186, 2706):
        draw.rounded_rectangle((1208, y0, 1320, y0 + 168), radius=28, fill=BG)
    for y0 in (1666, 2186, 2706):
        draw.rounded_rectangle((2580, y0, 2692, y0 + 168), radius=28, fill=BG)

    draw.polygon([(1680, 1580), (1680, 2440), (2400, 2010)], fill=BG)
    draw.rounded_rectangle((2420, 560, 3260, 1400), radius=168, fill=BG)
    draw.rounded_rectangle(
        (2508, 648, 3172, 1312), radius=118, fill=BG, outline=GOLD, width=56
    )
    draw.rounded_rectangle((2772, 796, 2908, 1164), radius=24, fill=WHITE)
    draw.rounded_rectangle((2656, 912, 3024, 1048), radius=24, fill=WHITE)

    final_img = img.resize((1024, 1024), Image.Resampling.LANCZOS)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    final_img.save(output_path, format="PNG", optimize=True)


def export_web_icons(master_path: Path = MASTER_PNG) -> None:
    WEB_PUBLIC_DIR.mkdir(parents=True, exist_ok=True)
    with Image.open(master_path) as master:
        master.resize((64, 64), Image.Resampling.LANCZOS).save(
            WEB_PUBLIC_DIR / "favicon.png", format="PNG", optimize=True
        )
        master.resize((192, 192), Image.Resampling.LANCZOS).save(
            WEB_PUBLIC_DIR / "logo.png", format="PNG", optimize=True
        )


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate MoneyPrinterProMaxPlus icons")
    parser.add_argument(
        "--web-only",
        action="store_true",
        help="Only export favicon.png and logo.png from existing icon-1024.png",
    )
    args = parser.parse_args()
    if not args.web_only or not MASTER_PNG.is_file():
        render_master(MASTER_PNG)
    export_web_icons(MASTER_PNG)
    print(f"Exported web icons from {MASTER_PNG} to {WEB_PUBLIC_DIR}")


if __name__ == "__main__":
    main()
