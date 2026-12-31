"""OCR engine — PaddleOCR primary with an automatic Tesseract fallback.

OCR is only needed for raster / scanned sheets (text-based PDFs use PyMuPDF's
embedded text), so the engines are imported and initialised lazily on first
real use and cached behind a thread-safe facade.

Resolution order (decided once, on first use):

  1. **PaddleOCR** — preferred. Heavy, but the most accurate on drawings.
  2. **Tesseract** (via ``pytesseract`` + the system ``tesseract`` binary) —
     used automatically when PaddleOCR cannot be imported/initialised, and also
     as a per-call safety net if a PaddleOCR recognition call throws.

Every backend returns the same shape so callers never branch on engine::

    {"text": str, "confidence": float (0..1), "bbox": [x, y, w, h]}  # pixels

``bbox`` is in *image pixels* (top-left origin); converting back to PDF points
is the caller's job (see ``pdf_ingestion._apply_ocr``).
"""
from __future__ import annotations

import threading

import numpy as np

from app.config import get_settings

_LOCK = threading.Lock()

# PaddleOCR
_PADDLE = None
_PADDLE_TRIED = False

# Tesseract
_TESS_TRIED = False
_TESS_AVAILABLE = False

# Resolved backend: "paddle" | "tesseract" | None (none available)
_BACKEND: str | None = None
_RESOLVED = False

# PaddleOCR speaks ISO-639-1-ish codes ("en"); Tesseract wants 3-letter codes.
_TESS_LANG_MAP = {"en": "eng", "ch": "chi_sim", "fr": "fra", "de": "deu", "es": "spa"}


# --------------------------------------------------------------------------- #
# Backend loaders
# --------------------------------------------------------------------------- #
def _load_paddle():
    """Import & initialise PaddleOCR once. Returns the instance or ``None``."""
    global _PADDLE, _PADDLE_TRIED
    if _PADDLE_TRIED:
        return _PADDLE
    _PADDLE_TRIED = True
    try:
        from paddleocr import PaddleOCR

        settings = get_settings()
        _PADDLE = PaddleOCR(
            use_angle_cls=True,
            lang=settings.ocr_lang,
            show_log=False,
        )
    except Exception:
        _PADDLE = None
    return _PADDLE


def _tesseract_available() -> bool:
    """True if ``pytesseract`` imports *and* the tesseract binary is reachable."""
    global _TESS_TRIED, _TESS_AVAILABLE
    if _TESS_TRIED:
        return _TESS_AVAILABLE
    _TESS_TRIED = True
    try:
        import pytesseract

        # Raises if the binary is missing / not on PATH. On a tesseract build
        # too old for pytesseract to parse (e.g. the pre-4.0 "3.04.00" line),
        # pytesseract raises SystemExit instead of a normal Exception — that
        # is a BaseException, not an Exception, so it escapes a plain
        # `except Exception` and propagates as an uncaught error all the way
        # up through the request (observed in production: it hung every
        # upload, OCR-needing or not, instead of just disabling OCR here).
        pytesseract.get_tesseract_version()
        _TESS_AVAILABLE = True
    except SystemExit:
        _TESS_AVAILABLE = False
    except Exception:
        _TESS_AVAILABLE = False
    return _TESS_AVAILABLE


def _resolve_backend() -> str | None:
    """Pick the OCR backend once, honouring the ``ocr_backend`` setting.

    ``auto`` (default) prefers PaddleOCR and falls back to Tesseract; ``paddle``
    / ``tesseract`` pin a single engine (still returning ``None`` if it cannot
    be loaded).
    """
    global _BACKEND, _RESOLVED
    if _RESOLVED:
        return _BACKEND
    with _LOCK:
        if _RESOLVED:
            return _BACKEND
        pref = (get_settings().ocr_backend or "auto").lower()
        if pref == "tesseract":
            _BACKEND = "tesseract" if _tesseract_available() else None
        elif pref == "paddle":
            _BACKEND = "paddle" if _load_paddle() is not None else None
        else:  # "auto"
            if _load_paddle() is not None:
                _BACKEND = "paddle"
            elif _tesseract_available():
                _BACKEND = "tesseract"
            else:
                _BACKEND = None
        _RESOLVED = True
    return _BACKEND


def ocr_available() -> bool:
    """True when at least one OCR backend (Paddle or Tesseract) is usable."""
    return _resolve_backend() is not None


def active_backend() -> str | None:
    """Name of the resolved backend (``"paddle"``/``"tesseract"``/``None``)."""
    return _resolve_backend()


# --------------------------------------------------------------------------- #
# Recognition
# --------------------------------------------------------------------------- #
def _run_paddle(image: np.ndarray) -> list[dict]:
    ocr = _load_paddle()
    if ocr is None:
        raise RuntimeError("PaddleOCR unavailable")
    result = ocr.ocr(image, cls=True)
    out: list[dict] = []
    if not result:
        return out
    for block in result:
        if not block:
            continue
        for line in block:
            try:
                box, (text, conf) = line
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                out.append(
                    {
                        "text": text,
                        "confidence": float(conf),
                        "bbox": [
                            float(min(xs)),
                            float(min(ys)),
                            float(max(xs) - min(xs)),
                            float(max(ys) - min(ys)),
                        ],
                    }
                )
            except Exception:
                continue
    return out


def _run_tesseract(image: np.ndarray) -> list[dict]:
    import pytesseract
    from PIL import Image

    settings = get_settings()
    lang = _TESS_LANG_MAP.get(settings.ocr_lang, settings.ocr_lang)

    pil = Image.fromarray(image)
    data = pytesseract.image_to_data(
        pil, lang=lang, output_type=pytesseract.Output.DICT
    )

    out: list[dict] = []
    n = len(data.get("text", []))
    for i in range(n):
        text = (data["text"][i] or "").strip()
        if not text:
            continue
        try:
            conf = float(data["conf"][i])
        except (TypeError, ValueError):
            conf = -1.0
        if conf < 0:  # -1 = no confidence / not a text box
            continue
        out.append(
            {
                "text": text,
                "confidence": conf / 100.0,  # tesseract reports 0..100
                "bbox": [
                    float(data["left"][i]),
                    float(data["top"][i]),
                    float(data["width"][i]),
                    float(data["height"][i]),
                ],
            }
        )
    return out


def ocr_image(image: np.ndarray) -> list[dict]:
    """OCR an RGB image → list of ``{text, confidence, bbox:[x,y,w,h]}``.

    Uses the resolved backend; if PaddleOCR is active but throws on this image,
    falls back to Tesseract for this call. Returns ``[]`` if nothing is usable.
    """
    backend = _resolve_backend()
    if backend is None:
        return []

    if backend == "paddle":
        try:
            return _run_paddle(image)
        except Exception:
            # Per-call safety net: recover this page with Tesseract if we can.
            if _tesseract_available():
                try:
                    return _run_tesseract(image)
                except Exception:
                    return []
            return []

    # backend == "tesseract"
    try:
        return _run_tesseract(image)
    except Exception:
        return []


def _persistent_worker_loop(task_q, result_q) -> None:  # pragma: no cover
    """Subprocess entry: OCR one image per task, forever, until told to stop.

    Kept alive across calls (rather than spawned fresh each time) so the heavy
    backend — a PaddleOCR model load is multiple seconds — is paid ONCE per
    worker lifetime, not once per page/rotation. ``call_id`` correlates each
    result back to its request so a slow call that gets abandoned by the
    caller (see ``ocr_image_with_timeout``) can never be mistaken for the
    answer to a later one.
    """
    while True:
        try:
            item = task_q.get()
        except Exception:
            return
        if item is None:
            return
        call_id, image = item
        try:
            result_q.put((call_id, ocr_image(image)))
        except Exception:
            result_q.put((call_id, []))


_worker_lock = threading.Lock()
_worker_proc = None
_worker_task_q = None
_worker_result_q = None
_worker_call_seq = 0


def _kill_worker(proc) -> None:
    try:
        if proc.is_alive():
            proc.terminate()           # hard cancellation attempt (SIGTERM)
            proc.join(2)
            if proc.is_alive():        # stuck in a tight native loop — force it
                proc.kill()            # SIGKILL: cannot be ignored
                proc.join(2)
        proc.close()
    except Exception:
        pass


def _tesseract_worker_proc(image, q) -> None:  # pragma: no cover - subprocess
    try:
        q.put(_run_tesseract(image))
    except Exception:
        q.put([])


def _tesseract_fallback(image: np.ndarray, timeout: float) -> list[dict] | None:
    """Retry ``image`` with Tesseract, bounded and guaranteed-killed like the
    main worker above.

    ``ocr_image()`` already falls back from PaddleOCR to Tesseract when Paddle
    *raises* — but a cold/stalled PaddleOCR load doesn't raise, it just never
    returns, so that existing fallback never fires on a timeout. This extends
    the same fallback to a Paddle STALL: Tesseract is a lightweight CLI tool
    with none of PaddleOCR's model-load cost, so it's worth one bounded retry
    before giving up on the page entirely.
    """
    if not _tesseract_available():
        return None
    try:
        import multiprocessing as mp

        ctx = mp.get_context("spawn")
        q = ctx.Queue()
        p = ctx.Process(target=_tesseract_worker_proc, args=(image, q), daemon=True)
        p.start()
        p.join(timeout)
        if p.is_alive():
            _kill_worker(p)
            return None
        try:
            return q.get_nowait()
        finally:
            p.close()
    except Exception:
        return None


def ocr_image_with_timeout(image: np.ndarray, timeout: float) -> list[dict] | None:
    """Run :func:`ocr_image` under a hard, enforceable wall-clock budget.

    A worker THREAD cannot bound OCR reliably: PaddleOCR/Tesseract's native
    inference holds the GIL, so ``Thread.join(timeout)`` overshoots and the
    caller still hangs. This dispatches the image to a persistent worker
    PROCESS (started lazily, reused across calls) and waits at most
    ``timeout`` seconds for its answer.

    On timeout the worker is torn down and guaranteed dead — ``terminate()``
    first, escalating to ``kill()`` if it is still alive a couple of seconds
    later — so a stuck call can never leave an orphaned process silently
    burning a CPU core, and never poisons a later call with a stale answer.
    A fresh worker (paying the model-load cost again) is started lazily on the
    next call.

    Every OCR call site in the pipeline (page ingestion, discipline-scope text
    recovery, legend/template OCR) must go through this — a naked
    ``ocr_image()`` call has no bound and can hang the request thread forever.

    Returns the token list on success (``[]`` if nothing read), or ``None`` on
    timeout. Any failure to even spawn degrades to ``[]`` so the pipeline
    always continues.
    """
    import queue as _queue
    import time as _time
    import multiprocessing as mp

    global _worker_proc, _worker_task_q, _worker_result_q, _worker_call_seq

    with _worker_lock:
        try:
            if _worker_proc is None or not _worker_proc.is_alive():
                ctx = mp.get_context("spawn")  # spawn is thread-safe everywhere
                _worker_task_q = ctx.Queue()
                _worker_result_q = ctx.Queue()
                _worker_proc = ctx.Process(
                    target=_persistent_worker_loop,
                    args=(_worker_task_q, _worker_result_q),
                    daemon=True,
                )
                _worker_proc.start()
        except Exception:
            _worker_proc = _worker_task_q = _worker_result_q = None
            return []

        proc, task_q, result_q = _worker_proc, _worker_task_q, _worker_result_q
        _worker_call_seq += 1
        call_id = _worker_call_seq
        try:
            task_q.put((call_id, image))
        except Exception:
            _kill_worker(proc)
            _worker_proc = None
            return []

        deadline = _time.monotonic() + timeout
        while True:
            remaining = deadline - _time.monotonic()
            if remaining <= 0:
                _kill_worker(proc)
                _worker_proc = None    # respawn fresh on the next call
                # Paddle stalled rather than crashed, so ocr_image()'s own
                # per-call exception fallback never triggered — try Tesseract
                # once, bounded, before giving up on this image entirely.
                fallback = _tesseract_fallback(image, min(timeout, 30.0))
                return fallback if fallback is not None else None
            try:
                got_id, tokens = result_q.get(timeout=remaining)
            except _queue.Empty:
                continue
            except Exception:
                _kill_worker(proc)
                _worker_proc = None
                return []
            if got_id == call_id:
                return tokens
            # A stale answer to an earlier, already-abandoned call — discard
            # and keep waiting for this call's own result.
