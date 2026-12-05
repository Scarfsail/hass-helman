"""Tests for SolarBiasTrainingJob and coordinator callback wiring (issue #579)."""

from __future__ import annotations

import asyncio
import importlib
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from homeassistant.core import CoreState

from _fakes import (
    DummyStore,
    FakeHass,
    FakeStorage,
    running_coordinator,
    solar_bias_config,
    stored_bias_document,
)

service_mod = importlib.import_module(
    "custom_components.helman.solar_bias_correction.service"
)
models = importlib.import_module(
    "custom_components.helman.solar_bias_correction.models"
)
const = importlib.import_module("custom_components.helman.const")
dt_util = importlib.import_module("homeassistant.util.dt")
solar_bias_mod = importlib.import_module(
    "custom_components.helman.training.solar_bias"
)
SolarBiasTrainingJob = solar_bias_mod.SolarBiasTrainingJob


class SolarBiasTrainingJobTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.SolarBiasTrainingJob = SolarBiasTrainingJob

    async def test_async_train_returns_the_services_outcome_and_calls_on_trained(
        self,
    ) -> None:
        # A failure the service caught itself is an outcome like any other.
        for last_outcome in ("profile_trained", "insufficient_history", "training_failed"):
            with self.subTest(last_outcome=last_outcome):
                service = MagicMock()
                service.async_train = AsyncMock(
                    return_value={"lastOutcome": last_outcome}
                )
                on_trained = AsyncMock()

                job = self.SolarBiasTrainingJob(service, on_trained=on_trained)
                outcome = await job.async_train()

                self.assertEqual(outcome, last_outcome)
                service.async_train.assert_awaited_once()
                on_trained.assert_awaited_once()

    async def test_async_train_disabled_returns_skipped_and_skips_callback(self) -> None:
        service = MagicMock()
        service.async_train = AsyncMock(
            side_effect=service_mod.BiasNotConfiguredError("disabled")
        )
        on_trained = AsyncMock()

        job = self.SolarBiasTrainingJob(service, on_trained=on_trained)
        outcome = await job.async_train()

        self.assertEqual(outcome, "skipped_disabled")
        service.async_train.assert_awaited_once()
        on_trained.assert_not_awaited()

    async def test_async_train_propagates_unexpected_exception(self) -> None:
        service = MagicMock()
        service.async_train = AsyncMock(side_effect=RuntimeError("disk error"))
        on_trained = AsyncMock()

        job = self.SolarBiasTrainingJob(service, on_trained=on_trained)
        with self.assertRaises(RuntimeError):
            await job.async_train()

        service.async_train.assert_awaited_once()
        on_trained.assert_not_awaited()

    async def test_async_train_without_on_trained_callback(self) -> None:
        service = MagicMock()
        service.async_train = AsyncMock(
            return_value={"lastOutcome": "profile_trained"}
        )

        job = self.SolarBiasTrainingJob(service)
        outcome = await job.async_train()

        self.assertEqual(outcome, "profile_trained")
        service.async_train.assert_awaited_once()


_TRAINED_METADATA = dict(
    trained_at="2026-04-25T03:00:00+02:00",
    training_config_fingerprint=service_mod.compute_fingerprint(
        models.read_bias_config(solar_bias_config())
    ),
    usable_days=10,
    dropped_days=[],
    omitted_slot_count=0,
    last_outcome="profile_trained",
    error_reason=None,
)


def _trained_outcome(factor: float, slot: str) -> models.TrainingOutcome:
    return models.TrainingOutcome(
        profile=models.SolarBiasProfile(factors={slot: factor}, omitted_slots=[]),
        metadata=models.SolarBiasMetadata(
            **_TRAINED_METADATA,
            factor_min=factor,
            factor_max=factor,
            factor_median=factor,
        ),
        explainability=None,
    )


class CoordinatorSolarBiasCallbackTests(unittest.IsolatedAsyncioTestCase):
    async def _running(self, documents: dict | None = None):
        """A set-up coordinator whose forecast refreshes are recorded, not run.

        Home Assistant is still starting, so no startup training runs.
        """
        hass = FakeHass()
        hass.state = CoreState.starting
        coordinator = await self.enterAsyncContext(
            running_coordinator(
                _hass=hass,
                _storage=FakeStorage(config=solar_bias_config()),
                documents={} if documents is None else documents,
            )
        )
        hass.bus.fired.clear()
        self.refreshes: list[str] = []

        async def _record_refresh(*, reason: str, **_kwargs) -> None:
            self.refreshes.append(f"{reason}:{len(hass.bus.fired)}")
            # The rebuild reads the adjusted forecast, as a real one does.
            coordinator.solar_bias_service.build_adjustment_result([], dt_util.now(), [])

        self.enterContext(
            patch.object(
                coordinator.forecast, "async_refresh", AsyncMock(side_effect=_record_refresh)
            )
        )
        return coordinator, hass

    def _solar_bias_events(self, hass) -> int:
        return hass.bus.fired.count((const.EVENT_DATA_CHANGED, {"kind": "solar_bias"}))

    async def test_finished_solar_bias_run_triggers_forecast_refresh_and_data_changed(
        self,
    ) -> None:
        """A finished run that changes the status rebuilds once, then announces
        it once as data_changed{solar_bias}; no bus event of its own."""
        coordinator, hass = await self._running()

        with (
            patch.object(service_mod, "load_trainer_samples", AsyncMock(return_value=[])),
            patch.object(service_mod, "load_actuals_window", AsyncMock(return_value=[])),
            patch.object(
                hass,
                "async_add_executor_job",
                AsyncMock(return_value=_trained_outcome(1.2, "08:00")),
            ),
        ):
            await coordinator.training_batch.async_run_solar_bias(reason="manual")

        self.assertEqual(coordinator.solar_bias_service.metadata.last_outcome, "profile_trained")
        self.assertEqual(self.refreshes, ["solar_bias_trained:0"])
        self.assertEqual(self._solar_bias_events(hass), 1)
        for event_name, _ in hass.bus.fired:
            self.assertNotIn("helman_solar_bias", event_name)

    async def test_a_status_change_without_a_sync_rebuilds_on_the_next_build(
        self,
    ) -> None:
        """A run whose saves both fail changes the status without syncing it, so
        the next adjusted build announces it: one rebuild, one data_changed."""
        from homeassistant.helpers.storage import Store

        coordinator, hass = await self._running()

        with (
            patch.object(service_mod, "load_trainer_samples", AsyncMock(return_value=[])),
            patch.object(service_mod, "load_actuals_window", AsyncMock(return_value=[])),
            patch.object(
                hass,
                "async_add_executor_job",
                AsyncMock(return_value=_trained_outcome(1.2, "08:00")),
            ),
            patch.object(Store, "async_save", AsyncMock(side_effect=OSError("disk full"))),
        ):
            await coordinator.training_batch.async_run_solar_bias(reason="manual")

        service = coordinator.solar_bias_service
        self.assertEqual(service.metadata.last_outcome, "training_failed")
        self.assertEqual(self.refreshes, [])
        self.assertEqual(self._solar_bias_events(hass), 0)
        hass.bus.fired.clear()

        service.build_adjustment_result([], dt_util.now(), [])
        await asyncio.sleep(0)

        # The rebuild is started before the announcement, and runs after it.
        self.assertEqual(self.refreshes, ["solar_bias_changed:1"])
        self.assertEqual(hass.bus.fired, [(const.EVENT_DATA_CHANGED, {"kind": "solar_bias"})])

    async def test_startup_build_does_not_trigger_spurious_status_changed(
        self,
    ) -> None:
        """Startup async_setup initialises status so the first forecast build

        does not trigger a spurious on_status_changed.
        """
        hass = FakeHass()
        bias_cfg = models.read_bias_config({})
        store = DummyStore()
        store.profile = {
            "profile": {"factors": {"08:00": 1.2}, "omitted_slots": []},
            "metadata": {
                "trained_at": "2026-04-25T03:00:00+02:00",
                "training_config_fingerprint": service_mod.compute_fingerprint(bias_cfg),
                "usable_days": 10,
                "dropped_days": [],
                "factor_min": 1.2,
                "factor_max": 1.2,
                "factor_median": 1.2,
                "omitted_slot_count": 0,
                "last_outcome": "profile_trained",
                "error_reason": None,
            },
        }
        on_status_changed = MagicMock()
        service = service_mod.SolarBiasCorrectionService(
            hass,
            store,
            bias_cfg,
            on_status_changed=on_status_changed,
        )
        await service.async_setup()

        service.build_adjustment_result([], dt_util.now(), [])

        on_status_changed.assert_not_called()

    async def test_on_solar_bias_trained_noop_when_coordinator_unloaded(self) -> None:
        """A run that finishes after an unload neither refreshes nor announces."""
        coordinator, hass = await self._running()

        async def _train_then_unload():
            # A config save reloads Helman while the run is in flight.
            await coordinator.async_unload()
            return {"lastOutcome": "profile_trained"}

        with patch.object(
            coordinator.solar_bias_service,
            "async_train",
            AsyncMock(side_effect=_train_then_unload),
        ):
            await coordinator.training_batch.async_run_solar_bias(reason="manual")

        self.assertEqual(self.refreshes, [])
        self.assertEqual(self._solar_bias_events(hass), 0)

    async def test_async_reload_training_artifacts_reloads_solar_bias_service(
        self,
    ) -> None:
        """async_reload_training_artifacts makes the solar bias service reload its store."""
        documents: dict = {}
        coordinator, hass = await self._running(documents)
        self.assertIsNone(coordinator.solar_bias_service.profile)

        # A superseded coordinator's run wrote a profile.
        outcome = _trained_outcome(1.25, "10:00")
        documents[const.SOLAR_BIAS_STORAGE_KEY] = stored_bias_document(
            outcome.metadata, outcome.profile
        )

        await coordinator.async_reload_training_artifacts()

        service = coordinator.solar_bias_service
        self.assertEqual(service.profile.factors, {"10:00": 1.25})
        self.assertEqual(service.metadata.last_outcome, "profile_trained")
        # data_changed fires only after the forecast refresh completed.
        self.assertEqual(self.refreshes, ["training_artifacts_reloaded:0"])
        self.assertEqual(
            hass.bus.fired,
            [(const.EVENT_DATA_CHANGED, {"kind": "solar_bias"})],
        )
