import json

import pytest

from breeze_ai.measure import measure
from breeze_ai.pdfdoc import PdfDoc
from breeze_ai.signing import HEADER, sign, verify
from tests import make_fixture as fx


def test_measure_snaps_to_drawn_run(plan_pdf):
    with PdfDoc(plan_pdf) as doc:
        segs = doc.pages[0].segments
    clicks = [[x + 3, y - 2] for x, y in fx.RUN]  # a slightly sloppy click on each corner
    r = measure(clicks, segs, 8 / 72)
    assert r["snappedCount"] == 3
    assert r["drawnFt"] == pytest.approx(600 * 8 / 72, abs=0.05)
    r2 = measure(clicks, segs, 8 / 72, extra_ft=10, waste_pct=10)
    assert r2["lengthFt"] == pytest.approx((600 * 8 / 72 + 10) * 1.1, abs=0.05)


def test_signing():
    body = b'{"a":1}'
    assert verify(body, "s3cret", sign(body, "s3cret"))
    assert not verify(body, "s3cret", sign(body, "other"))
    assert not verify(body, "", sign(body, ""))


def test_measure_endpoint(plan_pdf, tmp_path, monkeypatch):
    monkeypatch.setenv("STORAGE_BACKEND", "local")
    monkeypatch.setenv("LOCAL_STORAGE_DIR", str(tmp_path))
    monkeypatch.setenv("AI_INTERNAL_SECRET", "s3cret")
    (tmp_path / "c1").mkdir()
    (tmp_path / "c1" / "plan.pdf").write_bytes(plan_pdf)
    import importlib

    from fastapi.testclient import TestClient

    import breeze_ai.api as api
    api = importlib.reload(api)
    client = TestClient(api.app)
    body = json.dumps({"pdfKey": "c1/plan.pdf", "page": 1, "pointsPt": [list(p) for p in fx.RUN], "ftPerPt": 8 / 72}).encode()
    assert client.post("/measure", content=body).status_code == 401
    r = client.post("/measure", content=body, headers={HEADER: sign(body, "s3cret"), "Content-Type": "application/json"})
    assert r.status_code == 200
    assert r.json()["drawnFt"] == pytest.approx(66.67, abs=0.05)
