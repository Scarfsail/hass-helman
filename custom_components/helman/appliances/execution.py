from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

from ..const import EV_SOLAR_CHARGING_KIND
from ..controllables.spec import CONTROLLABLE_KIND_EV_CHARGER, CONTROLLABLE_SPECS
from ..scheduling.actuation import ScheduleActuator
from ..scheduling.runtime_status import ControllableRuntimeStatus, RuntimeActionKind
from ..scheduling.slots import ScheduleError, ScheduleExecutionUnavailableError
from .drivers import (
    CHARGE_POLL_INTERVAL_SECONDS,
    ApplianceActionDriver,
    ApplianceDriverOptions,
    ChargerReports,
    EvChargerDriver,
    SolarStart,
    build_runtime_status,
)
from .schedule import ApplianceScheduleActionDict
from .state import AppliancesRuntimeRegistry, read_appliance_running


@dataclass(frozen=True)
class ApplianceExecutionMemory:
    last_active_slot_id: str
    last_action_signature: tuple[object, ...] | None
    last_enabled: bool
    last_runtime_action_kind: str | None = None
    # Set when the appliance refused a start: the driver's acceptance
    # fingerprint at that moment. The start is not retried until it changes.
    not_accepting: tuple[object, ...] | None = None
    # The slot in which the appliance was first seen running without helman
    # having switched it on: a manual run, left alone until a later slot holds
    # a helman action for it, or until the run ends.
    manual_run_slot_id: str | None = None
    # The optimizer whose live permit decides about this run: only the withdraw
    # step ends it, never a slot. Set for ``ev_solar_charging`` alone.
    owner: str | None = None
    # The owned run's stop failed: it is sent again until it succeeds, even if
    # the run would be permitted again meanwhile.
    stop_pending: bool = False


@dataclass(frozen=True)
class AppliancesExecutionResult:
    runtimes: dict[str, ControllableRuntimeStatus]
    memories: dict[str, ApplianceExecutionMemory]
    first_error: ScheduleError | None = None


class ApplianceExecutor:
    """The decision sequence every appliance kind shares.

    Slot stop, signature comparison, noop, apply, memory — written once, with
    the per-kind differences behind :class:`ApplianceActionDriver`. Memory is
    only advanced on a successful apply, so a failed actuation is retried on the
    next reconcile instead of being remembered as done. A start the appliance
    refused is the exception: it is latched, across slots, until the driver's
    acceptance fingerprint changes.

    A run helman did not start is hands-off: it is neither stopped nor adopted
    until a later slot holds a helman action for the appliance, which then
    takes over as usual.
    """

    def __init__(
        self,
        actuator: ScheduleActuator,
        driver: ApplianceActionDriver,
    ) -> None:
        self._actuator = actuator
        self._driver = driver

    async def async_execute(
        self,
        *,
        appliance: Any,
        action: ApplianceScheduleActionDict | None,
        last_scheduled_action: ApplianceScheduleActionDict | None,
        memory: ApplianceExecutionMemory | None,
        active_slot_id: str,
        reference_time: datetime,
    ) -> tuple[ControllableRuntimeStatus | None, ApplianceExecutionMemory | None]:
        # None when the state is unknown/unavailable: a flap neither starts nor
        # ends a manual run.
        running = read_appliance_running(self._actuator.read_state, appliance)
        manual_run_slot_id = (
            memory.manual_run_slot_id
            if memory is not None
            and (
                running is not False
                # A run that ended inside its flagged slot keeps that slot's
                # action unapplied until the slot ends.
                or (action is not None and active_slot_id == memory.manual_run_slot_id)
            )
            else None
        )
        if (
            running is True
            and manual_run_slot_id is None
            and (memory is None or not memory.last_enabled)
            and (
                action is None
                or self._applied_disabled(appliance, action, memory, active_slot_id)
            )
        ):
            manual_run_slot_id = active_slot_id
        if manual_run_slot_id is not None and (
            action is None or active_slot_id == manual_run_slot_id
        ):
            return (
                build_runtime_status(
                    action_kind="noop",
                    outcome="skipped",
                    reason="manual_run",
                    reference_time=reference_time,
                ),
                ApplianceExecutionMemory(
                    last_active_slot_id=active_slot_id,
                    last_action_signature=None,
                    last_enabled=False,
                    manual_run_slot_id=manual_run_slot_id,
                )
                if memory is None
                else replace(memory, manual_run_slot_id=manual_run_slot_id),
            )
        if memory is not None and memory.manual_run_slot_id is not None:
            # The manual run ended, or a later slot's action takes it over.
            memory = replace(memory, manual_run_slot_id=None)

        if action is None:
            if (
                memory is not None
                and memory.last_active_slot_id == active_slot_id
                and memory.last_runtime_action_kind == "slot_stop"
            ):
                return None, memory
            if memory is not None and not memory.last_enabled:
                return None, memory
            if memory is None and not (
                last_scheduled_action is not None
                and self._driver.is_enabled(appliance, last_scheduled_action)
            ):
                return None, None
            runtime = await self._driver.async_apply(
                self._actuator,
                appliance=appliance,
                action=None,
                action_kind="slot_stop",
                reference_time=reference_time,
            )
            if runtime.outcome != "success":
                return runtime, memory
            return (
                None,
                ApplianceExecutionMemory(
                    last_active_slot_id=active_slot_id,
                    last_action_signature=None,
                    last_enabled=False,
                    last_runtime_action_kind="slot_stop",
                ),
            )

        signature = self._driver.signature(action)
        enabled = self._driver.is_enabled(appliance, action)
        if (
            memory is not None
            and memory.last_active_slot_id == active_slot_id
            and memory.last_action_signature == signature
        ):
            return (
                build_runtime_status(
                    action_kind="noop",
                    outcome="skipped",
                    reference_time=reference_time,
                ),
                ApplianceExecutionMemory(
                    last_active_slot_id=active_slot_id,
                    last_action_signature=signature,
                    last_enabled=enabled,
                    last_runtime_action_kind="noop",
                ),
            )

        if (
            memory is not None
            and memory.not_accepting is not None
            and memory.not_accepting
            == self._driver.acceptance_fingerprint(self._actuator, appliance, action)
        ):
            return (
                build_runtime_status(
                    action_kind="noop",
                    outcome="skipped",
                    reason="vehicle_not_accepting",
                    reference_time=reference_time,
                ),
                memory,
            )

        runtime = await self._driver.async_apply(
            self._actuator,
            appliance=appliance,
            action=action,
            action_kind="apply",
            reference_time=reference_time,
        )
        if runtime.outcome == "skipped" and runtime.reason == "vehicle_not_accepting":
            return (
                runtime,
                ApplianceExecutionMemory(
                    last_active_slot_id=active_slot_id,
                    last_action_signature=None,
                    last_enabled=enabled,
                    last_runtime_action_kind="apply",
                    not_accepting=self._driver.acceptance_fingerprint(
                        self._actuator, appliance, action
                    ),
                ),
            )
        if runtime.outcome != "success":
            if memory is not None and memory.not_accepting is not None:
                memory = replace(memory, not_accepting=None)
            return runtime, memory
        return (
            runtime,
            ApplianceExecutionMemory(
                last_active_slot_id=active_slot_id,
                last_action_signature=signature,
                last_enabled=enabled,
                last_runtime_action_kind="apply",
            ),
        )

    def _applied_disabled(
        self,
        appliance: Any,
        action: ApplianceScheduleActionDict,
        memory: ApplianceExecutionMemory | None,
        active_slot_id: str,
    ) -> bool:
        """Whether ``action`` is an off this slot has already applied.

        An appliance running past it was switched on by hand; an off not yet
        applied is still helman's to apply.
        """
        return (
            not self._driver.is_enabled(appliance, action)
            and memory is not None
            and memory.last_active_slot_id == active_slot_id
            and memory.last_action_signature == self._driver.signature(action)
        )

    async def async_disable_active_action(
        self,
        *,
        appliance: Any,
        action: ApplianceScheduleActionDict | None,
        reference_time: datetime,
    ) -> ControllableRuntimeStatus | None:
        if action is None or not self._driver.is_enabled(appliance, action):
            return None
        return await self._driver.async_apply(
            self._actuator,
            appliance=appliance,
            action=None,
            action_kind="slot_stop",
            reference_time=reference_time,
        )


@dataclass(frozen=True)
class SolarChargePass:
    """One reconcile's view of the solar charge, from the schedule executor."""

    #: Chargers whose active action is the solar optimizer's.
    action_ids: frozenset[str]
    #: What the withdraw step already did in this reconcile.
    withdrawn: Mapping[str, ControllableRuntimeStatus]
    #: May the charge start, now.
    may_start: Callable[[], bool]
    #: The same, and the stored slot still holds the action.
    still_permitted: Callable[[str], bool]
    #: Hand the charger over to a scheduled action of the user.
    handed_over: Callable[[str], None]
    #: Record a run's memory at once, before the start's result is known.
    record: Callable[[str, ApplianceExecutionMemory], None]


class SolarChargeExecutor:
    """What the solar optimizer's charger does instead of the shared sequence.

    A run it owns is ended by the withdraw step only, so a slot without an
    action, or a slot boundary before the next plan, leaves it alone. A failed
    start leaves no memory: the watcher's pause decides about the next one.
    """

    def __init__(self, actuator: ScheduleActuator, driver: EvChargerDriver) -> None:
        self._actuator = actuator
        self._driver = driver

    async def async_execute(
        self,
        *,
        appliance: Any,
        action: ApplianceScheduleActionDict | None,
        memory: ApplianceExecutionMemory | None,
        active_slot_id: str,
        reference_time: datetime,
        solar: SolarChargePass,
    ) -> tuple[ControllableRuntimeStatus | None, ApplianceExecutionMemory | None]:
        owned = memory is not None and memory.owner is not None
        if action is None:
            return None, memory
        if owned and (memory.stop_pending or not solar.may_start()):
            return _solar_not_permitted(reference_time), memory
        signature = self._driver.signature(action)
        if (
            owned
            and memory.last_active_slot_id == active_slot_id
            and memory.last_action_signature == signature
        ):
            return (
                build_runtime_status(
                    action_kind="noop", outcome="skipped", reference_time=reference_time
                ),
                memory,
            )

        running = owned_memory(active_slot_id)
        start = SolarStart(
            permitted=lambda: solar.still_permitted(appliance.id),
            on_issued=lambda: solar.record(appliance.id, running),
            owned=owned,
        )
        runtime = await self._driver.async_apply(
            self._actuator,
            appliance=appliance,
            action=action,
            action_kind="apply",
            reference_time=reference_time,
            solar=start,
        )
        if runtime.outcome == "success":
            return runtime, replace(running, last_action_signature=signature)
        if start.stopped is not None:
            return runtime, None if start.stopped else replace(running, stop_pending=True)
        return runtime, running if start.issued else memory

    async def async_stop(
        self,
        *,
        appliance: Any,
        action_kind: RuntimeActionKind,
        reference_time: datetime,
    ) -> ControllableRuntimeStatus:
        """End an owned run, whatever its switch reads."""
        return await self._driver.async_stop_charge(
            self._actuator,
            appliance=appliance,
            action_kind=action_kind,
            reference_time=reference_time,
            force=True,
        )

    async def async_hand_over_off(
        self,
        *,
        appliance: Any,
        action: ApplianceScheduleActionDict,
        memory: ApplianceExecutionMemory,
        active_slot_id: str,
        reference_time: datetime,
    ) -> tuple[ControllableRuntimeStatus, ApplianceExecutionMemory]:
        """The user's off ends an owned run once its stop succeeded."""
        runtime = await self.async_stop(
            appliance=appliance, action_kind="apply", reference_time=reference_time
        )
        if runtime.outcome != "success":
            return runtime, replace(memory, stop_pending=True)
        return runtime, ApplianceExecutionMemory(
            last_active_slot_id=active_slot_id,
            last_action_signature=self._driver.signature(action),
            last_enabled=False,
            last_runtime_action_kind="apply",
        )

    def is_enabled(self, appliance: Any, action: ApplianceScheduleActionDict) -> bool:
        return self._driver.is_enabled(appliance, action)


def owned_memory(active_slot_id: str) -> ApplianceExecutionMemory:
    """A charge the solar optimizer owns, with nothing applied in this slot yet."""
    return ApplianceExecutionMemory(
        last_active_slot_id=active_slot_id,
        last_action_signature=None,
        last_enabled=True,
        last_runtime_action_kind="apply",
        owner=EV_SOLAR_CHARGING_KIND,
    )


def _solar_not_permitted(reference_time: datetime) -> ControllableRuntimeStatus:
    return build_runtime_status(
        action_kind="noop",
        outcome="skipped",
        reason="solar_not_permitted",
        reference_time=reference_time,
    )


class AppliancesExecutor:
    def __init__(
        self,
        actuator: ScheduleActuator,
        *,
        charger_reports: ChargerReports | None = None,
        charge_on_wait_seconds: float = 30.0,
        poll_interval_seconds: float = CHARGE_POLL_INTERVAL_SECONDS,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        options = ApplianceDriverOptions(
            charge_on_wait_seconds=charge_on_wait_seconds,
            poll_interval_seconds=poll_interval_seconds,
            sleep=sleep,
            charger_reports=charger_reports,
        )
        drivers = {
            spec.kind: spec.driver(options)
            for spec in CONTROLLABLE_SPECS.values()
            if spec.driver is not None
        }
        self._executors: dict[str, ApplianceExecutor] = {
            kind: ApplianceExecutor(actuator, driver) for kind, driver in drivers.items()
        }
        self.solar = SolarChargeExecutor(actuator, drivers[CONTROLLABLE_KIND_EV_CHARGER])

    async def async_execute(
        self,
        *,
        registry: AppliancesRuntimeRegistry,
        active_slot_id: str,
        active_actions: Mapping[str, ApplianceScheduleActionDict],
        last_scheduled_actions: Mapping[str, ApplianceScheduleActionDict],
        previous_memories: Mapping[str, ApplianceExecutionMemory],
        reference_time: datetime,
        solar: SolarChargePass | None = None,
    ) -> AppliancesExecutionResult:
        runtimes: dict[str, ControllableRuntimeStatus] = {}
        memories: dict[str, ApplianceExecutionMemory] = {}
        first_error: ScheduleError | None = None

        for appliance in registry.appliances:
            action = active_actions.get(appliance.id)
            memory = previous_memories.get(appliance.id)
            owned = memory is not None and memory.owner is not None
            is_solar = solar is not None and appliance.id in solar.action_ids
            if solar is not None and appliance.id in solar.withdrawn:
                runtime = solar.withdrawn[appliance.id]
            elif is_solar or (owned and action is None):
                runtime, memory = await self.solar.async_execute(
                    appliance=appliance,
                    action=action,
                    memory=memory,
                    active_slot_id=active_slot_id,
                    reference_time=reference_time,
                    solar=solar,
                )
            elif owned and not self.solar.is_enabled(appliance, action):
                runtime, memory = await self.solar.async_hand_over_off(
                    appliance=appliance,
                    action=action,
                    memory=memory,
                    active_slot_id=active_slot_id,
                    reference_time=reference_time,
                )
            else:
                if owned:
                    # The user's own charge takes the charger over as it is.
                    solar.handed_over(appliance.id)
                    memory = None
                runtime, memory = await self._executor_for(appliance).async_execute(
                    appliance=appliance,
                    action=action,
                    last_scheduled_action=last_scheduled_actions.get(appliance.id),
                    memory=memory,
                    active_slot_id=active_slot_id,
                    reference_time=reference_time,
                )
            if runtime is not None:
                runtimes[appliance.id] = runtime
                if runtime.outcome == "failed" and first_error is None:
                    first_error = ScheduleExecutionUnavailableError(
                        runtime.message or f"Appliance {appliance.id!r} execution failed"
                    )
            if memory is not None:
                memories[appliance.id] = memory

        return AppliancesExecutionResult(
            runtimes=runtimes,
            memories=memories,
            first_error=first_error,
        )

    async def async_restore_active_slot(
        self,
        *,
        registry: AppliancesRuntimeRegistry,
        active_actions: Mapping[str, ApplianceScheduleActionDict],
        reference_time: datetime,
    ) -> AppliancesExecutionResult:
        runtimes: dict[str, ControllableRuntimeStatus] = {}
        first_error: ScheduleError | None = None

        for appliance in registry.appliances:
            executor = self._executor_for(appliance)
            runtime = await executor.async_disable_active_action(
                appliance=appliance,
                action=active_actions.get(appliance.id),
                reference_time=reference_time,
            )
            if runtime is None:
                continue
            runtimes[appliance.id] = runtime
            if runtime.outcome == "failed" and first_error is None:
                first_error = ScheduleExecutionUnavailableError(
                    runtime.message or f"Appliance {appliance.id!r} restore failed"
                )

        return AppliancesExecutionResult(
            runtimes=runtimes,
            memories={},
            first_error=first_error,
        )

    def _executor_for(self, appliance: Any) -> ApplianceExecutor:
        return self._executors[appliance.kind]
