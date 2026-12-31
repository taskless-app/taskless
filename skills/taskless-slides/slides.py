"""Слайды 1280×720 без браузера.

Один вызов рисует фигуру дважды: в SVG (страница index.html) и в картинку
(проверка глазами и PDF). Поэтому на картинке видно то же, что увидит человек.
Нужны Python 3.9+, Pillow и curl. Пример целиком — example.py рядом.

Координаты: x слева направо 0…1280, y сверху вниз 0…720. У текста y — базовая
линия. Поля по бокам 64, заголовок начинается на y=140, содержание 276…654.
Заняты: строка бренда, раздела и номера слайда y<64, кнопки перехода на странице
справа внизу x>1150, y>655. Сноска: text(64, 686, …, 17).

Методы слайда (s = d.slide("blue", "Раздел")):
  s.title(текст, size=60, width=1100, y=140, max_lines=2)   → y под заголовком
  s.para(x, y, ширина, текст, size, weight, цвет, max_lines) → y следующей строки
  s.text(x, y, строка, size, weight, цвет, align)    align: l, r или m
  s.rect(x, y, w, h, радиус, заливка, line=рамка, lw=3)
  s.circle(x, y, r, заливка, line=рамка)      s.ellipse(x, y, rx, ry, заливка)
  s.polygon([(x, y), …], заливка)             s.line([(x, y), …], цвет, lw)
  s.arrow(x, y, длина, цвет)                  s.check(x, y)   s.cross(x, y)
  s.icon(имя, x, y, размер, цвет, акцент)     имена: python3 slides.py icons
  s.photo(файл, x, y, w, h, радиус, focus=(.5, .5))
  s.person(x, y, k)                           s.sticker(x, y, текст, угол)
Цвета текста слайда: s.ink, s.soft. Стили: COLOR, CALM или свой такой же словарь.
"""
import base64, io, json, math, os, re, subprocess, sys, zipfile
from html import escape
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:
    sys.exit("Нет Pillow. Поставь в отдельное окружение: python3 -m venv .venv && .venv/bin/pip install pillow")

W, H, K = 1280, 720, 3
INK, WHITE, PAPER = "#0b131b", "#ffffff", "#f4f1ea"
BLUE, AMBER, GREEN, CORAL = "#53a6ff", "#ffc34d", "#86dba0", "#ff7a5c"

# Стиль: шрифт из Google Fonts и фоны «имя: (фон, текст, тихий текст)».
COLOR = {
    "font": "Onest", "title_weight": 800, "track": 0,
    "bgs": {
        "blue": (BLUE, INK, "#16222d"), "amber": (AMBER, INK, "#3a3322"), "green": (GREEN, INK, "#1f3327"),
        "paper": (PAPER, INK, "#5a6067"), "night": (INK, WHITE, "#a9b4bf"),
    },
}
CALM = {
    "font": "Onest", "title_weight": 600, "track": -0.025,
    "bgs": {"dark": ("#0a1017", "#e5e8ec", "#98a1ab"), "light": ("#f7f7f5", "#14181d", "#5c646d")},
}

CACHE = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "taskless-slides"
ICONS = json.loads((Path(__file__).parent / "icons.json").read_text(encoding="utf-8"))
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36"


def fetch(url, *args):
    return subprocess.run(["curl", "-fsSL", *args, url], check=True, stdout=subprocess.PIPE).stdout


def css_url(family, weights):
    return f"https://fonts.googleapis.com/css2?family={family.replace(' ', '+')}:wght@{';'.join(map(str, weights))}&display=swap"


def luminance(c):
    v = [x / 255 for x in (c if isinstance(c, tuple) else rgb(c))]
    v = [x / 12.92 if x <= .03928 else ((x + .055) / 1.055) ** 2.4 for x in v]
    return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]


def rgb(c):
    return tuple(int(c[i:i + 2], 16) for i in (1, 3, 5))


def contrast(a, b):
    a, b = sorted((luminance(a), luminance(b)), reverse=True)
    return (a + .05) / (b + .05)


def mix(a, b, t):
    """Цвет между a и b: t=0 — a, t=1 — b."""
    return "#%02x%02x%02x" % tuple(round(p + (q - p) * t) for p, q in zip(rgb(a), rgb(b)))


# --- контуры иконок -------------------------------------------------------

def flatten(d):
    """SVG path → ломаные. Понимает M L H V C S A Z, других в наборе иконок нет."""
    num, flag, cmd = re.compile(r"[\s,]*([-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?)"), re.compile(r"[\s,]*([01])"), re.compile(r"[\s,]*([A-Za-z])")
    pos, out, cur, x, y, sx, sy, c, ctrl = 0, [], [], 0, 0, 0, 0, "", None

    def take(rx, to):
        nonlocal pos
        m = rx.match(d, pos)
        pos = m.end()
        return to(m[1])

    while d[pos:].strip(" ,\n"):
        m = cmd.match(d, pos)
        if m:
            c, pos = m[1], m.end()
        up, n = c.upper(), lambda: take(num, float)
        ox, oy = (x, y) if c.islower() else (0, 0)
        last = None
        if up == "M":
            x, y = ox + n(), oy + n()
            cur = [(x, y)]
            out.append(cur)
            sx, sy, c = x, y, "l" if c == "m" else "L"
        elif up == "L":
            x, y = ox + n(), oy + n()
            cur.append((x, y))
        elif up == "H":
            x = ox + n()
            cur.append((x, y))
        elif up == "V":
            y = oy + n()
            cur.append((x, y))
        elif up in "CS":
            x1, y1 = (ox + n(), oy + n()) if up == "C" else ((2 * x - ctrl[0], 2 * y - ctrl[1]) if ctrl else (x, y))
            x2, y2, x3, y3 = ox + n(), oy + n(), ox + n(), oy + n()
            for i in range(1, 25):
                t, q = i / 24, 1 - i / 24
                cur.append((q**3 * x + 3 * q * q * t * x1 + 3 * q * t * t * x2 + t**3 * x3, q**3 * y + 3 * q * q * t * y1 + 3 * q * t * t * y2 + t**3 * y3))
            x, y, last = x3, y3, (x2, y2)
        elif up == "A":
            rx, ry, ph = n(), n(), math.radians(n())
            large, sweep = take(flag, int), take(flag, int)
            ex, ey = ox + n(), oy + n()
            cp, sp = math.cos(ph), math.sin(ph)
            dx, dy = (x - ex) / 2, (y - ey) / 2
            u, v = cp * dx + sp * dy, -sp * dx + cp * dy
            k = (u / rx) ** 2 + (v / ry) ** 2
            if k > 1:
                rx, ry = rx * k**.5, ry * k**.5
            den = (rx * v) ** 2 + (ry * u) ** 2
            if den:
                q = (max(0, (rx * ry) ** 2 - den) / den) ** .5 * (1 if large != sweep else -1)
                cu, cv = q * rx * v / ry, -q * ry * u / rx
                cx, cy = cp * cu - sp * cv + (x + ex) / 2, sp * cu + cp * cv + (y + ey) / 2
                a, b = math.atan2((v - cv) / ry, (u - cu) / rx), math.atan2((-v - cv) / ry, (-u - cu) / rx)
                span = b - a
                if sweep and span < 0:
                    span += 2 * math.pi
                if not sweep and span > 0:
                    span -= 2 * math.pi
                for i in range(1, 25):
                    t = a + span * i / 24
                    cur.append((cx + rx * math.cos(t) * cp - ry * math.sin(t) * sp, cy + rx * math.cos(t) * sp + ry * math.sin(t) * cp))
            x, y = ex, ey
        elif up == "Z":
            x, y = sx, sy
            cur.append((x, y))
            cur = [(x, y)]
            out.append(cur)
        else:
            raise ValueError(f"команда {c} в контуре")
        ctrl = last
    return [p for p in out if len(p) > 1]


def shape_path(e):
    if e["t"] == "path":
        return flatten(e["d"])
    if e["t"] == "circle":
        x, y, r = (float(e[k]) for k in ("cx", "cy", "r"))
        return [[(x + r * math.cos(i * math.pi / 40), y + r * math.sin(i * math.pi / 40)) for i in range(81)]]
    x, y, w, h, r = (float(e.get(k, 0)) for k in ("x", "y", "width", "height", "rx"))
    arc = f"A{r} {r} 0 0 1 " if r else "L"
    return flatten(f"M{x + r} {y}H{x + w - r}{arc}{x + w} {y + r}V{y + h - r}{arc}{x + w - r} {y + h}H{x + r}{arc}{x} {y + h - r}V{y + r}{arc}{x + r} {y}Z")


def dashed(paths, dash, offset):
    """Режет ломаные по stroke-dasharray, где вся длина контура — 100."""
    dense = []
    for p in paths:
        q = [p[0]]
        for a, b in zip(p, p[1:]):
            n = max(1, int(math.dist(a, b) / .2))
            q += [(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n) for i in range(1, n + 1)]
        dense.append(q)
    total = sum(math.dist(a, b) for p in dense for a, b in zip(p, p[1:])) or 1
    dash = dash if len(dash) % 2 == 0 else dash * 2
    out, run = [], 0
    for p in dense:
        cur = []
        for a, b in zip(p, p[1:]):
            at, on = (run / total * 100 + offset) % sum(dash), False
            for i, d in enumerate(dash):
                if at < d:
                    on = i % 2 == 0
                    break
                at -= d
            if on:
                cur = cur or [a]
                cur.append(b)
            elif cur:
                out.append(cur)
                cur = []
            run += math.dist(a, b)
        if cur:
            out.append(cur)
    return out


# --- слайд ----------------------------------------------------------------

class Slide:
    def __init__(s, deck, bg, section, n):
        s.deck, s.n, s.section, s.stickers = deck, n, section, 0
        s.bg, s.ink, s.soft = deck.style["bgs"][bg]
        s.im = Image.new("RGB", (W * K, H * K), s.bg)
        s.d = ImageDraw.Draw(s.im)
        s.svg, s.boxes, s.extent, s.name = [], [], [W, H, 0, 0], section
        left = 64
        if deck.logo:
            lw = s.photo(deck.logo, 64, 30, h=34)
            left += lw + 12
        s.text(left, 54, deck.brand, 18, 700, s.ink)
        # Номер сверху: внизу справа на странице лежат кнопки перехода.
        s.text(W - 104, 54, section, 17, 500, s.soft, "r")
        s.text(W - 64, 54, f"{n:02d}", 17, 700, s.ink, "r")
        s.extent = [W, H, 0, 0]

    def warn(s, what, text=""):
        s.deck.problems.append(f"слайд {s.n}: {what}" + (f" — «{text}»" if text else ""))

    def _seen(s, x0, y0, x1, y1, shape=True):
        """Запоминает занятое место и ловит фигуру поверх уже написанного текста."""
        e = s.extent
        if y0 < 660:  # сноска внизу не считается содержанием
            s.extent = [min(e[0], x0), min(e[1], y0), max(e[2], x1), max(e[3], y1)]
        if shape:
            for a, b, c, d, t in s.boxes:
                if min(x1, c) - max(x0, a) > 3 and min(y1, d) - max(y0, b) > 3:
                    s.warn("фигура закрыла текст", t)

    def rect(s, x, y, w, h, r=0, fill=None, line=None, lw=3):
        s._seen(x, y, x + w, y + h, bool(fill))
        r = min(r, w / 2, h / 2)
        s.d.rounded_rectangle([x * K, y * K, (x + w) * K - 1, (y + h) * K - 1], r * K, fill=fill, outline=line, width=round(lw * K) if line else 0)
        i = lw / 2 if line else 0
        s.svg.append(f'<rect x="{x + i:g}" y="{y + i:g}" width="{w - 2 * i:g}" height="{h - 2 * i:g}" rx="{max(0, r - i):g}" fill="{fill or "none"}"' + (f' stroke="{line}" stroke-width="{lw}"' if line else "") + "/>")

    def circle(s, x, y, r, fill=None, line=None, lw=4):
        s._seen(x - r * .7, y - r * .7, x + r * .7, y + r * .7, bool(fill))
        s.d.ellipse([(x - r) * K, (y - r) * K, (x + r) * K, (y + r) * K], fill=fill, outline=line, width=round(lw * K) if line else 0)
        s.svg.append(f'<circle cx="{x:g}" cy="{y:g}" r="{r - (lw / 2 if line else 0):g}" fill="{fill or "none"}"' + (f' stroke="{line}" stroke-width="{lw}"' if line else "") + "/>")

    def ellipse(s, x, y, rx, ry, fill):
        s._seen(x - rx * .7, y - ry * .7, x + rx * .7, y + ry * .7)
        s.d.ellipse([(x - rx) * K, (y - ry) * K, (x + rx) * K, (y + ry) * K], fill=fill)
        s.svg.append(f'<ellipse cx="{x:g}" cy="{y:g}" rx="{rx:g}" ry="{ry:g}" fill="{fill}"/>')

    def polygon(s, pts, fill):
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        s._seen(min(xs), min(ys), max(xs), max(ys))
        s.d.polygon([(a * K, b * K) for a, b in pts], fill=fill)
        s.svg.append(f'<polygon points="{" ".join(f"{a:g},{b:g}" for a, b in pts)}" fill="{fill}"/>')

    def _stroke(s, pts, color, lw):
        q = [(a * K, b * K) for a, b in pts]
        w = max(1, round(lw * K))
        s.d.line(q, fill=color, width=w)
        r = (w - 1) / 2  # на полпикселя больше — и на концах видны шарики
        for i, (a, b) in enumerate(q):
            c = r if i in (0, len(q) - 1) else r - 1.5  # на изгибах чуть меньше, чтобы край был ровным
            if c > 0:
                s.d.ellipse([a - c, b - c, a + c, b + c], fill=color)

    def line(s, pts, color, lw=5):
        """Ломаная по точкам [(x, y), …] с круглыми концами."""
        for a, b in zip(pts, pts[1:]):
            n = max(1, int(math.dist(a, b) / 6))
            for i in range(n + 1):
                px, py = a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n
                hit = next((t for x0, y0, x1, y1, t in s.boxes if x0 < px < x1 and y0 < py < y1), None)
                if hit:
                    break
            if hit:
                s.warn("линия идёт по тексту", hit)
                break
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        s._seen(min(xs), min(ys), max(xs), max(ys), False)
        s._stroke(pts, color, lw)
        s.svg.append(f'<polyline points="{" ".join(f"{a:g},{b:g}" for a, b in pts)}" fill="none" stroke="{color}" stroke-width="{lw}" stroke-linecap="round" stroke-linejoin="round"/>')

    def arrow(s, x, y, length, color, lw=5):
        s.line([(x, y), (x + length, y)], color, lw)
        s.line([(x + length - 11, y - 11), (x + length, y), (x + length - 11, y + 11)], color, lw)

    def check(s, x, y, color=GREEN, r=15):
        s.line([(x - r * .8, y), (x - r * .2, y + r * .6), (x + r * .85, y - r * .6)], color, r * .3)

    def cross(s, x, y, color=CORAL, r=15):
        q = r * .6
        s.line([(x - q, y - q), (x + q, y + q)], color, r * .3)
        s.line([(x - q, y + q), (x + q, y - q)], color, r * .3)

    def person(s, x, y, k=1, skin=CORAL, shirt=INK):
        """Человек из круга и плеч. x, y — центр головы, при k=1 высота 182."""
        s.circle(x, y, 44 * k, skin)
        s.rect(x - 68 * k, y + 54 * k, 136 * k, 84 * k, 40 * k, shirt)

    def icon(s, name, x, y, size, color=None, accent=None, lw=None):
        """Иконка Tacet, x, y — центр. Список имён: python3 slides.py icons."""
        if name not in ICONS:
            near = [n for n in ICONS if name.split("-")[0] in n]
            raise SystemExit(f"Нет иконки «{name}». Похожие: {', '.join(near) or 'смотри python3 slides.py icons'}")
        color, u = color or s.ink, size / 24
        accent, lw = accent or color, lw or 1.5 * u**.45
        left, top, out = x - size / 2, y - size / 2, []
        s._seen(left, top, left + size, top + size)
        for e in ICONS[name]:
            c = accent if e.get("a") else color
            keys = {k: v for k, v in e.items() if k not in "tafso"}
            attrs = " ".join(f'{k}="{v}"' for k, v in keys.items())
            if e.get("f"):
                r = max(float(e["r"]), lw / u * .6)
                cx, cy = left + float(e["cx"]) * u, top + float(e["cy"]) * u
                s.d.ellipse([(cx - r * u) * K, (cy - r * u) * K, (cx + r * u) * K, (cy + r * u) * K], fill=c)
                out.append(f'<circle cx="{e["cx"]}" cy="{e["cy"]}" r="{r:.2f}" fill="{c}"/>')
                continue
            paths = shape_path(e)
            if "s" in e:
                paths = dashed(paths, [float(v) for v in e["s"].split()], e.get("o", 0))
            for p in paths:
                s._stroke([(left + a * u, top + b * u) for a, b in p], c, lw)
            dash = f' pathLength="100" stroke-dasharray="{e["s"]}"' + (f' stroke-dashoffset="{e["o"]:g}"' if "o" in e else "") if "s" in e else ""
            out.append(f'<{e["t"]} {attrs} stroke="{c}"{dash}/>')
        s.svg.append(f'<g transform="translate({left:g} {top:g}) scale({u:g})" fill="none" stroke-width="{lw / u:.3f}" stroke-linecap="round" stroke-linejoin="round">{"".join(out)}</g>')

    def photo(s, path, x, y, w=None, h=None, r=0, focus=(.5, .5)):
        """Картинка из файла. Заданы w и h — кадрируется, focus — что держать в центре."""
        im = Image.open(path).convert("RGBA")
        w = w or h * im.width / im.height
        h = h or w * im.height / im.width
        k = max(w / im.width, h / im.height)
        cw, ch = w / k, h / k
        a, b = (im.width - cw) * focus[0], (im.height - ch) * focus[1]
        im = im.resize((round(w * K), round(h * K)), Image.LANCZOS, box=(a, b, a + cw, b + ch))
        s._seen(x, y, x + w, y + h)
        m = Image.new("L", im.size, 0)
        ImageDraw.Draw(m).rounded_rectangle([0, 0, im.width - 1, im.height - 1], r * K, fill=255)
        s.im.paste(im, (round(x * K), round(y * K)), Image.composite(im.getchannel("A"), Image.new("L", im.size, 0), m))
        buf, solid = io.BytesIO(), im.getchannel("A").getextrema()[0] == 255
        im.convert("RGB").save(buf, "JPEG", quality=86) if solid else im.save(buf, "PNG")
        cid = f"p{s.n}-{len(s.svg)}"
        s.svg.append(f'<clipPath id="{cid}"><rect x="{x:g}" y="{y:g}" width="{w:g}" height="{h:g}" rx="{r}"/></clipPath><image x="{x:g}" y="{y:g}" width="{w:g}" height="{h:g}" clip-path="url(#{cid})" href="data:image/{"jpeg" if solid else "png"};base64,{base64.b64encode(buf.getvalue()).decode()}"/>')
        return w

    # --- текст

    def text(s, x, y, txt, size, weight=500, fill=None, align="l"):
        """Одна строка. align: l — от x вправо, r — до x, m — по центру x."""
        fill, w = fill or s.ink, s.deck.width(txt, size, weight)
        x0 = {"l": x, "r": x - w, "m": x - w / 2}[align]
        box = (x0, y - size * .74, x0 + w, y + size * .2, txt)
        if x0 < 40 or x0 + w > W - 40 or y > H - 20 or y - size * .74 < 20:
            s.warn("текст у края или за краем", txt)
        elif x0 < 63 or x0 + w > W - 63:
            s.warn("текст зашёл на поле 64", txt)
        if size < 15:
            s.warn(f"мелко, {size} px", txt)
        if any(min(box[2], b[2]) - max(x0, b[0]) > 3 and min(box[3], b[3]) - max(box[1], b[1]) > 3 for b in s.boxes):
            s.warn("текст налез на текст", txt)
        area = s.im.crop((max(0, int(x0 * K)), max(0, int(box[1] * K)), min(W * K, int(box[2] * K) + 1), min(H * K, int(box[3] * K) + 1)))
        if area.width and area.height:
            area = area.resize((min(80, area.width), min(20, area.height)), Image.NEAREST)
            colors = [c for n, c in area.getcolors(1600) if n > area.width * area.height * .06]
            worst = min((contrast(fill, c) for c in colors), default=21)
            if worst < (3 if size >= 32 else 4.5):
                s.warn(f"слабый контраст {worst:.1f}", txt)
        s.boxes.append(box)
        s._seen(*box[:4], False)
        font, k = s.deck.font(size, weight), s.deck.tracking(size)
        if k:
            for i, ch in enumerate(txt):
                s.d.text(((x0 + k * i) * K + font.getlength(txt[:i + 1]) - font.getlength(ch), y * K), ch, font=font, fill=fill, anchor="ls")
        else:
            s.d.text((x0 * K, y * K), txt, font=font, fill=fill, anchor="ls")
        s.svg.append(f'<text x="{x0:.1f}" y="{y:g}" font-size="{size}" font-weight="{weight}" fill="{fill}"' + (f' letter-spacing="{k:.2f}"' if k else "") + f">{escape(txt)}</text>")
        s.deck.used[weight] = s.deck.used.get(weight, set()) | set(txt)

    def para(s, x, y, width, txt, size, weight=500, fill=None, lh=1.35, max_lines=9, align="l"):
        """Абзац с переносом по ширине. Возвращает y следующей строки."""
        lines = s.deck.wrap(txt, size, weight, width)
        if len(lines) > 1 and " " not in lines[-1] and "\n" not in txt:
            s.warn("последняя строка из одного слова", txt)
        if len(lines) > max_lines:
            s.warn(f"{len(lines)} строк вместо {max_lines}", txt)
        for q in lines:
            if s.deck.width(q, size, weight) > width + 1:
                s.warn("слово шире колонки", q)
            s.text(x, y, q, size, weight, fill, align)
            y += size * lh
        return y

    def title(s, txt, size=60, width=1100, y=140, max_lines=2):
        s.name = txt.replace("\n", " ")
        return s.para(64, y, width, txt, size, s.deck.style["title_weight"], s.ink, 1.08, max_lines)

    def sticker(s, x, y, txt, angle=-5, bg=INK, fg=WHITE, size=25):
        """Наклонная плашка, x, y — центр. Одна на презентацию, обычно на обложке."""
        s.stickers += 1
        w, h = s.deck.width(txt, size, 700) + 44, size * 2.1
        if contrast(bg, fg) < 4.5:
            s.warn("слабый контраст", txt)
        half = (w * math.cos(math.radians(angle)) + h * abs(math.sin(math.radians(angle)))) / 2
        if x - half < 20 or x + half > W - 20:
            s.warn("стикер за краем", txt)
        s._seen(x - w / 2, y - h / 2, x + w / 2, y + h / 2)
        layer = Image.new("RGBA", s.im.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        d.rounded_rectangle([(x - w / 2) * K, (y - h / 2) * K, (x + w / 2) * K, (y + h / 2) * K], 14 * K, fill=bg)
        d.text((x * K, (y + size * .35) * K), txt, font=s.deck.font(size, 700), fill=fg, anchor="ms")
        layer = layer.rotate(-angle, center=(x * K, y * K), resample=Image.BICUBIC)
        s.im.paste(layer, (0, 0), layer)
        s.svg.append(f'<g transform="rotate({angle} {x} {y})"><rect x="{x - w / 2:g}" y="{y - h / 2:g}" width="{w:g}" height="{h:g}" rx="14" fill="{bg}"/><text x="{x}" y="{y + size * .35:g}" font-size="{size}" font-weight="700" fill="{fg}" text-anchor="middle">{escape(txt)}</text></g>')
        s.deck.used[700] = s.deck.used.get(700, set()) | set(txt)


# --- презентация ----------------------------------------------------------

class Deck:
    def __init__(d, title, brand="", style=COLOR, logo=None, lang="ru"):
        d.name, d.brand, d.style, d.logo, d.lang = title, brand, style, logo, lang
        d.slides, d.problems, d.used, d._fonts = [], [], {}, {}

    def slide(d, bg, section=""):
        d.slides.append(Slide(d, bg, section, len(d.slides) + 1))
        return d.slides[-1]

    def font(d, size, weight):
        if (size, weight) not in d._fonts:
            f = CACHE / f"{d.style['font'].replace(' ', '')}-{weight}.ttf"
            if not f.exists():
                # Без User-Agent браузера Google отдаёт полный TTF, его понимает Pillow.
                data = fetch(re.search(r"url\((.*?)\)", fetch(css_url(d.style["font"], [weight])).decode())[1])
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_bytes(data)
            d._fonts[size, weight] = ImageFont.truetype(str(f), round(size * K))
        return d._fonts[size, weight]

    def tracking(d, size):
        return size * d.style.get("track", 0) if size >= 40 else 0

    def width(d, txt, size, weight):
        return d.font(size, weight).getlength(txt) / K + d.tracking(size) * max(0, len(txt) - 1)

    def wrap(d, txt, size, weight, width):
        # Предлог или союз держится за следующее слово и не висит в конце строки.
        txt = re.sub(r"(?<![^\s\u00a0])([А-Яа-яё]{1,2}|для|без|при|под|над|про|или|что|как|через|перед|чтобы) ", "\\1\u00a0", txt, flags=re.I)
        out = []
        for part in txt.split("\n"):
            cur = ""
            for word in part.split(" "):
                t = (cur + " " + word).strip()
                if cur and d.width(t, size, weight) > width:
                    out.append(cur)
                    cur = word
                else:
                    cur = t
            out.append(cur)
        return [q.replace("\u00a0", " ") for q in out]

    def web_fonts(d):
        """Только нужные начертания и наборы букв, вшитые в страницу."""
        chars = {ord(c) for v in d.used.values() for c in v}
        css, faces = fetch(css_url(d.style["font"], sorted(d.used)), "-A", UA).decode(), {}
        for block in re.findall(r"@font-face \{(.*?)\}", css, re.S):
            url, weight = re.search(r"url\((.*?)\)", block)[1], int(re.search(r"font-weight: (\d+)", block)[1])
            area = re.search(r"unicode-range: (.*?);", block)
            ranges = [tuple(int(v, 16) for v in (r.strip()[2:].split("-") * 2)[:2]) for r in area[1].split(",")] if area else [(0, 0x10FFFF)]
            if any(a <= c <= b for c in chars for a, b in ranges):
                faces.setdefault(url, ([], area[1] if area else "U+0-10FFFF"))[0].append(weight)
        return "".join(
            f"@font-face{{font-family:Deck;font-weight:{min(w)} {max(w)};unicode-range:{area};src:url(data:font/woff2;base64,{base64.b64encode(fetch(url)).decode()})}}"
            for url, (w, area) in faces.items())

    def build(d, out="out"):
        """Пишет index.html, deck.zip для артефакта, PDF, картинки слайдов и общий лист."""
        out = Path(out)
        (out / "png").mkdir(parents=True, exist_ok=True)
        for old in (out / "png").glob("*.png"):
            old.unlink()
        for a in d.slides:
            if a.extent[3] < 560:
                a.warn(f"низ пустой: содержание кончается на y={a.extent[3]:.0f}")
            if a.extent[2] < 760:
                a.warn("правая половина пустая")
        for a, b in zip(d.slides, d.slides[1:]):
            if a.bg == b.bg and len(d.style["bgs"]) > 2:
                b.warn("фон как у соседнего слайда")
        if sum(a.stickers for a in d.slides) > 1:
            d.problems.append("стикеров больше одного")
        names = [a.name for a in d.slides]
        for n in {n for n in names if names.count(n) > 1}:
            d.problems.append(f"повтор заголовка «{n}»")
        small = []
        for a in d.slides:
            p = a.im.resize((1600, 900), Image.LANCZOS)
            p.save(out / "png" / f"{a.n:02d}.png")
            small.append(p.resize((800, 450), Image.LANCZOS))
        for i in range(0, len(small), 6):
            part = small[i:i + 6]
            sheet = Image.new("RGB", (1620, (len(part) + 1) // 2 * 470 - 20), "#888888")
            for j, p in enumerate(part):
                sheet.paste(p, (j % 2 * 820, j // 2 * 470))
            sheet.save(out / "png" / f"sheet{i // 6 + 1}.png")
        pages = [a.im.resize((1920, 1080), Image.LANCZOS) for a in d.slides]
        pdf = out / (re.sub(r'[\\/:*?"<>|]', "", d.name) + ".pdf")
        pages[0].save(pdf, save_all=True, append_images=pages[1:], resolution=144, quality=92)
        body = "".join(
            f'<section class="slide" data-screen="s{a.n}" data-screen-name="{escape(f"{a.n}. {a.name}")}" aria-label="{escape(a.name)}" style="background:{a.bg}"><svg viewBox="0 0 {W} {H}">{"".join(a.svg)}</svg></section>'
            for a in d.slides)
        html = PAGE.replace("%LANG%", d.lang).replace("%TITLE%", escape(d.name)).replace("%FONTS%", d.web_fonts()).replace("%BODY%", body)
        (out / "index.html").write_text(html, encoding="utf-8")
        with zipfile.ZipFile(out / "deck.zip", "w", zipfile.ZIP_DEFLATED) as z:
            z.write(out / "index.html", "index.html")
        for p in d.problems:
            print("!", p)
        print(f"{len(d.slides)} слайдов, замечаний: {len(d.problems)}. Посмотри {out}/png/, потом отдай {pdf} и deck.zip ({(out / 'deck.zip').stat().st_size} байт)")
        return d.problems


PAGE = """<!doctype html><html lang="%LANG%"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>%TITLE%</title><style>%FONTS%
html,body{margin:0;height:100%;background:#0b131b}svg{display:block;width:100%;height:100%;font-family:Deck,system-ui,sans-serif}
.slide{display:none;position:fixed;inset:0}.slide.on{display:block}
nav{position:fixed;right:16px;bottom:16px;display:flex;gap:8px;opacity:0;transition:opacity .2s}body:hover nav,nav:focus-within{opacity:1}
nav button{width:44px;height:44px;border:0;border-radius:12px;background:#0b131bcc;color:#fff;font:500 20px system-ui;cursor:pointer}nav button:disabled{opacity:.35}
nav button:focus-visible{outline:3px solid #fff}
@media(orientation:portrait) and (max-width:800px){.slide{display:block;position:static;aspect-ratio:16/9;margin-bottom:10px}nav{display:none}}
@media print{@page{size:1280px 720px;margin:0}.slide{display:block;position:static;width:1280px;height:720px;break-after:page;-webkit-print-color-adjust:exact;print-color-adjust:exact}nav{display:none}}
</style></head><body>%BODY%<nav aria-label="Слайды"><button id="p" aria-label="Назад">←</button><button id="n" aria-label="Дальше">→</button></nav><script>
const S=[...document.querySelectorAll('.slide')],p=document.getElementById('p'),n=document.getElementById('n');let k=0,x=0;
function go(i){k=Math.max(0,Math.min(S.length-1,i));S.forEach((s,j)=>s.classList.toggle('on',j===k));p.disabled=!k;n.disabled=k===S.length-1}
p.onclick=()=>go(k-1);n.onclick=()=>go(k+1);
S.forEach(s=>s.onclick=e=>{if(!String(getSelection()))go(k+(e.clientX<innerWidth*.3?-1:1))});
addEventListener('keydown',e=>{if(e.altKey||e.ctrlKey||e.metaKey||(e.key===' '&&e.target.closest('button')))return;
if(['ArrowRight','PageDown',' '].includes(e.key)){e.preventDefault();go(k+1)}else if(['ArrowLeft','PageUp'].includes(e.key)){e.preventDefault();go(k-1)}else if(e.key==='Home')go(0);else if(e.key==='End')go(S.length-1)});
addEventListener('touchstart',e=>x=e.touches[0].clientX,{passive:true});
addEventListener('touchend',e=>{const d=e.changedTouches[0].clientX-x;if(Math.abs(d)>60)go(k+(d<0?1:-1))},{passive:true});go(0);
</script></body></html>"""

if __name__ == "__main__":
    print(" ".join(ICONS) if sys.argv[1:] == ["icons"] else __doc__)
