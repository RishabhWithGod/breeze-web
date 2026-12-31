"""Fixture maker and catalog number, read from the fixture schedule's rows."""
from __future__ import annotations

import io

from reportlab.pdfgen import canvas

from breeze_ai.fixtures import schedule_types, split_row
from breeze_ai.pdfdoc import PdfDoc


def test_split_row_finds_maker_and_catalog_number():
    assert split_row("2X4 LED TROFFER LITHONIA 2BLT4-40L-ADP-EZ1-LP835 120-277V 40W") == ("2X4 LED TROFFER", "LITHONIA", "2BLT4-40L-ADP-EZ1-LP835")
    assert split_row('RECESSED DOWNLIGHT, 6" APERTURE GOTHAM EVO6-35/20-AR-LSS 3500K') == ('RECESSED DOWNLIGHT, 6" APERTURE', "GOTHAM", "EVO6-35/20-AR-LSS")


def test_ratings_are_not_taken_for_a_catalog_number():
    # nothing on the row names a maker or a part: both stay empty, never guessed
    assert split_row("LED WALL PACK 277V 3000K 40W 2X4") == ("LED WALL PACK 277V 3000K 40W 2X4", "", "")
    assert split_row("EXIT SIGN, EDGE LIT") == ("EXIT SIGN, EDGE LIT", "", "")


def test_unknown_maker_still_gets_its_catalog_number():
    desc, mfr, model = split_row("LINEAR PENDANT ACME LTG LP4-830-DIM")
    assert mfr == "" and model == "LP4-830-DIM" and desc.startswith("LINEAR PENDANT")


def test_schedule_rows_carry_maker_and_model():
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(1200, 800))
    c.setFont("Helvetica-Bold", 12)
    c.drawString(100, 700, "LIGHT FIXTURE SCHEDULE")
    c.setFont("Helvetica", 9)
    rows = [("A", "2X4 LED TROFFER LITHONIA 2BLT4-40L-ADP 120-277V"), ("B", "6IN DOWNLIGHT GOTHAM EVO6-35/20-AR"), ("C", "EXIT SIGN")]
    for i, (tag, rest) in enumerate(rows):
        y = 670 - i * 20
        c.drawString(110, y, tag)
        c.drawString(150, y, rest)
    c.showPage()
    c.save()
    with PdfDoc(buf.getvalue(), ocr=False) as doc:
        types = {t.tag: t for t in schedule_types(doc.pages)}
    assert types["A"].manufacturer == "LITHONIA" and types["A"].model == "2BLT4-40L-ADP"
    assert types["B"].manufacturer == "GOTHAM" and types["B"].model == "EVO6-35/20-AR"
    assert types["C"].manufacturer == "" and types["C"].model == "" and types["C"].description == "EXIT SIGN"


def test_lumen_ratings_are_not_models_and_lighting_makers_are_read():
    # Found on the Stugots permit set: "1250LUM" was read as a catalog number and "MAXIM LIGHTING" was missed.
    d, mfr, model = split_row("ONE LIGHT LED SCONCE 120 6 W LED MAXIM LIGHTING 1250LUM")
    assert (mfr, model) == ("MAXIM", "")
    d, mfr, model = split_row("LED IRVINE WALL SCONCE AFX LIGHTING IRVS0515 5193LUM")
    assert (d, mfr, model) == ("LED IRVINE WALL SCONCE", "AFX", "IRVS0515")
    # a maker not on the list is still read from "<NAME> LIGHTING"
    d, mfr, model = split_row("6IN DOWNLIGHT ZEPHYR LIGHTING ZD6-35K")
    assert (mfr, model) == ("ZEPHYR", "ZD6-35K")
