"""OpenAI vision calls for electrical drawing understanding.

The API key is read from the environment and is never included in results or logs.
"""

from __future__ import annotations

import json
import logging
import re
import time
from typing import Any, Callable

from app.core.config import settings
from app.services.openai_usage import record_chat_usage, timed_ms

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = """You extract an electrical takeoff from construction drawings.

The result must list the electrical parts, not only which sheets look electrical.
Include luminaires, switches, dimmers, receptacles, junction boxes, panels, panelboards, switchboards, distribution boards, circuit breakers, MCBs, disconnects, fire-alarm devices, sensors, conduit, cable, and wire when they are shown.
Also return boards (one per panelboard, switchboard, or distribution board) and circuits (one per circuit row, with board name, breaker, and wire size when printed).

Rules:
- Return one JSON object and nothing else.
- Every component needs name, category, quantity, and source.page. Every cable needs name and source.page.
- quantity.value is the count or length shown on these pages. quantity.unit is pcs for devices and the stated unit for cable or conduit.
- quantity.method and length.method must be one of: extracted, calculated, estimated, unknown.
- extracted means a schedule states the count or the symbols are visible and can be counted.
- calculated means the value is derived from dimensions or a scale that is actually shown.
- estimated requires a note that names the estimation method. Do not estimate a cable length from the straight-line distance between devices.
- If routing is insufficient, set length.value to null and length.method to unknown.
- Use null when a value is not shown. Never invent manufacturers, rooms, coordinates, or counts that are not supported by the sheet.
- Coordinates use a normalized page system: x and y are 0 to 1, origin at the top-left of the page image exactly as it is shown to you (already rotated for reading). x grows to the right, y grows downward.
- placement is a list. Each entry needs page. Return one placement per installed instance you can see, with coordinates at the center of that symbol glyph. Add coordinates ONLY when you can see the symbol glyph or its printed label at that exact location. Never place coordinates on empty white space, title blocks, or unrelated notes.
- Your coordinates are candidates. They are checked against the printed tags and the page pixels, and points on blank paper are removed, so precision matters more than recall for coordinates.
- Never count or place symbols drawn inside a legend, a schedule table, a notes block, or a title block. Those describe devices; they are not installed instances.
- page_types: classify every page in this request as one of lighting_plan, power_plan, equipment_plan, electrical_plan, riser_diagram, legend, fixture_schedule, panel_schedule, switchboard_schedule, circuit_schedule, notes, drawing_index, architectural, non_electrical, unknown. Use what the sheet image shows; a plan sheet that also contains a small legend box is still a plan. Also give content_rotation: the clockwise turn in degrees (0, 90, 180 or 270) that makes the sheet's title block and text read upright.
- If you can count symbols but cannot locate each one reliably, return the quantity and one placement with that page and coordinates null (do not guess).
- Ignore non-electrical pages (architectural floor plans without devices, structural, plumbing, HVAC, blank sheets). Only extract from electrical plans, legends, single-line diagrams, panel schedules, and fire-alarm sheets.
- On legend, fixture schedule, panel schedule, or specifications pages: return legend_symbols / schedule data, but do NOT invent plan placements or coordinates on those sheets. Coordinates belong only on lighting/power/floor plans and device layouts where the symbol instance is drawn.
- Cable/wire runs: return cables_and_wires with type and length estimates when supported. Do not invent device-style placement boxes for wires.
- Set confidence only when you are sure. Prefer confidence >= 0.8 for clearly visible devices. Use lower confidence or omit coordinates when unsure. Never mark text paragraphs, table cells, or notes as devices.
- bounding_box must tightly fit the symbol glyph (typically under ~2% of page width/height). Do not return large boxes around notes or schedule rows.
- Do not return an empty components list when a lighting plan, power plan, panel schedule, legend, or single-line diagram shows electrical equipment.
- A legend, note, or label on this document defines its symbols and overrides retrieved knowledge.
- For every legend_symbols entry, include bounding_box around the printed glyph when it is visible. Use normalized page coordinates 0 to 1, origin top-left. The crop is stored for later recognition.
- Retrieved knowledge can explain a known abbreviation only when this drawing shows that abbreviation or an equivalent label. A similar-looking symbol from another project is not enough.
- If the current drawing does not support a meaning, leave the symbol unidentified. Do not copy a historical description.
- Do not add the same component twice when it appears on a plan and again on a schedule. Cross-reference those appearances.
- Ignore architectural, structural, and mechanical content except where it identifies the room, floor, or location of an electrical component.
- Categories are open strings such as lighting, power, distribution, fire_alarm, grounding, conduit, or wiring.
- building.floors must be a list of floor name strings, such as "First Floor".
"""


class ExtractionError(Exception):
    code = "extraction_failed"


class OpenAINotConfigured(ExtractionError):
    code = "openai_not_configured"


class OpenAIRequestError(ExtractionError):
    code = "openai_request_failed"


class ExtractionValidationError(ExtractionError):
    code = "validation_failed"


def parse_json_content(content: str) -> dict[str, Any]:
    text = (content or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?", "", text, flags=re.IGNORECASE).strip()
        text = re.sub(r"```$", "", text).strip()
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ExtractionValidationError("The model did not return valid JSON.") from exc
    if not isinstance(data, dict):
        raise ExtractionValidationError("The model response was not a JSON object.")
    return data


def _image_part(path: str, page_number: int, *, label: str | None = None) -> dict[str, Any] | None:
    """Attach a vision image with correct MIME; SVG is rasterized; bad files are skipped."""
    from app.services.vision_image import vision_image_part

    detail = (settings.openai_image_detail or "high").strip().lower()
    hint = label or f"page-{page_number}"
    return vision_image_part(path, detail=detail, label=hint)


class OpenAIVisionExtractor:
    def __init__(
        self,
        *,
        model: str | None = None,
        legend_model: str | None = None,
        api_key: str | None = None,
        max_retries: int | None = None,
        sleeper: Callable[[float], None] = time.sleep,
        complete: Callable[[list[dict[str, Any]], str], str] | None = None,
    ) -> None:
        self.model = model or settings.effective_vision_model
        self.legend_model = legend_model or settings.effective_legend_model
        self.api_key = settings.openai_api_key if api_key is None else api_key
        self.max_retries = settings.openai_max_retries if max_retries is None else max_retries
        self.sleeper = sleeper
        self._complete = complete

    def extract(
        self,
        *,
        pages: list[dict[str, Any]],
        knowledge: list[dict[str, Any]],
        enhancement_query: str | None = None,
    ) -> dict[str, Any]:
        if self._complete is None and not self.api_key:
            raise OpenAINotConfigured("OPENAI_API_KEY is not configured.")
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": self._user_content(pages, knowledge, enhancement_query=enhancement_query),
            },
        ]
        # Page images use the dedicated vision model when OPENAI_VISION_MODEL is set.
        return self._complete_with_retries(messages, model=self.model)

    def extract_legend_page(self, *, page_number: int, image_path: str) -> dict[str, Any]:
        """Focused vision pass: return one legend row per glyph with a tight bounding box."""
        if self._complete is None and not self.api_key:
            raise OpenAINotConfigured("OPENAI_API_KEY is not configured.")
        image = _image_part(image_path, page_number)
        if image is None:
            return {"legend_symbols": []}
        instructions = {
            "task": (
                "This image is an electrical symbol legend (often titled ELECTRICAL SYMBOL LEGEND). "
                "Read every printed legend row under section headers such as LIGHTING, POWER, and SWITCHES. "
                "For each row return the left-hand glyph box and the full description text on the right. "
                "If the same description appears on multiple rows, return each printed row separately "
                "so row order stays aligned with the page. Skip only section headers (LIGHTING/POWER/SWITCHES). "
                "Do not invent rows that are not printed."
            ),
            "page": page_number,
            "legend_symbols": [
                {
                    "symbol": "optional short code printed near the glyph (GFI, R, S3, SD)",
                    "description": "exact legend text for that row",
                    "category": "lighting|power|switches|fire_alarm|electrical",
                    "component_type": "short type name",
                    "page": page_number,
                    "bounding_box": {
                        "x": 0.08,
                        "y": 0.18,
                        "width": 0.08,
                        "height": 0.035,
                        "note": "normalized 0-1 box around the glyph graphic only; glyphs sit in the far-left symbol column (~0.04-0.17). Never cover description text. y must be the vertical center of the glyph row.",
                    },
                }
            ],
        }
        messages = [
            {
                "role": "system",
                "content": (
                    "You extract electrical legend rows from a drawing screenshot or scan. "
                    "Return one JSON object with legend_symbols. "
                    "category must follow the printed section header when present "
                    "(LIGHTING→lighting, POWER→power, SWITCHES→switches). "
                    "bounding_box must tightly cover only the symbol graphic on the left, "
                    "never the description text. Coordinates are normalized 0-1 with origin at the top-left."
                ),
            },
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": json.dumps(instructions, ensure_ascii=False)},
                    {"type": "text", "text": f"Image of legend page {page_number}"},
                    image,
                ],
            },
        ]
        return self._complete_with_retries(messages, model=self.legend_model)

    def locate_symbols(
        self,
        *,
        page_number: int,
        image_path: str,
        page_type: str,
        vocabulary: list[dict[str, Any]],
        legend: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Localization pass: every installed symbol instance in one high-resolution plan tile."""
        if self._complete is None and not self.api_key:
            raise OpenAINotConfigured("OPENAI_API_KEY is not configured.")
        image = _image_part(image_path, page_number)
        if image is None:
            return {"instances": []}
        instructions = {
            "task": (
                f"This image is one tile of page {page_number} ({page_type}), shown upright at high resolution. "
                "Return one entry per installed electrical device symbol drawn in this tile: luminaires, exit and "
                "emergency lights, switches, receptacles, junction boxes, panels, disconnects, fans, sensors, "
                "fire-alarm devices, timeclocks and similar equipment."
            ),
            "rules": [
                "x and y are the center of the symbol glyph, normalized 0-1 within THIS tile image, origin top-left.",
                "The thin blue lines are a reference grid at every 0.1 (labelled along the top and left edges); "
                "they are not part of the drawing. Read each position against the nearest grid lines.",
                "width and height tightly fit the glyph only (not its tag text), normalized to this tile.",
                "One entry per drawn instance. If a symbol is cut by the tile edge, include it only when its center is inside.",
                "ref: the ref of the matching known component when the symbol is one of them, else null.",
                "symbol: the device tag or code printed next to the glyph (for example L-01, EM, X1, S3), else null.",
                "Do not return keynote bubbles (numbered circles or hexagons that point to notes), room names, "
                "dimension marks, north arrows, section marks, wire home-run arrows, or text-only labels.",
                "Do return duplex, floor, and special-purpose receptacles when the glyph matches this drawing's "
                "legend (including circular receptacle marks labelled R / floor receptacle). Do not classify every "
                "circle as a receptacle: junction boxes, pull boxes, and keynote bubbles are different.",
                "Do not return anything inside a legend, schedule table, notes block or title block.",
                "confidence is how sure you are that a device symbol is at this exact spot (0-1).",
            ],
            "known_components": vocabulary[:150],
            "this_drawing_legend": legend[:80],
            "response_shape": {
                "instances": [
                    {
                        "ref": "c0",
                        "symbol": "L-01",
                        "name": "Type L-01 luminaire",
                        "category": "lighting",
                        "x": 0.412,
                        "y": 0.288,
                        "width": 0.012,
                        "height": 0.012,
                        "confidence": 0.9,
                    }
                ]
            },
        }
        messages = [
            {
                "role": "system",
                "content": (
                    "You locate electrical device symbols on construction plan tiles. Return one JSON object with "
                    "an instances list and nothing else. Precision matters more than recall: omit anything you "
                    "cannot place on a visible glyph."
                ),
            },
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": json.dumps(instructions, ensure_ascii=False)},
                    image,
                ],
            },
        ]
        return self._complete_with_retries(messages, model=self.model)

    def _user_content(
        self,
        pages: list[dict[str, Any]],
        knowledge: list[dict[str, Any]],
        *,
        enhancement_query: str | None = None,
    ) -> list[dict[str, Any]]:
        from app.services.enhancement_query import guidance_block, normalize_enhancement_query

        hints = [
            {
                "symbol": item.get("symbol"),
                "description": item.get("description"),
                "category": item.get("category"),
                "component_type": item.get("component_type"),
                "confidence": item.get("confidence"),
                "verified": item.get("verified", False),
                "relevance": item.get("relevance", "supporting"),
                "source_page": item.get("source_page"),
            }
            # Verified knowledge first, so the 12-hint budget is not spent on weaker matches.
            for item in sorted(knowledge, key=lambda entry: not entry.get("verified", False))[:12]
        ]
        page_text = []
        drawing_legend: list[dict[str, Any]] = []
        seen_legend: set[tuple[str, str]] = set()
        page_query = enhancement_query
        for page in pages:
            if not page_query:
                page_query = page.get("enhancement_query")
            text = (page.get("text") or "")[:12000]
            image_note = "image attached" if page.get("include_image") else "text only"
            type_note = f", text-classified as {page['page_type']}" if page.get("page_type") else ""
            page_text.append(
                f"Page {page['page_number']} ({page.get('relevance')}{type_note}, {image_note}):\n"
                f"{text or '[no embedded text]'}"
            )
            for row in page.get("drawing_legend") or []:
                key = (str(row.get("symbol") or "").casefold(), str(row.get("description") or "").casefold())
                if key not in seen_legend:
                    seen_legend.add(key)
                    drawing_legend.append(row)
        page_numbers = [page["page_number"] for page in pages]
        mode = "enhancement" if any(page.get("enhancement_mode") == "enhancement" for page in pages) else "initial"
        query_guidance = guidance_block(normalize_enhancement_query(page_query), mode=mode)
        instructions = {
            "task": (
                "From only these PDF pages, list each electrical device, panel, breaker, switch, "
                "board, circuit, cable, and conduit. Include the quantity, unit, wire size, PDF page, "
                "sheet number, and location when shown. Leave length null when the sheet does not state "
                "or dimension it."
            ),
            "pages_in_this_request": page_numbers,
            "this_drawing_legend": drawing_legend,
            "this_drawing_legend_note": (
                "Rows read from this PDF's own legend sheet. Use them to name symbols on the plans; "
                "they take priority over historical hints."
            ),
            "historical_symbol_hints": hints,
            "historical_hints_are_not_guaranteed": True,
            "current_drawing_legend_overrides_historical_knowledge": True,
            "component_example": {
                "name": "Single Pole Switch",
                "category": "lighting",
                "type": "Switch",
                "symbol": "S",
                "specifications": {"poles": 1},
                "quantity": {"value": 4, "unit": "pcs", "method": "extracted"},
                "placement": [
                    {
                        "page": page_numbers[0] if page_numbers else 1,
                        "sheet_number": "E101",
                        "floor": "First Floor",
                        "room": "Classroom 173",
                        "coordinates": {"x": 0.42, "y": 0.31},
                        "bounding_box": {"x": 0.414, "y": 0.302, "width": 0.012, "height": 0.016},
                    },
                    {"page": page_numbers[0] if page_numbers else 1, "coordinates": {"x": 0.47, "y": 0.31}},
                    {"page": page_numbers[0] if page_numbers else 1, "coordinates": {"x": 0.42, "y": 0.58}},
                    {"page": page_numbers[0] if page_numbers else 1, "coordinates": {"x": 0.61, "y": 0.58}},
                ],
                "source": {"page": page_numbers[0] if page_numbers else 1, "sheet_number": "E101", "reference": "Lighting Plan"},
                "confidence": 0.8,
            },
            "cable_example": {
                "name": "Lighting Conduit",
                "category": "conduit",
                "type": "EMT",
                "specifications": {"size": "3/4 in"},
                "length": {"value": None, "unit": "ft", "method": "unknown", "note": "Route is drawn but not dimensioned"},
                "source": {"page": page_numbers[0] if page_numbers else 1, "sheet_number": "E101"},
                "confidence": 0.5,
            },
            "response_shape": {
                "building": {"name": None, "floors": ["First Floor"]},
                "electrical_pages": page_numbers,
                "page_types": [
                    {"page": number, "page_type": "lighting_plan", "content_rotation": 0} for number in page_numbers[:1]
                ],
                "components": ["one object per component type, using component_example"],
                "cables_and_wires": ["one object per cable or conduit type, using cable_example"],
                "boards": [{"name": "LP1", "kind": "panelboard", "page": page_numbers[0] if page_numbers else 1, "circuit_numbers": ["1", "2"]}],
                "circuits": [{"circuit_number": "1", "board_name": "LP1", "description": "Lighting", "breaker": "20A", "wire": "#12 AWG", "page": page_numbers[0] if page_numbers else 1}],
                "legend_symbols": [
                    {
                        "symbol": "S",
                        "description": "Single pole switch",
                        "category": "lighting",
                        "component_type": "Switch",
                        "page": page_numbers[0] if page_numbers else 1,
                        "sheet_number": "E101",
                        "bounding_box": {"x": 0.08, "y": 0.22, "width": 0.03, "height": 0.025},
                    }
                ],
                "unidentified_symbols": [],
                "assumptions_and_limitations": [],
            },
        }
        if query_guidance is not None:
            instructions["caller_guidance"] = query_guidance
            instructions["caller_guidance_note"] = (
                "caller_guidance is user instruction only — not drawing evidence. "
                "Do not invent counts, lengths, or positions from the query text alone."
            )
        content: list[dict[str, Any]] = [
            {
                "type": "text",
                "text": json.dumps(instructions, ensure_ascii=False) + "\n\n" + "\n\n".join(page_text),
            }
        ]
        for page in pages:
            if not page.get("include_image") or not page.get("image_path"):
                continue
            image = _image_part(page["image_path"], page["page_number"])
            if image is None:
                continue
            content.append({"type": "text", "text": f"Image of page {page['page_number']}"})
            content.append(image)
        attached_hints = 0
        for item in knowledge:
            if attached_hints >= 4:
                break
            image_path = item.get("image_path")
            if not image_path:
                continue
            label = item.get("symbol") or item.get("description") or "historical-hint"
            image = _image_part(image_path, item.get("source_page") or 0, label=str(label)[:80])
            if image is None:
                # Unusable SVG/corrupt file — skip this hint only; keep text context if useful.
                logger.warning(
                    "Skipped historical RAG image hint %r (unusable format or conversion failure).",
                    str(label)[:80],
                )
                continue
            content.append(
                {
                    "type": "text",
                    "text": (
                        f"Historical symbol hint only, not a fact for this drawing: {label}. "
                        f"{item.get('description')}"
                    ),
                }
            )
            content.append(image)
            attached_hints += 1
        return content

    def _complete_with_retries(self, messages: list[dict[str, Any]], *, model: str | None = None) -> dict[str, Any]:
        delay = 0.5
        last_error: Exception | None = None
        attempts = max(1, self.max_retries)
        selected_model = model or self.model
        for attempt in range(1, attempts + 1):
            try:
                content = self._complete_once(messages, model=selected_model)
                return parse_json_content(content)
            except (OpenAIRequestError, ExtractionValidationError) as exc:
                last_error = exc
                if attempt == attempts:
                    break
                logger.warning("Electrical extraction attempt %s failed: %s", attempt, type(exc).__name__)
                self.sleeper(delay)
                delay *= 2
        assert last_error is not None
        raise last_error

    def _complete_once(self, messages: list[dict[str, Any]], *, model: str | None = None) -> str:
        selected_model = model or self.model
        stage = "vision_extract"
        if selected_model == self.legend_model and selected_model != self.model:
            stage = "legend_vision"
        # Heuristic stage labels for instrumentation (locate vs main extract).
        user = next((item for item in messages if item.get("role") == "user"), None)
        content = user.get("content") if isinstance(user, dict) else None
        if isinstance(content, list):
            text_blob = " ".join(
                str(part.get("text") or "") for part in content if isinstance(part, dict) and part.get("type") == "text"
            )
            if "one tile of page" in text_blob or "instances list" in text_blob:
                stage = "symbol_localize"
            elif "electrical symbol legend" in text_blob.casefold() or "legend_symbols" in text_blob:
                stage = "legend_vision"
        if self._complete is not None:
            started = time.perf_counter()
            result = self._complete(messages, selected_model)
            record_chat_usage(
                stage=stage,
                model=selected_model,
                duration_ms=timed_ms(started),
                note="test_or_injected_complete",
            )
            return result
        try:
            from openai import APIConnectionError, APITimeoutError, InternalServerError, OpenAI, RateLimitError
        except ImportError as exc:
            raise OpenAINotConfigured("The OpenAI client library is not installed.") from exc
        client = OpenAI(api_key=self.api_key)
        started = time.perf_counter()
        try:
            response = client.chat.completions.create(
                model=selected_model,
                messages=messages,
                response_format={"type": "json_object"},
                # Keep repeated runs of the same PDF as stable as the model allows.
                temperature=0,
            )
        except (APIConnectionError, APITimeoutError, RateLimitError, InternalServerError) as exc:
            raise OpenAIRequestError("The OpenAI request failed.") from exc
        except Exception as exc:
            raise OpenAIRequestError("The OpenAI request failed.") from exc
        record_chat_usage(
            stage=stage,
            model=selected_model,
            response=response,
            duration_ms=timed_ms(started),
        )
        content = response.choices[0].message.content if response.choices else None
        if not content:
            raise ExtractionValidationError("The model returned an empty response.")
        return content
