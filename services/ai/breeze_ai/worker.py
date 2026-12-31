"""Job worker: claims queued rows from ai_jobs, runs them, reports back to Node.

Run with: python -m breeze_ai.worker
"""
from __future__ import annotations

import json
import logging
import signal
import time
from datetime import datetime, timezone
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from . import MODEL_VERSION
from .config import Settings
from .llm import make_llm
from .node_client import NodeClient
from .pipeline import JobError, analyze, find_similar
from .storage import make_storage

log = logging.getLogger("breeze_ai.worker")

CLAIM = """
UPDATE ai_jobs SET status = 'running', locked_at = now(), attempts = attempts + 1, updated_at = now()
WHERE id = (
  SELECT id FROM ai_jobs
  WHERE (status = 'queued' OR (status = 'running' AND locked_at < now() - interval '30 minutes'))
    AND attempts < %(max)s
    AND coalesce(input->>'engine', '') <> 'custom'  -- those belong to services/custom-ai
  ORDER BY created_at
  FOR UPDATE SKIP LOCKED
  LIMIT 1)
RETURNING id::text, takeoff_id::text, kind, input, attempts
"""


class JobCanceled(Exception):
    """The job was stopped from the app while it ran: drop it without reporting back."""


class Worker:
    def __init__(self, settings: Settings):
        self.s = settings
        self.node = NodeClient(settings.node_internal_url, settings.internal_secret)
        self.llm = make_llm(settings.ai_provider, settings.ai_job_cap_usd)
        self.stopping = False
        self.conn: psycopg.Connection | None = None

    def db(self) -> psycopg.Connection:
        if self.conn is None or self.conn.closed:
            self.conn = psycopg.connect(self.s.database_url, autocommit=True, row_factory=dict_row)
        return self.conn

    def claim(self) -> dict[str, Any] | None:
        with self.db().cursor() as cur:
            cur.execute(CLAIM, {"max": self.s.max_attempts})
            return cur.fetchone()

    def _update(self, job_id: str, **cols: Any) -> bool:
        """Updates the job unless someone stopped it from the app. False means it was stopped."""
        sets = ", ".join(f"{k} = %({k})s" for k in cols)
        with self.db().cursor() as cur:
            cur.execute(f"UPDATE ai_jobs SET {sets}, updated_at = now() WHERE id = %(id)s AND status <> 'canceled'", {**cols, "id": job_id})
            return cur.rowcount > 0

    def run_forever(self) -> None:
        signal.signal(signal.SIGTERM, lambda *_: setattr(self, "stopping", True))
        signal.signal(signal.SIGINT, lambda *_: setattr(self, "stopping", True))
        log.info("worker started, model %s, AI provider %s", MODEL_VERSION, "on" if self.llm else "off")
        while not self.stopping:
            try:
                job = self.claim()
            except psycopg.Error as e:
                log.error("claim failed: %s", e)
                self.conn = None
                time.sleep(5)
                continue
            if not job:
                time.sleep(self.s.poll_seconds)
                continue
            self.run(job)
        log.info("worker stopped")

    def run(self, job: dict[str, Any]) -> None:
        job_id, takeoff_id, kind = job["id"], job["takeoff_id"], job["kind"]
        inp = job["input"] if isinstance(job["input"], dict) else json.loads(job["input"] or "{}")
        stage = "start"
        t0 = time.monotonic()
        last = [0.0]

        def progress(st: str, pct: int) -> None:
            nonlocal stage
            stage = st
            now = time.monotonic()
            if now - last[0] < 1.5 and pct < 97:  # don't flood Node with updates
                return
            last[0] = now
            # locked_at doubles as a heartbeat: a job is only taken over when its worker has gone quiet
            # for 30 minutes, not when a big set simply takes longer than that
            if not self._update(job_id, progress=pct, stage=st, locked_at=datetime.now(timezone.utc)):
                raise JobCanceled()
            self.node.progress(job_id, st, pct)

        log.info("job %s (%s) started, attempt %s", job_id, kind, job["attempts"])
        try:
            storage = make_storage(self.s, inp.get("bucket") or None)
            stage = "download"
            data = storage.get_bytes(inp["pdfKey"])
            opts = dict(match_dpi=self.s.match_dpi, threshold=self.s.match_threshold, progress=progress)
            if kind == "analyze":
                result = analyze(data, job_id, takeoff_id, storage, self.llm, render_dpi=self.s.render_dpi, look=self.s.plan_look, **opts)
            elif kind == "find_similar":
                result = find_similar(data, job_id, takeoff_id, storage, page=int(inp["page"]), bbox_pt=list(inp["bboxPt"]),
                                      name=inp.get("name") or "Selected symbol", kind=inp.get("kind") or "other",
                                      pages=inp.get("pages"), **opts)
            else:
                raise JobError("UNKNOWN_JOB_KIND", f"Unknown job kind {kind!r}.", "input")
            key = f"results/{takeoff_id}/{job_id}.json"
            storage.put_bytes(key, result.model_dump_json().encode(), "application/json")
            ms = int((time.monotonic() - t0) * 1000)
            if not self._update(job_id, status="done", progress=100, stage="done", result_key=key):
                raise JobCanceled()
            self.node.complete(job_id, key, MODEL_VERSION, ms)
            log.info("job %s done in %s ms", job_id, ms)
        except JobCanceled:
            log.info("job %s was stopped from the app at %s", job_id, stage)
        except Exception as e:
            if isinstance(e, JobError):
                code, msg, stage, retryable = e.code, e.message, e.stage, e.retryable
            elif isinstance(e, KeyError):
                code, msg, retryable = "BAD_INPUT", f"Job input is missing {e}.", False
            else:
                code, msg, retryable = "INTERNAL", f"{type(e).__name__}: {e}", True
                log.exception("job %s failed", job_id)
            retry = retryable and job["attempts"] < self.s.max_attempts
            err = {"code": code, "message": msg, "stage": stage, "retryable": retry}
            try:
                if not self._update(job_id, status="queued" if retry else "failed", error=Jsonb(err), locked_at=None):
                    log.info("job %s was stopped from the app; not reporting its failure", job_id)
                    return
            except psycopg.Error:
                log.exception("could not record failure for %s", job_id)
            self.node.fail(job_id, code, msg, stage, retry)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    s = Settings.from_env()
    if not s.database_url:
        raise SystemExit("DATABASE_URL is not set")
    Worker(s).run_forever()


if __name__ == "__main__":
    main()
