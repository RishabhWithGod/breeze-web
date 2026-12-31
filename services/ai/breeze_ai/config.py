from __future__ import annotations

import os
from dataclasses import dataclass


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


@dataclass(frozen=True)
class Settings:
    database_url: str
    storage_backend: str  # "s3" or "local"
    s3_endpoint: str
    s3_bucket: str
    s3_access_key: str
    s3_secret_key: str
    s3_region: str
    local_storage_dir: str
    node_internal_url: str
    internal_secret: str
    ai_provider: str
    ai_job_cap_usd: float
    plan_look: bool
    match_dpi: int
    render_dpi: int
    match_threshold: float
    poll_seconds: float
    max_attempts: int

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            database_url=_env("DATABASE_URL"),
            storage_backend=_env("STORAGE_BACKEND", "s3"),
            s3_endpoint=_env("S3_ENDPOINT"),
            s3_bucket=_env("S3_BUCKET", "breeze"),
            s3_access_key=_env("S3_ACCESS_KEY"),
            s3_secret_key=_env("S3_SECRET_KEY"),
            s3_region=_env("S3_REGION", "us-east-1"),
            local_storage_dir=_env("LOCAL_STORAGE_DIR", "./.storage"),
            node_internal_url=_env("NODE_INTERNAL_URL").rstrip("/"),
            internal_secret=_env("AI_INTERNAL_SECRET"),
            ai_provider=_env("AI_PROVIDER"),
            ai_job_cap_usd=float(_env("AI_JOB_CAP_USD", "50")),
            plan_look=_env("PLAN_LOOK", "on").lower() not in ("0", "off", "false", "no"),
            match_dpi=int(_env("MATCH_DPI", "120")),
            render_dpi=int(_env("RENDER_DPI", "150")),
            match_threshold=float(_env("MATCH_THRESHOLD", "0.78")),
            poll_seconds=float(_env("POLL_SECONDS", "2")),
            max_attempts=int(_env("MAX_ATTEMPTS", "3")),
        )
