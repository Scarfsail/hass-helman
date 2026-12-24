"""The per-kind half of appliance execution: one driver per appliance kind.

Each driver knows how to read and drive its kind's entities;
:class:`.execution.ApplianceExecutor` owns the decision sequence around them.
The kind's registry entry (:data:`..controllables.spec.CONTROLLABLE_SPECS`)
names the driver to build, so this module imports nothing from it.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from homeassistant.util import dt as dt_util

from ..controllables.config import SWITCH_CONTROL_DOMAINS, is_switch_on
from ..controllables.controllers import SelectEntityController
from ..scheduling.actuation import ScheduleActuator
from ..scheduling.runtime_status import (
    ControllableRuntimeStatus,
    RuntimeActionKind,
    RuntimeOutcome,
    ScheduleExecutionReason,
)
from ..scheduling.slots import (
    ScheduleChargeNotAcceptedError,
    ScheduleError,
    ScheduleExecutionUnavailableError,
)
from .climate_appliance import ClimateApplianceRuntime
from .climate_schedule import (
    ClimateApplianceScheduleActionDict,
    is_climate_action_running,
)
from .ev_charger import EvChargerApplianceRuntime
from .ev_schedule import EvChargerScheduleActionDict, is_ev_charger_action_running
from .generic_appliance import GenericApplianceRuntime
from .generic_schedule import (
    GenericApplianceScheduleActionDict,
    is_generic_action_running,
)

_UNAVAILABLE_STATES = {"unknown", "unavailable", "none"}
CHARGE_POLL_INTERVAL_SECONDS = 1.0

_LOGGER = logging.getLogger(__name__)


class SwitchEntityController:
    def __init__(self, entity_id: str, *, description: str) -> None:
        domain, separator, object_id = entity_id.partition(".")
        if not separator or not object_id or domain not in SWITCH_CONTROL_DOMAINS:
            raise ScheduleExecutionUnavailableError(
                f"{description} must use the switch, light, media_player or fan domain"
            )
        self.entity_id = entity_id
        self._domain = domain
        self._description = description

    def read_state(self, actuator: ScheduleActuator) -> Any:
        state = actuator.read_state(self.entity_id)
        if state is None:
            raise ScheduleExecutionUnavailableError(
                f"{self._description} '{self.entity_id}' is not available"
            )

        raw_state = getattr(state, "state", None)
        if (
            not isinstance(raw_state, str)
            or not raw_state.strip()
            or raw_state.strip().lower() in _UNAVAILABLE_STATES
        ):
            raise ScheduleExecutionUnavailableError(
                f"{self._description} '{self.entity_id}' is unavailable"
            )
        return state

    @staticmethod
    def is_on(state: Any) -> bool:
        return is_switch_on(getattr(state, "state", None))

    async def async_turn_on(self, actuator: ScheduleActuator) -> None:
        try:
            await actuator.async_call(
                self._domain,
                "turn_on",
                {"entity_id": self.entity_id},
            )
        except ScheduleError:
            raise
        except Exception as err:
            raise ScheduleExecutionUnavailableError(
                f"Failed to turn on {self._description.lower()} '{self.entity_id}'"
            ) from err

    async def async_turn_off(self, actuator: ScheduleActuator) -> None:
        try:
            await actuator.async_call(
                self._domain,
                "turn_off",
                {"entity_id": self.entity_id},
            )
        except ScheduleError:
            raise
        except Exception as err:
            raise ScheduleExecutionUnavailableError(
                f"Failed to turn off {self._description.lower()} '{self.entity_id}'"
            ) from err


class ClimateEntityController:
    def __init__(self, entity_id: str) -> None:
        domain, separator, object_id = entity_id.partition(".")
        if not separator or not object_id or domain != "climate":
            raise ScheduleExecutionUnavailableError(
                "Climate entity must use the climate domain"
            )
        self.entity_id = entity_id

    def read_state(self, actuator: ScheduleActuator) -> Any:
        state = actuator.read_state(self.entity_id)
        if state is None:
            raise ScheduleExecutionUnavailableError(
                f"Climate entity '{self.entity_id}' is not available"
            )

        raw_state = getattr(state, "state", None)
        if (
            not isinstance(raw_state, str)
            or not raw_state.strip()
            or raw_state.strip().lower() in _UNAVAILABLE_STATES
        ):
            raise ScheduleExecutionUnavailableError(
                f"Climate entity '{self.entity_id}' is unavailable"
            )
        return state

    @staticmethod
    def read_available_hvac_modes(state: Any) -> list[str]:
        raw_attributes = getattr(state, "attributes", {})
        if not isinstance(raw_attributes, Mapping):
            raise ScheduleExecutionUnavailableError(
                "Climate HVAC modes are unavailable"
            )

        raw_modes = raw_attributes.get("hvac_modes")
        if not isinstance(raw_modes, (list, tuple)) or not raw_modes:
            raise ScheduleExecutionUnavailableError(
                "Climate HVAC modes are unavailable"
            )

        modes = [mode for mode in raw_modes if isinstance(mode, str) and mode.strip()]
        if len(modes) != len(raw_modes):
            raise ScheduleExecutionUnavailableError(
                "Climate HVAC modes must be non-empty strings"
            )
        return modes

    def validate_hvac_mode(self, state: Any, hvac_mode: str) -> None:
        if hvac_mode not in self.read_available_hvac_modes(state):
            raise ScheduleExecutionUnavailableError(
                f"Climate HVAC mode '{hvac_mode}' is not available on "
                f"'{self.entity_id}'"
            )

    async def async_set_hvac_mode(
        self,
        actuator: ScheduleActuator,
        *,
        hvac_mode: str,
    ) -> None:
        try:
            await actuator.async_call(
                "climate",
                "set_hvac_mode",
                {"entity_id": self.entity_id, "hvac_mode": hvac_mode},
            )
        except ScheduleError:
            raise
        except Exception as err:
            raise ScheduleExecutionUnavailableError(
                f"Failed to apply climate HVAC mode '{hvac_mode}' to "
                f"'{self.entity_id}'"
            ) from err


class ApplianceActionDriver(Protocol):
    """The per-kind half of appliance execution.

    Everything an appliance kind does differently lives behind these
    methods; the slot-stop / signature / noop / apply decision sequence around
    them is written once, in :class:`ApplianceExecutor`.
    """

    def signature(self, action: Any) -> tuple[object, ...]:
        """What makes two actions the same action within one slot."""

    def is_enabled(self, appliance: Any, action: Any) -> bool:
        """Whether this action means the appliance is running."""

    def acceptance_fingerprint(
        self,
        actuator: ScheduleActuator,
        appliance: Any,
        action: Any,
    ) -> tuple[object, ...] | None:
        """What must change before a start the appliance refused is retried.

        ``None`` means the kind never latches a refused start.
        """

    async def async_apply(
        self,
        actuator: ScheduleActuator,
        *,
        appliance: Any,
        action: Any | None,
        action_kind: RuntimeActionKind,
        reference_time: datetime,
    ) -> ControllableRuntimeStatus:
        """Drive the appliance; ``action is None`` means "go to rest"."""


class ChargerReports(Protocol):
    """Told of every start and stop Helman issues for a charger, before and after."""

    def start_issued(self, charger_id: str, *, solar: bool) -> None: ...

    def start_finished(self, charger_id: str, *, solar: bool, ok: bool) -> None: ...

    def stop_issued(self, charger_id: str) -> None: ...

    def stop_finished(self, charger_id: str, *, ok: bool) -> None: ...


class SolarChargeDeniedError(ScheduleError):
    """The solar charge is no longer permitted, or its slot holds something else."""

    def __init__(self) -> None:
        super().__init__("solar_not_permitted", "Solar charge is not permitted")


class SolarStart:
    """One application of a solar action: asks again before it touches the charger.

    ``permitted`` is asked on entry, before each write and while waiting for the
    charge to come on. ``on_issued`` records the ownership of the run the moment
    the start is issued, before its result is known.
    """

    def __init__(
        self,
        *,
        permitted: Callable[[], bool],
        on_issued: Callable[[], None],
        owned: bool,
    ) -> None:
        self._permitted = permitted
        self._on_issued = on_issued
        self._owned = owned
        #: A start was issued, or the charger was taken over already on.
        self.issued = False
        #: How the stop after a start that did not hold went; ``None`` without one.
        self.stopped: bool | None = None

    def check(self) -> None:
        if not self._permitted():
            raise SolarChargeDeniedError

    @property
    def takes_over(self) -> bool:
        return not self._owned and not self.issued

    def mark_issued(self) -> None:
        self.issued = True
        self._on_issued()


class EvChargerDriver:
    def __init__(
        self,
        *,
        charge_on_wait_seconds: float = 30.0,
        poll_interval_seconds: float = CHARGE_POLL_INTERVAL_SECONDS,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        reports: ChargerReports | None = None,
    ) -> None:
        self._charge_on_wait_seconds = charge_on_wait_seconds
        self._poll_interval_seconds = poll_interval_seconds
        self._sleep = sleep
        self._reports = reports

    def signature(self, action: EvChargerScheduleActionDict) -> tuple[object, ...]:
        return (
            bool(action["charge"]),
            action.get("vehicleId"),
            action.get("useMode"),
            action.get("ecoGear"),
        )

    def is_enabled(
        self,
        appliance: EvChargerApplianceRuntime,
        action: EvChargerScheduleActionDict,
    ) -> bool:
        return is_ev_charger_action_running(action)

    def acceptance_fingerprint(
        self,
        actuator: ScheduleActuator,
        appliance: EvChargerApplianceRuntime,
        action: EvChargerScheduleActionDict,
    ) -> tuple[object, ...] | None:
        charge_state = _read_raw_state(actuator, appliance.charge_entity_id)
        if is_switch_on(charge_state):
            # Charging after all (e.g. it came on just past the wait): accepted.
            return None
        return (
            self.signature(action),
            charge_state,
            *(
                _read_raw_state(actuator, vehicle.charge_limit_entity_id)
                for vehicle in appliance.vehicles
                if vehicle.charge_limit_entity_id
            ),
        )

    async def async_apply(
        self,
        actuator: ScheduleActuator,
        *,
        appliance: EvChargerApplianceRuntime,
        action: EvChargerScheduleActionDict | None,
        action_kind: RuntimeActionKind,
        reference_time: datetime,
        solar: SolarStart | None = None,
    ) -> ControllableRuntimeStatus:
        """``solar`` marks an action of the solar optimizer."""
        if action is None or not is_ev_charger_action_running(action):
            return await self.async_stop_charge(
                actuator,
                appliance=appliance,
                action_kind=action_kind,
                reference_time=reference_time,
            )

        check = _always_permitted if solar is None else solar.check
        selects = [
            (entity_id, option)
            for entity_id, option in (
                (appliance.use_mode_entity_id, action.get("useMode")),
                (appliance.eco_gear_entity_id, action.get("ecoGear")),
            )
            if option is not None
        ]
        switched_on = selecting = False
        try:
            switch_controller = SwitchEntityController(
                appliance.charge_entity_id,
                description="EV charge entity",
            )
            check()
            charge_state = switch_controller.read_state(actuator)
            is_on = switch_controller.is_on(charge_state)
            if not is_on:
                # A mode or gear that cannot be selected fails here, before the
                # charger is switched on only to be switched off again.
                for entity_id, option in selects:
                    _read_ev_select(actuator, entity_id, option)
            if not is_on or solar is None or solar.takes_over:
                if solar is not None:
                    solar.mark_issued()
                if self._reports is not None:
                    self._reports.start_issued(appliance.id, solar=solar is not None)
            if not is_on:
                switched_on = True
                try:
                    await switch_controller.async_turn_on(actuator)
                except ScheduleExecutionUnavailableError as err:
                    raise ScheduleChargeNotAcceptedError(str(err)) from err
                await self._async_wait_until_charge_on(
                    actuator,
                    switch_controller=switch_controller,
                    check=check,
                )

            selecting = True
            for entity_id, option in selects:
                controller, state = _read_ev_select(actuator, entity_id, option)
                if getattr(state, "state", None) != option:
                    check()
                    await controller.async_select_option(actuator, option=option)
        except ScheduleError as err:
            if switched_on or (solar is not None and solar.issued):
                denied = isinstance(err, SolarChargeDeniedError)
                if self._reports is not None and not denied:
                    self._reports.start_finished(
                        appliance.id, solar=solar is not None, ok=False
                    )
                # Switch off what this attempt switched on, or a solar start took
                # over already on: a charge must not stay on in a mode nobody
                # chose, and a solar start that was refused must not come on
                # late. Another scheduled charge that did not come on is left
                # alone, to be retried.
                if solar is not None or selecting:
                    stop = await self.async_stop_charge(
                        actuator,
                        appliance=appliance,
                        action_kind="slot_stop",
                        reference_time=reference_time,
                        force=True,
                    )
                    if solar is not None:
                        solar.stopped = stop.outcome == "success"
            return build_runtime_status(
                action_kind=action_kind,
                outcome="failed",
                error=err,
                reference_time=reference_time,
            )

        if self._reports is not None:
            self._reports.start_finished(appliance.id, solar=solar is not None, ok=True)
        return build_runtime_status(
            action_kind=action_kind,
            outcome="success",
            reference_time=reference_time,
        )

    async def async_stop_charge(
        self,
        actuator: ScheduleActuator,
        *,
        appliance: EvChargerApplianceRuntime,
        action_kind: RuntimeActionKind,
        reference_time: datetime,
        force: bool = False,
    ) -> ControllableRuntimeStatus:
        """Stop charging; ``force`` sends the stop whatever the switch reads.

        A suspended charge reads off and resumes by itself, and a charger whose
        state is gone may still be charging. A forced stop succeeds only once
        the switch reads off: a call to an unavailable entity returns as if it
        had been delivered, and a charger reports off seconds after the command.
        """
        try:
            switch_controller = SwitchEntityController(
                appliance.charge_entity_id,
                description="EV charge entity",
            )
            if force or switch_controller.is_on(switch_controller.read_state(actuator)):
                await self._async_turn_off(
                    actuator, switch_controller, appliance, confirm=force
                )
        except ScheduleError as err:
            return build_runtime_status(
                action_kind=action_kind,
                outcome="failed",
                error=err,
                reference_time=reference_time,
            )

        return build_runtime_status(
            action_kind=action_kind,
            outcome="success",
            reference_time=reference_time,
        )

    async def _async_turn_off(
        self,
        actuator: ScheduleActuator,
        switch_controller: SwitchEntityController,
        appliance: EvChargerApplianceRuntime,
        *,
        confirm: bool,
    ) -> None:
        ok = False
        if self._reports is not None:
            self._reports.stop_issued(appliance.id)
        try:
            await switch_controller.async_turn_off(actuator)
            if confirm:
                await self._async_wait_until_charge_off(
                    actuator, switch_controller=switch_controller
                )
            ok = True
        finally:
            if self._reports is not None:
                self._reports.stop_finished(appliance.id, ok=ok)

    async def _async_wait_until_charge_on(
        self,
        actuator: ScheduleActuator,
        *,
        switch_controller: SwitchEntityController,
        check: Callable[[], None],
    ) -> None:
        if not await self._async_wait_for_switch(
            actuator, switch_controller=switch_controller, on=True, check=check
        ):
            raise ScheduleChargeNotAcceptedError(
                f"Timed out waiting for EV charge entity '{switch_controller.entity_id}' "
                f"to turn on within {int(self._charge_on_wait_seconds)} seconds"
            )

    async def _async_wait_until_charge_off(
        self,
        actuator: ScheduleActuator,
        *,
        switch_controller: SwitchEntityController,
    ) -> None:
        if not await self._async_wait_for_switch(
            actuator,
            switch_controller=switch_controller,
            on=False,
            check=_always_permitted,
        ):
            raise ScheduleExecutionUnavailableError(
                f"Timed out waiting for EV charge entity '{switch_controller.entity_id}' "
                f"to turn off within {int(self._charge_on_wait_seconds)} seconds"
            )

    async def _async_wait_for_switch(
        self,
        actuator: ScheduleActuator,
        *,
        switch_controller: SwitchEntityController,
        on: bool,
        check: Callable[[], None],
    ) -> bool:
        """Whether the switch reads ``on`` within the wait; raises once it is unavailable."""
        if switch_controller.is_on(switch_controller.read_state(actuator)) is on:
            return True

        deadline = asyncio.get_running_loop().time() + self._charge_on_wait_seconds
        while asyncio.get_running_loop().time() < deadline:
            await self._sleep(self._poll_interval_seconds)
            check()
            if switch_controller.is_on(switch_controller.read_state(actuator)) is on:
                return True
        return False


class GenericApplianceDriver:
    def signature(
        self,
        action: GenericApplianceScheduleActionDict,
    ) -> tuple[object, ...]:
        return (bool(action["on"]),)

    def is_enabled(
        self,
        appliance: GenericApplianceRuntime,
        action: GenericApplianceScheduleActionDict,
    ) -> bool:
        return is_generic_action_running(action)

    def acceptance_fingerprint(
        self,
        actuator: ScheduleActuator,
        appliance: GenericApplianceRuntime,
        action: GenericApplianceScheduleActionDict,
    ) -> tuple[object, ...] | None:
        return None

    async def async_apply(
        self,
        actuator: ScheduleActuator,
        *,
        appliance: GenericApplianceRuntime,
        action: GenericApplianceScheduleActionDict | None,
        action_kind: RuntimeActionKind,
        reference_time: datetime,
    ) -> ControllableRuntimeStatus:
        enabled = action is not None and is_generic_action_running(action)
        try:
            switch_controller = SwitchEntityController(
                appliance.switch_entity_id,
                description="Appliance switch entity",
            )
            switch_state = switch_controller.read_state(actuator)
            if enabled and not switch_controller.is_on(switch_state):
                await switch_controller.async_turn_on(actuator)
            if not enabled and switch_controller.is_on(switch_state):
                await switch_controller.async_turn_off(actuator)
        except ScheduleError as err:
            return build_runtime_status(
                action_kind=action_kind,
                outcome="failed",
                error=err,
                reference_time=reference_time,
            )

        return build_runtime_status(
            action_kind=action_kind,
            outcome="success",
            reference_time=reference_time,
        )


class ClimateApplianceDriver:
    def signature(
        self,
        action: ClimateApplianceScheduleActionDict,
    ) -> tuple[object, ...]:
        return (action["mode"],)

    def is_enabled(
        self,
        appliance: ClimateApplianceRuntime,
        action: ClimateApplianceScheduleActionDict,
    ) -> bool:
        return is_climate_action_running(action)

    def acceptance_fingerprint(
        self,
        actuator: ScheduleActuator,
        appliance: ClimateApplianceRuntime,
        action: ClimateApplianceScheduleActionDict,
    ) -> tuple[object, ...] | None:
        return None

    async def async_apply(
        self,
        actuator: ScheduleActuator,
        *,
        appliance: ClimateApplianceRuntime,
        action: ClimateApplianceScheduleActionDict | None,
        action_kind: RuntimeActionKind,
        reference_time: datetime,
    ) -> ControllableRuntimeStatus:
        hvac_mode = appliance.stop_hvac_mode if action is None else action["mode"]
        if hvac_mode is None:
            return build_runtime_status(
                action_kind=action_kind,
                outcome="failed",
                error=ScheduleExecutionUnavailableError(
                    f"Climate appliance {appliance.id!r} cannot be stopped because "
                    "HVAC mode 'off' is unavailable"
                ),
                reference_time=reference_time,
            )
        try:
            climate_controller = ClimateEntityController(appliance.climate_entity_id)
            climate_state = climate_controller.read_state(actuator)
            climate_controller.validate_hvac_mode(climate_state, hvac_mode)
            if getattr(climate_state, "state", None) != hvac_mode:
                await climate_controller.async_set_hvac_mode(
                    actuator,
                    hvac_mode=hvac_mode,
                )
        except ScheduleError as err:
            return build_runtime_status(
                action_kind=action_kind,
                outcome="failed",
                error=err,
                reference_time=reference_time,
            )

        return build_runtime_status(
            action_kind=action_kind,
            outcome="success",
            reference_time=reference_time,
        )


def _read_raw_state(actuator: ScheduleActuator, entity_id: str) -> object:
    return getattr(actuator.read_state(entity_id), "state", None)


def _read_ev_select(
    actuator: ScheduleActuator, entity_id: str, option: str
) -> tuple[SelectEntityController, Any]:
    """The mode or gear select and its state; raises when it cannot take ``option``."""
    controller = SelectEntityController(entity_id, description="EV select")
    state = controller.read_state(actuator)
    controller.validate_option(state, option)
    return controller, state


def _always_permitted() -> None:
    """The check of an action that is not the solar optimizer's."""


def build_runtime_status(
    *,
    action_kind: RuntimeActionKind,
    outcome: RuntimeOutcome,
    reference_time: datetime,
    error: ScheduleError | None = None,
    reason: ScheduleExecutionReason | None = None,
) -> ControllableRuntimeStatus:
    if isinstance(error, ScheduleChargeNotAcceptedError):
        # The car refused the start (e.g. it reached its charge limit): a
        # state to report, not an execution failure.
        _LOGGER.debug("EV start not accepted: %s", error)
        outcome, reason, error = "skipped", "vehicle_not_accepting", None
    elif isinstance(error, SolarChargeDeniedError):
        outcome, reason, error = "skipped", "solar_not_permitted", None
    return ControllableRuntimeStatus(
        action_kind=action_kind,
        outcome=outcome,
        reason=reason,
        error_code=None if error is None else error.code,
        message=None if error is None else str(error),
        updated_at=dt_util.as_local(reference_time).isoformat(timespec="seconds"),
    )


@dataclass(frozen=True)
class ApplianceDriverOptions:
    """The knobs a driver may need, passed to every kind's driver factory.

    Only the EV charger reads them today — its wait-for-charge-on loop and whom
    it reports starts and stops to — but the factories take a uniform argument so each spec entry names its driver the
    same way rather than through a per-kind construction branch.
    """

    charge_on_wait_seconds: float
    poll_interval_seconds: float
    sleep: Callable[[float], Awaitable[None]]
    charger_reports: ChargerReports | None = None
