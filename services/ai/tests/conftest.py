import pytest

from tests.make_fixture import build


@pytest.fixture(scope="session")
def plan_pdf() -> bytes:
    return build()
