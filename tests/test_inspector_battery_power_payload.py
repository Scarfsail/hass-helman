from __future__ import annotations

import unittest
from datetime import date, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

from _fakes import DummyStore as _DummyStore, inspector_recorder, solar_inspector
from _fakes import (
    FakeInspectorLiveSources,
    _bias_service_config,
    flow_directions,
    frozen_now,
)
from homeassistant.components import recorder

from custom_components.helman.solar_bias_correction import (
    battery_forecast_history as battery_history,
)
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_bias_correction.statistics_day import StatisticsDay
from custom_components.helman.solar_inspector import service as service_mod

PRAGUE = ZoneInfo("Europe/Prague")


def _make_cfg():
    return models.BiasConfig(
        enabled=True,
        min_history_days=2,
        training_time="03:00",
        clamp_min=0.3,
        clamp_max=2.0,
        aggregation_method="ratio_of_sums",
        daily_energy_entity_ids=["sensor.solar_today", "sensor.solar_tomorrow"],
        total_energy_entity_id="sensor.solar_total",
    )


def _slot(hour: int, minute: int = 0, day: int = 10) -> datetime:
    return datetime(2026, 5, day, hour, minute, tzinfo=PRAGUE)


def _make_service(
    *,
    charge_entity="sensor.batt_charge",
    discharge_entity="sensor.batt_discharge",
    snapshot=None,
):
    hass = SimpleNamespace(
        config=SimpleNamespace(time_zone="Europe/Prague"),
        bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
        states=SimpleNamespace(get=lambda entity_id: None),
    )
    return solar_inspector(
        hass,
        _DummyStore(),
        _make_cfg(),
        live_sources=FakeInspectorLiveSources(battery_forecast=snapshot),
        config=_bias_service_config(
            _make_cfg(),
            battery_charge=charge_entity,
            battery_discharge=discharge_entity,
            grid_import="sensor.grid_import",
        ),
    )


async def _day(service, *, now: datetime, meters=None, archived=None):
    """The inspector day for 2026-05-10 at ``now``.

    ``meters`` are the meters' kWh by slot start; ``archived`` is what the
    recorded battery forecast's reader returns, or the exception it raises.
    """
    loader = AsyncMock(side_effect=[archived or ([], [], [], [])])
    # A meter batch with something in it keeps an elapsed day with no stated
    # purge horizon on raw states rather than falling back to statistics.
    meters = {"sensor.__probe__": {now: 1.0}, **(meters or {})}
    with frozen_now(now), inspector_recorder(meters=meters), patch.object(
        service_mod,
        "load_house_forecast_points_for_day",
        AsyncMock(return_value=[]),
    ), patch.object(service_mod, "load_battery_forecast_points_for_day", loader):
        return await service.async_get_inspector_day("2026-05-10")


#: An hour after the day under test has ended, so every slot of it is drawn.
NEXT_MORNING = datetime(2026, 5, 11, 10, 0, tzinfo=PRAGUE)


def _forecast_flows(payload) -> list[tuple[str, float, float]]:
    """The battery forecast as ``[(slot, charged Wh, discharged Wh)]``."""
    return flow_directions(payload, "batteryChargeForecast", "batteryDischargeForecast")


def _actual_flows(payload) -> list[tuple[str, float, float]]:
    """The measured battery as ``[(slot, charged Wh, discharged Wh)]``."""
    return flow_directions(payload, "batteryChargeActual", "batteryDischargeActual")


def _points(payload, key: str) -> list[tuple[str, float]]:
    return [(p["slot"], p["valueWh"]) for p in payload["series"][key]]


class TestFilterBatteryForecastFuture(unittest.IsolatedAsyncioTestCase):
    """The live battery forecast: each direction a positive series of its own."""

    async def _forecast(self, series):
        """Today's battery forecast at noon, with ``series`` as the live snapshot."""
        service = _make_service(snapshot={"status": "available", "series": series})
        return _forecast_flows(await _day(service, now=_slot(12)))

    async def test_a_slot_with_both_directions_keeps_both(self):
        points = await self._forecast(
            [
                {
                    "timestamp": _slot(13).isoformat(),
                    "chargedKwh": 1.2,
                    "dischargedKwh": 0.0,
                },
                {
                    "timestamp": _slot(19).isoformat(),
                    "chargedKwh": 0.25,
                    "dischargedKwh": 0.5,
                },
            ]
        )
        self.assertEqual(points, [("13:00", 1200.0, 0.0), ("19:00", 250.0, 500.0)])

    async def test_skips_slots_already_started(self):
        points = await self._forecast(
            [
                {"timestamp": _slot(9).isoformat(), "chargedKwh": 1.0},
                {"timestamp": _slot(18).isoformat(), "chargedKwh": 2.0},
            ]
        )
        self.assertEqual(points, [("18:00", 2000.0, 0.0)])

    async def test_skips_entries_without_battery_fields(self):
        points = await self._forecast(
            [{"timestamp": _slot(18).isoformat(), "socPct": 65.0}]
        )
        self.assertEqual(points, [])

    async def test_missing_side_counts_as_zero(self):
        points = await self._forecast(
            [{"timestamp": _slot(18).isoformat(), "dischargedKwh": 0.4}]
        )
        self.assertEqual(points, [("18:00", 0.0, 400.0)])


class TestBatteryActual(unittest.IsolatedAsyncioTestCase):
    async def _actual(self, meters, **service_kwargs):
        return _actual_flows(
            await _day(_make_service(**service_kwargs), now=NEXT_MORNING, meters=meters)
        )

    async def test_a_slot_with_both_directions_keeps_both(self):
        points = await self._actual(
            {
                "sensor.batt_charge": {_slot(12): 0.8, _slot(13): 0.25},
                "sensor.batt_discharge": {_slot(13): 0.5, _slot(19): 0.3},
            }
        )

        # A meter with no reading in a slot the other one has counts as zero.
        self.assertEqual(
            points,
            [("12:00", 800.0, 0.0), ("13:00", 250.0, 500.0), ("19:00", 0.0, 300.0)],
        )

    async def test_charge_only_setup_still_yields_a_series(self):
        points = await self._actual(
            {"sensor.batt_charge": {_slot(12): 0.8}}, discharge_entity=None
        )

        self.assertEqual(points, [("12:00", 800.0, 0.0)])

    async def test_discharge_only_setup_still_yields_a_series(self):
        points = await self._actual(
            {"sensor.batt_discharge": {_slot(19): 0.3}}, charge_entity=None
        )

        self.assertEqual(points, [("19:00", 0.0, 300.0)])

    async def test_returns_empty_when_neither_meter_is_configured(self):
        points = await self._actual(
            {"sensor.batt_charge": {_slot(12): 0.8}},
            charge_entity=None,
            discharge_entity=None,
        )
        self.assertEqual(points, [])


class TestFailureStaysContained(unittest.IsolatedAsyncioTestCase):
    """A failed battery read leaves the rest of the day intact."""

    async def test_a_failed_battery_read_empties_only_its_own_series(self):
        good = {"sensor.batt_charge": {_slot(12): 0.8}}
        for name, meters, archived, actual, forecast in (
            # An amount that is no number fails the measured series.
            (
                "measured",
                {"sensor.batt_charge": {_slot(12): None}},
                ([], _wh_points({"12:00": 300.0}), [], []),
                [],
                [("12:00", 300.0, 0.0)],
            ),
            (
                "recorded forecast",
                good,
                RuntimeError("recorder is down"),
                [("12:00", 800.0, 0.0)],
                [],
            ),
        ):
            with self.subTest(name):
                payload = await _day(
                    _make_service(),
                    now=NEXT_MORNING,
                    meters={"sensor.grid_import": {_slot(6): 0.3}, **meters},
                    archived=archived,
                )

                self.assertEqual(_actual_flows(payload), actual)
                self.assertEqual(_forecast_flows(payload), forecast)
                self.assertEqual(_points(payload, "gridImportActual"), [("06:00", 300.0)])


def _wh_points(wh_by_slot: dict[str, float]) -> list[dict]:
    """``{"HH:MM": wh}`` as the timestamped points the forecast readers return."""
    return [
        {"timestamp": f"2026-05-10T{slot}:00+02:00", "wh": wh}
        for slot, wh in wh_by_slot.items()
    ]


class TestRecordedBatteryForecastPoints(unittest.IsolatedAsyncioTestCase):
    """The day reads the published entities' recorder history.

    The store is gone, so these pin the branch rather than the ``.storage``
    derivation.
    """

    async def test_raw_states_split_the_battery_net_by_sign(self):
        states = {
            battery_history.BATTERY_NET_FORECAST_CURRENT_ENTITY: [
                _forecast_state(250.0, "2026-05-10T23:15:00.300000+02:00"),
                _forecast_state(-100.0, "2026-05-10T23:30:00.300000+02:00"),
                _forecast_state(0.0, "2026-05-10T23:45:00.300000+02:00"),
            ],
        }
        with frozen_now(NEXT_MORNING), inspector_recorder(
            meters={"sensor.__probe__": {NEXT_MORNING: 1.0}}
        ), patch.object(
            service_mod,
            "load_house_forecast_points_for_day",
            AsyncMock(return_value=[]),
        ), patch.object(
            battery_history, "read_states", AsyncMock(return_value=states)
        ):
            payload = await _make_service().async_get_inspector_day("2026-05-10")

        self.assertEqual(
            _forecast_flows(payload),
            [("23:15", 250.0, 0.0), ("23:30", 0.0, 100.0), ("23:45", 0.0, 0.0)],
        )

    async def test_each_recorded_grid_direction_keeps_its_own_gaps(self):
        payload = await _day(
            _make_service(),
            now=NEXT_MORNING,
            archived=(
                [{"slot": "08:00", "pct": 40.0}],
                [],
                _wh_points({"08:00": 100.0, "08:30": 50.0}),
                _wh_points({"08:00": 0.0, "08:15": 20.0, "08:30": 0.0}),
            ),
        )
        self.assertEqual(
            payload["series"]["batterySocForecast"], [{"slot": "08:00", "pct": 40.0}]
        )
        self.assertEqual(
            _points(payload, "gridImportForecast"), [("08:00", 100.0), ("08:30", 50.0)]
        )
        self.assertEqual(
            _points(payload, "gridExportForecast"),
            [("08:00", 0.0), ("08:15", 20.0), ("08:30", 0.0)],
        )

    async def test_a_purged_day_takes_them_from_the_statistics_day(self):
        # A one-day purge horizon puts yesterday on long-term statistics.
        stats = StatisticsDay(
            battery_soc_forecast_points=[{"slot": "08:00", "pct": 33.0}],
            grid_import_forecast_points=_wh_points({"08:00": 12.0}),
            grid_export_forecast_points=_wh_points({"08:00": 7.0}),
            battery_net_forecast_points=_wh_points({"08:00": 9.0}),
        )
        loader = AsyncMock(return_value=([], [], [], []))
        with patch.object(
            recorder,
            "get_instance",
            lambda hass: SimpleNamespace(keep_days=1, auto_purge=True),
        ), patch.object(
            service_mod, "load_statistics_day", AsyncMock(return_value=stats)
        ), patch.object(
            service_mod, "load_battery_forecast_points_for_day", loader
        ), frozen_now(NEXT_MORNING):
            payload = await _make_service().async_get_inspector_day("2026-05-10")

        loader.assert_not_awaited()
        self.assertEqual(
            payload["series"]["batterySocForecast"], [{"slot": "08:00", "pct": 33.0}]
        )
        self.assertEqual(_points(payload, "gridImportForecast"), [("08:00", 12.0)])
        self.assertEqual(_points(payload, "gridExportForecast"), [("08:00", 7.0)])
        self.assertEqual(_forecast_flows(payload), [("08:00", 9.0, 0.0)])


def _forecast_state(value: float, ts_iso: str):
    return SimpleNamespace(
        state=str(value), last_changed=datetime.fromisoformat(ts_iso)
    )


def _unavailable_forecast_state(ts_iso: str):
    return SimpleNamespace(state="unavailable", last_changed=datetime.fromisoformat(ts_iso))


class TestLoadBatteryForecastPointsForDay(unittest.IsolatedAsyncioTestCase):
    """The raw-state reader's slot resolution.

    The sensors are written at the end of a rebuild that fires on the slot beat,
    so a slot's forecast is stamped a fraction of a second *after* the slot
    start. A ``<= slot_start`` sweep dropped that row and the slot kept the
    value published just after the previous beat -- the whole curve one slot
    late. States are seeded stamped late within their slot so a boundary-only
    seeding would not reproduce it.
    """

    async def _load(self, states_by_entity):
        with patch.object(
            battery_history, "read_states", AsyncMock(return_value=states_by_entity)
        ):
            return await battery_history.load_battery_forecast_points_for_day(
                SimpleNamespace(config=SimpleNamespace(time_zone="Europe/Prague")),
                date(2026, 5, 10),
                PRAGUE,
            )

    async def test_a_write_late_in_its_slot_is_that_slots_value(self):
        soc_entity = battery_history.BATTERY_SOC_FORECAST_CURRENT_ENTITY
        net_entity = battery_history.BATTERY_NET_FORECAST_CURRENT_ENTITY
        soc, battery_net, *_ = await self._load(
            {
                soc_entity: [
                    _forecast_state(40.0, "2026-05-10T10:00:00.300000+02:00"),
                    _forecast_state(55.0, "2026-05-10T10:15:00.400000+02:00"),
                ],
                net_entity: [
                    _forecast_state(-100.0, "2026-05-10T10:00:00.300000+02:00"),
                    _forecast_state(20.0, "2026-05-10T10:15:00.400000+02:00"),
                ],
            }
        )

        by_slot = {p["slot"]: p["pct"] for p in soc}
        self.assertEqual(by_slot["10:00"], 40.0)
        # Its own value, published 0.4s into the slot -- not 40.0 held over.
        self.assertEqual(by_slot["10:15"], 55.0)
        # And held forward past the last write.
        self.assertEqual(by_slot["23:45"], 55.0)

        net_by_slot = {p["timestamp"][11:16]: p["wh"] for p in battery_net}
        self.assertEqual(net_by_slot["10:00"], -100.0)
        self.assertEqual(net_by_slot["10:15"], 20.0)

    async def test_a_later_write_in_the_same_slot_is_a_revision_and_ignored(self):
        soc_entity = battery_history.BATTERY_SOC_FORECAST_CURRENT_ENTITY
        soc, *_ = await self._load(
            {
                soc_entity: [
                    _forecast_state(40.0, "2026-05-10T10:15:00.400000+02:00"),
                    # A republication later in the same slot: passed over.
                    _forecast_state(99.0, "2026-05-10T10:22:00+02:00"),
                ]
            }
        )
        by_slot = {p["slot"]: p["pct"] for p in soc}
        self.assertEqual(by_slot["10:15"], 40.0)

    async def test_unavailable_ends_the_hold_leaving_a_gap(self):
        # All the entities share ``_hold_forward``, so one non-numeric row
        # proves the rule for the group: SoC and one Wh series both gap.
        soc_entity = battery_history.BATTERY_SOC_FORECAST_CURRENT_ENTITY
        net_entity = battery_history.BATTERY_NET_FORECAST_CURRENT_ENTITY
        soc, battery_net, *_ = await self._load(
            {
                soc_entity: [
                    _forecast_state(40.0, "2026-05-10T00:00:00+02:00"),
                    _unavailable_forecast_state("2026-05-10T10:00:00+02:00"),
                    _forecast_state(55.0, "2026-05-10T12:00:00+02:00"),
                ],
                net_entity: [
                    _forecast_state(-100.0, "2026-05-10T00:00:00+02:00"),
                    _unavailable_forecast_state("2026-05-10T10:00:00+02:00"),
                    _forecast_state(20.0, "2026-05-10T12:00:00+02:00"),
                ],
            }
        )

        by_slot = {p["slot"]: p["pct"] for p in soc}
        self.assertEqual(by_slot["09:45"], 40.0)
        for slot in ("10:00", "10:15", "11:00", "11:45"):
            self.assertNotIn(slot, by_slot)
        self.assertEqual(by_slot["12:00"], 55.0)

        net_by_slot = {p["timestamp"][11:16]: p["wh"] for p in battery_net}
        self.assertEqual(net_by_slot["09:45"], -100.0)
        for slot in ("10:00", "10:15", "11:00", "11:45"):
            self.assertNotIn(slot, net_by_slot)
        self.assertEqual(net_by_slot["12:00"], 20.0)

    async def test_a_subsecond_dropout_and_restore_is_harmless(self):
        # The frequent NULL/restore pair a live instance produces must not
        # blank a slot with a real boundary write, nor break the hold
        # that follows it.
        soc_entity = battery_history.BATTERY_SOC_FORECAST_CURRENT_ENTITY
        net_entity = battery_history.BATTERY_NET_FORECAST_CURRENT_ENTITY
        soc, battery_net, *_ = await self._load(
            {
                soc_entity: [
                    _forecast_state(40.0, "2026-05-10T10:15:00.400000+02:00"),
                    _unavailable_forecast_state("2026-05-10T10:20:00.000000+02:00"),
                    _forecast_state(40.0, "2026-05-10T10:20:00.300000+02:00"),
                ],
                net_entity: [
                    _forecast_state(-100.0, "2026-05-10T10:15:00.400000+02:00"),
                    _unavailable_forecast_state("2026-05-10T10:20:00.000000+02:00"),
                    _forecast_state(-100.0, "2026-05-10T10:20:00.300000+02:00"),
                ],
            }
        )

        by_slot = {p["slot"]: p["pct"] for p in soc}
        self.assertEqual(by_slot["10:15"], 40.0)
        self.assertEqual(by_slot["10:30"], 40.0)
        self.assertEqual(by_slot["23:45"], 40.0)

        net_by_slot = {p["timestamp"][11:16]: p["wh"] for p in battery_net}
        self.assertEqual(net_by_slot["10:15"], -100.0)
        self.assertEqual(net_by_slot["10:30"], -100.0)


if __name__ == "__main__":
    unittest.main()
