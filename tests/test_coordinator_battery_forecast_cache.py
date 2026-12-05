from __future__ import annotations

import asyncio
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from _fakes import (
    FakeHass,
    FakeStorage,
    _inverter_controllable,
    frozen_now,
    make_coordinator,
    make_forecast_service,
    stored_house_snapshot,
)
from custom_components.helman.appliances.registry_holder import AppliancesRegistryHolder
from custom_components.helman.forecast import service as forecast_module
from custom_components.helman.const import SLOT_ALIGNED_REFRESH_REASON
from custom_components.helman.forecast import assembly
from custom_components.helman.scheduling.schedule import ScheduleDocument

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:07:00+01:00")
HOUSE_CONFIG = {
    "energy_nodes": {
        "house": {"forecast": {"total_energy_entity_id": "sensor.house_total"}}
    }
}
#: The house config with the inverter whose mode the schedule drives.
INVERTER_CONFIG = {
    "energy_nodes": {**HOUSE_CONFIG["energy_nodes"], "inverter": _inverter_controllable()}
}


@pytest.fixture(autouse=True)
def _fixed_now():
    with frozen_now(REFERENCE_TIME):
        yield


def _at(hhmm: str) -> datetime:
    return datetime.fromisoformat(f"2026-03-20T{hhmm}:00+01:00")


def _make_solar_forecast() -> dict:
    return {
        "status": "available",
        "points": [
            {"timestamp": "2026-03-20T21:00:00+01:00", "value": 100.0},
            {"timestamp": "2026-03-20T21:15:00+01:00", "value": 125.0},
        ],
    }


def _make_house_forecast(*, generated_at: str = "2026-03-20T21:05:00+01:00") -> dict:
    return stored_house_snapshot(HOUSE_CONFIG, generatedAt=generated_at)


def _make_battery_forecast(
    *,
    started_at: str | None = "2026-03-20T21:07:00+01:00",
    current_soc: float = 50.0,
    current_remaining_energy_kwh: float = 5.0,
) -> dict:
    return {
        "status": "available",
        "startedAt": started_at,
        "currentSoc": current_soc,
        "currentRemainingEnergyKwh": current_remaining_energy_kwh,
        "series": [],
        "actualHistory": [],
    }


def _make_projection_plan() -> SimpleNamespace:
    return SimpleNamespace(
        generated_at=REFERENCE_TIME.isoformat(),
        appliances_by_id={},
        demand_points=(),
    )


def _schedule(*, execution_enabled: bool, slots: dict[str, dict] | None = None) -> dict:
    """A stored schedule document: slot id to the inverter's action."""
    return {
        "executionEnabled": execution_enabled,
        "slotMinutes": 15,
        "slots": {
            slot_id: {"inverter": action} for slot_id, action in (slots or {}).items()
        },
    }


def _make_service(test: unittest.TestCase, *, config=None, **kwargs):
    """A forecast service over stored snapshots, with the simulation stubbed.

    The battery simulation and the schedule overlay are patched for the whole
    test and left on it as ``test.build_battery_forecast`` and
    ``test.build_overlay``; the store is ``test.storage``.
    """
    test.storage = FakeStorage(
        config=HOUSE_CONFIG if config is None else config,
        forecast_snapshot=_make_house_forecast(),
        solar_forecast_snapshot=_make_solar_forecast(),
    )
    test.build_battery_forecast = test.enterContext(
        patch.object(
            assembly.BatteryCapacityForecastBuilder,
            "build_with_history",
            Mock(return_value=_make_battery_forecast()),
        )
    )
    test.build_overlay = test.enterContext(
        patch.object(
            assembly, "build_schedule_forecast_overlay", Mock(return_value=None)
        )
    )
    return make_forecast_service(storage=test.storage, **kwargs)


async def _read_battery_forecast(service, at: datetime = REFERENCE_TIME) -> dict:
    with frozen_now(at):
        return await service.battery_forecast()


async def _refresh(service, *, house: dict, solar: dict | None = None) -> None:
    """A rebuild that publishes these snapshots and warms the pipeline on them."""
    canonical = _make_solar_forecast() if solar is None else solar
    with (
        patch.object(
            forecast_module,
            "ConsumptionForecastBuilder",
            return_value=SimpleNamespace(build=AsyncMock(return_value=house)),
        ),
        patch.object(
            forecast_module,
            "SolarForecastBuilder",
            return_value=SimpleNamespace(build=AsyncMock(return_value={})),
        ),
        patch.object(
            forecast_module,
            "build_solar_forecast_response",
            side_effect=lambda *_args, **_kwargs: dict(canonical),
        ),
    ):
        await service.async_refresh(reason="startup")


def _patch_live_battery(live_state):
    """Configure a battery whose live state is ``live_state()`` at each read."""
    return (
        patch.object(
            forecast_module,
            "read_battery_entity_config",
            return_value=SimpleNamespace(capacity_entity_id="sensor.battery_capacity"),
        ),
        patch.object(
            forecast_module,
            "read_battery_live_state",
            side_effect=lambda *args, **kwargs: live_state(),
        ),
    )


class CoordinatorBatteryForecastCacheTests(unittest.IsolatedAsyncioTestCase):
    async def test_reuses_cache_within_ttl(self) -> None:
        service = _make_service(self)

        first = await _read_battery_forecast(service)
        second = await _read_battery_forecast(service, _at("21:11"))

        self.assertEqual(first, second)
        self.build_battery_forecast.assert_called_once()

    async def test_rebuilds_after_ttl_expiry(self) -> None:
        service = _make_service(self)

        await _read_battery_forecast(service)
        await _read_battery_forecast(service, _at("21:13"))

        self.assertEqual(self.build_battery_forecast.call_count, 2)

    async def test_rebuilds_when_the_battery_forecast_carries_no_started_at(
        self,
    ) -> None:
        # Every status short of a simulated one leaves ``startedAt`` unset. The
        # entry is keyed on the slot the forecast says it started in, so it
        # matches no read and the next reader builds again.
        service = _make_service(self)
        expected_forecast = _make_battery_forecast()
        self.build_battery_forecast.side_effect = [
            _make_battery_forecast(started_at=None),
            expected_forecast,
        ]

        await _read_battery_forecast(service)
        forecast = await _read_battery_forecast(service)

        self.assertEqual(forecast, expected_forecast)
        self.assertEqual(self.build_battery_forecast.call_count, 2)

    async def test_a_published_house_snapshot_is_served_without_another_build(
        self,
    ) -> None:
        # The refresh drops the entry and warms the pipeline on the snapshots
        # it publishes; the next reader finds that build and reuses it.
        service = _make_service(self)
        await _read_battery_forecast(service)

        newer = _make_house_forecast(generated_at="2026-03-20T21:10:00+01:00")
        await _refresh(service, house=newer)
        await _read_battery_forecast(service, _at("21:11"))

        self.assertEqual(self.build_battery_forecast.call_count, 2)
        self.assertEqual(
            service.house_forecast_composition()["original_house_forecast"],
            newer,
        )

    async def test_schedule_writes_leave_the_forecast_cache_alone(self) -> None:
        # The signatures in the cache key cover every slot a write can touch,
        # so neither write drops the entry.
        from custom_components.helman.const import SCHEDULE_ACTION_STOP_CHARGING
        from custom_components.helman.scheduling.schedule import (
            ScheduleAction,
            ScheduleSlot,
        )
        from _fakes import CURRENT_SLOT_ID, FakeExecutor

        coordinator = make_coordinator(_hass=FakeHass(), _storage=FakeStorage())
        coordinator.schedule.executor = FakeExecutor()
        await coordinator.battery_forecast()
        composition = coordinator.house_forecast_composition()

        await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    action=ScheduleAction(kind=SCHEDULE_ACTION_STOP_CHARGING),
                )
            ],
            reference_time=REFERENCE_TIME,
        )
        await coordinator.set_schedule_execution(
            enabled=True, reference_time=REFERENCE_TIME
        )

        # The cache-only reader still serves the very pipeline built before.
        self.assertIs(
            coordinator.house_forecast_composition()["original_house_forecast"],
            composition["original_house_forecast"],
        )

    async def test_projection_plan_reuses_cache_within_slot(self) -> None:
        for second_read_at in (REFERENCE_TIME, _at("21:08")):
            with self.subTest(second_read_at=second_read_at):
                service = _make_service(self)
                plan = _make_projection_plan()

                with (
                    patch.object(
                        assembly,
                        "build_projection_input_bundle",
                        return_value=object(),
                    ) as build_input_bundle,
                    patch.object(
                        assembly,
                        "build_appliance_projection_plan",
                        return_value=plan,
                    ) as build_plan,
                ):
                    await _read_battery_forecast(service)
                    first = service.house_forecast_composition()
                    await _read_battery_forecast(service, second_read_at)

                self.assertIs(first["demand_points"], plan.demand_points)
                build_input_bundle.assert_called_once()
                build_plan.assert_called_once()
                self.assertEqual(
                    build_plan.call_args.kwargs["generated_at"],
                    REFERENCE_TIME.isoformat(),
                )
                self.assertEqual(
                    build_plan.call_args.kwargs["schedule_document"],
                    ScheduleDocument(execution_enabled=False, slots={}),
                )
                self.build_battery_forecast.assert_called_once()

    async def test_rebuilds_when_schedule_slots_change(
        self,
    ) -> None:
        service = _make_service(self, config=INVERTER_CONFIG)
        self.build_overlay.return_value = object()
        self.storage.schedule_document = _schedule(
            execution_enabled=True,
            slots={"2026-03-20T21:00:00+01:00": {"kind": "stop_charging"}},
        )

        await _read_battery_forecast(service)
        self.storage.schedule_document = _schedule(
            execution_enabled=True,
            slots={"2026-03-20T21:30:00+01:00": {"kind": "stop_charging"}},
        )
        await _read_battery_forecast(service, _at("21:11"))

        self.assertEqual(self.build_battery_forecast.call_count, 2)

    async def test_rebuilds_when_only_execution_flag_changes(
        self,
    ) -> None:
        # Toggling execution swaps the forecast between the unmanaged
        # trajectory and the plan's effect, and nothing invalidates the cache on
        # the toggle any more. The signature notices on its own because it is
        # built from the gated document, which empties with the flag.
        service = _make_service(self, config=INVERTER_CONFIG)
        slots = {"2026-03-20T21:00:00+01:00": {"kind": "stop_charging"}}
        self.build_overlay.return_value = object()
        self.storage.schedule_document = _schedule(execution_enabled=False, slots=slots)

        await _read_battery_forecast(service)
        self.storage.schedule_document = _schedule(execution_enabled=True, slots=slots)
        await _read_battery_forecast(service, _at("21:11"))

        self.assertEqual(self.build_battery_forecast.call_count, 2)
        # The disabled build gets an overlay built from the emptied document.
        self.assertEqual(
            self.build_overlay.call_args_list[0].kwargs["schedule_document"].slots,
            {},
        )
        self.assertNotEqual(
            self.build_overlay.call_args_list[1].kwargs["schedule_document"].slots,
            {},
        )

    async def test_reuses_cache_with_matching_schedule_state(
        self,
    ) -> None:
        # A schedule write that leaves the horizon actions alone — the executor
        # re-persisting a pruned document, an automation run landing on the same
        # plan — costs nothing: the read side sees the same signature and serves
        # the cached pipeline.
        service = _make_service(self, config=INVERTER_CONFIG)
        self.build_overlay.return_value = object()
        slots = {"2026-03-20T21:00:00+01:00": {"kind": "stop_charging"}}
        self.storage.schedule_document = _schedule(execution_enabled=True, slots=slots)

        await _read_battery_forecast(service)
        self.storage.schedule_document = _schedule(execution_enabled=True, slots=slots)
        await _read_battery_forecast(service, _at("21:11"))

        self.assertEqual(self.build_battery_forecast.call_count, 1)
        self.build_overlay.assert_called_once()
        self.assertEqual(
            self.build_overlay.call_args.kwargs["reference_time"], REFERENCE_TIME
        )

    def _hold_active_charge_target(self) -> None:
        self.build_overlay.return_value = object()
        self.storage.schedule_document = _schedule(
            execution_enabled=True,
            slots={
                "2026-03-20T21:00:00+01:00": {
                    "kind": "charge_to_target_soc",
                    "targetSoc": 50,
                }
            },
        )

    async def _read_twice_with_live_states(self, service, *live_states) -> tuple:
        """Two reads, 21:07 then 21:11, each seeing the next live state."""
        states = iter(live_states)
        current = SimpleNamespace()

        def live_state():
            return current

        entity_config, live = _patch_live_battery(live_state)
        results = []
        with entity_config, live:
            for at in (REFERENCE_TIME, _at("21:11")):
                soc, kwh = next(states)
                current = SimpleNamespace(
                    current_soc=soc, current_remaining_energy_kwh=kwh
                )
                results.append(await _read_battery_forecast(service, at))
        return tuple(results)

    async def test_rebuilds_when_active_target_effective_action_flips(
        self,
    ) -> None:
        service = _make_service(self, config=INVERTER_CONFIG)
        self.build_battery_forecast.side_effect = [
            _make_battery_forecast(current_soc=49.4, current_remaining_energy_kwh=5.0),
            _make_battery_forecast(
                started_at="2026-03-20T21:11:00+01:00",
                current_soc=50.2,
                current_remaining_energy_kwh=5.05,
            ),
        ]
        self._hold_active_charge_target()

        await self._read_twice_with_live_states(service, (49.4, 5.0), (50.2, 5.05))

        self.assertEqual(self.build_battery_forecast.call_count, 2)

    async def test_rebuilds_when_active_target_slot_remains_target(
        self,
    ) -> None:
        service = _make_service(self, config=INVERTER_CONFIG)
        self.build_battery_forecast.side_effect = [
            _make_battery_forecast(current_soc=49.4, current_remaining_energy_kwh=5.0),
            _make_battery_forecast(
                started_at="2026-03-20T21:11:00+01:00",
                current_soc=50.6,
                current_remaining_energy_kwh=5.2,
            ),
        ]
        self._hold_active_charge_target()

        await self._read_twice_with_live_states(service, (49.4, 5.0), (50.6, 5.2))

        self.assertEqual(self.build_battery_forecast.call_count, 2)

    async def test_reuses_cache_when_active_target_signature_matches(
        self,
    ) -> None:
        service = _make_service(self, config=INVERTER_CONFIG)
        forecast = _make_battery_forecast(
            current_soc=49.4, current_remaining_energy_kwh=5.0
        )
        self.build_battery_forecast.return_value = forecast
        self._hold_active_charge_target()

        first, second = await self._read_twice_with_live_states(
            service, (49.4, 5.0), (49.4, 5.0)
        )

        self.assertIs(first, forecast)
        self.assertIs(second, forecast)
        self.assertEqual(self.build_battery_forecast.call_count, 1)

    async def test_rebuilds_when_live_soc_drifts(
        self,
    ) -> None:
        # The projected curve starts from the live SoC, so a battery that has
        # moved beyond the tolerance must not be drawn from a cached curve
        # anchored to where it used to be. The slot action is a plain one, so
        # the effective signature is None, the key matches, and only the
        # live-state check -- kept outside the key -- can decide.
        service = _make_service(self, config=INVERTER_CONFIG)
        self.build_battery_forecast.return_value = _make_battery_forecast(
            current_soc=49.4, current_remaining_energy_kwh=5.0
        )
        self.build_overlay.return_value = object()
        self.storage.schedule_document = _schedule(
            execution_enabled=True,
            slots={"2026-03-20T21:00:00+01:00": {"kind": "stop_charging"}},
        )

        # A couple of minutes of charging: past the 0.1 kWh bound.
        await self._read_twice_with_live_states(service, (49.4, 5.0), (51.0, 5.2))

        self.assertEqual(self.build_battery_forecast.call_count, 2)


class PipelineReadPathTests(unittest.IsolatedAsyncioTestCase):
    """What the readers hand the pipeline when they bring no snapshots."""

    async def test_waiting_reader_uses_the_latest_snapshots(self) -> None:
        service = _make_service(self)
        gate, _calls = _gate_gather(self, service)
        latest = _make_house_forecast(generated_at="2026-03-20T21:08:00+01:00")
        latest_solar = {
            "status": "available",
            "points": [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 42.0}],
        }

        holder = asyncio.create_task(service.battery_forecast())
        await _settle()
        waiter = asyncio.create_task(service.battery_forecast())
        await _settle()
        # A refresh publishes newer snapshots while the waiter is queued; its
        # own warm-up queues behind the waiter.
        refresh = asyncio.create_task(_refresh(service, house=latest, solar=latest_solar))
        await _settle()
        gate.set()
        await asyncio.gather(holder, waiter, refresh)

        # The waiter built on what it found once it got the lock, so the
        # warm-up behind it found its result and built nothing.
        self.assertEqual(self.build_battery_forecast.call_count, 2)
        solar_forecast = self.build_battery_forecast.call_args.kwargs["solar_forecast"]
        self.assertEqual(solar_forecast["points"][0]["value"], 42.0)
        self.assertEqual(
            service.house_forecast_composition()["original_house_forecast"], latest
        )

    async def test_readers_build_against_the_canonical_snapshots(self) -> None:
        service = _make_service(self)
        await _refresh(
            service,
            house=_make_house_forecast(),
            solar={
                "status": "available",
                "points": [{"timestamp": "2026-03-20T21:00:00+01:00", "value": 10.0}],
                "correctedPoints": [
                    {"timestamp": "2026-03-20T21:00:00+01:00", "value": 20.0}
                ],
            },
        )

        await _read_battery_forecast(service)

        self.assertEqual(
            service.house_forecast_composition()["original_house_forecast"],
            _make_house_forecast(),
        )
        # The bias-corrected view, which is what automation plans against too.
        solar_forecast = self.build_battery_forecast.call_args.kwargs["solar_forecast"]
        self.assertEqual(solar_forecast["points"][0]["value"], 20.0)

    async def test_without_snapshots_the_pipeline_builds_on_placeholders(
        self,
    ) -> None:
        _make_service(self)
        service = make_forecast_service(storage=FakeStorage(config=HOUSE_CONFIG))

        await service.battery_forecast()

        self.assertEqual(
            service.house_forecast_composition()["original_house_forecast"]["status"],
            "unavailable",
        )
        self.assertEqual(
            self.build_battery_forecast.call_args.kwargs["solar_forecast"],
            {"status": "unavailable", "points": []},
        )

    async def test_projections_refresh_the_registry_before_reading_the_pipeline(
        self,
    ) -> None:
        calls: list[str] = []
        registry = AppliancesRegistryHolder(FakeHass(), lambda: {})
        service = _make_service(self, registry=registry)
        plan = SimpleNamespace(
            appliances_by_id={}, generated_at="2026-03-20T21:07:00+01:00", demand_points=()
        )
        gather = service.gather_compute_inputs

        async def recording_gather(**kwargs):
            calls.append("pipeline")
            return await gather(**kwargs)

        with (
            patch.object(registry, "refresh", lambda: calls.append("refresh")),
            patch.object(service, "gather_compute_inputs", recording_gather),
            patch.object(assembly, "build_appliance_projection_plan", return_value=plan),
        ):
            response = await service.get_appliance_projections()

        # (The schedule's prune refreshes the shared registry too.)
        self.assertLess(calls.index("refresh"), calls.index("pipeline"))
        self.assertEqual(
            response,
            forecast_module.build_empty_appliance_projections_response(
                generated_at=plan.generated_at
            ),
        )

    async def test_the_inspector_reads_the_battery_forecast_through_the_pipeline(
        self,
    ) -> None:
        _make_service(self)
        coordinator = make_coordinator()

        self.assertEqual(await coordinator.battery_forecast(), _make_battery_forecast())
        self.build_battery_forecast.assert_called_once()


class SlotAlignedRefreshBeatTests(unittest.IsolatedAsyncioTestCase):
    """The quarter-hour beat snaps back to the boundary before rebuilding.

    Home Assistant's ``async_track_time_change`` draws a microsecond offset in
    [50ms, 500ms] once, when the listener is attached, schedules every firing at
    boundary + that offset, then hands the callback the real clock. Passing that
    straight through as the rebuild's reference time stamped the snapshot's
    first slot short by the offset for the whole session -- #204.
    """

    async def _fire(self, fired_at):
        service = make_forecast_service()
        registered = []
        with (
            patch.object(
                forecast_module,
                "async_track_time_change",
                lambda hass, action, **kwargs: registered.append((action, kwargs))
                or (lambda: None),
            ),
            patch.object(service, "async_refresh", AsyncMock()) as refresh,
        ):
            service.start_refresh_timer()
            (on_interval, kwargs) = registered[0]
            self.assertEqual(kwargs, {"minute": [0, 15, 30, 45], "second": 0})
            on_interval(fired_at)
            await asyncio.sleep(0)

        refresh.assert_awaited_once()
        return refresh.await_args.kwargs["reason"], refresh.await_args.kwargs["reference_time"]

    async def test_a_late_firing_is_snapped_back_to_the_slot_boundary(self):
        for offset_text in ("0.050000", "0.183000", "0.499999"):
            with self.subTest(offset=offset_text):
                reason, reference_time = await self._fire(
                    datetime.fromisoformat(f"2026-03-20T21:15:00.{offset_text[2:]}+01:00")
                )
                self.assertEqual(reason, SLOT_ALIGNED_REFRESH_REASON)
                self.assertEqual(reference_time, _at("21:15"))

    async def test_a_firing_that_slips_past_the_next_boundary_keeps_its_own_slot(self):
        # An event loop stalled past :30 must not be snapped back to :15 -- the
        # slot it is actually in is the one the rebuild has to stamp.
        _, reference_time = await self._fire(
            datetime.fromisoformat("2026-03-20T21:30:02.400000+01:00")
        )
        self.assertEqual(reference_time, _at("21:30"))


class _BatteryForecastCurrentCase(unittest.IsolatedAsyncioTestCase):
    """A coordinator whose pipeline is built on a given battery forecast."""

    async def _coordinator(self, snapshot):
        self.build = self.enterContext(
            patch.object(assembly.BatteryCapacityForecastBuilder, "build_with_history")
        )
        coordinator = make_coordinator()
        if snapshot is not None:
            await self._build(coordinator, snapshot)
        return coordinator

    async def _build(self, coordinator, snapshot, at: datetime = REFERENCE_TIME):
        """Build the pipeline again, on ``snapshot``."""
        self.build.return_value = snapshot
        with frozen_now(at):
            await coordinator.battery_forecast()

    async def _cold(self, coordinator):
        """A rebuild whose house forecast is unavailable leaves the pipeline cold."""
        await _refresh(coordinator.forecast, house={"status": "unavailable"})


class BatteryForecastCurrentAccessorTests(_BatteryForecastCurrentCase):
    """The accessor the five retired-store entities read, and the derivation it
    now owns (moved verbatim from ``BatteryForecastHistoryStore._slot_values``)."""

    async def test_derives_the_five_figures_with_their_sign_conventions(self):
        # Reference clock is 21:07+01:00, so the current slot starts at 21:00.
        coordinator = await self._coordinator(
            {
                "series": [
                    # The slot-aligned first entry: stamped microseconds into
                    # the slot, a full slot's ``durationHours``.
                    {
                        "timestamp": "2026-03-20T21:00:00.010000+01:00",
                        "durationHours": 0.25,
                        "socPct": 62.5,
                        "importedFromGridKwh": 0.4,
                        "exportedToGridKwh": 0.1,
                        "chargedKwh": 0.6,
                        "dischargedKwh": 0.25,
                    },
                    {"timestamp": "2026-03-20T21:15:00+01:00", "socPct": 99.0},
                ]
            }
        )
        values = coordinator.get_battery_forecast_current()
        self.assertEqual(values["socPct"], 62.5)
        # Positive when exporting: 0.1 kWh out minus 0.4 kWh in, in Wh.
        self.assertEqual(values["gridNetWh"], -300.0)
        self.assertEqual(values["gridImportWh"], 400.0)
        self.assertEqual(values["gridExportWh"], 100.0)
        # Positive when charging: 0.6 kWh in minus 0.25 kWh out.
        self.assertEqual(values["batteryNetWh"], 350.0)

    async def test_a_slot_without_the_later_fields_omits_those_keys(self):
        coordinator = await self._coordinator(
            {"series": [{"timestamp": "2026-03-20T21:00:00+01:00", "socPct": 40.0}]}
        )
        self.assertEqual(coordinator.get_battery_forecast_current(), {"socPct": 40.0})

    async def test_a_partial_first_entry_is_refused(self):
        # Off the slot-aligned beat the first entry covers only the slot's
        # remainder -- ``durationHours`` short of 0.25, energies scaled down.
        # The accessor refuses it whole, SoC included, so no state-write path
        # can publish a partial value.
        coordinator = await self._coordinator(
            {
                "series": [
                    {
                        "timestamp": "2026-03-20T21:07:00+01:00",
                        "durationHours": 0.1333,
                        "socPct": 62.5,
                        "importedFromGridKwh": 0.05,
                        "exportedToGridKwh": 0.0,
                        "chargedKwh": 0.08,
                        "dischargedKwh": 0.0,
                    }
                ]
            }
        )
        self.assertIsNone(coordinator.get_battery_forecast_current())

    _FULL_SLOT_SNAPSHOT = {
        "series": [
            {
                "timestamp": "2026-03-20T21:00:00+01:00",
                "durationHours": 0.25,
                "socPct": 62.5,
                "importedFromGridKwh": 0.4,
                "exportedToGridKwh": 0.1,
                "chargedKwh": 0.6,
                "dischargedKwh": 0.25,
            }
        ]
    }

    _PARTIAL_SNAPSHOT = {
        "series": [
            {
                "timestamp": "2026-03-20T21:07:00+01:00",
                "durationHours": 0.1333,
                "socPct": 58.0,
                "importedFromGridKwh": 0.05,
                "exportedToGridKwh": 0.0,
                "chargedKwh": 0.08,
                "dischargedKwh": 0.0,
            }
        ]
    }

    async def test_a_partial_after_a_full_slot_serves_the_full_slot_again(self):
        # #204: the beat fills the 21:00 slot, then an off-beat rebuild replaces
        # the snapshot's entry for that same slot with a partial. The slot's
        # answer was already known and does not become unknown -- the five must
        # not drop out for the remaining eight minutes.
        whole_slot = {
            "socPct": 62.5,
            "gridNetWh": -300.0,
            "gridImportWh": 400.0,
            "gridExportWh": 100.0,
            "batteryNetWh": 350.0,
        }
        coordinator = await self._coordinator(self._FULL_SLOT_SNAPSHOT)
        served = coordinator.get_battery_forecast_current()
        self.assertEqual(served, whole_slot)
        await self._build(coordinator, self._PARTIAL_SNAPSHOT)
        # The whole-slot figures spelled out, not the object the first read
        # returned: the partial's rescaled 58.0 and its eighth of a slot's
        # energies must not appear.
        self.assertEqual(coordinator.get_battery_forecast_current(), whole_slot)

    async def test_the_memo_survives_a_caller_mutating_what_it_was_handed(self):
        # The accessor runs on every state read of the five entities. Handing
        # out the memo's own map would let one caller's mutation stand as the
        # slot's answer for the rest of the quarter hour.
        coordinator = await self._coordinator(self._FULL_SLOT_SNAPSHOT)
        coordinator.get_battery_forecast_current().clear()
        await self._build(coordinator, self._PARTIAL_SNAPSHOT)
        served = coordinator.get_battery_forecast_current()
        self.assertEqual(served["socPct"], 62.5)
        served["socPct"] = 0.0
        self.assertEqual(coordinator.get_battery_forecast_current()["socPct"], 62.5)

    async def test_a_memo_from_an_earlier_slot_is_not_served(self):
        # The slot key is the memo's entire expiry: 20:45's figures can never
        # answer a read taken in the 21:00 slot.
        at = _at("20:50")
        coordinator = await self._coordinator(None)
        await self._build(
            coordinator,
            {
                "series": [
                    {
                        "timestamp": "2026-03-20T20:45:00+01:00",
                        "durationHours": 0.25,
                        "socPct": 91.0,
                    }
                ]
            },
            at,
        )
        with frozen_now(at):
            self.assertEqual(coordinator.get_battery_forecast_current(), {"socPct": 91.0})
        await self._build(coordinator, self._PARTIAL_SNAPSHOT)
        self.assertIsNone(coordinator.get_battery_forecast_current())

    async def test_the_memo_answers_the_partial_branch_only(self):
        # A cold pipeline or a snapshot with no series means the system has
        # nothing for this slot, which is a different failure and must stay
        # visible -- the memo does not paper over it.
        coordinator = await self._coordinator(self._FULL_SLOT_SNAPSHOT)
        self.assertIsNotNone(coordinator.get_battery_forecast_current())
        await self._build(coordinator, {"status": "unavailable"})
        self.assertIsNone(coordinator.get_battery_forecast_current())
        await self._cold(coordinator)
        self.assertIsNone(coordinator.get_battery_forecast_current())

    async def _first_entry(self, duration_hours):
        return await self._coordinator(
            {
                "series": [
                    {
                        "timestamp": "2026-03-20T21:00:00+01:00",
                        "durationHours": duration_hours,
                        "socPct": 62.5,
                    }
                ]
            }
        )

    async def test_the_duration_the_slot_aligned_beat_really_produces_is_accepted(self):
        # #204: the guard used to demand a full slot to within 3.6us, which the
        # slot-aligned rebuild never once met -- Home Assistant fires the beat
        # 50-500ms late, by a per-session offset it draws when the listener is
        # attached, so the first entry came out short by that offset. Sessions
        # that drew over ~180ms published ``unavailable`` on every slot for
        # their whole life; the rest survived only because ``simulate_slot``
        # rounds ``durationHours`` to four places. The beat is snapped to the
        # boundary now, and the tolerance is a second rather than microseconds.
        for duration_hours in (
            0.25,  # snapped: what the beat produces now
            0.2499,  # rounded, from a 190ms-500ms offset
            (900 - 0.5) / 3600,  # unrounded, from the largest offset HA draws
            0.25 - 1 / 3600,  # a full second short, the edge of the tolerance
        ):
            with self.subTest(duration_hours=duration_hours):
                coordinator = await self._first_entry(duration_hours)
                self.assertEqual(
                    coordinator.get_battery_forecast_current(), {"socPct": 62.5}
                )

    async def test_an_entry_short_by_more_than_the_tolerance_is_still_refused(self):
        # 36 seconds short: an off-beat rebuild, not scheduler slop.
        coordinator = await self._first_entry(0.249)
        self.assertIsNone(coordinator.get_battery_forecast_current())

    async def test_an_entry_with_none_of_the_five_is_none_not_empty(self):
        # The slot values end on ``values or None``, so the accessor never
        # hands back a truthy-but-empty ``{}`` -- and "no slot" is not memoed.
        coordinator = await self._coordinator(
            {"series": [{"timestamp": "2026-03-20T21:00:00+01:00"}]}
        )
        self.assertIsNone(coordinator.get_battery_forecast_current())

    async def test_none_without_a_pipeline_or_a_slot_for_the_current_quarter_hour(self):
        coordinator = await self._coordinator(None)
        self.assertIsNone(coordinator.get_battery_forecast_current())
        # Only future slots: nothing for the 21:00 quarter hour.
        await self._build(
            coordinator,
            {"series": [{"timestamp": "2026-03-20T22:00:00+01:00", "socPct": 40.0}]},
        )
        self.assertIsNone(coordinator.get_battery_forecast_current())


class BatteryForecastCurrentRefusalLoggingTests(_BatteryForecastCurrentCase):
    """Every route to the five current-slot entities reporting unavailable says
    why, and says it once.

    #204 spent two rounds of investigation on dead stretches that left nothing
    in the log: the builder logged its own refusals, but this accessor -- which
    is what the entities actually read -- returned ``None`` in silence down
    every branch. The reproduction that finally pinned it was a 13-minute hole
    whose only trace was the recorder.
    """

    LOGGER = "custom_components.helman.forecast.service"

    #: The off-beat rebuild: stamped 21:07 into the 21:00 slot, so
    #: ``durationHours`` covers only the remainder.
    _PARTIAL = {
        "series": [
            {
                "timestamp": "2026-03-20T21:07:00+01:00",
                "durationHours": 0.1333,
                "socPct": 62.5,
            }
        ]
    }

    async def test_a_refused_partial_names_the_off_beat_rebuild(self):
        coordinator = await self._coordinator(self._PARTIAL)
        with self.assertLogs(self.LOGGER, level="INFO") as captured:
            self.assertIsNone(coordinator.get_battery_forecast_current())
        (line,) = captured.output
        self.assertIn("reason=partial_slot", line)
        # The slot the entities are down *for*, not the stamp on the entry.
        self.assertIn("slot=2026-03-20T21:00:00+01:00", line)
        self.assertIn("0.1333", line)

    async def test_the_reason_is_logged_once_per_slot_not_once_per_read(self):
        # The five entities call this accessor on every state read; without the
        # dedupe a single dead slot would bury the log in identical lines.
        coordinator = await self._coordinator(self._PARTIAL)
        with self.assertLogs(self.LOGGER, level="INFO"):
            coordinator.get_battery_forecast_current()
        with self.assertNoLogs(self.LOGGER, level="INFO"):
            for _ in range(5):
                coordinator.get_battery_forecast_current()

    async def test_a_new_reason_in_the_same_slot_is_not_swallowed(self):
        # Dedupe keys on (reason, slot), so a stretch that changes cause
        # mid-slot still reports the change.
        coordinator = await self._coordinator(self._PARTIAL)
        with self.assertLogs(self.LOGGER, level="INFO"):
            coordinator.get_battery_forecast_current()
        # The rebuild's own publish reads the accessor too.
        with self.assertLogs(self.LOGGER, level="INFO") as captured:
            await self._cold(coordinator)
            coordinator.get_battery_forecast_current()
        self.assertTrue(any("reason=pipeline_cold" in line for line in captured.output))

    async def test_a_partial_served_from_the_memo_is_not_a_refusal(self):
        # Serving the slot's own full-slot figures is a success, so it logs
        # nothing.
        coordinator = await self._coordinator(
            {
                "series": [
                    {
                        "timestamp": "2026-03-20T21:00:00+01:00",
                        "durationHours": 0.25,
                        "socPct": 62.5,
                    }
                ]
            }
        )
        coordinator.get_battery_forecast_current()
        await self._build(coordinator, self._PARTIAL)
        with self.assertNoLogs(self.LOGGER, level="INFO"):
            self.assertEqual(
                coordinator.get_battery_forecast_current(), {"socPct": 62.5}
            )

    async def test_a_slot_missing_from_the_series_names_the_range_it_covered(self):
        coordinator = await self._coordinator(
            {"series": [{"timestamp": "2026-03-20T22:00:00+01:00", "socPct": 40.0}]}
        )
        with self.assertLogs(self.LOGGER, level="INFO") as captured:
            self.assertIsNone(coordinator.get_battery_forecast_current())
        (line,) = captured.output
        self.assertIn("reason=slot_not_in_series", line)
        self.assertIn("2026-03-20T22:00:00+01:00", line)

    async def test_a_forecast_without_a_series_reports_its_status(self):
        coordinator = await self._coordinator({"status": "unavailable"})
        with self.assertLogs(self.LOGGER, level="INFO") as captured:
            self.assertIsNone(coordinator.get_battery_forecast_current())
        (line,) = captured.output
        self.assertIn("reason=no_series", line)
        self.assertIn("'unavailable'", line)


def _gate_gather(test: unittest.TestCase, service):
    """Hold every history gather until the returned gate opens.

    Returns the gate and the list of gathers started.
    """
    gate = asyncio.Event()
    gather = service.gather_compute_inputs
    calls: list[dict] = []

    async def gated_gather(**kwargs):
        calls.append(kwargs)
        await gate.wait()
        return await gather(**kwargs)

    test.enterContext(patch.object(service, "gather_compute_inputs", gated_gather))
    return gate, calls


async def _settle() -> None:
    # Let every pending task run up to its next real await.
    for _ in range(10):
        await asyncio.sleep(0)


class ApplianceForecastPipelineDedupeTests(unittest.IsolatedAsyncioTestCase):
    """Concurrent readers of the appliance/battery pipeline.

    The cache check, the history gather and the simulation are separated by
    awaits, so before the build lock every reader that arrived while a build was
    in flight saw the same miss and started its own gather and rebuild. These
    tests hold the gather pending on purpose -- that is the window -- and assert
    what happens to the readers waiting in it.
    """

    def _make_gated_service(self):
        """A service whose history gather is held until the gate opens."""
        service = _make_service(self)
        self.build_battery_forecast.side_effect = (
            lambda **_kwargs: _make_battery_forecast()
        )
        gate, calls = _gate_gather(self, service)
        return service, gate, calls

    @staticmethod
    def _request(service):
        return asyncio.ensure_future(service.battery_forecast())

    async def test_compatible_concurrent_requests_gather_and_build_once(self) -> None:
        service, gate, gather_calls = self._make_gated_service()

        requests = [self._request(service) for _ in range(3)]
        await _settle()
        # One reader is inside the gather; the other two are on the build lock.
        self.assertEqual(len(gather_calls), 1)

        gate.set()
        results = await asyncio.gather(*requests)

        self.assertEqual(len(gather_calls), 1)
        self.assertEqual(self.build_battery_forecast.call_count, 1)
        self.assertIs(results[0], results[1])
        self.assertIs(results[1], results[2])

    async def test_incompatible_waiter_builds_its_own_result(self) -> None:
        service, gate, gather_calls = self._make_gated_service()
        newer = _make_house_forecast(generated_at="2026-03-20T21:20:00+01:00")

        first = self._request(service)
        await _settle()
        # A newer house snapshot: the winner's result is not valid for the
        # refresh's warm-up, so its recheck must miss and it builds for itself.
        refresh = asyncio.ensure_future(_refresh(service, house=newer))
        await _settle()
        gate.set()
        first_forecast, _ = await asyncio.gather(first, refresh)

        self.assertEqual(len(gather_calls), 2)
        self.assertEqual(self.build_battery_forecast.call_count, 2)
        self.assertIsNot(first_forecast, await service.battery_forecast())
        self.assertEqual(
            service.house_forecast_composition()["original_house_forecast"], newer
        )

    async def test_cancelled_waiter_leaves_the_build_and_the_other_waiter_alone(
        self,
    ) -> None:
        service, gate, gather_calls = self._make_gated_service()

        builder = self._request(service)
        cancelled = self._request(service)
        survivor = self._request(service)
        await _settle()

        cancelled.cancel()
        await _settle()
        gate.set()
        built = await builder
        survived = await survivor

        self.assertTrue(cancelled.cancelled())
        self.assertEqual(len(gather_calls), 1)
        self.assertEqual(self.build_battery_forecast.call_count, 1)
        self.assertIs(built, survived)

    async def test_failed_build_releases_the_lock_and_the_next_reader_retries(
        self,
    ) -> None:
        service, gate, gather_calls = self._make_gated_service()
        self.build_battery_forecast.side_effect = [
            RuntimeError("recorder is down"),
            _make_battery_forecast(),
        ]

        failing = self._request(service)
        waiter = self._request(service)
        await _settle()
        gate.set()

        with self.assertRaises(RuntimeError):
            await failing
        forecast = await waiter

        # The failure is not cached and does not poison the waiter: it simply
        # finds no valid cache and builds again -- and caches that.
        self.assertEqual(len(gather_calls), 2)
        self.assertEqual(self.build_battery_forecast.call_count, 2)
        self.assertIs(await service.battery_forecast(), forecast)

    async def test_build_invalidated_mid_flight_is_not_published(self) -> None:
        service, gate, _gather_calls = self._make_gated_service()

        request = self._request(service)
        await _settle()
        # A rebuild whose house forecast is unavailable drops the cache and
        # warms nothing; the build already in flight must not fill it again.
        await _refresh(service, house={"status": "unavailable"})
        gate.set()
        forecast = await request

        # The caller still gets what it asked for; the cache stays cleared.
        self.assertIsNotNone(forecast)
        self.assertIsNone(service.house_forecast_composition())

    async def test_a_superseded_build_does_not_set_the_cache_back(self) -> None:
        """A warm-up that started in an earlier slot must not overwrite a newer entry.

        The refresh reads the clock when it starts, publishes, invalidates the
        cache and only then queues for the build lock. A reader queued ahead of
        it fills the cache from a later slot after that invalidation, so the
        revision the warm-up samples is already the new one, and only the
        start it is holding says its build is behind.
        """
        service, gate, _gather_calls = self._make_gated_service()
        self.build_battery_forecast.side_effect = lambda **kwargs: _make_battery_forecast(
            started_at=kwargs["started_at"].isoformat()
        )
        latest = _make_house_forecast(generated_at="2026-03-20T21:12:00+01:00")

        holder = self._request(service)
        await _settle()
        with frozen_now(_at("21:16")):
            reader = self._request(service)
            await _settle()
        with frozen_now(_at("21:14")):
            refresh = asyncio.ensure_future(_refresh(service, house=latest))
            await _settle()
        gate.set()
        _, newer, _ = await asyncio.gather(holder, reader, refresh)

        # The holder was invalidated, the reader built at 21:16 and the warm-up
        # at 21:14: three builds, and the cache kept the reader's.
        self.assertEqual(newer["startedAt"], _at("21:16").isoformat())
        self.assertEqual(self.build_battery_forecast.call_count, 3)
        self.assertIs(await _read_battery_forecast(service, _at("21:16")), newer)
        self.assertEqual(self.build_battery_forecast.call_count, 3)

    async def test_unload_stops_a_read_build_waiting_on_inputs(self) -> None:
        service, gate, _gather_calls = self._make_gated_service()
        request = self._request(service)
        await _settle()

        await service.async_unload()
        gate.set()

        with self.assertRaisesRegex(RuntimeError, "Forecast service is unloaded"):
            await request
        self.assertIsNone(service.house_forecast_composition())

    async def test_the_run_computes_against_the_registry_it_pinned(self) -> None:
        """The registry travels with the other inputs pinned on the loop.

        ``AppliancesRegistryHolder.refresh`` replaces
        ``current``, and several loop-side request handlers call
        it. With the simulation on a worker, a rebind between the gather and
        the build would otherwise cost the projection against a different
        version of an appliance than the run pinned.
        """
        registry = AppliancesRegistryHolder(FakeHass(), lambda: {})
        service = _make_service(self, registry=registry)
        pinned = registry.current
        gather = service.gather_compute_inputs
        used: list[object] = []

        async def gather_then_swap(**kwargs):
            compute_inputs = await gather(**kwargs)
            # Stands in for a climate entity coming back from unavailable
            # while this run is in flight.
            registry.current = forecast_module.AppliancesRuntimeRegistry()
            return compute_inputs

        def record_registry(**kwargs):
            used.append(kwargs["registry"])
            return _make_projection_plan()

        with (
            patch.object(service, "gather_compute_inputs", gather_then_swap),
            patch.object(
                assembly,
                "build_appliance_projection_plan",
                side_effect=record_registry,
            ),
        ):
            await service.battery_forecast()

        # Identity, not equality: two empty registries compare equal.
        self.assertEqual(len(used), 1)
        self.assertIs(used[0], pinned)
        self.assertIsNot(registry.current, pinned)

    async def test_pipeline_build_simulates_off_the_loop_without_touching_states(
        self,
    ) -> None:
        """The rebuild runs on a worker thread and reads no live state there.

        A real thread rather than an inline stub, so "off the event loop" is
        actually observed; ``hass.states`` is poisoned so any live read that
        crept back into the pure core would fail loudly instead of quietly
        blocking the loop.
        """
        loop_thread_id = threading.get_ident()
        worker_thread_ids: list[int] = []
        hops: list[object] = []
        executor = ThreadPoolExecutor(max_workers=1)
        self.addCleanup(executor.shutdown)

        class _OffLoopHass(FakeHass):
            async def async_add_executor_job(self, func, *args):
                hops.append(func)

                def run():
                    worker_thread_ids.append(threading.get_ident())
                    return func(*args)

                return await asyncio.get_running_loop().run_in_executor(executor, run)

        class _PoisonedStates:
            def get(self, *_args, **_kwargs):
                raise AssertionError("the worker must not read hass.states")

        hass = _OffLoopHass()
        hass.states = _PoisonedStates()
        service = _make_service(self, hass=hass)

        await service.battery_forecast()

        self.assertEqual(len(hops), 1)
        self.assertEqual(hops[0].func, assembly.build_forecast_rebuild)
        self.assertEqual(len(worker_thread_ids), 1)
        self.assertNotEqual(worker_thread_ids[0], loop_thread_id)


if __name__ == "__main__":
    unittest.main()
