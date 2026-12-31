"""POST /api/upload — the only real endpoint.

Accepts one PDF (multipart field ``file``), runs the full analysis pipeline
synchronously, and returns the complete :class:`AnalysisResult` JSON in the
same response. No job id, no polling.
"""
from __future__ import annotations

import asyncio
import os
import uuid
from functools import partial

from fastapi import APIRouter, File, HTTPException, UploadFile

from app.config import get_settings
from app.models.schemas import AnalysisResult
from app.services.pipeline import analyze_pdf

router = APIRouter()

# Serializes analyze_pdf() calls (acquired cooperatively, so a queued request
# never blocks the event loop). analyze_pdf() reads-modifies-writes the shared
# symbol/consultant-library JSON stores with no file locking of its own; two
# calls actually overlapping could clobber each other's write. This keeps that
# existing (implicit) one-at-a-time contract while still moving each call off
# the event loop thread below, so unrelated requests (health checks, other
# routes) stay responsive instead of the whole server stalling behind one PDF.
_analysis_lock = asyncio.Semaphore(1)


@router.post("/upload", response_model=AnalysisResult)
async def upload(file: UploadFile = File(...)) -> AnalysisResult:
    settings = get_settings()

    filename = file.filename or "drawing.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are accepted.")

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(data) > settings.max_upload_mb * 1024 * 1024:
        raise HTTPException(
            status_code=413,
            detail=f"File exceeds {settings.max_upload_mb} MB limit.",
        )
    if data[:5] != b"%PDF-":
        raise HTTPException(status_code=400, detail="File is not a valid PDF.")

    tmp_path = settings.storage_dir / f"{uuid.uuid4().hex}.pdf"
    tmp_path.write_bytes(data)

    try:
        # analyze_pdf() is a long, blocking, CPU-bound call. Running it directly
        # on the event loop would stall every other concurrent request (health
        # checks, other uploads) behind it for the full duration — offload it to
        # a worker thread so one slow/heavy PDF can't hang the whole server.
        # The semaphore queues concurrent uploads without blocking the loop
        # while they wait (see _analysis_lock above).
        async with _analysis_lock:
            loop = asyncio.get_running_loop()
            result = await loop.run_in_executor(
                None, partial(analyze_pdf, str(tmp_path), original_name=filename)
            )
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc))
    except Exception as exc:  # pragma: no cover
        raise HTTPException(status_code=500, detail=f"Analysis failed: {exc}")
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass

    return result
