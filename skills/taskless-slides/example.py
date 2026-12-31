"""Образец: пять слайдов цветного стиля. Запуск: python3 example.py [папка].

Кофейня и числа выдуманы, на слайдах стоит «Пример». Смотри, как меняются фон и
композиция: фигура, шаги, график, было и стало, призыв.
"""
import sys
from slides import AMBER, BLUE, CORAL, Deck, GREEN, INK, PAPER, WHITE

d = Deck("Кофе по подписке", brand="Кофейня «Угол»")


def cup(s, x, y, k, body=WHITE, band=CORAL):
    """Фирменный элемент: стакан. x, y — центр, при k=1 высота 230."""
    s.rect(x - 70 * k, y - 115 * k, 140 * k, 26 * k, 12 * k, INK)
    s.rect(x - 60 * k, y - 95 * k, 120 * k, 210 * k, 22 * k, body)
    s.rect(x - 60 * k, y - 40 * k, 120 * k, 80 * k, 0, band)


s = d.slide("amber", "Для партнёров")
y = s.title("Гость платит раз в месяц и пьёт кофе каждый день", 76, 740, 200, 5)
s.para(64, y + 24, 600, "Подписка возвращает людей в кофейню, даже когда рядом открылась новая.", 27)
cup(s, 1000, 350, 1.9)
s.sticker(1000, 626, "Первая неделя бесплатно", -5, INK, WHITE, 26)

s = d.slide("paper", "Как это работает")
s.title("Подписался в телефоне.\nЗабрал без очереди.")
steps = [("smartphone", "Оформил", "Выбрал напиток, оплатил месяц вперёд", BLUE), ("qr-code", "Показал код", "Бариста видит заказ сразу", AMBER), ("check", "Забрал", "Кофе готов, касса не нужна", GREEN)]
for i, (icon, head, text, bg) in enumerate(steps):
    x = 64 + i * 404
    s.rect(x, 276, 344, 366, 30, bg)
    s.icon(icon, x + 172, 390, 130, INK)
    s.text(x + 28, 532, head, 30, 800)
    s.para(x + 28, 570, 290, text, 21, max_lines=2)
    if i < 2:
        s.arrow(x + 358, 459, 32, INK)

s = d.slide("night", "Что меняется")
s.title("С подпиской гость заходит\nвдвое чаще")
data = [("Без подписки", 6, "#486176"), ("С подпиской", 13, GREEN)]
top = max(v for _, v, _ in data)
for i, (name, value, color) in enumerate(data):
    y = 316 + i * 156
    s.text(64, y, name, 24, 500, s.soft)
    s.rect(64, y + 22, 900 * value / top, 76, 16, color)
    s.text(64 + 900 * value / top + 28, y + 78, str(value), 60, 800)
s.text(64, 686, "Визитов в месяц на одного гостя. Пример, не реальные данные", 17, 500, s.soft)

s = d.slide("blue", "Гость")
s.title("Утро перестаёт\nначинаться с очереди")
for x, w, head, bg, fg, lines in [(64, 500, "Сейчас", WHITE, INK, ["Ждёт у кассы", "Каждый раз платит", "Идёт, где ближе"]), (620, 596, "С подпиской", INK, WHITE, ["Проходит сразу к стойке", "Платит раз в месяц", "Идёт туда, где уже оплачено"])]:
    s.rect(x, 276, w, 378, 30, bg)
    s.text(x + 36, 334, head, 24, 700, GREEN if bg == INK else "#5a6067")
    for i, line in enumerate(lines):
        y = 412 + i * 84
        if bg == INK:
            s.check(x + 52, y - 9)
        else:
            s.circle(x + 52, y - 9, 7, CORAL)
        s.text(x + 86, y, line, 27, 600, fg)

s = d.slide("green", "Что дальше")
s.title("Попробуем месяц\nв одной кофейне?", 72, 700, 190)
for i, text in enumerate(["Выбираем кофейню и три напитка", "Запускаем на 50 первых гостей", "Через месяц смотрим, сколько вернулось"]):
    y = 420 + i * 76
    s.circle(84, y - 9, 20, INK)
    s.text(84, y - 2, str(i + 1), 20, 800, WHITE, "m")
    s.text(124, y, text, 26, 600)
cup(s, 1010, 370, 1.75, PAPER, BLUE)

d.build(sys.argv[1] if len(sys.argv) > 1 else "out")
