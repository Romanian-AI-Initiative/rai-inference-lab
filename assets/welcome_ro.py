"""Regenerate with Python + Pillow on Windows: python assets/welcome_ro.py.
Pass a directory containing Segoe UI Regular and Semibold as the first argument
if the Windows fonts live elsewhere. No fonts are shipped with the app.
"""
from pathlib import Path
import sys
from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parents[1]
fonts = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('C:/Windows/Fonts')
art = Image.open(root / 'assets/RAI-Inference-Lab-Logo.png').convert('RGB')
assert art.size == (1570, 1001)
art = art.crop((264, 102, 1306, 918))
# Preserve the original monogram, divider glow and navy margins.
paint = ImageDraw.Draw(art)
for top, bottom in [(430, 560), (615, 815)]:
    paint.rectangle((0, top, art.width, bottom), fill='#07101f')


def line(text, centre, size, bold=False):
    font = ImageFont.truetype(str(fonts / ('seguisb.ttf' if bold else 'segoeui.ttf')), size)
    left, top, right, bottom = font.getbbox(text)
    width, height = right - left, bottom - top
    assert width <= 990, (text, width)
    mask = Image.new('L', (width, height))
    ImageDraw.Draw(mask).text((-left, -top), text, font=font, fill=255)
    silver = Image.linear_gradient('L').resize(mask.size)
    tint = Image.composite(Image.new('RGB', mask.size, '#aabfdd'),
                           Image.new('RGB', mask.size, '#f7faff'), silver)
    art.paste(tint, ((art.width - width) // 2, centre - height // 2), mask)


line('Laborator de Inferență', 491, 86, True)
line('Inițiativa Română pentru Inteligență Artificială', 661, 46)
line('Testează. Rulează. Evaluează. Construiește.', 759, 44)
art.save(root / 'server/branding/welcome-ro.webp', quality=94)
