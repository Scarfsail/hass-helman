from __future__ import annotations

import asyncio
import unittest
from datetime import datetime
from unittest.mock import patch

from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import CoreState

from _fakes import (
    FakeHass,
    FakeStorage,
    make_forecast_service,
    running_coordinator,
    stored_house_snapshot,
    warm_pipeline,
)
from automation_pipeline_support import clock_at_reference_time  # noqa: F401  (autouse)
from custom_components.helman.forecast.service import ForecastService

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")
HOUSE_CONFIG = {
    "energy_nodes": {
        "house": {"forecast": {"total_energy_entity_id": "sensor.house_total"}}
    }
}
CURRENT_SLOT = "2026-03-20T21:15:00+01:00"


def _service(snapshot: dict | None):
    """A forecast service that loaded ``snapshot`` as its stored house forecast."""
    return make_forecast_service(
        storage=FakeStorage(config=HOUSE_CONFIG, forecast_snapshot=snapshot)
    )


class CoordinatorHouseForecastTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _base_load_snapshot() -> dict:
        return stored_house_snapshot(
            HOUSE_CONFIG,
            currentSlot={"timestamp": CURRENT_SLOT, "nonDeferrable": {"value": 0.2}},
        )

    def test_a_stored_snapshot_without_a_canonical_slot_is_not_served(self) -> None:
        snapshot = self._base_load_snapshot()
        del snapshot["sourceGranularityMinutes"]

        self.assertIsNone(_service(snapshot).get_house_consumption_forecast_current_w())

    def test_a_stored_snapshot_of_the_canonical_slot_shape_is_served(self) -> None:
        service = _service(self._base_load_snapshot())

        self.assertEqual(service.get_house_consumption_forecast_current_w(), 800.0)

    async def test_current_w_uses_adjusted_nondeferrable_not_deferrable_band(self) -> None:
        # The current slot covers 21:16 (the stubbed now); its adjusted
        # nonDeferrable already carries scheduled appliance demand (0.6 kWh).
        # The deferrableConsumers band and the unadjusted snapshot must be ignored.
        service = _service(
            stored_house_snapshot(
                HOUSE_CONFIG,
                currentSlot={
                    "timestamp": CURRENT_SLOT,
                    "nonDeferrable": {"value": 0.2},
                    "deferrableConsumers": [{"value": 0.3}],
                },
                series=[],
            )
        )
        await warm_pipeline(
            service,
            adjusted_house_forecast={
                "status": "available",
                "currentSlot": {
                    "timestamp": CURRENT_SLOT,
                    "nonDeferrable": {"value": 0.6},
                    "deferrableConsumers": [{"value": 0.9}],
                },
                "series": [],
            },
        )

        # 0.6 kWh over a 15-min slot -> 0.6 * 1000 / 0.25 = 2400 W.
        self.assertEqual(service.get_house_consumption_forecast_current_w(), 2400.0)

    def test_current_w_falls_back_to_base_load_when_pipeline_cold(self) -> None:
        # With no pipeline, the sensor reports the unadjusted base load only,
        # never base + deferrableConsumers.
        service = _service(
            stored_house_snapshot(
                HOUSE_CONFIG,
                currentSlot={
                    "timestamp": CURRENT_SLOT,
                    "nonDeferrable": {"value": 0.2},
                    "deferrableConsumers": [{"value": 0.3}],
                },
                series=[],
            )
        )

        # 0.2 kWh base load only -> 0.2 * 1000 / 0.25 = 800 W (not 2000 W).
        self.assertEqual(service.get_house_consumption_forecast_current_w(), 800.0)


class StartupForecastRefreshDeferralTests(unittest.IsolatedAsyncioTestCase):
    """The startup forecast refresh waits for Home Assistant to finish starting.

    Regression guard for #30. Run during ``async_setup``, the solar half reads
    its points off the forecast provider's daily energy entities before that
    integration has registered them, comes back ``unavailable`` with no points,
    and -- before the degraded-rebuild guard -- overwrote the persisted snapshot
    with an empty one.
    """

    async def _running(self, state: CoreState):
        """A set-up coordinator in a Home Assistant in ``state``; its refreshes recorded."""
        self.refresh = self.enterContext(
            patch.object(ForecastService, "async_refresh", autospec=True)
        )
        hass = FakeHass()
        hass.state = state
        coordinator = await self.enterAsyncContext(running_coordinator(_hass=hass))
        return coordinator, hass

    def _refresh_reasons(self) -> list[str]:
        return [call.kwargs["reason"] for call in self.refresh.await_args_list]

    async def test_the_refresh_does_not_run_before_home_assistant_has_started(self) -> None:
        _coordinator, hass = await self._running(CoreState.starting)

        self.assertEqual(self._refresh_reasons(), [])

        hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        await asyncio.sleep(0)

        self.assertEqual(self._refresh_reasons(), ["startup"])

    async def test_an_already_running_home_assistant_refreshes_at_once(self) -> None:
        """A config save reloads the entry while HA runs -- G3 is unaffected."""
        await self._running(CoreState.running)
        await asyncio.sleep(0)

        self.assertEqual(self._refresh_reasons(), ["startup"])

    async def test_the_registration_is_unsubscribed_on_teardown(self) -> None:
        coordinator, hass = await self._running(CoreState.starting)

        await coordinator.async_unload()
        hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        await asyncio.sleep(0)

        self.assertEqual(self._refresh_reasons(), [])


class ForecastStalenessTests(unittest.IsolatedAsyncioTestCase):
    async def _house_staleness(self, **snapshot_fields) -> dict:
        """The house forecast's staleness as ``get_forecast`` reports it."""
        service = _service(
            stored_house_snapshot(
                HOUSE_CONFIG, generatedAt=REFERENCE_TIME.isoformat(), **snapshot_fields
            )
        )
        result = await service.get_forecast(forecast_days=1)
        return result["house_consumption"]["staleness"]

    async def test_a_healthy_outcome_leaves_the_age_rule_alone(self) -> None:
        staleness = await self._house_staleness(lastOutcome="profile_trained")

        self.assertFalse(staleness["isStale"])
        self.assertIsNone(staleness["reason"])

    async def test_each_failing_outcome_has_its_own_localizable_reason(self) -> None:
        for last_outcome, days, expected_reason in (
            ("insufficient_history", 3, "house_profile_insufficient_history"),
            ("insufficient_history", 14, "house_profile_lost_to_modes"),
            ("entity_missing", 3, "house_profile_entity_missing"),
            ("training_failed", 3, "house_profile_training_failed"),
        ):
            with self.subTest(last_outcome=last_outcome, days=days):
                # A fresh snapshot: the failing outcome wins over its age.
                staleness = await self._house_staleness(
                    lastOutcome=last_outcome, historyDaysAvailable=days
                )

                self.assertTrue(staleness["isStale"])
                self.assertEqual(staleness["reason"], expected_reason)
                # The numeric detail lives in the hint, because ``localize``
                # takes no interpolation parameters.
                self.assertTrue(staleness["hint"])


if __name__ == "__main__":
    unittest.main()
