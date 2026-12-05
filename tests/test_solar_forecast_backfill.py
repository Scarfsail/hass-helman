import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from _fakes import FakeHass, in_memory_stores

from custom_components.helman import solar_forecast_backfill as mod  # noqa: E402

SOURCE = "sensor.solar_source"
TARGET = "sensor.helman_solar_forecast_current"
STORAGE_KEY = "helman.solar_forecast_backfill"
#: How far back one chunk of the walk reads.
CHUNK = timedelta(days=7)


def _utc(local_iso: str) -> datetime:
    return datetime.fromisoformat(local_iso).astimezone(timezone.utc)


def _publication(published_local: str, curve: dict[str, float], *, changed=None):
    """A recorded state carrying the whole day's curve as it stood then.

    ``last_changed`` defaults to an *earlier* instant than ``last_updated``,
    which is what Home Assistant records for an attribute-only update -- the
    republished curve under an unchanged day total. Reading the earlier stamp
    would date a revision before it was published.
    """
    updated = datetime.fromisoformat(published_local)
    return SimpleNamespace(
        state="55.3",
        attributes={"wh_period_15m": dict(curve)},
        last_updated=updated,
        last_changed=changed if changed is not None else updated - timedelta(hours=6),
    )


class _SourceHistory:
    """The recorder's states of the source, read the way the back-fill reads them.

    A chunk sees the states recorded before its end; one with none ends the
    walk. ``fail_on`` names a read (1-based) that is cancelled instead.
    """

    def __init__(self, states, *, fail_on: int | None = None) -> None:
        self.states = states
        self.fail_on = fail_on
        self.reads: list[tuple[datetime, datetime]] = []

    def __call__(self, hass, start, end, entity_ids, **kwargs):
        self.reads.append((start, end))
        if len(self.reads) == self.fail_on:
            raise asyncio.CancelledError()
        return {
            SOURCE: [
                state
                for state in self.states
                if (getattr(state, "last_updated", None) or state.last_changed) < end
            ]
        }


async def _executor_job(func, *args):
    return func(*args)


async def _backfill(history: _SourceHistory, *, cursor: datetime, documents: dict) -> Mock:
    """Walk ``history`` back from ``cursor``; returns the recorder's import call."""
    imported = Mock()
    with in_memory_stores(documents), patch(
        "custom_components.helman.statistics_backfill.first_compiled_hour",
        AsyncMock(return_value=cursor),
    ), patch(
        "custom_components.helman.statistics_backfill.span_mod.async_forget_imported_statistics",
        AsyncMock(),
    ), patch.object(
        mod, "get_instance", lambda hass: SimpleNamespace(async_add_executor_job=_executor_job)
    ), patch.object(mod, "get_significant_states", history), patch.object(
        mod, "async_import_statistics", imported
    ), patch.object(asyncio, "sleep", AsyncMock()):
        await mod.async_backfill_solar_forecast_statistics(FakeHass(), source_entity_id=SOURCE)
    return imported


def _rows(states, *, cursor: str) -> list[dict]:
    """The hourly rows the back-fill imports from ``states``, walking back from local ``cursor``."""
    imported = asyncio.run(_backfill(_SourceHistory(states), cursor=_utc(cursor), documents={}))
    return [row for call in imported.call_args_list for row in call.args[2]]


class PublicationSelectionTests(unittest.TestCase):
    """The rule that makes a back-filled row the measurement, not a copy of it."""

    def test_a_slot_takes_the_last_publication_that_predates_it(self):
        # The 2026-08-27 numbers from #178: the same 11:00 slot read four ways.
        states = [
            _publication("2026-08-27T00:00:00+02:00", {"2026-08-27T11:00:00+02:00": 1244.25}),
            _publication("2026-08-27T07:47:00+02:00", {"2026-08-27T11:00:00+02:00": 1091.25}),
            _publication("2026-08-27T10:02:00+02:00", {"2026-08-27T11:00:00+02:00": 1301.0}),
            _publication("2026-08-27T13:32:00+02:00", {"2026-08-27T11:00:00+02:00": 1593.0}),
        ]

        rows = _rows(states, cursor="2026-08-27T14:00:00+02:00")

        # 10:02 is the last publication before the slot ran. Reading the entity
        # today would give 1593; the retired trainer took 1244. Neither is what
        # was knowable at 11:00.
        self.assertEqual([(row["start"], row["mean"]) for row in rows], [(_utc("2026-08-27T11:00:00+02:00"), 1301.0)])

    def test_a_slot_no_publication_covers_is_omitted(self):
        """The source had not published that day yet, so nothing was believed."""
        states = [
            _publication(
                "2026-08-26T21:00:00+02:00", {"2026-08-26T23:00:00+02:00": 0.0}
            )
        ]

        rows = _rows(states, cursor="2026-08-27T06:00:00+02:00")

        # Only the slot the 21:00 publication covers; the 27th has none.
        self.assertEqual([row["start"] for row in rows], [_utc("2026-08-26T23:00:00+02:00")])

    def test_a_publication_is_dated_by_last_updated(self):
        """An attribute-only republication leaves ``last_changed`` behind.

        The curve moves while the headline state -- a rounded day total --
        does not, so ``last_changed`` still points hours earlier. Dating the
        publication by it would let a curve published *after* a slot win the
        "last publication before this slot" test.
        """
        states = [
            _publication("2026-08-27T13:32:00+02:00", {"2026-08-27T11:00:00+02:00": 1593.0}),
        ]

        self.assertEqual(_rows(states, cursor="2026-08-27T14:00:00+02:00"), [])

    def test_states_without_a_usable_curve_are_skipped(self):
        early = datetime.fromisoformat("2026-08-27T05:00:00+02:00")
        states = [
            SimpleNamespace(attributes=None, last_changed=early),
            SimpleNamespace(attributes={}, last_changed=early),
            SimpleNamespace(
                attributes={"wh_period_15m": {"not-a-timestamp": 1.0}},
                last_changed=early,
            ),
            _publication("2026-08-27T07:47:00+02:00", {"2026-08-27T11:00:00+02:00": 900.0}),
        ]

        rows = _rows(states, cursor="2026-08-27T14:00:00+02:00")

        self.assertEqual([row["mean"] for row in rows], [900.0])


class HourlyRowTests(unittest.TestCase):
    @staticmethod
    def _curve(**wh_by_local_time: float) -> list:
        """One publication at 10:00 of the given ``HH_MM`` slots of 2026-08-27."""
        return [
            _publication(
                "2026-08-27T10:00:00+02:00",
                {f"2026-08-27T{key.replace('_', ':')[1:]}:00+02:00": wh for key, wh in wh_by_local_time.items()},
            )
        ]

    def test_an_hour_of_slots_becomes_one_time_weighted_row(self):
        start = _utc("2026-08-27T11:00:00+02:00")
        states = self._curve(t11_00=1000.0, t11_15=2000.0, t11_30=3000.0, t11_45=4000.0)

        rows = _rows(states, cursor="2026-08-27T12:00:00+02:00")

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["start"], start)
        # Four equal quarters, so the weighted mean is the plain mean.
        self.assertEqual(rows[0]["mean"], 2500.0)
        self.assertEqual(rows[0]["min"], 1000.0)
        self.assertEqual(rows[0]["max"], 4000.0)

    def test_an_hour_holding_only_its_last_slot_reports_that_slot(self):
        """Not a quarter of it -- the recorder shortens the period instead."""
        rows = _rows(self._curve(t11_45=4000.0), cursor="2026-08-27T12:00:00+02:00")

        self.assertEqual([row["mean"] for row in rows], [4000.0])

    def test_an_hour_with_no_slots_is_omitted(self):
        """A hole in the source's history stays a hole rather than being filled."""
        rows = _rows(self._curve(t11_00=1000.0, t13_00=4000.0), cursor="2026-08-27T14:00:00+02:00")

        self.assertEqual(
            [row["start"] for row in rows],
            [_utc("2026-08-27T11:00:00+02:00"), _utc("2026-08-27T13:00:00+02:00")],
        )


class MetadataTests(unittest.TestCase):
    def test_metadata_names_the_recorder_and_the_energy_unit_class(self):
        states = [_publication("2026-08-27T10:00:00+02:00", {"2026-08-27T11:00:00+02:00": 900.0})]
        imported = asyncio.run(
            _backfill(_SourceHistory(states), cursor=_utc("2026-08-27T12:00:00+02:00"), documents={})
        )
        meta = imported.call_args.args[1]

        # An entity-id-shaped series belongs to the recorder's own table, and
        # async_import_statistics rejects any other source.
        self.assertEqual(meta["source"], "recorder")
        self.assertEqual(meta["statistic_id"], TARGET)
        self.assertEqual(meta["unit_of_measurement"], "Wh")
        # Stated rather than inferred: the target entity carries no device
        # class, so nothing would derive this for the imported rows.
        self.assertEqual(meta["unit_class"], "energy")
        self.assertIs(meta["has_sum"], False)


class TestSolarForecastBackfillWalk(unittest.IsolatedAsyncioTestCase):
    async def test_cancel_mid_walk_resumes_from_stored_cursor(self):
        documents: dict = {}
        start_cursor = datetime(2026, 5, 20, 10, 0, tzinfo=timezone.utc)
        # A curve in the first chunk; the second read is cancelled.
        states = [_publication("2026-05-19T00:00:00+02:00", {"2026-05-19T12:00:00+02:00": 100.0})]

        with self.assertRaises(asyncio.CancelledError):
            await _backfill(_SourceHistory(states, fail_on=2), cursor=start_cursor, documents=documents)

        stored_doc = documents[STORAGE_KEY]
        self.assertFalse(stored_doc["done"])
        recorded_cursor = datetime.fromisoformat(stored_doc["oldest_hour"])
        self.assertEqual(recorded_cursor, start_cursor - CHUNK)

        # Resumed, the walk reads on from the stored cursor; nothing older is
        # recorded, so it ends there.
        history = _SourceHistory(states)
        await _backfill(history, cursor=start_cursor, documents=documents)

        self.assertEqual(history.reads[0][1], recorded_cursor)
        # Done is latched: history is exhausted, and a curve was found.
        self.assertTrue(documents[STORAGE_KEY]["done"])


if __name__ == "__main__":
    unittest.main()
