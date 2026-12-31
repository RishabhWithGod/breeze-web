"""The AI provider: the one place the takeoff engine asks an outside AI model for help.

The engine never depends on it. Counting is done by the shape matcher and keyword rules, and every call
below has a fallback, so the service runs with no provider at all (AI_PROVIDER empty). A provider adds
the reading jobs that need judgment: legend rows the rules don't know, panel schedules, a second look at
unsure matches, finding devices and light fixtures the matcher missed, reading fixture schedules, and
building a legend for sets that have none.

To plug in an AI model:
  1. Subclass AIProvider in your own module and fill in the nine methods below (any you leave out are
     skipped, exactly as when no provider is set).
  2. In each method, call self.begin_request() before every request to your model and
     self.record_usage(tokens_in, tokens_out, cost_usd) after it, so the per-takeoff spend cap works.
  3. Set AI_PROVIDER=your_module:YourClass in the service's .env (your module must be importable).
     Read your own model's key and settings from the environment in your __init__.

Images are 8-bit grayscale numpy arrays (black ink on white). Positions inside a tile are 0 to 1000 across
the image, (0, 0) at the top left. Each method returns plain Python lists and dicts exactly as documented;
the JSON Schemas below describe the same shapes, ready for a model's structured-output feature.
Raise LlmError (or any exception) when a request fails; the engine falls back and the takeoff still finishes.
"""
from __future__ import annotations

import copy
import importlib
import logging
import threading
from typing import Any, Optional

import numpy as np

log = logging.getLogger(__name__)

KINDS = ["troffer", "receptacle", "gfci", "switch", "exit", "panel", "breaker", "junction", "pullbox",
         "fitting", "splice", "groundrod", "lightningrod", "conduit", "wire", "mc", "groundring", "groundwire", "other"]
CATEGORIES = ["Conduit & Fittings", "Wire", "Devices", "Equipment", "Grounding", "Other"]

JOB_CAP_USD = 20.0


class LlmError(RuntimeError):
    pass


class CostCapReached(LlmError):
    """This job has spent its AI budget. Callers fall back as for any failed request."""


class ProviderUnavailable(LlmError):
    """The AI account cannot serve requests (no credit, bad key). Callers fall back as for any failed request."""


class NotProvided(LlmError):
    """The provider does not implement this method. Callers fall back as for any failed request."""


def _nullable(t: str) -> dict:
    return {"anyOf": [{"type": t}, {"type": "null"}]}


# Output shapes of each method, as JSON Schema (for models with structured output).
SCHEMAS: dict[str, dict] = {
    "map_legend": {
        "type": "object", "additionalProperties": False, "required": ["rows"],
        "properties": {"rows": {"type": "array", "items": {
            "type": "object", "additionalProperties": False,
            "required": ["index", "kind", "category", "commodityHint"],
            "properties": {
                "index": {"type": "integer"},
                "kind": {"type": "string", "enum": KINDS},
                "category": {"type": "string", "enum": CATEGORIES},
                "commodityHint": _nullable("string"),
            }}}},
    },
    "read_panel_schedules": {
        "type": "object", "additionalProperties": False, "required": ["panels"],
        "properties": {"panels": {"type": "array", "items": {
            "type": "object", "additionalProperties": False, "required": ["panel", "voltage", "circuits"],
            "properties": {
                "panel": {"type": "string"},
                "voltage": _nullable("string"),
                "circuits": {"type": "array", "items": {
                    "type": "object", "additionalProperties": False,
                    "required": ["ckt", "desc", "amps", "poles", "va", "phase"],
                    "properties": {
                        "ckt": {"type": "integer"}, "desc": {"type": "string"},
                        "amps": _nullable("integer"), "poles": {"type": "integer"},
                        "va": _nullable("integer"), "phase": _nullable("string"),
                    }}},
            }}}},
    },
    "verify_matches": {
        "type": "object", "additionalProperties": False, "required": ["answers"],
        "properties": {"answers": {"type": "array", "items": {
            "type": "object", "additionalProperties": False, "required": ["index", "same"],
            "properties": {"index": {"type": "integer"}, "same": {"type": "boolean"}}}}},
    },
    "find_symbols": {
        "type": "object", "additionalProperties": False, "required": ["found"],
        "properties": {"found": {"type": "array", "items": {
            "type": "object", "additionalProperties": False, "required": ["symbol", "x", "y"],
            "properties": {"symbol": {"type": "integer"}, "x": {"type": "integer"}, "y": {"type": "integer"}}}}},
    },
    "find_fixtures": {
        "type": "object", "additionalProperties": False, "required": ["fixtures"],
        "properties": {"fixtures": {"type": "array", "items": {
            "type": "object", "additionalProperties": False, "required": ["type", "x", "y"],
            "properties": {"type": {"type": "string"}, "x": {"type": "integer"}, "y": {"type": "integer"}}}}},
    },
    "verify_fixtures": {
        "type": "object", "additionalProperties": False, "required": ["answers"],
        "properties": {"answers": {"type": "array", "items": {
            "type": "object", "additionalProperties": False, "required": ["index", "yes"],
            "properties": {"index": {"type": "integer"}, "yes": {"type": "boolean"}}}}},
    },
    "build_legend": {
        "type": "object", "additionalProperties": False, "required": ["symbols"],
        "properties": {"symbols": {"type": "array", "items": {
            "type": "object", "additionalProperties": False,
            "required": ["name", "kind", "x0", "y0", "x1", "y1"],
            "properties": {
                "name": {"type": "string"}, "kind": {"type": "string", "enum": KINDS},
                "x0": {"type": "integer"}, "y0": {"type": "integer"}, "x1": {"type": "integer"}, "y1": {"type": "integer"},
            }}}},
    },
    "read_fixture_types": {
        "type": "object", "additionalProperties": False, "required": ["types"],
        "properties": {"types": {"type": "array", "items": {
            "type": "object", "additionalProperties": False, "required": ["tag", "description", "manufacturer", "model"],
            "properties": {"tag": {"type": "string"}, "description": {"type": "string"},
                           "manufacturer": {"type": "string"}, "model": {"type": "string"}}}}},
    },
}


class AIProvider:
    """Base class for an AI model the takeoff engine can call. One instance serves the whole worker;
    for_job() gives each takeoff its own usage counters and spend cap. Methods may be called from
    several threads at once (see AI_PARALLEL), so keep your client thread-safe."""

    def __init__(self, cap_usd: float = JOB_CAP_USD):
        self.cap_usd = cap_usd
        self.calls = 0
        self.tokens_in = 0
        self.tokens_out = 0
        self.spent_usd = 0.0
        self.capped = False
        self.unavailable: str | None = None  # "credit" or "key" once the account refused a request
        self._lock = threading.Lock()

    # ---- bookkeeping (no need to override) ----

    def for_job(self) -> "AIProvider":
        """A provider for one job: same connection, its own usage, and the per-job cost cap."""
        job = copy.copy(self)
        job.calls = job.tokens_in = job.tokens_out = 0
        job.spent_usd = 0.0
        job.capped = False
        job.unavailable = None
        job._lock = threading.Lock()
        return job

    def cost_usd(self) -> float:
        with self._lock:
            return self.spent_usd

    def usage(self) -> tuple[int, int, int]:
        """(calls, input tokens, output tokens) so far, for per-job deltas."""
        with self._lock:
            return self.calls, self.tokens_in, self.tokens_out

    def begin_request(self) -> None:
        """Call before each request to the model. Raises when the job's budget is spent or the account is down."""
        if self.cap_usd > 0 and self.cost_usd() >= self.cap_usd:
            self.capped = True
            raise CostCapReached(f"AI cost cap of ${self.cap_usd:.0f} reached")
        if self.unavailable:
            raise ProviderUnavailable(f"AI unavailable ({self.unavailable})")
        with self._lock:
            self.calls += 1

    def record_usage(self, tokens_in: int = 0, tokens_out: int = 0, cost_usd: float = 0.0) -> None:
        """Call after each request with what it used and cost."""
        with self._lock:
            self.tokens_in += tokens_in
            self.tokens_out += tokens_out
            self.spent_usd += cost_usd

    def mark_unavailable(self, why: str) -> None:
        """Call with "credit" or "key" when the account refuses requests; the rest of the job skips the AI
        and the takeoff shows the reviewer a neutral notice."""
        self.unavailable = why

    # ---- the nine jobs: override the ones your model can do ----

    def map_legend(self, descriptions: list[str]) -> list[dict]:
        """Legend rows the keyword rules didn't recognise. For each description (a row of the drawing set's
        symbol legend) return {index, kind, category, commodityHint}: kind from KINDS, category from
        CATEGORIES, commodityHint a short purchasable description or None. 'other' = not a countable item."""
        raise NotProvided("map_legend")

    def read_panel_schedules(self, page_text: str) -> list[dict]:
        """page_text is one sheet's text, one run per line, each prefixed with its [x, y] in points (y down).
        Return every panel schedule on it as {panel, voltage, circuits: [{ckt, desc, amps, poles, va, phase}]},
        skipping spares and spaces. [] when the sheet has none."""
        raise NotProvided("read_panel_schedules")

    def verify_matches(self, legend_img: np.ndarray, legend_text: str, crops: list[np.ndarray]) -> list[Optional[bool]]:
        """Second look at unsure matches: for each crop, is the symbol at its centre the same symbol as
        legend_img (described by legend_text)? It may be rotated, with lines or text overlapping.
        Return one True/False (or None if unsure) per crop, in order."""
        raise NotProvided("verify_matches")

    def find_symbols(self, legend: list[tuple[str, np.ndarray]], tile: np.ndarray) -> list[dict]:
        """Plan look: legend is [(name, symbol image)], tile a piece of a power plan. Return every place a
        legend symbol is drawn as {symbol: index into legend, x, y} (centre, 0-1000 across the tile).
        Skip symbols cut off at the edge and anything inside legends, schedules, notes or title blocks."""
        raise NotProvided("find_symbols")

    def find_fixtures(self, types: list[tuple[str, str]], tile: np.ndarray) -> list[dict]:
        """Fixture look: types is [(type tag, description)] from the fixture schedule, tile a piece of a
        lighting plan. Return every light fixture as {type, x, y} (fixture centre, 0-1000 across the tile).
        A tag beside a row of identical fixtures applies to each; a track light counts once."""
        raise NotProvided("find_fixtures")

    def verify_fixtures(self, tag: str, description: str, crops: list[np.ndarray], at_tag: bool) -> list[Optional[bool]]:
        """Close-up check for the fixture look. at_tag=True: each crop is centred on the text `tag`; is it a
        fixture type tag labelling a fixture beside it? at_tag=False: each crop is centred on a spot called a
        fixture of this type; is a fixture of that type drawn there? One True/False/None per crop, in order."""
        raise NotProvided("verify_fixtures")

    def build_legend(self, tile: np.ndarray) -> list[dict]:
        """The set has no legend: which countable electrical symbols are drawn on this piece of plan?
        Return each different symbol once as {name, kind, x0, y0, x1, y1}: a standard legend name, a kind
        from KINDS, and a tight box (0-1000 across the tile) around one clear example."""
        raise NotProvided("build_legend")

    def read_fixture_types(self, piece: np.ndarray) -> list[dict]:
        """If this piece of a sheet shows a light fixture schedule, return every type as
        {tag, description, manufacturer, model} (tag exactly as written; manufacturer/model "" when not shown).
        [] when there is no fixture schedule."""
        raise NotProvided("read_fixture_types")


def make_llm(provider: str, cap_usd: float = JOB_CAP_USD) -> Optional[AIProvider]:
    """Loads the provider named by AI_PROVIDER ("module:Class"). None when it's empty: the engine runs on its own."""
    if not provider:
        log.info("AI_PROVIDER not set: legend mapping uses rules only, panel schedules and second looks are skipped")
        return None
    mod, _, cls = provider.partition(":")
    klass = getattr(importlib.import_module(mod), cls or "Provider")
    p = klass(cap_usd=cap_usd)
    if not isinstance(p, AIProvider):
        raise TypeError(f"{provider} must subclass breeze_ai.llm.AIProvider")
    return p
