"""Read-only Learning & Optimization API (Phase 6, FEATURE 10).

Exposes the template-quality / duplicate / consultant analytics maintained by
``app.services.template_optimizer``. Every endpoint is read-only — it reads the
optimizer sidecars and computes on demand — so it never modifies a template and
cannot affect detection. Mounted on the production app and (via the same router)
on the AI Lab portal.
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from app.config import get_settings
from app.services import template_optimizer as opt
from app.services.consultant_library import ConsultantLibrary
from app.services.symbol_library import SymbolLibrary

router = APIRouter()


def _libs() -> tuple[SymbolLibrary, ConsultantLibrary]:
    s = get_settings()
    return SymbolLibrary(s.symbol_library_dir), ConsultantLibrary(s.consultant_library_dir)


@router.get("/learning/report")
def report() -> dict:
    """The full learning report (totals + consultant stats + growth history)."""
    lib, clib = _libs()
    return opt.learning_report(lib, clib, write=False)


@router.get("/learning/templates")
def templates(symbol: str | None = None) -> dict:
    """Every template's quality stats across both libraries (optional ?symbol=)."""
    lib, clib = _libs()
    return {"templates": opt.templates_overview(lib, clib, symbol)}


@router.get("/learning/template/{symbol}")
def template(symbol: str) -> dict:
    """Quality stats for one symbol's templates (global + any consultant)."""
    lib, clib = _libs()
    rows = opt.templates_overview(lib, clib, symbol)
    if not rows:
        raise HTTPException(404, f"No templates tracked for symbol: {symbol!r}")
    return {"symbol": symbol, "templates": rows}


@router.get("/learning/duplicates")
def duplicates() -> dict:
    """Templates flagged as duplicates (duplicate_of + duplicate_score)."""
    lib, clib = _libs()
    return {"duplicates": opt.duplicates_overview(lib, clib)}


@router.get("/learning/consultants")
def consultants() -> dict:
    """Per-consultant optimization stats (top / most-used / weak / new symbols)."""
    _lib, clib = _libs()
    return {"consultants": opt.consultant_optimization(clib)}


@router.get("/learning/statistics")
def statistics() -> dict:
    """Summary counters: totals, active/weak/duplicate/rejected, avg confidence."""
    lib, clib = _libs()
    return opt.statistics(lib, clib)
