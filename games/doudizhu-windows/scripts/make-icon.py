#!/usr/bin/env python3
"""生成斗地主的 Windows 图标（build/icon.ico 与 build/icon.png）。

设计：深绿牌桌底 + 金色描边 + 三张扇形展开的纸牌（黑桃 / 红钻 / A），
不依赖中文字体，在任何系统上都能复现。
依赖：Pillow（pip install pillow）。在项目根目录执行：
    python3 scripts/make-icon.py
"""
import os

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "build")
SIZE = 512


def rounded(draw, box, radius, **kw):
    draw.rounded_rectangle(box, radius=radius, **kw)


def draw_spade(d, cx, cy, s, fill):
    # 黑桃：菱形尖朝上 + 两个下圆 + 柄
    d.polygon([(cx, cy - s), (cx + s * 0.85, cy + s * 0.25),
               (cx + s * 0.4, cy + s * 0.6), (cx - s * 0.4, cy + s * 0.6),
               (cx - s * 0.85, cy + s * 0.25)], fill=fill)
    d.ellipse([cx - s, cy + s * 0.05, cx - s * 0.05, cy + s * 0.95], fill=fill)
    d.ellipse([cx + s * 0.05, cy + s * 0.05, cx + s, cy + s * 0.95], fill=fill)
    d.polygon([(cx - s * 0.22, cy + s * 1.25), (cx + s * 0.22, cy + s * 1.25),
               (cx + s * 0.45, cy + s * 1.65), (cx - s * 0.45, cy + s * 1.65)], fill=fill)


def make_card(symbol, color, angle):
    card = Image.new("RGBA", (196, 276), (0, 0, 0, 0))
    d = ImageDraw.Draw(card)
    rounded(d, [4, 4, 192, 272], 20, fill=(255, 255, 255, 255), outline=(150, 155, 165, 255), width=3)
    if symbol == "diamond":
        cx, cy, s = 98, 132, 54
        d.polygon([(cx, cy - s), (cx + s * 0.75, cy), (cx, cy + s), (cx - s * 0.75, cy)], fill=color)
    elif symbol == "spade":
        draw_spade(d, 98, 126, 46, color)
    else:  # "A"
        try:
            font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 132)
        except Exception:
            font = ImageFont.load_default()
        d.text((98, 132), "A", font=font, fill=color, anchor="mm")
    return card.rotate(angle, expand=True, resample=Image.BICUBIC)


def main():
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    rounded(d, [14, 14, SIZE - 14, SIZE - 14], 84, fill=(11, 79, 54, 255))
    rounded(d, [30, 30, SIZE - 30, SIZE - 30], 72, outline=(245, 196, 81, 255), width=8)

    cards = [
        ("spade", (26, 26, 26, 255), 20, (150, 262)),
        ("diamond", (212, 0, 0, 255), 0, (256, 250)),
        ("A", (212, 0, 0, 255), -20, (362, 262)),
    ]
    for symbol, color, angle, center in cards:
        card = make_card(symbol, color, angle)
        img.alpha_composite(card, (center[0] - card.width // 2, center[1] - card.height // 2))

    # 中间金币圆点缀（成败/积分意象）
    d.ellipse([238, 392, 274, 428], fill=(245, 196, 81, 255), outline=(180, 130, 20, 255), width=3)

    os.makedirs(OUT_DIR, exist_ok=True)
    png_path = os.path.join(OUT_DIR, "icon.png")
    ico_path = os.path.join(OUT_DIR, "icon.ico")
    img.save(png_path)
    img.save(ico_path, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print(f"wrote {png_path}")
    print(f"wrote {ico_path}")


if __name__ == "__main__":
    main()
