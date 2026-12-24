"""``ev_solar_charging`` (#917): the live decision and the slots it plans.

The decision tests vary one fact of an otherwise permitted situation; the slot
tests run the optimizer over a snapshot built from forecast series.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timedelta
from unittest import TestCase

import pytest

from custom_components.helman.appliances.config import build_appliances_runtime_registry
from custom_components.helman.automation.compute_inputs import ComputeInputs, EvSolarLiveState
from custom_components.helman.automation.config import read_automation_config
from custom_components.helman.automation.optimizers.ev_solar_charging import (
    SolarChargeBasis,
    SolarChargeSlot,
    build_ev_solar_charging_optimizer,
    reserve_floor_soc,
    solar_charge_basis,
    solar_charge_decision,
)
from custom_components.helman.automation.input_bundle import AutomationInputBundle
from custom_components.helman.automation.pipeline import (
    DayContextResolver,
    run_optimizer_loop_pure,
)
from custom_components.helman.automation.snapshot import OptimizationSnapshot
from custom_components.helman.battery_state import BatteryLiveState
from custom_components.helman.const import DAY_CLASSIFICATIONS, MAX_FORECAST_DAYS
from custom_components.helman.forecast.assembly import build_automation_snapshot
from custom_components.helman.scheduling.schedule import (
    ScheduleAction,
    ScheduleDocument,
    SlotAction,
    iter_horizon_slot_ids,
)

from _fakes import _generic_appliance, ev_solar_config, make_optimization_context
from automation_trace_contract import (
    assert_trace_contract,
    explanation_rows,
    run_optimizer_with_trace,
)

NOW = datetime.fromisoformat("2026-03-20T11:07:00+01:00")
CURRENT, NEXT, THIRD, FOURTH = (
    f"2026-03-20T11:{minute}:00+01:00" for minute in ("00", "15", "30", "45")
)
CHARGE = {"charge": True, "vehicleId": "kona", "useMode": "ECO", "ecoGear": "6A"}


def _basis(**changes) -> SolarChargeBasis:
    slot_changes = {
        key: changes.pop(key)
        for key in ("user_owned", "price_ok", "stop_export")
        if key in changes
    }
    return replace(
        SolarChargeBasis(
            slots=(SolarChargeSlot(CURRENT, **slot_changes), SolarChargeSlot(NEXT)),
            minimum_w=1400,
            cloud_tolerance_pct=5,
            battery_target_soc=100,
            min_solar_w=100,
            battery_capacity_kwh=10,
            charge_efficiency=1.0,
            surplus_by_bucket=(),
        ),
        **changes,
    )


def _live(**changes) -> EvSolarLiveState:
    return replace(
        EvSolarLiveState(
            now=NOW,
            active=True,
            solar_w=4000,
            surplus_w=3000,
            surplus_since=NOW - timedelta(minutes=5),
            battery_soc=100,
            battery_min_soc=10,
            battery_max_soc=100,
            run_mode="waiting",
            vehicle_remaining_kwh=20,
        ),
        **changes,
    )


def _charging(**changes) -> EvSolarLiveState:
    return _live(**{"session": "charging", "reference_soc": 100, **changes})


#: Little sun, so nothing but the battery bridges.
CLOUD = {"surplus_w": -500, "solar_w": 900}


def _forecast(kwh: float) -> tuple:
    start = datetime.fromisoformat(THIRD)
    return ((start, start + timedelta(minutes=15), kwh),)


@pytest.mark.parametrize("live", [_live(), _charging()], ids=["start", "charging"])
@pytest.mark.parametrize(
    ("reason", "basis", "changes"),
    [
        ("custom_not_met", {"custom_met": False}, {}),
        ("slot_taken", {"user_owned": True}, {}),
        ("export_price", {"price_ok": False}, {}),
        ("no_car", {}, {"run_mode": "no_car"}),
        ("fault", {}, {"run_mode": "fault"}),
        ("car_full", {}, {"vehicle_remaining_kwh": 0}),
        ("battery_floor", {}, {"battery_soc": 10}),
        ("battery_floor", {"reserve_floor_soc": 40}, {"battery_soc": 40}),
        ("sensors_unknown", {}, {"battery_soc": None}),
        ("sensors_unknown", {}, {"solar_w": None}),
        ("sensors_unknown", {}, {"surplus_w": None}),
        ("no_plan", {}, {"now": NOW + timedelta(minutes=30)}),
        ("execution_off", {}, {"active": False}),
        ("manual_run", {}, {"session": "manual"}),
        ("solar_low", {}, {"solar_w": 99}),
    ],
)
def test_every_gate_alone_forbids_a_start_and_ends_a_charge(
    live, reason, basis, changes
) -> None:
    permit = solar_charge_decision(_basis(**basis), replace(live, **changes))

    assert (permit.may_start, permit.may_stay, permit.reason) == (False, False, reason)


@pytest.mark.parametrize(
    ("reason", "basis", "changes"),
    [
        # Permitted.
        ("surplus", {}, {}),
        ("surplus", {}, {"run_mode": None}),
        ("surplus", {}, {"vehicle_remaining_kwh": None}),
        ("surplus", {}, {"solar_w": 100, "surplus_w": 1400}),
        ("surplus", {}, {"surplus_since": NOW - timedelta(minutes=2)}),
        # The target counts as reached one point below it, also when the
        # battery's own maximum is the lower one.
        ("surplus", {}, {"battery_soc": 99}),
        ("surplus", {"battery_target_soc": 60}, {"battery_soc": 59}),
        ("surplus", {}, {"battery_soc": 89, "battery_max_soc": 90}),
        # 20 points of 10 kWh are missing: 2 kWh, 2.4 kWh with the spare.
        ("surplus", {"surplus_by_bucket": _forecast(2.4)}, {"battery_soc": 80}),
        # Refused.
        ("battery_first", {"surplus_by_bucket": _forecast(2.3)}, {"battery_soc": 80}),
        ("battery_first", {}, {"battery_soc": 98}),
        ("battery_first", {"battery_target_soc": 60}, {"battery_soc": 58}),
        ("battery_first", {"surplus_by_bucket": None}, {"battery_soc": 80}),
        ("surplus_low", {}, {"surplus_w": 1399}),
        ("surplus_low", {}, {"surplus_since": NOW - timedelta(seconds=119)}),
        ("stopped_in_slot", {}, {"banned_slot_id": CURRENT}),
        ("start_pause", {}, {"next_start_at": NOW + timedelta(minutes=1)}),
    ],
)
def test_start(reason, basis, changes) -> None:
    permit = solar_charge_decision(_basis(**basis), _live(**changes))

    assert permit.reason == reason
    assert permit.may_start is permit.may_stay is (reason == "surplus")
    assert not permit.trial


@pytest.mark.parametrize(
    ("stays", "reason", "basis", "changes"),
    [
        (True, "surplus", {}, {}),
        # The need alone, without the spare a start asks for.
        (True, "surplus", {"surplus_by_bucket": _forecast(2.0)}, {"battery_soc": 80}),
        (False, "battery_first", {"surplus_by_bucket": _forecast(1.9)}, {"battery_soc": 80}),
        (True, "surplus", {"surplus_by_bucket": None}, {"battery_soc": 80}),
        (True, "bridging", {}, {**CLOUD, "battery_soc": 95.5}),
        (False, "bridge_limit", {}, {**CLOUD, "battery_soc": 95}),
        (False, "bridge_limit", {"cloud_tolerance_pct": 0}, CLOUD),
        (True, "bridging", {"cloud_tolerance_pct": 20}, {**CLOUD, "battery_soc": 85}),
        (False, "battery_floor", {"reserve_floor_soc": 97}, {**CLOUD, "battery_soc": 97}),
        # A forecast that misses the target does not stop a bridge by itself.
        (True, "bridging", {}, {**CLOUD, "battery_soc": 96}),
        (False, "solar_low", {}, {**CLOUD, "solar_w": 99}),
        # Still owing the battery the last bridge: a minute, not a tolerance.
        (True, "bridging", {}, {**CLOUD, "loan_soc": 100, "battery_soc": 96,
                                "surplus_since": NOW - timedelta(seconds=59)}),
        (False, "loan", {}, {**CLOUD, "loan_soc": 100, "battery_soc": 96,
                             "surplus_since": NOW - timedelta(seconds=60)}),
        (True, "surplus", {"battery_target_soc": 90}, {"loan_soc": 100, "battery_soc": 96}),
    ],
)
def test_while_charging(stays, reason, basis, changes) -> None:
    permit = solar_charge_decision(_basis(**basis), _charging(**changes))

    assert (permit.may_stay, permit.reason) == (stays, reason)


TRIAL = {"solar_w": 200, "surplus_w": 0, "surplus_since": NOW - timedelta(minutes=30)}


@pytest.mark.parametrize(
    ("reason", "basis", "changes"),
    [
        ("trial", {"stop_export": True}, {}),
        ("trial", {"stop_export": True}, {"battery_soc": 89, "battery_max_soc": 90}),
        ("surplus_low", {"stop_export": False}, {}),
        ("surplus_low", {"stop_export": True, "battery_target_soc": 50}, {"battery_soc": 98}),
        ("solar_low", {"stop_export": True}, {"solar_w": 99}),
        ("trial_pause", {"stop_export": True}, {"next_trial_at": NOW + timedelta(seconds=1)}),
        ("stopped_in_slot", {"stop_export": True}, {"banned_slot_id": CURRENT}),
    ],
)
def test_trial_start(reason, basis, changes) -> None:
    permit = solar_charge_decision(_basis(**basis), _live(**{**TRIAL, **changes}))

    assert permit.reason == reason
    assert permit.may_start is permit.trial is (reason == "trial")


def test_a_measured_surplus_starts_an_ordinary_charge_not_a_trial() -> None:
    assert not solar_charge_decision(_basis(stop_export=True), _live()).trial


@pytest.mark.parametrize(
    ("stays", "reason", "changes"),
    [
        (True, "trial", {"trial_until": NOW + timedelta(seconds=1), "solar_w": 0}),
        (False, "export_price", {"trial_until": NOW + timedelta(seconds=1)}),
        (False, "trial_failed", {"trial_until": NOW}),
        (True, "surplus", {"trial_until": NOW, "surplus_w": 1400, "solar_w": 2000}),
    ],
)
def test_a_running_trial(stays, reason, changes) -> None:
    live = _charging(**{**TRIAL, "session": "trial", "trial": True, **changes})
    permit = solar_charge_decision(_basis(price_ok=reason != "export_price"), live)

    assert (permit.may_stay, permit.reason) == (stays, reason)


def test_a_suspended_charge_may_stay_but_not_start_until_its_slot_ends() -> None:
    live = _charging(session="suspended", banned_slot_id=CURRENT)
    in_slot = solar_charge_decision(_basis(), live)
    lost = solar_charge_decision(_basis(price_ok=False), live)
    later = replace(live, now=datetime.fromisoformat(NEXT))

    assert (in_slot.may_start, in_slot.may_stay) == (False, True)
    assert not lost.may_stay
    # Then only as a new start, by the rules of one.
    assert solar_charge_decision(_basis(), later).may_start
    assert not solar_charge_decision(_basis(), replace(later, surplus_w=0)).may_stay


def test_the_remaining_surplus_ends_at_midnight_and_leaves_out_what_has_passed() -> None:
    now = datetime.fromisoformat("2026-03-20T23:40:00+01:00")
    quarter = timedelta(minutes=15)
    start = datetime.fromisoformat("2026-03-20T23:30:00+01:00")
    basis = _basis(
        surplus_by_bucket=tuple(
            (start + index * quarter, start + (index + 1) * quarter, 3.0)
            for index in range(4)
        )
    )

    assert basis.remaining_surplus_kwh(now) == pytest.approx(1.0 + 3.0)


def test_the_reserve_floor_is_the_highest_among_the_met_groups() -> None:
    config = read_automation_config(
        ev_solar_config(
            system_optimizers=[
                {
                    "id": "reserve",
                    "kind": "battery_reserve",
                    "conditions": [{"reserve_floor_soc": 30}, {"reserve_floor_soc": 60}],
                },
                {
                    "id": "parked",
                    "enabled": False,
                    "kind": "battery_reserve",
                    "conditions": [{"reserve_floor_soc": 90}],
                },
            ]
        )
    )

    assert reserve_floor_soc(config, {}) == 60
    assert reserve_floor_soc(config, {"reserve": (True, False)}) == 30
    assert reserve_floor_soc(config, {"reserve": (False, False)}) is None


# -- slots ---------------------------------------------------------------------

CONFIG = ev_solar_config()
REGISTRY = build_appliances_runtime_registry(CONFIG)


def _points(values: dict[str, float]) -> list[dict]:
    return [{"timestamp": slot_id, "value": value} for slot_id, value in values.items()]


def _snapshot(
    *,
    live: EvSolarLiveState | None = None,
    solar_kwh: dict[str, float] | None = None,
    surplus_kwh: dict[str, float] | None = None,
    slots: dict | None = None,
    export_price: dict | None = None,
    import_price: dict | None = None,
    remaining_kwh: float | None = None,
    condition_met: bool = True,
) -> OptimizationSnapshot:
    """``surplus_kwh`` is what the battery leaves per slot; the house uses nothing."""
    slot_ids = iter_horizon_slot_ids(NOW)
    solar = {slot_id: (solar_kwh or surplus_kwh or {}).get(slot_id, 0.0) for slot_id in slot_ids}
    return OptimizationSnapshot(
        schedule=ScheduleDocument(execution_enabled=True, slots=slots or {}),
        adjusted_house_forecast={},
        battery_forecast={
            "status": "available",
            "series": [
                {
                    "timestamp": NOW.isoformat() if slot_id == CURRENT else slot_id,
                    "durationHours": 0.25,
                    "solarKwh": kwh,
                    "baselineHouseKwh": 0.0,
                }
                for slot_id, kwh in solar.items()
            ],
        },
        grid_forecast={
            "status": "available",
            "series": [
                {"timestamp": slot_id, "availableSurplusKwh": (surplus_kwh or {}).get(slot_id, 0.0)}
                for slot_id in slot_ids
            ],
        },
        context=make_optimization_context(
            now=NOW,
            battery_state=BatteryLiveState(8.0, 80.0, 10.0, 100.0, 10.0, 1.0, 10.0),
            battery_max_charge_power_kw=5,
            battery_charge_efficiency=1.0,
            appliance_registry=REGISTRY,
            ev_solar_live=live or _live(active=False),
            solar_forecast={
                "status": "available",
                "points": _points({slot_id: kwh * 1000 for slot_id, kwh in solar.items()}),
            },
            original_house_forecast={
                "status": "available",
                "currentSlot": {"timestamp": CURRENT, "nonDeferrable": {"value": 0.0}},
                "series": [
                    {"timestamp": slot_id, "nonDeferrable": {"value": 0.0}}
                    for slot_id in slot_ids[1:]
                ],
            },
            export_price_forecast=export_price,
            import_price_forecast=import_price,
            vehicle_remaining_capacity_kwh_by_vehicle_id={"kona": remaining_kwh},
            condition_met_by_optimizer_id={"ev-solar": (condition_met,)},
        ),
    )


def _run(snapshot: OptimizationSnapshot, **params):
    config = read_automation_config(ev_solar_config(**params)).appliance_optimizers[0]
    optimizer = build_ev_solar_charging_optimizer(
        config, appliance_registry=REGISTRY, path="automation"
    )
    result, trace = run_optimizer_with_trace(optimizer, snapshot, config, reference_time=NOW)
    assert_trace_contract(TestCase(), trace)
    charging = {
        slot_id: actions["garage-ev"]
        for slot_id, actions in result.slots.items()
        if "garage-ev" in actions
    }
    return charging, {row["slotId"]: row for row in explanation_rows(trace)["slots"]}


def _gates(row: dict) -> dict[str, str]:
    return {gate["key"]: gate["state"] for gate in row["gates"]}


SUNNY = {NEXT: 1.0, THIRD: 1.0, FOURTH: 1.0}


def test_expected_slots_follow_the_surplus_left_after_the_battery() -> None:
    charging, rows = _run(
        _snapshot(solar_kwh=SUNNY, surplus_kwh={NEXT: 0.0, THIRD: 0.35, FOURTH: 0.34})
    )

    assert set(charging) == {THIRD}
    assert charging[THIRD].payload == CHARGE
    assert charging[THIRD].optimizer == "ev_solar_charging"
    assert _gates(rows[THIRD])["expected_surplus"] == "true"
    assert _gates(rows[FOURTH])["expected_surplus"] == "false"


@pytest.mark.parametrize(
    ("remaining_kwh", "expected"),
    [(None, {NEXT, THIRD, FOURTH}), (1.5, {NEXT, THIRD}), (1.0, {NEXT}), (0.0, set())],
)
def test_expected_slots_end_when_the_car_is_full(remaining_kwh, expected) -> None:
    charging, _ = _run(_snapshot(surplus_kwh=SUNNY, remaining_kwh=remaining_kwh))

    assert set(charging) == expected


def test_a_charge_already_in_the_schedule_counts_toward_the_car_being_full() -> None:
    own = SlotAction(payload={"charge": True, "vehicleId": "kona", "useMode": "Fast"}, set_by="user")
    # The user's fast slot takes 11 kW for a quarter hour: 2.75 kWh.
    charging, _ = _run(
        _snapshot(surplus_kwh=SUNNY, slots={NEXT: {"garage-ev": own}}, remaining_kwh=3.0)
    )

    assert charging == {NEXT: own, THIRD: charging[THIRD]}


def test_the_rest_of_a_running_charges_slot_counts_too() -> None:
    # 8 minutes at the 1.4 kW gear are left of the current slot: 0.19 kWh.
    charging, _ = _run(
        _snapshot(live=_charging(), surplus_kwh=SUNNY, remaining_kwh=1.1)
    )

    assert set(charging) == {CURRENT, NEXT}


@pytest.mark.parametrize(
    "live",
    [_live(), _charging(), _charging(session="trial", trial=True, trial_until=NOW + timedelta(minutes=1))],
    ids=["start", "charging", "trial"],
)
def test_a_charge_now_goes_on_in_the_next_slot_without_any_forecast_sun(live) -> None:
    charging, rows = _run(_snapshot(live=live))

    assert {slot_id: action.payload for slot_id, action in charging.items()} == {
        CURRENT: CHARGE,
        NEXT: CHARGE,
    }
    assert _gates(rows[CURRENT])["live_sun"] == "true"


def test_no_current_slot_without_the_live_decision() -> None:
    charging, rows = _run(_snapshot(live=_live(solar_w=50.4, surplus_w=2999.6), surplus_kwh={CURRENT: 2.0, THIRD: 1.0}))

    assert set(charging) == {THIRD}
    [gate] = [gate for gate in rows[CURRENT]["gates"] if gate["key"] == "live_sun"]
    assert (gate["state"], gate["params"]["reason"]) == ("false", "solar_low")
    # Whole watts, as they are shown.
    assert (gate["params"]["solarW"], gate["params"]["surplusW"]) == (50, 3000)


def test_no_expected_slots_while_no_car_is_connected() -> None:
    charging, rows = _run(
        _snapshot(live=_live(active=False, run_mode="no_car"), surplus_kwh=SUNNY)
    )

    assert charging == {}
    assert _gates(rows[THIRD])["car_connected"] == "false"


def test_unmet_custom_conditions_place_candidates() -> None:
    charging, _ = _run(
        _snapshot(live=_live(), surplus_kwh=SUNNY, condition_met=False),
        conditions=[{"custom": [{"condition": "state", "entity_id": "input_boolean.x", "state": "on"}]}],
    )

    assert set(charging) == {NEXT, THIRD, FOURTH}
    assert not any(action.condition_met for action in charging.values())


EXPORT = {"points": _points({CURRENT: 2.0, NEXT: 2.6, THIRD: 2.0})}
IMPORT = {"points": _points({CURRENT: 5.0, FOURTH: 2.5})}


@pytest.mark.parametrize(
    ("expected", "changes", "params"),
    [
        ({CURRENT, THIRD}, {}, {}),
        ({CURRENT, NEXT, THIRD}, {}, {"export_price_margin": 0.1}),
        (set(), {}, {"export_price_margin": -0.6}),
        # The live price is the current slot's, whatever its point says.
        ({THIRD}, {"export_price": {**EXPORT, "currentPrice": 3.0}}, {}),
        # The live import price too: it is the cheapest the current slot sees.
        ({THIRD}, {"import_price": {**IMPORT, "currentPrice": 1.9}}, {}),
        # No price, no price rule.
        ({CURRENT, NEXT, THIRD}, {"export_price": None}, {}),
        ({CURRENT, NEXT, THIRD}, {"import_price": None}, {}),
    ],
)
def test_no_charge_while_selling_pays_more_than_buying_back(expected, changes, params) -> None:
    prices = {"export_price": EXPORT, "import_price": IMPORT, **changes}
    charging, _ = _run(
        _snapshot(live=_live(), surplus_kwh={NEXT: 1.0, THIRD: 1.0}, **prices), **params
    )

    assert set(charging) == expected


@pytest.mark.parametrize(
    ("now", "cheap_import", "price_ok"),
    [
        # Spring forward: 24 hours later the clock shows 13:00.
        ("2026-03-28T12:00:00+01:00", "2026-03-29T12:45:00+02:00", False),
        ("2026-03-28T12:00:00+01:00", "2026-03-29T13:00:00+02:00", True),
        # Fall back: it shows 11:00.
        ("2026-10-24T12:00:00+02:00", "2026-10-25T10:45:00+01:00", False),
        ("2026-10-24T12:00:00+02:00", "2026-10-25T11:00:00+01:00", True),
    ],
)
def test_the_price_window_is_24_real_hours_over_a_dst_change(now, cheap_import, price_ok) -> None:
    snapshot = _snapshot(
        export_price={"points": _points({now: 2.0})},
        import_price={"points": _points({now: 5.0, cheap_import: 1.0})},
    )
    snapshot = replace(
        snapshot, context=replace(snapshot.context, now=datetime.fromisoformat(now))
    )
    config = read_automation_config(CONFIG).appliance_optimizers[0]
    optimizer = build_ev_solar_charging_optimizer(
        config, appliance_registry=REGISTRY, path="automation"
    )

    assert solar_charge_basis(snapshot, config, optimizer.target).slots[0].price_ok is price_ok


def test_the_basis_reads_the_slots_and_the_inverter_plan() -> None:
    def stop_export(condition_met: bool) -> SlotAction:
        return SlotAction(
            payload=ScheduleAction(kind="stop_export"),
            set_by="automation",
            condition_met=condition_met,
        )

    config = read_automation_config(CONFIG).appliance_optimizers[0]
    optimizer = build_ev_solar_charging_optimizer(
        config, appliance_registry=REGISTRY, path="automation"
    )
    own = SlotAction(payload={"charge": False}, set_by="user")
    basis = solar_charge_basis(
        _snapshot(
            slots={
                CURRENT: {"inverter": stop_export(True)},
                NEXT: {"inverter": stop_export(False), "garage-ev": own},
            },
            solar_kwh={THIRD: 9.0},
        ),
        config,
        optimizer.target,
    )

    assert basis.slots == (
        SolarChargeSlot(CURRENT, stop_export=True),
        SolarChargeSlot(NEXT, user_owned=True),
    )
    assert basis.minimum_w == 1400
    # Clipped to what the battery can take: 5 kW for a quarter hour.
    assert basis.remaining_surplus_kwh(NOW) == pytest.approx(1.25)


# -- the whole run ---------------------------------------------------------------


def _loop(*, solar_charging: bool, live: EvSolarLiveState | None = None):
    """A real run at a sunny noon: battery optimizers, the car, then a pool pump."""
    config = ev_solar_config(
        system_optimizers=[
            {
                "id": "hold",
                "kind": "charge_hold",
                "params": {
                    "window": {"start": "06:00", "end": "13:00"},
                    "battery_first": {"target_soc": 100},
                },
                "conditions": [{"run_when": list(DAY_CLASSIFICATIONS)}],
            },
            {
                "id": "ev-hold",
                "kind": "battery_hold_while_ev_charging",
                "params": {"ev_chargers": [{"controllable_id": "garage-ev"}]},
                "conditions": [{}],
            },
        ]
    )
    pump = _generic_appliance()
    config["devices"]["consumers"].append(pump)
    automation = config["automation"]
    automation["appliance_optimizers"][0]["enabled"] = solar_charging
    automation["appliance_optimizers"].append(
        {
            "id": "pump",
            "kind": "appliance_runtime",
            "target": {"controllables": [{"controllable_id": pump["id"]}]},
            "params": {},
            "conditions": [
                {"run_when": list(DAY_CLASSIFICATIONS), "min_solar_coverage_pct": 100}
            ],
        }
    )
    registry = build_appliances_runtime_registry(config)
    parsed = read_automation_config(config)
    start = datetime.fromisoformat(CURRENT)
    slot_ids = [
        (start + index * timedelta(minutes=15)).isoformat() for index in range(96 * (MAX_FORECAST_DAYS + 1))
    ]
    sunny = [slot_id for slot_id in slot_ids if "09:59" < slot_id[11:16] < "15:00"]
    house = {"value": 0.1, "lower": 0.1, "upper": 0.1}
    bundle = AutomationInputBundle(
        original_house_forecast={
            "status": "available",
            "generatedAt": NOW.isoformat(),
            "resolution": "quarter_hour",
            "currentSlot": {"timestamp": CURRENT, "nonDeferrable": dict(house)},
            "series": [
                {"timestamp": slot_id, "nonDeferrable": dict(house)} for slot_id in slot_ids[1:]
            ],
        },
        solar_forecast={
            "status": "available",
            "points": _points(
                {slot_id: 1000.0 if slot_id in sunny else 0.0 for slot_id in slot_ids}
            ),
        },
        # Days are classified only where export prices are known.
        grid_price_forecast={
            "import": {},
            "export": {"points": _points(dict.fromkeys(slot_ids, 1.0))},
        },
        when_active_hourly_energy_kwh_by_appliance_id={pump["id"]: 0.8},
    )
    compute_inputs = ComputeInputs(
        battery_live_state=BatteryLiveState(9.0, 90.0, 10.0, 100.0, 10.0, 1.0, 10.0),
        appliances_registry=registry,
        vehicle_remaining_capacity_kwh_by_vehicle_id={"kona": 25.0},
        ev_solar_live=live or _live(active=False),
    )

    def build_snapshot(document: ScheduleDocument) -> OptimizationSnapshot:
        return build_automation_snapshot(
            config=config,
            control_config=None,
            appliances_registry=registry,
            schedule_document=document,
            input_bundle=bundle,
            reference_time=NOW,
            compute_inputs=compute_inputs,
        )

    empty = ScheduleDocument(execution_enabled=True)
    after_step: list[tuple[str, ScheduleDocument]] = []
    result = run_optimizer_loop_pure(
        appliance_optimizers=parsed.enabled_appliance_optimizers,
        system_optimizers=parsed.enabled_system_optimizers,
        schedule_document=empty,
        initial_snapshot=build_snapshot(empty),
        reference_time=NOW,
        control_config=None,
        appliance_registry=registry,
        build_snapshot=build_snapshot,
        resolve_day_contexts=DayContextResolver(
            deficit_below_ratio=0.7,
            surplus_above_ratio=1.3,
            solar_actual_history=[],
            house_actual_history=[],
            previous_bands={},
        ),
        on_step_end=lambda document, trace: after_step.append(
            (trace.steps[-1].kind if trace.steps else "phase 1", document)
        ),
    )
    return result, after_step, pump["id"]


def _lane(document: ScheduleDocument, controllable_id: str) -> dict:
    return {
        slot_id: actions[controllable_id]
        for slot_id, actions in document.slots.items()
        if controllable_id in actions
    }


def test_the_battery_is_planned_as_if_the_car_were_not_there() -> None:
    with_car, steps, _ = _loop(solar_charging=True)
    without_car, _, _ = _loop(solar_charging=False)

    car = _lane(with_car.working_schedule_document, "garage-ev")
    assert car
    # Nothing of the car before phase 3: not in the phase-1 estimate, not while
    # the system optimizers plan, so the battery hold sees no expected slot.
    before_phase_3 = [
        document for kind, document in steps[: [kind for kind, _ in steps].index("ev_solar_charging")]
    ]
    assert len(before_phase_3) == 3
    assert not any(_lane(document, "garage-ev") for document in before_phase_3)
    inverter = _lane(with_car.working_schedule_document, "inverter")
    assert inverter == _lane(without_car.working_schedule_document, "inverter")
    assert {action.optimizer for action in inverter.values()} == {"charge_hold"}
    for optimizer_id in ("hold", "ev-hold"):
        assert {
            day: band for (day, owner), band in with_car.emitted_day_bands.items() if owner == optimizer_id
        } == {
            day: band
            for (day, owner), band in without_car.emitted_day_bands.items()
            if owner == optimizer_id
        }


def test_the_forecasts_and_a_lower_appliance_count_the_expected_charge() -> None:
    with_car, _, pump = _loop(solar_charging=True)
    without_car, _, _ = _loop(solar_charging=False)

    car = set(_lane(with_car.working_schedule_document, "garage-ev"))
    pump_with, pump_without = (
        set(_lane(run.working_schedule_document, pump)) for run in (with_car, without_car)
    )
    # The car takes the whole surplus of its slots, so the pump finds none there.
    assert car & pump_without
    assert not car & pump_with

    def exported(run) -> float:
        return sum(point["exportedToGridKwh"] for point in run.snapshot.grid_forecast["series"])

    assert exported(with_car) < exported(without_car)


def test_the_run_returns_the_basis_from_before_its_own_placement() -> None:
    result, _, _ = _loop(solar_charging=True, live=_charging(battery_soc=90))

    assert CURRENT in _lane(result.working_schedule_document, "garage-ev")
    assert [slot.slot_id for slot in result.ev_solar_basis.slots] == [CURRENT, NEXT]
    # 3.9 kWh/h of sun over the house until 15:00, which the car then takes.
    assert result.ev_solar_basis.remaining_surplus_kwh(NOW) > 12
