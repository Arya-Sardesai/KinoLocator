from __future__ import annotations

from pathlib import Path

import pytest

from kinolocator.fetch import ReplaySession

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture
def fixture_dir():
    return FIXTURES


@pytest.fixture
def replay():
    """replay("cinematheque") -> ReplaySession over tests/fixtures/cinematheque/."""
    return lambda venue_id: ReplaySession(FIXTURES / venue_id)


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    """Tests must never touch the network: they run against recorded fixtures."""

    def refuse(*args, **kwargs):
        raise AssertionError("tests must not make real HTTP requests")

    monkeypatch.setattr("requests.Session.request", refuse)


@pytest.fixture(autouse=True)
def _no_job_summary(monkeypatch):
    """In CI, GITHUB_STEP_SUMMARY points at the real run's summary page: a test
    that runs the CLI must not write its fake venues there. Tests that check
    the summary set their own path."""
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
