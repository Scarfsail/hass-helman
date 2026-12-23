"""The live side of ``ev_solar_charging``: the charging session and its permit.

The watcher owns the session and issues a **permit** with two answers: may a
solar charge start, and may the running one stay. The executor alone switches
the charger. It starts only a planned slot that is permitted to start, and it
stops as soon as the permission to stay is gone, without waiting for a plan.

Every sensor change and every executor tick re-decides from the last plan's
:class:`~.optimizers.ev_solar_charging.SolarChargeBasis` and the live values
through :func:`~.optimizers.ev_solar_charging.solar_charge_decision`, the same
function the optimizer plans the current slot with. When the permit changes the
watcher requests a reconcile, and a re-plan when the plan's current slot no
longer matches it.

**Session**, in memory only: *idle*; *requested* (a start was issued, the
charger is not on yet); *trial* and *charging*; *suspended* (off without a stop
from Helman: no start for the rest of the slot, but the charge goes on if the
charger comes back); *stopping* (no longer permitted, until the executor
reports that its stop succeeded, even if the sun is back meanwhile); *manual*
(a charge somebody else started, left alone until it ends).

The executor reports every start and stop it issues, which is how a charge
started or stopped by hand is told apart. Switch states that are unknown or
unavailable are ignored: they neither start nor end anything.

A numeric sensor that goes away keeps its last value for
:data:`SENSOR_GRACE`, then counts as unknown.
"""

from __future__ import annotations

import logging
from collections import deque
from collections.abc import Callable, Coroutine, Mapping
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING, Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.util import dt as dt_util

from ..appliances.projection_builder import read_vehicle_remaining_capacity_kwh
from ..battery_state import read_battery_entities
from ..config_read import read_entity_id, read_float, read_mapping
from ..controllables.config import ev_charger_power_entity_ids, is_switch_on
from ..node_details.inverter import run_mode_condition
from ..power_polarity import consumer_value_type, source_value_type
from ..power_reading import state_watts
from ..scheduling.schedule import build_horizon_start, format_slot_id
from .compute_inputs import (
    SESSION_CHARGING,
    SESSION_IDLE,
    SESSION_MANUAL,
    SESSION_REQUESTED,
    SESSION_STOPPING,
    SESSION_SUSPENDED,
    SESSION_TRIAL,
    CustomConditionGroupResult,
    EvSolarLiveState,
    condition_met_map,
)
from .ev_hold_watcher import solar_power_entity_id
from .fields import AutomationConfigError
from .optimizers.ev_solar_charging import (
    KIND,
    REASON_TRIAL_FAILED,
    SolarChargeBasis,
    SolarChargePermit,
    SolarChargeTarget,
    level_reached,
    reserve_floor_soc,
    resolve_solar_charge_target,
    solar_charge_decision,
    startup_basis,
)

if TYPE_CHECKING:
    from ..appliances.state import AppliancesRuntimeRegistry
    from ..scheduling.schedule_service import StoredSolarCharge
    from ..vendors import DeviceTelemetry
    from .config import AutomationConfig, OptimizerInstanceConfig

_LOGGER = logging.getLogger(__name__)

REPLAN_REASON = "ev_solar_changed"

#: A sensor that went away keeps its last value this long.
SENSOR_GRACE = timedelta(seconds=60)
#: The surplus is averaged over this long.
SURPLUS_WINDOW = timedelta(seconds=60)
#: How long a trial ignores missing surplus, from the charger being on.
TRIAL_FOR = timedelta(minutes=3)
#: The wait after the first, second and every later failed trial or start.
PAUSES = (timedelta(minutes=15), timedelta(minutes=30), timedelta(minutes=60))
#: A charge taken over after a restart waits this long for its sensors.
STARTUP_SENSOR_WAIT = timedelta(seconds=60)

#: A charge of this optimizer is under way or asked for.
_RUNNING = (SESSION_REQUESTED, SESSION_TRIAL, SESSION_CHARGING, SESSION_SUSPENDED)
_UNAVAILABLE = ("unavailable", "unknown")
#: The battery's level and its bounds, as ``energy_nodes.battery.entities`` names them.
_BATTERY_KEYS = ("capacity", "min_soc", "max_soc")


def house_power_entity_id(config: Mapping[str, Any]) -> str | None:
    """The live house power sensor the solar surplus is measured with, if any."""
    house = read_mapping(read_mapping(config.get("energy_nodes")).get("house"))
    return read_entity_id(read_mapping(house.get("entities")).get("power"))


@dataclass(frozen=True)
class StartupTakeover:
    """A charge running since before the restart, which the executor now owns."""

    charger_id: str
    #: ``False``: no enabled optimizer runs it any more, so it is stopped.
    goes_on: bool


@dataclass
class _Reading:
    """A numeric sensor's last value, and when the sensor went away."""

    entity_id: str
    parse: Callable[[Any], float | None]
    value: float | None = None
    lost_at: datetime | None = None

    def update(self, state: Any, now: datetime) -> None:
        value = self.parse(state)
        if value is not None:
            self.value = value
            self.lost_at = None
        elif self.lost_at is None:
            self.lost_at = now

    def at(self, now: datetime) -> float | None:
        if self.lost_at is not None and now >= self.lost_at + SENSOR_GRACE:
            return None
        return self.value


def _state_number(state: Any) -> float | None:
    return None if state is None else read_float(state.state)


class EvSolarWatcher:
    """Owned by the coordinator; set up and unloaded with it."""

    def __init__(
        self,
        hass: HomeAssistant,
        *,
        read_config: Callable[[], Mapping[str, Any]],
        read_automation_config: Callable[[], "AutomationConfig"],
        read_registry: Callable[[], "AppliancesRuntimeRegistry"],
        read_telemetry: Callable[[], Mapping[str, "DeviceTelemetry"]],
        request_replan: Callable[..., Coroutine[Any, Any, None]],
        request_reconcile: Callable[..., None],
    ) -> None:
        self._hass = hass
        self._read_config = read_config
        self._read_automation_config = read_automation_config
        self._read_registry = read_registry
        self._read_telemetry = read_telemetry
        self._request_replan = request_replan
        self._request_reconcile = request_reconcile
        self._unsubs: list[Callable[[], None]] = []
        self._reset()

    def _reset(self) -> None:
        self._optimizer: "OptimizerInstanceConfig | None" = None
        self._target: SolarChargeTarget | None = None
        self._telemetry: "DeviceTelemetry | None" = None
        # -- sensors
        self._solar: _Reading | None = None
        self._house: _Reading | None = None
        self._charger: _Reading | None = None
        self._battery: dict[str, _Reading] = {}
        self._readings: dict[str, _Reading] = {}
        self._charge_limit: float | None = None
        self._run_mode: str | None = None
        #: The last known switch state; ``None`` before the first one.
        self._switch_on: bool | None = None
        #: The charger is on, or about to be, for another scheduled action.
        self._on_for_schedule = False
        #: ``(since, surplus)`` steps covering at least the averaging window.
        self._surplus_steps: deque[tuple[datetime, float]] = deque()
        self._surplus_covers: bool | None = None
        self._surplus_since: datetime | None = None
        # -- session
        self._execution_on = False
        #: Whether the executor has looked at the charger since the restart.
        self._ready = False
        self._stored: "StoredSolarCharge | None" = None
        self._session = SESSION_IDLE
        self._trial = False
        self._trial_until: datetime | None = None
        self._stop_reason: str | None = None
        self._reference: float | None = None
        self._loan: float | None = None
        self._banned_slot_id: str | None = None
        self._sensors_due_at: datetime | None = None
        self._failures = 0
        self._next_start_at: datetime | None = None
        self._next_trial_at: datetime | None = None
        self._now: datetime | None = None
        self._day: date | None = None
        # -- plan
        self._basis: SolarChargeBasis | None = None
        #: The basis is the restart's stand-in, for the taken over charge only.
        self._basis_is_startup = False
        #: Whether the last plan's current slot charges; ``None`` before one.
        self._planned: bool | None = None
        self._last_requested: bool | None = None
        self.permit = SolarChargePermit()

    # -- lifecycle -----------------------------------------------------------

    async def async_setup(
        self, *, execution_enabled: bool, stored_charge: "StoredSolarCharge | None"
    ) -> None:
        """``stored_charge`` is the solar action the stored current slot held."""
        self._execution_on = execution_enabled
        self._stored = stored_charge
        self._optimizer = next(
            (
                optimizer
                for optimizer in self._read_automation_config().enabled_appliance_optimizers
                if optimizer.kind == KIND
            ),
            None,
        )
        if self._optimizer is None:
            return
        config = self._read_config()
        power_entity_ids = ev_charger_power_entity_ids(config)
        battery_entities = read_battery_entities(config)
        sensors = {
            "solar": solar_power_entity_id(config),
            "house": house_power_entity_id(config),
            "charger": power_entity_ids.get(self._optimizer.target["controllable_id"]),
            **{key: battery_entities.get(key) for key in _BATTERY_KEYS},
        }
        try:
            target = resolve_solar_charge_target(
                self._optimizer,
                appliance_registry=self._read_registry(),
                path="automation",
            )
        except AutomationConfigError as err:
            _LOGGER.warning("Solar charging is off: %s", err)
            return
        missing = [name for name, entity_id in sensors.items() if entity_id is None]
        if missing:
            # A hardware profile whose entity is gone leaves its slot unset.
            _LOGGER.warning("Solar charging is off, no sensor for: %s", ", ".join(missing))
            return
        self._target = target
        self._telemetry = self._read_telemetry().get(target.charger.id)
        nodes = read_mapping(config.get("energy_nodes"))
        solar_type = source_value_type(read_mapping(nodes.get("solar")), "solar")
        house_type = consumer_value_type(read_mapping(nodes.get("house")), "house")
        self._solar = _Reading(
            sensors["solar"], lambda state: state_watts(state, solar_type)
        )
        self._house = _Reading(
            sensors["house"], lambda state: state_watts(state, house_type)
        )
        self._charger = _Reading(
            sensors["charger"], lambda state: state_watts(state, "positive")
        )
        self._battery = {
            key: _Reading(sensors[key], _state_number) for key in _BATTERY_KEYS
        }
        self._readings = {
            reading.entity_id: reading
            for reading in (
                self._solar,
                self._house,
                self._charger,
                *self._battery.values(),
            )
        }
        now = dt_util.now()
        for reading in self._readings.values():
            reading.value = reading.parse(self._hass.states.get(reading.entity_id))
        self._charge_limit = self._read_charge_limit()
        self._run_mode = self._read_run_mode()
        self._switch_on = self._read_switch(target.charger.charge_entity_id)
        self._step_surplus(now)
        self._track_surplus(now)
        self._unsubs.append(
            async_track_state_change_event(
                self._hass, self._entity_ids(), self._on_state_changed
            )
        )

    def _entity_ids(self) -> list[str]:
        vehicle = self._target.vehicle
        run_mode = None if self._telemetry is None else self._telemetry.entities.get("run_mode")
        return [
            *self._readings,
            self._target.charger.charge_entity_id,
            vehicle.soc_entity_id,
            *(
                entity_id
                for entity_id in (vehicle.charge_limit_entity_id, run_mode)
                if entity_id
            ),
        ]

    def async_unload(self) -> None:
        for unsub in self._unsubs:
            unsub()
        self._unsubs.clear()
        self._reset()

    # -- what the plan and the executor read ----------------------------------

    def snapshot(self, now: datetime) -> EvSolarLiveState:
        """The live state at ``now``, grace applied, frozen for one decision."""
        if self._target is None:
            return EvSolarLiveState(now=now)
        now = self._monotonic(now)
        return EvSolarLiveState(
            now=now,
            active=self._execution_on and self._ready,
            session=self._session,
            trial=self._trial,
            trial_until=self._trial_until,
            stop_reason=self._stop_reason,
            solar_w=self._solar.at(now),
            surplus_w=self._mean_surplus(now),
            surplus_since=self._surplus_since,
            battery_soc=self._battery["capacity"].at(now),
            battery_min_soc=self._battery["min_soc"].at(now),
            battery_max_soc=self._battery["max_soc"].at(now),
            run_mode=self._run_mode,
            vehicle_remaining_kwh=read_vehicle_remaining_capacity_kwh(
                hass=self._hass, vehicle=self._target.vehicle
            ),
            reference_soc=self._reference,
            loan_soc=self._loan,
            banned_slot_id=self._banned_slot_id,
            next_start_at=self._next_start_at,
            next_trial_at=self._next_trial_at,
            sensors_due_at=self._sensors_due_at,
        )

    def record_plan(self, basis: SolarChargeBasis | None, live: EvSolarLiveState) -> None:
        """Take over a saved plan's basis, and what it decided for the current slot.

        Decided from the run's own frozen live inputs, not from the state at
        completion: a change since then is the completion check's to find.
        """
        if basis is None:
            return
        self._basis = basis
        self._basis_is_startup = False
        self._planned = solar_charge_decision(basis, live).may_start

    def check_after_run(self, now: datetime, *, recorded: bool) -> None:
        """After every run: forget what was requested; after a recorded one, evaluate again."""
        self._last_requested = None
        if recorded:
            self.evaluate(now)

    def apply_conditions(
        self, results: Mapping[str, tuple[CustomConditionGroupResult, ...]]
    ) -> None:
        """Take over fresh ``custom`` results without waiting for a plan."""
        if self._basis is None or self._optimizer is None:
            return
        met = condition_met_map(results)
        self._basis = replace(
            self._basis,
            custom_met=any(met.get(self._optimizer.id, (True,))),
            reserve_floor_soc=reserve_floor_soc(self._read_automation_config(), met),
        )
        self.evaluate(dt_util.now())

    # -- what the executor and the schedule report ------------------------------

    def set_execution(self, enabled: bool) -> None:
        """Execution was switched off, or its enabling reconcile has succeeded."""
        if enabled == self._execution_on:
            return
        self._execution_on = enabled
        self._stored = None
        if self._target is None:
            return
        self._end_charge()
        self._session = SESSION_IDLE
        if not enabled:
            self._on_for_schedule = False
        elif self._switch_on and not self._on_for_schedule:
            self._session = SESSION_MANUAL
        self.evaluate(dt_util.now())

    def take_over_at_startup(
        self, now: datetime, *, slot_is_users: Callable[[str], bool]
    ) -> StartupTakeover | None:
        """The first look at the charger after a restart, once its switch is known.

        Until then nothing is permitted. Returns the solar charge that was
        running before the restart, if it still is and the slot is not the
        user's by now.
        """
        takeover = None
        stored = self._stored
        if stored is not None:
            charger = self._read_registry().get_appliance(stored.charger_id)
            switch_on = (
                False if charger is None else self._read_switch(charger.charge_entity_id)
            )
            if switch_on is None:
                return None
            self._stored = None
            if switch_on and not slot_is_users(stored.charger_id):
                takeover = StartupTakeover(
                    charger_id=stored.charger_id,
                    goes_on=self._target is not None
                    and (stored.charger_id, stored.vehicle_id)
                    == (self._target.charger.id, self._target.vehicle.id),
                )
        if self._ready or self._target is None or self._switch_on is None:
            return takeover
        self._ready = True
        if takeover is not None and takeover.charger_id == self._target.charger.id:
            if takeover.goes_on:
                self._session = SESSION_CHARGING
                self._sensors_due_at = now + STARTUP_SENSOR_WAIT
                if self._basis is None:
                    self._basis = startup_basis(self._target, self._optimizer, now)
                    self._basis_is_startup = True
            else:
                self._session = SESSION_STOPPING
        elif self._switch_on:
            self._session = SESSION_MANUAL
        return takeover

    def start_issued(self, charger_id: str, *, solar: bool) -> None:
        """The executor is about to switch the charger on, or takes it over on."""
        if not self._is_ours(charger_id):
            return
        now = self._monotonic(dt_util.now())
        self._end_charge()
        self._on_for_schedule = not solar
        if not solar:
            self._session = SESSION_IDLE
        else:
            self._session = SESSION_REQUESTED
            self._trial = self.permit.trial
            soc = self._battery["capacity"].at(now)
            self._reference = soc if self._loan is None else max(soc, self._loan)
            if self._switch_on:
                self._charger_came_on(now)
        self.evaluate(now)

    def start_finished(self, charger_id: str, *, solar: bool, ok: bool) -> None:
        """How a start ended. A failed one is followed by a stop."""
        if not self._is_ours(charger_id):
            return
        now = self._monotonic(dt_util.now())
        if not solar:
            self._on_for_schedule = ok
        elif not ok:
            self._pause(now, starts=True)
            self._stop_charge("start_failed")
        elif not self._trial:
            self._reset_pause()
        self.evaluate(now)

    def stop_issued(self, charger_id: str) -> None:
        if not self._is_ours(charger_id):
            return
        self._on_for_schedule = False
        if self._session in _RUNNING:
            self._stop_charge("stopped")
        self.evaluate(dt_util.now())

    def stop_finished(self, charger_id: str, *, ok: bool) -> None:
        if not self._is_ours(charger_id) or not ok:
            return
        if self._session == SESSION_STOPPING:
            self._session = SESSION_IDLE
            self._stop_reason = None
        self.evaluate(dt_util.now())

    def _is_ours(self, charger_id: str) -> bool:
        return self._target is not None and self._target.charger.id == charger_id

    # -- decision --------------------------------------------------------------

    def evaluate(self, now: datetime) -> None:
        """Re-decide, commit what the session makes of it, announce a new permit."""
        if self._target is None:
            return
        now = self._now = self._monotonic(now)
        self._roll_day(now)
        self._step_surplus(now)
        self._track_surplus(now)
        soc = self._battery["capacity"].at(now)
        if soc is not None and self._loan is not None and level_reached(soc, self._loan):
            self._loan = None

        permit = self._decide(now)
        if self._session in _RUNNING and not permit.may_stay:
            if permit.reason == REASON_TRIAL_FAILED:
                self._pause(now, starts=False)
            _LOGGER.debug("Solar charge stops: %s", permit.reason)
            self._stop_charge(permit.reason)
            permit = self._decide(now)
        elif self._session in _RUNNING:
            if self._trial_until is not None and now >= self._trial_until:
                self._trial = False
                self._trial_until = None
                self._reset_pause()
                if self._session == SESSION_TRIAL:
                    self._session = SESSION_CHARGING
            if (
                self._session != SESSION_SUSPENDED
                and soc is not None
                and (self._reference is None or soc > self._reference)
                and (self._surplus_covers or self._reference is None)
            ):
                self._reference = soc
        self._publish(permit)

    def _decide(self, now: datetime) -> SolarChargePermit:
        return solar_charge_decision(self._basis, self.snapshot(now))

    def _publish(self, permit: SolarChargePermit) -> None:
        previous, self.permit = self.permit, permit
        if (permit.may_start, permit.may_stay) != (previous.may_start, previous.may_stay):
            self._request_reconcile(reason=REPLAN_REASON)
        if (
            self._planned is not None
            and permit.may_start != self._planned
            and permit.may_start != self._last_requested
        ):
            self._last_requested = permit.may_start
            self._replan()

    def _replan(self) -> None:
        self._hass.async_create_task(self._request_replan(reason=REPLAN_REASON))

    def _monotonic(self, now: datetime) -> datetime:
        return now if self._now is None else max(now, self._now)

    # -- session -----------------------------------------------------------------

    def _roll_day(self, now: datetime) -> None:
        today = dt_util.as_local(now).date()
        if self._day is not None and today != self._day:
            self._loan = None
            self._reset_pause()
        self._day = today

    def _end_charge(self) -> None:
        """Close the running charge: what it took from the battery is a loan."""
        soc = self._battery["capacity"].value
        if (
            self._reference is not None
            and soc is not None
            and not level_reached(soc, self._reference)
        ):
            self._loan = self._reference
        self._reference = None
        self._trial = False
        self._trial_until = None
        self._sensors_due_at = None
        if self._basis_is_startup:
            self._basis = None
            self._basis_is_startup = False

    def _stop_charge(self, reason: str) -> None:
        self._end_charge()
        self._session = SESSION_STOPPING
        self._stop_reason = reason

    def _charger_came_on(self, now: datetime) -> None:
        if self._trial:
            self._session = SESSION_TRIAL
            if self._trial_until is None:
                self._trial_until = now + TRIAL_FOR
        else:
            self._session = SESSION_CHARGING

    def _pause(self, now: datetime, *, starts: bool) -> None:
        """Wait before the next trial, and after a failed start before any start."""
        until = now + PAUSES[min(self._failures, len(PAUSES) - 1)]
        self._failures += 1
        self._next_trial_at = until
        if starts:
            self._next_start_at = until

    def _reset_pause(self) -> None:
        self._failures = 0
        self._next_start_at = None
        self._next_trial_at = None

    # -- sensors -----------------------------------------------------------------

    @callback
    def _on_state_changed(self, event: Any) -> None:
        entity_id = event.data["entity_id"]
        state = event.data.get("new_state")
        now = self._monotonic(dt_util.now())
        reading = self._readings.get(entity_id)
        if reading is not None:
            reading.update(state, now)
        elif entity_id == self._target.charger.charge_entity_id:
            self._on_switch(self._read_switch(entity_id), now)
        else:
            self._on_car(self._read_run_mode(), self._read_charge_limit())
        self.evaluate(now)

    def _on_switch(self, switch_on: bool | None, now: datetime) -> None:
        if switch_on is None or switch_on == self._switch_on:
            return
        self._switch_on = switch_on
        if not self._execution_on or not self._ready:
            return
        if switch_on:
            if self._session == SESSION_SUSPENDED:
                # The slot it went off in may be over since the last look: then
                # the rules of a start decide first whether it may go on.
                self.evaluate(now)
            if self._session in (SESSION_REQUESTED, SESSION_SUSPENDED):
                self._charger_came_on(now)
            elif self._session == SESSION_IDLE and not self._on_for_schedule:
                self._session = SESSION_MANUAL
            return
        self._on_for_schedule = False
        if self._session in (SESSION_TRIAL, SESSION_CHARGING):
            self._session = SESSION_SUSPENDED
            self._banned_slot_id = _slot_id(now)
        elif self._session == SESSION_MANUAL:
            self._session = SESSION_IDLE

    def _on_car(self, run_mode: str | None, charge_limit: float | None) -> None:
        """A car plugged in or out, or another charge limit, changes the expected slots."""
        connected = run_mode != "no_car"
        was_connected = self._run_mode != "no_car"
        limit_changed = charge_limit != self._charge_limit
        self._run_mode = run_mode
        self._charge_limit = charge_limit
        if connected == was_connected and not limit_changed:
            return
        if connected:
            self._reset_pause()
        self._replan()

    def _read_switch(self, entity_id: str) -> bool | None:
        state = self._hass.states.get(entity_id)
        if state is None or state.state in _UNAVAILABLE:
            return None
        return is_switch_on(state.state)

    def _read_run_mode(self) -> str | None:
        """What the run mode says about the car; the last answer while it says nothing."""
        entity_id = None if self._telemetry is None else self._telemetry.entities.get("run_mode")
        state = self._hass.states.get(entity_id) if entity_id else None
        if state is None or state.state in _UNAVAILABLE:
            return self._run_mode
        condition = run_mode_condition(self._hass, self._telemetry)
        return None if condition is None else condition["kind"]

    def _read_charge_limit(self) -> float | None:
        entity_id = self._target.vehicle.charge_limit_entity_id
        limit = _state_number(self._hass.states.get(entity_id)) if entity_id else None
        return self._charge_limit if limit is None else limit

    def _step_surplus(self, now: datetime) -> None:
        """Solar - (house - charger) from ``now`` on, if it changed, for the rolling mean."""
        solar, house = self._solar.at(now), self._house.at(now)
        if solar is None or house is None:
            return
        # A charger that reports no power counts as drawing none: the surplus
        # then reads low, which ends a charge rather than prolonging it.
        surplus = solar - house + (self._charger.at(now) or 0.0)
        steps = self._surplus_steps
        if steps and steps[-1][0] == now:
            steps.pop()
        if not steps or steps[-1][1] != surplus:
            steps.append((now, surplus))
        while len(steps) > 1 and steps[1][0] <= now - SURPLUS_WINDOW:
            steps.popleft()

    def _mean_surplus(self, now: datetime) -> float | None:
        if self._solar.at(now) is None or self._house.at(now) is None:
            return None
        steps = self._surplus_steps
        if not steps:
            return None
        window_start = max(steps[0][0], now - SURPLUS_WINDOW)
        span = (now - window_start).total_seconds()
        if span <= 0:
            return steps[-1][1]
        total = 0.0
        end = now
        for start, surplus in reversed(steps):
            begin = max(start, window_start)
            total += surplus * (end - begin).total_seconds()
            end = begin
            if begin == window_start:
                break
        return round(total / span, 1)

    def _track_surplus(self, now: datetime) -> None:
        surplus = self._mean_surplus(now)
        if surplus is None:
            # The next reading starts a new mean, not one across the gap.
            self._surplus_steps.clear()
        covers = None if surplus is None else surplus >= self._target.minimum_w
        if covers != self._surplus_covers:
            self._surplus_covers = covers
            self._surplus_since = now


def _slot_id(now: datetime) -> str:
    return format_slot_id(build_horizon_start(now))
