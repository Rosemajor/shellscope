from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets"
OUT.mkdir(parents=True, exist_ok=True)
S = 1024
im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle((0, 0, S - 1, S - 1), radius=232, fill="#4f46e5")
d.rounded_rectangle((196, 256, 828, 768), radius=72, fill="#1a1b26")
d.line([(328, 392), (448, 512), (328, 632)], fill="#f8fafc", width=58, joint="curve")
d.line([(512, 632), (680, 632)], fill="#a5b4fc", width=58)
im = im.resize((256, 256), Image.Resampling.LANCZOS)
im.save(OUT / "icon.png")
im.save(OUT / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print(OUT / "icon.ico")
