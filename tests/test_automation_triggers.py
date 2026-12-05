from __future__ import annotations

import asyncio
import unittest
import pytest
from datetime import datetime
from unittest.mock import ANY, patch

from _fakes import (
    FakeHass,
    forecast_builders,
    in_memory_stores,
    make_coordinator,
    stored_house_snapshot,
)
from automation_pipeline_support import clock_at_reference_time  # noqa: F401  (autouse)
from custom_components.helman.automation import pipeline as pipeline_module
from custom_components.helman.automation import triggers as triggers_module
from custom_components.helman import coordinator as coordinator_module
from custom_components.helman import const as const_module
from custom_components.helman.scheduling import runtime_status as runtime_status_module
from custom_components.helman.scheduling import schedule as schedule_module

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:07:00+01:00")
CURRENT_SLOT_ID = "2026-03-20T21:00:00+01:00"
NEXT_SLOT_ID = "2026-03-20T21:30:00+01:00"


@pytest.fixture(autouse=True)
def _stores_in_memory():
    with in_memory_stores():
        yield


AutomationRunResult = pipeline_module.AutomationRunResult
AutomationTriggerCoordinator = triggers_module.AutomationTriggerCoordinator
HelmanCoordinator = coordinator_module.HelmanCoordinator
SCHEDULE_ACTION_STOP_CHARGING = const_module.SCHEDULE_ACTION_STOP_CHARGING
SCHEDULE_SLOT_MINUTES = const_module.SCHEDULE_SLOT_MINUTES
ScheduleExecutionStatus = runtime_status_module.ScheduleExecutionStatus
ScheduleAction = schedule_module.ScheduleAction
ScheduleDocument = schedule_module.ScheduleDocument
ScheduleError = schedule_module.ScheduleError
ScheduleSlot = schedule_module.ScheduleSlot


def _domains_payload(
    kind: str,
    *,
    set_by: str | None = None,
) -> dict:
    inverter = {"kind": kind}
    if set_by is not None:
        inverter["setBy"] = set_by
    return {
        "inverter": inverter,
    }


class FakeStorage:
    def __init__(
        self,
        *,
        schedule_document: dict,
        config: dict | None = None,
        forecast_snapshot: dict | None = None,
    ) -> None:
        self.config = config or {}
        self.schedule_document = schedule_document
        self.forecast_snapshot = forecast_snapshot
        self.saved_schedule_documents: list[dict] = []

    async def async_save_schedule_document(self, schedule_document: dict) -> None:
        self.schedule_document = schedule_document
        self.saved_schedule_documents.append(schedule_document)

    async def async_save_snapshots(
        self, *, house_snapshot: dict, solar_snapshot: dict | None
    ) -> None:
        self.forecast_snapshot = house_snapshot


class FakeExecutor:
    def __init__(self) -> None:
        self.is_running = True
        self.events: list[str] = []
        self.reconcile_error: Exception | None = None
        self.restore_error: Exception | None = None
        self.execution_status = ScheduleExecutionStatus()

    async def async_start(self) -> None:
        self.events.append("start")

    async def async_stop(self) -> None:
        self.events.append("stop")

    async def async_unload(self) -> None:
        self.events.append("unload")

    async def async_reconcile_and_wait(self, *, reason: str) -> None:
        self.events.append(f"reconcile:{reason}")
        if self.reconcile_error is not None:
            raise self.reconcile_error

    def request_reconcile(self, *, reason: str) -> None:
        self.events.append(f"request_reconcile:{reason}")

    async def async_restore_normal(self, *, reason: str) -> None:
        self.events.append(f"restore:{reason}")
        if self.restore_error is not None:
            raise self.restore_error

    def get_execution_status(self) -> ScheduleExecutionStatus:
        return self.execution_status

    def reset_runtime(self) -> None:
        self.events.append("reset_runtime")

    def clear_appliance_memories(self) -> None:
        self.events.append("clear_appliance_memories")


class AutomationTriggerCoordinatorTests(unittest.IsolatedAsyncioTestCase):
    async def asyncTearDown(self) -> None:
        controller = getattr(self, "controller", None)
        if controller is not None:
            await controller.async_shutdown()

    async def test_debounced_requests_collapse_to_one_run(self) -> None:
        calls: list[str] = []

        async def _run(request) -> None:
            calls.append(request.reason)

        self.controller = AutomationTriggerCoordinator(
            create_task=asyncio.create_task,
            run_callback=_run,
            debounce_seconds=0.01,
        )

        await self.controller.request_debounced(reason="slot_refresh")
        await self.controller.request_debounced(reason="slot_refresh")
        await self.controller.request_debounced(reason="startup")
        await asyncio.sleep(0.05)

        self.assertEqual(calls, ["startup"])

    async def test_immediate_request_cancels_pending_debounce(self) -> None:
        calls: list[str] = []

        async def _run(request) -> None:
            calls.append(request.reason)

        self.controller = AutomationTriggerCoordinator(
            create_task=asyncio.create_task,
            run_callback=_run,
            debounce_seconds=0.05,
        )

        await self.controller.request_debounced(reason="slot_refresh")
        await self.controller.request_immediate(reason="user_edit")
        await asyncio.sleep(0.08)

        self.assertEqual(calls, ["user_edit"])

    async def test_trigger_during_active_run_queues_exactly_one_follow_up(self) -> None:
        calls: list[str] = []
        first_run_started = asyncio.Event()
        release_first_run = asyncio.Event()

        async def _run(request) -> None:
            calls.append(request.reason)
            if len(calls) == 1:
                first_run_started.set()
                await release_first_run.wait()

        self.controller = AutomationTriggerCoordinator(
            create_task=asyncio.create_task,
            run_callback=_run,
            debounce_seconds=0.01,
        )

        await self.controller.request_immediate(reason="execution_enabled")
        await first_run_started.wait()
        await self.controller.request_debounced(reason="slot_refresh")
        await self.controller.request_debounced(reason="startup")
        release_first_run.set()
        await asyncio.sleep(0.05)

        self.assertEqual(calls, ["execution_enabled", "startup"])

    async def test_shutdown_ignores_late_requests(self) -> None:
        calls: list[str] = []

        async def _run(request) -> None:
            calls.append(request.reason)

        self.controller = AutomationTriggerCoordinator(
            create_task=asyncio.create_task,
            run_callback=_run,
            debounce_seconds=0.01,
        )

        await self.controller.async_shutdown()
        await self.controller.request_immediate(reason="user_edit")
        await self.controller.request_debounced(reason="slot_refresh")
        await asyncio.sleep(0.05)

        self.assertEqual(calls, [])


class CoordinatorAutomationTriggerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        # The coordinator's trigger controller, recording what it is asked for.
        self.request_immediate = self.enterContext(
            patch.object(AutomationTriggerCoordinator, "request_immediate", autospec=True)
        )
        self.request_debounced = self.enterContext(
            patch.object(AutomationTriggerCoordinator, "request_debounced", autospec=True)
        )

    def _build_coordinator(
        self,
        *,
        schedule_document: dict,
        config: dict | None = None,
    ) -> tuple[HelmanCoordinator, FakeStorage, FakeExecutor]:
        persisted_schedule_document = dict(schedule_document)
        if "slotMinutes" not in persisted_schedule_document:
            persisted_schedule_document["slotMinutes"] = SCHEDULE_SLOT_MINUTES
        storage = FakeStorage(
            schedule_document=persisted_schedule_document,
            config=config,
        )
        coordinator = make_coordinator(_hass=FakeHass(), _storage=storage)
        executor = FakeExecutor()
        coordinator.schedule.executor = executor
        return coordinator, storage, executor

    @staticmethod
    async def _refresh(coordinator, *, reason: str, house_available: bool) -> None:
        """Run a forecast refresh whose house build is or is not available."""
        house = stored_house_snapshot({}) if house_available else None
        with forecast_builders(house=house):
            await coordinator.forecast.async_refresh(
                reason=reason, reference_time=REFERENCE_TIME
            )

    async def test_refresh_wrapper_schedules_debounced_run_after_successful_refresh(
        self,
    ) -> None:
        coordinator, _storage, _executor = self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}},
            config={
                "automation": {
                    "enabled": True,
                    "system_optimizers": [
                        {
                            "id": "opt1",
                            "kind": "export_price",
                            "conditions": [{"when_price_below": 0.0}],
                        }
                    ],
                }
            },
        )
        await self._refresh(coordinator, reason="startup", house_available=True)

        self.request_debounced.assert_awaited_once_with(
            ANY,
            reason="startup",
            reference_time=REFERENCE_TIME,
        )

    async def test_refresh_wrapper_skips_enabled_automation_without_bundle(self) -> None:
        coordinator, _storage, _executor = self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}},
            config={
                "automation": {
                    "enabled": True,
                    "system_optimizers": [
                        {
                            "id": "opt1",
                            "kind": "export_price",
                            "conditions": [{"when_price_below": 0.0}],
                        }
                    ],
                }
            },
        )
        # The house build is unavailable, so there is no input bundle.
        await self._refresh(coordinator, reason="slot_refresh", house_available=False)

        self.request_debounced.assert_not_awaited()

    async def test_startup_refresh_runs_automation_whether_execution_is_on_or_off(
        self,
    ) -> None:
        # Execution being off no longer suppresses the automation run.
        for execution_enabled in (False, True):
            with self.subTest(execution_enabled=execution_enabled):
                self.request_debounced.reset_mock()
                coordinator, _storage, _executor = self._build_coordinator(
                    schedule_document={
                        "executionEnabled": execution_enabled,
                        "slots": {
                            CURRENT_SLOT_ID: _domains_payload(
                                SCHEDULE_ACTION_STOP_CHARGING,
                                set_by="automation",
                            )
                        },
                    }
                )
                await self._refresh(
                    coordinator, reason="startup", house_available=False
                )

                self.request_debounced.assert_awaited_once_with(
                    ANY,
                    reason="startup",
                    reference_time=REFERENCE_TIME,
                )

    async def test_enable_transition_triggers_immediate_run(self) -> None:
        coordinator, _storage, _executor = self._build_coordinator(
            schedule_document={"executionEnabled": False, "slots": {}}
        )

        enabled = await coordinator.set_schedule_execution(
            enabled=True,
            reference_time=REFERENCE_TIME,
        )

        self.assertTrue(enabled["executionEnabled"])
        self.request_immediate.assert_awaited_once_with(
            ANY,
            reason="execution_enabled",
            reference_time=REFERENCE_TIME,
        )

    async def test_already_enabled_does_not_trigger_extra_immediate_run(self) -> None:
        coordinator, _storage, _executor = self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}}
        )

        enabled = await coordinator.set_schedule_execution(
            enabled=True,
            reference_time=REFERENCE_TIME,
        )

        self.assertTrue(enabled["executionEnabled"])
        self.request_immediate.assert_not_awaited()

    async def test_disable_transition_keeps_automation_owned_actions(self) -> None:
        coordinator, storage, _executor = self._build_coordinator(
            schedule_document={
                "executionEnabled": True,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(
                        SCHEDULE_ACTION_STOP_CHARGING,
                        set_by="automation",
                    ),
                    NEXT_SLOT_ID: _domains_payload(
                        SCHEDULE_ACTION_STOP_CHARGING,
                        set_by="user",
                    ),
                },
            }
        )

        enabled = await coordinator.set_schedule_execution(
            enabled=False,
            reference_time=REFERENCE_TIME,
        )

        # Automation keeps planning while execution is off, so its actions stay
        # in the document for the card and the inspectors to display.
        self.assertFalse(enabled["executionEnabled"])
        self.assertEqual(
            storage.schedule_document,
            {
                "executionEnabled": False,
                "slotMinutes": SCHEDULE_SLOT_MINUTES,
                "slots": {
                    CURRENT_SLOT_ID: _domains_payload(
                        SCHEDULE_ACTION_STOP_CHARGING,
                        set_by="automation",
                    ),
                    NEXT_SLOT_ID: _domains_payload(
                        SCHEDULE_ACTION_STOP_CHARGING,
                        set_by="user",
                    ),
                },
            },
        )

    async def test_user_authored_set_schedule_triggers_immediate_run(self) -> None:
        coordinator, _storage, executor = self._build_coordinator(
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
            set_by="user",
        )

        self.assertEqual(executor.events, ["request_reconcile:schedule_updated"])
        self.request_immediate.assert_awaited_once_with(
            ANY,
            reason="user_edit",
            reference_time=REFERENCE_TIME,
        )

    async def test_automation_authored_set_schedule_does_not_trigger_immediate_run(
        self,
    ) -> None:
        coordinator, _storage, _executor = self._build_coordinator(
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
            set_by="automation",
        )

        self.request_immediate.assert_not_awaited()

    async def test_automation_persistence_write_does_not_self_trigger(self) -> None:
        coordinator, _storage, _executor = self._build_coordinator(
            schedule_document={"executionEnabled": True, "slots": {}}
        )

        async with coordinator.schedule.locked(REFERENCE_TIME):
            changed = await coordinator.schedule.persist_automation_result(
                automation_result=ScheduleDocument(
                    execution_enabled=True,
                    slots={
                        CURRENT_SLOT_ID: {
                            "inverter": {"kind": SCHEDULE_ACTION_STOP_CHARGING},
                        }
                    },
                ),
                reference_time=REFERENCE_TIME,
            )

        self.assertTrue(changed)
        self.request_immediate.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
