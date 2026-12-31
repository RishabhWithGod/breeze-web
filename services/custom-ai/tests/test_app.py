"""The standalone review app, end to end through its HTTP API."""
from __future__ import annotations

import importlib
import time

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("CUSTOM_AI_DATA", str(tmp_path))
    import breeze_custom.app as app_mod

    app_mod = importlib.reload(app_mod)
    with TestClient(app_mod.app) as c:
        yield c
    app_mod.pool.shutdown(wait=True)


def wait_done(client, job_id, timeout=180):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = client.get(f"/api/jobs/{job_id}").json()
        if j["meta"]["status"] in ("done", "failed"):
            return j
        time.sleep(1)
    raise AssertionError("job did not finish")


def test_sample_review_and_labels(client):
    assert client.get("/api/health").json()["external_services"] == []
    jid = client.post("/api/samples", json={"seed": 6}).json()["id"]
    j = wait_done(client, jid)
    assert j["meta"]["status"] == "done"
    assert j["test"]["exact"] is True

    items = j["result"]["items"]
    first, second = items[0]["id"], items[1]["id"]
    client.post(f"/api/jobs/{jid}/verdicts", json={"itemId": first, "verdict": "yes"})
    client.post(f"/api/jobs/{jid}/verdicts", json={"itemId": second, "verdict": "no"})
    sym = j["result"]["legend"][0]["symbolId"]
    client.post(f"/api/jobs/{jid}/added", json={"symbolId": sym, "page": 2, "bboxPt": [100, 100, 120, 120]})
    lab = client.get(f"/api/jobs/{jid}/labels").json()
    assert len(lab["positives"]) == 2 and len(lab["negatives"]) == 1

    png = client.get(f"/api/jobs/{jid}/pages/2.png")
    assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
    b = items[0]["bboxPt"]
    crop = client.get(f"/api/jobs/{jid}/crop.png", params={"page": items[0]["page"], "x0": b[0], "y0": b[1], "x1": b[2], "y1": b[3]})
    assert crop.status_code == 200 and crop.content[:4] == b"\x89PNG"

    # Measure needs a scale: the plan has one; the legend sheet doesn't until it's calibrated.
    m = client.post(f"/api/jobs/{jid}/measure", json={"page": 2, "pointsPt": [[200, 200], [272, 200]]}).json()
    assert m["drawnFt"] == pytest.approx(8.0, rel=0.02)  # 72 pt = 1 in = 8 ft at 1/8" = 1'-0"
    assert client.post(f"/api/jobs/{jid}/measure", json={"page": 1, "pointsPt": [[0, 0], [72, 0]]}).status_code == 400
    client.post(f"/api/jobs/{jid}/scale", json={"page": 1, "pointsPt": [[0, 0], [100, 0]], "feet": 50})
    m1 = client.post(f"/api/jobs/{jid}/measure", json={"page": 1, "pointsPt": [[300, 900], [400, 900]]}).json()
    assert m1["drawnFt"] == pytest.approx(50, rel=0.01)


def test_rejects_non_pdf_and_bad_ids(client):
    r = client.post("/api/jobs", files={"file": ("x.pdf", b"not a pdf", "application/pdf")})
    assert r.status_code == 400
    assert client.get("/api/jobs/../../etc").status_code == 404
    assert client.get("/api/jobs/zzzzzzzzzzzz").status_code == 404
