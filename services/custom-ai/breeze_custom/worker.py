"""Plugs the custom engine into the Breeze Node API's job queue (the same contract services/ai uses).

Node inserts ai_jobs rows; this worker claims them straight from Postgres with FOR UPDATE SKIP LOCKED, reads the
drawing from storage, writes results/{takeoffId}/{jobId}.json next to it, and reports progress, completion or
failure to Node's signed /internal/ai-jobs endpoints.

By default it only claims jobs whose input has "engine": "custom", so it can run beside the AI-assisted
worker. Set CUSTOM_AI_CLAIM=all to have it take every job.

    python -m breeze_custom.worker
"""
from __future__ import annotations

import json
import logging
import os
import signal
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional, Protocol

from .engine import MODEL_VERSION, Engine, Options
from .labels import collect as collect_labels
from .node_client import NodeClient

log = logging.getLogger("breeze_custom.worker")


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


@dataclass(frozen=True)
class Settings:
    database_url: str
    storage_backend: str  # "s3" (MinIO on the VPS speaks S3) or "local"
    local_storage_dir: str
    s3_endpoint: str
    s3_bucket: str
    s3_access_key: str
    s3_secret_key: str
    s3_region: str
    node_internal_url: str
    internal_secret: str
    claim: str  # "custom" or "all"
    poll_seconds: float
    stale_minutes: int
    label_minutes: float = 10.0  # how often signed-off takeoffs are turned into training labels (0 = never)

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            database_url=_env("DATABASE_URL"),
            storage_backend=_env("STORAGE_BACKEND", "s3"),
            local_storage_dir=_env("LOCAL_STORAGE_DIR", "./.storage"),
            s3_endpoint=_env("S3_ENDPOINT"),
            s3_bucket=_env("S3_BUCKET", "breeze-drawings"),
            s3_access_key=_env("S3_ACCESS_KEY"),
            s3_secret_key=_env("S3_SECRET_KEY"),
            s3_region=_env("S3_REGION", "us-east-1"),
            node_internal_url=_env("NODE_INTERNAL_URL").rstrip("/"),
            internal_secret=_env("AI_INTERNAL_SECRET"),
            claim=_env("CUSTOM_AI_CLAIM", "custom"),
            poll_seconds=float(_env("POLL_SECONDS", "3")),
            stale_minutes=int(_env("STALE_MINUTES", "20")),
            label_minutes=float(_env("LABEL_MINUTES", "10")),
        )


# ---------------------------------------------------------------------------------------------- storage
class Storage(Protocol):
    def get_bytes(self, key: str, bucket: Optional[str] = None) -> bytes: ...
    def put_bytes(self, key: str, data: bytes, content_type: str, bucket: Optional[str] = None) -> None: ...


class LocalStorage:
    """Keys under one folder, the same layout the Node API and the prebuilt worker use with STORAGE_BACKEND=local
    (the bucket name is ignored)."""

    def __init__(self, root: str | Path):
        self.root = Path(root).resolve()

    def _path(self, key: str, bucket: Optional[str]) -> Path:
        p = (self.root / key).resolve()
        if self.root not in p.parents:
            raise ValueError(f"key escapes storage root: {key}")
        return p

    def get_bytes(self, key: str, bucket: Optional[str] = None) -> bytes:
        return self._path(key, bucket).read_bytes()

    def put_bytes(self, key: str, data: bytes, content_type: str, bucket: Optional[str] = None) -> None:
        p = self._path(key, bucket)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)


class S3Storage:
    def __init__(self, s: Settings):
        import boto3

        self.bucket = s.s3_bucket
        self.client = boto3.client("s3", endpoint_url=s.s3_endpoint or None, aws_access_key_id=s.s3_access_key or None,
                                   aws_secret_access_key=s.s3_secret_key or None, region_name=s.s3_region)

    def get_bytes(self, key: str, bucket: Optional[str] = None) -> bytes:
        return self.client.get_object(Bucket=bucket or self.bucket, Key=key)["Body"].read()

    def put_bytes(self, key: str, data: bytes, content_type: str, bucket: Optional[str] = None) -> None:
        self.client.put_object(Bucket=bucket or self.bucket, Key=key, Body=data, ContentType=content_type)


def make_storage(s: Settings) -> Storage:
    return LocalStorage(s.local_storage_dir) if s.storage_backend == "local" else S3Storage(s)


# ---------------------------------------------------------------------------------------------- jobs
class JobError(Exception):
    def __init__(self, code: str, message: str, stage: str, retryable: bool = False):
        super().__init__(message)
        self.code, self.message, self.stage, self.retryable = code, message, stage, retryable


def process(job: dict[str, Any], storage: Storage, node: Any, options: Optional[Options] = None) -> str:
    """Runs one claimed job. Returns the result key it wrote. Raises JobError on a known failure."""
    jid, tid, kind = str(job["id"]), str(job["takeoff_id"]), job["kind"]
    inp = job.get("input") or {}
    if isinstance(inp, str):
        inp = json.loads(inp)
    bucket = inp.get("bucket")
    key = inp.get("pdfKey")
    if not key:
        raise JobError("NO_FILE", "The job has no drawing file.", "download")
    node.progress(jid, "downloading drawing", 2)
    try:
        pdf = storage.get_bytes(key, bucket)
    except Exception as e:  # noqa: BLE001 - storage clients raise many types
        raise JobError("FILE_NOT_FOUND", f"Couldn't read the drawing from storage: {e}", "download", retryable=True)
    if not pdf.startswith(b"%PDF"):
        raise JobError("NOT_A_PDF", "The uploaded file isn't a PDF.", "download")
    try:
        eng = Engine(pdf, options)
    except Exception as e:  # noqa: BLE001 - pdf libraries raise many types
        raise JobError("UNREADABLE_PDF", f"The PDF couldn't be opened: {e}", "open")
    try:
        if kind == "analyze":
            last = [0.0]

            def prog(stage: str, pct: int) -> None:
                if time.time() - last[0] > 1.5 or pct >= 99:  # don't flood Node
                    last[0] = time.time()
                    node.progress(jid, stage, pct)

            res = eng.analyze(job_id=jid, takeoff_id=tid, progress=prog)
        elif kind == "find_similar":
            page, bbox = inp.get("page"), inp.get("bboxPt")
            if not page or not bbox or len(bbox) != 4:
                raise JobError("BAD_INPUT", "find_similar needs page and bboxPt.", "input")
            node.progress(jid, "finding similar symbols", 20)
            res = eng.find_similar(int(page), [float(v) for v in bbox], job_id=jid, takeoff_id=tid)
        else:
            raise JobError("UNKNOWN_KIND", f"Unknown job kind {kind!r}.", "input")
    finally:
        eng.close()
    out = res.model_dump()
    # Node rolls items up by name; enlarged-plan marks are shown but not counted twice.
    out["items"] = [i for i in out["items"] if i.get("sheetType") != "enlarged_plan"]
    out["engine"] = "custom"
    result_key = f"results/{tid}/{jid}.json"
    storage.put_bytes(result_key, json.dumps(out, separators=(",", ":")).encode(), "application/json", bucket)
    node.complete(jid, result_key, MODEL_VERSION, res.stats.ms)
    return result_key


CLAIM_SQL = """
update ai_jobs set status = 'running', locked_at = now(), attempts = attempts + 1, stage = 'claimed by custom AI'
where id = (
  select id from ai_jobs
  where (status = 'queued' or (status = 'running' and locked_at < now() - make_interval(mins => %(stale)s)))
    and attempts < max_attempts
    and (%(all)s or input->>'engine' = 'custom')
  order by created_at
  for update skip locked
  limit 1)
returning id, company_id, takeoff_id, kind, input, attempts, max_attempts
"""


def claim(conn: Any, s: Settings) -> Optional[dict]:
    with conn.transaction():
        cur = conn.execute("select set_config('app.system', 'on', true)")
        cur = conn.execute(CLAIM_SQL, {"stale": s.stale_minutes, "all": s.claim == "all"})
        row = cur.fetchone()
        if not row:
            return None
        cols = [d.name for d in cur.description]
        return dict(zip(cols, row))


def run_forever(s: Settings) -> None:
    import psycopg

    if not s.database_url:
        raise SystemExit("DATABASE_URL is not set")
    if not s.internal_secret:
        log.warning("AI_INTERNAL_SECRET is not set: Node will reject this worker's reports")
    storage = make_storage(s)
    node = NodeClient(s.node_internal_url, s.internal_secret)
    stop = [False]
    signal.signal(signal.SIGTERM, lambda *_: stop.__setitem__(0, True))
    signal.signal(signal.SIGINT, lambda *_: stop.__setitem__(0, True))
    log.info("custom AI worker %s claiming %s jobs", MODEL_VERSION, s.claim)
    labeled: set[str] = set()
    next_labels = [0.0]

    def maybe_label(conn: Any) -> None:
        if s.label_minutes <= 0 or time.time() < next_labels[0]:
            return
        next_labels[0] = time.time() + 60 * s.label_minutes
        try:
            collect_labels(conn, storage, labeled)
        except Exception:  # noqa: BLE001 - labels are a side job; never stop taking jobs over them
            log.exception("collecting training labels failed")

    while not stop[0]:
        try:
            with psycopg.connect(s.database_url, autocommit=True) as conn:
                conn.execute("listen ai_jobs")
                while not stop[0]:
                    job = claim(conn, s)
                    if job is None:
                        maybe_label(conn)
                        # Sleep until Node announces a job (pg_notify in the ai_jobs trigger) or the poll timer runs out.
                        for _ in conn.notifies(timeout=s.poll_seconds, stop_after=1):
                            pass
                        continue
                    jid = str(job["id"])
                    log.info("job %s (%s) attempt %s", jid, job["kind"], job["attempts"])
                    try:
                        process(job, storage, node)
                    except JobError as e:
                        log.warning("job %s failed: %s", jid, e.message)
                        node.fail(jid, e.code, e.message, e.stage, e.retryable)
                    except Exception as e:  # noqa: BLE001 - report anything unexpected, keep the worker alive
                        log.exception("job %s crashed", jid)
                        node.fail(jid, "ENGINE_ERROR", f"{type(e).__name__}: {e}", "analyze", True)
        except Exception:  # noqa: BLE001 - database went away: wait and reconnect
            log.exception("database connection lost; retrying in 5 s")
            time.sleep(5)


def main() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    run_forever(Settings.from_env())


if __name__ == "__main__":
    main()
