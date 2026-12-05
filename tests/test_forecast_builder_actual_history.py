from __future__ import annotations

import unittest
from datetime import date, datetime, time, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

from _fakes import FakeStates
from homeassistant.util import dt as dt_util

from custom_components.helman import forecast_builder
from custom_components.helman.slot_grid import day_slots

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:07:00+01:00")
TZ = ZoneInfo("Europe/Prague")
UTC = timezone.utc


async def _points(builder, day: date) -> list[dict]:
    """The forecast points a build on ``day`` reports (its daily entity is the first)."""
    payload = await builder.build(datetime.combine(day, time(12, 0), tzinfo=TZ))
    return payload["points"]


class ForecastBuilderActualHistoryTests(unittest.IsolatedAsyncioTestCase):
    def _make_builder(
        self,
        *,
        states: dict[str, object] | None = None,
        query_mock: AsyncMock | None = None,
        actual_entity_id: str | None = None,
    ):
        """A builder over a stand-in for the coordinator's shared slot reader."""
        forecast_builder_module = forecast_builder
        hass = SimpleNamespace(
            config=SimpleNamespace(time_zone="Europe/Prague"),
            states=FakeStates(states),
        )
        slot_history = SimpleNamespace(
            async_query_slot_energy_changes=query_mock or AsyncMock(return_value={})
        )
        # Each entity with a state is a daily forecast entity, in order from
        # today; a missing one stands in when there is none.
        solar = {
            "forecast": {
                "daily_energy_entity_ids": list(states or ["sensor.solar_forecast_day_0"]),
                "total_energy_entity_id": actual_entity_id,
            }
        }
        return (
            forecast_builder_module,
            forecast_builder_module.HelmanForecastBuilder(
                hass,
                {"energy_nodes": {"solar": solar}},
                slot_history,
                export_price_snapshot={"status": "not_configured"},
            ),
        )

    async def test_build_reads_the_actual_history_on_the_canonical_grid(self) -> None:
        slot_start = datetime(2026, 3, 20, 20, 15, tzinfo=TZ)
        query_mock = AsyncMock(
            return_value={
                dt_util.as_utc(slot_start): 0.25,
                datetime(2026, 3, 20, 19, 30, tzinfo=UTC): 0.3,
            }
        )
        _, builder = self._make_builder(
            query_mock=query_mock, actual_entity_id="sensor.solar_actual"
        )

        payload = await builder.build(REFERENCE_TIME)

        query_mock.assert_awaited_once_with(
            "sensor.solar_actual",
            REFERENCE_TIME,
            interval_minutes=15,
        )
        self.assertEqual(
            payload["actualHistory"],
            [
                {
                    "timestamp": "2026-03-20T20:15:00+01:00",
                    "value": 250.0,
                },
                {
                    "timestamp": "2026-03-20T20:30:00+01:00",
                    "value": 300.0,
                },
            ],
        )

    async def test_build_reads_no_actual_history_without_an_actual_entity(self) -> None:
        query_mock = AsyncMock()
        _, builder = self._make_builder(query_mock=query_mock)

        payload = await builder.build(REFERENCE_TIME)

        query_mock.assert_not_awaited()
        self.assertEqual(payload["actualHistory"], [])

    async def test_build_names_the_remaining_today_entity(self) -> None:
        entity_id = "sensor.solar_forecast_day_0"
        _, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(
                    attributes={
                        "wh_period": {"2026-03-20T22:00:00+01:00": 250.0},
                        "unit_of_measurement": "Wh",
                    }
                )
            }
        )

        payload = await builder.build(REFERENCE_TIME)

        self.assertEqual(payload["status"], "available")
        self.assertEqual(payload["unit"], "Wh")
        self.assertEqual(
            payload["remainingTodayEnergyEntityId"],
            "sensor.helman_solar_forecast_today_remaining",
        )

    async def test_extract_solar_points_reanchors_post_dst_stale_offset_day(self) -> None:
        entity_id = "sensor.energy_production_d2"
        wh_period = {
            f"2026-03-30T{hour:02d}:00:00+01:00": float(hour)
            for hour in range(24)
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period": wh_period}),
            }
        )

        points = await _points(builder, date(2026, 3, 30))

        self.assertEqual(len(points), 96)
        self.assertEqual(points[0]["timestamp"], "2026-03-30T00:00:00+02:00")
        self.assertEqual(points[0]["timestamp"], "2026-03-30T00:00:00+02:00")
        self.assertEqual(points[0]["value"], 0.0)
        self.assertEqual(points[1]["timestamp"], "2026-03-30T00:15:00+02:00")
        self.assertEqual(points[4]["timestamp"], "2026-03-30T01:00:00+02:00")
        self.assertEqual(points[-1]["timestamp"], "2026-03-30T23:45:00+02:00")
        # No watts to weight with, so each hour is split evenly across its slots.
        self.assertAlmostEqual(points[-1]["value"], 23.0 / 4)

    async def test_extract_solar_points_keeps_dst_gap_day_on_local_slot_axis(self) -> None:
        entity_id = "sensor.energy_production_tomorrow"
        wh_period = {
            f"2026-03-29T{hour:02d}:00:00+01:00": float(hour)
            for hour in range(24)
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period": wh_period}),
            }
        )

        points = await _points(builder, date(2026, 3, 29))

        # 23 real local hours on a spring-forward day.
        self.assertEqual(len(points), 92)
        self.assertEqual(points[0]["timestamp"], "2026-03-29T00:00:00+01:00")
        self.assertEqual(points[4]["timestamp"], "2026-03-29T01:00:00+01:00")
        self.assertEqual(points[8]["timestamp"], "2026-03-29T03:00:00+02:00")
        self.assertTrue(all("T02:" not in point["timestamp"] for point in points))
        self.assertAlmostEqual(points[8]["value"], 3.0 / 4)
        self.assertEqual(points[-1]["timestamp"], "2026-03-29T23:45:00+02:00")
        self.assertAlmostEqual(points[-1]["value"], 23.0 / 4)

    async def test_extract_solar_points_prefers_the_fifteen_minute_series(self) -> None:
        entity_id = "sensor.energy_production_today"
        wh_period_15m = {
            f"2026-03-30T{slot // 4:02d}:{(slot % 4) * 15:02d}:00+02:00": float(slot)
            for slot in range(96)
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(
                    attributes={
                        "wh_period_15m": wh_period_15m,
                        # Deliberately contradictory, to prove which one wins.
                        "wh_period": {
                            f"2026-03-30T{hour:02d}:00:00+02:00": 1000.0
                            for hour in range(24)
                        },
                    }
                ),
            }
        )

        points = await _points(builder, date(2026, 3, 30))

        self.assertEqual(len(points), 96)
        self.assertEqual(points[0]["value"], 0.0)
        self.assertEqual(points[1]["timestamp"], "2026-03-30T00:15:00+02:00")
        self.assertEqual(points[1]["value"], 1.0)
        self.assertEqual(points[-1]["value"], 95.0)

    async def test_extract_solar_points_weights_the_hourly_split_by_watts(self) -> None:
        entity_id = "sensor.energy_production_today"
        wh_period = {"2026-03-30T00:00:00+02:00": 100.0}
        # The whole hour's output lands in its third quarter.
        watts = {
            "2026-03-30T00:00:00+02:00": 0.0,
            "2026-03-30T00:15:00+02:00": 0.0,
            "2026-03-30T00:30:00+02:00": 400.0,
            "2026-03-30T00:45:00+02:00": 0.0,
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(
                    attributes={"wh_period": wh_period, "watts": watts}
                ),
            }
        )

        points = await _points(builder, date(2026, 3, 30))

        self.assertEqual([point["value"] for point in points[:4]], [0.0, 0.0, 100.0, 0.0])

    async def test_extract_solar_points_splits_evenly_without_usable_watts(self) -> None:
        entity_id = "sensor.energy_production_today"
        wh_period = {"2026-03-30T00:00:00+02:00": 100.0}
        # Only three of the hour's four samples, so the set is unusable.
        watts = {
            "2026-03-30T00:00:00+02:00": 10.0,
            "2026-03-30T00:15:00+02:00": 20.0,
            "2026-03-30T00:30:00+02:00": 30.0,
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(
                    attributes={"wh_period": wh_period, "watts": watts}
                ),
            }
        )

        points = await _points(builder, date(2026, 3, 30))

        self.assertEqual([point["value"] for point in points[:4]], [25.0, 25.0, 25.0, 25.0])

    async def test_extract_solar_points_fall_back_with_96_value_source(self) -> None:
        entity_id = "sensor.energy_production_today"
        wh_period_15m = {
            f"2026-10-25T{slot // 4:02d}:{(slot % 4) * 15:02d}:00+02:00": float(slot)
            for slot in range(96)
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period_15m": wh_period_15m}),
            }
        )

        points = await _points(builder, date(2026, 10, 25))

        by_timestamp = {point["timestamp"]: point["value"] for point in points}
        self.assertEqual(len(by_timestamp), 100)
        # 00:00..01:45
        self.assertEqual(by_timestamp["2026-10-25T00:00:00+02:00"], 0.0)
        self.assertEqual(by_timestamp["2026-10-25T01:45:00+02:00"], 7.0)

        # First occurrence of 02:00..02:45 (+02:00) gets source values 8..11
        self.assertEqual(by_timestamp["2026-10-25T02:00:00+02:00"], 8.0)
        self.assertEqual(by_timestamp["2026-10-25T02:45:00+02:00"], 11.0)

        # Second occurrence of 02:00..02:45 (+01:00) is filled with 0.0
        self.assertEqual(by_timestamp["2026-10-25T02:00:00+01:00"], 0.0)
        self.assertEqual(by_timestamp["2026-10-25T02:45:00+01:00"], 0.0)

        # 03:00..23:45 (+01:00) maps to source indices 12..95 unshifted
        self.assertEqual(by_timestamp["2026-10-25T03:00:00+01:00"], 12.0)
        self.assertEqual(points[-1]["timestamp"], "2026-10-25T23:45:00+01:00")
        self.assertEqual(points[-1]["value"], 95.0)

        # Preserves daily Wh sum
        self.assertEqual(sum(p["value"] for p in points), sum(range(96)))

    async def test_extract_solar_points_fall_back_with_hourly_fallback(self) -> None:
        entity_id = "sensor.energy_production_today"
        wh_period = {
            f"2026-10-25T{hour:02d}:00:00+02:00": float(hour)
            for hour in range(24)
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period": wh_period}),
            }
        )

        points = await _points(builder, date(2026, 10, 25))

        by_timestamp = {point["timestamp"]: point["value"] for point in points}
        self.assertEqual(len(by_timestamp), 100)
        self.assertAlmostEqual(by_timestamp["2026-10-25T02:00:00+02:00"], 2.0 / 4)
        self.assertEqual(by_timestamp["2026-10-25T02:00:00+01:00"], 0.0)
        self.assertAlmostEqual(by_timestamp["2026-10-25T03:00:00+01:00"], 3.0 / 4)

        self.assertEqual(points[-1]["timestamp"], "2026-10-25T23:45:00+01:00")
        self.assertAlmostEqual(points[-1]["value"], 23.0 / 4)
        self.assertAlmostEqual(sum(p["value"] for p in points), sum(range(24)))

    async def test_extract_solar_points_preserves_native_100_slot_fall_back(self) -> None:
        entity_id = "sensor.energy_production_today"
        # 100 native values keyed chronologically
        wh_period_15m: dict[str, float] = {}
        slots = day_slots(date(2026, 10, 25), tzinfo=TZ)
        for idx, slot in enumerate(slots):
            wh_period_15m[slot.isoformat()] = float(idx)

        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period_15m": wh_period_15m}),
            }
        )

        points = await _points(builder, date(2026, 10, 25))

        by_timestamp = {point["timestamp"]: point["value"] for point in points}
        self.assertEqual(len(by_timestamp), 100)
        self.assertEqual(by_timestamp[slots[8].isoformat()], 8.0)
        self.assertEqual(by_timestamp[slots[12].isoformat()], 12.0)
        self.assertEqual(by_timestamp[slots[-1].isoformat()], 99.0)

    async def test_extract_solar_points_preserves_native_92_slot_spring_forward(self) -> None:
        entity_id = "sensor.energy_production_today"
        wh_period_15m: dict[str, float] = {}
        slots = day_slots(date(2026, 3, 29), tzinfo=TZ)
        for idx, slot in enumerate(slots):
            wh_period_15m[slot.isoformat()] = float(idx)

        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period_15m": wh_period_15m}),
            }
        )

        points = await _points(builder, date(2026, 3, 29))

        self.assertEqual(len(points), 92)
        self.assertEqual(points[0]["value"], 0.0)
        self.assertEqual(points[-1]["value"], 91.0)

    async def test_extract_solar_points_missing_data_leaves_partial_coverage(self) -> None:
        entity_id = "sensor.energy_production_today"
        # 50 values on a 100-slot day
        wh_period_15m = {
            f"2026-10-25T{slot // 4:02d}:{(slot % 4) * 15:02d}:00+02:00": float(slot)
            for slot in range(50)
        }
        forecast_builder_module, builder = self._make_builder(
            states={
                entity_id: SimpleNamespace(attributes={"wh_period_15m": wh_period_15m}),
            }
        )

        points = await _points(builder, date(2026, 10, 25))

        self.assertEqual(len(points), 50)


if __name__ == "__main__":
    unittest.main()
