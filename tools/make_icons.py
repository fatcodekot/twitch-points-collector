"""Генерация иконок расширения 16/32/48/128 px.

Запуск из корня проекта:  python tools/make_icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "icons"
MASTER = 512


def hex_rgb(value: str):
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def diagonal_gradient(size, start, end):
    img = Image.new("RGB", (size, size))
    px = img.load()
    c1, c2 = hex_rgb(start), hex_rgb(end)
    denom = 2 * (size - 1)
    for y in range(size):
        for x in range(size):
            t = (x + y) / denom
            px[x, y] = tuple(round(c1[i] + (c2[i] - c1[i]) * t) for i in range(3))
    return img


def star(draw, cx, cy, r, fill):
    """Четырёхлучевая искра."""
    inner = r * 0.28
    pts = [
        (cx, cy - r), (cx + inner, cy - inner), (cx + r, cy), (cx + inner, cy + inner),
        (cx, cy + r), (cx - inner, cy + inner), (cx - r, cy), (cx - inner, cy - inner),
    ]
    draw.polygon(pts, fill=fill)


def build_master():
    # Фон: скруглённый квадрат с фиолетовым градиентом
    bg = diagonal_gradient(MASTER, "#a970ff", "#5c16c5")
    mask = Image.new("L", (MASTER, MASTER), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, MASTER - 1, MASTER - 1), radius=int(MASTER * 0.23), fill=255
    )
    img = Image.new("RGBA", (MASTER, MASTER), (0, 0, 0, 0))
    img.paste(bg, (0, 0), mask)

    # Мягкая тень под сундуком
    shadow = Image.new("RGBA", (MASTER, MASTER), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).ellipse((84, 356, 428, 492), fill=(24, 8, 64, 120))
    img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(20)))

    # Блик в верхней части фона (обрезаем по форме иконки)
    shine = Image.new("RGBA", (MASTER, MASTER), (0, 0, 0, 0))
    ImageDraw.Draw(shine).ellipse((40, -120, 420, 190), fill=(255, 255, 255, 34))
    shine = shine.filter(ImageFilter.GaussianBlur(36))
    shine.putalpha(Image.composite(shine.getchannel("A"), Image.new("L", (MASTER, MASTER), 0), mask))
    img.alpha_composite(shine)

    d = ImageDraw.Draw(img)

    # Крышка сундука
    d.rounded_rectangle((92, 136, 420, 264), radius=38, fill="#ffd166")
    d.rounded_rectangle((118, 154, 394, 170), radius=8, fill="#ffe39b")

    # Корпус сундука
    d.rounded_rectangle((92, 276, 420, 420), radius=30, fill="#f7a928")
    d.rounded_rectangle((118, 398, 394, 408), radius=5, fill="#e08e12")

    # Замок с замочной скважиной
    d.rounded_rectangle((212, 222, 300, 330), radius=22, fill="#fff4d6")
    d.ellipse((239, 250, 273, 284), fill="#6d28d9")
    d.rounded_rectangle((248, 272, 264, 306), radius=8, fill="#6d28d9")

    # Искры
    star(d, 432, 122, 30, (255, 255, 255, 235))
    star(d, 400, 86, 13, (255, 255, 255, 190))
    star(d, 84, 330, 11, (255, 255, 255, 150))

    return img


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    master = build_master()
    for size in (16, 32, 48, 128):
        icon = master.resize((size, size), Image.Resampling.LANCZOS)
        icon.save(OUT_DIR / f"icon{size}.png", optimize=True)
        print(f"icons/icon{size}.png")


if __name__ == "__main__":
    main()
