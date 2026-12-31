"""Scores the AI on drawings already uploaded to this server, without the web app or the estimator.

Runs inside the ai-worker container (deploy/staging/update.sh "bench ..." from GitHub Actions):

  python -m breeze_ai.bench list              recent AI takeoffs: drawing fingerprint, pages, totals by kind, the AI use
  python -m breeze_ai.bench show <job id>     every line of a stored result
  python -m breeze_ai.bench rerun <fingerprint>  run the current code (with the AI) on that drawing again and print it
  python -m breeze_ai.bench file <fingerprint>   the same, on a PDF read from stdin (a test drawing not uploaded in the app)

Nothing is written to the database, to Node, or to the stored results: a rerun keeps its pictures in a temp folder.
Drawings are named by the first 12 characters of the PDF's SHA-256, never by file name or company.
"""
from __future__ import annotations

import hashlib
import json
import logging
import sys
import tempfile
from collections import Counter

import psycopg
from psycopg.rows import dict_row

from .config import Settings
from .llm import make_llm
from .pipeline import analyze
from .storage import LocalStorage, make_storage


JOBS = """
SELECT id::text, takeoff_id::text, kind, input, status, result_key, created_at
FROM ai_jobs WHERE kind = 'analyze' ORDER BY created_at DESC LIMIT %(n)s
"""


def _cost(stats: dict) -> str:
    i, o = stats.get("llmInputTokens") or 0, stats.get("llmOutputTokens") or 0
    if not i and not o:
        return f"{stats.get('llmCalls', 0)} AI calls"
    return f"{stats.get('llmCalls', 0)} AI calls, {i:,} in / {o:,} out tokens"


def _lines(res: dict) -> None:
    sheet = {s.get("page"): s.get("sheetNumber") or f"p{s.get('page')}" for s in res.get("sheets", [])}
    for l in sorted(res.get("lines", []), key=lambda l: (l.get("kind", ""), l.get("name", ""))):
        its = [i for i in res.get("items", []) if i.get("symbolId") == l.get("symbolId") and not i.get("excluded")]
        agree = Counter(i.get("tags", {}).get("agreement", "-") for i in its)
        # kept items per sheet (an answer key often covers one sheet, not the whole set)
        per = Counter(i.get("page") for i in its if (i.get("confidence") or 0) >= 0.3)
        flag = "  flagged" if (l.get("confidence") or 0) < 0.9 else ""
        print(f"{l.get('aiQty', 0):>5}  {l.get('kind', ''):<11} {l.get('confidence', 0):.2f}  {l.get('name', '')[:70]}"
              f"  [{' '.join(f'{k}:{v}' for k, v in sorted(agree.items()))}]{flag}"
              f"  {' '.join(f'{sheet.get(p, p)}:{n}' for p, n in sorted(per.items(), key=lambda x: x[0] or 0))}")
    for w in res.get("warnings", []):
        print(f"  ! {w.get('code')}")
    st = res.get("stats", {})
    lines = [l for l in res.get("lines", []) if l.get("aiQty")]
    flagged = sum(1 for l in lines if (l.get("confidence") or 0) < 0.9)
    print(f"  {len(lines)} lines, {flagged} flagged for review ({100 * flagged / max(len(lines), 1):.0f}%), "
          f"{st.get('pages', '?')} pages, {st.get('ms', 0) / 1000:.0f} s, {_cost(st)}")


class Bench:
    def __init__(self, s: Settings):
        self.s = s
        self._conn = None

    @property
    def conn(self):
        if self._conn is None:  # "file" needs no database
            self._conn = psycopg.connect(self.s.database_url, autocommit=True, row_factory=dict_row)
        return self._conn

    def jobs(self, n: int = 60) -> list[dict]:
        with self.conn.cursor() as cur:
            cur.execute(JOBS, {"n": n})
            rows = cur.fetchall()
        for r in rows:
            r["input"] = r["input"] if isinstance(r["input"], dict) else json.loads(r["input"] or "{}")
        return rows

    def _storage(self, inp: dict):
        return make_storage(self.s, inp.get("bucket") or None)

    def _pdf(self, job: dict) -> bytes | None:
        try:
            return self._storage(job["input"]).get_bytes(job["input"]["pdfKey"])
        except Exception:
            return None

    def _result(self, job: dict) -> dict | None:
        if not job.get("result_key"):
            return None
        try:
            return json.loads(self._storage(job["input"]).get_bytes(job["result_key"]))
        except Exception:
            return None

    def list(self) -> None:
        for j in self.jobs():
            pdf = self._pdf(j)
            fp = hashlib.sha256(pdf).hexdigest()[:12] if pdf else "no-file"
            res = self._result(j) or {}
            kinds = Counter()
            for l in res.get("lines", []):
                kinds[l.get("kind", "?")] += l.get("aiQty", 0)
            engine = j["input"].get("engine") or "prebuilt"
            print(f"{j['created_at']:%Y-%m-%d %H:%M}  job {j['id']}  {engine:<8} {j['status']:<8} drawing {fp}  "
                  f"{res.get('stats', {}).get('pages', '?')} p  {res.get('modelVersion', '')}")
            if res:
                print("    " + ", ".join(f"{k} {v}" for k, v in sorted(kinds.items())) + f"  |  {_cost(res.get('stats', {}))}")

    def show(self, job_id: str) -> None:
        j = next((j for j in self.jobs(500) if j["id"] == job_id), None)
        res = j and self._result(j)
        if not res:
            raise SystemExit(f"no stored result for job {job_id}")
        _lines(res)

    def rerun(self, fp: str) -> None:
        for j in self.jobs(500):
            pdf = self._pdf(j)
            if pdf and hashlib.sha256(pdf).hexdigest().startswith(fp):
                break
        else:
            raise SystemExit(f"no uploaded drawing with fingerprint {fp}")
        self.run(pdf, fp)

    def run(self, pdf: bytes, fp: str) -> None:
        if not hashlib.sha256(pdf).hexdigest().startswith(fp):
            raise SystemExit(f"the drawing read does not match fingerprint {fp}")
        llm = make_llm(self.s.ai_provider, self.s.ai_job_cap_usd)
        if not llm:
            raise SystemExit("AI_PROVIDER is not set on this server")
        with tempfile.TemporaryDirectory() as tmp:
            res = analyze(pdf, "bench", "bench", LocalStorage(tmp), llm, match_dpi=self.s.match_dpi,
                          threshold=self.s.match_threshold, render_dpi=self.s.render_dpi, look=self.s.plan_look)
        print(f"drawing {fp}, current code")
        _lines(json.loads(res.model_dump_json()))


def main() -> None:
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    args = sys.argv[1:]
    b = Bench(Settings.from_env())
    if not args or args[0] == "list":
        b.list()
    elif args[0] == "show" and len(args) == 2:
        b.show(args[1])
    elif args[0] == "rerun" and len(args) == 2:
        b.rerun(args[1])
    elif args[0] == "file" and len(args) == 2:
        b.run(sys.stdin.buffer.read(), args[1])
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
