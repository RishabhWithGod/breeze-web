"""Central configuration for the Electrical Drawing AI Takeoff Engine.

Everything is driven by environment variables with sane defaults so the
service boots with zero configuration.  No secrets are hard-coded.

Phase 0 (config truth) adds a *flag registry* over the same settings: every
recognised environment variable is derived from :class:`Settings` itself, so an
env var that maps to no setting can be reported instead of being silently
absorbed by ``extra="ignore"``. The registry is read-only introspection — it
never changes a default, a field or any runtime behaviour.
"""
from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)

BASE_DIR = Path(__file__).resolve().parent.parent

# --- Phase 0: flag registry ------------------------------------------------ #
# Category names used by the registry. ``LEARNING`` marks the flags that gate
# the self-learning pipeline (so the effective learning state can be reported as
# one block); ``LEARNING_STORE`` marks where learned knowledge is persisted.
CAT_CORE = "core"
CAT_LEARNING = "learning"
CAT_LEARNING_STORE = "learning_store"

# Explicit annotations for the settings that need them. Every other field is
# reported as ``CAT_CORE`` with no description — the fields themselves are
# documented inline below, and duplicating that text here would only drift.
# Keyed by FIELD name (not env name) so a rename is caught by the drift test.
_FLAG_ANNOTATIONS: dict[str, tuple[str, str]] = {
    "self_learning": (
        CAT_LEARNING,
        "Master switch for the self-learning pipeline (dynamic legend "
        "vocabulary, symbol library, Known/Unknown/Rejected, needs_review).",
    ),
    "symbol_library_template_supply": (
        CAT_LEARNING,
        "Supply stored GLOBAL library templates to the matcher as an "
        "additional candidate source.",
    ),
    "consultant_learning": (
        CAT_LEARNING,
        "Supply a matched consultant's stored templates to the matcher as the "
        "highest-priority source.",
    ),
    "plan_symbol_learning": (
        CAT_LEARNING,
        "Derive a consultant-specific template from the symbols drawn on the "
        "plan sheets (template SUPPLY only).",
    ),
    "raster_legend_template_supply": (
        CAT_LEARNING,
        "Allow crops cut from an OCR-recovered (raster) legend to be matched as "
        "templates. Off by default: row recovery works, crop extraction does not.",
    ),
    "electrical_scope_guard": (
        CAT_LEARNING,
        "Refuse electrical fallback/library/consultant template supply and the "
        "default electrical vocabulary on a document that does not positively "
        "establish electrical scope.",
    ),
    "plan_region_gate": (
        CAT_LEARNING,
        "Reject detection candidates that fall outside the drawing page's actual "
        "electrical plan region (title block / schedule / notes / legend block).",
    ),
    "legend_symbol_templates": (
        CAT_LEARNING,
        "Give every accepted legend row its own template + legend identity instead "
        "of merging rows that share a legacy canonical class.",
    ),
    "human_feedback_learning": (
        CAT_LEARNING,
        "Consume the persistent human-feedback memory (positive exemplars, "
        "negative/reject memory, canonical renames) when finalising a run's "
        "detections, and supply human-verified exemplars to the matcher.",
    ),
    "symbol_library_dir": (
        CAT_LEARNING_STORE,
        "Root of the persistent global symbol library.",
    ),
    "consultant_library_dir": (
        CAT_LEARNING_STORE,
        "Root of the per-consultant symbol library.",
    ),
}


@dataclass(frozen=True)
class FlagSpec:
    """One recognised environment variable, derived from :class:`Settings`."""

    env_name: str
    field_name: str
    type_name: str
    default: object
    category: str = CAT_CORE
    description: str = ""

    @property
    def is_learning(self) -> bool:
        return self.category in (CAT_LEARNING, CAT_LEARNING_STORE)


# Matches an assignment line in a .env file, whether active or commented out
# (``# SELF_LEARNING=1`` is how .env.example documents optional flags, so a
# phantom flag documented as a comment is the same trust problem as an active
# one). Requires an UPPER_SNAKE key so ordinary prose comments never match.
_ENV_ASSIGN_RE = re.compile(
    r"^\s*(?P<comment>#\s*)?(?P<key>[A-Z][A-Z0-9_]*)\s*="
)

# Env vars outside the registry are only reported when they look like they were
# meant for this service; the full process environment is never flagged.
#
# Deliberately NOT including a bare ``^AI_`` prefix: this project does not own
# that namespace, and unrelated developer tooling sets vars there (e.g.
# ``AI_AGENT``), which produced a false positive on a real machine. A boot
# warning that fires on another tool's variable trains operators to ignore the
# warning, which would defeat the purpose of this check entirely. Keys declared
# in .env / .env.example are validated exhaustively regardless of pattern (see
# ``validate_environment``), and that is the check that catches a phantom flag —
# these patterns are only a backstop for vars set outside the env files.
_APP_ENV_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^SELF_LEARNING"),
    re.compile(r"^SYMBOL_LIBRARY_"),
    re.compile(r"^CONSULTANT_"),
    re.compile(r"_LEARNING$"),
)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=str(BASE_DIR / ".env"), extra="ignore")

    # --- API ---
    app_name: str = "Electrical Drawing AI Takeoff Engine"
    version: str = "1.0.0"

    # --- Storage ---
    storage_dir: Path = BASE_DIR / "storage"
    debug_dir: Path = BASE_DIR / "debug"
    save_debug: bool = True
    # Keep a copy of each analysed PDF beside its debug artefacts
    # (``debug/<run_id>/source.pdf``). The Human-Review / Decision-Trace crop
    # editor re-renders the ORIGINAL page as the crop source, and the upload
    # routes delete their temp PDF once the analysis returns — without this copy
    # re-cropping would only work while that temp file happened to survive.
    # Only ever written when ``save_debug`` is on; set to 0 to save disk (the
    # editor then degrades to correcting within the saved crop).
    retain_source_pdf: bool = (
        os.getenv("RETAIN_SOURCE_PDF", "1").lower() in ("1", "true", "yes")
    )

    # --- Limits ---
    max_pages: int = 40
    max_upload_mb: int = 80
    render_dpi: int = 200  # DPI used to rasterise PDF pages for CV/OCR

    # --- OpenAI Vision ---
    # The API key is loaded from the environment / .env file only — never
    # hard-coded. Vision is auto-disabled when no key is provided.
    openai_api_key: str = ""
    openai_model: str = Field(default="gpt-4o", validation_alias="OPENAI_VISION_MODEL")
    openai_max_calls: int = 12  # hard ceiling per request to cap cost

    @property
    def openai_enabled(self) -> bool:
        return bool(self.openai_api_key)

    # --- OCR ---
    ocr_lang: str = "en"
    ocr_enabled: bool = True
    # Hard wall-clock budget for a single OCR call. OCR runs in a worker process
    # (see ocr_engine.ocr_image_with_timeout); if it exceeds this budget the
    # worker is killed and the caller continues with an empty result, so a slow
    # backend can never hang a request. 60s (not 20s) because a COLD PaddleOCR
    # model load alone can take well past 20s on a loaded/CPU-constrained
    # machine — a budget that's too tight kills every first-use call before the
    # model even finishes loading, so raster/scanned pages never get real OCR.
    # The persistent worker (started lazily, reused across calls) pays this
    # load cost once per server lifetime, not once per page.
    ocr_timeout_seconds: int = int(os.getenv("OCR_TIMEOUT_SECONDS", "60"))
    # Hard wall-clock budget for the whole table/schedule extraction stage.
    # Large / dense consultant PDFs can stall inside pdfplumber; when this budget
    # is exceeded the stage is abandoned and the pipeline continues with empty
    # tables + a warning (it never fails the request). Mirrors the OCR budget.
    table_timeout_seconds: int = int(os.getenv("TABLE_TIMEOUT_SECONDS", "60"))
    # Legend-only OCR render DPI. Flattened raster legends carry small text that
    # the standard render DPI under-samples; the legend page (and ONLY the legend
    # page) is re-rendered at this higher DPI for orientation-aware OCR recovery.
    # Extracted crops are downscaled back to the render-DPI scale so template
    # matching is unaffected. Does not touch normal drawing OCR or rendering.
    legend_ocr_dpi: int = int(os.getenv("LEGEND_OCR_DPI", "400"))
    # Sprint-4 orientation-aware legend OCR recovery. PROVEN to recover rotated
    # raster legends, but currently GATED OFF: recovered legends still extract
    # poor symbol crops (Legend Symbol Extraction sprint), so enabling it reduces
    # detections. Default False = frozen baseline 0° OCR path (regression-free).
    # DEFAULT ON as of sprint 2.7. Structurally cannot affect a drawing whose PDF
    # carries a text layer: the recovery path is reached ONLY when ``_words_px``
    # returns nothing for the legend page, so an embedded-text legend never enters
    # it. Measured: a raster legend went from 0 recovered rows to 11, and the
    # garbled-text rows that used to become counted classes are now refused by the
    # vocabulary gate rather than admitted.
    legend_orientation_recovery: bool = (
        os.getenv("LEGEND_ORIENTATION_RECOVERY", "1").lower() in ("1", "true", "yes")
    )
    # Whether crops cut from an OCR-RECOVERED legend may be MATCHED as templates.
    #
    # DEFAULT OFF, on measured evidence. Row recovery and crop extraction are two
    # different problems and only the first works: on a real raster legend the text
    # recovery produced 11 usable rows, but the six crops it cut were pictures of
    # DESCRIPTION TEXT, not symbols — one was the words "LIGHT FIXTURE" (46x8), one
    # the letters "TIME", one a table rule. Five of the six matched nothing at all,
    # and the sixth produced 2 detections from a filled box. Supplying them costs
    # runtime and adds false positives while contributing no real recall.
    #
    # The vocabulary half is still used: the recovered ROWS give the run its legend
    # symbols, their zero counts, and its electrical scope. Only their pixels are
    # withheld. Set to 1 once symbol-column localisation on OCR words is fixed.
    raster_legend_template_supply: bool = (
        os.getenv("RASTER_LEGEND_TEMPLATE_SUPPLY", "0").lower() in ("1", "true", "yes")
    )
    # Backend selection (env: OCR_BACKEND):
    #   "auto"      — try PaddleOCR, fall back to Tesseract (default)
    #   "paddle"    — PaddleOCR only
    #   "tesseract" — Tesseract only (fast; PaddleOCR is very slow on some CPUs)
    ocr_backend: str = os.getenv("OCR_BACKEND", "auto")

    # --- Detection ---
    template_match_threshold: float = 0.72
    # Bundled canonical template bank. When the legend page yields no usable
    # templates (a consultant whose legend can't be parsed into rows), these
    # pre-extracted ``tmpl_<class>.png`` crops are used as a fallback SOURCE —
    # they still pass through the identical validation + matching pipeline, and
    # only classes in the drawing's effective vocabulary are loaded.
    template_bank_dir: Path = BASE_DIR / "template_debug"
    # Fallback-bank over-match guard. The generic bank crops are far less
    # discriminative than legend-extracted templates, so on dense drawings a
    # single bank template can match hundreds of times. When a FALLBACK template
    # exceeds this many post-NMS matches on ANY single page it is deemed
    # non-discriminative for that drawing and suppressed entirely. Applies ONLY
    # to fallback templates — legend templates and global thresholds are
    # untouched. Legit fallback use (e.g. Sufi ≤21/page) stays well under it.
    fallback_max_matches_per_page: int = 40
    # Plan-symbol learning (template SUPPLY only). Generic bank / legend crops
    # often mis-size or mis-style the symbols a consultant actually draws on the
    # plans, so recall suffers. When enabled, after the normal matching pass the
    # builder mines the ALREADY-DETECTED instances of each fallback class on the
    # plan sheets, clusters them, and derives a consultant-specific template FROM
    # THE PLAN SYMBOL ITSELF. That plan template is matched through the identical
    # (frozen) matcher and kept ONLY when it beats the current template on recall
    # without failing the existing discriminativeness guard. It runs ONLY when a
    # fallback template survived suppression (so legend-template drawings such as
    # North Face, and vector-only drawings such as a941675 whose bank templates
    # were fully suppressed, are untouched). Does not alter OCR / validation /
    # matching / fusion. Toggle for instant revert. DEFAULT OFF: proven to lift
    # Sufi 47->64 (real, FP-free switch recovery) with North Face byte-identical
    # and a941675 exact at 356, but 32d04 cannot exceed 184 without admitting the
    # false positives its non-discriminative dot symbols produce, so it does not
    # meet the strict >184 bar. Kept behind the flag until that is resolved;
    # enable with PLAN_SYMBOL_LEARNING=1.
    plan_symbol_learning: bool = (
        os.getenv("PLAN_SYMBOL_LEARNING", "0").lower() in ("1", "true", "yes")
    )
    # Self-learning symbol discovery (master switch for the dynamic-vocabulary
    # pipeline). DEFAULT OFF: with it off the pipeline is byte-identical to the
    # fixed-vocabulary behaviour (all four regression baselines exact). When on,
    # legend rows outside the known vocabulary are no longer discarded — they are
    # resolved to CANDIDATE symbols (lifecycle metadata) and become searchable
    # templates. Phase 1 introduces the flag + dynamic legend vocabulary only.
    self_learning: bool = (
        os.getenv("SELF_LEARNING", "0").lower() in ("1", "true", "yes")
    )
    # Persistent symbol library root (self-learning only). Hierarchical, per-symbol
    # store that accumulates learned symbols across projects so each drawing can
    # teach the next. Only read/written when self_learning is on; overridable for
    # tests via SYMBOL_LIBRARY_DIR so runs never pollute the repo copy.
    symbol_library_dir: Path = Path(
        os.getenv("SYMBOL_LIBRARY_DIR", str(BASE_DIR / "symbol_library"))
    )
    # Phase 2 (self-learning only): feed STORED library templates into the
    # existing template matcher as an ADDITIONAL candidate SOURCE — through the
    # identical validation + matching + NMS path the legend/bank templates use
    # (no new matcher, no threshold change). DEFAULT OFF so the regression
    # datasets stay byte-identical; enabling it lets symbols accumulated from
    # earlier projects help detect the same symbols on later drawings. Mirrors
    # the precedent set by ``plan_symbol_learning``: any change that alters the
    # detection SUPPLY ships behind a default-off flag until proven on baselines.
    symbol_library_template_supply: bool = (
        os.getenv("SYMBOL_LIBRARY_TEMPLATE_SUPPLY", "0").lower() in ("1", "true", "yes")
    )
    # Phase 5 — Consultant-Specific Learning. An ADDITIONAL per-consultant layer
    # beside the global symbol_library. Only read/written when self_learning is
    # on; overridable for tests via CONSULTANT_LIBRARY_DIR so runs never pollute
    # the repo copy.
    consultant_library_dir: Path = Path(
        os.getenv("CONSULTANT_LIBRARY_DIR", str(BASE_DIR / "consultant_library"))
    )
    # Feed a matched consultant's stored templates into the existing matcher as
    # the HIGHEST-priority supplementary source (Consultant → Global → Bank).
    # DEFAULT OFF so existing benchmarks are byte-identical (an empty consultant
    # library supplies nothing anyway); only future consultant matching lifts
    # recall. Same default-off discipline as symbol_library_template_supply.
    consultant_learning: bool = (
        os.getenv("CONSULTANT_LEARNING", "0").lower() in ("1", "true", "yes")
    )
    # --- Human-in-the-loop feedback memory --------------------------------- #
    # The cross-run half of the review loop: positive exemplars, per-detection
    # reject (negative) memory and canonical renames, persisted inside the symbol
    # library at ``<symbol_library_dir>/feedback/`` and consumed when a run's
    # candidate detections are finalised (see app/services/feedback_apply.py).
    #
    # DEFAULT ON, unlike the template-supply flags, and that is safe by
    # construction rather than by luck: the store starts EMPTY, an empty snapshot
    # makes the whole stage a labelling no-op, and only a human action can put
    # anything in it. Every regression baseline therefore reproduces exactly until
    # somebody actually reviews a drawing — while a reviewed drawing improves on
    # the very next run without an operator having to discover a flag. Set to 0 to
    # analyse with human feedback ignored (the store is still written).
    human_feedback_learning: bool = (
        os.getenv("HUMAN_FEEDBACK_LEARNING", "1").lower() in ("1", "true", "yes")
    )
    # Combined-similarity floor (``feedback_apply.visual_similarity``) at which a
    # candidate counts as "the same wrong thing" as a stored negative exemplar.
    # High on purpose: visual suppression generalises across drawings, so it must
    # only fire on a near-identical glyph. Measured separation on real rasterised
    # glyphs is ~0.88-1.00 for the same symbol vs <=0.25 for a different one.
    feedback_negative_similarity: float = float(
        os.getenv("FEEDBACK_NEGATIVE_SIMILARITY", "0.88")
    )
    # Discriminativeness guard for visual suppression: if a negative exemplar
    # would remove more than this FRACTION of a class's detections on one page, it
    # is judged non-discriminative for that drawing and its suppressions there are
    # reverted. This is what enforces "negative learning must never disable a
    # class" even when an exemplar turns out to be over-general.
    feedback_negative_max_ratio: float = float(
        os.getenv("FEEDBACK_NEGATIVE_MAX_RATIO", "0.5")
    )
    # Sprint 2.2 — give every accepted LEGEND ROW its own template + identity,
    # instead of merging rows that share a legacy canonical class ("3 WAY SWITCH",
    # "4 WAY SWITCH" and "DIMMER" all normalise to ``switch``, and two of the three
    # crops were discarded). The legacy class is retained as metadata and still
    # drives the adaptive per-family match threshold.
    #
    # Requires ``self_learning``. DEFAULT OFF while its effect on the frozen
    # baselines is being characterised: it raises the template count (43 -> 60 on
    # the reference drawing), so it changes how many candidates are generated and
    # relies on cross-identity NMS to absorb the duplicates. Enable with
    # LEGEND_SYMBOL_TEMPLATES=1.
    legend_symbol_templates: bool = (
        os.getenv("LEGEND_SYMBOL_TEMPLATES", "0").lower() in ("1", "true", "yes")
    )
    # Spatial cross-identity duplicate resolution. Always on: it can only REMOVE
    # duplicates of one physical symbol, and with one template per class (the
    # un-collapse off) there is nothing for it to remove, so it is a no-op there.
    cross_identity_nms: bool = (
        os.getenv("CROSS_IDENTITY_NMS", "1").lower() in ("1", "true", "yes")
    )
    # Sprint 2.4 — REGION-level gate inside an accepted drawing page. Candidates
    # that fall in a title block, schedule, notes column or legend block are not
    # counted. Regions are derived per page from that page's own vector/text density
    # (see app/services/plan_region.py) — nothing is hardcoded to a sheet size,
    # layout or consultant.
    #
    # DEFAULT OFF while its effect on the frozen baselines is characterised: it can
    # only REMOVE candidates, so enabling it changes counts. A page whose plan region
    # cannot be located confidently is reported UNCERTAIN and its candidates are
    # routed to review rather than dropped. Enable with PLAN_REGION_GATE=1.
    # DEFAULT ON as of the 2.6 close-out. A real-UI review found an accepted GFCI
    # detection sitting in the sheet's title/header area: document and page scope
    # were both correct, but nothing constrained WHERE on an accepted page a
    # candidate could come from. The gate runs in EXCLUSION-ONLY mode (see
    # ``plan_region_require_inclusion``), so it removes candidates that fall in a
    # region positively identified as non-plan and never rejects a symbol merely for
    # being isolated.
    plan_region_gate: bool = (
        os.getenv("PLAN_REGION_GATE", "1").lower() in ("1", "true", "yes")
    )
    # The stronger half of the gate: also require a candidate to fall INSIDE a
    # located plan region. Off by default and separate from the flag above because
    # it is a different claim — plan regions come from glyph DENSITY, and a real
    # device in a sparse area sits outside every dense cluster. Measured on the
    # reference drawing it removed 45/104 candidates and zeroed five classes.
    plan_region_require_inclusion: bool = (
        os.getenv("PLAN_REGION_REQUIRE_INCLUSION", "0").lower() in ("1", "true", "yes")
    )
    # Sprint 2.6 — refuse ELECTRICAL template supply on a document that does not
    # positively establish electrical scope. Closes the measured failure where a
    # 74-page PLUMBING set received the hardcoded six-class electrical floor from
    # DEFAULT_CLASSES and produced 1590 false positives, none rejected.
    #
    # DEFAULT ON: this is a false-positive guard, and a false positive is worse than
    # a zero count. It can only ever REMOVE supply, never add it, and a genuinely
    # electrical document is unaffected. Set to 0 to restore the previous behaviour.
    electrical_scope_guard: bool = (
        os.getenv("ELECTRICAL_SCOPE_GUARD", "1").lower() in ("1", "true", "yes")
    )
    dedupe_iou: float = 0.45
    # Template matching runs only on drawing/plan sheets (page filtering). When
    # True, schematic sheets (riser / single-line diagrams) are also treated as
    # template candidates; by default only plan sheets are matched.
    template_match_schematics: bool = False

    # --- Vector symbol filtering (all in PDF points, DPI-independent) ---
    # A real electrical glyph on a sheet is ~6-72 pt; anything smaller is a
    # dimension dot / CAD anchor / hatch stipple, anything larger is a border,
    # title block or drawing-zone rectangle.
    vector_min_dim_pt: float = 6.0      # min width AND height of a symbol glyph
    vector_max_dim_pt: float = 72.0     # max width OR height of a symbol glyph
    vector_min_area_pt: float = 16.0    # min bbox area (filters tiny circles/fills)
    vector_max_area_pt: float = 4000.0  # max bbox area
    vector_aspect_max: float = 4.0      # reject leader/dimension lines & ticks
    # Hatch / stipple suppression: tile the page into square cells; if a cell
    # holds more than ``vector_hatch_cell_max`` glyph candidates they are a fill
    # pattern (hatching, poché, stipple), not discrete devices, and are dropped.
    vector_hatch_cell_pt: float = 36.0
    vector_hatch_cell_max: int = 8
    # Merge fragmented vector paths belonging to one glyph: candidates whose
    # centres fall within this distance are clustered into a single detection.
    vector_cluster_pt: float = 8.0

    # --- Pricing (default unit prices, USD) ---
    tax_rate: float = 0.15

    # --- Phase 0: flag registry (read-only introspection) ------------------ #
    @classmethod
    def flag_registry(cls) -> dict[str, FlagSpec]:
        """Every environment variable this service recognises, keyed by env name.

        DERIVED from ``model_fields`` rather than hand-maintained, so it can never
        drift from the actual settings: the env name is the field's
        ``validation_alias`` when one is set (pydantic-settings uses the alias
        *instead of* the field name), else the upper-cased field name.
        """
        registry: dict[str, FlagSpec] = {}
        for field_name, info in cls.model_fields.items():
            alias = info.validation_alias
            env_name = alias if isinstance(alias, str) else field_name.upper()
            category, description = _FLAG_ANNOTATIONS.get(
                field_name, (CAT_CORE, "")
            )
            annotation = info.annotation
            registry[env_name] = FlagSpec(
                env_name=env_name,
                field_name=field_name,
                type_name=getattr(annotation, "__name__", str(annotation)),
                default=info.default,
                category=category,
                description=description,
            )
        return registry

    def learning_profile(self) -> dict[str, object]:
        """The effective ON/OFF state of the self-learning pipeline.

        Reports the *actual* resolved value of every learning flag plus where
        knowledge is persisted, so the learning state is explicit at boot rather
        than inferred from a mix of code defaults and ``.env`` overrides.
        """
        registry = self.flag_registry()
        flags: dict[str, object] = {}
        stores: dict[str, object] = {}
        for spec in registry.values():
            if spec.category == CAT_LEARNING:
                flags[spec.env_name] = getattr(self, spec.field_name)
            elif spec.category == CAT_LEARNING_STORE:
                stores[spec.env_name] = str(getattr(self, spec.field_name))
        return {
            "enabled": bool(self.self_learning),
            "flags": dict(sorted(flags.items())),
            "stores": dict(sorted(stores.items())),
        }

    def ensure_dirs(self) -> None:
        self.storage_dir.mkdir(parents=True, exist_ok=True)
        self.debug_dir.mkdir(parents=True, exist_ok=True)


@lru_cache
def get_settings() -> Settings:
    settings = Settings()
    settings.ensure_dirs()
    return settings


# --- Phase 0: environment validation --------------------------------------- #
# Purely observational. ``Settings.model_config`` keeps ``extra="ignore"`` so an
# unrecognised variable still cannot fail a boot — this layer only makes it
# VISIBLE instead of silent. Nothing here reads or writes any store, and nothing
# here can raise into the caller.
def parse_env_file(path: Path) -> dict[str, bool]:
    """Assignment keys declared in a .env-style file.

    Returns ``{KEY: commented_out}``. Both active (``KEY=1``) and commented
    (``# KEY=1``) assignments are reported: .env.example documents its optional
    flags as comments, so a flag that is documented but does not exist is the
    same trust problem as one that is set. Unreadable/missing file → ``{}``.
    """
    out: dict[str, bool] = {}
    try:
        text = path.read_text(encoding="utf-8")
    except Exception:
        return out
    for line in text.splitlines():
        m = _ENV_ASSIGN_RE.match(line)
        if not m:
            continue
        key = m.group("key")
        commented = m.group("comment") is not None
        # an active assignment always wins over a commented one
        if key not in out or not commented:
            out[key] = commented
    return out


def _looks_like_app_env(name: str) -> bool:
    return any(p.search(name) for p in _APP_ENV_PATTERNS)


def _source_of(env_name: str, dotenv_active: set[str]) -> str:
    """Where the effective value came from: process env, .env file, or default."""
    if env_name in os.environ:
        return "env"
    if env_name.lower() in {k.lower() for k in os.environ}:
        return "env"
    if env_name in dotenv_active:
        return "dotenv"
    return "default"


def validate_environment(settings: "Settings | None" = None) -> dict[str, object]:
    """Compare the environment against the flag registry. NEVER raises.

    Checks two independent sources:

    * every assignment declared in ``.env`` / ``.env.example`` (active or
      commented) — a key here that maps to no setting is a phantom flag;
    * process env vars that look app-intended (``AI_*``, ``SELF_*``,
      ``*_LEARNING``).

    Returns a structured report; ``ok`` is False when any unknown key was found.
    """
    try:
        settings = settings or get_settings()
        registry = settings.flag_registry()

        env_files: dict[str, dict[str, bool]] = {}
        for name in (".env", ".env.example"):
            declared = parse_env_file(BASE_DIR / name)
            if declared:
                env_files[name] = declared

        dotenv_active = {
            k for decl in env_files.values() for k, commented in decl.items()
            if not commented
        }

        unknown: list[dict[str, str]] = []
        for fname, declared in env_files.items():
            for key, commented in sorted(declared.items()):
                if key in registry:
                    continue
                unknown.append({
                    "name": key,
                    "origin": f"{fname}{' (commented)' if commented else ''}",
                    "reason": "declared in an env file but maps to no setting",
                })
        for key in sorted(os.environ):
            if key in registry or not _looks_like_app_env(key):
                continue
            if any(key in decl for decl in env_files.values()):
                continue  # already reported above
            unknown.append({
                "name": key,
                "origin": "process env",
                "reason": "looks app-intended but maps to no setting",
            })

        recognised = {
            spec.env_name: {
                "field": spec.field_name,
                "type": spec.type_name,
                "category": spec.category,
                "source": _source_of(spec.env_name, dotenv_active),
                "value": str(getattr(settings, spec.field_name)),
            }
            for spec in registry.values()
        }
        return {
            "ok": not unknown,
            "recognised_count": len(recognised),
            "recognised": dict(sorted(recognised.items())),
            "unknown": unknown,
            "env_files": {k: sorted(v) for k, v in env_files.items()},
            "learning": settings.learning_profile(),
        }
    except Exception as exc:  # never let config introspection break a boot
        return {
            "ok": True,
            "recognised_count": 0,
            "recognised": {},
            "unknown": [],
            "env_files": {},
            "learning": {},
            "error": f"{type(exc).__name__}: {exc}",
        }


def format_environment_report(report: dict[str, object]) -> str:
    """The single structured boot block: sources, values, and unknown flags."""
    lines: list[str] = ["Configuration report (Phase 0 flag registry)"]
    if report.get("error"):
        lines.append(f"  ! introspection skipped: {report['error']}")
        return "\n".join(lines)

    learning = report.get("learning") or {}
    lines.append(
        f"  self-learning: {'ENABLED' if learning.get('enabled') else 'disabled'}"
    )
    for name, value in (learning.get("flags") or {}).items():
        lines.append(f"    {name:34} = {value}")
    for name, value in (learning.get("stores") or {}).items():
        lines.append(f"    {name:34} = {value}")

    recognised: dict = report.get("recognised") or {}
    non_default = {k: v for k, v in recognised.items() if v["source"] != "default"}
    lines.append(
        f"  recognised flags: {report.get('recognised_count', 0)} "
        f"({len(non_default)} overridden)"
    )
    for name, meta in non_default.items():
        shown = "***" if "KEY" in name or "SECRET" in name else meta["value"]
        lines.append(f"    {name:34} = {shown}  [{meta['source']}]")

    unknown = report.get("unknown") or []
    if unknown:
        lines.append(f"  UNKNOWN flags: {len(unknown)} — these do NOTHING:")
        for item in unknown:
            lines.append(
                f"    {item['name']:34} ({item['origin']}) — {item['reason']}"
            )
    else:
        lines.append("  unknown flags: none")
    return "\n".join(lines)


def log_environment_report(settings: "Settings | None" = None) -> dict[str, object]:
    """Emit the boot block. Unknown flags log at WARNING, otherwise INFO."""
    report = validate_environment(settings)
    text = format_environment_report(report)
    if report.get("unknown"):
        logger.warning("%s", text)
    else:
        logger.info("%s", text)
    return report
