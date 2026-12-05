from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
import pytest
from _fakes import FakeHass, write_stored_document
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo



PRAGUE = ZoneInfo("Europe/Prague")
_NOW = datetime(2026, 7, 10, 12, 0, tzinfo=PRAGUE)


from custom_components.helman.automation import day_context_store
DayContextStore = day_context_store.DayContextStore
STORAGE_KEY = "helman.day_context"


@pytest.fixture(autouse=True)
def _now(monkeypatch):
    from homeassistant.util import dt as dt_util
    monkeypatch.setattr(dt_util, "now", lambda: _NOW)


TODAY = date(2026, 7, 10)
TOMORROW = TODAY + timedelta(days=1)
YESTERDAY = TODAY - timedelta(days=1)
CHARGE_HOLD = "charge-hold"
FILTRATION = "pool-filtration"
OPTIMIZER_IDS = (CHARGE_HOLD, FILTRATION)


def _run(coro) -> None:
    asyncio.run(coro)


class DayContextStoreTests(unittest.TestCase):
    """A real ``Store`` over a temporary config directory."""

    def setUp(self) -> None:
        config_dir = tempfile.TemporaryDirectory()
        self.addCleanup(config_dir.cleanup)
        self.hass = FakeHass(config_dir=config_dir.name)

    def test_bands_round_trip_per_day_and_optimizer(self) -> None:
        """Two optimizers hold their own band for the same calendar day.

        That is the whole reason the key grew an optimizer id (#264): the
        classification is computed over each optimizer's own house view, so a
        single band per date could not represent the run.
        """

        async def scenario() -> None:
            store = DayContextStore(hass=self.hass)
            self.assertEqual(await store.async_load(), {})
            await store.async_save_and_prune(
                emitted={
                    (TODAY, CHARGE_HOLD): "deficit",
                    (TODAY, FILTRATION): "tight",
                    (TOMORROW, CHARGE_HOLD): "surplus",
                },
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )

            reloaded = DayContextStore(hass=self.hass)
            self.assertEqual(
                await reloaded.async_load(),
                {
                    (TODAY, CHARGE_HOLD): "deficit",
                    (TODAY, FILTRATION): "tight",
                    (TOMORROW, CHARGE_HOLD): "surplus",
                },
            )

        _run(scenario())

    def test_band_of_an_optimizer_that_did_not_run_is_kept(self) -> None:
        async def scenario() -> None:
            store = DayContextStore(hass=self.hass)
            await store.async_load()
            await store.async_save_and_prune(
                emitted={
                    (TODAY, CHARGE_HOLD): "deficit",
                    (TODAY, FILTRATION): "tight",
                },
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )
            # A run in which filtration was skipped must not cost it its damping.
            await store.async_save_and_prune(
                emitted={(TODAY, CHARGE_HOLD): "tight"},
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )

            reloaded = DayContextStore(hass=self.hass)
            self.assertEqual(
                await reloaded.async_load(),
                {
                    (TODAY, CHARGE_HOLD): "tight",
                    (TODAY, FILTRATION): "tight",
                },
            )

        _run(scenario())

    def test_past_days_are_pruned(self) -> None:
        async def scenario() -> None:
            store = DayContextStore(hass=self.hass)
            await store.async_load()
            await store.async_save_and_prune(
                emitted={(YESTERDAY, CHARGE_HOLD): "surplus"},
                today=YESTERDAY,
                optimizer_ids=OPTIMIZER_IDS,
            )
            await store.async_save_and_prune(
                emitted={(TODAY, CHARGE_HOLD): "tight"},
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )

            reloaded = DayContextStore(hass=self.hass)
            self.assertEqual(
                await reloaded.async_load(),
                {(TODAY, CHARGE_HOLD): "tight"},
            )

        _run(scenario())

    def test_records_of_removed_optimizers_are_pruned(self) -> None:
        async def scenario() -> None:
            store = DayContextStore(hass=self.hass)
            await store.async_load()
            await store.async_save_and_prune(
                emitted={
                    (TODAY, CHARGE_HOLD): "deficit",
                    (TODAY, FILTRATION): "tight",
                },
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )
            # Filtration removed from the config: its band can never be read
            # back, so it does not linger.
            await store.async_save_and_prune(
                emitted={(TODAY, CHARGE_HOLD): "deficit"},
                today=TODAY,
                optimizer_ids=(CHARGE_HOLD,),
            )

            reloaded = DayContextStore(hass=self.hass)
            self.assertEqual(
                await reloaded.async_load(),
                {(TODAY, CHARGE_HOLD): "deficit"},
            )

        _run(scenario())

    def test_unchanged_bands_are_not_rewritten(self) -> None:
        async def scenario() -> None:
            store = DayContextStore(hass=self.hass)
            await store.async_load()
            await store.async_save_and_prune(
                emitted={(TODAY, CHARGE_HOLD): "tight"},
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )
            # Gone from disk: a rewrite would put it back.
            os.remove(self.hass.config.path(".storage", STORAGE_KEY))
            await store.async_save_and_prune(
                emitted={(TODAY, CHARGE_HOLD): "tight"},
                today=TODAY,
                optimizer_ids=OPTIMIZER_IDS,
            )
            self.assertFalse(os.path.exists(self.hass.config.path(".storage", STORAGE_KEY)))

        _run(scenario())

    def test_v1_freeze_records_are_discarded(self) -> None:
        """Upgrading from the freeze store costs one damping cycle, not an error.

        v1 records were keyed by date alone and carry no optimizer, so there is
        nothing to migrate them onto.
        """

        async def scenario() -> None:
            write_stored_document(
                self.hass,
                STORAGE_KEY,
                {
                    "records": {
                        TODAY.isoformat(): {
                            "classification": "surplus",
                            "frozenAt": "2026-07-09T13:15:01+02:00",
                        }
                    }
                },
                version=1,
            )
            self.assertEqual(await DayContextStore(hass=self.hass).async_load(), {})

        _run(scenario())

    def test_garbage_payload_loads_as_empty(self) -> None:
        async def scenario() -> None:
            write_stored_document(
                self.hass,
                STORAGE_KEY,
                {"records": {"not-a-date": {"x": "tight"}}},
                version=2,
            )
            self.assertEqual(await DayContextStore(hass=self.hass).async_load(), {})

        _run(scenario())


if __name__ == "__main__":
    unittest.main()
