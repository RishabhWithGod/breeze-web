"""Per-job OpenAI token/cost instrumentation.

Stages attach usage to a thread-local collector so extractors and embedders can
record without threading a context object through every call site. Summaries are
stored on ``ElectricalExtractionJob.token_usage`` and exposed only via the
dedicated token-usage API — never inside the extraction result JSON.
"""

from __future__ import annotations

import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Iterator

# Approximate list prices USD / 1M tokens (gpt-5.4 class vision chat + embeddings).
# Used only for operator estimates; not billed figures.
_CHAT_INPUT_PER_M = 2.50
_CHAT_OUTPUT_PER_M = 15.00
_CHAT_CACHED_INPUT_PER_M = 1.25
_EMBED_PER_M = 0.13

_local = threading.local()


@dataclass
class UsageEvent:
    stage: str
    model: str
    kind: str  # chat | embedding
    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    api_calls: int = 1
    duration_ms: float = 0.0
    page: int | None = None
    cache_hit: bool = False
    necessary: bool = True
    note: str | None = None

    def estimated_cost_usd(self) -> float:
        if self.kind == "embedding":
            return (self.input_tokens / 1_000_000.0) * _EMBED_PER_M
        cached = self.cached_input_tokens
        uncached = max(0, self.input_tokens - cached)
        return (
            (uncached / 1_000_000.0) * _CHAT_INPUT_PER_M
            + (cached / 1_000_000.0) * _CHAT_CACHED_INPUT_PER_M
            + (self.output_tokens / 1_000_000.0) * _CHAT_OUTPUT_PER_M
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "stage": self.stage,
            "model": self.model,
            "kind": self.kind,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cached_input_tokens": self.cached_input_tokens,
            "api_calls": self.api_calls,
            "duration_ms": round(self.duration_ms, 1),
            "page": self.page,
            "cache_hit": self.cache_hit,
            "necessary": self.necessary,
            "estimated_cost_usd": round(self.estimated_cost_usd(), 6),
            "note": self.note,
        }


@dataclass
class UsageCollector:
    job_id: str
    events: list[UsageEvent] = field(default_factory=list)

    def record(self, event: UsageEvent) -> None:
        self.events.append(event)

    def summary(self) -> dict[str, Any]:
        by_stage: dict[str, dict[str, Any]] = {}
        total_in = total_out = total_cached = total_calls = 0
        total_cost = 0.0
        for event in self.events:
            total_in += event.input_tokens
            total_out += event.output_tokens
            total_cached += event.cached_input_tokens
            total_calls += event.api_calls
            total_cost += event.estimated_cost_usd()
            bucket = by_stage.setdefault(
                event.stage,
                {
                    "stage": event.stage,
                    "api_calls": 0,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cached_input_tokens": 0,
                    "estimated_cost_usd": 0.0,
                },
            )
            bucket["api_calls"] += event.api_calls
            bucket["input_tokens"] += event.input_tokens
            bucket["output_tokens"] += event.output_tokens
            bucket["cached_input_tokens"] += event.cached_input_tokens
            bucket["estimated_cost_usd"] = round(bucket["estimated_cost_usd"] + event.estimated_cost_usd(), 6)
        return {
            "job_id": self.job_id,
            "api_calls": total_calls,
            "input_tokens": total_in,
            "output_tokens": total_out,
            "cached_input_tokens": total_cached,
            "estimated_cost_usd": round(total_cost, 6),
            "by_stage": sorted(by_stage.values(), key=lambda item: item["estimated_cost_usd"], reverse=True),
            "events": [event.as_dict() for event in self.events],
        }


def get_collector() -> UsageCollector | None:
    return getattr(_local, "collector", None)


@contextmanager
def track_job_usage(job_id: str) -> Iterator[UsageCollector]:
    previous = getattr(_local, "collector", None)
    collector = UsageCollector(job_id=job_id)
    _local.collector = collector
    try:
        yield collector
    finally:
        _local.collector = previous


def record_chat_usage(
    *,
    stage: str,
    model: str,
    response: Any = None,
    duration_ms: float = 0.0,
    page: int | None = None,
    necessary: bool = True,
    note: str | None = None,
) -> None:
    collector = get_collector()
    if collector is None:
        return
    usage = getattr(response, "usage", None) if response is not None else None
    input_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
    output_tokens = int(getattr(usage, "completion_tokens", 0) or 0)
    cached = 0
    details = getattr(usage, "prompt_tokens_details", None)
    if details is not None:
        cached = int(getattr(details, "cached_tokens", 0) or 0)
    collector.record(
        UsageEvent(
            stage=stage,
            model=model,
            kind="chat",
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cached_input_tokens=cached,
            duration_ms=duration_ms,
            page=page,
            necessary=necessary,
            note=note,
        )
    )


def record_embedding_usage(
    *,
    stage: str,
    model: str,
    input_tokens: int = 0,
    api_calls: int = 1,
    duration_ms: float = 0.0,
    cache_hit: bool = False,
    note: str | None = None,
) -> None:
    collector = get_collector()
    if collector is None:
        return
    collector.record(
        UsageEvent(
            stage=stage,
            model=model,
            kind="embedding",
            input_tokens=input_tokens,
            api_calls=api_calls,
            duration_ms=duration_ms,
            cache_hit=cache_hit,
            necessary=not cache_hit,
            note=note,
        )
    )


def timed_ms(started: float) -> float:
    return (time.perf_counter() - started) * 1000.0
