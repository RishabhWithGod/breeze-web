"""Standalone review app for the custom engine: upload a PDF (or make a test drawing), see what it found, check
marks with Yes/No, find more copies of a symbol, and measure runs. Everything stays on this machine.

    uvicorn breeze_custom.app:app --host 127.0.0.1 --port 8090

Jobs live in folders under CUSTOM_AI_DATA (default ./data/jobs/<id>/): input.pdf, meta.json, result.json,
reviews.json, and answer.json for test drawings.
"""
from __future__ import annotations

import asyncio
import json
import multiprocessing
import os
import random
import re
import secrets
import threading
import time
import traceback
from contextlib import asynccontextmanager
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from pydantic import BaseModel, Field

from . import schema as S
from .detect import crop_png
from .engine import MODEL_VERSION, Engine, Options
from .evaluate import score as score_set
from .synth import SYMBOLS, AnswerKey, make_set

DATA = Path(os.environ.get("CUSTOM_AI_DATA", "./data")).resolve() / "jobs"
DATA.mkdir(parents=True, exist_ok=True)
WEB = Path(__file__).resolve().parent.parent / "web"
VIEW_DPI = 72  # sheet images: 1 px = 1 PDF point, so overlays need no conversion
CROP_DPI = 150
MAX_UPLOAD = 300 * 1024 * 1024

# The PDF renderer (pdfium) isn't thread-safe. Heavy work (reading a set, find similar) runs in worker processes;
# the little rendering the web process does itself is serialized with PDF_LOCK.
pool = ProcessPoolExecutor(max_workers=int(os.environ.get("CUSTOM_AI_WORKERS", "1")),
                           mp_context=multiprocessing.get_context("spawn"))
PDF_LOCK = threading.Lock()
locks: dict[str, threading.Lock] = {}
ID = re.compile(r"^[a-z0-9]{12}$")


# ---------------------------------------------------------------------------------------------- job files
def jdir(job_id: str) -> Path:
    if not ID.match(job_id):
        raise HTTPException(404, "No such job")
    d = DATA / job_id
    if not d.is_dir():
        raise HTTPException(404, "No such job")
    return d


def lock(job_id: str) -> threading.Lock:
    return locks.setdefault(job_id, threading.Lock())


def read_json(p: Path, default: Any = None) -> Any:
    try:
        return json.loads(p.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(p: Path, data: Any) -> None:
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    tmp.replace(p)


def update_meta(job_id: str, **kw: Any) -> dict:
    with lock(job_id):
        p = DATA / job_id / "meta.json"
        m = read_json(p, {})
        m.update(kw)
        write_json(p, m)
        return m


def new_job(name: str, pdf: bytes, answer: Optional[AnswerKey] = None) -> str:
    job_id = secrets.token_hex(6)
    d = DATA / job_id
    d.mkdir(parents=True)
    (d / "input.pdf").write_bytes(pdf)
    if answer:
        (d / "answer.json").write_text(answer.to_json())
    write_json(d / "meta.json", {"id": job_id, "name": name, "status": "queued", "progress": 0, "stage": "waiting",
                                 "createdAt": time.time(), "sample": answer is not None, "scaleOverrides": {}})
    write_json(d / "reviews.json", {"verdicts": {}, "added": [], "names": {}})
    pool.submit(run_job, job_id)
    return job_id


def run_job(job_id: str) -> None:
    d = DATA / job_id
    update_meta(job_id, status="running", stage="starting", progress=1)
    try:
        eng = Engine((d / "input.pdf").read_bytes())
        try:
            res = eng.analyze(job_id=job_id, takeoff_id=job_id,
                              progress=lambda stage, pct: update_meta(job_id, stage=stage, progress=pct))
        finally:
            eng.close()
        out = res.model_dump()
        out["similar"] = []
        write_json(d / "result.json", out)
        update_meta(job_id, status="done", stage="done", progress=100, ms=res.stats.ms)
    except Exception as e:  # noqa: BLE001 - shown to the user, full trace in the log
        traceback.print_exc()
        update_meta(job_id, status="failed", stage="failed", error=f"{type(e).__name__}: {e}")


@asynccontextmanager
async def lifespan(_: FastAPI):
    # Jobs that were reading when the server stopped start over.
    for d in DATA.iterdir():
        m = read_json(d / "meta.json", {})
        if m.get("status") in ("queued", "running"):
            pool.submit(run_job, d.name)
    yield


app = FastAPI(title="Breeze Custom AI", docs_url="/api/docs", openapi_url="/api/openapi.json", lifespan=lifespan)


# ---------------------------------------------------------------------------------------------- pages
@app.get("/", response_class=HTMLResponse)
def index() -> str:
    return (WEB / "index.html").read_text()


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "model": MODEL_VERSION, "external_services": []}


# ---------------------------------------------------------------------------------------------- jobs
@app.get("/api/jobs")
def list_jobs() -> list[dict]:
    jobs = [read_json(d / "meta.json", {}) for d in DATA.iterdir() if d.is_dir()]
    return sorted((j for j in jobs if j), key=lambda j: -j.get("createdAt", 0))


@app.post("/api/jobs")
async def upload(file: UploadFile = File(...)) -> dict:
    data = await file.read()
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "File is larger than 300 MB")
    if not data.startswith(b"%PDF"):
        raise HTTPException(400, "That file isn't a PDF")
    return {"id": new_job(file.filename or "drawing.pdf", data)}


class SampleIn(BaseModel):
    seed: Optional[int] = None
    scanned: bool = False


@app.post("/api/samples")
def make_sample(body: SampleIn) -> dict:
    seed = body.seed if body.seed is not None else random.randint(1, 99999)
    pdf, key = make_set(seed, scanned=body.scanned, legend_on_plan=False if body.scanned else None)
    name = f"Test drawing #{seed}{' (scanned)' if body.scanned else ''}"
    return {"id": new_job(name, pdf, key)}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    d = jdir(job_id)
    meta = read_json(d / "meta.json", {})
    out: dict[str, Any] = {"meta": meta, "reviews": read_json(d / "reviews.json", {})}
    res = read_json(d / "result.json")
    if res:
        out["result"] = res
        ans = d / "answer.json"
        if ans.exists():
            out["test"] = test_report(res, AnswerKey.from_json(ans.read_text()))
    return out


@app.delete("/api/jobs/{job_id}")
def delete_job(job_id: str) -> dict:
    d = jdir(job_id)
    meta = read_json(d / "meta.json", {})
    if meta.get("status") in ("queued", "running"):
        raise HTTPException(409, "Wait for this job to finish first")
    for p in sorted(d.rglob("*"), key=lambda p: -len(p.parts)):
        p.unlink() if p.is_file() else p.rmdir()
    d.rmdir()
    return {"ok": True}


def test_report(res: dict, key: AnswerKey) -> dict:
    r = S.AnalyzeResult.model_validate({k: v for k, v in res.items() if k != "similar"})
    sc = score_set(r, key)
    rows = []
    for sym, t in sorted(sc.per_type.items()):
        st = SYMBOLS.get(sym)
        rows.append({"symbol": sym, "description": st.description if st else sym.lstrip("?"), "expected": t.placed, "found": t.found + t.extra, "correct": t.found,
                     "missed": t.missed, "extra": t.extra, "pass": t.missed == 0 and t.extra == 0})
    return {"exact": sc.exact, "legendRead": sc.legend_ok, "rows": rows, "mistakes": sc.mistakes}


# ---------------------------------------------------------------------------------------------- images
def _engine(job_id: str) -> Engine:
    return Engine((jdir(job_id) / "input.pdf").read_bytes())


def _page_file(job_id: str, page: int, dpi: int) -> Path:
    """Renders a page once and keeps it on disk; crops are cut from the cached image."""
    d = jdir(job_id)
    cache = d / "pages" / f"{page}@{dpi}.png"
    if cache.exists():
        return cache
    with PDF_LOCK:
        if cache.exists():
            return cache
        eng = _engine(job_id)
        try:
            if not 1 <= page <= len(eng.doc.pages):
                raise HTTPException(404, "No such page")
            cache.parent.mkdir(exist_ok=True)
            tmp = cache.with_suffix(".tmp")
            tmp.write_bytes(eng.doc.pages[page - 1].render_png(dpi))
            tmp.replace(cache)
        finally:
            eng.close()
    return cache


_gray_cache: dict[str, Any] = {}


def _page_gray(job_id: str, page: int, dpi: int):
    import cv2

    p = _page_file(job_id, page, dpi)
    key = str(p)
    if key not in _gray_cache:
        if len(_gray_cache) > 8:
            _gray_cache.pop(next(iter(_gray_cache)))
        _gray_cache[key] = cv2.imread(key, cv2.IMREAD_GRAYSCALE)
    return _gray_cache[key]


@app.get("/api/jobs/{job_id}/pages/{page}.png")
def page_png(job_id: str, page: int) -> Response:
    return FileResponse(_page_file(job_id, page, VIEW_DPI), media_type="image/png", headers={"Cache-Control": "max-age=86400"})


@app.get("/api/jobs/{job_id}/crop.png")
def crop(job_id: str, page: int, x0: float, y0: float, x1: float, y1: float, pad: float = 10.0) -> Response:
    png = crop_png(_page_gray(job_id, page, CROP_DPI), CROP_DPI, (x0, y0, x1, y1), max(0.0, min(pad, 60.0)))
    return Response(png, media_type="image/png", headers={"Cache-Control": "max-age=86400"})


# ---------------------------------------------------------------------------------------------- review
class VerdictIn(BaseModel):
    itemId: str
    verdict: Optional[Literal["yes", "no"]] = None  # None clears it


@app.post("/api/jobs/{job_id}/verdicts")
def set_verdict(job_id: str, body: VerdictIn) -> dict:
    d = jdir(job_id)
    with lock(job_id):
        r = read_json(d / "reviews.json", {"verdicts": {}, "added": [], "names": {}})
        if body.verdict:
            r["verdicts"][body.itemId] = {"verdict": body.verdict, "at": time.time()}
        else:
            r["verdicts"].pop(body.itemId, None)
        write_json(d / "reviews.json", r)
    return r


class AddIn(BaseModel):
    symbolId: str
    page: int
    bboxPt: list[float] = Field(min_length=4, max_length=4)


@app.post("/api/jobs/{job_id}/added")
def add_mark(job_id: str, body: AddIn) -> dict:
    d = jdir(job_id)
    with lock(job_id):
        r = read_json(d / "reviews.json", {"verdicts": {}, "added": [], "names": {}})
        r["added"].append({"id": f"add_{secrets.token_hex(4)}", **body.model_dump(), "at": time.time()})
        write_json(d / "reviews.json", r)
    return r


@app.delete("/api/jobs/{job_id}/added/{add_id}")
def remove_added(job_id: str, add_id: str) -> dict:
    d = jdir(job_id)
    with lock(job_id):
        r = read_json(d / "reviews.json", {"verdicts": {}, "added": [], "names": {}})
        r["added"] = [a for a in r["added"] if a["id"] != add_id]
        write_json(d / "reviews.json", r)
    return r


class NameIn(BaseModel):
    symbolId: str
    name: str = Field(min_length=1, max_length=120)


@app.post("/api/jobs/{job_id}/names")
def rename_symbol(job_id: str, body: NameIn) -> dict:
    d = jdir(job_id)
    with lock(job_id):
        r = read_json(d / "reviews.json", {"verdicts": {}, "added": [], "names": {}})
        r.setdefault("names", {})[body.symbolId] = body.name
        write_json(d / "reviews.json", r)
    return r


# ---------------------------------------------------------------------------------------------- tools
class SimilarIn(BaseModel):
    page: int
    bboxPt: list[float] = Field(min_length=4, max_length=4)


def similar_job(job_id: str, page: int, bbox: list[float], name: str) -> dict:
    eng = Engine((DATA / job_id / "input.pdf").read_bytes())
    try:
        if not 1 <= page <= len(eng.doc.pages):
            raise ValueError("No such page")
        return eng.find_similar(page, bbox, job_id=job_id, takeoff_id=job_id, name=name).model_dump()
    finally:
        eng.close()


@app.post("/api/jobs/{job_id}/similar")
async def find_similar(job_id: str, body: SimilarIn) -> dict:
    d = jdir(job_id)
    res = read_json(d / "result.json")
    if not res:
        raise HTTPException(409, "The drawing is still being read")
    n = len(res.get("similar", [])) + 1
    sid = f"sel_{n:03d}"
    try:
        out = await asyncio.get_running_loop().run_in_executor(pool, similar_job, job_id, body.page, body.bboxPt, f"Selected symbol {n}")
    except ValueError as e:
        raise HTTPException(400, str(e))
    for i, it in enumerate(out["items"], 1):
        it["symbolId"] = sid
        it["id"] = f"{sid}_{i:04d}"
    for ln in out["lines"]:
        ln["symbolId"] = sid
    out["symbolId"] = sid
    with lock(job_id):
        res = read_json(d / "result.json")
        res.setdefault("similar", []).append(out)
        write_json(d / "result.json", res)
    return out


class MeasureIn(BaseModel):
    page: int
    pointsPt: list[list[float]] = Field(min_length=2)
    ftPerPt: Optional[float] = Field(None, gt=0)
    extraFt: float = 0.0
    wastePct: float = 0.0


@app.post("/api/jobs/{job_id}/measure")
def measure(job_id: str, body: MeasureIn) -> dict:
    d = jdir(job_id)
    ft = body.ftPerPt or page_scale(d, body.page)
    if not ft:
        raise HTTPException(400, "This sheet has no scale yet. Use Set scale: click two points a known distance apart.")
    with PDF_LOCK:
        eng = _engine(job_id)
        try:
            r = eng.measure(S.MeasureRequest(pdfKey="local", page=body.page, pointsPt=body.pointsPt, ftPerPt=ft,
                                             extraFt=body.extraFt, wastePct=body.wastePct))
        finally:
            eng.close()
    return {**r.model_dump(), "ftPerPt": ft}


def page_scale(d: Path, page: int) -> Optional[float]:
    meta = read_json(d / "meta.json", {})
    o = meta.get("scaleOverrides", {}).get(str(page))
    if o:
        return float(o)
    res = read_json(d / "result.json", {})
    for s in res.get("sheets", []):
        if s["page"] == page:
            for vp in s.get("viewports", []):
                if vp["scale"].get("ftPerPt"):
                    return float(vp["scale"]["ftPerPt"])
    return None


class ScaleIn(BaseModel):
    page: int
    pointsPt: list[list[float]] = Field(min_length=2, max_length=2)
    feet: float = Field(gt=0)


@app.post("/api/jobs/{job_id}/scale")
def set_scale(job_id: str, body: ScaleIn) -> dict:
    jdir(job_id)
    (ax, ay), (bx, by) = body.pointsPt
    dist = ((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5
    if dist < 5:
        raise HTTPException(400, "Pick two points further apart")
    ft = body.feet / dist
    m = read_json(DATA / job_id / "meta.json", {})
    over = m.get("scaleOverrides", {})
    over[str(body.page)] = ft
    update_meta(job_id, scaleOverrides=over)
    return {"page": body.page, "ftPerPt": ft}


# ---------------------------------------------------------------------------------------------- labels
@app.get("/api/jobs/{job_id}/labels")
def labels(job_id: str) -> JSONResponse:
    """Checked marks for training: every Yes, every mark added by hand, and every No as a hard negative."""
    d = jdir(job_id)
    res = read_json(d / "result.json")
    if not res:
        raise HTTPException(409, "Not finished")
    rv = read_json(d / "reviews.json", {"verdicts": {}, "added": [], "names": {}})
    items = res["items"] + [it for s in res.get("similar", []) for it in s["items"]]
    names = {l["symbolId"]: l["text"] for l in res["legend"]} | rv.get("names", {})
    pos, neg = [], []
    for it in items:
        v = rv["verdicts"].get(it["id"], {}).get("verdict")
        rec = {"page": it["page"], "bboxPt": it["bboxPt"], "symbolId": it["symbolId"], "name": names.get(it["symbolId"], it["name"])}
        if v == "yes":
            pos.append(rec)
        elif v == "no":
            neg.append(rec)
    for a in rv["added"]:
        pos.append({"page": a["page"], "bboxPt": a["bboxPt"], "symbolId": a["symbolId"], "name": names.get(a["symbolId"], a["symbolId"]), "added": True})
    return JSONResponse({"jobId": job_id, "file": read_json(d / "meta.json", {}).get("name"), "modelVersion": res["modelVersion"],
                         "positives": pos, "negatives": neg},
                        headers={"Content-Disposition": f'attachment; filename="labels-{job_id}.json"'})


@app.get("/api/jobs/{job_id}/result.json")
def result_file(job_id: str) -> FileResponse:
    p = jdir(job_id) / "result.json"
    if not p.exists():
        raise HTTPException(409, "Not finished")
    return FileResponse(p, media_type="application/json", filename=f"result-{job_id}.json")
