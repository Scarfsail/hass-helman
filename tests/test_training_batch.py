from __future__ import annotations

import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from homeassistant.core import HassJobType, get_hassjob_callable_job_type

from custom_components.helman import consumption_forecast_profiles as profiles_module
from custom_components.helman.solar_bias_correction import service as service_module
from custom_components.helman.training import batch as batch_module
from custom_components.helman.training import house_consumption as house_module
from custom_components.helman.training.solar_bias import SolarBiasTrainingJob

REFERENCE_TIME = datetime.fromisoformat("2026-08-02T03:00:00+02:00")


class _FakeStore:
    """Only the two writes the job makes, with the preserve rule kept honest."""

    def __init__(self) -> None:
        self.section: dict | None = None
        self.writes: list[str] = []

    @property
    def house_consumption(self) -> dict | None:
        return self.section

    async def async_record_house_consumption(
        self, *, data, fingerprint, trained_at, last_outcome
    ) -> None:
        self.section = {
            "data": data,
            "fingerprint": fingerprint,
            "trained_at": trained_at,
            "last_outcome": last_outcome,
            "error_reason": None,
        }
        self.writes.append(last_outcome)

    async def async_record_house_consumption_failure(
        self, *, last_outcome, error_reason, attempted_at
    ) -> None:
        previous = self.section or {}
        self.section = {
            **{key: previous.get(key) for key in ("data", "fingerprint", "trained_at")},
            "last_outcome": last_outcome,
            "error_reason": error_reason,
        }
        self.writes.append(last_outcome)


def _make_request(**overrides):
    defaults = {
        "total_energy_entity_id": "sensor.house_total",
        "training_window_days": 56,
        "min_history_days": 14,
        "consumers_config": [],
        "config_fingerprint": "fp-1",
    }
    return house_module.HouseTrainingRequest(**{**defaults, **overrides})


def _make_hass(*, known_entities=("sensor.house_total",)):
    async def _executor_job(func, *args):
        return func(*args)

    return SimpleNamespace(
        states=SimpleNamespace(
            get=lambda entity_id: object() if entity_id in known_entities else None
        ),
        async_add_executor_job=_executor_job,
        async_create_task=asyncio.ensure_future,
    )


class HouseConsumptionTrainingJobTests(unittest.IsolatedAsyncioTestCase):
    def _make_job(self, *, store, hass=None, request=None, rows=None, error=None):
        job = house_module.HouseConsumptionTrainingJob(
            hass or _make_hass(),
            store,
            read_request=lambda: request or _make_request(),
            on_trained=self._record_trained,
        )
        self.trained_calls = 0

        async def _query(_hass, entity_ids, *, local_start, local_end):
            if error is not None:
                raise error
            return {
                entity_id: {
                    datetime.fromtimestamp(row["start"], tz=timezone.utc): row["change"]
                    for row in rows or []
                }
                for entity_id in entity_ids
            }

        self.enterContext(
            patch.object(house_module, "query_spliced_hourly_energy", _query)
        )
        return job

    async def _record_trained(self) -> None:
        self.trained_calls += 1

    async def test_a_fitted_profile_is_stored_with_its_fingerprint(self) -> None:
        store = _FakeStore()
        # 20 days of hourly rows: comfortably past the 14-day minimum.
        oldest = datetime.now(timezone.utc) - timedelta(days=20)
        rows = [
            {
                "start": (oldest + timedelta(hours=hour)).timestamp(),
                "change": 1.0,
            }
            for hour in range(20 * 24)
        ]
        job = self._make_job(store=store, rows=rows)

        outcome = await job.async_train()

        self.assertEqual(outcome, "profile_trained")
        self.assertEqual(store.section["fingerprint"], "fp-1")
        self.assertIsNotNone(
            profiles_module.profile_from_dict(store.section["data"]),
            "what is stored must be readable back as a profile",
        )
        self.assertEqual(self.trained_calls, 1)

    async def test_a_short_window_is_stored_as_insufficient_history(self) -> None:
        """Stored, not discarded: the payload's history_days is what lets the
        card say how short the history is rather than just "unavailable"."""
        store = _FakeStore()
        today = datetime.now(timezone.utc)
        rows = [
            {"start": (today + timedelta(hours=hour)).timestamp(), "change": 1.0}
            for hour in range(24)
        ]
        job = self._make_job(store=store, rows=rows)

        outcome = await job.async_train()

        self.assertEqual(outcome, "insufficient_history")
        self.assertIsNotNone(store.section["data"])

    async def test_a_missing_entity_is_reported_as_such(self) -> None:
        store = _FakeStore()
        job = self._make_job(
            store=store,
            hass=_make_hass(known_entities=()),
        )

        outcome = await job.async_train()

        self.assertEqual(outcome, "entity_missing")
        self.assertEqual(store.section["error_reason"], "sensor.house_total")

    async def test_an_unconfigured_entity_is_reported_as_not_configured(self) -> None:
        store = _FakeStore()
        job = self._make_job(
            store=store,
            request=_make_request(total_energy_entity_id=None),
        )

        self.assertEqual(await job.async_train(), "not_configured")

    async def test_a_failed_refit_keeps_the_previous_profile(self) -> None:
        store = _FakeStore()
        store.section = {
            "data": {"schema_version": 1},
            "fingerprint": "fp-1",
            "trained_at": "2026-07-30T03:00:00+02:00",
            "last_outcome": "profile_trained",
            "error_reason": None,
        }
        job = self._make_job(store=store, error=RuntimeError("recorder is down"))

        with self.assertLogs(house_module.__name__, level="ERROR"):
            outcome = await job.async_train()

        self.assertEqual(outcome, "training_failed")
        self.assertEqual(store.section["data"], {"schema_version": 1})
        self.assertEqual(store.section["trained_at"], "2026-07-30T03:00:00+02:00")
        self.assertEqual(store.section["error_reason"], "recorder is down")
        # Still announced: the coordinator has to pick the failure up to put
        # the banner on the card.
        self.assertEqual(self.trained_calls, 1)


class HouseConsumptionRequestFailureTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_request_that_cannot_be_built_is_recorded_as_a_failure(
        self,
    ) -> None:
        """Building the request reads live config; its failure is a failed run,
        persisted with its reason rather than escaping to the batch."""
        store = _FakeStore()

        def _raise():
            raise RuntimeError("config is broken")

        trained: list[int] = []

        async def _on_trained() -> None:
            trained.append(1)

        job = house_module.HouseConsumptionTrainingJob(
            _make_hass(), store, read_request=_raise, on_trained=_on_trained
        )

        with self.assertLogs(house_module.__name__, level="ERROR"):
            outcome = await job.async_train()

        self.assertEqual(outcome, "training_failed")
        self.assertEqual(store.section["last_outcome"], "training_failed")
        self.assertEqual(store.section["error_reason"], "config is broken")
        self.assertEqual(trained, [1])


class _FakeBiasService:
    def __init__(self, *, error: Exception | None = None) -> None:
        self._error = error
        self.calls = 0
        self.started_at: int | None = None
        self.finished_at: int | None = None

    async def async_train(self):
        self.calls += 1
        if self._error is not None:
            raise self._error
        return {"lastOutcome": "profile_trained"}


class _StubApplianceEnergyJob:
    """Stands in for the appliance-energy sub-job in batch-level tests.

    Its own behaviour is covered by ``test_appliance_energy_training``; here it
    only has to be present so the batch can run.
    """

    def __init__(self) -> None:
        self.calls = 0

    async def async_train(self) -> str:
        self.calls += 1
        return "not_configured"


class TrainingBatchTests(unittest.IsolatedAsyncioTestCase):
    def _make_batch(
        self,
        *,
        bias_job=None,
        bias_service=None,
        house_job,
        appliance_energy_job=None,
    ):
        self.finished: list[dict[str, str]] = []
        if bias_job is None:
            bias_job = SolarBiasTrainingJob(bias_service or _FakeBiasService())
        batch = batch_module.TrainingBatch(
            _make_hass(),
            solar_bias_job=bias_job,
            house_consumption_job=house_job,
            appliance_energy_job=appliance_energy_job or _StubApplianceEnergyJob(),
            # Records which outcomes had landed when the announcement went out.
            on_job_finished=lambda: self.finished.append(dict(batch.last_outcomes)),
        )
        return batch

    def _make_recording_house_job(self, order, *, error=None):
        class _Job:
            async def async_train(self_inner):
                order.append("house_start")
                await asyncio.sleep(0)
                order.append("house_end")
                if error is not None:
                    raise error
                return "profile_trained"

        return _Job()

    async def test_subjobs_run_sequentially(self) -> None:
        """Never gathered: both read the recorder on the same executor thread."""
        order: list[str] = []

        class _BiasService:
            async def async_train(self_inner):
                order.append("bias_start")
                await asyncio.sleep(0)
                order.append("bias_end")
                return {"lastOutcome": "profile_trained"}

        batch = self._make_batch(
            bias_service=_BiasService(),
            house_job=self._make_recording_house_job(order),
        )

        await batch.async_run(reason="test")

        self.assertEqual(
            order, ["bias_start", "bias_end", "house_start", "house_end"]
        )

    async def test_a_failing_subjob_does_not_stop_the_next_one(self) -> None:
        order: list[str] = []
        bias_service = _FakeBiasService(error=RuntimeError("bias blew up"))
        batch = self._make_batch(
            bias_service=bias_service,
            house_job=self._make_recording_house_job(order),
        )

        with self.assertLogs(batch_module.__name__, level="ERROR"):
            await batch.async_run(reason="test")

        self.assertEqual(order, ["house_start", "house_end"])
        self.assertEqual(
            batch.last_outcomes,
            {
                "solar_bias": "training_failed",
                "house_consumption": "profile_trained",
                "appliance_energy": "not_configured",
            },
        )

    async def test_a_raising_finish_callback_does_not_stop_the_next_one(
        self,
    ) -> None:
        order: list[str] = []

        def _raise() -> None:
            raise RuntimeError("bus blew up")

        batch = batch_module.TrainingBatch(
            _make_hass(),
            solar_bias_job=SolarBiasTrainingJob(_FakeBiasService()),
            house_consumption_job=self._make_recording_house_job(order),
            appliance_energy_job=_StubApplianceEnergyJob(),
            on_job_finished=_raise,
        )

        with self.assertLogs(batch_module.__name__, level="ERROR"):
            await batch.async_run(reason="test")

        self.assertEqual(order, ["house_start", "house_end"])
        self.assertEqual(
            set(batch.last_outcomes),
            {"solar_bias", "house_consumption", "appliance_energy"},
        )

    async def test_bias_disabled_still_fits_the_house_profile(self) -> None:
        order: list[str] = []
        bias_service = _FakeBiasService(
            error=service_module.BiasNotConfiguredError("disabled")
        )
        batch = self._make_batch(
            bias_service=bias_service,
            house_job=self._make_recording_house_job(order),
        )

        await batch.async_run(reason="test")

        self.assertEqual(order, ["house_start", "house_end"])
        self.assertEqual(batch.last_outcomes["solar_bias"], "skipped_disabled")

    async def test_a_second_trigger_joins_the_run_in_flight(self) -> None:
        started = asyncio.Event()
        release = asyncio.Event()
        bias_service = _FakeBiasService()

        class _SlowJob:
            calls = 0

            async def async_train(self_inner):
                self_inner.calls += 1
                started.set()
                await release.wait()
                return "profile_trained"

        house_job = _SlowJob()
        batch = self._make_batch(bias_service=bias_service, house_job=house_job)

        first = asyncio.ensure_future(batch.async_run(reason="scheduled"))
        await started.wait()
        second = asyncio.ensure_future(
            batch.async_run_house_consumption(reason="startup")
        )
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(first, second)

        self.assertEqual(house_job.calls, 1)
        self.assertEqual(bias_service.calls, 1)

    async def test_full_runs_wait_for_a_house_refit_then_run_one_batch(self) -> None:
        order: list[str] = []
        bias_service = _FakeBiasService()
        appliance_job = _StubApplianceEnergyJob()
        batch = self._make_batch(
            bias_service=bias_service,
            house_job=self._make_recording_house_job(order),
            appliance_energy_job=appliance_job,
        )

        await asyncio.gather(
            batch.async_run_house_consumption(reason="house_mode_learnable"),
            batch.async_run(reason="scheduled"),
            batch.async_run(reason="manual"),
        )

        self.assertEqual(list(self.finished[0]), ["house_consumption"])
        self.assertEqual(order, ["house_start", "house_end"] * 2)
        self.assertEqual(bias_service.calls, 1)
        self.assertEqual(appliance_job.calls, 1)

    async def test_an_appliance_refit_trains_after_another_jobs_run(self) -> None:
        """A flipped config switch must not wait for the night because a house
        refit was running; only a run that trains the appliances is joined."""
        for running in (
            "async_run_house_consumption",
            "async_run_solar_bias",
            "async_run_appliance_energy",
            "async_run",
        ):
            with self.subTest(running):
                order: list[str] = []
                appliance_job = _StubApplianceEnergyJob()
                batch = self._make_batch(
                    bias_service=_FakeBiasService(),
                    house_job=self._make_recording_house_job(order),
                    appliance_energy_job=appliance_job,
                )

                await asyncio.gather(
                    getattr(batch, running)(reason="first"),
                    batch.async_run_appliance_energy(reason="config_changed"),
                )

                self.assertEqual(appliance_job.calls, 1)
                self.assertFalse(batch.is_running)

    async def test_house_only_run_leaves_the_bias_job_alone(self) -> None:
        """Startup and config-save refits want the profile, not a bias
        re-train: the bias fingerprint is untouched by a forecast config
        change."""
        order: list[str] = []
        bias_service = _FakeBiasService()
        batch = self._make_batch(
            bias_service=bias_service,
            house_job=self._make_recording_house_job(order),
        )

        await batch.async_run_house_consumption(reason="startup")

        self.assertEqual(order, ["house_start", "house_end"])
        self.assertEqual(bias_service.calls, 0)

    async def test_a_bias_failure_caught_inside_the_service_is_a_failure(
        self,
    ) -> None:
        """The service catches an ordinary training failure and returns it in
        its payload rather than raising; the batch must report what it says."""

        class _FailingBiasService:
            async def async_train(self_inner):
                return {"lastOutcome": "training_failed"}

        batch = self._make_batch(
            bias_service=_FailingBiasService(),
            house_job=self._make_recording_house_job([]),
        )

        await batch.async_run_solar_bias(reason="test")

        self.assertEqual(batch.last_outcomes, {"solar_bias": "training_failed"})

    async def test_a_bias_only_run_shares_the_single_flight(self) -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class _SlowBiasService:
            calls = 0

            async def async_train(self_inner):
                self_inner.calls += 1
                started.set()
                await release.wait()
                return {"lastOutcome": "profile_trained"}

        bias_service = _SlowBiasService()
        house_job = self._make_recording_house_job([])
        batch = self._make_batch(bias_service=bias_service, house_job=house_job)

        first = asyncio.ensure_future(batch.async_run_solar_bias(reason="manual"))
        await started.wait()
        self.assertTrue(batch.is_running)
        second = asyncio.ensure_future(batch.async_run_house_consumption(reason="startup"))
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(first, second)

        self.assertEqual(bias_service.calls, 1)
        self.assertEqual(batch.last_outcomes, {"solar_bias": "profile_trained"})
        self.assertFalse(batch.is_running)

    async def test_current_job_names_the_running_subjob_and_clears_after(
        self,
    ) -> None:
        seen: list[str | None] = []
        batch: batch_module.TrainingBatch

        class _ObservingJob:
            async def async_train(self_inner):
                seen.append(batch.current_job)
                return "profile_trained"

        batch = self._make_batch(
            bias_service=_FakeBiasService(), house_job=_ObservingJob()
        )
        self.assertIsNone(batch.current_job)

        await batch.async_run_house_consumption(reason="test")

        self.assertEqual(seen, ["house_consumption"])
        self.assertIsNone(batch.current_job)

    async def test_each_finished_job_announces_itself_once(self) -> None:
        """Every job, run alone or in the batch, failed or not: one call per
        finished job, made after its outcome is recorded."""
        def make_batch():
            return self._make_batch(
                bias_service=_FakeBiasService(error=RuntimeError("bias blew up")),
                house_job=self._make_recording_house_job([]),
            )

        batch = make_batch()
        for run in (
            batch.async_run_solar_bias,
            batch.async_run_house_consumption,
            batch.async_run_appliance_energy,
        ):
            self.finished.clear()
            with self.assertLogs(batch_module.__name__, level="DEBUG"):
                await run(reason="manual")
            self.assertEqual(len(self.finished), 1, run.__name__)

        batch = make_batch()
        with self.assertLogs(batch_module.__name__, level="ERROR"):
            await batch.async_run(reason="scheduled")
        self.assertEqual(
            self.finished,
            [
                {"solar_bias": "training_failed"},
                {"solar_bias": "training_failed", "house_consumption": "profile_trained"},
                {
                    "solar_bias": "training_failed",
                    "house_consumption": "profile_trained",
                    "appliance_energy": "not_configured",
                },
            ],
        )

    async def test_a_started_job_announces_nothing_until_it_finishes(self) -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class _SlowJob:
            async def async_train(self_inner):
                started.set()
                await release.wait()
                return "profile_trained"

        batch = self._make_batch(bias_service=_FakeBiasService(), house_job=_SlowJob())

        run = asyncio.ensure_future(batch.async_run_house_consumption(reason="startup"))
        await started.wait()
        self.assertEqual(self.finished, [])
        release.set()
        await run

        self.assertEqual(self.finished, [{"house_consumption": "profile_trained"}])

    def test_next_scheduled_at_follows_the_schedule(self) -> None:
        batch = self._make_batch(
            bias_service=_FakeBiasService(),
            house_job=self._make_recording_house_job([]),
        )
        self.assertIsNone(batch.next_scheduled_at)

        with patch.object(
            batch_module, "async_track_time_change", lambda *_a, **_k: lambda: None
        ):
            batch.schedule("03:15")

        self.assertEqual(
            batch.next_scheduled_at,
            batch_module.next_scheduled_training_at("03:15"),
        )
        self.assertIn("T03:15:00", batch.next_scheduled_at)
        batch.cancel()
        self.assertIsNone(batch.next_scheduled_at)

    def test_schedule_rejects_an_impossible_time(self) -> None:
        batch = self._make_batch(
            bias_service=_FakeBiasService(),
            house_job=self._make_recording_house_job([]),
        )

        with self.assertRaises(ValueError):
            batch.schedule("25:00")

    def test_schedule_registers_a_sync_callback(self) -> None:
        captured: dict[str, object] = {}

        def _track_time_change(hass, callback, **kwargs):
            captured["callback"] = callback
            captured["kwargs"] = kwargs
            return lambda: None

        created: list = []
        batch = batch_module.TrainingBatch(
            SimpleNamespace(async_create_task=created.append),
            solar_bias_job=SolarBiasTrainingJob(_FakeBiasService()),
            house_consumption_job=self._make_recording_house_job([]),
            appliance_energy_job=_StubApplianceEnergyJob(),
            on_job_finished=lambda: None,
        )
        with patch.object(batch_module, "async_track_time_change", _track_time_change):
            batch.schedule("03:15")

        self.assertEqual(captured["kwargs"], {"hour": 3, "minute": 15, "second": 0})
        self.assertIs(
            get_hassjob_callable_job_type(captured["callback"]), HassJobType.Callback
        )
        captured["callback"](None)
        self.assertEqual(len(created), 1)
        created[0].close()


if __name__ == "__main__":
    unittest.main()
