"""Small HTTP app for the interactive calls the review screen makes. Run with:
uvicorn breeze_ai.api:app --host 127.0.0.1 --port 8090
"""
from __future__ import annotations

import json
from functools import lru_cache

from fastapi import FastAPI, HTTPException, Request
from pydantic import ValidationError

from . import MODEL_VERSION
from .config import Settings
from .measure import measure
from .pdfdoc import PdfDoc
from .schema import MeasureRequest, MeasureResponse
from .signing import HEADER, verify
from .storage import make_storage

settings = Settings.from_env()
app = FastAPI(title="Breeze AI", version=MODEL_VERSION)


@lru_cache(maxsize=64)
def _segments(bucket: str, key: str, page: int) -> list[tuple[float, float, float, float]]:
    data = make_storage(settings, bucket or None).get_bytes(key)
    with PdfDoc(data, ocr=False) as doc:
        if not 1 <= page <= len(doc.pages):
            raise HTTPException(422, f"Page {page} does not exist in this PDF.")
        return doc.pages[page - 1].segments


@app.get("/health")
def health() -> dict:
    return {"ok": True, "modelVersion": MODEL_VERSION}


@app.post("/measure", response_model=MeasureResponse)
async def measure_run(request: Request) -> MeasureResponse:
    body = await request.body()
    if not verify(body, settings.internal_secret, request.headers.get(HEADER)):
        raise HTTPException(401, "Bad signature")
    try:
        req = MeasureRequest.model_validate(json.loads(body))
    except (ValidationError, json.JSONDecodeError) as e:
        raise HTTPException(422, str(e))
    segs = _segments(req.bucket or "", req.pdfKey, req.page) if req.snap else []
    return MeasureResponse(**measure(req.pointsPt, segs, req.ftPerPt, req.snap, req.snapTolPt, req.extraFt, req.wastePct))
