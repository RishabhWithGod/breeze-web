"""Stage 4 — schedule / table extraction.

Strategy (cheapest first):
  1. pdfplumber tables on the original PDF (works for vector/text PDFs)
  2. regex mining of page text for wire sizes & circuit numbers
  3. OpenAI Vision as a fallback for pages that clearly contain a schedule but
     yielded no structured table (raster scans / merged cells)

Produces panel schedules, equipment items, wire sizes and circuits.
"""
from __future__ import annotations

import multiprocessing as mp
import re
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from app.models.schemas import Circuit, EquipmentItem, PanelSchedule, WireSize
from app.services.openai_vision import VisionClient
from app.services.pdf_ingestion import Document

# AWG / kcmil / mm² wire callouts, e.g. "#12 AWG", "3/0", "250 kcmil", "2.5mm2"
WIRE_RE = re.compile(
    r"\b(?:#?\s?(?:1[02468]|[2468]|1/0|2/0|3/0|4/0|\d{1,3})\s?(?:AWG|awg)"
    r"|\d{2,4}\s?(?:kcmil|KCMIL|MCM|mcm)"
    r"|\d(?:\.\d)?\s?mm2)\b"
)
# Circuit callouts. Accepts common header variants (CKT / CCT / CIRCUIT / CIR)
# and an optional "NO"/"NO." token, e.g. "CKT 12", "CIRCUIT NO. 3", "CCT#4A".
CIRCUIT_RE = re.compile(
    r"\b(?:CKT|CCT|CIRCUIT|CIR)\.?\s*(?:NO\.?|#)?\s*([0-9]{1,3}[A-Z]?)\b", re.I
)
PANEL_HDR = re.compile(r"\bPANEL(?:BOARD)?\s*(?:SCHEDULE|[: ]+([A-Z0-9\-]+))", re.I)
EQUIP_HDR = re.compile(r"\bEQUIPMENT\s+SCHEDULE\b|\bMECHANICAL\s+SCHEDULE\b", re.I)


@dataclass
class TableExtraction:
    panel_schedules: list[PanelSchedule] = field(default_factory=list)
    equipment: list[EquipmentItem] = field(default_factory=list)
    wire_sizes: list[WireSize] = field(default_factory=list)
    circuits: list[Circuit] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)


def _looks_like_panel(headers: list[str]) -> bool:
    joined = " ".join(h.lower() for h in headers if h)
    keys = ("ckt", "circuit", "breaker", "pole", "load", "va", "amp", "phase")
    return sum(k in joined for k in keys) >= 2


def _looks_like_equipment(headers: list[str]) -> bool:
    joined = " ".join(h.lower() for h in headers if h)
    keys = ("tag", "mark", "description", "rating", "hp", "kw", "voltage", "model")
    return sum(k in joined for k in keys) >= 2


def _clean_row(headers: list[str], row: list) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for h, v in zip(headers, row):
        key = (h or "").strip() or f"col{len(out)}"
        out[key] = (v or "").strip() if isinstance(v, str) else v
    return out


def _extract_page_tables_worker(args: tuple[str, int, str, int]) -> dict[str, Any]:
    """Runs in a worker process: one page's pdfplumber extraction, in
    isolation from every other page.

    Takes only picklable primitives (never the `Document`/`VisionClient` the
    caller has) and never raises -- any failure, at any granularity, becomes
    a warning in the returned dict instead, exactly like the old sequential
    loop's per-page/per-table try/except did.
    """
    pdf_path, i, text, number = args
    page_result: dict[str, Any] = {
        "index": i,
        "schedule_text": False,
        "has_table": False,
        "panel_schedules": [],
        "circuits": [],
        "equipment": [],
        "misc_tables": [],
        "warnings": [],
    }
    try:
        import pdfplumber

        with pdfplumber.open(pdf_path) as pdf:
            ppage = pdf.pages[i]
            try:
                tables = ppage.extract_tables() or []
            except Exception:
                tables = []

            if PANEL_HDR.search(text) or EQUIP_HDR.search(text):
                page_result["schedule_text"] = True

            for table in tables:
                # Per-table isolation: a single malformed table must not
                # abort the remaining tables on this page.
                try:
                    if not table or len(table) < 2:
                        continue
                    headers = [(c or "").strip() for c in table[0]]
                    rows = [_clean_row(headers, r) for r in table[1:] if any(r)]
                    if not rows:
                        continue
                    page_result["has_table"] = True
                    if _looks_like_panel(headers):
                        pm = PANEL_HDR.search(text)
                        pname = (pm.group(1) or "").strip() if pm and pm.group(1) else ""
                        page_result["panel_schedules"].append(
                            PanelSchedule(page=number, panel_name=pname, rows=rows, raw_headers=headers)
                        )
                        page_result["circuits"].extend(_circuits_from_rows(number, pname, headers, rows))
                    elif _looks_like_equipment(headers):
                        page_result["equipment"].extend(_equipment_from_rows(number, headers, rows))
                    else:
                        page_result["misc_tables"].append(
                            {"page": number, "headers": headers, "rows": rows}
                        )
                except Exception as exc:
                    page_result["warnings"].append(f"Table extraction failed on page {number}: {exc}")
    except Exception as exc:
        page_result["warnings"].append(f"Page {i + 1} table extraction failed: {exc}")
    return page_result


def extract_tables(
    pdf_path: str, document: Document, vision: VisionClient, debug=None
) -> TableExtraction:
    result = TableExtraction()
    pages_with_schedule_text: list[int] = []
    pages_with_tables: set[int] = set()

    # ---- 1. pdfplumber structured tables (parallel across pages) -------- #
    #
    # Each page's extraction is independent (its own pdfplumber page, its own
    # local findings) and CPU-bound pure-Python work, which the GIL would
    # serialise under threads -- a process pool is what actually uses the
    # other cores. Workers get only picklable primitives (path + this page's
    # own blank/duplicate/text/number), never `document` or `vision`
    # themselves (large page images and a stateful, non-picklable HTTP
    # client -- see `_extract_tables_with_timeout`'s own note on this).
    # Results are merged back in page order below, so the *set* of tables
    # found and the order they're appended in is byte-identical to the old
    # sequential loop -- only the wall-clock time changes.
    try:
        import pdfplumber

        with pdfplumber.open(pdf_path) as pdf:
            limit = min(len(pdf.pages), len(document.pages))
            tasks = []
            for i in range(limit):
                page_obj = document.pages[i]
                if page_obj.blank or page_obj.duplicate_of is not None:
                    continue
                tasks.append((pdf_path, i, page_obj.text, page_obj.number))

            if tasks:
                # `extract_tables()` itself already runs on a worker thread
                # (FastAPI's executor, from `upload.py`) alongside the
                # persistent OCR worker's own threads -- forking a new
                # process from a multi-threaded process risks the classic
                # fork-deadlock hazard (a lock held by some other thread at
                # fork time stays locked forever in the child). `spawn`
                # sidesteps that entirely by starting each worker fresh,
                # the same choice `ocr_engine.py` makes for the same reason.
                ctx = mp.get_context("spawn")
                with ProcessPoolExecutor(max_workers=min(4, len(tasks)), mp_context=ctx) as pool:
                    page_results = list(pool.map(_extract_page_tables_worker, tasks))

                for page_result in page_results:
                    i = page_result["index"]
                    if page_result["schedule_text"]:
                        pages_with_schedule_text.append(i)
                    if page_result["has_table"]:
                        pages_with_tables.add(i)
                    result.panel_schedules.extend(page_result["panel_schedules"])
                    result.circuits.extend(page_result["circuits"])
                    result.equipment.extend(page_result["equipment"])
                    for mt in page_result["misc_tables"]:
                        result.raw.setdefault("misc_tables", []).append(mt)
                    result.warnings.extend(page_result["warnings"])
    except Exception as exc:  # pragma: no cover
        result.warnings.append(f"pdfplumber table extraction failed: {exc}")

    # ---- 2. regex text mining (wire sizes, loose circuits) -------------- #
    for page in document.unique_pages:
        _mine_text(page.number, page.text, result)

    # ---- 3. Vision fallback for schedule pages with no parsed table ----- #
    for i in pages_with_schedule_text:
        if i in pages_with_tables:
            continue
        page = document.pages[i]
        kind = "panel schedule" if PANEL_HDR.search(page.text) else "equipment schedule"
        data = vision.read_table(page.image, kind=kind)
        if data and data.get("rows"):
            headers = data.get("headers", [])
            rows = data.get("rows", [])
            if kind == "panel schedule":
                result.panel_schedules.append(
                    PanelSchedule(
                        page=page.number,
                        panel_name=str(data.get("title", "")),
                        rows=rows,
                        raw_headers=headers,
                    )
                )
                result.circuits.extend(
                    _circuits_from_rows(page.number, str(data.get("title", "")), headers, rows)
                )
            else:
                result.equipment.extend(_equipment_from_rows(page.number, headers, rows))
        else:
            result.warnings.append(
                f"Schedule detected on page {page.number} but could not be parsed."
            )

    result.wire_sizes = _dedupe_wires(result.wire_sizes)
    result.circuits = _dedupe_circuits(result.circuits)

    if debug is not None:
        debug.json(
            "ocr.json",
            {
                "panel_schedules": [p.model_dump() for p in result.panel_schedules],
                "equipment": [e.model_dump() for e in result.equipment],
                "wire_sizes": [w.model_dump() for w in result.wire_sizes],
                "circuits": [c.model_dump() for c in result.circuits],
                "warnings": result.warnings,
            },
        )
    return result


# ---------------------------------------------------------------------- #
def _circuits_from_rows(page: int, panel: str, headers: list[str], rows: list) -> list[Circuit]:
    out: list[Circuit] = []
    hl = [(h or "").lower() for h in headers]

    def col(*names):
        for idx, h in enumerate(hl):
            if any(nm in h for nm in names):
                return idx
        return None

    cnum = col("ckt", "cct", "circuit", "cir", "position", "pos", "no")
    cdesc = col("description", "load", "served")
    cbrk = col("breaker", "trip", "amp", "pole")
    for r in rows:
        values = list(r.values()) if isinstance(r, dict) else list(r)
        num = str(values[cnum]).strip() if cnum is not None and cnum < len(values) else ""
        if not num or not any(ch.isdigit() for ch in num):
            continue
        out.append(
            Circuit(
                page=page,
                number=num,
                description=str(values[cdesc]).strip() if cdesc is not None and cdesc < len(values) else "",
                breaker=str(values[cbrk]).strip() if cbrk is not None and cbrk < len(values) else "",
                panel=panel,
            )
        )
    return out


def _equipment_from_rows(page: int, headers: list[str], rows: list) -> list[EquipmentItem]:
    out: list[EquipmentItem] = []
    hl = [(h or "").lower() for h in headers]

    def col(*names):
        for idx, h in enumerate(hl):
            if any(nm in h for nm in names):
                return idx
        return None

    ctag = col("tag", "mark", "id")
    cdesc = col("description", "name", "item")
    crate = col("rating", "hp", "kw", "voltage", "amp")
    for r in rows:
        values = list(r.values()) if isinstance(r, dict) else list(r)
        tag = str(values[ctag]).strip() if ctag is not None and ctag < len(values) else ""
        desc = str(values[cdesc]).strip() if cdesc is not None and cdesc < len(values) else ""
        if not tag and not desc:
            continue
        out.append(
            EquipmentItem(
                page=page,
                tag=tag,
                description=desc,
                rating=str(values[crate]).strip() if crate is not None and crate < len(values) else "",
                extra=r if isinstance(r, dict) else {},
            )
        )
    return out


def _mine_text(page: int, text: str, result: TableExtraction) -> None:
    seen: dict[str, int] = {}
    for m in WIRE_RE.finditer(text):
        size = re.sub(r"\s+", " ", m.group(0).strip().upper())
        # normalise AWG callouts to the "#NN AWG" form used by the price book
        if size.endswith("AWG") and not size.startswith("#"):
            size = "#" + size
        seen[size] = seen.get(size, 0) + 1
    for size, count in seen.items():
        result.wire_sizes.append(WireSize(page=page, size=size, count=count, context="text"))

    for m in CIRCUIT_RE.finditer(text):
        result.circuits.append(Circuit(page=page, number=m.group(1), description="", panel=""))


def _dedupe_wires(wires: list[WireSize]) -> list[WireSize]:
    agg: dict[tuple[int, str], WireSize] = {}
    for w in wires:
        key = (w.page, w.size)
        if key in agg:
            agg[key].count += w.count
        else:
            agg[key] = w
    return list(agg.values())


def _dedupe_circuits(circuits: list[Circuit]) -> list[Circuit]:
    seen: set[tuple[int, str, str]] = set()
    out: list[Circuit] = []
    for c in circuits:
        key = (c.page, c.number, c.panel)
        if key in seen:
            continue
        seen.add(key)
        out.append(c)
    return out
