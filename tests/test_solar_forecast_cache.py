from __future__ import annotations

import asyncio
import importlib
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from _fakes import (
    FakeConfigEntry,
    FakeHass,
    FakeStorage,
    capture_signal,
    frozen_now,
    make_coordinator,
    forecast_builders as _builders,
    forecast_response_builders,
    make_forecast_service,
    stored_house_snapshot,
    trained_bias_service,
)

from custom_components.helman.const import SIGNAL_FORECAST_PUBLISHED
from custom_components.helman.forecast import service as forecast_module
from custom_components.helman.solar_bias_correction import models as bias_models

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")
HOUSE_CONFIG = {
    "energy_nodes": {
        "house": {"forecast": {"total_energy_entity_id": "sensor.house_total"}}
    }
}


def _house_snapshot(**fields) -> dict:
    """A stored house snapshot that answers ``HOUSE_CONFIG``."""
    return stored_house_snapshot(
        HOUSE_CONFIG, **{"generatedAt": REFERENCE_TIME.isoformat(), **fields}
    )


def _storage(*, config=None, house=None, solar=None) -> FakeStorage:
    return FakeStorage(
        config=HOUSE_CONFIG if config is None else config,
        forecast_snapshot=house,
        solar_forecast_snapshot=solar,
    )


def _service(*, config=None, house=None, solar=None, **kwargs):
    """A forecast service over a store holding ``config`` and these snapshots."""
    return make_forecast_service(
        storage=_storage(config=config, house=house, solar=solar), **kwargs
    )


def _parked_house_build(started: asyncio.Event, release: asyncio.Event | None = None):
    """A house build that parks until ``release`` is set (for good without one)."""

    async def build(**_kwargs):
        started.set()
        await (release or asyncio.Event()).wait()
        return {"status": "unavailable"}

    return AsyncMock(side_effect=build)


def _bias_solar_snapshot(**fields) -> dict:
    """A kept solar snapshot with the bias correction applied."""
    timestamp = "2026-05-03T10:00:00+02:00"
    return {
        "status": "available",
        "generatedAt": REFERENCE_TIME.isoformat(),
        "points": [{"timestamp": timestamp, "value": 1250.25}],
        "rawPoints": [{"timestamp": timestamp, "value": 1250.25}],
        "correctedPoints": [{"timestamp": timestamp, "value": 900.5}],
        "biasCorrection": {
            "status": "applied",
            "effectiveVariant": "adjusted",
            "explainability": {},
        },
        **fields,
    }


class CoordinatorSolarForecastCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.enterContext(frozen_now(REFERENCE_TIME))

    async def test_refresh_forecast_persists_canonical_solar_snapshot(self) -> None:
        storage = _storage(config={})
        service = make_forecast_service(storage=storage)
        house_snapshot = {
            "status": "available",
            "currentSlot": {"timestamp": "2026-05-03T09:45:00+02:00"},
        }
        canonical = {
            "status": "available",
            "points": [{"timestamp": "2026-05-03T10:00:00+02:00", "value": 1200.0}],
        }

        with _builders(house=house_snapshot, canonical=canonical) as (
            house_cls,
            solar_cls,
        ):
            await service.async_refresh(reason="startup")
            await service.async_refresh(reason="slot_refresh")

        # Both halves, on every refresh, read today's actual history through
        # the service's one slot reader rather than one built for the refresh:
        # a builder with its own reader would reread the whole day every
        # quarter hour (issue #242).
        readers = {
            id(call.args[2])
            for call in (*house_cls.call_args_list, *solar_cls.call_args_list)
        }
        self.assertEqual(len(readers), 1)
        solar_snapshot = await service.canonical_solar_forecast(
            reference_time=REFERENCE_TIME
        )
        self.assertEqual(solar_snapshot["points"], canonical["points"])
        self.assertEqual(solar_snapshot["rawPoints"], canonical["points"])
        self.assertEqual(storage.saved_snapshots[-1], (house_snapshot, solar_snapshot))

    async def test_refresh_forecast_sends_the_publish_signal_with_its_reason(
        self,
    ) -> None:
        hass = FakeHass()
        coordinator = make_coordinator(_hass=hass)
        published = capture_signal(hass, SIGNAL_FORECAST_PUBLISHED)

        with _builders(house={"status": "available"}):
            await coordinator.forecast.async_refresh(reason="startup")

        self.assertEqual(published, ["startup"])

    async def test_the_refresh_warms_the_pipeline_with_the_snapshots_it_built(
        self,
    ) -> None:
        for house_status, warmed in (("available", True), ("unavailable", False)):
            with self.subTest(house_status=house_status):
                service = _service(config={})
                house_snapshot = {"status": house_status}

                with _builders(house=house_snapshot):
                    await service.async_refresh(reason="startup")

                # The cache-only reader serves what the warm-up built, or
                # nothing when the refresh left the pipeline cold.
                composition = service.house_forecast_composition()
                if warmed:
                    self.assertEqual(
                        composition["original_house_forecast"], house_snapshot
                    )
                else:
                    self.assertIsNone(composition)

    async def _added(self, sensor, hass):
        """``sensor`` as the platform leaves it: on ``hass`` and subscribed."""
        sensor.hass = hass
        sensor.async_write_ha_state = Mock()
        await sensor.async_added_to_hass()
        return sensor

    async def test_battery_forecast_sensors_publish_only_on_the_slot_aligned_rebuild(
        self,
    ) -> None:
        # An off-beat rebuild re-stamps the battery snapshot's first entry
        # partway through the slot, so its value covers only the remainder and
        # would drag HA's time-weighted hourly mean low. The five battery/grid
        # current-slot sensors therefore publish on reason="slot_refresh" alone;
        # the solar entities keep publishing on every refresh.
        sensor_module = importlib.import_module("custom_components.helman.sensor")
        entry = FakeConfigEntry()
        for reason, battery_writes in (("solar_bias_changed", 0), ("slot_refresh", 1)):
            with self.subTest(reason=reason):
                hass = FakeHass()
                coordinator = make_coordinator(_hass=hass)
                solar = await self._added(
                    sensor_module.HelmanSolarForecastEnergySensor(
                        coordinator, entry, "today", day_offset=0
                    ),
                    hass,
                )
                battery = await self._added(
                    sensor_module.HelmanGridExportForecastCurrentSensor(coordinator, entry),
                    hass,
                )

                with _builders(house={"status": "available"}):
                    await coordinator.forecast.async_refresh(reason=reason)

                solar.async_write_ha_state.assert_called_once_with()
                self.assertEqual(battery.async_write_ha_state.call_count, battery_writes)

    async def test_refresh_forecast_skips_unadded_forecast_entities(self) -> None:
        sensor_module = importlib.import_module("custom_components.helman.sensor")
        coordinator = make_coordinator()
        sensor = sensor_module.HelmanSolarForecastEnergySensor(
            coordinator, FakeConfigEntry(), "today", day_offset=0
        )
        sensor.async_write_ha_state = Mock()

        with _builders(house={"status": "available"}):
            await coordinator.forecast.async_refresh(reason="startup")

        sensor.async_write_ha_state.assert_not_called()

    async def test_a_raising_sensor_does_not_stop_the_others_publishing(self) -> None:
        sensor_module = importlib.import_module("custom_components.helman.sensor")
        hass = FakeHass()
        coordinator = make_coordinator(_hass=hass)
        entry = FakeConfigEntry()
        first, second = [
            await self._added(
                sensor_module.HelmanSolarForecastEnergySensor(
                    coordinator, entry, key, day_offset=offset
                ),
                hass,
            )
            for key, offset in (("today", 0), ("tomorrow", 1))
        ]
        first.async_write_ha_state.side_effect = RuntimeError("write failed")

        with (
            self.assertLogs("homeassistant.helpers.dispatcher", "ERROR"),
            _builders(house={"status": "available"}),
        ):
            await coordinator.forecast.async_refresh(reason="startup")

        first.async_write_ha_state.assert_called_once_with()
        second.async_write_ha_state.assert_called_once_with()

    async def test_get_forecast_serves_previous_slot_snapshots_without_rebuilding(
        self,
    ) -> None:
        """A read never rebuilds, however old either cached snapshot is.

        The whole point of P1: opening a card in a new 15-minute slot used to
        run the 56-day recorder scan inline, on either the solar or the house
        path.
        """
        # Both snapshots are from the slot before the one ``REFERENCE_TIME``
        # (21:16) falls in.
        previous_slot_at = "2026-03-20T21:00:00+01:00"
        service = _service(
            house=_house_snapshot(generatedAt=previous_slot_at),
            solar={
                "status": "available",
                "generatedAt": previous_slot_at,
                "points": [{"timestamp": previous_slot_at, "value": 900.5}],
                "rawPoints": [{"timestamp": previous_slot_at, "value": 1250.25}],
            },
        )

        with _builders() as (house_cls, solar_cls), forecast_response_builders():
            result = await service.get_forecast(forecast_days=7)

        house_cls.assert_not_called()
        solar_cls.assert_not_called()
        self.assertEqual(result["solar"]["points"][0]["value"], 900.5)
        self.assertEqual(
            service.house_forecast_composition()["original_house_forecast"]["generatedAt"],
            previous_slot_at,
        )

    async def test_get_forecast_without_a_house_snapshot_reports_it_unavailable(
        self,
    ) -> None:
        """No snapshot -- a first start, or one setup dropped -- is "never built".

        A config change is not staleness: setup drops a persisted snapshot that
        answers a different question (see the next test), and until the refresh
        builds one the pipeline runs on the unavailable placeholder.
        """
        service = _service()

        with forecast_response_builders():
            result = await service.get_forecast(forecast_days=7)

        # No solar snapshot at all is "never built", not "stale": the
        # unavailable status already says so, and a banner on top of it
        # would fire on every card in the seconds after a restart.
        self.assertIs(result["solar"]["staleness"]["isStale"], False)
        house_forecast = service.house_forecast_composition()["original_house_forecast"]
        self.assertEqual(house_forecast["status"], "unavailable")
        self.assertEqual(
            house_forecast["configFingerprint"],
            forecast_module.read_house_forecast_request(HOUSE_CONFIG).config_fingerprint,
        )

    async def test_a_snapshot_from_another_config_is_dropped_on_load(self) -> None:
        """What setup drops: a persisted snapshot whose fingerprint has moved."""
        for fingerprint, kept in (("stale-fingerprint", False), (None, True)):
            with self.subTest(kept=kept):
                stored = _house_snapshot()
                if fingerprint is not None:
                    stored["configFingerprint"] = fingerprint
                service = _service(house=stored)

                await service.battery_forecast()

                house_forecast = service.house_forecast_composition()[
                    "original_house_forecast"
                ]
                self.assertEqual(
                    house_forecast["status"], "available" if kept else "unavailable"
                )

    async def test_get_forecast_reports_staleness_for_both_halves(self) -> None:
        """The banner's data: under an hour is healthy, past it is a fault."""
        for age_minutes, expected_stale in ((30, False), (61, True)):
            with self.subTest(age_minutes=age_minutes):
                generated_at = (
                    REFERENCE_TIME - timedelta(minutes=age_minutes)
                ).isoformat()
                service = _service(
                    house=_house_snapshot(generatedAt=generated_at),
                    solar={
                        "status": "available",
                        "generatedAt": generated_at,
                        "points": [],
                        "rawPoints": [],
                    },
                )

                with forecast_response_builders():
                    result = await service.get_forecast(forecast_days=7)

                for half in ("solar", "house_consumption"):
                    staleness = result[half]["staleness"]
                    self.assertEqual(staleness["generatedAt"], generated_at)
                    self.assertIs(staleness["isStale"], expected_stale)
                    self.assertEqual(
                        staleness["reason"],
                        "stale_forecast" if expected_stale else None,
                    )
                    self.assertEqual(staleness["hint"] is None, not expected_stale)

    async def test_second_trigger_joins_the_refresh_already_in_flight(self) -> None:
        """A bias event landing on a quarter hour must not double the work."""
        service = _service(config={})
        started, release = asyncio.Event(), asyncio.Event()

        with _builders(house_build=_parked_house_build(started, release)) as (
            house_cls,
            _solar_cls,
        ):
            first = asyncio.create_task(service.async_refresh(reason="slot_refresh"))
            await started.wait()
            second = asyncio.create_task(
                service.async_refresh(reason="solar_bias_changed")
            )
            await asyncio.sleep(0)
            release.set()
            await asyncio.gather(first, second)
            self.assertEqual(house_cls.call_count, 1)

            # Once it has finished, the next trigger builds again.
            await service.async_refresh(reason="slot_refresh")
            self.assertEqual(house_cls.call_count, 2)

    async def test_a_fresh_caller_rebuilds_after_the_refresh_in_flight(self) -> None:
        """A snow button press must reach a rebuild that starts after it."""
        reasons: list[str] = []
        service = _service(config={}, publish=reasons.append)
        started, release = asyncio.Event(), asyncio.Event()

        with _builders(house_build=_parked_house_build(started, release)):
            first = asyncio.create_task(service.async_refresh(reason="slot_refresh"))
            await started.wait()
            second = asyncio.create_task(
                service.async_refresh(reason="snow_cover_changed", fresh=True)
            )
            await asyncio.sleep(0)
            release.set()
            await asyncio.gather(first, second)

        self.assertEqual(reasons, ["slot_refresh", "snow_cover_changed"])

    async def test_joining_caller_survives_a_failing_refresh(self) -> None:
        """The joiner does not adopt the in-flight run's failure."""
        started = asyncio.Event()

        async def failing_replan(**_kwargs) -> None:
            raise RuntimeError("replan failed")

        service = _service(config={}, request_replan=failing_replan)

        release = asyncio.Event()
        with (
            _builders(house_build=_parked_house_build(started, release))
            as (house_cls, _solar_cls),
            # Automation-owned actions ask for a re-plan after every rebuild.
            patch.object(
                forecast_module, "has_automation_owned_actions", return_value=True
            ),
        ):
            first = asyncio.create_task(service.async_refresh(reason="slot_refresh"))
            await started.wait()
            joiner = asyncio.create_task(
                service.async_refresh(reason="solar_bias_changed")
            )
            await asyncio.sleep(0)
            release.set()
            await joiner

            with self.assertRaises(RuntimeError):
                await first
            self.assertEqual(house_cls.call_count, 1)

    async def test_unload_cancels_an_in_flight_refresh_before_publication(self) -> None:
        publish = Mock()
        service = _service(config={}, publish=publish)
        started = asyncio.Event()

        with _builders(house_build=_parked_house_build(started)):
            caller = asyncio.create_task(service.async_refresh(reason="slot_refresh"))
            await started.wait()

            await service.async_unload()
            result = await asyncio.gather(caller, return_exceptions=True)

        self.assertIsInstance(result[0], asyncio.CancelledError)
        service.publish_forecast_entities(reason="slot_refresh")
        publish.assert_not_called()

    async def test_reload_waits_for_old_backfill_to_stop(self) -> None:
        # A solar snapshot with a point for the current slot and a configured
        # source entity make the solar back-fill ready on the publish beat.
        config = {
            "energy_nodes": {
                "solar": {"forecast": {"daily_energy_entity_ids": ["sensor.solar_today"]}}
            }
        }
        current_slot = "2026-03-20T21:15:00+01:00"
        solar = {
            "status": "available",
            "generatedAt": REFERENCE_TIME.isoformat(),
            "points": [{"timestamp": current_slot, "value": 100.0}],
            "rawPoints": [{"timestamp": current_slot, "value": 100.0}],
        }
        started, stopped, ran = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def old_backfill(*_args, **_kwargs):
            try:
                started.set()
                await asyncio.Event().wait()
            finally:
                stopped.set()

        async def new_backfill(*_args, **_kwargs):
            ran.set()

        backfill = "custom_components.helman.solar_forecast_backfill.async_backfill_solar_forecast_statistics"
        old = _service(config=config, solar=solar)
        with patch(backfill, side_effect=old_backfill):
            old.publish_forecast_entities(reason="startup")
            await started.wait()

            await old.async_unload()
        self.assertTrue(stopped.is_set())

        new = _service(config=config, solar=solar)
        with patch(backfill, side_effect=new_backfill):
            new.publish_forecast_entities(reason="startup")
            await asyncio.wait_for(ran.wait(), 1)

    async def test_get_forecast_uses_cached_corrected_points_without_rebuilding_solar_snapshot(self) -> None:
        service = _service(house=_house_snapshot(), solar=_bias_solar_snapshot())

        with _builders() as (house_cls, solar_cls), forecast_response_builders():
            result = await service.get_forecast(forecast_days=7)

        house_cls.assert_not_called()
        solar_cls.assert_not_called()
        self.assertEqual(result["solar"]["points"][0]["value"], 1250.25)
        self.assertEqual(result["solar"]["adjustedPoints"][0]["value"], 900.5)
        self.assertEqual(
            result["solar"]["biasCorrection"]["effectiveVariant"],
            "adjusted",
        )
        self.assertNotIn("rawPoints", result["solar"])

    async def test_get_forecast_reads_the_snow_cover_live_off_a_kept_snapshot(self) -> None:
        snapshot = _bias_solar_snapshot()
        snapshot["snowFreePoints"] = deepcopy(snapshot["rawPoints"])
        # A degraded rebuild kept the snapshot from before "Panels are clear"
        # was pressed; the live state has no snow left (#798).
        service = _service(
            house=_house_snapshot(),
            solar=snapshot,
            snow_cover=SimpleNamespace(
                cover_by_slot={}, payload={"coverPct": 0.0, "episodeStart": None}
            ),
        )

        with forecast_response_builders():
            result = await service.get_forecast(forecast_days=7)

        self.assertEqual(
            result["solar"]["biasCorrection"]["snowCover"],
            {"coverPct": 0.0, "episodeStart": None},
        )
        self.assertNotIn("snowFreePoints", result["solar"])
        # Today's correction layers ride along with the bias correction (#805).
        self.assertEqual(
            set(result["solar"]["biasCorrection"]["correctionLayers"]),
            {"rawWh", "profiledWh", "snowAwareWh", "finalWh"},
        )

    async def _canonical_after_refresh(self, service, raw_solar: dict) -> dict:
        """The solar snapshot a refresh builds from ``raw_solar``."""
        with _builders(
            raw_solar=raw_solar,
            canonical={"status": "available", "points": raw_solar["points"]},
        ):
            await service.async_refresh(reason="startup")
        return await service.canonical_solar_forecast(reference_time=REFERENCE_TIME)

    async def test_build_canonical_solar_forecast_keeps_raw_points_and_corrected_points_separate(self) -> None:
        raw_points = [
            {"timestamp": "2026-05-05T10:00:00+02:00", "value": 1000.0},
        ]
        adjusted_points = [
            {"timestamp": "2026-05-05T10:00:00+02:00", "value": 750.0},
        ]
        bias_result = SimpleNamespace(
            status="applied",
            effective_variant="adjusted",
            adjusted_points=adjusted_points,
            explainability=None,
            snow_free_points=None,
            profile_points=raw_points,
            snow_aware_points=adjusted_points,
        )
        service = _service(
            config={},
            bias=SimpleNamespace(build_adjustment_result=Mock(return_value=bias_result)),
        )

        snapshot = await self._canonical_after_refresh(
            service, {"status": "available", "points": raw_points}
        )

        self.assertEqual(snapshot["points"], raw_points)
        self.assertEqual(snapshot["rawPoints"], raw_points)
        # rawPoints must survive anything a consumer does to the live points.
        self.assertIsNot(snapshot["rawPoints"], snapshot["points"])
        self.assertIsNot(snapshot["rawPoints"][0], snapshot["points"][0])
        self.assertEqual(snapshot["correctedPoints"], adjusted_points)
        self.assertEqual(snapshot["profilePoints"], raw_points)
        self.assertEqual(snapshot["snowAwarePoints"], adjusted_points)
        self.assertEqual(snapshot["biasCorrection"]["status"], "applied")
        self.assertEqual(
            snapshot["biasCorrection"]["effectiveVariant"],
            "adjusted",
        )

    async def test_canonical_snapshot_carries_the_snow_cover_without_a_profile(
        self,
    ) -> None:
        service_mod = importlib.import_module(
            "custom_components.helman.solar_bias_correction.service"
        )
        raw_points = [
            {"timestamp": f"2026-03-20T{hhmm}:00+01:00", "value": 100.0}
            for hhmm in ("21:00", "21:15", "21:30")
        ]
        # No training yet: the raw variant, which the planner reads as is.
        bias = service_mod.SolarBiasCorrectionService(
            FakeHass(), SimpleNamespace(), bias_models.read_bias_config({})
        )
        snow_cover = SimpleNamespace(
            cover_by_slot={
                datetime.fromisoformat(point["timestamp"]): 0.75 for point in raw_points
            },
            payload={"coverPct": 75.0},
            async_update=AsyncMock(),
        )
        service = _service(config={}, bias=bias, snow_cover=snow_cover)

        snapshot = await self._canonical_after_refresh(
            service, {"status": "available", "points": raw_points}
        )

        # REFERENCE_TIME is 21:16: the elapsed 21:00 slot keeps its value.
        self.assertEqual(
            [p["value"] for p in snapshot["correctedPoints"]], [100.0, 25.0, 25.0]
        )
        self.assertEqual(snapshot["rawPoints"], raw_points)
        self.assertEqual(snapshot["biasCorrection"]["effectiveVariant"], "raw")
        # What snow takes away, and the cover, for the card (#798).
        self.assertEqual(snapshot["snowFreePoints"], raw_points)

    async def test_canonical_snapshot_scales_todays_remaining_slots_by_the_live_day_ratio(
        self,
    ) -> None:
        service = _service(
            config={}, bias=trained_bias_service(bias_models.read_bias_config({}))
        )
        # REFERENCE_TIME is 21:16: four evening slots, the first two elapsed
        # at half their forecast -- half the day's energy, so the live ratio
        # applies in full.
        raw_points = [
            {"timestamp": f"2026-03-20T{hhmm}:00+01:00", "value": 100.0}
            for hhmm in ("20:45", "21:00", "21:15", "21:30")
        ] + [{"timestamp": "2026-03-21T10:00:00+01:00", "value": 100.0}]
        actual_history = [
            {"timestamp": f"2026-03-20T{hhmm}:00+01:00", "value": 50.0}
            for hhmm in ("20:45", "21:00")
        ]

        snapshot = await self._canonical_after_refresh(
            service,
            {"status": "available", "points": raw_points, "actualHistory": actual_history},
        )

        self.assertEqual(
            [p["value"] for p in snapshot["correctedPoints"]],
            [100.0, 100.0, 50.0, 50.0, 100.0],
        )
        self.assertEqual(snapshot["rawPoints"], raw_points)


class DegradedSolarRebuildTests(unittest.IsolatedAsyncioTestCase):
    """A build that found nothing must not throw away one that did.

    Regression guard for #30. The store only skips a write when the hash is
    unchanged, so caching an empty snapshot also persisted it over the good
    one and the loss survived a further restart.
    """

    def setUp(self) -> None:
        self.enterContext(frozen_now(REFERENCE_TIME))

    @staticmethod
    def _good_solar_snapshot() -> dict:
        return {
            "status": "available",
            "generatedAt": "2026-03-20T20:45:00+01:00",
            "points": [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 1200.0}],
            "rawPoints": [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 1200.0}],
        }

    _EMPTY = {"status": "unavailable", "points": []}

    async def _refresh(self, *, stored_solar, build, house=None):
        """Refresh over ``stored_solar`` with a solar build of ``build``.

        Returns the solar snapshot served afterwards and the store.
        """
        storage = _storage(config={}, solar=stored_solar)
        service = make_forecast_service(storage=storage)
        with _builders(house=house, canonical=build):
            await service.async_refresh(reason="startup")
        return service, storage

    async def test_a_provider_that_is_not_there_yet_keeps_the_stored_forecast(
        self,
    ) -> None:
        """Startup with the provider's entities absent, the #30 scenario."""
        cached = self._good_solar_snapshot()
        house_snapshot = {"status": "unavailable"}

        service, storage = await self._refresh(
            stored_solar=cached, build=self._EMPTY, house=house_snapshot
        )

        self.assertEqual(
            await service.canonical_solar_forecast(reference_time=REFERENCE_TIME),
            cached,
        )
        # The persist is the damage that outlives the restart: the good
        # snapshot has to go back to the store, not the empty one.
        self.assertEqual(storage.saved_snapshots, [(house_snapshot, cached)])

    async def test_a_fresh_install_still_adopts_its_first_build(self) -> None:
        """Nothing to preserve means nothing to weigh the empty build against."""
        service, _storage_ = await self._refresh(stored_solar=None, build=self._EMPTY)

        snapshot = await service.canonical_solar_forecast(reference_time=REFERENCE_TIME)
        self.assertEqual(snapshot["status"], "unavailable")
        self.assertEqual(snapshot["generatedAt"], REFERENCE_TIME.isoformat())

    async def test_a_partial_build_still_replaces_a_full_one(self) -> None:
        """``partial`` is the steady state whenever the provider publishes fewer
        days ahead than there are configured entities. Refusing it would freeze
        the forecast at the first available build and never move again."""
        partial = {
            "status": "partial",
            "points": [{"timestamp": "2026-03-20T21:15:00+01:00", "value": 800.0}],
        }

        service, _storage_ = await self._refresh(
            stored_solar=self._good_solar_snapshot(), build=partial
        )

        snapshot = await service.canonical_solar_forecast(reference_time=REFERENCE_TIME)
        self.assertEqual(snapshot["status"], "partial")
        self.assertEqual(snapshot["points"], partial["points"])

    async def test_the_preserved_forecast_renders_and_ages_into_the_banner(
        self,
    ) -> None:
        """The card keeps its points; the aging ``generatedAt`` is what tells
        the user the provider has stopped answering."""
        generated_at = (REFERENCE_TIME - timedelta(minutes=90)).isoformat()
        cached = self._good_solar_snapshot()
        cached["generatedAt"] = generated_at
        storage = _storage(solar=cached)
        service = make_forecast_service(storage=storage)

        with _builders(
            house=_house_snapshot(generatedAt=generated_at), canonical=self._EMPTY
        ):
            await service.async_refresh(reason="startup")
        with forecast_response_builders():
            result = await service.get_forecast(forecast_days=7)

        self.assertEqual(result["solar"]["points"][0]["value"], 1200.0)
        staleness = result["solar"]["staleness"]
        self.assertIs(staleness["isStale"], True)
        self.assertEqual(staleness["reason"], "stale_forecast")


if __name__ == "__main__":
    unittest.main()
