"""Pytest configuration shared by the backend test suite."""

from __future__ import annotations

import pytest
from homeassistant.util import dt as dt_util

from _fakes import freeze_now  # noqa: F401  (shared fixture)


@pytest.fixture(autouse=True)
def _default_time_zone():
    """Pin ``dt_util.DEFAULT_TIME_ZONE`` to Europe/Prague for each test.

    Several modules assert on local-time slot ids (e.g. ``+01:00``) produced via
    ``dt_util.as_local``; HA's default zone is UTC unless configured.
    """
    previous = dt_util.DEFAULT_TIME_ZONE
    dt_util.set_default_time_zone(dt_util.get_time_zone("Europe/Prague"))
    try:
        yield
    finally:
        dt_util.set_default_time_zone(previous)
