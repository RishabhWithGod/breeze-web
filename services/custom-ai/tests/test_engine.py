"""Known-answer tests: synthetic plan sets where we placed every symbol ourselves."""
from __future__ import annotations

import json
import math

import pytest

from breeze_custom import schema as S
from breeze_custom.engine import Engine, analyze_bytes
from breeze_custom.evaluate import score
from breeze_custom.synth import FT_PER_PT, SYMBOLS, make_set
from breeze_custom.worker import LocalStorage, process


@pytest.mark.parametrize("seed", [6, 2007])  # 6: legend on its own sheet; 2007: legend on the lighting plan
def test_vector_set_counts_exactly(seed):
    pdf, key = make_set(seed)
    res = analyze_bytes(pdf)
    sc = score(res, key)
    assert sc.legend_ok
    assert sc.exact, sc.mistakes
    assert res.stats.llmCalls == 0


def test_scanned_set_counts_exactly():
    pdf, key = make_set(3000, scanned=True, legend_on_plan=False)
    res = analyze_bytes(pdf)
    assert [s.source for s in res.sheets] == ["vector", "raster", "raster", "vector"]
    sc = score(res, key)
    assert sc.exact, sc.mistakes
    assert any(w.code == "SCANNED_PAGES" for w in res.warnings)


def test_legend_reads_wrapped_descriptions_and_kinds():
    pdf, key = make_set(6)
    res = analyze_bytes(pdf)
    texts = {l.text for l in res.legend}
    for entry in key.legend:
        assert SYMBOLS[entry["symbol"]].description in texts  # two-line rows come back as one description
    kinds = {l.text: l.kind for l in res.legend}
    assert kinds["DUPLEX RECEPTACLE, 20A, 125V, NEMA 5-20R"] == "receptacle"
    assert kinds["PANELBOARD, SURFACE MOUNTED"] == "panel"


def test_sheet_index_and_scale():
    pdf, _ = make_set(6)
    res = analyze_bytes(pdf)
    by_no = {s.sheetNumber: s for s in res.sheets}
    assert by_no["E-201"].type == "power_plan" and by_no["E-201"].counted
    assert by_no["E-001"].type == "legend" and not by_no["E-001"].counted
    assert by_no["E-601"].type == "panel_schedule" and not by_no["E-601"].counted
    assert by_no["E-101"].viewports[0].scale.ftPerPt == pytest.approx(FT_PER_PT)


def test_find_similar_finds_every_copy():
    pdf, key = make_set(6)
    target = next(p for p in key.placed if p.symbol == "troffer")
    want = sum(1 for p in key.placed if p.symbol == "troffer")
    eng = Engine(pdf)
    try:
        b = target.bboxPt
        res = eng.find_similar(target.page, [b[0] - 3, b[1] - 3, b[2] + 3, b[3] + 3])
    finally:
        eng.close()
    assert len(res.items) == want
    assert res.lines[0].aiQty == want


def test_measure_follows_the_home_run():
    pdf, key = make_set(6)
    run = key.runs[0]
    eng = Engine(pdf)
    try:
        # Click a little off the line, as a person would; the clicks snap back onto it.
        pts = [[x + 2.5, y - 2.0] for x, y in run["pathPt"]]
        r = eng.measure(S.MeasureRequest(pdfKey="x", page=run["page"], pointsPt=pts, ftPerPt=FT_PER_PT, snapTolPt=6))
    finally:
        eng.close()
    assert r.snappedCount == len(pts)
    assert r.drawnFt == pytest.approx(run["lengthFt"], rel=0.01)
    r2 = Engine(pdf).measure(S.MeasureRequest(pdfKey="x", page=run["page"], pointsPt=run["pathPt"], ftPerPt=FT_PER_PT,
                                              extraFt=10, wastePct=10))
    assert r2.lengthFt == pytest.approx((run["lengthFt"] + 10) * 1.1, rel=0.01)


def test_no_legend_says_so():
    from reportlab.pdfgen import canvas
    import io

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(1224, 792))
    c.circle(300, 300, 7)
    c.showPage()
    c.save()
    res = analyze_bytes(buf.getvalue())
    assert res.items == []
    assert any(w.code == "NO_LEGEND" for w in res.warnings)


class FakeNode:
    def __init__(self):
        self.calls = []

    def progress(self, *a):
        self.calls.append(("progress", *a))

    def complete(self, *a):
        self.calls.append(("complete", *a))

    def fail(self, *a):
        self.calls.append(("fail", *a))


def test_worker_writes_result_node_can_load(tmp_path):
    pdf, key = make_set(6)
    st = LocalStorage(tmp_path)
    st.put_bytes("co/takeoffs/tk.pdf", pdf, "application/pdf", "drawings")
    assert (tmp_path / "co/takeoffs/tk.pdf").exists()  # same layout as Node's local storage: no bucket folder
    node = FakeNode()
    job = {"id": "job1", "takeoff_id": "tk", "kind": "analyze", "input": {"bucket": "drawings", "pdfKey": "co/takeoffs/tk.pdf", "engine": "custom"}}
    k = process(job, st, node)
    assert k == "results/tk/job1.json"
    assert node.calls[-1][:3] == ("complete", "job1", k)
    out = json.loads(st.get_bytes(k, "drawings"))
    # Node's toDetections() groups items by name and counts them: check those totals against the answer key.
    per_name: dict[str, int] = {}
    for it in out["items"]:
        per_name[it["name"]] = per_name.get(it["name"], 0) + 1
    want = {SYMBOLS[s].description: n for s, n in key.counts().items()}
    assert per_name == want
    assert all(it["category"] in ("Conduit & Fittings", "Wire", "Devices", "Equipment", "Grounding", "Other") for it in out["items"])


def test_worker_rejects_non_pdf(tmp_path):
    from breeze_custom.worker import JobError

    st = LocalStorage(tmp_path)
    st.put_bytes("x.pdf", b"hello", "application/pdf")
    with pytest.raises(JobError) as e:
        process({"id": "j", "takeoff_id": "t", "kind": "analyze", "input": {"pdfKey": "x.pdf"}}, st, FakeNode())
    assert e.value.code == "NOT_A_PDF"


def test_answer_key_round_trips():
    _, key = make_set(9)
    from breeze_custom.synth import AnswerKey

    again = AnswerKey.from_json(key.to_json())
    assert again.counts() == key.counts()
    assert math.isclose(again.runs[0]["lengthFt"], key.runs[0]["lengthFt"])


def test_ocr_reads_lettering_from_the_picture():
    from breeze_custom import ocr
    from breeze_custom.pdfdoc import PdfDoc
    if not ocr.available():
        pytest.skip("rapidocr-onnxruntime not installed")
    import io
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(400, 200))
    c.setFont("Helvetica", 14)
    c.drawString(40, 120, "DUPLEX RECEPTACLE")
    c.save()
    page = PdfDoc(buf.getvalue()).pages[0]
    words = ocr.read_region(page, (0, 0, 400, 200))
    assert "DUPLEX" in " ".join(w.text.upper() for w in words)
    assert all(30 < w.x0 < 220 and 60 < w.top < 90 for w in words)


def test_review_becomes_labels():
    from breeze_custom.labels import build_labels
    result = {"modelVersion": "m", "legend": [], "items": [
        {"id": "a", "name": "DUPLEX", "symbolId": "s1", "page": 1, "bboxPt": [0, 0, 1, 1]},
        {"id": "b", "name": "DUPLEX", "symbolId": "s1", "page": 1, "bboxPt": [5, 5, 6, 6]},
        {"id": "c", "name": "SWITCH", "symbolId": "s2", "page": 1, "bboxPt": [9, 9, 10, 10]},
        {"id": "d", "name": "J BOX", "symbolId": "s3", "page": 2, "bboxPt": [1, 1, 2, 2]}]}
    dets = [{"name": "DUPLEX", "aiQty": 2, "qty": 2, "status": "approved"},
            {"name": "SWITCH", "aiQty": 1, "qty": 0, "status": "rejected"},
            {"name": "J BOX", "aiQty": 1, "qty": 3, "status": "approved"},
            {"name": "QUAD", "aiQty": 0, "qty": 4, "status": "approved", "unit": "EA"}]
    lab = build_labels(result, dets, takeoff_id="t", job_id="j", pdf_key="k.pdf")
    by = {m["id"]: m["label"] for m in lab["marks"]}
    assert by == {"a": "right", "b": "right", "c": "wrong", "d": "unsure"}
    assert lab["missedByAi"] == [{"name": "QUAD", "qty": 4, "category": None}]
    assert lab["score"] == {"aiQty": 4, "reviewedQty": 9, "agreedQty": 3, "recall": 0.333, "precision": 0.75}


def test_standard_receptacle_finds_synthetic_duplexes():
    import io
    from reportlab.pdfgen import canvas
    from breeze_custom.builtin import find_standard
    from breeze_custom.pdfdoc import PdfDoc
    from breeze_custom.synth import SYMBOLS
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(600, 400))
    spots = [(100, 100), (250, 150), (400, 300), (500, 120)]
    for x, y in spots:
        c.saveState()
        c.translate(x, y)
        c.setLineWidth(0.7)
        SYMBOLS["duplex"].draw(c)
        c.restoreState()
    c.line(20, 380, 580, 380)  # a wall line elsewhere
    c.save()
    page = PdfDoc(buf.getvalue()).pages[0]
    marks = find_standard(page, 0.72, [], 0.8)
    assert len(marks) == len(spots)
    assert all(m.template.kind == "receptacle" for m in marks)


def test_standard_receptacle_wall_style_and_double_duplex():
    """The other common drawing: two close bars running out to the wall; a line across makes it a double duplex."""
    import io
    from reportlab.pdfgen import canvas
    from breeze_custom.builtin import find_standard
    from breeze_custom.pdfdoc import PdfDoc
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(600, 400))
    c.setLineWidth(1.0)
    r = 3.6
    duplex = [(100, 100), (250, 150), (400, 300)]
    quad = [(500, 120), (150, 300)]
    for x, y in duplex + quad:
        c.circle(x, y, r)
        for d in (-0.3 * r, 0.3 * r):
            c.line(x + d, y + r, x + d, y - 2.5 * r)
        if (x, y) in quad:
            c.line(x - r, y, x + r, y)
    c.line(20, 380, 580, 380)
    c.save()
    page = PdfDoc(buf.getvalue()).pages[0]
    marks = find_standard(page, 0.72, [], 0.8)
    ids = sorted(m.template.id for m in marks)
    assert ids == ["std_duplex"] * 3 + ["std_quad"] * 2


def test_score_counts_misses_and_extras_as_errors(tmp_path):
    from breeze_custom.score import read_key, score
    key = tmp_path / "k.csv"
    key.write_text('item,count,match,pages,scored,note\nDuplex,10,^Duplex,,,\nGFCI,4,GFCI,2,,\nAllowance,5,^Nothing,,no,not on plans\n')
    items = [{"name": "Duplex receptacle", "page": 1}] * 12 + [{"name": "GFCI receptacle", "page": 2}] * 3 + \
            [{"name": "GFCI receptacle", "page": 3}]
    scores, overall = score({"items": items}, read_key(str(key)))
    by = {s.item: s for s in scores}
    assert by["Duplex"].found == 12 and abs(by["Duplex"].score - 0.8) < 1e-9  # 2 extra = 20% off
    assert by["GFCI"].found == 3 and abs(by["GFCI"].score - 0.75) < 1e-9  # page filter keeps page 2 only
    assert not by["Allowance"].scored
    assert abs(overall - (0.8 * 10 + 0.75 * 4) / 14) < 1e-9


def test_schedule_reads_stacked_fixt_no_header_and_side_by_side_tables():
    import io
    from reportlab.pdfgen import canvas
    from breeze_custom.pdfdoc import PdfDoc
    from breeze_custom.schedule import read_schedules
    buf = io.BytesIO()
    H = 600
    c = canvas.Canvas(buf, pagesize=(1200, H))
    for x0, rows in ((100, [("L1", "8' SURFACE STRIP LIGHT"), ("L1E", "8' STRIP W/ EMERGENCY")]),
                     (650, [("A4", "LINEAR STRIP 3.7'"), ("A6", "LINEAR STRIP 5.5'")])):
        c.setFont("Helvetica-Bold", 14)
        c.drawString(x0 + 150, H - 40, "LIGHTING LUMINAIRE SCHEDULE")  # centred, right of the tag column
        c.setFont("Helvetica", 7)
        c.drawString(x0, H - 80, "FIXT.")  # header cell wrapped over two lines
        c.drawString(x0, H - 89, "NO.")
        c.drawString(x0 + 60, H - 84, "DESCRIPTION")
        c.drawString(x0 + 200, H - 84, "MOUNTING")
        for k, (tag, desc) in enumerate(rows):
            y = H - 120 - 25 * k
            c.drawString(x0, y, tag)
            c.drawString(x0 + 60, y, desc)
            c.drawString(x0 + 200, y, "SURFACE")
    c.save()
    page = PdfDoc(buf.getvalue()).pages[0]
    tags = sorted(t.tag for s in read_schedules(page) for t in s.types)
    assert tags == ["A4", "A6", "L1", "L1E"]
    desc = {t.tag: t.description for s in read_schedules(page) for t in s.types}
    assert "STRIP" in desc["L1"] and "LINEAR" not in desc["L1"]


def test_boxed_letters_find_each_lettered_box():
    import io
    import numpy as np
    from reportlab.pdfgen import canvas
    from breeze_custom.detect import Template
    from breeze_custom.engine import _boxed_letters
    from breeze_custom.pdfdoc import PdfDoc
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(600, 400))
    c.setFont("Helvetica", 8)
    for x, y in [(100, 100), (300, 200), (450, 300)]:
        c.rect(x - 6, y - 4, 16, 16)  # "J" in a square: a junction box
        c.drawString(x, y, "J")
    c.drawString(200, 50, "J")  # a loose letter in a note: not a symbol
    c.save()
    page = PdfDoc(buf.getvalue()).pages[0]
    t = Template("sym_001", "JUNCTION BOX", "junction", "Conduit & Fittings", np.zeros((1, 1)), np.zeros((1, 1), bool),
                 "J", 1, (0, 0, 16, 16))
    marks = _boxed_letters(page, [t], [])
    assert len(marks) == 3 and all(m.template is t for m in marks)
