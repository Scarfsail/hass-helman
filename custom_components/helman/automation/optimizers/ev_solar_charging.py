"""``ev_solar_charging`` optimizer.

Charge the car from the solar surplus the house battery does not need. Measured
sun decides the current slot; the forecast only protects the battery and shows
when charging is expected later.

:func:`solar_charge_decision` is the one interpretation of "may the car charge
now". It is pure: the frozen :class:`SolarChargeBasis` holds what one plan fixes,
:class:`..compute_inputs.EvSolarLiveState` what is happening now. The watcher
(:mod:`..ev_solar_watcher`) calls it on every sensor change and turns the answer
into the executor's permit; the optimizer calls it for the current slot, so the
schedule cannot show a charge the permit denies.

Later slots are what the forecast expects: ordinary actions, so the forecasts
and the appliances lower in the list count them. They only start when the
permit allows it.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, Mapping

from homeassistant.util import dt as dt_util

from ...appliances.ev_charger import EvChargerApplianceRuntime, EvVehicleRuntime
from ...appliances.projection_builder import (
    build_appliance_projection_plan,
    build_projection_input_bundle,
)
from ...const import (
    EV_SOLAR_CHARGING_KIND,
    SCHEDULE_ACTION_STOP_EXPORT,
    SCHEDULE_SLOT_MINUTES,
)
from ...controllables.spec import CONTROLLABLE_KIND_EV_CHARGER
from ...scheduling.schedule import (
    ScheduleDocument,
    SlotAction,
    build_horizon_start,
    format_slot_id,
    inverter_action,
    iter_horizon_slot_ids,
    parse_slot_id,
    strip_candidate_actions,
)
from ..base import ScheduleWriter
from ..compute_inputs import (
    SESSION_CHARGING,
    SESSION_IDLE,
    SESSION_MANUAL,
    SESSION_STOPPING,
    SESSION_SUSPENDED,
    EvSolarLiveState,
)
from ..conditions.evaluation import custom_met_by_group
from ..explain import STATE_FALSE, STATE_NOT_EVALUATED, STATE_TRUE
from ..fields import OptimizerConfigError
from ..ownership import is_user_owned
from ..rails import (
    canonical_bucket_start,
    next_local_midnight,
    read_available_surplus_by_bucket,
    read_clipped_surplus_by_bucket,
    read_export_price_by_bucket,
    read_optional_float,
    read_price_by_bucket,
)
from ..trace import NULL_TRACE

if TYPE_CHECKING:
    from ...appliances.state import AppliancesRuntimeRegistry
    from ..config import AutomationConfig, OptimizerInstanceConfig
    from ..snapshot import OptimizationSnapshot
    from ..trace import OptimizerTrace

KIND = EV_SOLAR_CHARGING_KIND

#: How long the surplus has to cover the minimum before a charge starts.
START_SURPLUS_FOR = timedelta(minutes=2)
#: How long a charge that still owes the battery a bridge may go without sun.
LOAN_BRIDGE_FOR = timedelta(seconds=60)
#: Forecast surplus over the energy the battery still needs: spare to start
#: with, none to continue, so the forecast does not flap the charge.
REFILL_FACTOR_START = 1.2
REFILL_FACTOR_CONTINUE = 1.0
#: A battery level counts as reached this many points below it.
LEVEL_REACHED_WITHIN = 1.0

GATE_EXPORT_PRICE = "export_price"
GATE_CAR_CONNECTED = "car_connected"
GATE_BATTERY_FIRST = "battery_first"
GATE_LIVE_SUN = "live_sun"
GATE_EXPECTED_SURPLUS = "expected_surplus"

#: A trial ran its time and the surplus still does not cover the minimum.
REASON_TRIAL_FAILED = "trial_failed"

_SLOT = timedelta(minutes=SCHEDULE_SLOT_MINUTES)
_PRICE_WINDOW = timedelta(hours=24)


@dataclass(frozen=True)
class SolarChargeSlot:
    """What the plan fixes for one slot the permit may cover."""

    slot_id: str
    user_owned: bool = False
    price_ok: bool = True
    #: The inverter's action in the slot is an executable ``stop_export``.
    stop_export: bool = False


@dataclass(frozen=True)
class SolarChargeBasis:
    """What the live decision depends on besides live state, fixed for one plan."""

    #: The plan's own slot and the next one: without a newer plan the permit
    #: ends with them.
    slots: tuple[SolarChargeSlot, ...]
    minimum_w: float
    cloud_tolerance_pct: float
    battery_target_soc: float
    min_solar_w: float
    custom_met: bool = True
    reserve_floor_soc: float | None = None
    battery_capacity_kwh: float | None = None
    charge_efficiency: float = 1.0
    #: ``(start, end, kWh)`` of the forecast surplus the battery could take;
    #: ``None`` when there is no forecast.
    surplus_by_bucket: tuple[tuple[datetime, datetime, float], ...] | None = None

    def slot_at(self, now: datetime) -> SolarChargeSlot | None:
        slot_id = format_slot_id(build_horizon_start(now))
        return next((slot for slot in self.slots if slot.slot_id == slot_id), None)

    def remaining_surplus_kwh(self, now: datetime) -> float | None:
        """The forecast surplus after ``now`` until local midnight."""
        if self.surplus_by_bucket is None:
            return None
        midnight = next_local_midnight(now)
        return sum(
            kwh * ((end - max(start, now)) / (end - start))
            for start, end, kwh in self.surplus_by_bucket
            if end > now and start < midnight
        )


@dataclass(frozen=True)
class SolarChargePermit:
    """May a solar charge start, and may the running one stay."""

    may_start: bool = False
    may_stay: bool = False
    reason: str = "no_plan"
    #: A start under this permit is a trial.
    trial: bool = False


def level_reached(soc: float, level: float) -> bool:
    return soc >= level - LEVEL_REACHED_WITHIN


def solar_charge_decision(
    basis: SolarChargeBasis | None, live: EvSolarLiveState
) -> SolarChargePermit:
    """Whether the car may start, or go on, charging from the sun right now."""
    if not live.active or live.now is None:
        return SolarChargePermit(reason="execution_off")
    if live.session == SESSION_MANUAL:
        return SolarChargePermit(reason="manual_run")
    if live.session == SESSION_STOPPING:
        return SolarChargePermit(reason=live.stop_reason or "stopping")
    slot = None if basis is None else basis.slot_at(live.now)
    if basis is None or slot is None:
        return SolarChargePermit(reason="no_plan")
    closed_gate = _closed_gate(basis, slot, live)
    if closed_gate is not None:
        return SolarChargePermit(reason=closed_gate)
    if not _sensors_known(live):
        waiting = (
            live.session == SESSION_CHARGING
            and live.sensors_due_at is not None
            and live.now < live.sensors_due_at
        )
        return SolarChargePermit(waiting, waiting, "sensors_unknown")
    if live.battery_soc <= _floor(basis, live):
        return SolarChargePermit(reason="battery_floor")

    if live.session == SESSION_IDLE:
        return _start(basis, slot, live)
    if (
        live.session == SESSION_SUSPENDED
        and live.banned_slot_id != slot.slot_id
        and not _trial_failed(basis, live)
    ):
        # The slot it went off in is over: it goes on only as a new start.
        return _start(basis, slot, live)
    stays, reason = _stay(basis, live)
    if stays and live.session == SESSION_SUSPENDED:
        return SolarChargePermit(may_stay=True, reason="stopped_in_slot")
    return SolarChargePermit(stays, stays, reason)


def _closed_gate(
    basis: SolarChargeBasis, slot: SolarChargeSlot, live: EvSolarLiveState
) -> str | None:
    """The first gate that forbids both a start and a running charge."""
    if not basis.custom_met:
        return "custom_not_met"
    if slot.user_owned:
        return "slot_taken"
    if not slot.price_ok:
        return "export_price"
    if live.run_mode in ("no_car", "fault"):
        return live.run_mode
    if live.vehicle_remaining_kwh is not None and live.vehicle_remaining_kwh <= 0:
        return "car_full"
    return None


def _sensors_known(live: EvSolarLiveState) -> bool:
    return None not in (
        live.solar_w,
        live.surplus_w,
        live.battery_soc,
        live.battery_min_soc,
        live.battery_max_soc,
    )


def _floor(basis: SolarChargeBasis, live: EvSolarLiveState) -> float:
    return max(live.battery_min_soc, basis.reserve_floor_soc or 0.0)


def _target(basis: SolarChargeBasis, live: EvSolarLiveState) -> float:
    return min(basis.battery_target_soc, live.battery_max_soc)


def battery_taken_care_of(
    basis: SolarChargeBasis, live: EvSolarLiveState, *, factor: float
) -> bool | None:
    """The target is reached, or today's forecast surplus covers what is missing.

    ``None`` when it is not known: no forecast, or no battery capacity.
    """
    target = _target(basis, live)
    if level_reached(live.battery_soc, target):
        return True
    remaining_kwh = basis.remaining_surplus_kwh(live.now)
    if remaining_kwh is None or basis.battery_capacity_kwh is None:
        return None
    need_kwh = (
        (target - live.battery_soc)
        / 100
        * basis.battery_capacity_kwh
        / basis.charge_efficiency
    )
    return remaining_kwh >= factor * need_kwh


def _start(
    basis: SolarChargeBasis, slot: SolarChargeSlot, live: EvSolarLiveState
) -> SolarChargePermit:
    def refused(reason: str) -> SolarChargePermit:
        return SolarChargePermit(reason=reason)

    if live.banned_slot_id == slot.slot_id:
        return refused("stopped_in_slot")
    if live.next_start_at is not None and live.now < live.next_start_at:
        return refused("start_pause")
    if live.solar_w < basis.min_solar_w:
        return refused("solar_low")
    if live.surplus_w >= basis.minimum_w:
        if not battery_taken_care_of(basis, live, factor=REFILL_FACTOR_START):
            return refused("battery_first")
        if (
            live.surplus_since is not None
            and live.now - live.surplus_since >= START_SURPLUS_FOR
        ):
            return SolarChargePermit(True, True, "surplus")
    # The inverter throttles the panels to what the house takes, so the surplus
    # cannot be measured: try and see.
    if not slot.stop_export or not level_reached(live.battery_soc, live.battery_max_soc):
        return refused("surplus_low")
    if live.next_trial_at is not None and live.now < live.next_trial_at:
        return refused("trial_pause")
    return SolarChargePermit(True, True, "trial", trial=True)


def _trial_over(live: EvSolarLiveState) -> bool:
    return live.trial_until is not None and live.now >= live.trial_until


def _trial_failed(basis: SolarChargeBasis, live: EvSolarLiveState) -> bool:
    return live.trial and _trial_over(live) and live.surplus_w < basis.minimum_w


def _stay(basis: SolarChargeBasis, live: EvSolarLiveState) -> tuple[bool, str]:
    has_surplus = live.surplus_w >= basis.minimum_w
    if _trial_failed(basis, live):
        return False, REASON_TRIAL_FAILED
    if live.trial and not _trial_over(live):
        return True, "trial"
    if live.solar_w < basis.min_solar_w:
        return False, "solar_low"
    if has_surplus:
        # Unknown does not end a charge that started when it was known.
        if battery_taken_care_of(basis, live, factor=REFILL_FACTOR_CONTINUE) is False:
            return False, "battery_first"
        return True, "surplus"
    if live.loan_soc is not None:
        if (
            live.surplus_since is not None
            and live.now - live.surplus_since >= LOAN_BRIDGE_FOR
        ):
            return False, "loan"
        return True, "bridging"
    reference = live.battery_soc if live.reference_soc is None else live.reference_soc
    if live.battery_soc <= reference - basis.cloud_tolerance_pct:
        return False, "bridge_limit"
    return True, "bridging"


def reserve_floor_soc(
    config: "AutomationConfig", condition_met: Mapping[str, tuple[bool, ...]]
) -> float | None:
    """The highest reserve among the met groups of the enabled ``battery_reserve``s."""
    floors = [
        group.condition_values["reserve_floor_soc"]
        for optimizer in config.enabled_system_optimizers
        if optimizer.kind == "battery_reserve"
        for group, met in zip(
            optimizer.conditions,
            condition_met.get(optimizer.id, (True,) * len(optimizer.conditions)),
        )
        if met and group.condition_values.get("reserve_floor_soc") is not None
    ]
    return max(floors, default=None)


@dataclass(frozen=True)
class SolarChargeTarget:
    """The charger and the car, with the action a solar charge runs."""

    charger: EvChargerApplianceRuntime
    vehicle: EvVehicleRuntime
    use_mode: str
    eco_gear: str

    @property
    def minimum_w(self) -> float:
        return self.charger.eco_gear_min_power_kw_by_id[self.eco_gear] * 1000

    @property
    def action(self) -> dict[str, Any]:
        return {
            "charge": True,
            "vehicleId": self.vehicle.id,
            "useMode": self.use_mode,
            "ecoGear": self.eco_gear,
        }


def resolve_solar_charge_target(
    config: "OptimizerInstanceConfig",
    *,
    appliance_registry: "AppliancesRuntimeRegistry",
    path: str,
) -> SolarChargeTarget:
    """Turn ``target`` into the charger, its car and its lowest surplus setting."""
    charger_id = config.target["controllable_id"]
    charger = appliance_registry.get_appliance(charger_id)
    if charger is None or charger.kind != CONTROLLABLE_KIND_EV_CHARGER:
        raise OptimizerConfigError(
            path=f"{path}.target.controllable_id",
            code="invalid_value",
            message=f"controllable {charger_id!r} is not a configured EV charger",
        )
    vehicle_id = config.target["vehicle_id"]
    vehicle = charger.get_vehicle(vehicle_id)
    if vehicle is None:
        raise OptimizerConfigError(
            path=f"{path}.target.vehicle_id",
            code="unknown_vehicle",
            message=f"EV charger {charger_id!r} has no vehicle {vehicle_id!r}",
        )
    use_mode = next(
        (mode.id for mode in charger.use_mode_configs if mode.behavior == "surplus_aware"),
        None,
    )
    if use_mode is None:
        raise OptimizerConfigError(
            path=f"{path}.target.controllable_id",
            code="surplus_mode_required",
            message=(
                f"EV charger {charger_id!r} has no use mode that follows the solar "
                "surplus (behavior surplus_aware)"
            ),
        )
    return SolarChargeTarget(
        charger=charger,
        vehicle=vehicle,
        use_mode=use_mode,
        eco_gear=min(charger.eco_gear_configs, key=lambda gear: gear.min_power_kw).id,
    )


def _params_basis(target: SolarChargeTarget, params: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "minimum_w": target.minimum_w,
        "cloud_tolerance_pct": params["cloud_tolerance_pct"],
        "battery_target_soc": params["battery_target_soc"],
        "min_solar_w": params["min_solar_w"],
    }


def startup_basis(
    target: SolarChargeTarget, config: "OptimizerInstanceConfig", now: datetime
) -> SolarChargeBasis:
    """What a charge taken over after a restart runs on until the first plan.

    Only the live rules and the settings: prices, forecast and reserve are not
    known yet, and unknown stops nothing.
    """
    slot_start = build_horizon_start(now)
    return SolarChargeBasis(
        slots=tuple(
            SolarChargeSlot(slot_id=format_slot_id(start))
            for start in (slot_start, slot_start + _SLOT)
        ),
        **_params_basis(target, config.conditions[0].params),
    )


def solar_charge_basis(
    snapshot: "OptimizationSnapshot",
    config: "OptimizerInstanceConfig",
    target: SolarChargeTarget,
) -> SolarChargeBasis:
    """The basis this run's plan decides the current slot from.

    Read from the snapshot *before* the optimizer's own placement: afterwards
    the car has taken the surplus.
    """
    context = snapshot.context
    met_by_group = custom_met_by_group(snapshot, config)
    # No system conditions, so one group owns every slot: the first met, else
    # the first (a candidate), as `Eligibility` resolves it.
    group = config.conditions[met_by_group.index(True) if any(met_by_group) else 0]
    slot_ids = iter_horizon_slot_ids(context.now)[:2]
    price_ok = _price_ok_by_slot(snapshot, group.params["export_price_margin"], slot_ids)
    max_charge_power_kw = context.battery_max_charge_power_kw
    clipped = read_clipped_surplus_by_bucket(
        snapshot,
        max_charge_power_kw=(
            float("inf") if max_charge_power_kw is None else max_charge_power_kw
        ),
    )
    return SolarChargeBasis(
        slots=tuple(
            _basis_slot(snapshot, target, slot_id, price_ok=price_ok[slot_id])
            for slot_id in slot_ids
        ),
        custom_met=any(met_by_group),
        reserve_floor_soc=context.battery_reserve_floor_soc,
        battery_capacity_kwh=context.battery_usable_capacity_kwh,
        charge_efficiency=context.battery_charge_efficiency or 1.0,
        surplus_by_bucket=tuple(
            (start, canonical_bucket_start(start) + _SLOT, kwh)
            for start, kwh in clipped
            if kwh > 0
        )
        if clipped
        else None,
        **_params_basis(target, group.params),
    )


def _basis_slot(
    snapshot: "OptimizationSnapshot",
    target: SolarChargeTarget,
    slot_id: str,
    *,
    price_ok: bool,
) -> SolarChargeSlot:
    actions = snapshot.schedule.slots.get(slot_id, {})
    inverter = inverter_action(actions)
    return SolarChargeSlot(
        slot_id=slot_id,
        user_owned=is_user_owned(actions.get(target.charger.id)),
        price_ok=price_ok,
        stop_export=(
            inverter.kind == SCHEDULE_ACTION_STOP_EXPORT and inverter.condition_met
        ),
    )


def _price_ok_by_slot(
    snapshot: "OptimizationSnapshot", margin: float, slot_ids: list[str]
) -> dict[str, bool]:
    """Whether selling a slot's sun pays no more than buying it back within a day.

    A missing export or import price passes: no price, no price rule.
    ``currentPrice`` is authoritative for the bucket containing now, as in
    ``_max_run_price_mask``.
    """
    context = snapshot.context
    export_by_bucket = read_export_price_by_bucket(snapshot)
    import_by_bucket = read_price_by_bucket(context.import_price_forecast)
    now_bucket = canonical_bucket_start(context.now)
    for prices, forecast in (
        (export_by_bucket, context.export_price_forecast),
        (import_by_bucket, context.import_price_forecast),
    ):
        current_price = read_optional_float(forecast.get("currentPrice"))
        if current_price is not None:
            prices[now_bucket] = current_price
    # In UTC: 24 hours of wall clock are 23 or 25 over a DST change.
    import_by_instant = [
        (dt_util.as_utc(bucket), price) for bucket, price in import_by_bucket.items()
    ]
    verdicts: dict[str, bool] = {}
    for slot_id in slot_ids:
        start = parse_slot_id(slot_id)
        start_utc = dt_util.as_utc(start)
        export_price = export_by_bucket.get(start)
        cheapest_import = min(
            (
                price
                for bucket, price in import_by_instant
                if start_utc <= bucket < start_utc + _PRICE_WINDOW
            ),
            default=None,
        )
        verdicts[slot_id] = (
            export_price is None
            or cheapest_import is None
            or export_price <= cheapest_import + margin
        )
    return verdicts


@dataclass(frozen=True)
class EvSolarChargingOptimizer:
    id: str
    target: SolarChargeTarget
    kind: str = KIND

    def optimize(
        self,
        snapshot: "OptimizationSnapshot",
        config: "OptimizerInstanceConfig",
        trace: "OptimizerTrace | None" = None,
    ) -> ScheduleDocument:
        trace = trace or NULL_TRACE
        target = self.target
        writer = ScheduleWriter.open(
            snapshot, config, trace, controllable_id=target.charger.id
        )
        context = snapshot.context
        live = context.ev_solar_live
        basis = solar_charge_basis(snapshot, config, target)
        permit = solar_charge_decision(basis, live)
        slot_ids = list(writer.eligibility.horizon_slot_ids)
        current_slot_id, next_slot_id = slot_ids[:2]
        price_ok = _price_ok_by_slot(
            snapshot, writer.eligibility.at(current_slot_id).params["export_price_margin"], slot_ids
        )
        car_connected = live.run_mode != "no_car"
        expected = self._expected_slot_ids(
            snapshot,
            [
                slot_id
                for slot_id in slot_ids[1:]
                if car_connected and price_ok[slot_id]
            ],
            charging_slot_ids=[
                slot_id
                for slot_id in (current_slot_id, next_slot_id)
                if permit.may_start and price_ok[slot_id]
            ],
        )

        for key, passed in (
            (GATE_CAR_CONNECTED, dict.fromkeys(slot_ids, car_connected)),
            (GATE_EXPORT_PRICE, price_ok),
        ):
            for state, wanted in ((STATE_TRUE, True), (STATE_FALSE, False)):
                trace.gate(
                    role="veto",
                    slot_ids=[slot_id for slot_id in slot_ids if passed[slot_id] is wanted],
                    key=key,
                    state=state,
                )
        if live.now is not None and _sensors_known(live):
            battery_ok = battery_taken_care_of(
                basis,
                live,
                factor=(
                    REFILL_FACTOR_START
                    if live.session == SESSION_IDLE
                    else REFILL_FACTOR_CONTINUE
                ),
            )
            trace.gate(
                role="veto",
                slot_ids=[current_slot_id],
                key=GATE_BATTERY_FIRST,
                state=(
                    STATE_NOT_EVALUATED
                    if battery_ok is None
                    else STATE_TRUE
                    if battery_ok
                    else STATE_FALSE
                ),
                params={"soc": live.battery_soc, "target": _target(basis, live)},
            )
        trace.gate(
            role="veto",
            slot_ids=[current_slot_id],
            key=GATE_LIVE_SUN,
            state=STATE_TRUE if permit.may_start else STATE_FALSE,
            params={
                "reason": permit.reason,
                "solarW": None if live.solar_w is None else round(live.solar_w),
                "surplusW": None if live.surplus_w is None else round(live.surplus_w),
                "minimumW": basis.minimum_w,
            },
        )
        for state, wanted in ((STATE_TRUE, True), (STATE_FALSE, False)):
            trace.gate(
                role="veto",
                slot_ids=[
                    slot_id
                    for slot_id in slot_ids[1:]
                    if (slot_id in expected) is wanted
                ],
                key=GATE_EXPECTED_SURPLUS,
                state=state,
            )

        if permit.may_start:
            writer.set(current_slot_id, target.action)
        for slot_id in slot_ids[1:]:
            if slot_id in expected:
                writer.set(slot_id, target.action)
        return writer.flush()

    def _expected_slot_ids(
        self,
        snapshot: "OptimizationSnapshot",
        open_slot_ids: list[str],
        *,
        charging_slot_ids: list[str],
    ) -> frozenset[str]:
        """The later slots the forecast expects the car to charge in.

        Where the surplus left after the battery covers the minimum, until the
        car is full. What each slot charges is the forecasts' own appliance
        projection, over the schedule with these slots added: it counts the rest
        of the current slot and the charges already scheduled, and gives a slot
        no energy once the car is full.
        """
        target = self.target
        context = snapshot.context
        surplus_by_bucket = read_available_surplus_by_bucket(snapshot) or {}
        slot_minimum_kwh = target.minimum_w / 1000 * (_SLOT / timedelta(hours=1))
        covered = [
            slot_id
            for slot_id in open_slot_ids
            if surplus_by_bucket.get(parse_slot_id(slot_id), 0.0) >= slot_minimum_kwh
        ]
        # The next slot goes on with a charge whatever the forecast says.
        carried_on = frozenset(charging_slot_ids).intersection(open_slot_ids)
        if not covered:
            return carried_on
        slots = {
            slot_id: dict(actions)
            for slot_id, actions in strip_candidate_actions(snapshot.schedule).slots.items()
        }
        for slot_id in (*charging_slot_ids, *covered):
            actions = slots.setdefault(slot_id, {})
            if not is_user_owned(actions.get(target.charger.id)):
                actions[target.charger.id] = SlotAction(
                    payload=target.action, set_by="automation"
                )
        projection = build_appliance_projection_plan(
            generated_at=context.now.isoformat(),
            registry=context.appliance_registry,
            schedule_document=ScheduleDocument(execution_enabled=True, slots=slots),
            inputs=build_projection_input_bundle(
                solar_forecast=context.solar_forecast,
                house_forecast=context.inputs.original_house_forecast,
                reference_time=context.now,
            ),
            hass=None,
            reference_time=context.now,
            when_active_hourly_energy_kwh_by_appliance_id=(
                context.when_active_hourly_energy_kwh_by_appliance_id
            ),
            vehicle_remaining_capacity_kwh_by_vehicle_id=(
                context.live.vehicle_remaining_capacity_kwh_by_vehicle_id
            ),
        )
        series = projection.appliances_by_id.get(target.charger.id)
        charged = {point.slot_id for point in (series.points if series else ())}
        return carried_on | charged.intersection(covered)


def build_ev_solar_charging_optimizer(
    config: "OptimizerInstanceConfig",
    *,
    appliance_registry: "AppliancesRuntimeRegistry",
    path: str,
    **_kwargs: Any,
) -> EvSolarChargingOptimizer:
    return EvSolarChargingOptimizer(
        id=config.id,
        target=resolve_solar_charge_target(
            config, appliance_registry=appliance_registry, path=path
        ),
    )
