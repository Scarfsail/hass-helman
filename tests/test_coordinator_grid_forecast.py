from __future__ import annotations

import unittest
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock, patch

from _fakes import FakeStorage, make_forecast_service, price_beat, stored_house_snapshot
from automation_pipeline_support import clock_at_reference_time  # noqa: F401  (autouse)
from custom_components.helman.forecast import service as coordinator_module

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")


class CoordinatorGridForecastTests(unittest.IsolatedAsyncioTestCase):
    async def test_get_forecast_derives_top_level_grid_from_battery_forecast(self):
        service = make_forecast_service(
            storage=FakeStorage(
                forecast_snapshot=stored_house_snapshot({}, status="not_configured"),
                solar_forecast_snapshot={"status": "available", "points": []},
            )
        )

        adjusted_house_forecast = {"status": "available", "generatedAt": "2026-03-20T21:16:00+01:00"}
        canonical_battery_forecast = {
            "status": "available",
            "startedAt": "2026-03-20T21:16:00+01:00",
            "sourceGranularityMinutes": 15,
            "series": [
                {
                    "timestamp": "2026-03-20T21:16:00+01:00",
                    "durationHours": 14 / 60,
                    "importedFromGridKwh": 0.1,
                    "exportedToGridKwh": 0.0,
                }
            ],
        }
        # The simulation the pipeline runs, standing in.
        rebuild = SimpleNamespace(
            adjusted_house_forecast=adjusted_house_forecast,
            projection_plan=None,
            battery_forecast=canonical_battery_forecast,
        )

        builder_instance = SimpleNamespace(
            build=Mock(
                return_value={
                    "export": {"status": "available", "currentPrice": 2.5},
                    "import": {"status": "available", "currentPrice": 7.0},
                }
            ),
            build_export_price_snapshot=Mock(
                return_value={"status": "available", "currentPrice": 2.5}
            ),
        )
        solar_response = {"kind": "solar"}
        house_response = {"kind": "house"}
        battery_response = {"kind": "battery"}
        canonical_grid_response = {"canonical": "grid"}
        grid_flow_response = {
            "kind": "grid-flow",
            "unit": "kWh",
            "series": [],
        }
        grid_price_response = {
            "exportPriceUnit": "CZK/kWh",
            "currentExportPrice": 2.5,
            "exportPricePoints": [
                {
                    "timestamp": "2026-03-20T21:00:00+01:00",
                    "value": 100.0,
                }
            ],
            "importPriceUnit": "CZK/kWh",
            "currentImportPrice": 7.0,
            "importPricePoints": [
                {
                    "timestamp": "2026-03-20T21:00:00+01:00",
                    "value": 200.0,
                }
            ],
        }

        with (
            patch.object(coordinator_module, "build_forecast_rebuild", return_value=rebuild),
            patch.object(
                coordinator_module,
                "GridPriceForecastBuilder",
                return_value=builder_instance,
            ),
            patch.object(
                coordinator_module,
                "build_solar_forecast_response",
                return_value=solar_response,
            ),
            patch.object(
                coordinator_module,
                "build_grid_price_forecast_response",
                return_value=grid_price_response,
            ) as build_grid_price_response,
            patch.object(
                coordinator_module,
                "build_house_forecast_response",
                return_value=house_response,
            ),
            patch.object(
                coordinator_module,
                "build_battery_forecast_response",
                return_value=battery_response,
            ),
            patch.object(
                coordinator_module,
                "build_grid_flow_forecast_snapshot",
                return_value=canonical_grid_response,
            ) as build_grid_snapshot,
            patch.object(
                coordinator_module,
                "build_grid_flow_forecast_response",
                return_value=grid_flow_response,
            ) as build_grid_response,
        ):
            result = await service.get_forecast(forecast_days=1)

        build_grid_price_response.assert_called_once_with(
            {
                "export": {"status": "available", "currentPrice": 2.5},
                "import": {"status": "available", "currentPrice": 7.0},
            },
            forecast_days=1,
        )
        build_grid_snapshot.assert_called_once_with(canonical_battery_forecast)
        build_grid_response.assert_called_once_with(
            canonical_grid_response,
            forecast_days=1,
        )
        self.assertEqual(result["solar"], solar_response)
        self.assertEqual(result["house_consumption"], house_response)
        self.assertEqual(result["battery_capacity"], battery_response)
        self.assertEqual(result["grid"]["kind"], "grid-flow")
        self.assertEqual(result["grid"]["unit"], "kWh")
        self.assertEqual(result["grid"]["currentExportPrice"], 2.5)
        self.assertEqual(result["grid"]["exportPriceUnit"], "CZK/kWh")
        self.assertEqual(
            result["grid"]["exportPricePoints"],
            grid_price_response["exportPricePoints"],
        )
        self.assertEqual(result["grid"]["currentImportPrice"], 7.0)
        self.assertEqual(result["grid"]["importPriceUnit"], "CZK/kWh")
        self.assertEqual(
            result["grid"]["importPricePoints"],
            grid_price_response["importPricePoints"],
        )
        self.assertNotIn("currentPrice", result["grid"])


class CoordinatorOwnedExportPriceChannelTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _builder(source_read: Mock) -> SimpleNamespace:
        """A price builder whose export half is ``source_read``, passed through."""
        return SimpleNamespace(
            build_export_price_snapshot=source_read,
            build=Mock(
                side_effect=lambda **kwargs: {
                    "export": kwargs["export_snapshot"],
                    "import": {},
                }
            ),
        )

    async def test_grid_price_snapshot_is_served_from_the_owned_export_channel(self) -> None:
        service = make_forecast_service()
        owned_channel = {
            "status": "available",
            "unit": "CZK/kWh",
            "currentPrice": 2.5,
            "points": [],
            "schedule": {"2026-03-20T21:00:00+01:00": 2.5},
        }
        source_read = Mock(return_value=owned_channel)
        builder = self._builder(source_read)

        await price_beat(service, builder, REFERENCE_TIME)
        snapshot = service.grid_price_snapshot()

        # The inspector's price rail is a transform of the owned channel, not a
        # second read of the configured entity.
        source_read.assert_called_once_with()
        self.assertIs(builder.build.call_args.kwargs["export_snapshot"], owned_channel)
        self.assertIs(snapshot["export"], owned_channel)

    async def test_the_refresh_beat_re_ingests_and_owns_what_it_reads(self) -> None:
        service = make_forecast_service()
        first = {
            "status": "available",
            "unit": "CZK/kWh",
            "currentPrice": 2.5,
            "points": [],
            "schedule": {"2026-03-20T21:00:00+01:00": 2.5},
        }
        # Same price, different schedule: an attribute-only source update still
        # has to reach the owned channel, or the sensor's published attributes
        # would never move.
        second = {
            "status": "available",
            "unit": "CZK/kWh",
            "currentPrice": 2.5,
            "points": [],
            "schedule": {"2026-03-21T00:00:00+01:00": -0.4},
        }
        builder = self._builder(Mock(side_effect=[first, second]))

        await price_beat(service, builder, REFERENCE_TIME)
        self.assertEqual(
            service.get_grid_export_price_schedule(),
            {"2026-03-20T21:00:00+01:00": 2.5},
        )

        await price_beat(service, builder, REFERENCE_TIME + timedelta(minutes=15))

        self.assertEqual(service.get_grid_export_price_current(), 2.5)
        self.assertEqual(
            service.get_grid_export_price_schedule(),
            {"2026-03-21T00:00:00+01:00": -0.4},
        )
        self.assertIs(builder.build.call_args.kwargs["export_snapshot"], second)


class GridForecastMergeTests(unittest.TestCase):
    def test_combining_grid_flow_and_price_responses_does_not_mutate_sources(self) -> None:
        flow = {"slots": [{"t": 0}], "exportPriceUnit": "old"}
        price = {
            "exportPriceUnit": "EUR",
            "currentExportPrice": 1.0,
            "exportPricePoints": [{"t": 1}],
            "importPriceUnit": "EUR",
            "currentImportPrice": 2.0,
            "importPricePoints": [{"t": 2}],
        }
        merged = {**flow, **price}
        # Overwrites must not bleed back into source dicts
        merged["exportPriceUnit"] = "MUTATED"
        self.assertEqual(price["exportPriceUnit"], "EUR")
        # Slots from the flow response are passed through
        self.assertIs(merged["slots"], flow["slots"])


if __name__ == "__main__":
    unittest.main()
