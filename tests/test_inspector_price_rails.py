"""The inspector's two price rails: where each slot's rate comes from.

A rail spans the whole day, but no single source can cover it. Elapsed slots are
recorder history, resolved per slot from Helman's own two price entities by
``query_price_history``. Slots the clock has not reached are the live price
feed's. And the import side has a third source under both of them: the window
config, which prices any minute of any date and is what fills the days that
predate the sensor. These tests pin the joins between the three, because a wrong
join shows up as a gap in the strip or as a slot drawn twice, neither of which
any single source can be blamed for.
"""

from __future__ import annotations

import unittest
from datetime import date, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import pytest
from _fakes import DummyStore as _DummyStore, inspector_recorder, solar_inspector
from _fakes import FakeInspectorLiveSources, FakeRecorder, _bias_service_config

from custom_components.helman.solar_bias_correction.trainer import compute_fingerprint
from custom_components.helman import grid_price_forecast_builder as price_builder
from custom_components.helman import recorder_statistics_span as span_module
from custom_components.helman import today_slot_readers
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_inspector import service as service_mod


@pytest.fixture(autouse=True)
def _fixed_now(monkeypatch):
    from homeassistant.util import dt as dt_util
    monkeypatch.setattr(dt_util, "now", lambda: datetime.fromisoformat("2026-05-11T10:00:00+02:00"))


PRAGUE = ZoneInfo("Europe/Prague")
#: "Now" for every test here: 10:00 local on 2026-05-11.
TODAY = "2026-05-11"
PAST_DAY = "2026-05-10"
FUTURE_DAY = "2026-05-12"
IMPORT_ENTITY = "sensor.helman_grid_import_price"
EXPORT_ENTITY = "sensor.helman_grid_export_price"


def _make_cfg():
    return models.BiasConfig(
        enabled=True,
        min_history_days=2,
        training_time="03:00",
        clamp_min=0.3,
        clamp_max=2.0,
        aggregation_method="ratio_of_sums",
        daily_energy_entity_ids=["sensor.solar_today"],
        total_energy_entity_id="sensor.solar_total",
    )


def _import_config(price: float = 4.0, night_price: float = 2.0):
    """A two-window day tariff: cheap overnight, dearer from 06:00."""
    return price_builder.FixedGridImportPriceConfig(
        unit="CZK/kWh",
        windows=(
            price_builder.FixedGridImportPriceWindow(
                start_minutes=6 * 60, end_minutes=22 * 60, price=price
            ),
            price_builder.FixedGridImportPriceWindow(
                start_minutes=22 * 60, end_minutes=6 * 60, price=night_price
            ),
        ),
    )


def _live_snapshot(day: str, *, import_from: str = "10:00", export_from: str = "10:00"):
    """A live price feed running from a slot to the end of the named day."""

    def _points(start_slot: str, value: float):
        start = _slot_index(start_slot)
        return [
            {
                "timestamp": f"{day}T{_slot_label(index)}:00+02:00",
                "value": value,
            }
            for index in range(start, 96)
        ]

    return {
        "import": {"status": "available", "unit": "CZK/kWh", "points": _points(import_from, 9.0)},
        "export": {"status": "available", "unit": "CZK/kWh", "points": _points(export_from, 1.5)},
    }


def _slot_index(slot: str) -> int:
    hour, minute = slot.split(":")
    return (int(hour) * 60 + int(minute)) // 15


def _slot_label(index: int) -> str:
    minutes = index * 15
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def _rail(slots: list[str], value: float) -> list[dict]:
    return [{"slot": slot, "value": value} for slot in slots]


def _all_slots() -> list[str]:
    return [_slot_label(index) for index in range(96)]


class TestDateScopedBoundarySampler(unittest.IsolatedAsyncioTestCase):
    """What a boundary sample means for a rate, over a caller-named window.

    Driven through the batched reader with a single entity, because that is the
    one read path both rails go through now.
    """

    async def _sample(self, states, *, local_start, local_end):
        recorder = FakeRecorder({EXPORT_ENTITY: states})
        with patch.object(
            today_slot_readers, "get_significant_states", recorder.get_significant_states
        ), patch.object(today_slot_readers, "get_instance", lambda hass: recorder):
            samples = await today_slot_readers.query_slot_boundary_state_values_for_entities(
                object(),
                [EXPORT_ENTITY],
                local_start=local_start,
                local_end=local_end,
                interval_minutes=15,
            )
        return samples.get(EXPORT_ENTITY, {}), recorder.windows

    async def test_carries_the_last_state_forward_across_boundaries(self):
        # A price entity writes only when the price changes, so most boundaries
        # have no state of their own; each takes the last one written before it.
        states = [
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE), state="2.0"
            ),
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 0, 30, tzinfo=PRAGUE), state="4.0"
            ),
        ]
        samples, windows = await self._sample(
            states,
            local_start=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
            local_end=datetime(2026, 5, 10, 1, 0, tzinfo=PRAGUE),
        )

        self.assertEqual(
            {
                boundary.astimezone(PRAGUE).strftime("%H:%M"): sample.value
                for boundary, sample in samples.items()
            },
            {"00:00": 2.0, "00:15": 2.0, "00:30": 4.0, "00:45": 4.0},
        )
        # And each sample says which it is: the slot a write landed in is
        # observed, the ones living off a carry are not. Nothing here judges the
        # carry -- that is ``query_price_history``'s job -- but the sampler is
        # the only place that still knows.
        #
        # 00:00 is a carry despite having a row of its own, because the read
        # opens there with ``include_start_time_state`` and Home Assistant stamps
        # the row it replays with the query start. A row stamped exactly at the
        # first boundary is that replay, and its real age is unknowable from
        # here -- so it seeds the carry and vouches for nothing.
        self.assertEqual(
            {
                boundary.astimezone(PRAGUE).strftime("%H:%M"): sample.observed
                for boundary, sample in samples.items()
            },
            {"00:00": False, "00:15": False, "00:30": True, "00:45": False},
        )
        # The read is bounded by the caller's window rather than running to now,
        # which is the whole difference from the today-scoped variant.
        self.assertEqual(windows[0][1], datetime(2026, 5, 10, 1, 0, tzinfo=PRAGUE))

    async def test_a_real_write_in_the_opening_slot_outranks_the_replay(self):
        # The replay is not allowed to swallow the first slot's own write. Home
        # Assistant stamps the replayed row with the query start, so it arrives
        # looking exactly like a write at 00:00; the row at 00:05 is the real
        # one, and the slot takes its value and its provenance.
        states = [
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE), state="2.0"
            ),
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 0, 5, tzinfo=PRAGUE), state="5.0"
            ),
        ]
        samples, _ = await self._sample(
            states,
            local_start=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
            local_end=datetime(2026, 5, 10, 0, 30, tzinfo=PRAGUE),
        )

        opening = samples[datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE)]
        self.assertEqual(opening.value, 5.0)
        self.assertTrue(opening.observed)

    async def test_a_write_just_after_the_boundary_belongs_to_that_slot(self):
        # The regression this sampler exists for. The import sensor publishes
        # from the quarter-hour refresh, so its write lands a few seconds after
        # the boundary whose price it carries. Taking the last state at or
        # before the boundary would hand 06:00 the 2.0 that expired there and
        # shift the whole change one slot late.
        states = [
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 5, 45, 3, tzinfo=PRAGUE), state="2.0"
            ),
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 6, 0, 3, tzinfo=PRAGUE), state="4.0"
            ),
        ]
        samples, _ = await self._sample(
            states,
            local_start=datetime(2026, 5, 10, 5, 45, tzinfo=PRAGUE),
            local_end=datetime(2026, 5, 10, 6, 30, tzinfo=PRAGUE),
        )

        self.assertEqual(
            {
                boundary.astimezone(PRAGUE).strftime("%H:%M"): sample.value
                for boundary, sample in samples.items()
            },
            {"05:45": 2.0, "06:00": 4.0, "06:15": 4.0},
        )

    async def test_the_first_write_in_a_slot_wins_over_a_later_one(self):
        # Two writes inside one slot: the slot is billed at the rate it opened
        # with, not at whatever happened to be written last before it closed.
        states = [
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 0, 0, 2, tzinfo=PRAGUE), state="3.0"
            ),
            SimpleNamespace(
                last_updated=datetime(2026, 5, 10, 0, 11, tzinfo=PRAGUE), state="9.0"
            ),
        ]
        samples, _ = await self._sample(
            states,
            local_start=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
            local_end=datetime(2026, 5, 10, 0, 30, tzinfo=PRAGUE),
        )

        self.assertEqual(
            {
                boundary.astimezone(PRAGUE).strftime("%H:%M"): sample.value
                for boundary, sample in samples.items()
            },
            {"00:00": 3.0, "00:15": 9.0},
        )

    async def test_an_empty_window_reads_nothing(self):
        samples, _ = await self._sample(
            [],
            local_start=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
            local_end=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
        )
        self.assertEqual(samples, {})


class TestBatchedBoundarySampler(unittest.IsolatedAsyncioTestCase):
    """Both rails share a window, so they share a query."""

    async def _sample(self, history, entity_ids):
        recorder = FakeRecorder(history)
        calls: list[dict] = []

        def _query(hass, start, end, **kwargs):
            calls.append({"start": start, "end": end, **kwargs})
            return recorder.get_significant_states(hass, start, end, kwargs["entity_ids"])

        with patch.object(
            today_slot_readers, "get_significant_states", _query
        ), patch.object(today_slot_readers, "get_instance", lambda hass: recorder):
            samples = await today_slot_readers.query_slot_boundary_state_values_for_entities(
                object(),
                entity_ids,
                local_start=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
                local_end=datetime(2026, 5, 10, 1, 0, tzinfo=PRAGUE),
                interval_minutes=15,
            )
        return samples, calls

    async def test_two_entities_cost_one_query_and_come_back_apart(self):
        history = {
            IMPORT_ENTITY: [
                SimpleNamespace(
                    last_updated=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
                    state="2.0",
                ),
            ],
            EXPORT_ENTITY: [
                SimpleNamespace(
                    last_updated=datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE),
                    state="1.0",
                ),
                SimpleNamespace(
                    last_updated=datetime(2026, 5, 10, 0, 30, tzinfo=PRAGUE),
                    state="3.0",
                ),
            ],
        }
        samples, calls = await self._sample(history, [IMPORT_ENTITY, EXPORT_ENTITY])

        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["entity_ids"], [IMPORT_ENTITY, EXPORT_ENTITY])
        # Same rows the singular query reads: state changes only, no attributes,
        # and the state standing when the window opened.
        self.assertTrue(calls[0]["significant_changes_only"])
        self.assertTrue(calls[0]["no_attributes"])
        self.assertTrue(calls[0]["include_start_time_state"])
        self.assertEqual(calls[0]["start"], datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE))
        self.assertEqual(calls[0]["end"], datetime(2026, 5, 10, 1, 0, tzinfo=PRAGUE))
        # The carry-forward runs per entity, exactly as the singular sampler does.
        self.assertEqual(
            {slot: sample.value for slot, sample in samples[IMPORT_ENTITY].items()},
            {
                datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE): 2.0,
                datetime(2026, 5, 10, 0, 15, tzinfo=PRAGUE): 2.0,
                datetime(2026, 5, 10, 0, 30, tzinfo=PRAGUE): 2.0,
                datetime(2026, 5, 10, 0, 45, tzinfo=PRAGUE): 2.0,
            },
        )
        self.assertEqual(
            {slot: sample.value for slot, sample in samples[EXPORT_ENTITY].items()},
            {
                datetime(2026, 5, 10, 0, 0, tzinfo=PRAGUE): 1.0,
                datetime(2026, 5, 10, 0, 15, tzinfo=PRAGUE): 1.0,
                datetime(2026, 5, 10, 0, 30, tzinfo=PRAGUE): 3.0,
                datetime(2026, 5, 10, 0, 45, tzinfo=PRAGUE): 3.0,
            },
        )
        # Provenance survives the batching: each entity's samples are flagged
        # from its own rows, not from whether the read as a whole saw a write.
        # Both entities open on a row stamped at the query start, which is the
        # recorder's replay rather than a write into that slot, so only the
        # export entity's real 00:30 write is observed.
        self.assertEqual(
            [sample.observed for sample in samples[IMPORT_ENTITY].values()],
            [False, False, False, False],
        )
        self.assertEqual(
            [sample.observed for sample in samples[EXPORT_ENTITY].values()],
            [False, False, True, False],
        )

    async def test_an_entity_the_recorder_has_nothing_for_maps_to_empty(self):
        samples, calls = await self._sample({}, [IMPORT_ENTITY, EXPORT_ENTITY])
        self.assertEqual(len(calls), 1)
        self.assertEqual(samples, {IMPORT_ENTITY: {}, EXPORT_ENTITY: {}})

    async def test_no_entities_means_no_query(self):
        samples, calls = await self._sample({}, [])
        self.assertEqual(samples, {})
        self.assertEqual(calls, [])


class TestRecordedRailAcrossAnOutage(unittest.IsolatedAsyncioTestCase):
    """The whole rail path, from recorder rows to labelled slots, over an outage.

    The one case the shaping half cannot show on its own: the reader carries the
    last state before an outage across every slot of it, and the rail would draw
    that flat while the real rate moved every hour. Driven through the real
    reader rather than a stubbed one, because the drop happens inside it.
    """

    async def _rail(self, states, *, recording_start):
        recorder = FakeRecorder({EXPORT_ENTITY: states})
        recorder.keep_days = 30
        recorder.auto_purge = True
        recorder.recorder_runs_manager = SimpleNamespace(recording_start=recording_start)

        service = solar_inspector(
            SimpleNamespace(
                config=SimpleNamespace(time_zone="Europe/Prague"),
                bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
                data={},
                async_add_executor_job=recorder.async_add_executor_job,
            ),
            _DummyStore(),
            _make_cfg(),
         config=_bias_service_config(_make_cfg()),)
        with patch.object(
            today_slot_readers, "get_significant_states", recorder.get_significant_states
        ), patch.object(
            today_slot_readers, "get_instance", lambda hass: recorder
        ), patch.object(
            span_module, "get_instance", lambda hass: recorder
        ), patch.object(
            span_module,
            "query_oldest_state_date",
            AsyncMock(return_value=date(2026, 5, 9)),
        ), patch.object(
            span_module,
            "query_hourly_statistics",
            AsyncMock(return_value=SimpleNamespace(rows={EXPORT_ENTITY: {}})),
        ), patch.object(
            service_mod,
            "load_house_forecast_points_for_day",
            AsyncMock(return_value=[]),
        ):
            payload = await service.async_get_inspector_day(PAST_DAY)
        return payload["series"]["exportPrice"]

    async def test_the_rail_starts_where_the_recorder_came_back(self):
        exported = await self._rail(
            [
                SimpleNamespace(
                    last_updated=datetime(2026, 5, 9, 23, 50, tzinfo=PRAGUE),
                    state="3.594",
                ),
                SimpleNamespace(
                    last_updated=datetime(2026, 5, 10, 7, 0, 2, tzinfo=PRAGUE),
                    state="5.277",
                ),
            ],
            recording_start=datetime(2026, 5, 10, 7, 0, tzinfo=PRAGUE),
        )

        # Nothing before the recorder came back, and nothing priced at the rate
        # that was in force when it went down.
        self.assertEqual(exported[0], {"slot": "07:00", "value": 5.277})
        self.assertEqual(len(exported), 68)
        self.assertNotIn(3.594, {point["value"] for point in exported})


class _PayloadCase(unittest.IsolatedAsyncioTestCase):
    """Shared rigging for the payload-level rail tests."""

    def _make_service(
        self,
        *,
        import_config=None,
        price_snapshot=None,
        export_price_unit: str | None = None,
    ):
        states = {}
        if export_price_unit:
            states[EXPORT_ENTITY] = SimpleNamespace(
                attributes={"unit_of_measurement": export_price_unit}
            )
        hass = SimpleNamespace(
            config=SimpleNamespace(time_zone="Europe/Prague"),
            bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
            states=SimpleNamespace(get=states.get),
        )
        service = solar_inspector(
            hass,
            _DummyStore(),
            _make_cfg(),
            live_sources=FakeInspectorLiveSources(
                grid_price_snapshot=lambda: price_snapshot or {},
            ),
            config=_bias_service_config(_make_cfg(), price=import_config),
            profile=models.SolarBiasProfile(factors={}, omitted_slots=[]),
            metadata=models.SolarBiasMetadata(
                trained_at="2026-05-01T03:00:00+02:00",
                training_config_fingerprint=compute_fingerprint(_make_cfg()),
                usable_days=5,
                dropped_days=[],
                factor_min=None,
                factor_max=None,
                factor_median=None,
                omitted_slot_count=0,
                last_outcome="profile_trained",
            ),
        )
        return service

    async def _payload(self, service, raw_date: str, *, recorded: dict[str, list[dict]]):
        """Run one inspector day over recorded rails of ``[{"slot", "value"}]``.

        The meters read nothing: this file is about the price rails.
        """
        prices = {
            entity_id: {
                datetime.fromisoformat(f"{raw_date}T{point['slot']}:00+02:00"): point["value"]
                for point in points
            }
            for entity_id, points in recorded.items()
        }
        with inspector_recorder(prices=prices), patch.object(
            service_mod,
            "load_house_forecast_points_for_day",
            AsyncMock(return_value=[]),
        ):
            return await service.async_get_inspector_day(raw_date)

    @staticmethod
    def _by_slot(series: list[dict]) -> dict[str, float]:
        return {point["slot"]: point["value"] for point in series}


class TestLivePriceRail(_PayloadCase):
    """What the live feed delivers, laid onto the rail's own slot grid."""

    async def _future_export_rail(self, points):
        service = self._make_service(
            price_snapshot={"export": {"status": "available", "unit": "CZK/kWh", "points": points}}
        )
        payload = await self._payload(service, FUTURE_DAY, recorded={})
        return self._by_slot(payload["series"]["exportPrice"])

    async def test_keys_points_by_local_slot_and_drops_other_days(self):
        rail = await self._future_export_rail(
            [
                {"timestamp": "2026-05-11T23:45:00+02:00", "value": 1.0},
                {"timestamp": "2026-05-12T10:00:00+02:00", "value": 2.0},
                {"timestamp": "2026-05-12T10:15:00+02:00", "value": 3.0},
                {"timestamp": "2026-05-13T00:00:00+02:00", "value": 4.0},
            ]
        )

        # Only this day's points, and nothing before the first of them: the
        # elapsed half of a forward-only feed stays the recorder's to answer.
        self.assertNotIn("09:45", rail)
        self.assertEqual(rail["10:00"], 2.0)
        # The last point carries to the end of the day rather than stopping dead.
        self.assertEqual(rail["10:15"], 3.0)
        self.assertEqual(rail["23:45"], 3.0)

    async def test_an_hourly_feed_fills_the_quarter_hours_between_its_points(self):
        # The sell-price entity publishes hourly. Matching only exact slots would
        # leave three of every four empty, and the recorder would then fill them
        # with whatever stale sample it held -- which is the sawtooth this
        # carry-forward exists to prevent.
        rail = await self._future_export_rail(
            [
                {"timestamp": "2026-05-12T00:00:00+02:00", "value": 3.9},
                {"timestamp": "2026-05-12T01:00:00+02:00", "value": 3.5},
            ]
        )

        self.assertEqual(
            [rail[slot] for slot in ("00:00", "00:15", "00:30", "00:45")],
            [3.9, 3.9, 3.9, 3.9],
        )
        self.assertEqual([rail["01:00"], rail["01:45"]], [3.5, 3.5])


class TestRecordedRailsAreLabelledByLocalSlot(_PayloadCase):
    """The shaping half: what the shared reader resolved, labelled by local slot."""

    async def test_both_rails_come_out_of_one_resolution(self):
        service = self._make_service()
        with inspector_recorder(
            prices={
                IMPORT_ENTITY: {datetime(2026, 5, 10, 6, 0, tzinfo=PRAGUE): 1.0},
                EXPORT_ENTITY: {
                    datetime(2026, 5, 10, 6, 0, tzinfo=PRAGUE): 2.0,
                    datetime(2026, 5, 10, 6, 15, tzinfo=PRAGUE): 4.0,
                },
            }
        ) as reads, patch.object(
            service_mod,
            "load_house_forecast_points_for_day",
            AsyncMock(return_value=[]),
        ):
            payload = await service.async_get_inspector_day(PAST_DAY)

        # Both rails came out of a single resolution, in the order asked for.
        self.assertEqual(reads.price_reads, [[IMPORT_ENTITY, EXPORT_ENTITY]])
        self.assertEqual(payload["series"]["importPrice"], [{"slot": "06:00", "value": 1.0}])
        self.assertEqual(
            payload["series"]["exportPrice"],
            [{"slot": "06:00", "value": 2.0}, {"slot": "06:15", "value": 4.0}],
        )


class TestTodayJoinsRecorderAndLiveFeed(_PayloadCase):
    async def test_the_two_halves_meet_at_the_running_slot_without_a_seam(self):
        # Recorder history through the slot in progress (10:00), live feed from
        # the same slot on: the overlap is where a naive concatenation would draw
        # 10:00 twice, and a strict split would drop it.
        elapsed = [_slot_label(index) for index in range(_slot_index("10:00") + 1)]
        service = self._make_service(price_snapshot=_live_snapshot(TODAY))
        payload = await self._payload(
            service,
            TODAY,
            recorded={
                IMPORT_ENTITY: _rail(elapsed, 5.0),
                EXPORT_ENTITY: _rail(elapsed, 0.5),
            },
        )

        import_rail = payload["series"]["importPrice"]
        export_rail = payload["series"]["exportPrice"]
        self.assertEqual([p["slot"] for p in import_rail], _all_slots())
        self.assertEqual([p["slot"] for p in export_rail], _all_slots())

        by_slot = self._by_slot(import_rail)
        self.assertEqual(by_slot["09:45"], 5.0)
        # The running slot is the recorder's, not the live feed's: both describe
        # it, and the recorded sample is what actually applied.
        self.assertEqual(by_slot["10:00"], 5.0)
        self.assertEqual(by_slot["10:15"], 9.0)
        self.assertEqual(self._by_slot(export_rail)["10:15"], 1.5)


class TestTodaysExportFeedStopsAtTheClock(_PayloadCase):
    """Where today's export rail hands over from the recorder to the schedule.

    The schedule carries the whole day, elapsed hours included, and used to be
    laid down whole. It no longer is: the recorded rail resolves raw states
    first and hourly means under them, so an elapsed hour already has the
    better answer and the schedule would only overwrite it.
    """

    async def test_an_elapsed_slot_keeps_its_recorded_price(self):
        service = self._make_service(
            import_config=_import_config(),
            price_snapshot=_live_snapshot(TODAY, export_from="00:00"),
        )
        payload = await self._payload(
            service,
            TODAY,
            recorded={EXPORT_ENTITY: _rail(_all_slots(), 6.242)},
        )

        export_rail = self._by_slot(payload["series"]["exportPrice"])
        self.assertEqual(export_rail["00:00"], 6.242)
        self.assertEqual(export_rail["09:45"], 6.242)

    async def test_an_elapsed_slot_with_no_history_stays_empty(self):
        # Deliberate: the schedule does not fill it. Filling it would complete
        # today's rail while the day is current and shrink it again at
        # midnight, once the same day is served from history alone.
        covered = [_slot_label(index) for index in range(_slot_index("08:00"), 96)]
        service = self._make_service(
            import_config=_import_config(),
            price_snapshot=_live_snapshot(TODAY, export_from="00:00"),
        )
        payload = await self._payload(
            service, TODAY, recorded={EXPORT_ENTITY: _rail(covered, 6.242)}
        )

        export_rail = self._by_slot(payload["series"]["exportPrice"])
        self.assertNotIn("00:00", export_rail)
        self.assertNotIn("07:45", export_rail)
        self.assertEqual(export_rail["08:00"], 6.242)

    async def test_the_feed_takes_over_from_the_recorder_where_it_starts(self):
        # (where the live feed starts, export price by slot)
        cases = {
            "the running slot and everything after it take the schedule": (
                "00:00", {"10:00": 1.5, "10:15": 1.5, "23:45": 1.5}
            ),
            # A forward-only feed opened mid-morning: everything before it is
            # the recorder's, everything from it on is the feed's.
            "the recorder still answers the slots the feed misses": (
                "10:00", {"09:45": 6.242, "10:00": 1.5, "23:45": 1.5}
            ),
        }
        for name, (export_from, expected) in cases.items():
            with self.subTest(name):
                service = self._make_service(
                    import_config=_import_config(),
                    price_snapshot=_live_snapshot(TODAY, export_from=export_from),
                )
                payload = await self._payload(
                    service,
                    TODAY,
                    recorded={EXPORT_ENTITY: _rail(_all_slots(), 6.242)},
                )

                export_rail = self._by_slot(payload["series"]["exportPrice"])
                self.assertEqual({slot: export_rail[slot] for slot in expected}, expected)

    async def test_a_future_date_is_the_schedule_end_to_end(self):
        service = self._make_service(
            import_config=_import_config(),
            price_snapshot=_live_snapshot(FUTURE_DAY, export_from="00:00"),
        )
        payload = await self._payload(service, FUTURE_DAY, recorded={})

        export_rail = self._by_slot(payload["series"]["exportPrice"])
        self.assertEqual([p["slot"] for p in payload["series"]["exportPrice"]], _all_slots())
        self.assertEqual(set(export_rail.values()), {1.5})



class TestElapsedDayComesFromTheRecorder(_PayloadCase):
    async def test_a_fully_recorded_past_day_uses_no_fallback(self):
        service = self._make_service(import_config=_import_config())
        payload = await self._payload(
            service,
            PAST_DAY,
            recorded={
                IMPORT_ENTITY: _rail(_all_slots(), 7.0),
                EXPORT_ENTITY: _rail(_all_slots(), 0.9),
            },
        )

        import_rail = self._by_slot(payload["series"]["importPrice"])
        # 7.0 everywhere, so no slot silently took the config's 4.0/2.0 instead:
        # a recorded day reports what it cost, not what it would cost today.
        self.assertEqual(set(import_rail.values()), {7.0})
        self.assertEqual(set(self._by_slot(payload["series"]["exportPrice"]).values()), {0.9})
        self.assertEqual(payload["priceUnit"], "CZK/kWh")


class TestPartiallyCoveredDayFallsBackPerSlot(_PayloadCase):
    async def test_recorded_slots_stand_and_the_rest_come_from_config(self):
        # The shape of the day the sensor shipped: history from 08:00 on, nothing
        # before it. A per-day branch would render the whole day from config and
        # throw away the recorded half; the per-slot fill keeps both.
        covered = [_slot_label(index) for index in range(_slot_index("08:00"), 96)]
        service = self._make_service(import_config=_import_config())
        payload = await self._payload(
            service,
            PAST_DAY,
            recorded={IMPORT_ENTITY: _rail(covered, 7.0), EXPORT_ENTITY: []},
        )

        import_rail = self._by_slot(payload["series"]["importPrice"])
        self.assertEqual([p["slot"] for p in payload["series"]["importPrice"]], _all_slots())
        self.assertEqual(import_rail["05:45"], 2.0)
        self.assertEqual(import_rail["06:00"], 4.0)
        self.assertEqual(import_rail["07:45"], 4.0)
        self.assertEqual(import_rail["08:00"], 7.0)
        self.assertEqual(import_rail["23:45"], 7.0)
        # Export has no config to fall back on -- a spot price is not derivable --
        # so it stays absent rather than being invented.
        self.assertEqual(payload["series"]["exportPrice"], [])


class TestUnconfiguredSides(_PayloadCase):
    async def test_no_export_history_still_renders_the_import_rail(self):
        service = self._make_service(import_config=_import_config())
        payload = await self._payload(service, PAST_DAY, recorded={})

        self.assertEqual(len(payload["series"]["importPrice"]), 96)
        self.assertEqual(payload["series"]["exportPrice"], [])

    async def test_no_import_windows_and_no_history_leaves_the_rail_empty(self):
        service = self._make_service(import_config=None)
        payload = await self._payload(service, PAST_DAY, recorded={})

        self.assertEqual(payload["series"]["importPrice"], [])
        self.assertIsNone(payload["priceUnit"])

    async def test_an_elapsed_day_takes_the_unit_off_helmans_export_sensor(self):
        # A past day builds no live snapshot, so with no import windows there is
        # no unit from either source the live path uses -- and the export bars
        # would be drawn as bare numbers. Helman's own export sensor, the entity
        # the recorded rail came from, states its unit.
        service = self._make_service(
            import_config=None, export_price_unit="CZK/kWh"
        )
        payload = await self._payload(
            service, PAST_DAY, recorded={EXPORT_ENTITY: _rail(_all_slots(), 1.5)}
        )

        self.assertEqual(payload["priceUnit"], "CZK/kWh")

    async def test_the_unit_falls_back_to_the_live_export_channel(self):
        # With no import windows configured there is no unit from config, but the
        # export rail still needs one to label its bars.
        service = self._make_service(
            import_config=None, price_snapshot=_live_snapshot(TODAY)
        )
        payload = await self._payload(service, TODAY, recorded={})

        self.assertEqual(payload["priceUnit"], "CZK/kWh")
