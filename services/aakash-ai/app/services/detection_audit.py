"""Per-symbol detection funnel audit — WHERE did a legend symbol disappear?

The question this answers
-------------------------
"Light fixture: 0" has at least eight different causes, and they need completely
different fixes:

* the legend row was never accepted, so the symbol does not exist for this run;
* the row was accepted but no usable template could be cut from it;
* a template existed but the matcher found nothing (scale / rotation / style);
* candidates were found and the region gate removed them;
* candidates were found and symbol validation removed them;
* candidates were found and negative feedback memory suppressed them;
* candidates were found and NMS collapsed them into another identity;
* it genuinely is not on the drawing.

Aggregate totals cannot distinguish these. This module accumulates the funnel PER
LEGEND SYMBOL and names the stage where the count reached zero, so a recall
problem is diagnosed from evidence instead of guessed at by lowering a threshold.

It is pure accounting. Nothing here detects, validates, suppresses or counts
anything — it observes the stages the pipeline already runs and writes
``debug/<run_id>/detection_audit.json``. A failure inside it can never change a
result.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

# Stage names, in pipeline order. ``failure_stage`` is the FIRST of these at which
# a symbol's surviving count became zero.
STAGE_LEGEND = "legend_row"
STAGE_TEMPLATE = "template_creation"
STAGE_MATCH = "template_match"
STAGE_REGION = "region_gate"
STAGE_VALIDATION = "validation"
STAGE_NEGATIVE = "negative_memory"
STAGE_NMS = "nms"
STAGE_NONE = None


@dataclass
class SymbolAudit:
    """The funnel for ONE legend symbol."""

    legend_symbol_id: str = ""
    display_name: str = ""
    raw_legend_text: str = ""
    legend_page: int | None = None

    legend_row_accepted: bool = True
    legend_row_verdict: str = "accepted"
    legend_row_reason: str = ""

    template_created: bool = False
    template_count: int = 0
    template_reason: str = ""
    template_source: str = ""

    drawing_pages_searched: list[int] = field(default_factory=list)

    raw_candidates: int = 0
    region_rejected: int = 0
    region_uncertain: int = 0
    symbol_validation_rejected: int = 0
    negative_memory_rejected: int = 0
    nms_suppressed: int = 0
    final_count: int = 0

    failure_stage: str | None = None
    notes: list[str] = field(default_factory=list)

    def derive_failure_stage(self) -> str | None:
        """The FIRST stage at which this symbol's surviving count hit zero.

        Returns ``None`` when the symbol has final detections, or when it has none
        and never had any candidates for a legitimate reason that is already
        recorded upstream (no template, no accepted row)."""
        if self.final_count > 0:
            return STAGE_NONE
        if not self.legend_row_accepted:
            return STAGE_LEGEND
        if not self.template_created:
            return STAGE_TEMPLATE
        if self.raw_candidates == 0:
            # A template existed and searched the drawing, and nothing matched. This
            # is the genuinely interesting case: template quality, scale, rotation or
            # drafting-style mismatch — NOT a suppression problem.
            return STAGE_MATCH
        # Candidates existed and something removed them all. Attribute to the stage
        # that removed the most, so the biggest lever is named.
        losses = [
            (self.region_rejected, STAGE_REGION),
            (self.symbol_validation_rejected, STAGE_VALIDATION),
            (self.negative_memory_rejected, STAGE_NEGATIVE),
            (self.nms_suppressed, STAGE_NMS),
        ]
        losses.sort(key=lambda p: p[0], reverse=True)
        return losses[0][1] if losses[0][0] > 0 else STAGE_MATCH

    def to_dict(self) -> dict:
        return {
            "legend_symbol_id": self.legend_symbol_id,
            "display_name": self.display_name,
            "raw_legend_text": self.raw_legend_text,
            "legend_page": self.legend_page,
            "legend_row_accepted": self.legend_row_accepted,
            "legend_row_verdict": self.legend_row_verdict,
            "legend_row_reason": self.legend_row_reason,
            "template_created": self.template_created,
            "template_count": self.template_count,
            "template_source": self.template_source,
            "template_reason": self.template_reason,
            "drawing_pages_searched": list(self.drawing_pages_searched),
            "raw_candidates": self.raw_candidates,
            "region_rejected": self.region_rejected,
            "region_uncertain": self.region_uncertain,
            "symbol_validation_rejected": self.symbol_validation_rejected,
            "negative_memory_rejected": self.negative_memory_rejected,
            "nms_suppressed": self.nms_suppressed,
            "final_count": self.final_count,
            "failure_stage": self.failure_stage,
            "notes": list(self.notes),
        }


class DetectionAudit:
    """Accumulates the per-symbol funnel for one run.

    Keyed by ``legend_symbol_id`` where a detection has one, and by the normalised
    class name otherwise — so a detection with no legend provenance is still
    accounted for rather than dropped from the audit.
    """

    def __init__(self, run_id: str = "") -> None:
        self.run_id = run_id
        self.symbols: dict[str, SymbolAudit] = {}
        self.run: dict = {
            "run_id": run_id, "pdf_pages": 0, "legend_pages": 0,
            "drawing_pages": 0, "drawing_page_numbers": [],
            "legend_rows_parsed": 0, "legend_rows_accepted": 0,
            "legend_rows_rejected": 0, "legend_rows_ambiguous": 0,
            "templates_created": 0, "raw_candidates": 0,
            "region_rejected": 0, "region_uncertain": 0,
            "validation_rejected": 0, "negative_memory_rejected": 0,
            "nms_suppressed": 0, "final_detections": 0,
            "classes_with_detections": 0, "zero_count_legend_symbols": 0,
            "legend_extraction_note": "",
        }

    # --- keys ------------------------------------------------------------- #
    @staticmethod
    def _key(legend_symbol_id: str, name: str) -> str:
        return legend_symbol_id or f"name:{' '.join(str(name or '').split()).lower()}"

    def _slot(self, legend_symbol_id: str = "", name: str = "") -> SymbolAudit:
        key = self._key(legend_symbol_id, name)
        rec = self.symbols.get(key)
        if rec is None:
            rec = SymbolAudit(legend_symbol_id=legend_symbol_id,
                              display_name=name or "(unattributed)")
            if not legend_symbol_id:
                rec.notes.append("no legend provenance — accounted for by class name")
            self.symbols[key] = rec
        return rec

    def slot_for(self, det) -> SymbolAudit:
        return self._slot(getattr(det, "legend_symbol_id", "") or "", det.name)

    # --- stage recorders --------------------------------------------------- #
    def record_pages(self, *, pdf_pages: int, legend_pages: int,
                     drawing_pages: list[int]) -> None:
        self.run["pdf_pages"] = pdf_pages
        self.run["legend_pages"] = legend_pages
        self.run["drawing_pages"] = len(drawing_pages)
        self.run["drawing_page_numbers"] = sorted(drawing_pages)

    def record_vocabulary(self, vocabulary, *, parsed_rows: int = 0) -> None:
        """Seed one slot per ACCEPTED legend symbol, plus a record of the rows that
        were refused — so a symbol that never entered the run is visible as such."""
        syms = list(getattr(vocabulary, "symbols", []) or []) if vocabulary else []
        self.run["legend_rows_parsed"] = parsed_rows
        self.run["legend_rows_accepted"] = len(syms)
        rejected = list(getattr(vocabulary, "rejected_rows", []) or [])
        ambiguous = list(getattr(vocabulary, "ambiguous_rows", []) or [])
        self.run["legend_rows_rejected"] = len(rejected)
        self.run["legend_rows_ambiguous"] = len(ambiguous)
        for s in syms:
            rec = self._slot(s.id, s.display_name)
            rec.display_name = s.display_name
            rec.raw_legend_text = getattr(s, "source_row", "") or s.display_name
            rec.legend_page = getattr(s, "legend_page", None)
            rec.legend_row_accepted = True
            rec.legend_row_verdict = "accepted"
        # Refused rows are recorded as their own entries so nothing is silent.
        for bucket, verdict in ((rejected, "rejected"), (ambiguous, "ambiguous")):
            for row in bucket:
                name = row.get("display") or row.get("row") or "(row)"
                rec = self._slot("", f"[{verdict}] {name}")
                rec.raw_legend_text = row.get("row", "")
                rec.legend_row_accepted = False
                rec.legend_row_verdict = verdict
                rec.legend_row_reason = row.get("reason", "")
        if not syms:
            self.run["legend_extraction_note"] = (
                "NO legend rows were accepted for this run — every symbol below "
                "therefore has no legend identity, and the output vocabulary cannot "
                "be legend-driven. Diagnose legend extraction before detection.")

    def record_templates(self, identities: dict, *, pages_searched: list[int]) -> None:
        """``identities`` is the matcher's ``{template_key: identity}`` map."""
        self.run["templates_created"] = len(identities or {})
        for key, ident in (identities or {}).items():
            lid = (ident or {}).get("legend_symbol_id", "") or ""
            rec = self._slot(lid, (ident or {}).get("legend_display_name") or key)
            rec.template_created = True
            rec.template_count += 1
            rec.template_source = (ident or {}).get("template_source", "")
            rec.drawing_pages_searched = sorted(pages_searched)
            if (ident or {}).get("ambiguous"):
                rec.notes.append(
                    "several legend rows collapsed onto this template key")
        # An accepted legend symbol with no template is the STAGE_TEMPLATE failure.
        for rec in self.symbols.values():
            if rec.legend_row_accepted and not rec.template_created:
                rec.template_reason = (
                    "no template was cut from this legend row (crop missing, "
                    "text-only, too small, or refused by template validation)")

    def record_candidates(self, detections: list) -> None:
        self.run["raw_candidates"] = len(detections)
        for d in detections:
            self._slot(getattr(d, "legend_symbol_id", "") or "", d.name).raw_candidates += 1

    def record_region_gate(self, rejected: list, uncertain: list) -> None:
        self.run["region_rejected"] = len(rejected)
        self.run["region_uncertain"] = len(uncertain)
        for d, _why in rejected:
            self.slot_for(d).region_rejected += 1
        for d, _why in uncertain:
            self.slot_for(d).region_uncertain += 1

    def record_validation(self, rejected: list) -> None:
        self.run["validation_rejected"] = len(rejected)
        for d in rejected:
            self.slot_for(d).symbol_validation_rejected += 1

    def record_negative_memory(self, suppressed: list) -> None:
        """``suppressed`` is ``feedback_apply``'s list of SuppressedDetection."""
        self.run["negative_memory_rejected"] = len(suppressed or [])
        for s in (suppressed or []):
            rec = self._slot("", getattr(s, "name", ""))
            rec.negative_memory_rejected += 1
            rec.notes.append(f"feedback suppressed: {getattr(s, 'reason', '')}")

    def record_nms(self, suppressed_pairs: list, *, dedupe_removed: int = 0) -> None:
        self.run["nms_suppressed"] = len(suppressed_pairs or []) + max(0, dedupe_removed)
        for pair in (suppressed_pairs or []):
            dropped = pair[0] if isinstance(pair, tuple) else pair
            self.slot_for(dropped).nms_suppressed += 1

    def record_final(self, detections: list) -> None:
        self.run["final_detections"] = len(detections)
        for d in detections:
            self.slot_for(d).final_count += 1
        self.run["classes_with_detections"] = sum(
            1 for r in self.symbols.values() if r.final_count > 0)
        self.run["zero_count_legend_symbols"] = sum(
            1 for r in self.symbols.values()
            if r.legend_row_accepted and r.final_count == 0)

    # --- output ------------------------------------------------------------ #
    def finalize(self) -> dict:
        for rec in self.symbols.values():
            rec.failure_stage = rec.derive_failure_stage()
        by_stage: dict[str, int] = {}
        for rec in self.symbols.values():
            if rec.failure_stage:
                by_stage[rec.failure_stage] = by_stage.get(rec.failure_stage, 0) + 1
        # Accepted legend symbols first, in legend order, then refused rows.
        ordered = sorted(
            self.symbols.values(),
            key=lambda r: (not r.legend_row_accepted, -r.final_count,
                           r.display_name.lower()))
        out = {
            "run": {**self.run, "failure_stage_histogram": dict(sorted(by_stage.items()))},
            "symbols": [r.to_dict() for r in ordered],
        }
        logger.info(
            "detection audit | legend rows accepted=%d templates=%d candidates=%d "
            "final=%d | failure stages: %s",
            self.run["legend_rows_accepted"], self.run["templates_created"],
            self.run["raw_candidates"], self.run["final_detections"],
            out["run"]["failure_stage_histogram"] or "none")
        return out

    def table(self, limit: int = 200) -> str:
        """The mandated per-symbol table, as plain text for a report/log."""
        rows = [r for r in sorted(
            self.symbols.values(),
            key=lambda r: (not r.legend_row_accepted, -r.final_count,
                           r.display_name.lower()))][:limit]
        w = 46
        head = (f"| {'Legend Symbol':{w}} | Tmpl | Cand | Rej | Final | "
                f"Failure Stage        |")
        sep = f"|{'-' * (w + 2)}|------|------|-----|-------|----------------------|"
        lines = [head, sep]
        for r in rows:
            rej = (r.region_rejected + r.symbol_validation_rejected
                   + r.negative_memory_rejected + r.nms_suppressed)
            lines.append(
                f"| {r.display_name[:w]:{w}} | {'yes' if r.template_created else ' no':>4} "
                f"| {r.raw_candidates:>4} | {rej:>3} | {r.final_count:>5} "
                f"| {str(r.failure_stage or '-')[:20]:20} |")
        return "\n".join(lines)
