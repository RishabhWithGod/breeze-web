"""Writes the result shapes as JSON Schema into /contracts. Run after changing schema.py:
python -m breeze_ai.export_schemas
"""
from __future__ import annotations

import json
from pathlib import Path

from .schema import AnalyzeResult, FindSimilarResult, MeasureRequest, MeasureResponse

OUT = Path(__file__).resolve().parents[3] / "contracts"
FILES = {
    "ai-analyze-result.schema.json": AnalyzeResult,
    "ai-find-similar-result.schema.json": FindSimilarResult,
    "ai-measure-request.schema.json": MeasureRequest,
    "ai-measure-response.schema.json": MeasureResponse,
}


def main() -> None:
    OUT.mkdir(exist_ok=True)
    for name, model in FILES.items():
        (OUT / name).write_text(json.dumps(model.model_json_schema(), indent=2) + "\n")
        print(OUT / name)


if __name__ == "__main__":
    main()
