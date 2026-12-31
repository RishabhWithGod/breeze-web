"""Helpers to persist debug artefacts described in the spec.

Saves into ``debug/<run_id>/``:
  legend.png, template_matches.png, vector_matches.png,
  ocr.json, vision.json, final.json
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from app.config import get_settings


class DebugWriter:
    def __init__(self, run_id: str):
        settings = get_settings()
        self.enabled = settings.save_debug
        self.dir = settings.debug_dir / run_id
        if self.enabled:
            self.dir.mkdir(parents=True, exist_ok=True)

    def image(self, name: str, image: np.ndarray | None) -> None:
        if not self.enabled or image is None:
            return
        try:
            Image.fromarray(image).save(self.dir / name)
        except Exception:
            pass

    def json(self, name: str, data: Any) -> None:
        if not self.enabled:
            return
        try:
            (self.dir / name).write_text(
                json.dumps(data, indent=2, default=str), encoding="utf-8"
            )
        except Exception:
            pass

    def path(self) -> Path:
        return self.dir
