from __future__ import annotations

import argparse
import json
import sys

from app.services.drawing_pipeline import process_pdf, write_result


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract embedded PDF text and render pages. Electrical extraction runs through the API."
    )
    parser.add_argument("--input", required=True, help="Path to a private PDF file")
    parser.add_argument("--output-dir", required=True, help="Private output directory")
    parser.add_argument("--result-json", required=True, help="Path for result JSON")
    parser.add_argument("--dpi", type=int, default=150, help="Render DPI (72-300)")
    args = parser.parse_args()

    try:
        result = process_pdf(args.input, args.output_dir, render_dpi=args.dpi)
        result_path = write_result(result, args.result_json)
        print(json.dumps({
            "status": "succeeded",
            "page_count": result.page_count,
            "total_text_characters": result.total_text_characters,
            "result_json": str(result_path),
            "warnings": result.warnings,
        }, indent=2))
        return 0
    except Exception as exc:
        print(json.dumps({
            "status": "failed",
            "error_type": type(exc).__name__,
            "error": str(exc),
        }), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
