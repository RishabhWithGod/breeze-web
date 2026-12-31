"""The per-job AI cost cap: each job counts its own spend, and at the cap requests stop without failing the job."""
import pytest

from breeze_ai.llm import AIProvider, CostCapReached, LlmError, NotProvided, ProviderUnavailable, make_llm


class Paid(AIProvider):
    """A provider whose every request costs $4."""

    def __init__(self, cap_usd=0.0):
        super().__init__(cap_usd)
        self.sent = 0

    def ask(self):
        self.begin_request()
        self.sent += 1
        self.record_usage(1_000_000, 0, 4.0)


def test_requests_stop_at_the_cap_and_count_as_a_failed_request():
    job = Paid(10.0).for_job()
    for _ in range(3):
        job.ask()  # $4, $8, $12
    with pytest.raises(LlmError) as e:
        job.ask()
    assert isinstance(e.value, CostCapReached)
    assert job.capped and job.calls == 3 and job.sent == 3


def test_each_job_has_its_own_budget():
    shared = Paid(5.0)
    a = shared.for_job()
    a.ask()
    a.ask()
    with pytest.raises(CostCapReached):
        a.ask()
    b = shared.for_job()
    b.ask()  # a's spend does not count against b
    assert not b.capped and b.calls == 1


def test_no_cap_when_zero():
    job = Paid(0).for_job()
    for _ in range(10):
        job.ask()
    assert not job.capped


def test_an_unavailable_account_stops_further_requests_for_the_job():
    job = Paid(0).for_job()
    job.mark_unavailable("credit")
    for _ in range(3):
        with pytest.raises(ProviderUnavailable):
            job.ask()
    assert job.sent == 0
    assert not Paid(0).for_job().unavailable


def test_methods_left_out_fall_back():
    with pytest.raises(NotProvided):
        AIProvider().read_panel_schedules("")
    assert issubclass(NotProvided, LlmError)


def test_provider_is_loaded_from_the_setting():
    assert make_llm("") is None
    p = make_llm(f"{__name__}:Paid", 7.0)
    assert isinstance(p, Paid) and p.cap_usd == 7.0
