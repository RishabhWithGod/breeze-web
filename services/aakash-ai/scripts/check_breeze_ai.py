#!/usr/bin/env python3
"""Non-destructive integration smoke checks for the Breeze AI FastAPI repository.

Run from the project root:
    uv run python scripts/check_breeze_ai.py

This script does not modify the database or apply migrations.
"""
from __future__ import annotations

import ast
import importlib
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path.cwd()
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

APP_DIR = ROOT / "app"
MIGRATIONS_DIR = ROOT / "migrations" / "versions"


def report(label: str, ok: bool, detail: str = "") -> bool:
    status = "PASS" if ok else "FAIL"
    print(f"[{status}] {label}" + (f" — {detail}" if detail else ""))
    return ok


def main() -> int:
    results: list[bool] = []

    results.append(report("Run from project root", (APP_DIR / "main.py").exists(),
                          "expected app/main.py in current directory"))
    if not (APP_DIR / "main.py").exists():
        print("\nRun this script from ~/Desktop/Projects/breeze-ai")
        return 2

    # Parse Python files without executing them.
    py_files = list(APP_DIR.rglob("*.py"))
    syntax_errors = []
    for path in py_files:
        try:
            ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        except Exception as exc:
            syntax_errors.append(f"{path.relative_to(ROOT)}: {exc}")
    results.append(report("Python syntax", not syntax_errors,
                          f"{len(py_files)} files scanned" if not syntax_errors else "; ".join(syntax_errors[:5])))

    # Import the FastAPI application and enumerate routes.
    try:
        main_module = importlib.import_module("app.main")
        app = getattr(main_module, "app")
        route_paths = sorted({getattr(route, "path", "") for route in app.routes if getattr(route, "path", "")})
        openapi_paths = sorted(app.openapi().get("paths", {}))
        results.append(report("Import app.main", True, f"{len(openapi_paths)} OpenAPI paths"))
        results.append(report("Health endpoint registered", "/health" in route_paths or "/health" in openapi_paths))
        results.append(report("Swagger endpoint registered", "/docs" in route_paths))
        api_prefixes = [p for p in openapi_paths if p.startswith("/api/v1/")]
        results.append(report("Versioned API routes registered", bool(api_prefixes),
                              f"{len(api_prefixes)} routes" if api_prefixes else "no /api/v1 routes found"))
    except Exception as exc:
        results.append(report("Import app.main", False, f"{type(exc).__name__}: {exc}"))
        app = None

    # Validate the Alembic graph without connecting to PostgreSQL.
    if MIGRATIONS_DIR.exists():
        try:
            from alembic.config import Config
            from alembic.script import ScriptDirectory

            config_path = ROOT / "alembic.ini"
            if not config_path.exists():
                raise FileNotFoundError("alembic.ini not found at project root")
            config = Config(str(config_path))
            scripts = ScriptDirectory.from_config(config)
            heads = scripts.get_heads()
            revisions = list(scripts.walk_revisions())
            results.append(report("Alembic migration graph", len(heads) == 1,
                                  f"{len(revisions)} revisions, heads={heads}"))
            results.append(report("Migration history is reachable",
                                  any(getattr(rev, "revision", "") == "20261028_06_hardening" for rev in revisions)
                                  and any(getattr(rev, "revision", "") == "20261030_07_electrical" for rev in revisions)
                                  and any(getattr(rev, "revision", "") == "20261030_08_symbol_knowledge" for rev in revisions)
                                  and any(getattr(rev, "revision", "") == "20261102_09_rag" for rev in revisions)
                                  and any(getattr(rev, "revision", "") == "20261104_10_dual_errors" for rev in revisions)
                                  and any(getattr(rev, "revision", "") == "20261111_11_boards_circuits_boq" for rev in revisions),
                                  "expected the estimating history, RAG, dual-error, and BOQ revisions"))
        except Exception as exc:
            results.append(report("Alembic migration graph", False, f"{type(exc).__name__}: {exc}"))
    else:
        results.append(report("Alembic migration directory", False, "migrations/versions not found"))

    # Basic secret hygiene checks. Avoid printing secret values.
    env_file = ROOT / ".env"
    gitignore = ROOT / ".gitignore"
    if env_file.exists():
        ignored = False
        try:
            proc = subprocess.run(
                ["git", "check-ignore", "-q", ".env"],
                cwd=ROOT, check=False, capture_output=True, text=True
            )
            ignored = proc.returncode == 0
        except Exception:
            pass
        results.append(report(".env excluded from Git", ignored,
                              "add .env to .gitignore if this fails"))
    else:
        results.append(report(".env file", True, "not present at project root; ensure runtime environment is configured"))

    if gitignore.exists():
        gi = gitignore.read_text(encoding="utf-8", errors="ignore")
        results.append(report("Private local storage excluded from Git",
                              ".private_storage" in gi or "PRIVATE_STORAGE_DIR" in gi,
                              "verify local uploads are not committed"))
    else:
        results.append(report(".gitignore exists", False, "create one and exclude .env and private storage"))

    # Optional read-only runtime smoke test.
    if app is not None:
        try:
            from fastapi.testclient import TestClient
            with TestClient(app) as client:
                health = client.get("/health")
                docs = client.get("/docs")
            results.append(report("GET /health returns 200", health.status_code == 200,
                                  f"HTTP {health.status_code}"))
            results.append(report("GET /docs returns 200", docs.status_code == 200,
                                  f"HTTP {docs.status_code}"))
        except Exception as exc:
            results.append(report("HTTP smoke tests", False,
                                  f"{type(exc).__name__}: {exc}; ensure httpx is installed"))

    passed = sum(results)
    failed = len(results) - passed
    print(f"\nSummary: {passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
