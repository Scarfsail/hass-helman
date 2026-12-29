"""``TrainingArtifacts``: one adoption plumbing, two adoption policies.

The house profile has an expiry arm and is blanked on a fingerprint change; the
appliance estimates are kept on one and also carry what the shared meters taught.
Both are adopted at setup, again when their job finishes, and refit once Home
Assistant has started when adoption says one is due.
"""

from __future__ import annotations

import asyncio
import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import CoreState

from _fakes import FakeHass, in_memory_stores, learned_member, running_coordinator
from automation_pipeline_support import clock_at_reference_time  # noqa: F401  (autouse)
from custom_components.helman.storage import TRAINING_ARTIFACTS_STORAGE_KEY
from custom_components.helman.training.artifacts import TrainingArtifacts
from custom_components.helman.training.batch import TrainingBatch

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")


def _make_profile_data() -> dict:
    return {
        "schema_version": 1,
        "history_days": 30,
        "non_deferrable": [[1.0, 0.5, 1.5]] * 168,
        "consumers": {},
    }


def _make_section(
    *,
    fingerprint: str = "fp-1",
    trained_at: str = "2026-03-20T03:00:00+01:00",
    last_outcome: str = "profile_trained",
    data: dict | None = -1,  # type: ignore[assignment]
) -> dict:
    return {
        "data": _make_profile_data() if data == -1 else data,
        "fingerprint": fingerprint,
        "trained_at": trained_at,
        "last_outcome": last_outcome,
        "error_reason": None,
    }


def _make_artifacts(
    *,
    house=None,
    appliance=None,
    house_fingerprint: str = "fp-1",
    appliance_fingerprint: str = "ap-1",
    batch=None,
    started: list | None = None,
) -> TrainingArtifacts:
    """Artifacts over a store holding ``house`` and ``appliance`` sections."""
    artifacts = TrainingArtifacts(
        FakeHass(),
        read_house_request=lambda: SimpleNamespace(config_fingerprint=house_fingerprint),
        read_house_fingerprint=lambda: house_fingerprint,
        read_appliance_request=lambda: SimpleNamespace(fingerprint=appliance_fingerprint),
        training_batch=lambda: batch,
        run_when_started=(started if started is not None else []).append,
        on_adopted=AsyncMock(),
    )
    artifacts.store = SimpleNamespace(house_consumption=house, appliance_energy=appliance)
    return artifacts


class HouseProfileAdoptionTests(unittest.TestCase):
    """Which of the three cases a stored profile falls into on startup.

    A config save is a restart, so this one decision covers startup and config
    save both; the setup path refits exactly when this returns a reason.
    """

    def test_a_fresh_matching_profile_triggers_nothing(self) -> None:
        artifacts = _make_artifacts(house=_make_section())

        reason = artifacts.adopt_house_consumption()

        self.assertIsNone(reason)
        self.assertIsNotNone(artifacts.house_profile)
        self.assertEqual(artifacts.house_profile.history_days, 30)
        self.assertEqual(artifacts.house_profile_last_outcome, "profile_trained")

    def test_a_missing_profile_serves_nothing_and_refits(self) -> None:
        artifacts = _make_artifacts(house=None)

        reason = artifacts.adopt_house_consumption()

        self.assertEqual(reason, "no_stored_profile")
        self.assertIsNone(artifacts.house_profile)

    def test_a_fingerprint_stale_profile_is_blanked_and_refitted(self) -> None:
        """G3: the config change has to be visible, so the old answer to a
        question the user has since changed must not be served."""
        artifacts = _make_artifacts(
            house=_make_section(fingerprint="fp-old"), house_fingerprint="fp-new"
        )

        reason = artifacts.adopt_house_consumption()

        self.assertEqual(reason, "config_changed")
        self.assertIsNone(artifacts.house_profile)

    def test_a_profile_older_than_48h_keeps_serving_while_it_refits(self) -> None:
        artifacts = _make_artifacts(
            house=_make_section(trained_at="2026-03-17T03:00:00+01:00")
        )

        reason = artifacts.adopt_house_consumption()

        self.assertEqual(reason, "profile_expired")
        self.assertIsNotNone(artifacts.house_profile)

    def test_an_unreadable_profile_is_treated_as_missing(self) -> None:
        artifacts = _make_artifacts(house=_make_section(data={"schema_version": 99}))

        reason = artifacts.adopt_house_consumption()

        self.assertEqual(reason, "unreadable_profile")
        self.assertIsNone(artifacts.house_profile)

    def test_a_failed_refit_keeps_serving_and_carries_its_outcome(self) -> None:
        """The store preserved the previous fit; it is adopted and the failure
        reported so the banner can name it."""
        artifacts = _make_artifacts(house=_make_section(last_outcome="training_failed"))

        reason = artifacts.adopt_house_consumption()

        self.assertIsNone(reason)
        self.assertIsNotNone(artifacts.house_profile)
        self.assertEqual(artifacts.house_profile_last_outcome, "training_failed")


class ApplianceEnergyAdoptionPolicyTests(unittest.TestCase):
    """The other policy: no expiry arm, and a stale fingerprint blanks nothing."""

    def test_a_stale_fingerprint_keeps_the_estimates_and_the_shared_meters(self) -> None:
        shared_meters = {
            "sensor.breaker": {
                "idle_kw": 0.0,
                "members": {"ac-1": learned_member("climate.ac_1", 1.2)},
            }
        }
        artifacts = _make_artifacts(
            appliance={
                "data": {"dishwasher": 0.83},
                "fingerprint": "ap-old",
                "shared_meters": shared_meters,
            }
        )

        reason = artifacts.adopt_appliance_energy()

        self.assertEqual(reason, "config_changed")
        self.assertEqual(artifacts.appliance_energy_estimates, {"dishwasher": 0.83})
        self.assertEqual(artifacts.shared_meters, shared_meters)

    def test_the_weights_of_an_older_version_have_no_effect(self) -> None:
        artifacts = _make_artifacts(
            appliance={
                "data": {"dishwasher": 0.83},
                "fingerprint": "ap-old",
                "shared_meter_weights": {"ac-1": 3.4},
            }
        )

        reason = artifacts.adopt_appliance_energy()

        self.assertEqual(reason, "config_changed")
        self.assertEqual(artifacts.appliance_energy_estimates, {"dishwasher": 0.83})
        self.assertEqual(artifacts.shared_meters, {})

    def test_an_old_matching_section_needs_no_refit(self) -> None:
        artifacts = _make_artifacts(
            appliance={
                "data": {"dishwasher": 0.83},
                "fingerprint": "ap-1",
                "trained_at": "2025-01-01T03:00:00+01:00",
            }
        )

        self.assertIsNone(artifacts.adopt_appliance_energy())


class AdoptionPlumbingTests(unittest.IsolatedAsyncioTestCase):
    """What both policies share: the refit, the trained hook and the reload."""

    async def test_a_due_refit_runs_its_own_batch_job_once_started(self) -> None:
        runs: list[tuple[str, str]] = []

        async def _run(job, *, reason):
            runs.append((job, reason))

        batch = SimpleNamespace(
            async_run_house_consumption=lambda *, reason: _run("house", reason=reason),
            async_run_appliance_energy=lambda *, reason: _run("appliance", reason=reason),
        )
        started: list = []
        artifacts = _make_artifacts(batch=batch, started=started)

        artifacts.adopt_house_consumption()
        artifacts.adopt_appliance_energy()
        self.assertEqual(runs, [])
        for factory in started:
            await factory()

        self.assertEqual(
            runs,
            [("house", "no_stored_profile"), ("appliance", "no_stored_estimates")],
        )

    async def test_a_finished_job_is_adopted_before_the_one_hook_runs(self) -> None:
        seen: list = []

        async def _on_adopted(reason: str) -> None:
            seen.append(
                (
                    reason,
                    artifacts.house_profile is not None,
                    dict(artifacts.appliance_energy_estimates),
                )
            )

        def _unreadable_request():
            raise RuntimeError("config is broken")

        appliance_reads = iter([_unreadable_request])

        def _appliance_request():
            # The run's read fails; adoption then reads the fingerprint.
            return next(appliance_reads, lambda: SimpleNamespace(fingerprint="ap-1"))()

        # Each job's run fails: the store keeps the section it already held,
        # and that is what the finished job adopts.
        documents = {
            TRAINING_ARTIFACTS_STORAGE_KEY: {
                "version": 1,
                "house_consumption": _make_section(),
                "appliance_energy": {"data": {"pump": 0.4}, "fingerprint": "ap-1"},
            }
        }
        self.enterContext(in_memory_stores(documents))
        artifacts = TrainingArtifacts(
            FakeHass(),
            read_house_request=_unreadable_request,
            read_house_fingerprint=lambda: "fp-1",
            read_appliance_request=_appliance_request,
            training_batch=lambda: None,
            run_when_started=lambda _factory: None,
            on_adopted=_on_adopted,
        )
        await artifacts.async_load()

        with self.assertLogs(level="ERROR"):
            await artifacts.house_consumption_job.async_train()
            await artifacts.appliance_energy_job.async_train()

        self.assertEqual(
            seen,
            [
                ("house_profile_trained", True, {}),
                ("appliance_energy_trained", True, {"pump": 0.4}),
            ],
        )

    async def test_an_adoption_after_unload_does_not_refresh_the_forecast(self) -> None:
        hass = FakeHass()
        hass.state = CoreState.starting
        coordinator = await self.enterAsyncContext(running_coordinator(_hass=hass))
        refresh = self.enterContext(
            patch.object(coordinator.forecast, "async_refresh", AsyncMock())
        )
        await coordinator.async_unload()

        # A run that outlived the unload finishes.
        await coordinator.training.house_consumption_job.async_train()

        refresh.assert_not_awaited()

    async def test_a_reload_adopts_both_sections_and_schedules_no_refit(self) -> None:
        started: list = []
        artifacts = _make_artifacts(
            batch=SimpleNamespace(), started=started, house_fingerprint="fp-new"
        )
        artifacts.store.async_load = AsyncMock()
        artifacts.store.house_consumption = _make_section()
        artifacts.store.appliance_energy = {"data": {"pump": 0.4}, "fingerprint": "x"}

        await artifacts.async_reload()

        artifacts.store.async_load.assert_awaited_once()
        self.assertIsNone(artifacts.house_profile)
        self.assertEqual(artifacts.appliance_energy_estimates, {"pump": 0.4})
        self.assertEqual(started, [])


class HouseProfileRefitDeferralTests(unittest.IsolatedAsyncioTestCase):
    """The startup refit waits for Home Assistant to finish starting.

    Regression guard. Run during ``async_setup``, the fit can read the house
    energy entity before its own integration has registered it, record
    ``entity_missing``, and leave the house forecast unavailable until the next
    nightly run. Observed live: the entity turned up about eighty seconds after
    setup.
    """

    async def _starting(self):
        """A coordinator set up while Home Assistant starts, with no stored profile."""
        self.refit = self.enterContext(
            patch.object(TrainingBatch, "async_run_house_consumption", autospec=True)
        )
        hass = FakeHass()
        hass.state = CoreState.starting
        coordinator = await self.enterAsyncContext(running_coordinator(_hass=hass))
        return coordinator, hass

    def _refit_reasons(self) -> list[str]:
        return [call.kwargs["reason"] for call in self.refit.await_args_list]

    async def test_the_refit_does_not_run_before_home_assistant_has_started(self) -> None:
        _coordinator, hass = await self._starting()

        self.assertEqual(self._refit_reasons(), [])

        hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        await asyncio.sleep(0)

        self.assertEqual(self._refit_reasons(), ["no_stored_profile"])

    async def test_the_registration_is_unsubscribed_on_teardown(self) -> None:
        coordinator, hass = await self._starting()

        await coordinator.async_unload()
        hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        await asyncio.sleep(0)

        self.assertEqual(self._refit_reasons(), [])

    def test_no_batch_means_no_registration(self) -> None:
        started: list = []
        artifacts = _make_artifacts(batch=None, started=started)

        artifacts.adopt_house_consumption()

        self.assertEqual(started, [])

if __name__ == "__main__":
    unittest.main()
