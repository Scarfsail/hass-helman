from __future__ import annotations

import unittest
from datetime import datetime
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

from custom_components.helman import recorder_statistics_span
from custom_components.helman.solar_bias_correction.trainer import compute_fingerprint
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_inspector import service as service_mod

PRAGUE = ZoneInfo("Europe/Prague")
TARGET_DATE = "2026-05-10"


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
    import_entity="sensor.grid_import",
    export_entity="sensor.grid_export",
    snapshot=None,
    price_snapshot=None,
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
        live_sources=FakeInspectorLiveSources(
            battery_forecast=snapshot,
            grid_price_snapshot=price_snapshot,
        ),
        config=_bias_service_config(
            _make_cfg(), grid_import=import_entity, grid_export=export_entity
        ),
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


async def _day(
    service,
    *,
    now: datetime,
    meters=None,
    day: str = TARGET_DATE,
    house_forecast=(),
    battery_forecast=([], [], [], []),
):
    """The inspector day at ``now``, over the meters' kWh and the recorded forecasts."""
    with frozen_now(now), inspector_recorder(meters=meters), patch.object(
        service_mod,
        "load_house_forecast_points_for_day",
        AsyncMock(return_value=list(house_forecast)),
    ), patch.object(
        service_mod,
        "load_battery_forecast_points_for_day",
        AsyncMock(return_value=battery_forecast),
    ):
        return await service.async_get_inspector_day(day)


def _forecast_flows(payload) -> list[tuple[str, float, float]]:
    """The grid forecast as ``[(slot, imported Wh, exported Wh)]``."""
    return flow_directions(payload, "gridImportForecast", "gridExportForecast")


def _actual_flows(payload) -> list[tuple[str, float, float]]:
    """The measured grid as ``[(slot, imported Wh, exported Wh)]``."""
    return flow_directions(payload, "gridImportActual", "gridExportActual")


class TestFilterGridForecastFuture(unittest.IsolatedAsyncioTestCase):
    """The live grid forecast: each direction a positive series of its own."""

    async def _forecast(self, series, *, price_snapshot=None):
        """Today's payload at noon, with ``series`` as the live battery forecast."""
        service = _make_service(
            snapshot={"status": "available", "series": series},
            price_snapshot=price_snapshot,
        )
        return await _day(service, now=_slot(12))

    async def test_each_direction_is_its_own_positive_series(self):
        payload = await self._forecast(
            [
                {
                    "timestamp": _slot(18).isoformat(),
                    "importedFromGridKwh": 1.2,
                    "exportedToGridKwh": 0.0,
                },
                {
                    "timestamp": _slot(19).isoformat(),
                    "importedFromGridKwh": 0.0,
                    "exportedToGridKwh": 0.5,
                },
            ]
        )
        self.assertEqual(
            _forecast_flows(payload), [("18:00", 1200.0, 0.0), ("19:00", 0.0, 500.0)]
        )

    async def test_skips_slots_already_started(self):
        payload = await self._forecast(
            [
                {"timestamp": _slot(9).isoformat(), "importedFromGridKwh": 1.0},
                {"timestamp": _slot(18).isoformat(), "importedFromGridKwh": 2.0},
            ]
        )
        self.assertEqual(_forecast_flows(payload), [("18:00", 2000.0, 0.0)])

    async def test_skips_entries_without_grid_fields(self):
        payload = await self._forecast(
            [{"timestamp": _slot(18).isoformat(), "socPct": 65.0}]
        )
        self.assertEqual(_forecast_flows(payload), [])

    async def test_missing_side_counts_as_zero(self):
        payload = await self._forecast(
            [{"timestamp": _slot(18).isoformat(), "exportedToGridKwh": 0.4}]
        )
        self.assertEqual(_forecast_flows(payload), [("18:00", 0.0, 400.0)])

    # Priced at 2 per kWh in and 1 per kWh out, all day.
    FLAT_RATES = {
        "import": {"points": [{"timestamp": _slot(0).isoformat(), "value": 2.0}]},
        "export": {"points": [{"timestamp": _slot(0).isoformat(), "value": 1.0}]},
    }

    async def test_a_slot_that_both_imported_and_exported_keeps_both(self):
        # The case netting destroys: both are drawn, and each side is billed at
        # its own rate, so 0.4 net says nothing about what was paid.
        payload = await self._forecast(
            [
                {
                    "timestamp": _slot(18).isoformat(),
                    "importedFromGridKwh": 0.3,
                    "exportedToGridKwh": 0.7,
                }
            ],
            price_snapshot=self.FLAT_RATES,
        )

        self.assertEqual(_forecast_flows(payload), [("18:00", 300.0, 700.0)])
        self.assertEqual(payload["totals"]["gridImportForecastWh"], 300.0)
        self.assertEqual(payload["totals"]["gridExportForecastWh"], 700.0)
        self.assertEqual(
            payload["series"]["moneyForecast"],
            [{"slot": "18:00", "cost": 0.3 * 2.0, "gain": 0.7 * 1.0}],
        )

    async def test_a_one_way_slot_is_priced_at_that_direction_alone(self):
        payload = await self._forecast(
            [
                {
                    "timestamp": _slot(18).isoformat(),
                    "importedFromGridKwh": 1.2,
                    "exportedToGridKwh": 0.0,
                }
            ],
            price_snapshot=self.FLAT_RATES,
        )

        self.assertEqual(
            payload["series"]["moneyForecast"],
            [{"slot": "18:00", "cost": 1.2 * 2.0, "gain": 0.0}],
        )


class TestGridActual(unittest.IsolatedAsyncioTestCase):
    """The day's measured grid series, read off the two meters of an elapsed day."""

    async def _actual(self, meters, **service_kwargs):
        payload = await _day(
            _make_service(**service_kwargs),
            now=datetime.fromisoformat("2026-05-11T10:00:00+02:00"),
            meters=meters,
        )
        return payload

    async def test_a_slot_with_both_directions_keeps_both(self):
        payload = await self._actual(
            {
                "sensor.grid_import": {_slot(6): 0.3, _slot(12): 0.25},
                "sensor.grid_export": {_slot(12): 0.75, _slot(13): 0.5},
            }
        )

        # A meter with no reading in a slot the other one has counts as zero.
        self.assertEqual(
            _actual_flows(payload),
            [("06:00", 300.0, 0.0), ("12:00", 250.0, 750.0), ("13:00", 0.0, 500.0)],
        )
        totals = payload["totals"]
        self.assertEqual(totals["gridImportActualWh"], 550.0)
        self.assertEqual(totals["gridExportActualWh"], 1250.0)
        self.assertIsNone(totals["gridImportForecastWh"])
        self.assertIsNone(totals["gridExportForecastWh"])

    async def test_import_only_setup_still_yields_a_series(self):
        payload = await self._actual(
            {"sensor.grid_import": {_slot(6): 0.3}}, export_entity=None
        )

        self.assertEqual(_actual_flows(payload), [("06:00", 300.0, 0.0)])

    async def test_export_only_setup_still_yields_a_series(self):
        payload = await self._actual(
            {"sensor.grid_export": {_slot(12): 0.8}}, import_entity=None
        )

        self.assertEqual(_actual_flows(payload), [("12:00", 0.0, 800.0)])

    async def test_returns_empty_when_neither_meter_is_configured(self):
        payload = await self._actual(
            {"sensor.grid_import": {_slot(6): 0.3}},
            import_entity=None,
            export_entity=None,
        )

        self.assertEqual(_actual_flows(payload), [])


class TestFailureStaysContained(unittest.IsolatedAsyncioTestCase):
    """One dead read must not take the whole inspector day with it."""

    async def test_a_failing_price_read_degrades_to_empty_rails(self):
        # The price read returns two series at once, so its boundary's degraded
        # value has to have that shape: a bare [] would be unpacked by the
        # caller and raise, turning a contained failure into a failed request.
        service = _make_service()
        with frozen_now(
            datetime.fromisoformat("2026-05-11T10:00:00+02:00")
        ), inspector_recorder(
            meters={"sensor.grid_import": {_slot(6): 0.3}}
        ) as reads, patch.object(
            recorder_statistics_span,
            "query_price_history",
            AsyncMock(side_effect=RuntimeError("recorder is down")),
        ), patch.object(
            service_mod,
            "load_house_forecast_points_for_day",
            AsyncMock(return_value=[]),
        ):
            payload = await service.async_get_inspector_day(TARGET_DATE)

        self.assertEqual(len(reads.meter_reads), 1)

        self.assertEqual(payload["series"]["importPrice"], [])
        self.assertEqual(payload["series"]["exportPrice"], [])
        self.assertEqual(_actual_flows(payload), [("06:00", 300.0, 0.0)])


class TestDstFallBackSlotsCollapse(unittest.IsolatedAsyncioTestCase):
    """02:00 and 02:15 happen twice on the night the clocks go back: each series
    draws one slot per label, holding both occurrences' energy."""

    async def test_house_grid_and_battery_sum_the_repeated_slots(self):
        first = datetime.fromisoformat("2026-10-25T02:00:00+02:00")
        second = datetime.fromisoformat("2026-10-25T02:00:00+01:00")
        service = solar_inspector(
            SimpleNamespace(
                config=SimpleNamespace(time_zone="Europe/Prague"),
                bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
                states=SimpleNamespace(get=lambda entity_id: None),
            ),
            _DummyStore(),
            _make_cfg(),
            live_sources=FakeInspectorLiveSources(),
            config=_bias_service_config(
                _make_cfg(),
                house="sensor.house_energy",
                grid_import="sensor.grid_import",
                grid_export="sensor.grid_export",
                battery_charge="sensor.battery_charge",
                battery_discharge="sensor.battery_discharge",
            ),
        )

        def _twice(first_wh: float, second_wh: float) -> list[dict]:
            return [
                {"timestamp": first.isoformat(), "wh": first_wh},
                {"timestamp": second.isoformat(), "wh": second_wh},
            ]

        payload = await _day(
            service,
            now=datetime.fromisoformat("2026-10-26T12:00:00+01:00"),
            day="2026-10-25",
            meters={
                entity_id: {first: first_wh / 1000, second: second_wh / 1000}
                for entity_id, first_wh, second_wh in (
                    ("sensor.house_energy", 100.0, 150.0),
                    ("sensor.grid_import", 200.0, 250.0),
                    ("sensor.grid_export", 50.0, 75.0),
                    ("sensor.battery_charge", 300.0, 350.0),
                    ("sensor.battery_discharge", 25.0, 100.0),
                )
            },
            house_forecast=_twice(10.0, 15.0),
            battery_forecast=(
                [], _twice(30.0, 35.0), _twice(20.0, 25.0), _twice(5.0, 10.0)
            ),
        )

        def at_two(key: str) -> list[float]:
            return [p["valueWh"] for p in payload["series"][key] if p["slot"] == "02:00"]

        for key, both_hours in (
            ("houseActual", 250.0),
            ("gridImportActual", 450.0),
            ("gridExportActual", 125.0),
            ("batteryChargeActual", 650.0),
            ("batteryDischargeActual", 125.0),
            ("houseForecast", 25.0),
            ("gridImportForecast", 45.0),
            ("gridExportForecast", 15.0),
            ("batteryChargeForecast", 65.0),
            ("batteryDischargeForecast", 0.0),
        ):
            with self.subTest(key):
                self.assertEqual(at_two(key), [both_hours])
