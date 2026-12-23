from __future__ import annotations

import asyncio
import contextlib
import functools
import types
import unittest
from copy import deepcopy
from datetime import timedelta
from unittest.mock import AsyncMock, Mock, patch

from _fakes import (FakeHass, FakeState, FakeStorage, FakeExecutor, _domains_payload,
    CURRENT_SLOT_ID, REFERENCE_TIME, ev_solar_config, frozen_now, make_coordinator,
    run_in_fake_time, running_coordinator)
from ev_solar_support import (
    BATTERY_SOC,
    CHARGE_SWITCH,
    ECO_GEAR,
    HOUSE,
    INVERTER_MODE,
    SOLAR,
    START,
    USE_MODE,
    fail,
    solar_execution,
    solar_schedule,
)
from test_vendors import (
    CHARGER_DEVICE_ID,
    charger,
    charger_entry,
    charger_rows,
    registry,
)

from custom_components.helman.automation.config import read_automation_config
from custom_components.helman.automation.triggers import AutomationTriggerCoordinator
from custom_components.helman.forecast.assembly import (
    build_battery_forecast_schedule_signature,
    build_forecast_schedule_documents,
)
from custom_components.helman.const import (
    SCHEDULE_ACTION_STOP_CHARGING,
    SCHEDULE_SLOT_MINUTES,
)
from custom_components.helman.automation.compute_inputs import (
    CustomConditionGroupResult,
    condition_met_map,
)
from custom_components.helman import coordinator as coordinator_module
from custom_components.helman.coordinator import (
    HelmanCoordinator,
)
from custom_components.helman.scheduling import (
    schedule_executor as schedule_executor_module,
)
from custom_components.helman.scheduling.schedule import (
    ScheduleAction,
    ScheduleActionError,
    ScheduleDocument,
    ScheduleError,
    ScheduleExecutionUnavailableError,
    build_controllable_actions,
    read_schedule_control_config,
    ScheduleSlot,
)
from custom_components.helman.scheduling.runtime_status import (
    ActiveSlotRuntimeStatus,
    InverterRuntimeStatus,
    ScheduleExecutionStatus,
)


def _slot_runtime_from_inverter(*, reconciled_at=None, **kwargs):
    return ActiveSlotRuntimeStatus(
        inverter=InverterRuntimeStatus(**kwargs), reconciled_at=reconciled_at
    )


def _battery_forecast_schedule_signature(coordinator):
    """The signature as the read path computes it.

    Off the *gated* forecast document, not the stored one: the execution flag is
    applied there, by emptying the document, so a signature taken from the
    stored document would not move on a toggle.
    """
    documents = build_forecast_schedule_documents(
        coordinator.schedule.load(), read_schedule_control_config(coordinator.config)
    )
    return build_battery_forecast_schedule_signature(
        documents.forecast_schedule_document
    )


def _valid_appliances_config() -> dict:
    return {
        "devices": {"consumers": [
            {
                "kind": "ev_charger",
                "schedulable": True,
                "id": "garage-ev",
                "name": "Garage EV",
                "limits": {"max_charging_power_kw": 11.0},
                "controls": {
                    "charge": {
                        "entity_id": "switch.ev_nabijeni",
                    },
                    "use_mode": {
                        "entity_id": "select.solax_ev_charger_charger_use_mode",
                        "values": {
                            "Fast": {"behavior": "fixed_max_power"},
                            "ECO": {"behavior": "surplus_aware"},
                        },
                    },
                    "eco_gear": {
                        "entity_id": "select.solax_ev_charger_eco_gear",
                        "values": {
                            "6A": {"min_power_kw": 1.4},
                        },
                    },
                },
                "vehicles": [
                    {
                        "id": "kona",
                        "name": "Kona",
                        "telemetry": {
                            "soc_entity_id": "sensor.kona_ev_battery_level",
                        },
                        "limits": {
                            "battery_capacity_kwh": 64.0,
                            "max_charging_power_kw": 11.0,
                        },
                    }
                ],
            }
        ]}
    }


def _valid_climate_config() -> dict:
    return {
        "devices": {"consumers": [
            {
                "kind": "climate",
                "schedulable": True,
                "id": "living-room-hvac",
                "name": "Living Room HVAC",
                "controls": {
                    "climate": {
                        "entity_id": "climate.living_room",
                    }
                },
                "consumption": {
                    "projection": {
                        "strategy": "fixed",
                        "hourly_energy_kwh": 1.5,
                    },
                },
            }
        ]}
    }


class CoordinatorScheduleExecutionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.enterContext(frozen_now(REFERENCE_TIME))

    async def _build_coordinator(
        self,
        *,
        schedule_document: dict,
        inject_slot_minutes: bool = True,
        config: dict | None = None,
        hass: FakeHass | None = None,
    ) -> tuple[HelmanCoordinator, FakeStorage, FakeExecutor]:
        """A coordinator on a fake executor; set up, appliances and all, given a ``config``."""
        persisted_schedule_document = dict(schedule_document)
        if inject_slot_minutes and "slotMinutes" not in persisted_schedule_document:
            persisted_schedule_document["slotMinutes"] = SCHEDULE_SLOT_MINUTES

        storage = FakeStorage(schedule_document=persisted_schedule_document, config=config)
        executor = FakeExecutor()
        hass = FakeHass() if hass is None else hass
        if config is None:
            coordinator = make_coordinator(_hass=hass, _storage=storage)
            coordinator.schedule.executor = executor
        else:
            coordinator = await self.enterAsyncContext(
                running_coordinator(_hass=hass, _storage=storage, executor=executor)
            )
        return coordinator, storage, executor

    async def test_reality_check_defers_and_replans_on_flip(self) -> None:
        from datetime import timedelta

        import homeassistant.util.dt as dt_util

        coordinator = make_coordinator(
            _hass=FakeHass(),
            _storage=FakeStorage(
                schedule_document={"executionEnabled": True, "slotMinutes": 15, "slots": {}}
            ),
        )
        now = dt_util.now()
        coordinator.conditions.record_plan(now - timedelta(seconds=120), {"opt": (True,)})
        coordinator.conditions.evaluate = AsyncMock(
            return_value={"opt": (CustomConditionGroupResult(index=0, met=False),)}
        )
        with patch.object(
            AutomationTriggerCoordinator, "request_debounced", autospec=True
        ) as request_debounced:
            await coordinator.schedule.executor.async_reconcile(
                reason="tick", reference_time=now
            )

        request_debounced.assert_awaited_once()

    async def test_reality_check_executes_when_unchanged(self) -> None:
        from datetime import timedelta

        import homeassistant.util.dt as dt_util

        coordinator = make_coordinator(
            _hass=FakeHass(),
            _storage=FakeStorage(
                schedule_document={"executionEnabled": True, "slotMinutes": 15, "slots": {}}
            ),
        )
        now = dt_util.now()
        coordinator.conditions.record_plan(now - timedelta(seconds=120), {"opt": (True,)})
        coordinator.conditions.evaluate = AsyncMock(
            return_value={"opt": (CustomConditionGroupResult(index=0, met=True),)}
        )
        with patch.object(
            AutomationTriggerCoordinator, "request_debounced", autospec=True
        ) as request_debounced:
            await coordinator.schedule.executor.async_reconcile(
                reason="tick", reference_time=now
            )

        request_debounced.assert_not_awaited()

    async def test_reality_check_trusts_fresh_plan_without_eval(self) -> None:
        import homeassistant.util.dt as dt_util

        coordinator = make_coordinator(
            _hass=FakeHass(),
            _storage=FakeStorage(
                schedule_document={"executionEnabled": True, "slotMinutes": 15, "slots": {}}
            ),
        )
        now = dt_util.now()
        coordinator.conditions.record_plan(now, {"opt": (True,)})  # just planned
        coordinator.conditions.evaluate = AsyncMock(
            return_value={"opt": (CustomConditionGroupResult(index=0, met=False),)}
        )
        with patch.object(
            AutomationTriggerCoordinator, "request_debounced", autospec=True
        ) as request_debounced:
            await coordinator.schedule.executor.async_reconcile(
                reason="tick", reference_time=now
            )

        # Fresh plan: execute as-is, no eval, no re-plan.
        coordinator.conditions.evaluate.assert_not_awaited()
        request_debounced.assert_not_awaited()

    async def test_normalize_schedule_document_keeps_legacy_schedule_without_slot_minutes(
        self,
    ) -> None:
        """A pre-``slotMinutes`` document was written on a 15-minute grid.

        That is the grid again, so such a document is compatible and is kept --
        only re-stamped with the field it predates.
        """
        coordinator, storage, _ = await self._build_coordinator(
            inject_slot_minutes=False,
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )

        await coordinator.schedule.async_normalize()

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )

    async def test_get_appliances_uses_live_climate_capabilities(self) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}},
            config=_valid_climate_config(),
            hass=FakeHass(
                {
                    "climate.living_room": FakeState(
                        "heat",
                        attributes={"hvac_modes": ["off", "heat"]},
                    )
                }
            ),
        )

        response = await coordinator.get_appliances()

        self.assertEqual(
            response["appliances"][0]["metadata"]["scheduleCapabilities"]["modes"],
            ["heat"],
        )

    async def test_climate_capabilities_follow_the_live_state_for_planning(self) -> None:
        """The registry the schedule validates against is refreshed from the live state."""
        hass = FakeHass(
            {"climate.living_room": FakeState("heat", attributes={"hvac_modes": ["off", "heat"]})}
        )
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}},
            config=_valid_climate_config(),
            hass=hass,
        )
        cool = [
            ScheduleSlot(id=CURRENT_SLOT_ID, controllables={"living-room-hvac": {"mode": "cool"}})
        ]
        with self.assertRaises(ScheduleActionError):
            await coordinator.set_schedule(slots=cool, reference_time=REFERENCE_TIME)

        hass.states.set("climate.living_room", FakeState("cool", attributes={"hvac_modes": ["off", "cool"]}))
        response = await coordinator.get_appliances()

        self.assertEqual(
            response["appliances"][0]["metadata"]["scheduleCapabilities"]["modes"], ["cool"]
        )
        await coordinator.set_schedule(slots=cool, reference_time=REFERENCE_TIME)

    async def test_derived_appliance_name_refreshes_after_startup(self) -> None:
        config = _valid_climate_config()
        device = config["devices"]["consumers"][0]
        del device["name"]
        config["devices"]["name_cleaner_regex"] = " Power$"
        hass = FakeHass()
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={}, config=config, hass=hass
        )

        response = await coordinator.get_appliances()
        self.assertEqual(response["appliances"][0]["name"], device["id"])
        hass.states._states["climate.living_room"] = FakeState(
            "heat", attributes={"friendly_name": "Living room Power"}
        )
        response = await coordinator.get_appliances()
        self.assertEqual(response["appliances"][0]["name"], "Living room")
        hass.states._states["climate.living_room"].attributes["friendly_name"] = "Renamed Power"
        response = await coordinator.get_appliances()
        self.assertEqual(response["appliances"][0]["name"], "Renamed")
        # A saved name wins; a config save reloads the entry.
        device["name"] = "My override"
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={}, config=config, hass=hass
        )
        response = await coordinator.get_appliances()
        self.assertEqual(response["appliances"][0]["name"], "My override")

    async def test_set_schedule_rejects_climate_mode_missing_from_live_capabilities(
        self,
    ) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}},
            config=_valid_climate_config(),
            hass=FakeHass(
                {
                    "climate.living_room": FakeState(
                        "heat",
                        attributes={"hvac_modes": ["off", "heat"]},
                    )
                }
            ),
        )

        with self.assertRaises(ScheduleActionError):
            await coordinator.set_schedule(
                slots=[
                    ScheduleSlot(
                        id=CURRENT_SLOT_ID,
                        controllables={
                            "living-room-hvac": {"mode": "cool"},
                        },
                    )
                ],
                reference_time=REFERENCE_TIME,
            )

    async def test_normalize_schedule_document_resets_incompatible_slot_minutes(
        self,
    ) -> None:
        """The slots go; the execution switch is a preference and survives.

        Dropping it would silently stop the automation on the first startup
        after a slot-duration change.
        """
        for execution_enabled in (True, False):
            with self.subTest(execution_enabled=execution_enabled):
                coordinator, storage, _ = await self._build_coordinator(
                    schedule_document={
                        "executionEnabled": execution_enabled,
                        "slotMinutes": SCHEDULE_SLOT_MINUTES * 2,
                        "slots": {
                            CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                        },
                    }
                )

                with self.assertLogs("custom_components.helman.coordinator", level="WARNING"):
                    await coordinator.schedule.async_normalize()

                self.assertEqual(
                    storage.schedule_document,
                    {
                        "executionEnabled": execution_enabled,
                        "slotMinutes": SCHEDULE_SLOT_MINUTES,
                        "slots": {},
                    },
                )

    async def test_normalize_schedule_document_resets_invalid_persisted_schedule(
        self,
    ) -> None:
        coordinator, storage, _ = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slotMinutes": "bad",
                "slots": {},
            }
        )

        with self.assertLogs("custom_components.helman.coordinator", level="WARNING"):
            await coordinator.schedule.async_normalize()

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {},
            },
        )

    async def test_normalize_schedule_document_prunes_stale_appliance_action(self) -> None:
        coordinator, storage, _ = await self._build_coordinator(
            config=_valid_appliances_config(),
            schedule_document={
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: {
                        "missing-ev": {
                                "charge": True,
                                "vehicleId": "ghost",
                                "useMode": "Fast",
                            },
                    }
                },
            }
        )


        await coordinator.schedule.async_normalize()

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {},
            },
        )

    async def test_enable_persists_flag_and_reconciles(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )

        enabled = await coordinator.set_schedule_execution(
            enabled=True,
            reference_time=REFERENCE_TIME,
        )

        self.assertTrue(enabled["executionEnabled"])
        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )
        self.assertEqual(executor.events[:2], ["reconcile:enable_request", "get_execution_status"])

    async def test_toggling_execution_moves_the_battery_forecast_schedule_signature(
        self,
    ) -> None:
        # Toggling execution changes the schedule signature the battery
        # forecast cache keys on, and the next card read rebuilds off that.
        for enabled in (True, False):
            with self.subTest(enabled=enabled):
                coordinator, _storage, _executor = await self._build_coordinator(
                    schedule_document={
                        "executionEnabled": not enabled,
                        "slots": {
                            CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                        },
                    }
                )
                signature_before = _battery_forecast_schedule_signature(coordinator)

                await coordinator.set_schedule_execution(
                    enabled=enabled,
                    reference_time=REFERENCE_TIME,
                )

                self.assertNotEqual(
                    signature_before,
                    _battery_forecast_schedule_signature(coordinator),
                )

    async def test_enable_failure_rolls_back_flag(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        executor.reconcile_error = ScheduleExecutionUnavailableError("boom")

        with self.assertLogs(
            "custom_components.helman.coordinator", level="WARNING"
        ) as captured:
            with self.assertRaises(ScheduleExecutionUnavailableError):
                await coordinator.set_schedule_execution(
                    enabled=True,
                    reference_time=REFERENCE_TIME,
                )

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )
        # The executor keeps running, as after a disable: its tick still drives
        # the reality check. Only the runtime status is dropped.
        self.assertEqual(
            executor.events,
            ["reconcile:enable_request", "reset_runtime"],
        )
        self.assertEqual(len(captured.output), 1)
        self.assertIn("Failed to enable schedule execution", captured.output[0])
        self.assertIn("execution_unavailable", captured.output[0])

    async def test_enable_failure_while_already_enabled_logs_without_rollback(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        executor.reconcile_error = ScheduleExecutionUnavailableError("boom")

        with self.assertLogs(
            "custom_components.helman.coordinator", level="WARNING"
        ) as captured:
            with self.assertRaises(ScheduleExecutionUnavailableError):
                await coordinator.set_schedule_execution(
                    enabled=True,
                    reference_time=REFERENCE_TIME,
                )

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )
        self.assertEqual(executor.events, ["reconcile:enable_request"])
        self.assertEqual(len(captured.output), 1)
        self.assertIn(
            "Failed to reconcile already-enabled schedule execution",
            captured.output[0],
        )
        self.assertIn("execution_unavailable", captured.output[0])

    async def test_disable_leaves_hardware_untouched(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )

        enabled = await coordinator.set_schedule_execution(
            enabled=False,
            reference_time=REFERENCE_TIME,
        )

        self.assertFalse(enabled["executionEnabled"])
        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )
        # The executor keeps running (its tick still drives the reality check);
        # only the runtime status is dropped.
        self.assertEqual(executor.events, ["reset_runtime"])

    async def test_disable_cannot_fail_and_never_restores_normal(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        # Restoring normal mode is no longer part of disabling, so an executor
        # that would fail to restore is irrelevant: disabling still succeeds.
        executor.restore_error = ScheduleExecutionUnavailableError("boom")

        enabled = await coordinator.set_schedule_execution(
            enabled=False,
            reference_time=REFERENCE_TIME,
        )

        self.assertFalse(enabled["executionEnabled"])
        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )
        # The executor keeps running (its tick still drives the reality check);
        # only the runtime status is dropped.
        self.assertEqual(executor.events, ["reset_runtime"])

    async def test_disable_during_blocked_enable_completes_without_rollback(
        self,
    ) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        reconcile_entered = asyncio.Event()
        release_reconcile = asyncio.Event()

        async def _blocked_reconcile(*, reason: str) -> None:
            reconcile_entered.set()
            await release_reconcile.wait()
            raise ScheduleExecutionUnavailableError("charger stalled")

        executor.async_reconcile_and_wait = _blocked_reconcile
        enable = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        await asyncio.wait_for(reconcile_entered.wait(), timeout=1)

        # Neither lock is held while the enable request waits on hardware.
        await asyncio.wait_for(coordinator.get_schedule(reference_time=REFERENCE_TIME), 1)
        enabled = await asyncio.wait_for(
            coordinator.set_schedule_execution(
                enabled=False, reference_time=REFERENCE_TIME
            ),
            timeout=1,
        )

        self.assertFalse(enabled["executionEnabled"])
        self.assertFalse(storage.schedule_document["executionEnabled"])

        release_reconcile.set()
        # The disable superseded the enable: its failure is moot, and it reports
        # the flag as persisted rather than an error.
        self.assertFalse((await asyncio.wait_for(enable, timeout=1))["executionEnabled"])
        self.assertFalse(storage.schedule_document["executionEnabled"])
        # The old enable's rollback was fenced off: only the disable touched it.
        self.assertEqual(executor.events.count("reset_runtime"), 1)

    async def test_old_enable_failure_does_not_roll_back_a_newer_enable(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        reconcile_entered = asyncio.Event()
        release_reconcile = asyncio.Event()
        attempts = 0

        async def _first_blocks_then_fails(*, reason: str) -> None:
            nonlocal attempts
            attempts += 1
            if attempts > 1:
                return
            reconcile_entered.set()
            await release_reconcile.wait()
            raise ScheduleExecutionUnavailableError("charger stalled")

        executor.async_reconcile_and_wait = _first_blocks_then_fails
        old_enable = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        await asyncio.wait_for(reconcile_entered.wait(), timeout=1)
        await coordinator.set_schedule_execution(
            enabled=False, reference_time=REFERENCE_TIME
        )
        self.assertTrue(
            await coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )

        release_reconcile.set()
        # Superseded: it reports the newer enable's flag instead of its failure.
        self.assertTrue(await asyncio.wait_for(old_enable, timeout=1))

        self.assertTrue(storage.schedule_document["executionEnabled"])

    async def test_enable_before_the_executor_has_started_is_refused_unsaved(
        self,
    ) -> None:
        storage = FakeStorage(
            schedule_document={
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        # The real executor, never started: Home Assistant is still starting.
        coordinator = make_coordinator(_hass=FakeHass(), _storage=storage)

        with self.assertRaisesRegex(ScheduleExecutionUnavailableError, "not running"):
            await coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )

        # Decided before touching storage: no enable-then-rollback flicker.
        self.assertEqual(storage.saved_schedule_documents, [])
        self.assertFalse(storage.schedule_document["executionEnabled"])

    async def test_repeated_enable_before_the_executor_has_started_is_a_no_op(
        self,
    ) -> None:
        storage = FakeStorage(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {},
            }
        )
        coordinator = make_coordinator(_hass=FakeHass(), _storage=storage)

        self.assertTrue(
            await coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        self.assertEqual(storage.saved_schedule_documents, [])

    async def test_repeated_enable_does_not_fence_off_the_first_rollback(
        self,
    ) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        reconcile_entered = asyncio.Event()
        release_reconcile = asyncio.Event()

        async def _blocked_then_failing(*, reason: str) -> None:
            reconcile_entered.set()
            await release_reconcile.wait()
            raise ScheduleExecutionUnavailableError("charger stalled")

        # Like the real store: the in-memory document updates at once, then the
        # disk write yields -- so the double click can run while the rollback's
        # save is still in flight.
        save_document = storage.async_save_schedule_document

        async def _yielding_save(schedule_document: dict) -> None:
            await save_document(schedule_document)
            await asyncio.sleep(0)

        storage.async_save_schedule_document = _yielding_save
        executor.async_reconcile_and_wait = _blocked_then_failing
        first = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        await asyncio.wait_for(reconcile_entered.wait(), timeout=1)
        # A double click: the flag is already on, so this decides nothing new.
        second = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        await asyncio.sleep(0)

        release_reconcile.set()
        with self.assertLogs("custom_components.helman.coordinator", level="WARNING"):
            results = await asyncio.gather(first, second, return_exceptions=True)

        # The first enable fails and rolls back; the double click is then
        # superseded by that rollback and reports the persisted flag.
        self.assertIsInstance(results[0], ScheduleExecutionUnavailableError)
        self.assertFalse(results[1]["executionEnabled"])
        self.assertFalse(storage.schedule_document["executionEnabled"])

    async def test_overlapping_enable_reports_disabled_after_first_rolls_back(
        self,
    ) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        request_immediate = self.enterContext(
            patch.object(AutomationTriggerCoordinator, "request_immediate", autospec=True)
        )
        first_entered = asyncio.Event()
        second_entered = asyncio.Event()
        release_first = asyncio.Event()
        first_done = asyncio.Event()
        attempts = 0

        async def _first_fails_follow_up_succeeds(*, reason: str) -> None:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                first_entered.set()
                await release_first.wait()
                raise ScheduleExecutionUnavailableError("charger stalled")
            second_entered.set()
            # Pin the order where the follow-up finishes after the rollback;
            # the executor itself does not guarantee it. Whatever the order,
            # the caller must report the persisted flag.
            await first_done.wait()

        executor.async_reconcile_and_wait = _first_fails_follow_up_succeeds
        first = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        await asyncio.wait_for(first_entered.wait(), timeout=1)
        second = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        # The second request has taken its snapshot (flag already on) and is
        # waiting on its own attempt before the first one fails.
        await asyncio.wait_for(second_entered.wait(), timeout=1)

        release_first.set()
        with self.assertLogs("custom_components.helman.coordinator", level="WARNING"):
            with self.assertRaises(ScheduleExecutionUnavailableError):
                await first
        first_done.set()

        self.assertFalse((await asyncio.wait_for(second, timeout=1))["executionEnabled"])
        self.assertFalse(storage.schedule_document["executionEnabled"])
        request_immediate.assert_not_awaited()

    async def test_enable_overtaken_by_disable_reports_disabled_without_trigger(
        self,
    ) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )
        request_immediate = self.enterContext(
            patch.object(AutomationTriggerCoordinator, "request_immediate", autospec=True)
        )
        reconcile_entered = asyncio.Event()
        release_reconcile = asyncio.Event()

        async def _blocked_reconcile(*, reason: str) -> None:
            reconcile_entered.set()
            await release_reconcile.wait()

        executor.async_reconcile_and_wait = _blocked_reconcile
        enable = asyncio.create_task(
            coordinator.set_schedule_execution(
                enabled=True, reference_time=REFERENCE_TIME
            )
        )
        await asyncio.wait_for(reconcile_entered.wait(), timeout=1)
        await coordinator.set_schedule_execution(
            enabled=False, reference_time=REFERENCE_TIME
        )

        release_reconcile.set()
        self.assertFalse((await asyncio.wait_for(enable, timeout=1))["executionEnabled"])
        self.assertFalse(storage.schedule_document["executionEnabled"])
        request_immediate.assert_not_awaited()

    async def _reconcile_twice(self, coordinator) -> None:
        """Two executor ticks; each one's failure is the executor's to log."""
        for _ in range(2):
            with contextlib.suppress(ScheduleError):
                await coordinator.schedule.executor.async_reconcile(
                    reason="tick", reference_time=REFERENCE_TIME
                )

    async def test_schedule_executor_battery_state_logs_detailed_issue_once(self) -> None:
        from _fakes import _inverter_controllable

        # A target-SoC action is resolved against the live battery state.
        storage = FakeStorage(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {CURRENT_SLOT_ID: _domains_payload("charge_to_target_soc", 80)},
            },
            config={
                "energy_nodes": {
                    "inverter": _inverter_controllable(),
                    "battery": {
                        "entities": {
                            "remaining_energy": "sensor.battery_remaining_energy",
                            "capacity": "sensor.battery_soc",
                            "min_soc": "sensor.battery_min_soc",
                            "max_soc": "sensor.battery_max_soc",
                        }
                    }
                }
            },
        )
        coordinator = make_coordinator(_hass=FakeHass(
                {
                    "sensor.battery_remaining_energy": FakeState(
                        "5.0",
                        attributes={"unit_of_measurement": "kWh"},
                    ),
                    "sensor.battery_soc": FakeState("55"),
                    "sensor.battery_min_soc": FakeState("unknown"),
                    "sensor.battery_max_soc": FakeState("100"),
                }
            ), _storage=storage)

        with self.assertLogs(
            "custom_components.helman.coordinator", level="WARNING"
        ) as captured:
            await self._reconcile_twice(coordinator)

        self.assertEqual(len(captured.output), 1)
        self.assertIn("sensor.battery_min_soc", captured.output[0])
        self.assertIn("'unknown'", captured.output[0])
        self.assertIn("Schedule execution battery state unavailable", captured.output[0])

    async def test_schedule_executor_control_config_logs_missing_fields_once(self) -> None:
        storage = FakeStorage(
            schedule_document={"executionEnabled": True, "slots": {}},
            config={},
        )
        coordinator = make_coordinator(_hass=FakeHass(), _storage=storage)

        with self.assertLogs(
            "custom_components.helman.coordinator", level="WARNING"
        ) as captured:
            await self._reconcile_twice(coordinator)

        self.assertEqual(len(captured.output), 1)
        self.assertIn(
            "energy_nodes.inverter.controls.mode.entity_id", captured.output[0]
        )
        self.assertIn(
            "energy_nodes.inverter.controls.mode.options.normal",
            captured.output[0],
        )

    async def test_set_schedule_reconciles_safely_when_execution_enabled(self) -> None:
        coordinator, storage, executor = await self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}}
        )

        await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    action=ScheduleAction(kind=SCHEDULE_ACTION_STOP_CHARGING),
                )
            ],
            reference_time=REFERENCE_TIME,
        )

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            },
        )
        self.assertEqual(
            executor.events,
            ["get_execution_status", "request_reconcile:schedule_updated"],
        )

    async def test_set_schedule_moves_the_battery_forecast_schedule_signature(
        self,
    ) -> None:
        # The day editor's drag loop: the write itself leaves the cache alone,
        # but the edited slot moves the signature, so the next read rebuilds and
        # the battery curve follows the drag immediately.
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}}
        )
        signature_before = _battery_forecast_schedule_signature(coordinator)

        await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    action=ScheduleAction(kind=SCHEDULE_ACTION_STOP_CHARGING),
                )
            ],
            reference_time=REFERENCE_TIME,
        )

        self.assertNotEqual(
            signature_before,
            _battery_forecast_schedule_signature(coordinator),
        )

    async def test_persist_automation_result_preserves_execution_enabled(self) -> None:
        coordinator, storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        async with coordinator.schedule.locked(REFERENCE_TIME):
            changed = await coordinator.schedule.persist_automation_result(
                automation_result=ScheduleDocument(
                    execution_enabled=True,
                    slots={
                        CURRENT_SLOT_ID: {
                            "inverter": {"kind": SCHEDULE_ACTION_STOP_CHARGING},
                        },
                    },
                ),
                reference_time=REFERENCE_TIME,
            )

        self.assertTrue(changed)
        self.assertEqual(storage.schedule_document["executionEnabled"], False)
        self.assertEqual(
            storage.schedule_document["slots"][CURRENT_SLOT_ID]["inverter"]["setBy"],
            "automation",
        )

    async def test_persist_automation_result_refuses_overwrite_when_set_by_missing(
        self,
    ) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": False,
                "slots": {
                    CURRENT_SLOT_ID: {
                        "inverter": {"kind": SCHEDULE_ACTION_STOP_CHARGING},
                    }
                },
            }
        )

        async with coordinator.schedule.locked(REFERENCE_TIME):
            with self.assertRaisesRegex(
                Exception,
                "Automation cannot overwrite user-owned action for controllable 'inverter'",
            ):
                await coordinator.schedule.persist_automation_result(
                    automation_result=ScheduleDocument(
                        execution_enabled=False,
                        slots={
                            CURRENT_SLOT_ID: {
                                "inverter": {"kind": "normal"},
                            },
                        },
                    ),
                    reference_time=REFERENCE_TIME,
                )

    async def test_persist_automation_result_rejects_invalid_appliance_action(self) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        async with coordinator.schedule.locked(REFERENCE_TIME):
            with self.assertRaises(ScheduleActionError):
                await coordinator.schedule.persist_automation_result(
                    automation_result=ScheduleDocument(
                        execution_enabled=False,
                        slots={
                            CURRENT_SLOT_ID: {
                                "unknown-appliance": {"on": True},
                            },
                        },
                    ),
                    reference_time=REFERENCE_TIME,
                )

    async def test_persist_automation_result_defers_side_effects_until_after_unlock(
        self,
    ) -> None:
        coordinator, _storage, executor = await self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}}
        )
        events: list[str] = []

        executor.request_reconcile = lambda *, reason: events.append(reason)

        async with coordinator.schedule.locked(REFERENCE_TIME):
            changed = await coordinator.schedule.persist_automation_result(
                automation_result=ScheduleDocument(
                    execution_enabled=True,
                    slots={
                        CURRENT_SLOT_ID: {
                            "inverter": {"kind": SCHEDULE_ACTION_STOP_CHARGING},
                        },
                    },
                ),
                reference_time=REFERENCE_TIME,
            )
            self.assertTrue(changed)
        # The caller reconciles once the lock is released.
        self.assertEqual(events, [])

    async def test_set_schedule_normalizes_appliance_actions_using_active_registry(
        self,
    ) -> None:
        coordinator, storage, _executor = await self._build_coordinator(
            config=_valid_appliances_config(),
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    controllables={
                        "garage-ev": {
                                "charge": True,
                                "vehicleId": "kona",
                                "useMode": "Fast",
                                "ecoGear": "6A",
                            },
                    },
                )
            ],
            reference_time=REFERENCE_TIME,
        )

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: {
                        "garage-ev": {
                                "charge": True,
                                "vehicleId": "kona",
                                "useMode": "Fast",
                            },
                    }
                },
            },
        )

    async def test_set_schedule_rejects_unknown_vehicle_in_active_registry(self) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            config=_valid_appliances_config(),
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        with self.assertRaises(ScheduleActionError):
            await coordinator.set_schedule(
                slots=[
                    ScheduleSlot(
                        id=CURRENT_SLOT_ID,
                        controllables={
                            "garage-ev": {
                                    "charge": True,
                                    "vehicleId": "ghost",
                                    "useMode": "Fast",
                                },
                        },
                    )
                ],
                reference_time=REFERENCE_TIME,
            )

    async def test_get_schedule_prunes_stale_appliance_action_on_read(self) -> None:
        coordinator, storage, _executor = await self._build_coordinator(
            config=_valid_appliances_config(),
            schedule_document={
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: {
                        "missing-ev": {
                                "charge": True,
                                "vehicleId": "ghost",
                                "useMode": "Fast",
                            },
                    }
                },
            }
        )

        schedule = await coordinator.get_schedule(reference_time=REFERENCE_TIME)
        current_slot = next(
            slot for slot in schedule["slots"] if slot["id"] == CURRENT_SLOT_ID
        )

        self.assertEqual(current_slot["controllables"], {})
        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {},
            },
        )

    async def test_get_schedule_attaches_runtime_only_to_current_slot(self) -> None:
        coordinator, _storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload("charge_to_target_soc", 80),
                },
            }
        )
        executor.execution_status = ScheduleExecutionStatus(
            active_slot_id=CURRENT_SLOT_ID,
            active_slot_runtime=_slot_runtime_from_inverter(
                action_kind="apply",
                outcome="success",
                executed_action=ScheduleAction(kind="stop_discharging"),
                reason="target_soc_reached",
                reconciled_at=CURRENT_SLOT_ID,
            ),
        )

        schedule = await coordinator.get_schedule(reference_time=REFERENCE_TIME)

        current_slot = next(
            slot for slot in schedule["slots"] if slot["id"] == CURRENT_SLOT_ID
        )
        next_slot = schedule["slots"][1]

        self.assertEqual(current_slot["controllables"]["inverter"]["kind"], "charge_to_target_soc")
        self.assertEqual(current_slot["controllables"]["inverter"]["targetSoc"], 80)
        self.assertEqual(
            schedule["runtime"],
            {
                "activeSlotId": CURRENT_SLOT_ID,
                "reconciledAt": CURRENT_SLOT_ID,
                "controllables": {
                    "inverter": {
                        "actionKind": "apply",
                        "outcome": "success",
                        "executedAction": {"kind": "stop_discharging"},
                        "reason": "target_soc_reached",
                    },
                },
            },
        )
        self.assertNotEqual(next_slot["id"], CURRENT_SLOT_ID)
        self.assertNotIn("runtime", next_slot)
        self.assertEqual(executor.get_status_calls, 1)

    async def test_get_schedule_attaches_runtime_to_implicit_current_empty_slot(
        self,
    ) -> None:
        coordinator, _storage, executor = await self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}}
        )
        executor.execution_status = ScheduleExecutionStatus(
            active_slot_id=CURRENT_SLOT_ID,
            active_slot_runtime=_slot_runtime_from_inverter(
                action_kind="slot_stop",
                outcome="success",
                executed_action=ScheduleAction(kind="normal"),
                reason="scheduled",
                reconciled_at=CURRENT_SLOT_ID,
            ),
        )

        schedule = await coordinator.get_schedule(reference_time=REFERENCE_TIME)

        current_slot = next(
            slot for slot in schedule["slots"] if slot["id"] == CURRENT_SLOT_ID
        )
        # Nothing is scheduled for the slot, so its map is empty -- the runtime
        # still attaches, because the executor acted (a slot stop).
        self.assertEqual(current_slot["controllables"], {})
        self.assertEqual(
            schedule["runtime"],
            {
                "activeSlotId": CURRENT_SLOT_ID,
                "reconciledAt": CURRENT_SLOT_ID,
                "controllables": {
                    "inverter": {
                        "actionKind": "slot_stop",
                        "outcome": "success",
                        "executedAction": {"kind": "normal"},
                        "reason": "scheduled",
                    },
                },
            },
        )

    async def test_get_schedule_omits_runtime_when_execution_disabled(self) -> None:
        coordinator, _storage, executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}}
        )
        executor.execution_status = ScheduleExecutionStatus(
            active_slot_id=CURRENT_SLOT_ID,
            active_slot_runtime=_slot_runtime_from_inverter(
                action_kind="apply",
                outcome="success",
                executed_action=ScheduleAction(kind="normal"),
                reason="scheduled",
                reconciled_at=CURRENT_SLOT_ID,
            ),
        )

        schedule = await coordinator.get_schedule(reference_time=REFERENCE_TIME)

        current_slot = next(
            slot for slot in schedule["slots"] if slot["id"] == CURRENT_SLOT_ID
        )
        self.assertNotIn("runtime", current_slot)
        self.assertNotIn("runtime", schedule)
        self.assertEqual(executor.get_status_calls, 0)

    async def test_get_schedule_returns_error_runtime_for_current_slot(self) -> None:
        coordinator, _storage, executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload("charge_to_target_soc", 80),
                },
            }
        )
        executor.execution_status = ScheduleExecutionStatus(
            active_slot_id=CURRENT_SLOT_ID,
            active_slot_runtime=_slot_runtime_from_inverter(
                action_kind="apply",
                outcome="failed",
                error_code="execution_unavailable",
                reconciled_at=CURRENT_SLOT_ID,
            ),
        )

        schedule = await coordinator.get_schedule(reference_time=REFERENCE_TIME)

        current_slot = next(
            slot for slot in schedule["slots"] if slot["id"] == CURRENT_SLOT_ID
        )
        self.assertEqual(current_slot["controllables"]["inverter"]["kind"], "charge_to_target_soc")
        self.assertEqual(
            schedule["runtime"],
            {
                "activeSlotId": CURRENT_SLOT_ID,
                "reconciledAt": CURRENT_SLOT_ID,
                "controllables": {
                    "inverter": {
                        "actionKind": "apply",
                        "outcome": "failed",
                        "errorCode": "execution_unavailable",
                    },
                },
            },
        )

    async def test_set_schedule_stores_and_returns_set_by(self) -> None:
        coordinator, storage, _executor = await self._build_coordinator(
            config=_valid_appliances_config(),
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    controllables=build_controllable_actions(
                        inverter=ScheduleAction(kind="normal"),
                        appliances={
                            "garage-ev": {
                                "charge": True,
                                "vehicleId": "kona",
                                "useMode": "Fast",
                            }
                        },
                    ),
                )
            ],
            reference_time=REFERENCE_TIME,
            set_by="user",
        )

        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: {
                        "inverter": {"kind": "normal", "setBy": "user"},
                        "garage-ev": {
                                "charge": True,
                                "vehicleId": "kona",
                                "useMode": "Fast",
                                "setBy": "user",
                            },
                    }
                },
            },
        )

    async def test_user_set_schedule_stamps_user_over_echoed_set_by(self) -> None:
        # A user write is authoritative for every controllable it patches: an
        # echoed automation attribution must not survive the edit.
        coordinator, storage, _executor = await self._build_coordinator(
            config=_valid_appliances_config(),
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        schedule = await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    controllables=build_controllable_actions(
                        inverter=ScheduleAction(kind="normal", set_by="automation"),
                        appliances={
                            "garage-ev": {
                                "charge": True,
                                "vehicleId": "kona",
                                "useMode": "Fast",
                                "setBy": "automation",
                            }
                        },
                    ),
                )
            ],
            reference_time=REFERENCE_TIME,
            set_by="user",
        )

        expected_controllables = {
            "inverter": {"kind": "normal", "setBy": "user"},
            "garage-ev": {
                "charge": True,
                "vehicleId": "kona",
                "useMode": "Fast",
                "setBy": "user",
            },
        }
        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {CURRENT_SLOT_ID: expected_controllables},
            },
        )
        current_slot = next(
            slot for slot in schedule["slots"] if slot["id"] == CURRENT_SLOT_ID
        )
        self.assertEqual(current_slot["controllables"], expected_controllables)

    async def test_set_schedule_returns_the_post_write_document(self) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        schedule = await coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    action=ScheduleAction(kind=SCHEDULE_ACTION_STOP_CHARGING),
                )
            ],
            reference_time=REFERENCE_TIME,
            set_by="user",
        )

        self.assertEqual(
            schedule,
            await coordinator.get_schedule(reference_time=REFERENCE_TIME),
        )
        self.assertEqual(schedule["slotMinutes"], SCHEDULE_SLOT_MINUTES)
        self.assertEqual(schedule["slots"][0]["id"], CURRENT_SLOT_ID)
        self.assertEqual(
            schedule["slots"][0]["controllables"],
            {"inverter": {"kind": SCHEDULE_ACTION_STOP_CHARGING, "setBy": "user"}},
        )

    async def test_set_schedule_execution_returns_the_post_write_document(
        self,
    ) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
                },
            }
        )

        schedule = await coordinator.set_schedule_execution(
            enabled=False,
            reference_time=REFERENCE_TIME,
        )

        self.assertEqual(
            schedule,
            await coordinator.get_schedule(reference_time=REFERENCE_TIME),
        )
        self.assertFalse(schedule["executionEnabled"])
        self.assertEqual(schedule["slotMinutes"], SCHEDULE_SLOT_MINUTES)
        self.assertEqual(
            schedule["slots"][0]["controllables"],
            _domains_payload(SCHEDULE_ACTION_STOP_CHARGING),
        )

    async def test_get_schedule_includes_slot_minutes(self) -> None:
        coordinator, _storage, _executor = await self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        schedule = await coordinator.get_schedule(reference_time=REFERENCE_TIME)

        self.assertEqual(schedule["slotMinutes"], SCHEDULE_SLOT_MINUTES)


class OptimizerCustomConditionEvaluationTests(unittest.IsolatedAsyncioTestCase):
    """``ConditionEvaluator.evaluate`` — one result per ``custom`` entry.

    The HA condition machinery is stubbed at ``_build_optimizer_condition_checker``
    (called once per entry), so these cover the fan-out and the fold, not HA's
    own condition validation.
    """

    def _build_coordinator(self, optimizers: list[dict]) -> HelmanCoordinator:
        storage = FakeStorage(
            schedule_document={"executionEnabled": False, "slots": {}},
            config={"automation": {"system_optimizers": optimizers}},
        )
        coordinator = make_coordinator(_hass=FakeHass(), _storage=storage)
        return coordinator

    @staticmethod
    def _optimizer(*groups: dict) -> dict:
        return {
            "id": "export",
            "kind": "export_price",
            "conditions": list(groups),
        }

    @staticmethod
    def _custom(entity_id: str) -> dict:
        return {"condition": "state", "entity_id": entity_id, "state": "on"}

    def _stub_checkers(
        self, coordinator: HelmanCoordinator, outcome_by_entity: dict[str, object]
    ) -> list[tuple[tuple[str, int], int]]:
        """Give every entry its own checker, driven by ``outcome_by_entity``.

        ``None`` builds no checker (a build failure); an ``Exception`` instance
        is raised by ``async_check``; a bool is returned as-is. Returns the list
        of (key, entry_index) the builder was called with.
        """
        from homeassistant.helpers import condition as ha_condition

        built: list[tuple[tuple[str, int], int]] = []

        async def validate(_hass, config):
            return config

        async def build(_hass, validated, _logger, label):
            # The label names the entry: "optimizer:<id>#<group>[<entry>]".
            optimizer_id, _, rest = label.removeprefix("optimizer:").partition("#")
            group_index, _, entry_index = rest.rstrip("]").partition("[")
            built.append(((optimizer_id, int(group_index)), int(entry_index)))
            (entity_id,) = validated[0]["entity_id"]
            outcome = outcome_by_entity[entity_id]
            if outcome is None:
                raise ValueError("invalid condition")

            def _check():
                if isinstance(outcome, Exception):
                    raise outcome
                return outcome

            return Mock(async_check=_check, async_unload=Mock())

        self.enterContext(
            patch.object(ha_condition, "async_validate_condition_config", validate)
        )
        self.enterContext(patch.object(ha_condition, "async_conditions_from_config", build))
        return built

    async def test_each_custom_entry_gets_its_own_result(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 1.0,
                        "custom": [
                            self._custom("binary_sensor.a"),
                            self._custom("binary_sensor.b"),
                            self._custom("binary_sensor.c"),
                        ],
                    }
                )
            ]
        )
        built = self._stub_checkers(
            coordinator,
            {
                "binary_sensor.a": True,
                "binary_sensor.b": False,
                "binary_sensor.c": True,
            },
        )

        results = await coordinator.conditions.evaluate(read_automation_config(coordinator.config))

        group = results["export"][0]
        self.assertEqual(len(group.entries), 3)
        self.assertEqual(
            [(entry.met, entry.errored) for entry in group.entries],
            [(True, False), (False, False), (True, False)],
        )
        # One checker per entry, not one for the whole group.
        self.assertEqual(
            built,
            [(("export", 0), 0), (("export", 0), 1), (("export", 0), 2)],
        )
        # The aggregate is still the AND, and still what the optimizers read.
        self.assertFalse(group.met)
        self.assertFalse(group.errored)
        self.assertEqual(condition_met_map(results), {"export": (False,)})

    async def test_all_entries_true_makes_the_group_met(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 1.0,
                        "custom": [
                            self._custom("binary_sensor.a"),
                            self._custom("binary_sensor.b"),
                        ],
                    }
                )
            ]
        )
        self._stub_checkers(
            coordinator, {"binary_sensor.a": True, "binary_sensor.b": True}
        )

        results = await coordinator.conditions.evaluate(read_automation_config(coordinator.config))

        self.assertTrue(results["export"][0].met)
        self.assertFalse(results["export"][0].errored)
        self.assertEqual(condition_met_map(results), {"export": (True,)})

    async def test_a_raising_entry_is_errored_and_still_fails_the_group(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 1.0,
                        "custom": [
                            self._custom("binary_sensor.a"),
                            self._custom("binary_sensor.boom"),
                        ],
                    }
                )
            ]
        )
        self._stub_checkers(
            coordinator,
            {"binary_sensor.a": True, "binary_sensor.boom": RuntimeError("nope")},
        )

        results = await coordinator.conditions.evaluate(read_automation_config(coordinator.config))

        group = results["export"][0]
        self.assertEqual(
            [(entry.met, entry.errored) for entry in group.entries],
            [(True, False), (False, True)],
        )
        # Fail-closed for scheduling, but no longer indistinguishable from false.
        self.assertFalse(group.met)
        self.assertTrue(group.errored)
        self.assertEqual(condition_met_map(results), {"export": (False,)})

    async def test_an_unbuildable_entry_is_errored_too(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 1.0,
                        "custom": [self._custom("binary_sensor.bad")],
                    }
                )
            ]
        )
        self._stub_checkers(coordinator, {"binary_sensor.bad": None})

        results = await coordinator.conditions.evaluate(read_automation_config(coordinator.config))

        group = results["export"][0]
        self.assertEqual(
            [(entry.met, entry.errored) for entry in group.entries], [(False, True)]
        )
        self.assertFalse(group.met)
        self.assertTrue(group.errored)

    async def test_a_group_without_custom_conditions_is_met_with_no_entries(
        self,
    ) -> None:
        coordinator = self._build_coordinator(
            [self._optimizer({"when_price_below": 1.0})]
        )
        built = self._stub_checkers(coordinator, {})

        results = await coordinator.conditions.evaluate(read_automation_config(coordinator.config))

        group = results["export"][0]
        self.assertTrue(group.met)
        self.assertFalse(group.errored)
        self.assertEqual(group.entries, ())
        # A group with no custom conditions must not build a checker.
        self.assertEqual(built, [])
        self.assertEqual(condition_met_map(results), {"export": (True,)})

    async def test_group_order_and_index_are_preserved(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 0.0,
                        "custom": [self._custom("binary_sensor.a")],
                    },
                    {
                        "when_price_below": 1.0,
                        "custom": [self._custom("binary_sensor.b")],
                    },
                )
            ]
        )
        self._stub_checkers(
            coordinator, {"binary_sensor.a": False, "binary_sensor.b": True}
        )

        results = await coordinator.conditions.evaluate(read_automation_config(coordinator.config))

        self.assertEqual([group.index for group in results["export"]], [0, 1])
        self.assertEqual(condition_met_map(results), {"export": (False, True)})

    async def test_results_reach_compute_inputs_alongside_the_aggregate(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 1.0,
                        "custom": [
                            self._custom("binary_sensor.a"),
                            self._custom("binary_sensor.b"),
                        ],
                    }
                )
            ]
        )
        self._stub_checkers(
            coordinator, {"binary_sensor.a": True, "binary_sensor.b": False}
        )

        compute_inputs = await coordinator.gather_compute_inputs(
            started_at=REFERENCE_TIME, include_condition_flags=True
        )

        # The aggregate map is unchanged in shape and semantics...
        self.assertEqual(
            compute_inputs.condition_met_by_optimizer_id, {"export": (False,)}
        )
        # ...with the per-entry detail carried alongside it.
        detail = compute_inputs.custom_condition_results_by_optimizer_id["export"]
        self.assertEqual(
            [(entry.met, entry.errored) for entry in detail[0].entries],
            [(True, False), (False, False)],
        )

    async def test_forecast_paths_still_skip_condition_evaluation(self) -> None:
        coordinator = self._build_coordinator(
            [
                self._optimizer(
                    {
                        "when_price_below": 1.0,
                        "custom": [self._custom("binary_sensor.a")],
                    }
                )
            ]
        )
        self._stub_checkers(coordinator, {"binary_sensor.a": True})

        compute_inputs = await coordinator.gather_compute_inputs(
            started_at=REFERENCE_TIME
        )

        self.assertEqual(compute_inputs.condition_met_by_optimizer_id, {})
        self.assertEqual(compute_inputs.custom_condition_results_by_optimizer_id, {})

class ScheduleExecutionStartupTests(unittest.IsolatedAsyncioTestCase):
    """Setup registers execution; hardware runs only once HA has started."""

    async def _set_up(self, hass: FakeHass) -> FakeExecutor:
        """Set a coordinator up on ``hass``; returns its executor."""
        storage = FakeStorage(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {},
            }
        )
        executor = FakeExecutor()
        await self.enterAsyncContext(
            running_coordinator(_hass=hass, _storage=storage, executor=executor)
        )
        return executor

    @staticmethod
    def _execution(executor: FakeExecutor) -> list[str]:
        return [event for event in executor.events if event != "get_execution_status"]

    async def test_cold_start_defers_execution_until_home_assistant_started(
        self,
    ) -> None:
        from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
        from homeassistant.core import CoreState

        hass = FakeHass()
        hass.state = CoreState.starting
        executor = await self._set_up(hass)

        self.assertEqual(self._execution(executor), [])

        hass.state = CoreState.running
        hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        await asyncio.sleep(0)

        self.assertEqual(
            self._execution(executor), ["start", "request_reconcile:startup"]
        )

    async def test_reload_in_running_home_assistant_starts_at_once(self) -> None:
        executor = await self._set_up(FakeHass())
        await asyncio.sleep(0)

        self.assertEqual(
            self._execution(executor), ["start", "request_reconcile:startup"]
        )


class ScheduleExecutionResponsivenessTests(unittest.IsolatedAsyncioTestCase):
    """A stalled EV command must not block reads, saves or the toggle.

    Uses the real executor and actuator; only the service call is parked.
    """

    async def asyncSetUp(self) -> None:
        self.storage = FakeStorage(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: {
                        "garage-ev": {
                            "charge": True,
                            "vehicleId": "kona",
                            "useMode": "Fast",
                        },
                    },
                },
            }
        )
        self.hass = FakeHass(
            {
                "switch.ev_nabijeni": FakeState("off"),
                "select.solax_ev_charger_charger_use_mode": FakeState(
                    "Fast", attributes={"options": ["Fast", "ECO"]}
                ),
            }
        )
        self.storage.config = _valid_appliances_config()
        self.enterContext(frozen_now(REFERENCE_TIME))
        self.enterContext(
            patch.object(
                schedule_executor_module,
                "async_track_time_interval",
                return_value=lambda: None,
            )
        )
        # The EV command the startup reconcile sends stalls.
        self.hass.services.release = asyncio.Event()
        self.coordinator = await self.enterAsyncContext(
            running_coordinator(_hass=self.hass, _storage=self.storage)
        )
        self.executor = self.coordinator.schedule.executor

    async def test_reads_saves_and_disable_complete_while_ev_command_stalls(
        self,
    ) -> None:
        await asyncio.wait_for(self.hass.services.entered.wait(), timeout=1)

        async with asyncio.timeout(1):
            schedule = await self.coordinator.get_schedule(
                reference_time=REFERENCE_TIME
            )
            await self.coordinator.schedule.read(REFERENCE_TIME)
            await self.coordinator.set_schedule(
                slots=[
                    ScheduleSlot(
                        id=CURRENT_SLOT_ID,
                        controllables={
                            "garage-ev": {
                                "charge": True,
                                "vehicleId": "kona",
                                "useMode": "ECO",
                                "ecoGear": "6A",
                            },
                        },
                    )
                ],
                reference_time=REFERENCE_TIME,
            )
            enabled = await self.coordinator.set_schedule_execution(
                enabled=False, reference_time=REFERENCE_TIME
            )

        self.assertTrue(schedule["executionEnabled"])
        self.assertFalse(enabled["executionEnabled"])
        self.assertFalse(self.storage.schedule_document["executionEnabled"])
        self.hass.services.release.set()
        # Joins the single follow-up the save merged into.
        await asyncio.wait_for(
            self.executor.async_reconcile_and_wait(reason="test"), timeout=1
        )

        # Only the command already in flight reached hardware; the follow-up
        # read the persisted disable and wrote nothing (no use-mode select).
        self.assertEqual(
            [call[:2] for call in self.hass.services.calls],
            [("switch", "turn_on")],
        )



class EvHoldExecutionTests(unittest.IsolatedAsyncioTestCase):
    """#753 end to end: charger power -> watcher -> re-plan -> executor.

    The real watcher, trigger coordinator, runner, hold optimizer, schedule
    store and executor; only the forecast is left out (an empty input bundle
    and a snapshot built straight from the run's live inputs).
    """

    MODE = "input_select.fv_mode"
    POWER = "sensor.ev_power"

    async def asyncSetUp(self) -> None:
        from datetime import timedelta

        import homeassistant.util.dt as dt_util

        from custom_components.helman.automation import ev_hold_watcher
        from custom_components.helman.automation.input_bundle import AutomationInputBundle
        from custom_components.helman.automation.snapshot import (
            OptimizationContext,
            OptimizationSnapshot,
        )
        from custom_components.helman.battery_state import BatteryForecastSettings
        from _fakes import _inverter_controllable

        self.timedelta = timedelta
        self.clock = REFERENCE_TIME
        charger = _valid_appliances_config()["devices"]["consumers"][0]
        charger["consumption"] = {"power_entity_id": self.POWER}
        config = {
            "energy_nodes": {"inverter": _inverter_controllable()},
            "devices": {"consumers": [charger]},
            "automation": {
                "enabled": True,
                "system_optimizers": [
                    {
                        "id": "ev-hold",
                        "kind": "battery_hold_while_ev_charging",
                        "params": {
                            "ev_chargers": [{"controllable_id": "garage-ev"}],
                            "sensor_grace_seconds": 60,
                        },
                        "conditions": [{}],
                    }
                ],
            },
        }
        self.storage = FakeStorage(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {},
            },
            config=config,
        )
        self.hass = FakeHass(
            {
                self.MODE: FakeState(
                    "Normal",
                    attributes={
                        "options": list(
                            _inverter_controllable()["controls"]["mode"]["options"].values()
                        )
                    },
                ),
                self.POWER: FakeState("0", attributes={"unit_of_measurement": "W"}),
                "switch.ev_nabijeni": FakeState("off"),
                "select.solax_ev_charger_charger_use_mode": FakeState(
                    "Fast", attributes={"options": ["Fast", "ECO"]}
                ),
            }
        )
        record_call = self.hass.services.async_call

        async def async_call(domain, service, data, **kwargs):
            # The mode select follows the option it was set to, as a real one does.
            await record_call(domain, service, data, **kwargs)
            if service == "select_option":
                self.hass.states._states[data["entity_id"]].state = data["option"]

        self.hass.services.async_call = async_call
        self.forecast_bundle = AutomationInputBundle(
            original_house_forecast={},
            solar_forecast={},
            grid_price_forecast={},
            when_active_hourly_energy_kwh_by_appliance_id={},
        )

        def build_snapshot(
            *, config, control_config, appliances_registry, schedule_document,
            input_bundle, reference_time, compute_inputs, day_contexts=None,
        ):
            return OptimizationSnapshot(
                schedule=schedule_document,
                adjusted_house_forecast={"status": "available", "series": []},
                battery_forecast={"status": "available", "series": []},
                grid_forecast={"status": "available", "series": []},
                context=OptimizationContext(
                    now=reference_time,
                    inputs=input_bundle,
                    live=compute_inputs,
                    battery=BatteryForecastSettings(1.0, 1.0, None, None),
                    appliance_registry=appliances_registry,
                    day_contexts=day_contexts or {},
                ),
            )

        self.watched = []
        self.patches = [
            patch.object(dt_util, "now", lambda time_zone=None: self.clock),
            patch.object(coordinator_module, "build_automation_snapshot", build_snapshot),
            patch(
                "homeassistant.helpers.entity_registry.async_get",
                return_value=types.SimpleNamespace(
                    async_get_entity_id=lambda domain, platform, unique_id: None
                ),
            ),
        ]
        for active in self.patches:
            active.start()
        with (
            patch.object(
                ev_hold_watcher,
                "async_track_state_change_event",
                side_effect=lambda hass, entity_ids, action: (
                    self.watched.append(action) or (lambda: None)
                ),
            ),
            patch.object(
                schedule_executor_module,
                "async_track_time_interval",
                return_value=lambda: None,
            ),
            # Re-plans run at once rather than after the debounce.
            patch.object(
                coordinator_module,
                "AutomationTriggerCoordinator",
                functools.partial(AutomationTriggerCoordinator, debounce_seconds=0),
            ),
        ):
            self.coordinator = await self.enterAsyncContext(
                running_coordinator(_hass=self.hass, _storage=self.storage)
            )
        self.executor = self.coordinator.schedule.executor
        self.enterContext(
            patch.object(
                self.coordinator.forecast,
                "get_automation_input_bundle",
                return_value=self.forecast_bundle,
            )
        )

    async def asyncTearDown(self) -> None:
        for active in self.patches:
            active.stop()

    async def _settle(self) -> None:
        for _ in range(20):
            await asyncio.sleep(0.01)

    async def _power(self, watts: str, *, after_seconds: int = 0) -> None:
        """The charger's power reading changes, and everything it sets off runs."""
        self.clock = self.clock + self.timedelta(seconds=after_seconds)
        state = FakeState(watts, attributes={"unit_of_measurement": "W"})
        state.last_updated = self.clock
        self.hass.states._states[self.POWER] = state
        self.watched[0](types.SimpleNamespace(data={"entity_id": self.POWER, "new_state": state}))
        await self._settle()

    async def _tick(self, *, after_seconds: int) -> None:
        self.clock = self.clock + self.timedelta(seconds=after_seconds)
        await self.executor.async_reconcile_and_wait(reason="tick")
        await self._settle()

    def _inverter_options(self) -> list[str]:
        return [
            data["option"]
            for domain, _service, data, _blocking in self.hass.services.calls
            if domain == "input_select" and data["entity_id"] == self.MODE
        ]

    async def _start(self) -> None:
        await self.coordinator.run_automation(reason="startup")
        await self._tick(after_seconds=0)

    async def test_a_scheduled_night_charge_holds_while_drawing_and_then_releases(
        self,
    ) -> None:
        await self.coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=CURRENT_SLOT_ID,
                    controllables={
                        "garage-ev": {"charge": True, "vehicleId": "kona", "useMode": "Fast"}
                    },
                )
            ],
            reference_time=REFERENCE_TIME,
        )
        await self._start()
        # Scheduled, but not drawing yet: the battery is not held.
        self.assertNotIn("Stop discharging", self._inverter_options())

        await self._power("7000", after_seconds=10)
        self.assertEqual(self._inverter_options()[-1], "Stop discharging")

        await self._power("0", after_seconds=30)
        await self._tick(after_seconds=30)
        self.assertEqual(self._inverter_options()[-1], "Stop discharging")
        await self._tick(after_seconds=31)
        self.assertEqual(self._inverter_options()[-1], "Normal")

    async def test_a_manual_unscheduled_charge_holds_and_releases(self) -> None:
        await self._start()

        await self._power("7400", after_seconds=10)
        self.assertEqual(self._inverter_options()[-1], "Stop discharging")
        self.assertEqual(
            self.storage.schedule_document["slots"][CURRENT_SLOT_ID]["inverter"]["kind"],
            "stop_discharging",
        )

        await self._power("unavailable", after_seconds=60)
        await self._tick(after_seconds=61)
        self.assertEqual(self._inverter_options()[-1], "Normal")
        self.assertNotIn(
            "inverter", self.storage.schedule_document["slots"].get(CURRENT_SLOT_ID, {})
        )


CURRENT = "2026-03-20T11:00:00+01:00"
NEXT = "2026-03-20T11:15:00+01:00"
USER_CHARGE = {"charge": True, "vehicleId": "kona", "useMode": "Fast"}
#: The panels throttled by a blocked export: some sun, no surplus to measure.
THROTTLED = {SOLAR: "500", HOUSE: "500"}


def _in_fake_time(test):
    """Run an async test on a loop whose clock jumps instead of waiting."""

    @functools.wraps(test)
    def run(self):
        run_in_fake_time(test(self))

    return run


class EvSolarExecutionTests(unittest.TestCase):
    """#917 end to end: sensors -> watcher -> re-plan -> executor -> charger."""

    # -- slots -------------------------------------------------------------------

    @_in_fake_time
    async def test_a_charge_goes_on_over_a_slot_boundary(self) -> None:
        for first in ("tick", "plan"):
            with self.subTest(first=first):
                # Ticks at 10 and 40 seconds past the minute.
                async with solar_execution(start=START + timedelta(minutes=10, seconds=10)) as run:
                    await run.start_charging()
                    await run.wait_until("11:15:02" if first == "plan" else "11:15:12")
                    await run.plan()
                    await run.wait(120)
                    self.assertEqual(run.charger_calls, [])
                    self.assertTrue(run.is_charging)
                    self.assertIn("garage-ev", run.slot(NEXT))

    @_in_fake_time
    async def test_a_trial_goes_on_over_a_slot_boundary_to_its_three_minutes(self) -> None:
        for first in ("tick", "plan"):
            with self.subTest(first=first):
                async with solar_execution(
                    start=START + timedelta(minutes=13, seconds=10), states=THROTTLED
                ) as run:
                    for slot_id in (CURRENT, NEXT):
                        await run.set_slot(slot_id, inverter={"kind": "stop_export"})
                    self.assertEqual(run.charger_calls, ["on", "ECO", "6A"])
                    run.forget_calls()
                    await run.wait_until("11:15:02" if first == "plan" else "11:15:12")
                    await run.plan()
                    await run.wait_until("11:16:05")
                    self.assertEqual(run.charger_calls, [])
                    await run.wait(60)
                    self.assertEqual(run.charger_calls, ["off"])

    @_in_fake_time
    async def test_a_charge_started_just_before_the_boundary_needs_no_new_plan(self) -> None:
        async with solar_execution(start=START + timedelta(minutes=12, seconds=50)) as run:
            await run.start_charging()
            run.planning_fails = True
            await run.wait_until("11:29:00")
            self.assertEqual(run.charger_calls, [])
            # Without a newer plan the permit ends with the next slot.
            await run.wait(120)
            self.assertEqual(run.charger_calls, ["off"])

    @_in_fake_time
    async def test_a_planned_slot_without_a_permit_never_starts(self) -> None:
        async with solar_execution(
            states={SOLAR: "0"}, schedule=solar_schedule(CURRENT, NEXT)
        ) as run:
            await run.wait(20 * 60)
            self.assertIn("garage-ev", run.slot(NEXT))
            self.assertEqual(run.charger_calls, [])

    # -- while the inverter call blocks ----------------------------------------------

    @_in_fake_time
    async def test_a_permit_lost_behind_the_inverter_never_switches_on(self) -> None:
        async with solar_execution() as run:
            await run.start_behind_the_inverter()
            await run.set(SOLAR, 50)
            await run.release_inverter()
            await run.wait(60)
            self.assertEqual(run.charger_calls, [])

    @_in_fake_time
    async def test_a_manual_start_behind_the_inverter_is_left_alone(self) -> None:
        for mode in ("Fast", "ECO"):
            with self.subTest(mode=mode):
                async with solar_execution(states={USE_MODE: mode, ECO_GEAR: "6A"}) as run:
                    await run.start_behind_the_inverter()
                    await run.set(CHARGE_SWITCH, "on")
                    await run.release_inverter()
                    await run.wait(60)
                    # Not ours, so losing the sun means nothing to it.
                    await run.set(SOLAR, 50)
                    await run.wait(60)
                    self.assertEqual(run.charger_calls, [])

    @_in_fake_time
    async def test_a_slot_the_user_replaced_behind_the_inverter_is_the_users(self) -> None:
        async with solar_execution() as run:
            await run.start_behind_the_inverter()
            await run.set_slot(CURRENT, **{"garage-ev": USER_CHARGE})
            self.assertEqual(run.charger_calls, [])
            await run.release_inverter()
            await run.set(SOLAR, 50)
            await run.wait(60)
            self.assertEqual(run.charger_calls, ["on"])

    @_in_fake_time
    async def test_a_running_charge_losing_its_permit_behind_the_inverter_stops(self) -> None:
        async with solar_execution(start=START + timedelta(minutes=10, seconds=10)) as run:
            await run.start_charging()
            await run.set_slot(NEXT, inverter={"kind": "stop_charging"})
            await run.wait_until("11:15:05")
            run.block_inverter()
            await run.wait(10)
            self.assertTrue(run.inverter_is_blocked)
            await run.set(SOLAR, 50)
            self.assertEqual(run.charger_calls, [])
            await run.release_inverter()
            self.assertEqual(run.charger_calls, ["off"])

    # -- a stop waits for nothing ----------------------------------------------------

    @_in_fake_time
    async def test_a_running_plan_holds_up_neither_reconcile_nor_stop_nor_restore(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            async with run.coordinator.schedule.locked(START):
                await asyncio.wait_for(
                    run.coordinator.schedule.executor.async_reconcile_and_wait(reason="test"), 5
                )
                await run.set(SOLAR, 50)
                self.assertEqual(run.charger_calls, ["off"])
                await asyncio.wait_for(run.restore(), 5)

    @_in_fake_time
    async def test_what_stops_a_charge_without_a_plan(self) -> None:
        async def low_sun(run) -> None:
            await run.set(SOLAR, 50)

        async def low_sun_without_a_battery_level(run) -> None:
            await run.set(BATTERY_SOC, "unavailable")
            await run.set(SOLAR, 50)

        async def sensor_grace_runs_out(run) -> None:
            await run.set(HOUSE, "unavailable")
            await run.wait(50)
            self.assertEqual(run.charger_calls, [])
            await run.wait(40)

        async def custom_condition(run) -> None:
            self.enterContext(
                patch.object(
                    run.coordinator.conditions,
                    "evaluate",
                    AsyncMock(
                        return_value={
                            "ev-solar": (CustomConditionGroupResult(index=0, met=False),)
                        }
                    ),
                )
            )
            await run.wait(60)

        for lose_permit in (
            low_sun,
            low_sun_without_a_battery_level,
            sensor_grace_runs_out,
            custom_condition,
        ):
            with self.subTest(lose_permit.__name__):
                async with solar_execution() as run:
                    await run.start_charging()
                    run.planning_fails = True
                    await lose_permit(run)
                    self.assertEqual(run.charger_calls, ["off"])

    @_in_fake_time
    async def test_a_failed_stop_is_sent_until_it_succeeds(self) -> None:
        for suspended in (False, True):
            with self.subTest(suspended=suspended):
                async with solar_execution() as run:
                    await run.start_charging()
                    if suspended:
                        await run.set(CHARGE_SWITCH, "off")
                    run.fail_stops(2)
                    await run.set(SOLAR, 50)
                    # Also after the sun is back.
                    await run.set(SOLAR, 4000)
                    await run.wait(90)
                    self.assertEqual(run.charger_calls[:3], ["off"] * 3)
                    self.assertNotIn("off", run.charger_calls[3:])

    @_in_fake_time
    async def test_a_stop_is_over_only_once_the_charger_reads_off(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            # The charger takes five seconds, and the sun is back before.
            run.devices.delays[CHARGE_SWITCH] = [5]
            await run.set(SOLAR, 50)
            await run.set(SOLAR, 4000)
            self.assertTrue(run.is_charging)
            await run.wait(60)
            # The late off is Helman's own stop, no reason to ban the slot.
            self.assertEqual(run.charger_calls, ["off", "on"])
            self.assertTrue(run.is_charging)

    @_in_fake_time
    async def test_a_stop_sent_to_an_unavailable_charger_is_sent_again(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.set(CHARGE_SWITCH, "unavailable")
            await run.set(SOLAR, 50)
            self.assertIn("off", run.charger_calls)
            # It charged on all the time.
            await run.set(CHARGE_SWITCH, "on")
            await run.wait(60)
            self.assertFalse(run.is_charging)
            self.assertEqual(set(run.charger_calls), {"off"})

    # -- whose charge it is ------------------------------------------------------------

    @_in_fake_time
    async def test_the_users_scheduled_charge_is_never_withdrawn(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.set_slot(CURRENT, **{"garage-ev": USER_CHARGE})
            self.assertEqual(run.charger_calls, ["Fast"])
            await run.set(SOLAR, 0)
            await run.wait(5 * 60)
            self.assertEqual(run.charger_calls, ["Fast"])

    @_in_fake_time
    async def test_nothing_is_switched_while_execution_is_off(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.coordinator.set_schedule_execution(enabled=False)
            await run.set(SOLAR, 0)
            await run.wait(120)
            self.assertEqual(run.charger_calls, [])

    @_in_fake_time
    async def test_a_charge_started_by_hand_is_left_alone(self) -> None:
        async def permitted_and_waiting_for_a_plan(run) -> None:
            run.planning_fails = True
            await run.wait(125)
            await run.set(CHARGE_SWITCH, "on")
            run.planning_fails = False

        async def without_sun(run) -> None:
            await run.set(SOLAR, 0)
            await run.set(CHARGE_SWITCH, "on")

        for start in (permitted_and_waiting_for_a_plan, without_sun):
            with self.subTest(start.__name__):
                async with solar_execution() as run:
                    await run.plan()
                    await start(run)
                    await run.plan()
                    await run.set(SOLAR, 0)
                    await run.wait(40 * 60)
                    await run.restore()
                    self.assertEqual(run.charger_calls, [])

    @_in_fake_time
    async def test_a_charge_started_by_hand_runs_through_past_planned_slots(self) -> None:
        async with solar_execution(
            states={SOLAR: "0"}, schedule=solar_schedule(CURRENT, NEXT)
        ) as run:
            await run.wait(60)
            await run.set(CHARGE_SWITCH, "on")
            await run.wait(40 * 60)
            self.assertEqual(run.charger_calls, [])

    @_in_fake_time
    async def test_restore_leaves_a_charge_started_by_hand_in_a_planned_slot(self) -> None:
        async with solar_execution(
            states={SOLAR: "0"}, schedule=solar_schedule(CURRENT)
        ) as run:
            await run.wait(60)
            await run.set(CHARGE_SWITCH, "on")
            await run.restore()
            self.assertEqual(run.charger_calls, [])

    # -- off without a stop from Helman ---------------------------------------------------

    @_in_fake_time
    async def test_one_stopped_by_hand_stays_off_to_the_end_of_the_slot(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.set(CHARGE_SWITCH, "off")
            await run.set(SOLAR, 50)
            await run.set(SOLAR, 4000)
            await run.wait_until("11:14:59")
            self.assertNotIn("on", run.charger_calls)
            await run.wait_until("11:16:00")
            self.assertEqual(run.charger_calls[-1], "on")

    @_in_fake_time
    async def test_a_suspended_charge_that_comes_back_goes_on(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.set(CHARGE_SWITCH, "off")
            await run.wait(60)
            self.assertNotIn("garage-ev", run.slot(CURRENT))
            await run.set(CHARGE_SWITCH, "on")
            await run.wait(60)
            self.assertEqual(run.charger_calls, [])
            self.assertIn("garage-ev", run.slot(CURRENT))
            # And it is still ours to stop.
            await run.set(SOLAR, 50)
            self.assertEqual(run.charger_calls, ["off"])

    @_in_fake_time
    async def test_a_suspended_charge_that_lost_its_permit_is_stopped(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.set(CHARGE_SWITCH, "off")
            await run.set(SOLAR, 50)
            self.assertEqual(run.charger_calls, ["off"])

    @_in_fake_time
    async def test_the_users_slot_during_a_suspension(self) -> None:
        for action, calls in (({"charge": False}, ["off"]), (USER_CHARGE, ["on", "Fast"])):
            with self.subTest(action=action):
                async with solar_execution() as run:
                    await run.start_charging()
                    await run.set(CHARGE_SWITCH, "off")
                    await run.set_slot(CURRENT, **{"garage-ev": action})
                    await run.set(SOLAR, 0)
                    await run.wait(120)
                    self.assertEqual(run.charger_calls, calls)

    @_in_fake_time
    async def test_restore_stops_an_owned_charge_whose_slot_holds_nothing(self) -> None:
        async with solar_execution() as run:
            await run.start_charging()
            await run.set(CHARGE_SWITCH, "off")
            self.assertNotIn("garage-ev", run.slot(CURRENT))
            run.fail_stops(1)
            with self.assertRaises(ScheduleError):
                await run.restore()
            # Still ours, so the stop is sent again.
            await run.wait(60)
            self.assertEqual(run.charger_calls, ["off", "off"])

    # -- a start that does not take ----------------------------------------------------

    @_in_fake_time
    async def test_a_failed_start_ends_off_and_waits_the_pause(self) -> None:
        def refused(run) -> None:
            run.devices.drops[CHARGE_SWITCH] = 1

        def timed_out(run) -> None:
            run.devices.hangs[CHARGE_SWITCH] = 1

        def mode_not_selected(run) -> None:
            run.devices.on_call[USE_MODE] = fail

        for name, fail_start, calls in (
            ("refused", refused, ["on", "off"]),
            ("timed out", timed_out, ["on", "off"]),
            ("mode", mode_not_selected, ["on", "ECO", "off"]),
        ):
            with self.subTest(name):
                async with solar_execution() as run:
                    fail_start(run)
                    await run.plan()
                    await run.wait_until("11:16:00")
                    self.assertEqual(run.charger_calls, calls)
                    self.assertFalse(run.is_charging)
                    run.devices.on_call.clear()
                    await run.wait_until("11:19:00")
                    self.assertEqual(run.charger_calls, [*calls, "on", "ECO", "6A"])

    @_in_fake_time
    async def test_a_users_running_charge_taken_over_without_its_mode_is_stopped(self) -> None:
        async with solar_execution(start=START + timedelta(minutes=10, seconds=10)) as run:
            await run.set_slot(CURRENT, **{"garage-ev": USER_CHARGE})
            self.assertTrue(run.is_charging)
            run.forget_calls()
            run.devices.on_call[USE_MODE] = fail
            # Planned before the tick that would end the user's slot.
            await run.wait_until("11:15:02")
            await run.plan()
            await run.wait_until("11:29:00")
            self.assertEqual(run.charger_calls, ["ECO", "off"])
            self.assertFalse(run.is_charging)

    @_in_fake_time
    async def test_a_mode_that_cannot_be_selected_leaves_the_charger_alone(self) -> None:
        def unavailable(run) -> None:
            run.devices.tracker.change(USE_MODE, "unavailable")

        def without_the_option(run) -> None:
            run.hass.states.get(USE_MODE).attributes["options"] = ["Other"]

        for break_mode in (unavailable, without_the_option):
            for whose in ("solar", "user"):
                with self.subTest(break_mode.__name__, whose=whose):
                    async with solar_execution() as run:
                        break_mode(run)
                        if whose == "user":
                            await run.set_slot(CURRENT, **{"garage-ev": USER_CHARGE})
                        await run.plan()
                        await run.wait(5 * 60)
                        self.assertIn("garage-ev", run.slot(CURRENT))
                        self.assertEqual(run.charger_calls, [])

    @_in_fake_time
    async def test_a_users_charge_whose_mode_fails_does_not_stay_on(self) -> None:
        async with solar_execution(states={SOLAR: "0"}) as run:
            run.devices.on_call[USE_MODE] = fail
            await run.set_slot(
                CURRENT, **{"garage-ev": {**USER_CHARGE, "useMode": "ECO", "ecoGear": "6A"}}
            )
            await run.wait(5)
            self.assertEqual(run.charger_calls[:3], ["on", "ECO", "off"])
            self.assertFalse(run.is_charging)

    @_in_fake_time
    async def test_a_failed_enable_leaves_no_solar_charge_running(self) -> None:
        schedule = solar_schedule(CURRENT, execution_enabled=False)
        schedule["slots"][CURRENT]["inverter"] = {"kind": "stop_charging", "setBy": "user"}
        async with solar_execution(schedule=schedule) as run:
            await run.wait(150)
            await run.plan()

            async def plan_and_fail() -> None:
                # The permit is not there yet, however the plan and the sun look.
                run.fail_inverter()
                await run.wait(1)
                await run.plan()
                fail()

            run.devices.on_call[INVERTER_MODE] = plan_and_fail
            with self.assertRaises(ScheduleError):
                await run.coordinator.set_schedule_execution(enabled=True)
            await run.wait(60)
            self.assertEqual(run.charger_calls, [])

            run.devices.on_call.clear()
            await run.coordinator.set_schedule_execution(enabled=True)
            await run.wait(30)
            self.assertEqual(run.charger_calls, ["on", "ECO", "6A"])

    # -- restart ---------------------------------------------------------------------

    @_in_fake_time
    async def test_a_charge_goes_on_after_a_restart_and_can_still_stop(self) -> None:
        for plan_first in (False, True):
            with self.subTest(plan_first=plan_first):
                # Helman's own switch is created after setup; the sensors come later still.
                async with solar_execution(
                    states={USE_MODE: "ECO", ECO_GEAR: "6A", BATTERY_SOC: "unavailable"},
                    missing=(CHARGE_SWITCH,),
                    schedule=solar_schedule(CURRENT, NEXT),
                ) as run:
                    if plan_first:
                        await run.plan()
                        self.assertNotIn("garage-ev", run.slot(CURRENT))
                    await run.set(CHARGE_SWITCH, "on")
                    await run.wait(45)
                    await run.set(BATTERY_SOC, 100)
                    await run.wait(60)
                    await run.plan()
                    await run.wait(60)
                    self.assertEqual(run.charger_calls, [])
                    self.assertIn("garage-ev", run.slot(CURRENT))
                    await run.set(SOLAR, 50)
                    self.assertEqual(run.charger_calls, ["off"])

    @_in_fake_time
    async def test_moving_the_optimizer_to_another_charger_stops_the_old_ones_charge(
        self,
    ) -> None:
        old_switch = "switch.old_charger"
        config = ev_solar_config()
        old = deepcopy(config["devices"]["consumers"][0])
        old["id"] = "old-ev"
        old["controls"]["charge"]["entity_id"] = old_switch
        old["consumption"] = {}
        config["devices"]["consumers"].append(old)
        schedule = solar_schedule(CURRENT)
        schedule["slots"][CURRENT]["old-ev"] = schedule["slots"][CURRENT].pop("garage-ev")
        async with solar_execution(
            config=config, states={old_switch: "on"}, schedule=schedule
        ) as run:
            run.fail_stops(4, switch=old_switch)
            await run.plan()
            await run.wait(180)
            # The sun permits the new charger's charge, which is no reason to
            # give up on the old one's stop.
            self.assertTrue(run.is_charging)
            self.assertEqual(run.hass.states.get(old_switch).state, "off")

    @_in_fake_time
    async def test_disabling_the_optimizer_during_a_charge_switches_it_off(self) -> None:
        run_mode = "sensor.solax_ev_charger_run_mode"
        command = "select.solax_ev_charger_control_command"
        config = ev_solar_config()
        config["automation"]["appliance_optimizers"][0]["enabled"] = False
        custom = config["devices"]["consumers"][0]
        config["devices"]["consumers"][0] = charger(
            schedulable=True, limits=custom["limits"], vehicles=custom["vehicles"]
        )
        entry = charger_entry()
        # Its meters are read from the recorder, which is not there.
        rows = [row for row in charger_rows() if not row.entity_id.endswith("_total")]
        with registry(rows, {CHARGER_DEVICE_ID: [entry.entry_id]}):
            # The save reloads the integration.
            async with solar_execution(
                config=config,
                entries=(entry,),
                states={run_mode: "Charging", command: "Start Charging"},
                schedule=solar_schedule(CURRENT),
            ) as run:

                def commands() -> list[str]:
                    return [
                        data["option"]
                        for _domain, _service, data, _blocking in run.devices.calls
                        if data["entity_id"] == command
                    ]

                run.devices.on_call[command] = lambda: asyncio.get_running_loop().call_later(
                    5, run.devices.tracker.change, run_mode, "Preparing"
                )
                await run.wait(45)
                self.assertEqual(run.devices.calls, [])

                # Helman's own switch comes after setup, from its platform.
                await run.add_charging_switch()
                await run.wait(90)
                self.assertEqual(commands(), ["Stop Charging"])
                self.assertEqual(run.hass.states.get(run_mode).state, "Preparing")


class SolaxProfileScheduleExecutionTests(unittest.IsolatedAsyncioTestCase):
    """With the SolaX inverter profile, the executor drives Helman's own select.

    The profile fills ``controls.mode`` at load; the executor reads it like any
    hand-configured mode entity.
    """

    async def test_executor_selects_the_action_on_the_helman_mode_select(self) -> None:
        self.enterContext(frozen_now(REFERENCE_TIME))
        kinds = [
            "normal",
            "stop_charging",
            "stop_discharging",
            "charge_to_target_soc",
            "discharge_to_target_soc",
            "stop_export",
        ]
        storage = FakeStorage(
            schedule_document={
                "executionEnabled": True,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(SCHEDULE_ACTION_STOP_CHARGING)
                },
            },
            config={
                "energy_nodes": {
                    "inverter": {
                        "profile": {"id": "solax_inverter", "entry_id": "solax"},
                    }
                },
            },
        )
        hass = FakeHass(
            {
                "select.helman_inverter_mode": FakeState(
                    "normal", attributes={"options": kinds}
                )
            }
        )
        hass.config_entries = types.SimpleNamespace(
            async_get_entry=lambda entry_id: types.SimpleNamespace(
                entry_id=entry_id,
                domain="solax_modbus",
                title="SolaX",
                data={},
                options={},
                disabled_by=None,
                source="user",
            )
        )
        with (
            patch(
                "homeassistant.helpers.entity_registry.async_get",
                return_value=types.SimpleNamespace(
                    async_get_entity_id=lambda domain, platform, unique_id: None
                ),
            ),
            patch(
                "homeassistant.helpers.entity_registry.async_entries_for_config_entry",
                return_value=[],
            ),
        ):
            coordinator = make_coordinator(_hass=hass, _storage=storage)

        control = read_schedule_control_config(coordinator.config)
        self.assertEqual(control.mode_entity_id, "select.helman_inverter_mode")
        self.assertEqual(control.stop_charging_option, "stop_charging")
        self.assertEqual(control.stop_export_option, "stop_export")

        executor = coordinator.schedule.executor
        with patch.object(
            schedule_executor_module,
            "async_track_time_interval",
            return_value=lambda: None,
        ):
            await executor.async_start()
            try:
                await asyncio.wait_for(
                    executor.async_reconcile_and_wait(reason="test"), timeout=1
                )
            finally:
                await executor.async_unload()

        self.assertEqual(
            hass.services.calls,
            [
                (
                    "select",
                    "select_option",
                    {"entity_id": "select.helman_inverter_mode", "option": "stop_charging"},
                    True,
                )
            ],
        )


if __name__ == "__main__":
    unittest.main()
