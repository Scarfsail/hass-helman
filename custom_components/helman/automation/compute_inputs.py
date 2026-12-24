"""Run-invariant, hass-free inputs for the forecast/automation compute path.

The automation pipeline reads a handful of live values (battery SoC, recorder
actual history, EV remaining capacity) that are fixed for the duration of one
run — only the schedule document mutates between optimizer iterations. Gathering
them once on the event loop into this immutable container lets the compute path
(forecast rebuild + optimizer loop) run pure and off-loop.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from ..appliances.state import AppliancesRuntimeRegistry
    from ..battery_state import BatteryLiveState


@dataclass(frozen=True)
class CustomConditionResult:
    """Outcome of one ``custom`` condition entry inside a condition group.

    ``met`` is fail-closed: an entry that could not be built or that raised while
    evaluating reports ``met=False``. ``errored`` is what makes that case
    distinguishable from a condition that plainly evaluated to false — the
    aggregate keeps treating both as not met, but an explanation can tell them
    apart.
    """

    met: bool
    errored: bool = False


@dataclass(frozen=True)
class CustomConditionGroupResult:
    """Per-entry ``custom`` results for one condition group, plus the aggregate.

    ``met`` is the AND over ``entries`` (and ``True`` for a group with no custom
    conditions), i.e. exactly the bool this group contributes to
    ``ComputeInputs.condition_met_by_optimizer_id``.
    """

    index: int
    met: bool
    errored: bool = False
    entries: tuple[CustomConditionResult, ...] = ()


@dataclass(frozen=True)
class EvHoldLiveState:
    """What is physically happening now, for the current slot of an EV battery hold.

    Built by :meth:`..ev_hold_watcher.EvHoldWatcher.snapshot` with the sensor
    grace period already applied, so a short dip or outage reads as no change.
    The current slot reads only this, never the schedule or the forecast.
    """

    #: Whether each tracked charger counts as charging, grace included.
    charging_by_charger_id: dict[str, bool] = field(default_factory=dict)
    #: Live solar power in W, the last known value within the grace period;
    #: ``None`` when unknown.
    solar_w: float | None = None
    #: The chargers that count as charging only because their grace period has
    #: not run out. Explanation only: the decision reads ``charging_by_charger_id``.
    in_grace_charger_ids: frozenset[str] = frozenset()


#: What the solar charge the watcher follows is doing. See
#: :mod:`.ev_solar_watcher` for the transitions.
SESSION_IDLE = "idle"
#: A start was issued and the charger is not on yet.
SESSION_REQUESTED = "requested"
SESSION_TRIAL = "trial"
SESSION_CHARGING = "charging"
#: Off without a stop from Helman: no start until the slot ends.
SESSION_SUSPENDED = "suspended"
#: No longer permitted, or stopped: over once the executor's stop succeeded.
SESSION_STOPPING = "stopping"
#: A charge somebody else started.
SESSION_MANUAL = "manual"


@dataclass(frozen=True)
class EvSolarLiveState:
    """What ``ev_solar_charging`` decides the current slot from besides the plan.

    Built by :meth:`..ev_solar_watcher.EvSolarWatcher.snapshot`, with the sensor
    grace period already applied: a value is ``None`` once its sensor has been
    gone for longer than that.
    """

    now: datetime | None = None
    #: ``False`` while execution is off, while it is being switched on, and after
    #: a restart until the executor has looked at the charger.
    active: bool = False
    session: str = SESSION_IDLE
    #: Whether the running or requested charge is a trial.
    trial: bool = False
    trial_until: datetime | None = None
    #: Why a ``stopping`` charge stops.
    stop_reason: str | None = None
    solar_w: float | None = None
    #: Rolling mean of solar - (house - charger).
    surplus_w: float | None = None
    #: Since when ``surplus_w`` is on its present side of the charger's minimum.
    surplus_since: datetime | None = None
    battery_soc: float | None = None
    battery_min_soc: float | None = None
    battery_max_soc: float | None = None
    #: What the charger's run mode says (``no_car``, ``fault``, ...); ``None`` when
    #: it reports none.
    run_mode: str | None = None
    #: What the car still takes up to its charge limit; ``None`` when unknown.
    vehicle_remaining_kwh: float | None = None
    #: The battery level the running charge may bridge down from.
    reference_soc: float | None = None
    #: The reference of a charge that ended below it, until the battery is back.
    loan_soc: float | None = None
    #: No start in this slot any more.
    banned_slot_id: str | None = None
    next_start_at: datetime | None = None
    next_trial_at: datetime | None = None
    #: A charge taken over after a restart waits this long for its sensors.
    sensors_due_at: datetime | None = None


@dataclass(frozen=True)
class ComputeInputs:
    """Immutable snapshot of the I/O-derived inputs a forecast rebuild needs.

    Contains only plain data / read-only values — no ``hass`` reference — so it
    is safe to pass across the executor boundary.
    """

    battery_live_state: "BatteryLiveState | None" = None
    # The registry the run computes against, pinned on the loop with everything
    # else. The registry holder refreshes ``current`` whenever a climate
    # entity's capabilities are re-resolved, which several loop-side request
    # handlers do; a compute path reading the attribute from a worker could
    # otherwise cost the projection against one version of an appliance and
    # optimize against another within a single run.
    appliances_registry: "AppliancesRuntimeRegistry | None" = None
    battery_actual_history: list[dict[str, Any]] = field(default_factory=list)
    vehicle_remaining_capacity_kwh_by_vehicle_id: dict[str, float | None] = field(
        default_factory=dict
    )
    # Per-optimizer execution-condition results, evaluated once per run against
    # current live state (fail-closed on error): per condition group, one result
    # per ``custom`` entry plus an ``errored`` flag. Frozen here so the pure
    # optimizer loop can read it without touching ``hass``. Absent id == not
    # evaluated, so every group counts as met. Scheduling reads the per-group
    # aggregate, :attr:`condition_met_by_optimizer_id`; the detail exists so an
    # explanation can name which custom condition failed, and whether it failed
    # or blew up.
    custom_condition_results_by_optimizer_id: dict[
        str, tuple[CustomConditionGroupResult, ...]
    ] = field(default_factory=dict)
    # Which appliances are running as part of helman's plan for the current
    # slot at the moment the run started: running by the same definition the
    # recorder runtime query uses, with a committed enabled action in the
    # stored current slot, and not flagged as a manual run. Read by
    # ``appliance_runtime`` to keep an in-flight run in the plan; see
    # ``OptimizationContext.appliance_active_by_id``.
    appliance_active_by_id: dict[str, bool] = field(default_factory=dict)
    # The EV battery hold's live charger and solar readings at the moment the
    # run started. See ``OptimizationContext.ev_hold_live``.
    ev_hold_live: EvHoldLiveState = field(default_factory=EvHoldLiveState)
    # The solar charge's live state at the moment the run started. See
    # ``OptimizationContext.ev_solar_live``.
    ev_solar_live: EvSolarLiveState = field(default_factory=EvSolarLiveState)
    # The highest battery level an enabled ``battery_reserve`` group whose
    # ``custom`` conditions are met keeps back; ``None`` without one.
    battery_reserve_floor_soc: float | None = None

    @property
    def condition_met_by_optimizer_id(self) -> dict[str, tuple[bool, ...]]:
        """The per-group bool each optimizer gates on, folded from the results."""
        return condition_met_map(self.custom_condition_results_by_optimizer_id)


def condition_met_map(
    results: Mapping[str, tuple[CustomConditionGroupResult, ...]],
) -> dict[str, tuple[bool, ...]]:
    """Fold per-entry custom results to the per-group bool the optimizers gate on."""
    return {
        optimizer_id: tuple(group.met for group in groups)
        for optimizer_id, groups in results.items()
    }
