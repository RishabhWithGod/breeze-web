import io

from reportlab.pdfgen import canvas

from breeze_ai.legend import find_legends
from breeze_ai.match import INK
from breeze_ai.pdfdoc import PdfDoc

H = 800


def _schedule_pdf() -> bytes:
    """A fixture schedule whose SYMBOL column holds each fixture's drawing with its type letter."""
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(1200, H))
    c.setFont("Helvetica", 8)
    c.drawString(100, H - 60, "LIGHT FIXTURE SCHEDULE")
    c.drawString(100, H - 80, "SYMBOL")
    c.drawString(220, H - 80, "DESCRIPTION")
    c.rect(60, H - 300, 400, 230)
    for y, letter, desc in ((120, "H", ["3-HEAD SEMI RECESSED", "ADJUSTABLE ACCENT FIXTURE"]),
                            (160, "K", ["CIRRUS PENDANT LIGHT", "CENTERED ON TABLE"])):
        c.line(60, H - y + 18, 460, H - y + 18)
        c.drawString(80, H - y - 3, letter)
        c.rect(110, H - y - 6, 30, 12)
        c.circle(118, H - y, 3)
        c.circle(132, H - y, 3)
        for i, d in enumerate(desc):
            c.drawString(220, H - y + 4 - 10 * i, d)
    c.save()
    return buf.getvalue()


def test_fixture_schedule_drawings_become_legend_rows():
    page = PdfDoc(_schedule_pdf()).pages[0]
    rows = [r for b in find_legends(page, page.render_gray(120), 120) for r in b.rows]
    assert [r.text for r in rows] == ["3-HEAD SEMI RECESSED ADJUSTABLE ACCENT FIXTURE", "CIRRUS PENDANT LIGHT CENTERED ON TABLE"]
    assert all(r.schedule for r in rows)
    # the type letter left of the drawing is not part of the picture
    assert all(r.bbox_pt[0] > 100 for r in rows)
    assert all((r.template < INK).any() for r in rows)


def test_lettered_fixture_types_need_a_run():
    from breeze_ai.fixtures import _letter_run
    assert _letter_run({"A", "B", "C", "D", "E"})
    assert not _letter_run({"A", "B"})        # too few to tell from stray letters
    assert _letter_run({"A", "B", "C", "G", "H"})  # a few letters skipped
    assert not _letter_run({"A", "C", "F"})   # not a type list
    assert not _letter_run({"A", "B", "M", "P", "S"})


def test_tag_and_spec_cells_are_words_not_symbols():
    from breeze_ai.legend import LegendRow, _wordy
    import numpy as np
    row = LegendRow(1, "DUPLEX RECEPTACLE, 125V", (0, 0, 40, 10), np.zeros((2, 2), np.uint8), {"REC-DUP"}, text_only=True)
    assert _wordy(row)
    row = LegendRow(1, "SPEC", (0, 0, 40, 10), np.zeros((2, 2), np.uint8), {"26", "27"}, text_only=True)
    assert _wordy(row)
    # a switch drawn as text ($, S3) is a real symbol
    row = LegendRow(1, "THREE WAY SWITCH", (0, 0, 10, 10), np.zeros((2, 2), np.uint8), {"S3"}, text_only=True)
    assert not _wordy(row)


def test_information_outlets_are_data():
    from breeze_ai.kinds import kind_for
    assert kind_for("INFORMATION OUTLET (WALL)") == ("other", "Devices")


def test_an_open_frame_is_not_a_usable_symbol():
    import numpy as np
    from breeze_ai.legend import _open_frame

    u = np.full((30, 50), 255, np.uint8)
    u[3, 2:48] = 0  # top
    u[3:25, 2] = 0  # left
    u[3:25, 47] = 0  # right, no bottom: the rest of a lettered box was lost
    assert _open_frame(u)
    box = u.copy()
    box[25, 2:48] = 0
    assert not _open_frame(box)  # a plain closed box (a panel) is a real symbol
    j = u.copy()
    j[8:20, 24:27] = 0
    j[18:21, 18:26] = 0
    assert not _open_frame(j)  # something drawn inside it
