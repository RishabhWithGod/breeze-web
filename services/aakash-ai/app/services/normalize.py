"""Validate, normalize, and de-duplicate model output without inventing values."""

from __future__ import annotations

import re
from typing import Any

from app.schemas.extraction import (
    BoundingBox,
    CableRun,
    Component,
    Coordinates,
    ElectricalSummary,
    LegendSymbol,
    Placement,
    Quantity,
    RoutePoint,
    SourceRef,
    UnidentifiedSymbol,
)

METHOD_PRIORITY = {"extracted": 3, "calculated": 2, "estimated": 1, "unknown": 0}
METHOD_ALIASES = {
    "counted_from_drawing": "extracted",
    "counted": "extracted",
    "count": "extracted",
    "measured": "extracted",
    "printed": "extracted",
    "callout": "extracted",
    "specified": "extracted",
    "direct": "extracted",
    "schedule": "extracted",
    "derived": "calculated",
    "computed": "calculated",
    "calculation": "calculated",
    "inferred": "estimated",
    "estimate": "estimated",
    "estimated_length": "estimated",
    "unavailable": "unknown",
    "not_available": "unknown",
    "n/a": "unknown",
    "none": "unknown",
}
UNIT_ALIASES = {
    "piece": "pcs",
    "pieces": "pcs",
    "each": "pcs",
    "ea": "pcs",
    "nos": "pcs",
    "no": "pcs",
    "nr": "pcs",
    "meter": "m",
    "meters": "m",
    "metre": "m",
    "metres": "m",
    "foot": "ft",
    "feet": "ft",
}


def _text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def coerce_confidence(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if 0 <= number <= 1:
        return round(number, 4)
    return None


def _unit(value: Any) -> str | None:
    text = _text(value)
    if text is None:
        return None
    return UNIT_ALIASES.get(text.lower(), text)


def _in_unit_interval(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if 0 <= number <= 1:
        return round(number, 4)
    return None


def coerce_quantity(raw: Any) -> Quantity:
    if not isinstance(raw, dict):
        return Quantity(method="unknown", note="Quantity was not provided.")
    method_raw = _text(raw.get("method")) or "unknown"
    method_key = method_raw.lower()
    detail = _text(raw.get("detail"))
    if method_key not in METHOD_PRIORITY:
        mapped = METHOD_ALIASES.get(method_key)
        if mapped is None:
            return Quantity(method="unknown", note="Unrecognized quantity method was discarded.")
        method_key = mapped
        detail = detail or method_raw
    value = raw.get("value")
    if value in ("", None):
        number = None
    else:
        try:
            number = float(value)
        except (TypeError, ValueError):
            number = None
    if number is not None and number < 0:
        number = None
    note = _text(raw.get("note"))
    if method_key == "unknown":
        return Quantity(value=None, unit=_unit(raw.get("unit")), method="unknown", detail=detail, note=note)
    if method_key == "estimated" and not note:
        return Quantity(
            value=None,
            unit=_unit(raw.get("unit")),
            method="unknown",
            detail=detail,
            note="Estimate omitted because no estimation method was provided.",
        )
    if number is None:
        return Quantity(value=None, unit=_unit(raw.get("unit")), method="unknown", detail=detail, note=note)
    return Quantity(value=number, unit=_unit(raw.get("unit")), method=method_key, detail=detail, note=note)  # type: ignore[arg-type]


def _coordinates(raw: Any) -> Coordinates | None:
    if not isinstance(raw, dict):
        return None
    x = _in_unit_interval(raw.get("x")) if raw.get("x") is not None else None
    y = _in_unit_interval(raw.get("y")) if raw.get("y") is not None else None
    if raw.get("x") is not None and x is None:
        return None
    if raw.get("y") is not None and y is None:
        return None
    if x is None and y is None:
        return None
    return Coordinates(x=x, y=y, coordinate_system="normalized_page")


def _bounding_box(raw: Any) -> BoundingBox | None:
    if not isinstance(raw, dict):
        return None
    x = _in_unit_interval(raw.get("x"))
    y = _in_unit_interval(raw.get("y"))
    width = _in_unit_interval(raw.get("width"))
    height = _in_unit_interval(raw.get("height"))
    if None in (x, y, width, height) or width == 0 or height == 0:
        return None
    if x + width > 1.001 or y + height > 1.001:
        return None
    return BoundingBox(x=x, y=y, width=width, height=height, coordinate_system="normalized_page")


def _source(raw: Any) -> SourceRef:
    if not isinstance(raw, dict):
        return SourceRef()
    page = raw.get("page")
    try:
        page_number = int(page) if page is not None else None
    except (TypeError, ValueError):
        page_number = None
    if page_number is not None and page_number < 1:
        page_number = None
    return SourceRef(page=page_number, sheet_number=_text(raw.get("sheet_number")), reference=_text(raw.get("reference")))


def _specs(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    cleaned: dict[str, Any] = {}
    for key, value in raw.items():
        if value is None or value == "":
            continue
        cleaned[str(key)] = value
    return cleaned


def _placement(raw: Any) -> Placement | None:
    if not isinstance(raw, dict) or raw.get("page") is None:
        return None
    try:
        page = int(raw["page"])
    except (TypeError, ValueError):
        return None
    if page < 1:
        return None
    return Placement(
        page=page,
        sheet_number=_text(raw.get("sheet_number")),
        drawing_name=_text(raw.get("drawing_name")),
        floor=_text(raw.get("floor")),
        room=_text(raw.get("room")),
        coordinates=_coordinates(raw.get("coordinates")),
        bounding_box=_bounding_box(raw.get("bounding_box")),
        position_confidence=coerce_confidence(raw.get("position_confidence")),
        scale=_text(raw.get("scale")),
    )


def _route_point(raw: Any) -> RoutePoint | None:
    if not isinstance(raw, dict):
        return None
    page = raw.get("page")
    try:
        page_number = int(page) if page is not None else None
    except (TypeError, ValueError):
        page_number = None
    x = _in_unit_interval(raw.get("x")) if raw.get("x") is not None else None
    y = _in_unit_interval(raw.get("y")) if raw.get("y") is not None else None
    if raw.get("x") is not None and x is None:
        x = None
        y = None
    if raw.get("y") is not None and y is None:
        x = None
        y = None
    return RoutePoint(page=page_number, x=x, y=y, coordinate_system="normalized_page")


# Structural device-class vocabulary (not client-specific product names).
_DEVICE_ANCHORS = frozenset(
    {
        "receptacle",
        "outlet",
        "switch",
        "fixture",
        "luminaire",
        "light",
        "lighting",
        "panel",
        "panelboard",
        "switchboard",
        "breaker",
        "detector",
        "sensor",
        "dimmer",
        "disconnect",
        "transformer",
        "timeclock",
        "clock",
        "fan",
        "heater",
        "thermostat",
        "speaker",
        "camera",
        "junction",
        "gfci",
        "gfi",
        "smoke",
        "strobe",
        "horn",
        "contactor",
        "relay",
        "motor",
        "inverter",
        "battery",
        "emergency",
        "exit",
        "troffer",
        "downlight",
        "sconce",
        "photocell",
        "occupancy",
        "vacancy",
        "pullstation",
        "firealarm",
        "ups",
        "generator",
        "board",
        "mcb",
        "mccb",
        "ats",
        "meter",
        "socket",
        "plug",
        "homerun",
        "conduit",
    }
)

# Prepositional / incomplete openers typical of note fragments, not device labels.
_FRAGMENT_OPENERS = (
    "with ",
    "to ",
    "of ",
    "thru ",
    "through ",
    "into ",
    "onto ",
    "above ",
    "below ",
    "under ",
    "over ",
    "per ",
    "as shown",
    "as required",
    "not all ",
    "typical of",
    "box up ",
    "run ",
    "provide ",
)

_MOUNTING_INSTRUCTION = re.compile(
    r"\b(?:mount(?:ing)?|install(?:ed|ation)?)\b.{"
    r"0,40}\b(?:at|to|aff|a\.f\.f\.?|height|above|below)\b|"
    r"\b(?:aff|a\.f\.f\.?)\b|"
    r"\bheight\s*:\s*\d|"
    r"\bfenestration\b|"
    r"\baccessible\s+ceiling\b|"
    r"\bbox\s+up\s+in\s+wall\b",
    re.IGNORECASE,
)

_CROSS_REF_NOTE = re.compile(
    r"\bsee\s+(?:electrical|architectural|lighting|power|plan|plans|elevations?|schedule|detail)\b|"
    r"\brefer\s+to\s+(?:architectural|electrical|lighting|power|plan|plans|elevations?)\b|"
    r"\bnot\s+all\s+symbols\s+apply\b",
    re.IGNORECASE,
)

_INCOMPLETE_IMPERATIVE = re.compile(
    r"^(?:with|to|of|thru|through)\b.+\b(?:provide|refer|apply|coordinate)\b|"
    r"\bprovide\b(?!.*\b(?:receptacle|outlet|switch|fixture|panel|breaker|light)\b)",
    re.IGNORECASE,
)


def _has_device_anchor(name: str) -> bool:
    """True when the label contains a recognizable electrical device-class word."""
    tokens = re.findall(r"[a-z0-9]+", (name or "").casefold())
    if not tokens:
        return False
    joined = "".join(tokens)
    for anchor in _DEVICE_ANCHORS:
        if anchor in tokens:
            return True
        # Only longer anchors may match compacted tokens ("panelboard"); short ones
        # like "light" must be whole tokens so "daylight" is not treated as a fixture.
        if len(anchor) >= 6 and anchor in joined:
            return True
    # Common compact codes that still denote devices when they are the whole name.
    if len(tokens) <= 3 and any(token in {"gfi", "gfci", "led", "em", "sd", "co", "afs"} for token in tokens):
        return True
    return False


# Device word + install location is a note ("SWITCH INSTALLED IN CRAWL SPACE"), not a type.
_INSTALL_LOCATION_NOTE = re.compile(
    r"\b(?:switch|fixture|light|luminaire|receptacle|outlet|device|sensor|detector)\b"
    r".{0,48}\binstall(?:ed|ation)?\b.{0,48}\b(?:in|at|under|above|below|within)\b|"
    r"\binstall(?:ed|ation)?\b.{0,40}\b(?:crawl\s+space|attic|above\s+ceiling|below\s+grade|"
    r"accessible\s+ceiling|plenum)\b",
    re.IGNORECASE,
)


def _looks_like_instruction_fragment(name: str) -> bool:
    """True for short mounting/instruction/OCR fragments that are not device names."""
    text = " ".join((name or "").split()).strip()
    if not text:
        return False
    lowered = text.casefold()
    words = lowered.split()

    # Install-location notes stay notes even when they mention a device class.
    if _INSTALL_LOCATION_NOTE.search(text):
        return True

    if _MOUNTING_INSTRUCTION.search(text):
        # "Surface Mounted LED Fixture" has a device anchor and is a product type — keep.
        # "MOUNT FIXTURE AT 8'-0\" AFF" is an install instruction — reject.
        if _has_device_anchor(text) and not re.search(
            r"\b(?:aff|a\.f\.f\.?|height\s*:|fenestration|accessible\s+ceiling|box\s+up)\b",
            lowered,
        ):
            return False
        return True

    if _CROSS_REF_NOTE.search(text):
        return True

    if any(lowered.startswith(opener) for opener in _FRAGMENT_OPENERS):
        # Prepositional opener without a clear device class → note fragment.
        if not _has_device_anchor(text):
            return True
        # "WITH 400A PROVIDE" style: opener + imperative, still not a device name.
        if _INCOMPLETE_IMPERATIVE.search(text):
            return True

    # Drawing-graphic enumerations / orphan OCR crumbs ("OF WIRES, ARROWS").
    if len(words) <= 5 and not _has_device_anchor(text):
        if re.fullmatch(r"of\s+[\w,\s/\-]+", lowered):
            return True
        if re.fullmatch(r"(?:thru|through)\s+\w[\w\-]*", lowered):
            return True
        if re.search(r"\b(?:wires?|arrows?|symbols?)\b", lowered) and not _has_device_anchor(text):
            # e.g. "OF WIRES, ARROWS" already covered; also "SYMBOLS APPLY" crumbs.
            if any(token in {"of", "not", "all", "apply", "arrows"} for token in words):
                return True

    return False


def _looks_like_keynote(name: str) -> bool:
    """True for drawing notes / instructions that are not countable electrical devices."""
    text = " ".join((name or "").split()).strip()
    if not text:
        return False
    # Long prose and multi-clause sentences are notes, not device labels.
    if len(text) > 100 or text.count(" ") > 14:
        return True
    if _looks_like_instruction_fragment(text):
        return True
    lowered = text.casefold()
    # Energy-code / daylighting callouts are notes, not countable devices.
    if re.search(r"\bdaylight(?:ing)?\b|\bfenestration\b|\bphotometric\b", lowered):
        return True
    if lowered.startswith(
        (
            "from '",
            'from "',
            "existing electrical equipment",
            "contractor shall",
            "provide all",
            "coordinate exact",
            "note:",
            "notes:",
            "general note",
            "refer to",
            "see note",
            "see lighting",
            "see power",
            "with room lights",
            "all 120v",
            "all 277v",
            "branch circuits supplying",
            "this lighting package",
            "lighting package is provided",
            "installation shall",
            "per manufacturer",
            "as required",
            "typical of",
            "fixture schedule",
            "panel schedule",
            "legend:",
        )
    ):
        return True
    # Instruction / scope fragments embedded mid-label.
    note_markers = (
        " refer to ",
        " see sheet ",
        " see plan ",
        " see manufacturer ",
        " contractor shall ",
        " shall be ",
        " is provided ",
        " branch circuits supplying ",
        " single phase ",
        " amp branch ",
        " fixture schedule",
        " cut sheet ",
    )
    if any(marker in f" {lowered} " for marker in note_markers) and text.count(" ") >= 6:
        return True
    # Sentence punctuation without a short symbol-like token suggests a note.
    if ("." in text or ";" in text) and text.count(" ") >= 8:
        return True
    return False


def _is_physical_component_candidate(name: str, symbol: str | None, category: str | None) -> bool:
    """Reject note/spec/instruction text even when the model invented a symbol."""
    if _looks_like_keynote(name):
        # Allow only short legend-style labels that still look like real devices.
        if (
            symbol
            and len(symbol) <= 12
            and len(name) <= 60
            and name.count(" ") <= 6
            and _has_device_anchor(name)
            and not _looks_like_instruction_fragment(name)
        ):
            return True
        return False
    category_key = (category or "").casefold()
    if category_key in {"note", "notes", "general note", "specification", "instruction", "text"}:
        return False
    return True


def coerce_components(raw_items: Any) -> tuple[list[Component], list[str]]:
    notes: list[str] = []
    if raw_items is None:
        return [], notes
    if not isinstance(raw_items, list):
        return [], ["Component list was ignored because it was not a list."]
    components: list[Component] = []
    for index, raw in enumerate(raw_items, start=1):
        if not isinstance(raw, dict):
            notes.append(f"Dropped component {index} because it was not an object.")
            continue
        name = (
            _text(raw.get("name"))
            or _text(raw.get("type"))
            or _text(raw.get("symbol"))
            or _text(raw.get("description"))
        )
        category = _text(raw.get("category")) or _text(raw.get("component_category"))
        if name and not category:
            category = "electrical"
            notes.append(f"Category for {name} was not stated, so it was recorded as electrical.")
        if not name or not category:
            notes.append("Dropped a component that had no name or category.")
            continue
        symbol = _text(raw.get("symbol"))
        if not _is_physical_component_candidate(name, symbol, category):
            notes.append(
                f"Dropped a note-like / specification text that is not a physical device ({name[:80]})."
            )
            continue
        placements = [item for item in (_placement(entry) for entry in raw.get("placement") or []) if item]
        source = _source(raw.get("source"))
        if not placements and source.page is not None:
            placements = [Placement(page=source.page, sheet_number=source.sheet_number)]
        component = Component(
            component_id=_text(raw.get("component_id")) or f"comp_{index:03d}",
            name=name,
            category=category,
            type=_text(raw.get("type")),
            symbol=symbol,
            specifications=_specs(raw.get("specifications")),
            manufacturer=_text(raw.get("manufacturer")),
            model=_text(raw.get("model")),
            quantity=coerce_quantity(raw.get("quantity")),
            associated_circuit=_text(raw.get("associated_circuit")),
            associated_panel=_text(raw.get("associated_panel")),
            placement=placements,
            source=source,
            confidence=coerce_confidence(raw.get("confidence")),
        )
        components.append(component)
    return components, notes


def coerce_cables(raw_items: Any) -> tuple[list[CableRun], list[str]]:
    notes: list[str] = []
    if raw_items is None:
        return [], notes
    if not isinstance(raw_items, list):
        return [], ["Cable list was ignored because it was not a list."]
    cables: list[CableRun] = []
    for index, raw in enumerate(raw_items, start=1):
        if not isinstance(raw, dict):
            notes.append(f"Dropped cable {index} because it was not an object.")
            continue
        name = _text(raw.get("name")) or _text(raw.get("type")) or _text(raw.get("cable_type"))
        if not name:
            notes.append("Dropped a cable that had no name.")
            continue
        route = [item for item in (_route_point(entry) for entry in raw.get("route") or []) if item]
        quantity = coerce_quantity(raw.get("quantity")) if isinstance(raw.get("quantity"), dict) else None
        length = coerce_quantity(raw.get("length"))
        # Never treat an unknown/zero length as a real 0 FT measurement.
        if length is not None and (length.value is None or length.value == 0 or length.method == "unknown"):
            note = length.note or "Length is unavailable; not reported as 0 FT."
            if length.value == 0 and length.method != "unknown":
                note = length.note or "Zero length was discarded because no drawing evidence supported it."
            length = Quantity(
                value=None,
                unit=length.unit or "ft",
                method="unknown",
                detail=length.detail,
                note=note,
            )
        cables.append(
            CableRun(
                cable_id=_text(raw.get("cable_id")) or f"cable_{index:03d}",
                name=name,
                category=_text(raw.get("category")) or "wiring",
                type=_text(raw.get("type")),
                symbol=_text(raw.get("symbol")),
                specifications=_specs(raw.get("specifications")),
                quantity=quantity,
                length=length,
                associated_circuit=_text(raw.get("associated_circuit")),
                associated_panel=_text(raw.get("associated_panel")),
                route=route,
                source=_source(raw.get("source")),
                confidence=coerce_confidence(raw.get("confidence")),
            )
        )
    return cables, notes


def coerce_legend(raw_items: Any) -> list[LegendSymbol]:
    if not isinstance(raw_items, list):
        return []
    symbols: list[LegendSymbol] = []
    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        description = _text(raw.get("description"))
        category = _text(raw.get("category"))
        if not description or not category or raw.get("page") is None:
            continue
        try:
            page = int(raw["page"])
        except (TypeError, ValueError):
            continue
        symbols.append(
            LegendSymbol(
                symbol=_text(raw.get("symbol")),
                description=description,
                category=category,
                component_type=_text(raw.get("component_type") or raw.get("type")),
                specifications=_specs(raw.get("specifications")),
                page=page,
                sheet_number=_text(raw.get("sheet_number")),
                bounding_box=_bounding_box(raw.get("bounding_box")),
                confidence=coerce_confidence(raw.get("confidence")),
            )
        )
    return symbols


def coerce_unidentified(raw_items: Any) -> list[UnidentifiedSymbol]:
    if not isinstance(raw_items, list):
        return []
    items: list[UnidentifiedSymbol] = []
    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        page = raw.get("page")
        try:
            page_number = int(page) if page is not None else None
        except (TypeError, ValueError):
            page_number = None
        items.append(
            UnidentifiedSymbol(
                page=page_number,
                sheet_number=_text(raw.get("sheet_number")),
                description=_text(raw.get("description")),
                coordinates=_coordinates(raw.get("coordinates")),
                reason=_text(raw.get("reason")),
                confidence=coerce_confidence(raw.get("confidence")),
            )
        )
    return items


def category_family(category: str | None) -> str:
    """Coarse category bucket for duplicate detection (aliases only; not free-form fuzzy)."""
    key = (category or "").strip().casefold()
    aliases = {
        "receptacle": "power",
        "receptacles": "power",
        "outlet": "power",
        "outlets": "power",
        "light": "lighting",
        "lights": "lighting",
        "luminaire": "lighting",
        "luminaires": "lighting",
        "fixture": "lighting",
        "fixtures": "lighting",
        "firealarm": "fire_alarm",
        "fire-alarm": "fire_alarm",
        "fire_alarm": "fire_alarm",
        "life_safety": "fire_alarm",
        "life-safety": "fire_alarm",
    }
    return aliases.get(key, key)


def _compact_identity_text(value: str) -> str:
    text = value.casefold()
    text = (
        text.replace("three-way", "3way")
        .replace("three way", "3way")
        .replace("3-way", "3way")
        .replace("two-way", "2way")
        .replace("two way", "2way")
        .replace("2-way", "2way")
        .replace("four-way", "4way")
        .replace("four way", "4way")
        .replace("4-way", "4way")
    )
    text = re.sub(r"\bgfi\b", "gfci", text)
    compact = re.sub(r"[^a-z0-9]+", "", text)
    if compact == "gfi" or (compact.startswith("gfi") and not compact.startswith("gfci")):
        compact = "gfci" + compact[3:]
    return (
        compact.replace("threewayswitch", "3wayswitch")
        .replace("threeway", "3way")
        .replace("twowayswitch", "2wayswitch")
        .replace("fourwayswitch", "4wayswitch")
    )


def _device_core_identity(compact: str) -> str:
    """Map a compact token onto a closed synonym core when safe."""
    if not compact:
        return ""
    # Keep Smoke/CO distinct from plain smoke detectors.
    if "smokeco" in compact or "smokeandco" in compact or "smokealarmco" in compact:
        return compact
    if compact.startswith("gfci"):
        return "gfci"
    match = re.match(r"^([234])way(?:switch)?", compact)
    if match:
        return f"{match.group(1)}wayswitch"
    return compact


def component_identity_token(symbol: str | None, name: str | None) -> str:
    """Normalize symbol/name into a stable duplicate-detection token.

    Closed synonym folding only (e.g. GFI↔GFCI, 3-way↔three-way). Does not
    collapse meaningfully different devices such as Smoke vs Smoke/CO.
    """
    tokens: list[str] = []
    if symbol and symbol.strip():
        tokens.append(_compact_identity_text(symbol))
    if name and name.strip():
        tokens.append(_compact_identity_text(name))
    tokens = [token for token in tokens if token]
    if not tokens:
        return ""
    cores = [_device_core_identity(token) for token in tokens]
    # Prefer closed synonym cores when present so symbol-only GFI matches named GFCI rows.
    for preferred in ("gfci", "3wayswitch", "2wayswitch", "4wayswitch"):
        if preferred in cores:
            return preferred
    return cores[0]


def components_same_identity(left: Component, right: Component) -> bool:
    """True when two components should be treated as the same logical device family."""
    left_token = component_identity_token(left.symbol, left.name)
    right_token = component_identity_token(right.symbol, right.name)
    if not left_token or not right_token or left_token != right_token:
        return False
    return category_family(left.category) == category_family(right.category)


def _source_key(source: SourceRef) -> tuple:
    return (source.page, source.sheet_number, source.reference)


def _placement_key(placement: Placement) -> tuple:
    x = None if placement.coordinates is None else placement.coordinates.x
    y = None if placement.coordinates is None else placement.coordinates.y
    if x is not None:
        x = round(x, 3)
    if y is not None:
        y = round(y, 3)
    return (placement.page, placement.sheet_number, placement.room, x, y)


def _floor_key(placements: list[Placement]) -> str:
    floors = {placement.floor for placement in placements if placement.floor}
    if len(floors) == 1:
        return next(iter(floors)).casefold()
    if not floors:
        return "*"
    return "mixed"


def _choose_quantity(items: list[Component]) -> tuple[Quantity, str | None]:
    ranked = sorted(
        items,
        key=lambda item: (METHOD_PRIORITY[item.quantity.method], item.confidence or 0),
        reverse=True,
    )
    best = ranked[0].quantity
    values = {item.quantity.value for item in items if item.quantity.value is not None and item.quantity.method != "unknown"}
    if len(values) > 1:
        return best, (
            "Quantities disagreed across drawings for the same component and location. "
            "The higher-confidence value was kept and the values were not added."
        )
    if len(items) > 1:
        return best, (
            "The same component appeared on more than one sheet and was cross-referenced so it was not counted twice."
        )
    return best, None


def _merge_component_group(items: list[Component], component_id: str) -> tuple[Component, str | None]:
    primary = max(items, key=lambda item: item.confidence or 0)
    # Prefer the most descriptive name/symbol among equivalents (e.g. GFCI over GFI).
    best_named = max(items, key=lambda item: (len(item.name or ""), len(item.symbol or ""), item.confidence or 0))
    best_symbol = max(
        (item.symbol for item in items if item.symbol),
        key=lambda value: (0 if value.casefold() in {"gfi"} else 1, len(value)),
        default=primary.symbol,
    )
    quantity, note = _choose_quantity(items)
    placements: list[Placement] = []
    seen_placements: set[tuple] = set()
    sources: list[SourceRef] = []
    seen_sources: set[tuple] = set()
    for item in items:
        for placement in item.placement:
            marker = _placement_key(placement)
            if marker not in seen_placements:
                seen_placements.add(marker)
                placements.append(placement)
        for source in [item.source, *item.sources]:
            marker = _source_key(source)
            if marker not in seen_sources and marker != (None, None, None):
                seen_sources.add(marker)
                sources.append(source)
    source = sources[0] if sources else primary.source
    return (
        primary.model_copy(
            update={
                "component_id": component_id,
                "name": best_named.name or primary.name,
                "symbol": best_symbol or primary.symbol,
                "type": best_named.type or primary.type,
                "quantity": quantity,
                "placement": placements,
                "source": source,
                "sources": sources,
                "confidence": max((item.confidence or 0) for item in items) or primary.confidence,
            }
        ),
        note,
    )


def dedupe_components(components: list[Component]) -> tuple[list[Component], list[str]]:
    families: dict[tuple, list[Component]] = {}
    family_order: list[tuple] = []
    for component in components:
        identity = component_identity_token(component.symbol, component.name) or component.name.casefold()
        key = (identity, category_family(component.category))
        if key not in families:
            family_order.append(key)
            families[key] = []
        families[key].append(component)

    notes: list[str] = []
    merged: list[Component] = []
    for key in family_order:
        by_floor: dict[str, list[Component]] = {}
        unknown: list[Component] = []
        for component in families[key]:
            floor = _floor_key(component.placement)
            if floor == "*":
                unknown.append(component)
            else:
                by_floor.setdefault(floor, []).append(component)
        if unknown and len(by_floor) == 1:
            only_floor = next(iter(by_floor))
            by_floor[only_floor].extend(unknown)
            unknown = []
            notes.append(
                "A repeated component without a floor label was cross-referenced with the matching component and was not counted twice."
            )
        elif unknown and len(by_floor) > 1:
            notes.append(
                "A component quantity had no floor, so it was not added to the quantities of the identified floors."
            )
            unknown = [
                component.model_copy(
                    update={
                        "quantity": Quantity(
                            value=None,
                            unit=component.quantity.unit,
                            method="unknown",
                            note="Floor was not identified, so this quantity was not added.",
                        )
                    }
                )
                for component in unknown
            ]
        groups = list(by_floor.values())
        if unknown:
            groups.append(unknown)
        if not groups:
            continue
        for items in groups:
            component, note = _merge_component_group(items, f"comp_{len(merged) + 1:03d}")
            if note and note not in notes:
                notes.append(note)
            merged.append(component)
    return merged, notes


def dedupe_cables(cables: list[CableRun]) -> tuple[list[CableRun], list[str]]:
    grouped: dict[tuple, list[CableRun]] = {}
    order: list[tuple] = []
    for cable in cables:
        size = str((cable.specifications or {}).get("size") or "")
        cores = str((cable.specifications or {}).get("cores") or "")
        key = (
            cable.name.casefold(),
            (cable.type or "").casefold(),
            size.casefold(),
            cores.casefold(),
            (cable.associated_circuit or "").casefold(),
            (cable.associated_panel or "").casefold(),
        )
        if key not in grouped:
            order.append(key)
            grouped[key] = []
        grouped[key].append(cable)

    notes: list[str] = []
    merged: list[CableRun] = []
    for index, key in enumerate(order, start=1):
        items = grouped[key]
        primary = max(items, key=lambda item: item.confidence or 0)
        lengths = {item.length.value for item in items if item.length.value is not None and item.length.method != "unknown"}
        length = max(items, key=lambda item: (METHOD_PRIORITY[item.length.method], item.confidence or 0)).length
        note = None
        if len(lengths) > 1:
            note = (
                "Cable lengths disagreed across drawings. The higher-confidence length was kept "
                "and the lengths were not added. Straight-line distances were not invented."
            )
        elif len(items) > 1:
            note = "Repeated cable references were cross-checked and were not added together."
        if note and note not in notes:
            notes.append(note)
        merged.append(primary.model_copy(update={"cable_id": f"cable_{index:03d}", "length": length}))
    return merged, notes


def summarize(
    components: list[Component],
    cables: list[CableRun],
    boards: list[Any] | None = None,
    circuits: list[Any] | None = None,
    bill_of_quantities: list[Any] | None = None,
) -> tuple[ElectricalSummary, list[str]]:
    notes: list[str] = []
    known = [component.quantity.value for component in components if component.quantity.value is not None and component.quantity.method != "unknown"]
    unknown = [component for component in components if component.quantity.method == "unknown" or component.quantity.value is None]
    if unknown and known:
        notes.append("Some component quantities are unknown, so total_components includes only determined quantities.")
    summary = ElectricalSummary(
        total_component_types=len({(component.category.casefold(), (component.type or component.name).casefold()) for component in components}),
        total_components=sum(known) if known else None,
        total_cable_types=len({((cable.type or cable.name).casefold(), str(cable.specifications)) for cable in cables}),
        total_boards=len(boards or []),
        total_circuits=len(circuits or []),
        total_boq_items=len(bill_of_quantities or []),
    )
    return summary, notes
