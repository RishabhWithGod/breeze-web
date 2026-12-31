"""OpenAI Vision wrapper — used sparingly and only for hard problems.

Cost controls baked in:
  * disabled automatically when no OPENAI_API_KEY is present
  * hard ceiling on number of calls per request (settings.openai_max_calls)
  * in-process LRU cache keyed by (task, image-hash) so duplicate pages /
    crops never trigger a second call

Tasks: legend understanding, complex tables, panel & equipment schedules,
notes, and difficult / fallback symbols.
"""
from __future__ import annotations

import json
import logging
from typing import Any

import numpy as np

from app.config import get_settings
from app.utils.imaging import page_hash, to_base64_png

try:
    from openai import OpenAI
except Exception:  # pragma: no cover
    OpenAI = None

logger = logging.getLogger(__name__)


class VisionClient:
    def __init__(self) -> None:
        self.settings = get_settings()
        self.calls = 0
        self.cache: dict[str, Any] = {}
        self.log: list[dict[str, Any]] = []
        self.last_raw: str = ""  # raw text of the most recent API response
        self._client = None
        self.available = bool(
            self.settings.openai_enabled
            and self.settings.openai_api_key
            and OpenAI is not None
        )
        if self.available:
            try:
                # Fail fast: a bad key or an unreachable API must not stall the
                # whole synchronous request behind the SDK's default retry
                # backoff — Vision is one contributor among several.
                self._client = OpenAI(
                    api_key=self.settings.openai_api_key,
                    max_retries=0,
                    timeout=60.0,
                )
            except Exception:
                self.available = False

    # ------------------------------------------------------------------ #
    def _can_call(self) -> bool:
        return self.available and self.calls < self.settings.openai_max_calls

    def _ask(self, task: str, image: np.ndarray, prompt: str) -> dict[str, Any] | None:
        key = f"{task}:{page_hash(image)}"
        if key in self.cache:
            return self.cache[key]
        if not self._can_call():
            return None

        b64 = to_base64_png(image)
        try:
            self.calls += 1
            resp = self._client.chat.completions.create(
                model=self.settings.openai_model,
                temperature=0,
                response_format={"type": "json_object"},
                messages=[
                    {
                        "role": "system",
                        "content": (
                            "You are an expert electrical estimator reading "
                            "construction drawings. Respond ONLY with valid JSON."
                        ),
                    },
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": prompt},
                            {
                                "type": "image_url",
                                "image_url": {
                                    "url": f"data:image/png;base64,{b64}",
                                    "detail": "high",
                                },
                            },
                        ],
                    },
                ],
            )
            # --- DIAGNOSTICS: log the COMPLETE response BEFORE any parsing or
            # coalescing. Do NOT substitute None with "{}" here, otherwise a
            # missing/refused/truncated completion is indistinguishable from a
            # model that genuinely returned an empty object. ---
            choice = resp.choices[0]
            message = choice.message
            raw_content = message.content  # may legitimately be None
            refusal = getattr(message, "refusal", None)
            logger.info(
                "Vision[%s] FULL RESPONSE | model=%s finish_reason=%s "
                "refusal=%r content=%r usage=%s",
                task,
                getattr(resp, "model", None),
                getattr(choice, "finish_reason", None),
                refusal,
                raw_content,
                getattr(resp, "usage", None),
            )

            content = raw_content or "{}"
            self.last_raw = content
            logger.info("Vision[%s] raw response: %s", task, content)
            data = json.loads(content)
            logger.info("Vision[%s] parsed JSON: %s", task, data)
            self.cache[key] = data
            self.log.append({"task": task, "result": data})
            return data
        except Exception as exc:  # pragma: no cover - network dependent
            self.log.append({"task": task, "error": str(exc)})
            return None

    # ------------------------------------------------------------------ #
    def read_legend(self, image: np.ndarray) -> list[dict[str, str]]:
        prompt = (
            "This is a legend / symbol key from an electrical drawing. "
            'Return JSON {"entries":[{"symbol":"...","description":"..."}]} '
            "listing every symbol and its meaning."
        )
        data = self._ask("legend", image, prompt)
        return (data or {}).get("entries", []) if data else []

    def read_table(self, image: np.ndarray, kind: str = "table") -> dict[str, Any]:
        prompt = (
            f"This crop contains an electrical {kind} (e.g. panel schedule, "
            "equipment schedule). Extract it as JSON with keys 'title', "
            "'headers' (array) and 'rows' (array of objects). Preserve circuit "
            "numbers, breaker sizes, wire sizes and descriptions verbatim."
        )
        return self._ask(kind, image, prompt) or {}

    def read_notes(self, image: np.ndarray) -> list[str]:
        prompt = (
            "Extract all general notes / specification notes from this drawing "
            'region. Return JSON {"notes":["...", "..."]}.'
        )
        data = self._ask("notes", image, prompt)
        return (data or {}).get("notes", []) if data else []

    def identify_symbols(self, image: np.ndarray) -> list[dict[str, Any]]:
        prompt = (
            "This is an electrical drawing legend/plan. "
            "List the electrical device symbols that are clearly visible, "
            "such as receptacles, switches, light fixtures, panels, junction "
            "boxes, smoke detectors, exit signs and data outlets. "
            "For each type, give the symbol name in lowercase and how many are "
            "visible. Return JSON in the form "
            '{"symbols":[{"name":"duplex outlet","count":18},'
            '{"name":"switch","count":7}]}. '
            'If no device symbols are visible, return {"symbols":[]}.'
        )
        data = self._ask("symbols", image, prompt)
        symbols = (data or {}).get("symbols", []) if data else []
        logger.info(
            "Vision identify_symbols -> %d symbol type(s): %s", len(symbols), symbols
        )
        if not symbols:
            if data is None:
                logger.warning(
                    "Vision identify_symbols: no response (call skipped/failed)"
                )
            else:
                logger.warning(
                    "Vision identify_symbols returned an EMPTY array; "
                    "full response text: %s",
                    self.last_raw,
                )
        return symbols
