"""``helman/training/status`` and ``helman/training/train_now``.

Runs against the real coordinator assembler, the real training store and the
real bias service -- the point is that the status reads the record honestly,
so faking the record would test nothing.
"""

from __future__ import annotations

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from homeassistant.core import CoreState
from homeassistant.exceptions import Unauthorized

from _fakes import FakeConnection as SharedFakeConnection
from _fakes import (
    DISHWASHER_POWER,
    DISHWASHER_SWITCH,
    KITCHEN_ENERGY,
    KITCHEN_LEARNED,
    KITCHEN_POWER,
    FakeHass,
    FakeState,
    FakeStorage,
    LiveTicks,
    kitchen_config,
    learned_member,
    loaded_config_entries,
    running_coordinator,
    solar_bias_config,
    stored_bias_document,
)
from custom_components.helman import const
from custom_components.helman import coordinator as coordinator_module
from custom_components.helman import shared_meter_fit
from custom_components.helman import storage as storage_module
from custom_components.helman import websockets as websockets_module
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_bias_correction import service as service_module
from custom_components.helman.training import appliance_energy as appliance_module
from custom_components.helman.training import house_consumption as house_module
from custom_components.helman.training import websocket as training_ws

TRAINED_AT = "2026-08-01T03:00:00+02:00"
HOUSE_FP = "house-fp"
APPLIANCE_FP = "appliance-fp"


class FakeConnection(SharedFakeConnection):
    def __init__(self, *, is_admin: bool = True) -> None:
        super().__init__()
        self.user = SimpleNamespace(is_admin=is_admin)



def _section(last_outcome: str, **overrides) -> dict:
    return {
        "data": {"schema_version": 1},
        "fingerprint": HOUSE_FP,
        "trained_at": TRAINED_AT,
        "last_attempt_at": TRAINED_AT,
        "last_outcome": last_outcome,
        "error_reason": None,
        **overrides,
    }


def _bias_metadata(last_outcome: str, **overrides) -> models.SolarBiasMetadata:
    return models.SolarBiasMetadata(
        **{
            "trained_at": TRAINED_AT,
            "training_config_fingerprint": service_module.compute_fingerprint(
                models.read_bias_config(solar_bias_config())
            ),
            "usable_days": 12,
            "dropped_days": [],
            "factor_min": 1.1,
            "factor_max": 1.1,
            "factor_median": 1.1,
            "omitted_slot_count": 0,
            "last_outcome": last_outcome,
            "last_attempt_at": TRAINED_AT,
            **overrides,
        }
    )


def _bias_profile() -> models.SolarBiasProfile:
    return models.SolarBiasProfile(factors={"12:00": 1.1}, omitted_slots=[])


class _StubJob:
    def __init__(self, outcome: str) -> None:
        self.outcome = outcome
        self.calls = 0

    async def async_train(self) -> str:
        self.calls += 1
        return self.outcome


async def _make_coordinator(
    test,
    *,
    training=None,
    bias=None,
    config=None,
    documents=None,
    hass=None,
    house_job=None,
    appliance_job=None,
    house_profile=None,
    appliance_estimates=None,
):
    """A set-up coordinator whose stores hold ``training`` sections and ``bias``.

    The house and appliance jobs are stubs unless given; ``documents`` is the
    in-memory storage, shared when two coordinators should see one disk.
    """
    documents = {} if documents is None else documents
    documents.setdefault(
        storage_module.TRAINING_ARTIFACTS_STORAGE_KEY, {"version": 1, **(training or {})}
    )
    if bias is not None:
        documents[const.SOLAR_BIAS_STORAGE_KEY] = bias

    def prepare(coordinator) -> None:
        coordinator.training.house_consumption_job = house_job or _StubJob("profile_trained")
        coordinator.training.appliance_energy_job = appliance_job or _StubJob(
            "estimates_trained"
        )

    hass = FakeHass() if hass is None else hass
    # Home Assistant still starting: the startup training runs wait for it,
    # so only what a test asks for runs.
    hass.state = CoreState.starting
    coordinator = await test.enterAsyncContext(
        running_coordinator(
            _hass=hass,
            _storage=FakeStorage(config=solar_bias_config() if config is None else config),
            documents=documents,
            prepare=prepare,
        )
    )
    coordinator.training.house_profile = house_profile
    coordinator.training.appliance_energy_estimates = appliance_estimates or {}
    coordinator.training.read_house_request = lambda: SimpleNamespace(
        config_fingerprint=HOUSE_FP
    )
    coordinator.training.read_appliance_request = lambda: SimpleNamespace(
        fingerprint=APPLIANCE_FP
    )
    hass.bus.fired.clear()
    return coordinator


def _hass(coordinator) -> SimpleNamespace:
    return SimpleNamespace(data={}, config_entries=loaded_config_entries(coordinator))


def _reload(hass, coordinator) -> None:
    """Swap the entry's runtime data, as a reload of the entry does."""
    hass.config_entries.entries[0].runtime_data = coordinator


def _status(coordinator, *, is_admin: bool = True):
    connection = FakeConnection(is_admin=is_admin)
    training_ws.ws_get_training_status(
        _hass(coordinator), connection, {"id": 1, "type": "helman/training/status"}
    )
    return connection


def _job(payload: dict, job_id: str) -> dict:
    return next(job for job in payload["jobs"] if job["id"] == job_id)


async def _train_now(coordinator, *, job=None, is_admin: bool = True):
    connection = FakeConnection(is_admin=is_admin)
    msg = {"id": 1, "type": "helman/training/train_now"}
    if job is not None:
        msg["job"] = job
    await training_ws.ws_train_now.__wrapped__.__wrapped__(_hass(coordinator), connection, msg)
    return connection


async def _train_now_with_hass(hass, *, job=None):
    connection = FakeConnection()
    msg = {"id": 1, "type": "helman/training/train_now"}
    if job is not None:
        msg["job"] = job
    await training_ws.ws_train_now.__wrapped__.__wrapped__(hass, connection, msg)
    return connection


class TrainingStatusTests(unittest.IsolatedAsyncioTestCase):
    def _payload(self, coordinator) -> dict:
        connection = _status(coordinator)
        self.assertEqual(connection.errors, [])
        return connection.results[0][1]

    async def test_every_job_is_reported_in_batch_order(self) -> None:
        payload = self._payload(await _make_coordinator(self))

        self.assertEqual(
            [job["id"] for job in payload["jobs"]],
            ["solar_bias", "house_consumption", "appliance_energy"],
        )
        self.assertFalse(payload["isRunning"])
        self.assertIsNone(payload["currentJob"])
        self.assertFalse(payload["anyFailed"])

    async def test_appliance_not_configured_is_idle_and_not_a_failure(self) -> None:
        training = dict(
            appliance_energy=_section(
                "not_configured",
                data={},
                fingerprint=APPLIANCE_FP,
                failed_appliances={},
            )
        )
        payload = self._payload(await _make_coordinator(self, training=training))

        appliance = _job(payload, "appliance_energy")
        self.assertEqual(appliance["health"], "idle")
        self.assertFalse(appliance["usingOlderArtifact"])
        self.assertFalse(appliance["isStale"])
        self.assertFalse(payload["anyFailed"])

    async def test_appliance_no_history_is_degraded(self) -> None:
        training = dict(
            appliance_energy=_section(
                "no_history", data={}, fingerprint=APPLIANCE_FP, failed_appliances={}
            )
        )
        payload = self._payload(await _make_coordinator(self, training=training))

        self.assertEqual(_job(payload, "appliance_energy")["health"], "degraded")

    async def test_one_failed_appliance_degrades_the_run_and_is_its_issue(self) -> None:
        training = dict(
            appliance_energy=_section(
                "estimates_trained",
                data={"dishwasher": 0.8},
                fingerprint=APPLIANCE_FP,
                failed_appliances={"boiler": "sensor.boiler_energy is gone"},
            )
        )
        payload = self._payload(
            await _make_coordinator(self, training=training, appliance_estimates={"dishwasher": 0.8})
        )

        appliance = _job(payload, "appliance_energy")
        self.assertEqual(appliance["health"], "degraded")
        self.assertEqual(
            appliance["issues"],
            [{"subject": "boiler", "reason": "sensor.boiler_energy is gone"}],
        )
        self.assertTrue(appliance["artifactInUse"])
        self.assertFalse(appliance["usingOlderArtifact"])

    async def test_the_appliance_job_carries_what_each_shared_member_learned(self) -> None:
        # Its only child is passive, so no estimate is learned, yet the learned
        # power drives the live split: an artifact in use on its own.
        coordinator = await _make_coordinator(
            self,
            config={**solar_bias_config(), "devices": kitchen_config()["devices"]},
            training=dict(
                appliance_energy=_section(
                    "estimates_trained",
                    data={},
                    fingerprint=APPLIANCE_FP,
                    shared_meters={**KITCHEN_LEARNED, "sensor.gone": {"members": {}}},
                )
            ),
        )

        appliance = _job(self._payload(coordinator), "appliance_energy")

        self.assertEqual(
            appliance["sharedMembers"], KITCHEN_LEARNED[KITCHEN_ENERGY]["members"]
        )
        self.assertTrue(appliance["artifactInUse"])

    async def test_the_appliance_job_carries_the_stored_device_records(self) -> None:
        records = {"sensor.boiler_energy": {"running_kw": 2.0}, "pump": {"running_kw": 0.1}}
        training = dict(
            appliance_energy=_section(
                "estimates_trained", data={}, fingerprint=APPLIANCE_FP, devices=records
            )
        )

        payload = self._payload(await _make_coordinator(self, training=training))

        self.assertEqual(_job(payload, "appliance_energy")["devices"], records)
        self.assertNotIn("devices", _job(payload, "house_consumption"))

    async def test_stored_device_records_alone_are_an_artifact_in_use(self) -> None:
        # Only passive metered devices: no estimate and no weight, yet the
        # device detail serves their records.
        coordinator = await _make_coordinator(
            self, training=dict(
                appliance_energy=_section(
                    "estimates_trained",
                    data={},
                    fingerprint=APPLIANCE_FP,
                    devices={"sensor.fridge_energy": {"running_kw": 0.1}},
                )
            )
        )

        appliance = _job(self._payload(coordinator), "appliance_energy")

        self.assertTrue(appliance["artifactInUse"])

    async def test_only_the_appliance_job_carries_the_adopted_estimates(self) -> None:
        estimates = {"dishwasher": 1.12, "living_ac": 0.6}
        payload = self._payload(await _make_coordinator(self, appliance_estimates=estimates))

        self.assertEqual(_job(payload, "appliance_energy")["estimates"], estimates)
        self.assertNotIn("estimates", _job(payload, "solar_bias"))
        self.assertNotIn("estimates", _job(payload, "house_consumption"))

    async def test_a_current_short_house_profile_is_degraded_not_older(self) -> None:
        training = dict(house_consumption=_section("insufficient_history"))
        payload = self._payload(
            await _make_coordinator(self, training=training, house_profile=object())
        )

        house = _job(payload, "house_consumption")
        self.assertEqual(house["health"], "degraded")
        self.assertTrue(house["artifactInUse"])
        self.assertFalse(house["usingOlderArtifact"])
        self.assertEqual(house["issues"], [])

    async def test_a_missing_meter_over_a_served_profile_uses_the_older_one(self) -> None:
        training = dict(
            house_consumption=_section(
                "entity_missing",
                error_reason="sensor.house_energy",
                last_attempt_at="2026-08-03T03:00:00+02:00",
            )
        )
        payload = self._payload(
            await _make_coordinator(self, training=training, house_profile=object())
        )

        house = _job(payload, "house_consumption")
        self.assertEqual(house["health"], "failed")
        self.assertEqual(house["errorReason"], "sensor.house_energy")
        self.assertTrue(house["usingOlderArtifact"])
        self.assertEqual(house["trainedAt"], TRAINED_AT)
        self.assertEqual(house["lastAttemptAt"], "2026-08-03T03:00:00+02:00")
        self.assertTrue(payload["anyFailed"])

    async def test_a_legacy_document_has_no_attempt_time(self) -> None:
        legacy = _section("training_failed", error_reason="recorder exploded")
        del legacy["last_attempt_at"]
        training = dict(house_consumption=legacy)
        payload = self._payload(
            await _make_coordinator(self, training=training, house_profile=object())
        )

        house = _job(payload, "house_consumption")
        self.assertIsNone(house["lastAttemptAt"])
        self.assertEqual(house["trainedAt"], TRAINED_AT)
        self.assertTrue(house["usingOlderArtifact"])

    async def test_solar_dropped_days_are_issues_after_a_trained_or_short_run(self) -> None:
        dropped = [{"date": "2026-07-30", "reason": "day_forecast_too_low"}]
        for last_outcome, health in (
            ("profile_trained", "ok"),
            ("insufficient_history", "degraded"),
        ):
            with self.subTest(last_outcome=last_outcome):
                bias = stored_bias_document(
                    metadata=_bias_metadata(last_outcome, dropped_days=dropped),
                    profile=_bias_profile(),
                )
                payload = self._payload(await _make_coordinator(self, bias=bias))

                solar = _job(payload, "solar_bias")
                self.assertEqual(solar["health"], health)
                self.assertEqual(
                    solar["issues"],
                    [{"subject": "2026-07-30", "reason": "day_forecast_too_low"}],
                )

    async def test_the_solar_job_carries_its_diagnostics(self) -> None:
        """The Training tab's diagnostics come from this one request: there is
        no second solar-bias status command to ask."""
        bias = stored_bias_document(
            metadata=_bias_metadata(
                "profile_trained",
                omitted_slot_count=3,
                invalidated_slot_count=2,
                factor_min=0.8,
                factor_median=1.0,
                factor_max=1.2,
            ),
            profile=_bias_profile(),
        )
        payload = self._payload(await _make_coordinator(self, bias=bias))

        solar = _job(payload, "solar_bias")
        self.assertEqual(
            solar["details"],
            {
                "minHistoryDays": 2,
                "usableDays": 12,
                "omittedSlotCount": 3,
                "invalidatedSlotCount": 2,
                "factorSummary": {"min": 0.8, "max": 1.2, "median": 1.0},
                "effectiveVariant": "adjusted",
                "fallbackReason": None,
            },
        )
        self.assertNotIn("details", _job(payload, "house_consumption"))
        self.assertNotIn("details", _job(payload, "appliance_energy"))

    async def test_disabled_solar_is_idle(self) -> None:
        payload = self._payload(
            await _make_coordinator(
                self,
                config=solar_bias_config(enabled=False),
                bias=stored_bias_document(_bias_metadata("training_failed"), _bias_profile()),
            )
        )

        solar = _job(payload, "solar_bias")
        self.assertFalse(solar["enabled"])
        self.assertEqual(solar["health"], "idle")
        self.assertFalse(payload["anyFailed"])


class TrainingStatusAfterRealRunsTests(unittest.IsolatedAsyncioTestCase):
    def _payload(self, coordinator) -> dict:
        connection = _status(coordinator)
        self.assertEqual(connection.errors, [])
        return connection.results[0][1]

    async def test_a_wholesale_solar_failure_reports_no_issues(self) -> None:
        """The failure copies the previous run's dropped days forward: they
        explain the preserved profile, not this attempt."""
        bias = stored_bias_document(
            metadata=_bias_metadata(
                "profile_trained",
                dropped_days=[{"date": "2026-07-30", "reason": "day_forecast_too_low"}],
            ),
            profile=_bias_profile(),
        )

        async def _samples(*_args, **_kwargs):
            raise RuntimeError("recorder is down")

        coordinator = await _make_coordinator(self, bias=bias)
        with patch.object(service_module, "load_trainer_samples", _samples):
            await coordinator.solar_bias_service.async_train()

        payload = self._payload(coordinator)

        solar = _job(payload, "solar_bias")
        self.assertEqual(solar["health"], "failed")
        self.assertEqual(solar["issues"], [])
        self.assertEqual(solar["errorReason"], "recorder is down")
        self.assertTrue(solar["usingOlderArtifact"])
        self.assertEqual(solar["trainedAt"], TRAINED_AT)
        self.assertNotEqual(solar["lastAttemptAt"], TRAINED_AT)

    async def test_a_wholesale_appliance_failure_reports_no_issues(self) -> None:
        coordinator = await _make_coordinator(
            self, appliance_estimates={"dishwasher": 0.8}
        )
        store = coordinator.training.store
        await store.async_record_appliance_energy(
            data={"dishwasher": 0.8},
            fingerprint=APPLIANCE_FP,
            trained_at=TRAINED_AT,
            last_outcome="estimates_trained",
            failed_appliances={"boiler": "sensor.boiler_energy is gone"},
            shared_meters={},
            devices={},
        )
        await store.async_record_appliance_energy_failure(
            last_outcome="training_failed",
            error_reason="recorder is down",
            attempted_at="2026-08-02T03:00:00+02:00",
        )

        payload = self._payload(coordinator)

        appliance = _job(payload, "appliance_energy")
        self.assertEqual(appliance["health"], "failed")
        self.assertEqual(appliance["issues"], [])
        self.assertTrue(appliance["usingOlderArtifact"])

    async def test_an_estimate_from_energy_ends_with_the_complete_circuit(self) -> None:
        """Even when the refit the switch asks for fails: the failed meter keeps
        its stored result, which neither the live split nor the status uses."""
        stored = {
            KITCHEN_ENERGY: {
                "idle_kw": 0.0,
                "members": {"dishwasher": learned_member(DISHWASHER_SWITCH, 1.0, "energy")},
            }
        }
        for complete, share_w in ((True, 1300.0), (False, None)):
            with self.subTest(complete=complete):
                config = {**solar_bias_config(), **kitchen_config()}
                config["devices"]["consumers"][0]["consumption"]["all_devices_known"] = complete
                hass = FakeHass()
                hass.states.set(KITCHEN_POWER, FakeState("1300"))
                hass.states.set(DISHWASHER_SWITCH, FakeState("on"))
                coordinator = await _make_coordinator(
                    self,
                    hass=hass,
                    config=config,
                    training=dict(
                        appliance_energy=_section("estimates_trained", shared_meters=stored)
                    ),
                )
                request = appliance_module.read_appliance_energy_training_request(config, [])

                async def _adopt() -> None:
                    coordinator.training.adopt_appliance_energy()

                job = appliance_module.ApplianceEnergyTrainingJob(
                    hass,
                    coordinator.training.store,
                    read_request=lambda: request,
                    on_trained=_adopt,
                )

                with (
                    patch.object(
                        shared_meter_fit,
                        "read_entity_history",
                        AsyncMock(side_effect=RuntimeError("recorder is down")),
                    ),
                    self.assertLogs(appliance_module.__name__, level="ERROR"),
                ):
                    await job.async_train()

                self.assertEqual(coordinator.training.shared_meters, stored)
                members = _job(self._payload(coordinator), "appliance_energy")["sharedMembers"]
                self.assertEqual(set(members), {"dishwasher"} if complete else set())
                live = LiveTicks(hass, coordinator.live)
                live.track(await coordinator.get_device_tree())
                self.assertEqual(live.tick()[DISHWASHER_POWER], share_w)

    async def test_a_house_request_that_raises_is_persisted_and_still_reported(
        self,
    ) -> None:
        training = dict(house_consumption=_section("profile_trained"))
        coordinator = await _make_coordinator(self, training=training, house_profile=object())

        def _raise():
            raise RuntimeError("house config is broken")

        coordinator.training.read_house_request = _raise
        job = house_module.HouseConsumptionTrainingJob(
            SimpleNamespace(),
            coordinator.training.store,
            read_request=_raise,
            on_trained=AsyncMock(),
        )

        with self.assertLogs(house_module.__name__, level="ERROR"):
            self.assertEqual(await job.async_train(), "training_failed")
        with self.assertLogs(coordinator_module.__name__, level="DEBUG"):
            payload = self._payload(coordinator)

        house = _job(payload, "house_consumption")
        self.assertEqual(house["health"], "failed")
        self.assertEqual(house["errorReason"], "house config is broken")
        self.assertEqual(house["trainedAt"], TRAINED_AT)
        self.assertIsNotNone(house["lastAttemptAt"])
        self.assertIsNone(house["isStale"])
        self.assertEqual(
            [job["id"] for job in payload["jobs"]],
            ["solar_bias", "house_consumption", "appliance_energy"],
        )
        self.assertIsNotNone(_job(payload, "appliance_energy")["isStale"])

    async def test_an_appliance_request_that_raises_is_persisted_and_still_reported(
        self,
    ) -> None:
        training = dict(
            appliance_energy=_section(
                "estimates_trained",
                data={"dishwasher": 0.8},
                fingerprint=APPLIANCE_FP,
                failed_appliances={},
            )
        )
        coordinator = await _make_coordinator(
            self, training=training, appliance_estimates={"dishwasher": 0.8}
        )

        def _raise():
            raise RuntimeError("registry is broken")

        coordinator.training.read_appliance_request = _raise
        job = appliance_module.ApplianceEnergyTrainingJob(
            SimpleNamespace(), coordinator.training.store, read_request=_raise
        )

        with self.assertLogs(appliance_module.__name__, level="ERROR"):
            self.assertEqual(await job.async_train(), "training_failed")
        with self.assertLogs(coordinator_module.__name__, level="DEBUG"):
            payload = self._payload(coordinator)

        appliance = _job(payload, "appliance_energy")
        self.assertEqual(appliance["health"], "failed")
        self.assertEqual(appliance["errorReason"], "registry is broken")
        self.assertEqual(appliance["trainedAt"], TRAINED_AT)
        self.assertIsNotNone(appliance["lastAttemptAt"])
        self.assertIsNone(appliance["isStale"])
        self.assertTrue(appliance["usingOlderArtifact"])
        self.assertIsNotNone(_job(payload, "house_consumption")["isStale"])


class DeviceStatsWebsocketTests(unittest.IsolatedAsyncioTestCase):
    """``helman/get_device_stats``: the device detail's one fetch."""

    @staticmethod
    def _stats(coordinator, device_key: str) -> FakeConnection:
        connection = FakeConnection(is_admin=False)
        websockets_module.ws_get_device_stats(
            _hass(coordinator),
            connection,
            {"id": 1, "type": "helman/get_device_stats", "device_key": device_key},
        )
        return connection

    async def test_a_non_admin_gets_the_record_and_null_for_an_unknown_key(self) -> None:
        record = {
            "daily_kwh": {"mean": 1.2, "median": 1.1, "min": 0.0, "max": 3.0, "days": 29},
            "running_kw": 2.0,
        }
        training = dict(
            appliance_energy=_section(
                "estimates_trained",
                data={},
                fingerprint=APPLIANCE_FP,
                devices={"sensor.boiler_energy": record},
            )
        )
        coordinator = await _make_coordinator(self, training=training)

        known = self._stats(coordinator, "sensor.boiler_energy")
        unknown = self._stats(coordinator, "sensor.nothing_energy")

        self.assertEqual(known.errors, [])
        self.assertEqual(known.results, [(1, record)])
        self.assertEqual(unknown.errors, [])
        self.assertEqual(unknown.results, [(1, None)])


    async def test_a_metered_devices_controllable_id_resolves_to_its_meter(self) -> None:
        # The solar inspector keys a device by its controllable id: a metered
        # washer's record is its meter's, a meterless pump's its own, and
        # never its parent meter's.
        washer_record = {"running_kw": 2.0}
        pump_record = {"running_kw": 0.3}
        training = dict(
            appliance_energy=_section(
                "estimates_trained",
                data={},
                fingerprint=APPLIANCE_FP,
                devices={
                    "sensor.washer_energy": washer_record,
                    "sensor.breaker_energy": {"running_kw": 9.0},
                    "pump": pump_record,
                },
            )
        )
        coordinator = await _make_coordinator(
            self,
            training=training,
            config=solar_bias_config(devices={
                "consumers": [
                    {
                        "id": "washer",
                        "consumption": {"energy_entity_id": "sensor.washer_energy"},
                    },
                    {
                        "id": "breaker",
                        "consumption": {"energy_entity_id": "sensor.breaker_energy"},
                        "children": [{"id": "pump"}],
                    },
                ]
            }),
        )

        self.assertEqual(self._stats(coordinator, "washer").results, [(1, washer_record)])
        self.assertEqual(self._stats(coordinator, "pump").results, [(1, pump_record)])
        self.assertEqual(self._stats(coordinator, "nothing").results, [(1, None)])


class TrainingStatusAdminTests(unittest.IsolatedAsyncioTestCase):
    async def test_status_refuses_a_non_admin(self) -> None:
        with self.assertRaises(Unauthorized):
            _status(await _make_coordinator(self), is_admin=False)


class TrainNowTests(unittest.IsolatedAsyncioTestCase):
    async def _with_bias_train(self, coordinator, **mock_kwargs) -> AsyncMock:
        """Stand in for the bias service's training run; returns the double."""
        train = AsyncMock(**mock_kwargs)
        self.enterContext(
            patch.object(coordinator.solar_bias_service, "async_train", train)
        )
        return train

    async def test_no_job_runs_the_whole_batch(self) -> None:
        house_job = _StubJob("profile_trained")
        appliance_job = _StubJob("estimates_trained")
        coordinator = await _make_coordinator(
            self, house_job=house_job, appliance_job=appliance_job
        )
        train = await self._with_bias_train(
            coordinator, return_value={"lastOutcome": "profile_trained"}
        )

        connection = await _train_now(coordinator)

        self.assertEqual(connection.errors, [])
        result = connection.results[0][1]
        self.assertEqual(
            result["outcomes"],
            {
                "solar_bias": "profile_trained",
                "house_consumption": "profile_trained",
                "appliance_energy": "estimates_trained",
            },
        )
        self.assertEqual(len(result["status"]["jobs"]), 3)
        self.assertEqual((house_job.calls, appliance_job.calls), (1, 1))
        train.assert_awaited_once()

    async def test_a_job_runs_only_that_job(self) -> None:
        house_job = _StubJob("profile_trained")
        appliance_job = _StubJob("no_history")
        coordinator = await _make_coordinator(
            self, house_job=house_job, appliance_job=appliance_job
        )
        train = await self._with_bias_train(coordinator)

        connection = await _train_now(coordinator, job="appliance_energy")

        self.assertEqual(connection.errors, [])
        self.assertEqual(
            connection.results[0][1]["outcomes"], {"appliance_energy": "no_history"}
        )
        self.assertEqual((house_job.calls, appliance_job.calls), (0, 1))
        train.assert_not_awaited()

    async def test_each_finished_job_fires_one_training_event(self) -> None:
        for job in ("solar_bias", "house_consumption", "appliance_energy"):
            with self.subTest(job=job):
                hass = FakeHass()
                coordinator = await _make_coordinator(self, hass=hass)
                await self._with_bias_train(
                    coordinator, return_value={"lastOutcome": "profile_trained"}
                )

                connection = await _train_now(coordinator, job=job)

                self.assertEqual(connection.errors, [])
                self.assertEqual(
                    hass.bus.fired.count(
                        (const.EVENT_DATA_CHANGED, {"kind": "training"})
                    ),
                    1,
                )

    async def test_a_started_job_fires_no_training_event(self) -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class _SlowHouseJob:
            async def async_train(self_inner):
                started.set()
                await release.wait()
                return "profile_trained"

        hass = FakeHass()
        coordinator = await _make_coordinator(self, hass=hass, house_job=_SlowHouseJob())

        run = asyncio.ensure_future(_train_now(coordinator, job="house_consumption"))
        await started.wait()
        self.assertEqual(hass.bus.fired, [])
        release.set()
        await run

        self.assertEqual(
            hass.bus.fired,
            [(const.EVENT_DATA_CHANGED, {"kind": "training"})],
        )

    async def test_solar_bias_reports_a_failure_the_service_caught(self) -> None:
        """Never ``profile_trained`` beside a ``failed`` job."""
        coordinator = await _make_coordinator(self)
        await self._with_bias_train(
            coordinator, return_value={"lastOutcome": "training_failed"}
        )

        connection = await _train_now(coordinator, job="solar_bias")

        self.assertEqual(connection.errors, [])
        self.assertEqual(
            connection.results[0][1]["outcomes"], {"solar_bias": "training_failed"}
        )

    async def test_a_run_in_flight_is_rejected_and_nothing_dispatched(self) -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class _SlowHouseJob:
            calls = 0

            async def async_train(self_inner):
                self_inner.calls += 1
                started.set()
                await release.wait()
                return "profile_trained"

        house_job = _SlowHouseJob()
        appliance_job = _StubJob("estimates_trained")
        coordinator = await _make_coordinator(
            self, house_job=house_job, appliance_job=appliance_job
        )
        train = await self._with_bias_train(coordinator)
        running = asyncio.ensure_future(
            coordinator.training_batch.async_run_house_consumption(reason="startup")
        )
        await started.wait()

        connection = await _train_now(coordinator, job="appliance_energy")

        release.set()
        await running
        self.assertEqual(connection.results, [])
        self.assertEqual(
            connection.errors,
            [
                (
                    1,
                    "training_in_progress",
                    "Training is already running: house_consumption",
                )
            ],
        )
        self.assertEqual((house_job.calls, appliance_job.calls), (1, 0))
        train.assert_not_awaited()

    async def test_reload_mid_run_refreshes_and_adopts_persisted_artifacts(self) -> None:
        documents: dict = {}
        hass = _hass(None)
        new_coordinator = await _make_coordinator(self, documents=documents)
        refresh = self.enterContext(
            patch.object(new_coordinator.forecast, "async_refresh", AsyncMock())
        )

        class _ReloadingApplianceJob:
            async def async_train(self_inner):
                # The new coordinator has already loaded the old empty document
                # when the superseded coordinator completes its write.
                _reload(hass, new_coordinator)
                await old_coordinator.training.store.async_record_appliance_energy(
                    data={"dishwasher": 0.8},
                    fingerprint=APPLIANCE_FP,
                    trained_at=TRAINED_AT,
                    last_outcome="estimates_trained",
                    failed_appliances={},
                    shared_meters={},
                    devices={},
                )
                return "estimates_trained"

        old_coordinator = await _make_coordinator(
            self, documents=documents, appliance_job=_ReloadingApplianceJob()
        )
        _reload(hass, old_coordinator)

        connection = await _train_now_with_hass(hass, job="appliance_energy")

        self.assertEqual(connection.errors, [])
        self.assertEqual(
            new_coordinator.training.appliance_energy_estimates, {"dishwasher": 0.8}
        )
        self.assertEqual(
            _job(connection.results[0][1]["status"], "appliance_energy")["health"],
            "ok",
        )
        refresh.assert_awaited_once_with(reason="training_artifacts_reloaded")

    async def test_reload_mid_run_refreshes_and_adopts_persisted_solar_bias(self) -> None:
        documents: dict = {}
        hass = _hass(None)
        new_coordinator = await _make_coordinator(self, documents=documents)
        refresh = self.enterContext(
            patch.object(new_coordinator.forecast, "async_refresh", AsyncMock())
        )
        old_coordinator = await _make_coordinator(self, documents=documents)

        async def _reloading_train():
            # The superseded coordinator's run writes the profile to disk after
            # the reload swapped the entry over.
            _reload(hass, new_coordinator)
            documents[const.SOLAR_BIAS_STORAGE_KEY] = stored_bias_document(
                _bias_metadata("profile_trained", usable_days=10),
                models.SolarBiasProfile(factors={"12:00": 1.3}, omitted_slots=[]),
            )
            return {"lastOutcome": "profile_trained"}

        await self._with_bias_train(old_coordinator, side_effect=_reloading_train)
        _reload(hass, old_coordinator)

        connection = await _train_now_with_hass(hass, job="solar_bias")

        self.assertEqual(connection.errors, [])
        profile = new_coordinator.solar_bias_service.profile
        self.assertIsNotNone(profile)
        self.assertEqual(profile.factors, {"12:00": 1.3})
        self.assertEqual(
            _job(connection.results[0][1]["status"], "solar_bias")["health"],
            "ok",
        )
        refresh.assert_awaited_once_with(reason="training_artifacts_reloaded")

    async def test_an_unload_mid_run_is_reported_not_crashed(self) -> None:
        class _UnloadingHouseJob:
            async def async_train(self_inner):
                # A config save reloads Helman while the run is in flight.
                await coordinator.async_unload()
                return "profile_trained"

        coordinator = await _make_coordinator(self, house_job=_UnloadingHouseJob())

        connection = await _train_now(coordinator, job="house_consumption")

        self.assertEqual(connection.results, [])
        self.assertEqual(connection.errors[0][1], "not_loaded")

    async def test_disabled_solar_bias_is_rejected_up_front(self) -> None:
        coordinator = await _make_coordinator(self, config=solar_bias_config(enabled=False))
        train = await self._with_bias_train(coordinator)

        connection = await _train_now(coordinator, job="solar_bias")

        self.assertEqual(connection.results, [])
        self.assertEqual(connection.errors[0][1], "job_disabled")
        train.assert_not_awaited()

    async def test_a_non_admin_is_refused(self) -> None:
        house_job = _StubJob("profile_trained")
        await _make_coordinator(self, house_job=house_job)

        with self.assertRaises(Unauthorized):
            training_ws.ws_train_now(SimpleNamespace(), FakeConnection(is_admin=False), {"id": 1})
        self.assertEqual(house_job.calls, 0)


if __name__ == "__main__":
    unittest.main()
