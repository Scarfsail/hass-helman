from __future__ import annotations
from custom_components.helman.const import SIGNAL_FORECAST_PUBLISHED
from tests._fakes import FakeConfigEntry, FakeHass, capture_signal, make_coordinator

import importlib
import asyncio
import sys
import unittest
from contextlib import ExitStack, contextmanager
from copy import deepcopy
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from datetime import datetime

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")


def _make_matching_house_snapshot(
    coordinator_module,
    *,
    config_fingerprint: str,
) -> dict:
    """A house snapshot that passes _has_matching_forecast_snapshot."""
    return {
        "status": "available",
        "generatedAt": REFERENCE_TIME.isoformat(),
        "model": coordinator_module.HOUSE_FORECAST_MODEL_ID,
        "actualHistory": [],
        "trainingWindowDays": 56,
        "requiredHistoryDays": 14,
        "configFingerprint": config_fingerprint,
        "sourceGranularityMinutes": (
            coordinator_module.FORECAST_CANONICAL_GRANULARITY_MINUTES
        ),
        "forecastDaysAvailable": coordinator_module.MAX_FORECAST_DAYS,
    }


def _make_refresh_only_coordinator(coordinator_module):
    """A coordinator carrying just the bookkeeping the refresh guard needs."""
    coordinator = make_coordinator()
    coordinator.forecast._create_task = asyncio.create_task
    coordinator.forecast._refresh_tasks = set()
    coordinator.forecast._forecast_refresh_task = None
    # The bias handler also bridges the change onto the bus for the cards.
    coordinator.fired_events: list[tuple[str, dict]] = []
    coordinator._hass = SimpleNamespace(
        bus=SimpleNamespace(
            async_fire=lambda event_type, event_data=None: (
                coordinator.fired_events.append((event_type, dict(event_data or {})))
            )
        )
    )
    return coordinator


@contextmanager
def _patched_forecast_response_builders(coordinator_module):
    """Stand in for every response builder get_forecast calls.

    The payload shaping is covered by the response-builder tests; here only
    what get_forecast itself decides is under test.
    """
    with ExitStack() as stack:
        for name, kwargs in (
            (
                "GridPriceForecastBuilder",
                {
                    "return_value": SimpleNamespace(
                        build=Mock(
                            return_value={
                                "export": {
                                    "status": "available",
                                    "currentPrice": 2.5,
                                },
                                "import": {
                                    "status": "available",
                                    "currentPrice": 7.0,
                                },
                            }
                        ),
                        build_export_price_snapshot=Mock(
                            return_value={
                                "status": "available",
                                "currentPrice": 2.5,
                            }
                        ),
                    )
                },
            ),
            (
                "build_solar_forecast_response",
                {"side_effect": lambda snapshot, **kwargs: deepcopy(snapshot)},
            ),
            (
                "build_house_forecast_response",
                {"side_effect": lambda snapshot, **kwargs: {"kind": "house"}},
            ),
            ("build_battery_forecast_response", {"return_value": {"kind": "battery"}}),
            ("build_grid_flow_forecast_snapshot", {"return_value": {"kind": "grid"}}),
            (
                "build_grid_flow_forecast_response",
                {"return_value": {"kind": "grid-flow"}},
            ),
            (
                "build_grid_price_forecast_response",
                {
                    "return_value": {
                        "exportPriceUnit": "CZK/kWh",
                        "currentExportPrice": 2.5,
                        "exportPricePoints": [],
                        "importPriceUnit": "CZK/kWh",
                        "currentImportPrice": 7.0,
                        "importPricePoints": [],
                    }
                },
            ),
        ):
            stack.enter_context(
                patch.object(coordinator_module, name, create=True, **kwargs)
            )
        yield


class CoordinatorSolarForecastCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        from homeassistant.util import dt as dt_util

        patcher = patch.object(dt_util, "now", return_value=REFERENCE_TIME)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _load_coordinator_module(self):
        return importlib.import_module("custom_components.helman.forecast.service")

    async def test_refresh_forecast_persists_canonical_solar_snapshot(self) -> None:
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}
        coordinator.forecast._cached_forecast = None
        coordinator.forecast._slot_history = None
        coordinator.forecast._ingest_grid_export_price = Mock(
            return_value={"status": "available", "currentPrice": 2.5}
        )
        coordinator.forecast._cached_solar_forecast = None
        coordinator.forecast._invalidate_pipeline_cache = Mock()
        coordinator.forecast._async_refresh_automation_input_bundle = AsyncMock(
            return_value=True
        )
        coordinator.forecast._storage = SimpleNamespace(async_save_snapshots=AsyncMock())

        house_snapshot = {"status": "available", "currentSlot": {"timestamp": "2026-05-03T09:45:00+02:00"}}
        solar_snapshot = {
            "status": "available",
            "points": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1200.0}
            ],
            "rawPoints": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1500.0}
            ],
            "generatedAt": "2026-05-03T09:45:00+02:00",
        }

        builder_instance = SimpleNamespace(build=AsyncMock(return_value=house_snapshot))
        coordinator.forecast._build_canonical_solar_forecast = Mock(
            return_value=solar_snapshot
        )
        raw_forecast_builder = SimpleNamespace(
            build=AsyncMock(return_value={})
        )

        with (
            patch.object(
                coordinator_module,
                "ConsumptionForecastBuilder",
                return_value=builder_instance,
            ),
            patch.object(
                coordinator_module,
                "SolarForecastBuilder",
                return_value=raw_forecast_builder,
            ) as raw_forecast_builder_cls,
        ):
            await coordinator.forecast._async_build_forecast_snapshots(
                reference_time=REFERENCE_TIME, reason="startup"
            )

        # The solar half reads today's actual history through the
        # coordinator's own slot reader, not one built for this refresh --
        # a builder with its own reader would reread the whole day every
        # quarter hour (issue #242).
        self.assertIs(
            raw_forecast_builder_cls.call_args.args[2],
            coordinator.forecast._slot_history,
        )
        self.assertEqual(coordinator.forecast._cached_forecast, house_snapshot)
        self.assertEqual(coordinator.forecast._cached_solar_forecast, solar_snapshot)
        coordinator.forecast._storage.async_save_snapshots.assert_awaited_once_with(
            house_snapshot=house_snapshot,
            solar_snapshot=solar_snapshot,
        )

    def _publishing_coordinator(self):
        """A coordinator whose forecast build runs through to the publish."""
        coordinator = make_coordinator()
        coordinator._active_config = {}
        coordinator.forecast._cached_forecast = None
        coordinator.forecast._slot_history = None
        coordinator.forecast._ingest_grid_export_price = Mock(
            return_value={"status": "available", "currentPrice": 2.5}
        )
        coordinator.forecast._cached_solar_forecast = None
        coordinator.forecast._invalidate_pipeline_cache = Mock()
        coordinator.forecast._async_refresh_automation_input_bundle = AsyncMock(
            return_value=True
        )
        coordinator.forecast._storage = SimpleNamespace(async_save_snapshots=AsyncMock())
        coordinator.forecast._build_canonical_solar_forecast = Mock(
            return_value={"status": "available", "points": [], "rawPoints": []}
        )
        return coordinator

    async def _build(self, coordinator, *, reason: str) -> None:
        coordinator_module = self._load_coordinator_module()
        with (
            patch.object(
                coordinator_module,
                "ConsumptionForecastBuilder",
                return_value=SimpleNamespace(
                    build=AsyncMock(return_value={"status": "available"})
                ),
            ),
            patch.object(
                coordinator_module,
                "SolarForecastBuilder",
                return_value=SimpleNamespace(build=AsyncMock(return_value={})),
            ),
        ):
            await coordinator.forecast._async_build_forecast_snapshots(
                reference_time=REFERENCE_TIME, reason=reason
            )

    @staticmethod
    async def _added(sensor, hass):
        """``sensor`` as the platform leaves it: on ``hass`` and subscribed."""
        sensor.hass = hass
        sensor.async_write_ha_state = Mock()
        await sensor.async_added_to_hass()
        return sensor

    async def test_refresh_forecast_sends_the_publish_signal_with_its_reason(
        self,
    ) -> None:
        coordinator = self._publishing_coordinator()
        published = capture_signal(coordinator._hass, SIGNAL_FORECAST_PUBLISHED)

        await self._build(coordinator, reason="startup")

        self.assertEqual(published, ["startup"])

    async def test_the_refresh_warms_the_pipeline_with_the_snapshots_it_built(
        self,
    ) -> None:
        coordinator_module = self._load_coordinator_module()
        for house_status, warmed in (("available", True), ("unavailable", False)):
            with self.subTest(house_status=house_status):
                coordinator = self._publishing_coordinator()
                coordinator.forecast._async_current_pipeline = AsyncMock()
                house_snapshot = {"status": house_status}
                with (
                    patch.object(
                        coordinator_module,
                        "ConsumptionForecastBuilder",
                        return_value=SimpleNamespace(
                            build=AsyncMock(return_value=house_snapshot)
                        ),
                    ),
                    patch.object(
                        coordinator_module,
                        "SolarForecastBuilder",
                        return_value=SimpleNamespace(build=AsyncMock(return_value={})),
                    ),
                ):
                    await coordinator.forecast._async_build_forecast_snapshots(
                        reference_time=REFERENCE_TIME, reason="startup"
                    )

                if warmed:
                    coordinator.forecast._async_current_pipeline.assert_awaited_once_with(
                        REFERENCE_TIME,
                        in_flight=(house_snapshot, coordinator.forecast._cached_solar_forecast),
                    )
                else:
                    coordinator.forecast._async_current_pipeline.assert_not_awaited()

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
                coordinator = self._publishing_coordinator()
                solar = await self._added(
                    sensor_module.HelmanSolarForecastEnergySensor(
                        coordinator, entry, "today", day_offset=0
                    ),
                    coordinator._hass,
                )
                battery = await self._added(
                    sensor_module.HelmanGridExportForecastCurrentSensor(coordinator, entry),
                    coordinator._hass,
                )

                await self._build(coordinator, reason=reason)

                solar.async_write_ha_state.assert_called_once_with()
                self.assertEqual(battery.async_write_ha_state.call_count, battery_writes)

    async def test_refresh_forecast_skips_unadded_forecast_entities(self) -> None:
        sensor_module = importlib.import_module("custom_components.helman.sensor")
        coordinator = self._publishing_coordinator()
        sensor = sensor_module.HelmanSolarForecastEnergySensor(
            coordinator, FakeConfigEntry(), "today", day_offset=0
        )
        sensor.async_write_ha_state = Mock()

        await self._build(coordinator, reason="startup")

        sensor.async_write_ha_state.assert_not_called()

    async def test_a_raising_sensor_does_not_stop_the_others_publishing(self) -> None:
        sensor_module = importlib.import_module("custom_components.helman.sensor")
        coordinator = self._publishing_coordinator()
        entry = FakeConfigEntry()
        first, second = [
            await self._added(
                sensor_module.HelmanSolarForecastEnergySensor(
                    coordinator, entry, key, day_offset=offset
                ),
                coordinator._hass,
            )
            for key, offset in (("today", 0), ("tomorrow", 1))
        ]
        first.async_write_ha_state.side_effect = RuntimeError("write failed")

        with self.assertLogs("homeassistant.helpers.dispatcher", "ERROR"):
            await self._build(coordinator, reason="startup")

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
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}
        # Both snapshots are from the slot before the one `REFERENCE_TIME`
        # (21:16) falls in.
        previous_slot_at = "2026-03-20T21:00:00+01:00"
        coordinator.forecast._cached_forecast = {
            "status": "available",
            "generatedAt": previous_slot_at,
            "currentSlot": {"timestamp": previous_slot_at},
        }
        coordinator.forecast._cached_solar_forecast = {
            "status": "available",
            "generatedAt": previous_slot_at,
            "points": [{"timestamp": previous_slot_at, "value": 900.5}],
            "rawPoints": [{"timestamp": previous_slot_at, "value": 1250.25}],
        }
        coordinator.forecast._storage = SimpleNamespace(config={})
        coordinator._active_config = {
            "energy_nodes": {
                "house": {
                    "forecast": {"total_energy_entity_id": "sensor.house_total"}
                }
            }
        }
        coordinator.forecast._invalidate_pipeline_cache = Mock()
        coordinator.forecast._async_refresh_forecast = AsyncMock()
        coordinator.forecast._async_current_pipeline = AsyncMock(
            return_value=SimpleNamespace(
                original_house_forecast=coordinator.forecast._cached_forecast,
                adjusted_house_forecast={"status": "available"},
                battery_forecast={"status": "available", "series": []},
            )
        )

        with _patched_forecast_response_builders(coordinator_module):
            result = await coordinator.get_forecast(
                forecast_days=7
            )

        coordinator.forecast._async_refresh_forecast.assert_not_awaited()
        self.assertEqual(result["solar"]["points"][0]["value"], 900.5)
        self.assertIs(coordinator.forecast._cached_forecast["status"], "available")

    async def test_get_forecast_without_a_house_snapshot_reports_it_unavailable(
        self,
    ) -> None:
        """No snapshot -- a first start, or one setup dropped -- is "never built".

        A config change is not staleness: setup drops a persisted snapshot that
        answers a different question (see the next test), and until the refresh
        builds one the pipeline runs on the unavailable placeholder.
        """
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator.forecast._cached_forecast = None
        coordinator.forecast._cached_solar_forecast = None
        coordinator.forecast._storage = SimpleNamespace(config={})
        coordinator._active_config = {
            "energy_nodes": {
                "house": {
                    "forecast": {"total_energy_entity_id": "sensor.house_total"}
                }
            }
        }
        coordinator.forecast._async_prepare_forecast_pipeline_inputs = AsyncMock(
            return_value=SimpleNamespace(
                schedule_signature=(),
                appliance_schedule_signature=(),
                schedule_effective_signature=None,
            )
        )
        coordinator.forecast._async_build_appliance_forecast_pipeline = AsyncMock(
            side_effect=lambda **kwargs: SimpleNamespace(
                original_house_forecast=kwargs["house_forecast"],
                adjusted_house_forecast={"status": "unavailable"},
                battery_forecast={"status": "unavailable", "series": []},
            )
        )

        with _patched_forecast_response_builders(coordinator_module):
            result = await coordinator.get_forecast(forecast_days=7)

        # No solar snapshot at all is "never built", not "stale": the
        # unavailable status already says so, and a banner on top of it
        # would fire on every card in the seconds after a restart.
        self.assertIs(result["solar"]["staleness"]["isStale"], False)
        house_forecast = (
            coordinator.forecast._async_build_appliance_forecast_pipeline.await_args.kwargs[
                "house_forecast"
            ]
        )
        self.assertEqual(house_forecast["status"], "unavailable")
        self.assertEqual(
            house_forecast["configFingerprint"],
            coordinator_module.read_house_forecast_request(
                coordinator._active_config
            ).config_fingerprint,
        )

    def test_a_snapshot_from_another_config_does_not_match(self) -> None:
        """What setup drops: a persisted snapshot whose fingerprint has moved."""
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        request = coordinator_module.read_house_forecast_request(
            {
                "energy_nodes": {
                    "house": {
                        "forecast": {"total_energy_entity_id": "sensor.house_total"}
                    }
                }
            }
        )

        def matches(config_fingerprint: str) -> bool:
            coordinator.forecast._cached_forecast = _make_matching_house_snapshot(
                coordinator_module, config_fingerprint=config_fingerprint
            )
            return coordinator.forecast._has_matching_forecast_snapshot(
                total_energy_entity_id=request.total_energy_entity_id,
                training_window_days=request.training_window_days,
                min_history_days=request.min_history_days,
                config_fingerprint=request.config_fingerprint,
            )

        self.assertFalse(matches("stale-fingerprint"))
        self.assertTrue(matches(request.config_fingerprint))

    async def test_get_forecast_reports_staleness_for_both_halves(self) -> None:
        """The banner's data: under an hour is healthy, past it is a fault."""
        coordinator_module = self._load_coordinator_module()
        for age_minutes, expected_stale in ((30, False), (61, True)):
            with self.subTest(age_minutes=age_minutes):
                generated_at = (
                    REFERENCE_TIME - timedelta(minutes=age_minutes)
                ).isoformat()
                coordinator = make_coordinator()
                coordinator._hass = FakeHass()
                coordinator.forecast._hass = coordinator._hass
                coordinator._active_config = {}
                coordinator.forecast._cached_forecast = {
                    "status": "available",
                    "generatedAt": generated_at,
                }
                coordinator.forecast._cached_solar_forecast = {
                    "status": "available",
                    "generatedAt": generated_at,
                    "points": [],
                    "rawPoints": [],
                }
                coordinator.forecast._storage = SimpleNamespace(config={})
                coordinator._active_config = {
                    "energy_nodes": {
                        "house": {
                            "forecast": {"total_energy_entity_id": "sensor.house_total"}
                        }
                    }
                }
                coordinator.forecast._invalidate_pipeline_cache = Mock()
                coordinator.forecast._async_current_pipeline = AsyncMock(
                    return_value=SimpleNamespace(
                        original_house_forecast=coordinator.forecast._cached_forecast,
                        adjusted_house_forecast={"status": "available"},
                        battery_forecast={"status": "available", "series": []},
                    )
                )

                with _patched_forecast_response_builders(coordinator_module):
                    result = await coordinator.get_forecast(
                        forecast_days=7
                    )

                for half in ("solar", "house_consumption"):
                    staleness = result[half]["staleness"]
                    self.assertEqual(staleness["generatedAt"], generated_at)
                    self.assertIs(staleness["isStale"], expected_stale)
                    self.assertEqual(
                        staleness["reason"],
                        "stale_forecast" if expected_stale else None,
                    )
                    self.assertEqual(
                        staleness["hint"] is None, not expected_stale
                    )

    async def test_second_trigger_joins_the_refresh_already_in_flight(self) -> None:
        """A bias event landing on a quarter hour must not double the work."""
        coordinator_module = self._load_coordinator_module()
        coordinator = _make_refresh_only_coordinator(coordinator_module)
        started = asyncio.Event()
        release = asyncio.Event()

        async def _slow_refresh(*, reason: str, reference_time=None) -> None:
            started.set()
            await release.wait()

        coordinator.forecast._async_run_forecast_refresh = AsyncMock(
            side_effect=_slow_refresh
        )

        first = asyncio.create_task(
            coordinator.forecast._async_refresh_forecast(reason="slot_refresh")
        )
        await started.wait()
        second = asyncio.create_task(
            coordinator.forecast._async_refresh_forecast(reason="solar_bias_changed")
        )
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(first, second)

        coordinator.forecast._async_run_forecast_refresh.assert_awaited_once()
        self.assertIsNone(coordinator.forecast._forecast_refresh_task)

    async def test_a_fresh_caller_rebuilds_after_the_refresh_in_flight(self) -> None:
        """A snow button press must reach a rebuild that starts after it."""
        coordinator_module = self._load_coordinator_module()
        coordinator = _make_refresh_only_coordinator(coordinator_module)
        started = asyncio.Event()
        release = asyncio.Event()
        reasons = []

        async def _slow_refresh(*, reason: str, reference_time=None) -> None:
            reasons.append(reason)
            started.set()
            await release.wait()

        coordinator.forecast._async_run_forecast_refresh = AsyncMock(
            side_effect=_slow_refresh
        )

        first = asyncio.create_task(
            coordinator.forecast._async_refresh_forecast(reason="slot_refresh")
        )
        await started.wait()
        second = asyncio.create_task(
            coordinator.forecast._async_refresh_forecast(
                reason="snow_cover_changed", fresh=True
            )
        )
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(first, second)

        self.assertEqual(reasons, ["slot_refresh", "snow_cover_changed"])
        self.assertIsNone(coordinator.forecast._forecast_refresh_task)

    async def test_joining_caller_survives_a_failing_refresh(self) -> None:
        """The joiner does not adopt the in-flight run's failure."""
        coordinator_module = self._load_coordinator_module()
        coordinator = _make_refresh_only_coordinator(coordinator_module)
        started = asyncio.Event()

        async def _failing_refresh(*, reason: str, reference_time=None) -> None:
            started.set()
            await asyncio.sleep(0)
            raise RuntimeError("recorder unavailable")

        coordinator.forecast._async_run_forecast_refresh = AsyncMock(
            side_effect=_failing_refresh
        )

        first = asyncio.create_task(
            coordinator.forecast._async_refresh_forecast(reason="slot_refresh")
        )
        await started.wait()
        await coordinator.forecast._async_refresh_forecast(reason="solar_bias_changed")

        with self.assertRaises(RuntimeError):
            await first
        coordinator.forecast._async_run_forecast_refresh.assert_awaited_once()

    async def test_unload_cancels_an_in_flight_refresh_before_publication(self) -> None:
        coordinator = make_coordinator()
        started = asyncio.Event()
        publish = Mock()
        coordinator.forecast._publish = publish

        async def _slow_refresh(*, reason, reference_time=None):
            started.set()
            await asyncio.Event().wait()

        coordinator.forecast._async_run_forecast_refresh = _slow_refresh
        caller = asyncio.create_task(
            coordinator.forecast._async_refresh_forecast(reason="slot_refresh")
        )
        await started.wait()

        await coordinator.forecast.async_unload()
        result = await asyncio.gather(caller, return_exceptions=True)

        self.assertIsInstance(result[0], asyncio.CancelledError)
        self.assertIsNone(coordinator.forecast._forecast_refresh_task)
        coordinator.forecast.publish_forecast_entities(reason="slot_refresh")
        publish.assert_not_called()

    async def test_reload_waits_for_old_backfill_to_stop(self) -> None:
        old = make_coordinator().forecast
        started = asyncio.Event()
        stopped = asyncio.Event()

        async def _old_backfill():
            try:
                started.set()
                await asyncio.Event().wait()
            finally:
                stopped.set()

        old_job = old._backfill_jobs[0]
        old_job.ready = lambda: True
        old_job.start = _old_backfill
        old._maybe_start_backfill_jobs()
        await started.wait()
        old_task = old_job.task

        await old.async_unload()
        self.assertTrue(stopped.is_set())
        self.assertTrue(old_task.done())

        new = make_coordinator().forecast
        ran = asyncio.Event()

        async def _new_backfill():
            ran.set()

        new_job = new._backfill_jobs[0]
        new_job.ready = lambda: True
        new_job.start = _new_backfill
        new._maybe_start_backfill_jobs()
        await new_job.task
        self.assertTrue(ran.is_set())

    async def test_solar_bias_event_rebuilds_immediately(self) -> None:
        """No 30 s debounce any more: a trained profile applies at once."""
        coordinator_module = self._load_coordinator_module()
        coordinator = _make_refresh_only_coordinator(coordinator_module)
        coordinator._async_refresh_forecast = AsyncMock()

        coordinator._on_solar_bias_changed()
        await asyncio.sleep(0)

        coordinator._async_refresh_forecast.assert_awaited_once_with(
            reason="solar_bias_changed"
        )
        # ...and the cards hear about it under the one event name they
        # subscribe to, rather than having to know the bias event exists.
        self.assertEqual(
            coordinator.fired_events,
            [("helman_data_changed", {"kind": "solar_bias"})],
        )

    async def test_get_forecast_uses_cached_corrected_points_without_rebuilding_solar_snapshot(self) -> None:
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}
        coordinator.forecast._forecast_cache_revision = 0
        coordinator.forecast._cached_forecast = {"status": "available"}
        coordinator.forecast._cached_solar_forecast = {
            "status": "available",
            "generatedAt": REFERENCE_TIME.isoformat(),
            "points": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1250.25}
            ],
            "rawPoints": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1250.25}
            ],
            "correctedPoints": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 900.5}
            ],
            "biasCorrection": {
                "status": "applied",
                "effectiveVariant": "adjusted",
                "explainability": {},
            },
        }
        coordinator.forecast._storage = SimpleNamespace(config={})
        coordinator.forecast._slot_history = None
        coordinator.forecast._ingest_grid_export_price = Mock(
            return_value={"status": "available", "currentPrice": 2.5}
        )
        coordinator._active_config = {
            "energy_nodes": {
                "house": {
                    "forecast": {"total_energy_entity_id": "sensor.house_total"}
                }
            }
        }
        coordinator._has_compatible_forecast_snapshot = Mock(return_value=True)
        coordinator.forecast._async_refresh_forecast_and_request_automation = AsyncMock()
        coordinator.forecast._async_current_pipeline = AsyncMock(
            return_value=SimpleNamespace(
                original_house_forecast=coordinator.forecast._cached_forecast,
                adjusted_house_forecast={"status": "available"},
                battery_forecast={"status": "available", "series": []},
            )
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

        def fake_solar_response(snapshot, **kwargs):
            response = deepcopy(snapshot)
            corrected_points = kwargs.get("corrected_points")
            if corrected_points:
                response["adjustedPoints"] = deepcopy(corrected_points)
            response.pop("rawPoints", None)
            response.pop("correctedPoints", None)
            return response

        with (
            patch.object(
                coordinator_module,
                "GridPriceForecastBuilder",
                return_value=builder_instance,
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_solar_forecast_response",
                side_effect=fake_solar_response,
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_house_forecast_response",
                return_value={"kind": "house"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_battery_forecast_response",
                return_value={"kind": "battery"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_grid_flow_forecast_snapshot",
                return_value={"canonical": "grid"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_grid_flow_forecast_response",
                return_value={"kind": "grid-flow"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_grid_price_forecast_response",
                return_value={
                    "exportPriceUnit": None,
                    "currentExportPrice": None,
                    "exportPricePoints": [],
                    "importPriceUnit": None,
                    "currentImportPrice": None,
                    "importPricePoints": [],
                },
                create=True,
            ),
        ):
            result = await coordinator.get_forecast(forecast_days=7)

        self.assertEqual(result["solar"]["points"][0]["value"], 1250.25)
        self.assertEqual(result["solar"]["adjustedPoints"][0]["value"], 900.5)
        self.assertEqual(
            result["solar"]["biasCorrection"]["effectiveVariant"],
            "adjusted",
        )
        self.assertNotIn("rawPoints", result["solar"])
        coordinator.forecast._async_refresh_forecast_and_request_automation.assert_not_awaited()

    async def test_get_forecast_reads_the_snow_cover_live_off_a_kept_snapshot(self) -> None:
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}
        coordinator.forecast._forecast_cache_revision = 0
        coordinator.forecast._cached_forecast = {"status": "available"}
        coordinator.forecast._cached_solar_forecast = {
            "status": "available",
            "generatedAt": REFERENCE_TIME.isoformat(),
            "points": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1250.25}
            ],
            "rawPoints": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1250.25}
            ],
            "correctedPoints": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 900.5}
            ],
            "snowFreePoints": [
                {"timestamp": "2026-05-03T10:00:00+02:00", "value": 1250.25}
            ],
            "biasCorrection": {
                "status": "applied",
                "effectiveVariant": "adjusted",
                "explainability": {},
            },
        }
        # A degraded rebuild kept the snapshot from before "Panels are clear"
        # was pressed; the live state has no snow left (#798).
        coordinator.forecast._snow_cover_provider = lambda: SimpleNamespace(
            cover_by_slot={}, payload={"coverPct": 0.0, "episodeStart": None}
        )
        coordinator.forecast._storage = SimpleNamespace(config={})
        coordinator.forecast._slot_history = None
        coordinator.forecast._ingest_grid_export_price = Mock(
            return_value={"status": "available", "currentPrice": 2.5}
        )
        coordinator._active_config = {
            "energy_nodes": {
                "house": {
                    "forecast": {"total_energy_entity_id": "sensor.house_total"}
                }
            }
        }
        coordinator._has_compatible_forecast_snapshot = Mock(return_value=True)
        coordinator.forecast._async_refresh_forecast_and_request_automation = AsyncMock()
        coordinator.forecast._async_current_pipeline = AsyncMock(
            return_value=SimpleNamespace(
                original_house_forecast=coordinator.forecast._cached_forecast,
                adjusted_house_forecast={"status": "available"},
                battery_forecast={"status": "available", "series": []},
            )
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

        def fake_solar_response(snapshot, **kwargs):
            response = deepcopy(snapshot)
            corrected_points = kwargs.get("corrected_points")
            if corrected_points:
                response["adjustedPoints"] = deepcopy(corrected_points)
            response.pop("rawPoints", None)
            response.pop("correctedPoints", None)
            return response

        with (
            patch.object(
                coordinator_module,
                "GridPriceForecastBuilder",
                return_value=builder_instance,
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_solar_forecast_response",
                side_effect=fake_solar_response,
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_house_forecast_response",
                return_value={"kind": "house"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_battery_forecast_response",
                return_value={"kind": "battery"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_grid_flow_forecast_snapshot",
                return_value={"canonical": "grid"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_grid_flow_forecast_response",
                return_value={"kind": "grid-flow"},
                create=True,
            ),
            patch.object(
                coordinator_module,
                "build_grid_price_forecast_response",
                return_value={
                    "exportPriceUnit": None,
                    "currentExportPrice": None,
                    "exportPricePoints": [],
                    "importPriceUnit": None,
                    "currentImportPrice": None,
                    "importPricePoints": [],
                },
                create=True,
            ),
        ):
            result = await coordinator.get_forecast(forecast_days=7)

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

    async def test_build_canonical_solar_forecast_keeps_raw_points_and_corrected_points_separate(self) -> None:
        coordinator_module = self._load_coordinator_module()
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}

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
            today_gauge=None,
            snow_free_points=None,
            profile_points=raw_points,
            snow_aware_points=adjusted_points,
        )
        coordinator._solar_bias_service = SimpleNamespace(
            build_adjustment_result=Mock(return_value=bias_result)
        )

        with patch.object(
            coordinator_module,
            "build_solar_forecast_response",
            return_value={"status": "available", "points": raw_points},
            create=True,
        ):
            snapshot = coordinator.forecast._build_canonical_solar_forecast(
                {"status": "available", "points": raw_points},
                reference_time=REFERENCE_TIME,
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
        coordinator_module = self._load_coordinator_module()
        models = importlib.import_module(
            "custom_components.helman.solar_bias_correction.models"
        )
        service_mod = importlib.import_module(
            "custom_components.helman.solar_bias_correction.service"
        )
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}
        # No training yet: the raw variant, which the planner reads as is.
        coordinator._solar_bias_service = service_mod.SolarBiasCorrectionService(
            SimpleNamespace(bus=SimpleNamespace(async_fire=Mock())),
            SimpleNamespace(),
            models.read_bias_config({}),
        )
        raw_points = [
            {"timestamp": f"2026-03-20T{hhmm}:00+01:00", "value": 100.0}
            for hhmm in ("21:00", "21:15", "21:30")
        ]
        coordinator.forecast._snow_cover_provider = lambda: SimpleNamespace(
            cover_by_slot={
                datetime.fromisoformat(point["timestamp"]): 0.75 for point in raw_points
            },
            payload={"coverPct": 75.0},
        )

        with patch.object(
            coordinator_module,
            "build_solar_forecast_response",
            return_value={"status": "available", "points": raw_points},
            create=True,
        ):
            snapshot = coordinator.forecast._build_canonical_solar_forecast(
                {"status": "available", "points": raw_points},
                reference_time=REFERENCE_TIME,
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
        coordinator_module = self._load_coordinator_module()
        models = importlib.import_module(
            "custom_components.helman.solar_bias_correction.models"
        )
        service_mod = importlib.import_module(
            "custom_components.helman.solar_bias_correction.service"
        )
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}

        cfg = models.read_bias_config({})
        service = service_mod.SolarBiasCorrectionService(
            SimpleNamespace(bus=SimpleNamespace(async_fire=Mock())),
            SimpleNamespace(),
            cfg,
        )
        service._profile = models.SolarBiasProfile(factors={}, omitted_slots=[])
        service._metadata = service._build_default_metadata(
            last_outcome="profile_trained"
        )
        coordinator._solar_bias_service = service

        # REFERENCE_TIME is 21:16: four evening slots, the first two elapsed
        # at half their forecast -- half the day's energy, so fully trusted.
        raw_points = [
            {"timestamp": f"2026-03-20T{hhmm}:00+01:00", "value": 100.0}
            for hhmm in ("20:45", "21:00", "21:15", "21:30")
        ] + [{"timestamp": "2026-03-21T10:00:00+01:00", "value": 100.0}]
        actual_history = [
            {"timestamp": f"2026-03-20T{hhmm}:00+01:00", "value": 50.0}
            for hhmm in ("20:45", "21:00")
        ]

        with patch.object(
            coordinator_module,
            "build_solar_forecast_response",
            return_value={"status": "available", "points": raw_points},
            create=True,
        ):
            snapshot = coordinator.forecast._build_canonical_solar_forecast(
                {
                    "status": "available",
                    "points": raw_points,
                    "actualHistory": actual_history,
                },
                reference_time=REFERENCE_TIME,
            )

        self.assertEqual(
            [p["value"] for p in snapshot["correctedPoints"]],
            [100.0, 100.0, 50.0, 50.0, 100.0],
        )
        self.assertEqual(snapshot["rawPoints"], raw_points)
        gauge = snapshot["biasCorrection"]["todayGauge"]
        self.assertEqual(gauge["at"], "2026-03-20T21:15:00+01:00")
        self.assertEqual(
            (gauge["correctedSoFarWh"], gauge["actualSoFarWh"], gauge["finalRestWh"]),
            (200.0, 100.0, 100.0),
        )
        self.assertAlmostEqual(gauge["trust"], 1.0)

    async def test_a_snapshot_from_an_earlier_day_reports_no_today_gauge(
        self,
    ) -> None:
        coordinator = make_coordinator()
        gauge = {"at": "2026-03-20T23:45:00+01:00", "finalRestWh": 0.0, "trust": 0.9}
        snapshot = {
            "status": "available",
            "generatedAt": "2026-03-20T23:45:00+01:00",
            "points": [],
            "biasCorrection": {"status": "applied", "todayGauge": gauge},
        }
        coordinator.forecast._cached_solar_forecast = snapshot

        same_day = await coordinator.forecast.canonical_solar_forecast(
            reference_time=datetime.fromisoformat("2026-03-20T23:55:00+01:00")
        )
        next_day = await coordinator.forecast.canonical_solar_forecast(
            reference_time=datetime.fromisoformat("2026-03-21T00:10:00+01:00")
        )

        self.assertEqual(same_day["biasCorrection"]["todayGauge"], gauge)
        self.assertIsNone(next_day["biasCorrection"]["todayGauge"])
        self.assertEqual(next_day["biasCorrection"]["status"], "applied")
        # The cache itself keeps the gauge; only the read withholds it.
        self.assertEqual(snapshot["biasCorrection"]["todayGauge"], gauge)


class DegradedSolarRebuildTests(unittest.IsolatedAsyncioTestCase):
    """A build that found nothing must not throw away one that did.

    Regression guard for #30. The store only skips a write when the hash is
    unchanged, so caching an empty snapshot also persisted it over the good
    one and the loss survived a further restart.
    """

    _load_coordinator_module = (
        CoordinatorSolarForecastCacheTests._load_coordinator_module
    )

    def _make_build_coordinator(self, coordinator_module, *, cached_solar):
        coordinator = make_coordinator()
        coordinator._hass = FakeHass()
        coordinator.forecast._hass = coordinator._hass
        coordinator._active_config = {}
        coordinator.forecast._cached_forecast = None
        coordinator.forecast._slot_history = None
        coordinator.forecast._ingest_grid_export_price = Mock(
            return_value={"status": "available", "currentPrice": 2.5}
        )
        coordinator.forecast._cached_solar_forecast = cached_solar
        coordinator.forecast._invalidate_pipeline_cache = Mock()
        coordinator.forecast._async_refresh_automation_input_bundle = AsyncMock(
            return_value=True
        )
        coordinator.forecast._storage = SimpleNamespace(async_save_snapshots=AsyncMock())
        return coordinator

    @contextmanager
    def _patched_builders(self, coordinator_module, *, house_snapshot):
        with (
            patch.object(
                coordinator_module,
                "ConsumptionForecastBuilder",
                return_value=SimpleNamespace(
                    build=AsyncMock(return_value=house_snapshot)
                ),
            ),
            patch.object(
                coordinator_module,
                "SolarForecastBuilder",
                return_value=SimpleNamespace(
                    build=AsyncMock(return_value={})
                ),
            ),
        ):
            yield

    @staticmethod
    def _good_solar_snapshot() -> dict:
        return {
            "status": "available",
            "generatedAt": "2026-03-20T20:45:00+01:00",
            "points": [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 1200.0}],
            "rawPoints": [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 1200.0}],
        }

    async def test_a_provider_that_is_not_there_yet_keeps_the_stored_forecast(
        self,
    ) -> None:
        """Startup with the provider's entities absent, the #30 scenario."""
        coordinator_module = self._load_coordinator_module()
        cached = self._good_solar_snapshot()
        coordinator = self._make_build_coordinator(
            coordinator_module, cached_solar=cached
        )
        house_snapshot = {"status": "unavailable"}
        coordinator.forecast._build_canonical_solar_forecast = Mock(
            return_value={
                "status": "unavailable",
                "generatedAt": REFERENCE_TIME.isoformat(),
                "points": [],
                "rawPoints": [],
            }
        )

        with self._patched_builders(
            coordinator_module, house_snapshot=house_snapshot
        ):
            result = await coordinator.forecast._async_build_forecast_snapshots(
                reference_time=REFERENCE_TIME, reason="startup"
            )

        self.assertIs(coordinator.forecast._cached_solar_forecast, cached)
        # The persist is the damage that outlives the restart: the good
        # snapshot has to go back to the store, not the empty one.
        coordinator.forecast._storage.async_save_snapshots.assert_awaited_once_with(
            house_snapshot=house_snapshot,
            solar_snapshot=cached,
        )
        self.assertIs(result.forecast_refreshed, False)

    async def test_a_fresh_install_still_adopts_its_first_build(self) -> None:
        """Nothing to preserve means nothing to weigh the empty build against."""
        coordinator_module = self._load_coordinator_module()
        coordinator = self._make_build_coordinator(
            coordinator_module, cached_solar=None
        )
        empty = {
            "status": "unavailable",
            "generatedAt": REFERENCE_TIME.isoformat(),
            "points": [],
            "rawPoints": [],
        }
        coordinator.forecast._build_canonical_solar_forecast = Mock(return_value=empty)

        with self._patched_builders(
            coordinator_module, house_snapshot={"status": "unavailable"}
        ):
            result = await coordinator.forecast._async_build_forecast_snapshots(
                reference_time=REFERENCE_TIME, reason="startup"
            )

        self.assertIs(coordinator.forecast._cached_solar_forecast, empty)
        self.assertIs(result.forecast_refreshed, True)

    async def test_a_partial_build_still_replaces_a_full_one(self) -> None:
        """``partial`` is the steady state whenever the provider publishes fewer
        days ahead than there are configured entities. Refusing it would freeze
        the forecast at the first available build and never move again."""
        coordinator_module = self._load_coordinator_module()
        coordinator = self._make_build_coordinator(
            coordinator_module, cached_solar=self._good_solar_snapshot()
        )
        partial = {
            "status": "partial",
            "generatedAt": REFERENCE_TIME.isoformat(),
            "points": [
                {"timestamp": "2026-03-20T21:15:00+01:00", "value": 800.0}
            ],
            "rawPoints": [],
        }
        coordinator.forecast._build_canonical_solar_forecast = Mock(return_value=partial)

        with self._patched_builders(
            coordinator_module, house_snapshot={"status": "unavailable"}
        ):
            result = await coordinator.forecast._async_build_forecast_snapshots(
                reference_time=REFERENCE_TIME, reason="startup"
            )

        self.assertIs(coordinator.forecast._cached_solar_forecast, partial)
        self.assertIs(result.forecast_refreshed, True)

    async def test_the_preserved_forecast_renders_and_ages_into_the_banner(
        self,
    ) -> None:
        """The card keeps its points; the aging ``generatedAt`` is what tells
        the user the provider has stopped answering."""
        coordinator_module = self._load_coordinator_module()
        generated_at = (REFERENCE_TIME - timedelta(minutes=90)).isoformat()
        cached = self._good_solar_snapshot()
        cached["generatedAt"] = generated_at
        coordinator = self._make_build_coordinator(
            coordinator_module, cached_solar=cached
        )
        coordinator.forecast._build_canonical_solar_forecast = Mock(
            return_value={
                "status": "unavailable",
                "generatedAt": REFERENCE_TIME.isoformat(),
                "points": [],
                "rawPoints": [],
            }
        )

        with self._patched_builders(
            coordinator_module, house_snapshot={"status": "unavailable"}
        ):
            await coordinator.forecast._async_build_forecast_snapshots(
                reference_time=REFERENCE_TIME, reason="startup"
            )

        coordinator.forecast._storage = SimpleNamespace(config={})
        coordinator._active_config = {
            "energy_nodes": {
                "house": {
                    "forecast": {"total_energy_entity_id": "sensor.house_total"}
                }
            }
        }
        coordinator.forecast._cached_forecast = {
            "status": "available",
            "generatedAt": generated_at,
        }
        coordinator.forecast._async_current_pipeline = AsyncMock(
            return_value=SimpleNamespace(
                original_house_forecast=coordinator.forecast._cached_forecast,
                adjusted_house_forecast={"status": "available"},
                battery_forecast={"status": "available", "series": []},
            )
        )

        with _patched_forecast_response_builders(coordinator_module):
            result = await coordinator.get_forecast(
                forecast_days=7
            )

        self.assertEqual(result["solar"]["points"][0]["value"], 1200.0)
        staleness = result["solar"]["staleness"]
        self.assertIs(staleness["isStale"], True)
        self.assertEqual(staleness["reason"], "stale_forecast")


if __name__ == "__main__":
    unittest.main()
