"""Reports job progress and results to the Node API's internal endpoints."""
from __future__ import annotations

import json
import logging
import time

import httpx

from .signing import HEADER, sign

log = logging.getLogger(__name__)


class NodeClient:
    def __init__(self, base_url: str, secret: str, timeout: float = 10.0):
        self.base_url = base_url
        self.secret = secret
        self.http = httpx.Client(timeout=timeout)

    def _post(self, path: str, payload: dict) -> None:
        if not self.base_url:
            log.info("node (not configured) %s %s", path, payload)
            return
        body = json.dumps(payload, separators=(",", ":")).encode()
        headers = {"Content-Type": "application/json", HEADER: sign(body, self.secret)}
        for attempt in range(3):
            try:
                r = self.http.post(f"{self.base_url}{path}", content=body, headers=headers)
                if r.status_code < 500:
                    if r.status_code >= 400:
                        log.warning("node %s -> %s %s", path, r.status_code, r.text[:200])
                    return
            except httpx.HTTPError as e:
                log.warning("node %s failed: %s", path, e)
            time.sleep(2 ** attempt)

    def progress(self, job_id: str, stage: str, progress: int) -> None:
        self._post(f"/internal/ai-jobs/{job_id}/progress", {"stage": stage, "progress": progress})

    def complete(self, job_id: str, result_key: str, model_version: str, ms: int) -> None:
        self._post(f"/internal/ai-jobs/{job_id}/complete", {"resultKey": result_key, "modelVersion": model_version, "ms": ms})

    def fail(self, job_id: str, code: str, message: str, stage: str, retryable: bool) -> None:
        self._post(f"/internal/ai-jobs/{job_id}/fail", {"code": code, "message": message, "stage": stage, "retryable": retryable})
