"""Run with Python + Pillow only when replacing the source PNG. Review crop boxes first."""
from pathlib import Path
from PIL import Image, ImageDraw

source = Path(__file__).with_name('RAI-Inference-Lab-Logo.png')
# Shared by Vite imports and the script-free login page in the gateway image.
out = source.parents[1] / 'server' / 'branding'
out.mkdir(exist_ok=True)
logo = Image.open(source).convert('RGB')
if logo.size != (1570, 1001):
    raise ValueError('Update the artwork crop coordinates for this source size.')

# Trim only the outer navy margin; keep both lines below the divider.
logo.crop((264, 102, 1306, 918)).save(out / 'welcome.webp', quality=94)
logo.crop((305, 134, 1265, 534)).resize((360, 150), Image.Resampling.LANCZOS).save(out / 'rai.png')

# Isolate the A at its junction with the R, retaining the original diagonal bar.
navy = logo.getpixel((20, 20))
icon = Image.new('RGB', (500, 500), navy)
icon.paste(logo.crop((660, 80, 1140, 534)))
ImageDraw.Draw(icon).polygon([(0, 0), (0, 454), (38, 454), (56, 420), (56, 0)], navy)
for size, name in [(32, 'favicon'), (180, 'app-icon')]:
    icon.resize((size, size), Image.Resampling.LANCZOS).save(out / f'{name}.png')
