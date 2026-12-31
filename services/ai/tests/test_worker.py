"""Runs the worker against a real Postgres when TEST_DATABASE_URL is set."""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from breeze_ai.config import Settings
from breeze_ai.signing import HEADER, verify
from breeze_ai.storage import LocalStorage

DB = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="TEST_DATABASE_URL not set")

SCHEMA = """
DROP TABLE IF EXISTS ai_jobs;
CREATE TABLE ai_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), takeoff_id uuid NOT NULL, kind text NOT NULL,
  status text NOT NULL DEFAULT 'queued', input jsonb NOT NULL DEFAULT '{}', progress int NOT NULL DEFAULT 0,
  stage text, result_key text, error jsonb, attempts int NOT NULL DEFAULT 0, locked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
"""


class Recorder(BaseHTTPRequestHandler):
    calls: list = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        Recorder.calls.append((self.path, json.loads(body), verify(body, "s3cret", self.headers.get(HEADER))))
        self.send_response(204)
        self.end_headers()

    def log_message(self, *a):
        pass


def test_worker_runs_jobs(plan_pdf, tmp_path):
    import psycopg

    from breeze_ai.worker import Worker

    with psycopg.connect(DB, autocommit=True) as c:
        c.execute(SCHEMA)
        c.execute("INSERT INTO ai_jobs (takeoff_id, kind, input) VALUES (gen_random_uuid(), 'analyze', %s)", [json.dumps({"pdfKey": "c1/t.pdf"})])
        c.execute("INSERT INTO ai_jobs (takeoff_id, kind, input) VALUES (gen_random_uuid(), 'analyze', %s)", [json.dumps({"pdfKey": "c1/missing.pdf"})])
    LocalStorage(tmp_path).put_bytes("c1/t.pdf", plan_pdf)
    srv = HTTPServer(("127.0.0.1", 0), Recorder)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    s = Settings.from_env()
    s = Settings(**{**s.__dict__, "database_url": DB, "storage_backend": "local", "local_storage_dir": str(tmp_path),
                    "node_internal_url": f"http://127.0.0.1:{srv.server_port}", "internal_secret": "s3cret",
                    "ai_provider": "", "max_attempts": 2})
    w = Worker(s)
    for _ in range(3):
        job = w.claim()
        if job:
            w.run(job)
    srv.shutdown()
    with psycopg.connect(DB) as c:
        rows = c.execute("SELECT input->>'pdfKey', status, result_key, attempts, error FROM ai_jobs ORDER BY created_at").fetchall()
    ok, bad = rows
    assert ok[1] == "done" and ok[2].endswith(".json")
    result = json.loads((tmp_path / ok[2]).read_text())
    assert sum(l["aiQty"] for l in result["lines"]) == 18
    assert bad[1] == "failed" and bad[3] == 2  # retried once, then gave up
    paths = [p for p, _, _ in Recorder.calls]
    assert any(p.endswith("/complete") for p in paths) and any(p.endswith("/fail") for p in paths)
    assert all(signed for _, _, signed in Recorder.calls)


def test_worker_drops_a_job_stopped_from_the_app(monkeypatch, tmp_path):
    """Stop pressed mid-run: the worker quits at its next progress beat, and never marks the job done or failed."""
    import psycopg

    from breeze_ai import worker as wmod

    with psycopg.connect(DB, autocommit=True) as c:
        c.execute(SCHEMA)
        c.execute("INSERT INTO ai_jobs (takeoff_id, kind, input) VALUES (gen_random_uuid(), 'analyze', %s)", [json.dumps({"pdfKey": "c1/t.pdf"})])
    LocalStorage(tmp_path).put_bytes("c1/t.pdf", b"%PDF-1.4 stub")
    reached = []

    def fake_analyze(data, job_id, takeoff_id, storage, llm, progress, **kw):
        progress("sheets", 10)
        with psycopg.connect(DB, autocommit=True) as c:
            c.execute("UPDATE ai_jobs SET status = 'canceled' WHERE id = %s", [job_id])
        progress("counting", 99)
        reached.append("past stop")  # must not get here

    class Node:
        calls: list = []

        def progress(self, *a):
            self.calls.append("progress")

        def complete(self, *a):
            self.calls.append("complete")

        def fail(self, *a):
            self.calls.append("fail")

    monkeypatch.setattr(wmod, "analyze", fake_analyze)
    s = Settings.from_env()
    s = Settings(**{**s.__dict__, "database_url": DB, "storage_backend": "local", "local_storage_dir": str(tmp_path),
                    "internal_secret": "s3cret", "ai_provider": "", "max_attempts": 2})
    w = wmod.Worker(s)
    w.node = Node()
    job = w.claim()
    w.run(job)
    with psycopg.connect(DB) as c:
        status, progress = c.execute("SELECT status, progress FROM ai_jobs").fetchone()
    assert status == "canceled" and progress == 10
    assert not reached
    assert w.node.calls == ["progress"]
