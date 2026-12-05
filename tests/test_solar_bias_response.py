from __future__ import annotations

import unittest
from datetime import datetime
from unittest.mock import AsyncMock, patch

from _fakes import FakeStorage, make_forecast_service, stored_house_snapshot

from custom_components.helman.forecast import service as coordinator_module
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_bias_correction import response as response_module

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")
HOUSE_CONFIG = {
    "energy_nodes": {
        "house": {"forecast": {"total_energy_entity_id": "sensor.house_total"}}
    }
}


class SolarBiasResponseTests(unittest.TestCase):
    def test_payload_reports_an_applied_correction_with_its_explainability(self) -> None:
        """The shape the card reads off ``solar.biasCorrection``."""
        adjustment_result = models.SolarBiasAdjustmentResult(
            status="applied",
            effective_variant="adjusted",
            adjusted_points=[],
            explainability=models.SolarBiasExplainability(
                fallback_reason=None,
                trained_at="2026-03-20T03:00:00+01:00",
                usable_days=5,
                dropped_days=1,
                omitted_slot_count=2,
                factor_min=0.5,
                factor_max=1.5,
                factor_median=1.0,
                error=None,
            ),
        )

        payload = response_module.build_bias_correction_payload(adjustment_result)

        self.assertEqual(
            payload,
            {
                "status": "applied",
                "effectiveVariant": "adjusted",
                "explainability": {
                    "fallbackReason": None,
                    "trainedAt": "2026-03-20T03:00:00+01:00",
                    "usableDays": 5,
                    "droppedDays": 1,
                    "omittedSlotCount": 2,
                    "factorSummary": {
                        "min": 0.5,
                        "max": 1.5,
                        "median": 1.0,
                    },
                },
            },
        )

    def test_payload_surfaces_the_fallback_reason_and_error_when_training_failed(
        self,
    ) -> None:
        adjustment_result = models.SolarBiasAdjustmentResult(
            status="training_failed",
            effective_variant="raw",
            adjusted_points=[],
            explainability=models.SolarBiasExplainability(
                fallback_reason="profile_unavailable",
                trained_at="2026-03-20T03:00:00+01:00",
                usable_days=0,
                dropped_days=3,
                omitted_slot_count=0,
                factor_min=None,
                factor_max=None,
                factor_median=None,
                error="boom",
            ),
        )

        payload = response_module.build_bias_correction_payload(adjustment_result)

        self.assertEqual(payload["status"], "training_failed")
        self.assertEqual(payload["effectiveVariant"], "raw")
        self.assertEqual(
            payload["explainability"]["fallbackReason"], "profile_unavailable"
        )
        self.assertEqual(payload["explainability"]["error"], "boom")

    def test_payload_omits_error_when_there_was_none(self) -> None:
        """``error`` is only present when there is one to report."""
        adjustment_result = models.SolarBiasAdjustmentResult(
            status="applied",
            effective_variant="adjusted",
            adjusted_points=[],
            explainability=models.SolarBiasExplainability(
                fallback_reason=None,
                trained_at=None,
                usable_days=1,
                dropped_days=0,
                omitted_slot_count=0,
                factor_min=None,
                factor_max=None,
                factor_median=None,
                error=None,
            ),
        )

        payload = response_module.build_bias_correction_payload(adjustment_result)

        self.assertNotIn("error", payload["explainability"])

    def test_payload_falls_back_to_zeroes_without_explainability(self) -> None:
        adjustment_result = models.SolarBiasAdjustmentResult(
            status="unavailable",
            effective_variant="raw",
            adjusted_points=[],
            explainability=None,
        )

        payload = response_module.build_bias_correction_payload(adjustment_result)

        self.assertEqual(
            payload["explainability"],
            {
                "fallbackReason": None,
                "trainedAt": None,
                "usableDays": 0,
                "droppedDays": 0,
                "omittedSlotCount": 0,
                "factorSummary": {"min": None, "max": None, "median": None},
            },
        )


class CoordinatorSolarBiasResponseTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        from homeassistant.util import dt as dt_util

        patcher = patch.object(dt_util, "now", return_value=REFERENCE_TIME)
        patcher.start()
        self.addCleanup(patcher.stop)

    async def _forecast_from_stored(self, points: list[dict]):
        """``get_forecast`` over stored snapshots whose solar points are ``points``.

        Returns the snapshot the solar response was built from.
        """
        solar_snapshot = {
            "status": "available",
            "generatedAt": REFERENCE_TIME.isoformat(),
            "points": points,
            "rawPoints": [
                {"timestamp": "2026-03-20T21:00:00+01:00", "value": 10.0},
            ],
        }
        service = make_forecast_service(
            storage=FakeStorage(
                config=HOUSE_CONFIG,
                forecast_snapshot=stored_house_snapshot(
                    HOUSE_CONFIG, generatedAt=REFERENCE_TIME.isoformat()
                ),
                solar_forecast_snapshot=solar_snapshot,
            )
        )
        solar_response = {"kind": "solar"}
        with (
            patch.object(service, "async_refresh", AsyncMock()) as refresh,
            patch.object(
                coordinator_module,
                "build_solar_forecast_response",
                return_value=solar_response,
            ) as build_solar,
        ):
            result = await service.get_forecast(forecast_days=1)

        # Served from what is stored: a read never refreshes.
        refresh.assert_not_awaited()
        self.assertEqual(result["solar"], solar_response)
        return build_solar.call_args.args[0]

    async def test_get_forecast_uses_cached_adjusted_solar_points_when_bias_snapshot_exists(self) -> None:
        adjusted = [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 20.0}]

        built_from = await self._forecast_from_stored(adjusted)

        self.assertEqual(built_from["points"], adjusted)
        self.assertEqual(
            built_from["rawPoints"],
            [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 10.0}],
        )

    async def test_get_forecast_falls_back_to_cached_raw_points_without_bias_snapshot(self) -> None:
        raw = [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 10.0}]

        built_from = await self._forecast_from_stored(raw)

        self.assertEqual(built_from["points"], raw)


if __name__ == "__main__":
    unittest.main()
