from __future__ import annotations

import json
import types
import unittest
from copy import deepcopy
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from unittest.mock import patch

TZ = timezone(timedelta(hours=2))
REFERENCE_TIME = datetime(2026, 7, 10, 5, 0, tzinfo=TZ)
DAY = date(2026, 7, 10)

from custom_components.helman.automation.config import OptimizerInstanceConfig
from custom_components.helman.automation.fields import AutomationConfigError
from custom_components.helman.const import SCHEDULE_SLOT_MINUTES
from custom_components.helman.automation.day_context import (
    DayContext,
    ImportBand,
)
from custom_components.helman.automation.optimizers.battery_reserve import (
    _build_import_band_timeline,
    build_battery_reserve_optimizer,
)
from _fakes import make_optimization_context
from custom_components.helman.automation.trace import ReserveFloorObservation
from custom_components.helman.automation.snapshot import (
    OptimizationSnapshot,
)
from custom_components.helman.scheduling.schedule import (
    ScheduleAction,
    ScheduleDocument,
    build_controllable_actions,
    inverter_action,
)
from custom_components.helman.appliances.state import AppliancesRuntimeRegistry
from automation_config_builders import make_optimizer_config
from automation_pipeline_support import _at, _gate, _node, _slot_id, _slots_by_id
from automation_trace_contract import (
    assert_trace_contract,
    explanation_rows,
    run_optimizer_with_trace,
)


def _soc_series(soc_by_hour: dict[int, float]) -> list[dict[str, object]]:
    # Build 30-min socPct series across the day from an hour->soc map (step-held).
    series = []
    cursor = _at(0)
    end = _at(0) + timedelta(days=1)
    current = soc_by_hour.get(0, 50.0)
    while cursor < end:
        if cursor.minute == 0 and cursor.hour in soc_by_hour:
            current = soc_by_hour[cursor.hour]
        series.append(
            {"timestamp": cursor.isoformat(timespec="seconds"), "socPct": current}
        )
        cursor += timedelta(minutes=30)
    return series


def _import_points(price_by_hour: dict[int, float]) -> list[dict[str, object]]:
    points = []
    cursor = _at(0)
    end = _at(0) + timedelta(days=1)
    current = price_by_hour.get(0, 3.0)
    while cursor < end:
        if cursor.minute == 0 and cursor.hour in price_by_hour:
            current = price_by_hour[cursor.hour]
        points.append(
            {"timestamp": cursor.isoformat(timespec="seconds"), "value": current}
        )
        cursor += timedelta(minutes=30)
    return points


def _day_context(bands: tuple[ImportBand, ...]) -> DayContext:
    return DayContext(
        local_date=DAY,
        classification="tight",
        predicted_solar_kwh=5.0,
        predicted_consumption_kwh=5.0,
        export_price_min=1.0,
        export_price_max=5.0,
        import_bands=bands,
    )


def _make_snapshot(
    *,
    soc_series: list[dict[str, object]],
    import_points: list[dict[str, object]],
    bands: tuple[ImportBand, ...],
    schedule_document: ScheduleDocument | None = None,
    battery_configured: bool = True,
    day_contexts: dict[date, DayContext] | None = None,
    now: datetime = REFERENCE_TIME,
    battery_max_soc: float = 100.0,
    condition_met_by_optimizer_id: dict[str, tuple[bool, ...]] | None = None,
) -> OptimizationSnapshot:
    battery_state = (
        types.SimpleNamespace(
            current_soc=50.0,
            min_soc=10.0,
            max_soc=battery_max_soc,
            nominal_capacity_kwh=10.0,
        )
        if battery_configured
        else None
    )
    return OptimizationSnapshot(
        schedule=ScheduleDocument() if schedule_document is None else schedule_document,
        adjusted_house_forecast={"status": "available", "series": []},
        battery_forecast={"status": "available", "series": soc_series},
        grid_forecast={"status": "available", "series": []},
        context=make_optimization_context(
            now=now,
            battery_state=battery_state,
            solar_forecast={"status": "available", "points": []},
            import_price_forecast={
                "unit": "CZK/kWh",
                "currentPrice": 3.0,
                "points": import_points,
            },
            export_price_forecast={"unit": "CZK/kWh", "currentPrice": 2.0, "points": []},
            appliance_registry=AppliancesRuntimeRegistry(),
            when_active_hourly_energy_kwh_by_appliance_id={},
            battery_max_charge_power_kw=5.0,
            battery_charge_efficiency=1.0,
            runtime_hours_by_appliance_id_by_local_date={},
            day_contexts=day_contexts or {DAY: _day_context(bands)},
            condition_met_by_optimizer_id=condition_met_by_optimizer_id,
        ),
    )


def _make_config(
    *,
    reserve_floor_soc: int = 30,
    buffer: float | None = None,
    params: dict | None = None,
    conditions: list[dict] | None = None,
) -> OptimizerInstanceConfig:
    return make_optimizer_config(
        id="grid-bridge-charge",
        kind="battery_reserve",
        params=params or {},
        conditions=conditions
        or [
            {"reserve_floor_soc": reserve_floor_soc}
            | ({} if buffer is None else {"expensive_window_buffer_pct": buffer})
        ],
    )


def _charge_slots(result: ScheduleDocument) -> dict[str, int]:
    return {
        slot_id: inverter_action(actions).target_soc
        for slot_id, actions in result.slots.items()
        if inverter_action(actions).kind == "charge_to_target_soc"
        and inverter_action(actions).set_by == "automation"
    }


def _with_real_battery(
    snapshot: OptimizationSnapshot, *, soc: float, battery_max_soc: float
) -> OptimizationSnapshot:
    """Give ``snapshot`` the live state and settings the real simulator needs.

    A lossless 10 kWh battery with a 10 % min SoC, currently at ``soc``.
    """
    from custom_components.helman.battery_state import BatteryLiveState

    return replace(
        snapshot,
        context=replace(
            snapshot.context,
            live=replace(
                snapshot.context.live,
                battery_live_state=BatteryLiveState(
                    current_remaining_energy_kwh=soc / 10,
                    current_soc=soc,
                    min_soc=10.0,
                    max_soc=battery_max_soc,
                    nominal_capacity_kwh=10.0,
                    min_energy_kwh=1.0,
                    max_energy_kwh=10.0 * battery_max_soc / 100,
                ),
            ),
            battery=replace(
                snapshot.context.battery,
                max_discharge_power_w=5000.0,
                discharge_efficiency=1.0,
            ),
        ),
    )


# Cheap band 06:00-08:00, expensive band 08:00-10:00.
_BANDS = (
    ImportBand(level="cheap", start=_at(6), end=_at(8)),
    ImportBand(level="expensive", start=_at(8), end=_at(10)),
)


class BatteryReserveOptimizerTests(unittest.TestCase):
    def test_solar_dip_floor_rejects_values_above_any_group_reserve(self) -> None:
        with self.assertRaises(AutomationConfigError) as raised:
            make_optimizer_config(
                id="reserve", kind="battery_reserve",
                conditions=[{"reserve_floor_soc": 30},
                            {"reserve_floor_soc": 20, "solar_dip_floor_soc": 21}],
            )
        self.assertEqual(raised.exception.code, "invalid_value")
        self.assertTrue(raised.exception.path.endswith("conditions[1].solar_dip_floor_soc"))

    def test_solar_dip_buffer_must_keep_the_dip_target_within_the_reserve_target(self) -> None:
        with self.assertRaises(AutomationConfigError) as raised:
            make_optimizer_config(
                id="reserve", kind="battery_reserve",
                conditions=[{"reserve_floor_soc": 30},
                            {"reserve_floor_soc": 20, "solar_dip_floor_soc": 15,
                             "solar_dip_buffer_pct": 10}],
            )
        self.assertEqual(raised.exception.code, "invalid_value")
        self.assertTrue(raised.exception.path.endswith("conditions[1].solar_dip_buffer_pct"))
        for group in (
            {"reserve_floor_soc": 20, "expensive_window_buffer_pct": 5,
             "solar_dip_floor_soc": 15, "solar_dip_buffer_pct": 10},
            {"reserve_floor_soc": 20, "solar_dip_buffer_pct": 10},
        ):
            with self.subTest(group=group):
                make_optimizer_config(id="reserve", kind="battery_reserve", conditions=[group])

    def test_reserve_qualifiers_are_not_params(self) -> None:
        for key, value in (("solar_dip_floor_soc", 12), ("solar_dip_buffer_pct", 5), ("expensive_window_buffer_pct", 10), ("hold_reserve_in_expensive_windows", True)):
            with self.subTest(key=key), self.assertRaises(AutomationConfigError) as raised:
                make_optimizer_config(id="reserve", kind="battery_reserve",
                    params={key: value}, conditions=[{"reserve_floor_soc": 20}])
            self.assertEqual(raised.exception.code, "unknown_key")

    def _solar_morning(self, *, dip_floor=None, minimum=15, recovery=True, rail=False, buffer=None, dip_buffer=None):
        bands = (
            ImportBand(level="cheap", start=_at(5), end=_at(6)),
            ImportBand(level="expensive", start=_at(6), end=_at(12)),
        )
        initial = minimum + 10
        series = []
        soc = initial
        for index in range(48 * 4):
            at = REFERENCE_TIME + timedelta(minutes=15 * index)
            house = 0.125 if 6 <= at.hour < 8 else 0.0
            solar = 0.9375 if recovery and 8 <= at.hour < 10 else 0.0
            soc = max(10, min(100, soc + (solar - house) * 10))
            series.append({"timestamp": at.isoformat(timespec="seconds"),
                           "durationHours": 0.25, "solarKwh": solar,
                           "baselineHouseKwh": house, "socPct": soc})
        snapshot = _make_snapshot(soc_series=series,
            import_points=_import_points({5: 2, 6: 6, 12: 4}), bands=bands)
        snapshot = _with_real_battery(snapshot, soc=initial, battery_max_soc=100)
        config = make_optimizer_config(id="reserve", kind="battery_reserve",
            conditions=[{"reserve_floor_soc": 20}
                | ({} if dip_floor is None else {"solar_dip_floor_soc": dip_floor})
                | ({} if buffer is None else {"expensive_window_buffer_pct": buffer})
                | ({} if dip_buffer is None else {"solar_dip_buffer_pct": dip_buffer})])
        if rail:
            with patch(
                "custom_components.helman.automation.optimizers.self_sustainability.build_horizon_simulator",
                return_value=None,
            ):
                return run_optimizer_with_trace(build_battery_reserve_optimizer(config),
                    snapshot, config, reference_time=REFERENCE_TIME)
        return run_optimizer_with_trace(build_battery_reserve_optimizer(config),
            snapshot, config, reference_time=REFERENCE_TIME)

    def test_solar_recovered_morning_needs_no_charge_with_dip_floor(self) -> None:
        result, _ = self._solar_morning(dip_floor=12)
        self.assertEqual(result.slots, {})
        result, _ = self._solar_morning()
        self.assertTrue(_charge_slots(result))

    def test_solar_recovered_deeper_dip_sizes_target_to_dip_floor(self) -> None:
        result, _ = self._solar_morning(dip_floor=12, minimum=10)
        self.assertEqual(set(_charge_slots(result).values()), {22})

    def test_no_recovery_keeps_reserve_sizing(self) -> None:
        result, _ = self._solar_morning(dip_floor=12, recovery=False)
        original, _ = self._solar_morning(recovery=False)
        self.assertEqual(_charge_slots(result), _charge_slots(original))
        self.assertTrue(_charge_slots(result))

    def test_rail_only_morning_uses_solar_dip_floor(self) -> None:
        result, _ = self._solar_morning(dip_floor=12, rail=True)
        self.assertEqual(result.slots, {})
        result, _ = self._solar_morning(rail=True)
        self.assertTrue(_charge_slots(result))

    def test_expensive_window_buffer_raises_the_target_on_both_paths(self) -> None:
        for rail in (True, False):
            with self.subTest(rail=rail):
                bare, _ = self._solar_morning(rail=rail)
                buffered, trace = self._solar_morning(rail=rail, buffer=10)
                self.assertEqual(set(_charge_slots(bare).values()), {30})
                self.assertEqual(set(_charge_slots(buffered).values()), {40})
                gates = [_gate(slot, "charge_needed") for slot in _slots_by_id(trace).values()]
                self.assertTrue(all(gate["params"]["expensiveWindowBufferPct"] == 10 for gate in gates if gate))

    def test_buffer_only_miss_reads_the_reserve_floor_covered(self) -> None:
        # Minimum 25 %: above the 20 % reserve, below reserve + 10 pp buffer.
        # The buffer still sizes a charge, but the floor node is not breached.
        for rail in (True, False):
            with self.subTest(rail=rail):
                result, trace = self._solar_morning(minimum=25, rail=rail, buffer=10)
                self.assertTrue(_charge_slots(result))
                slot = _slots_by_id(trace)[_slot_id(5, 45)]
                self.assertEqual(_gate(slot, "charge_needed")["state"], "true")
                floor = _node(slot, "reserve_floor_soc")
                self.assertEqual(floor["state"], "false")
                self.assertEqual(floor.get("actual"), 25.0)

    def test_expensive_window_buffer_does_not_lift_the_solar_dip_floor(self) -> None:
        for rail in (True, False):
            with self.subTest(rail=rail):
                result, _ = self._solar_morning(dip_floor=12, rail=rail, buffer=10)
                self.assertEqual(result.slots, {})

    def test_solar_dip_buffer_raises_the_dip_target_on_both_paths(self) -> None:
        for rail in (True, False):
            with self.subTest(rail=rail):
                result, trace = self._solar_morning(dip_floor=12, minimum=10, rail=rail, dip_buffer=5)
                self.assertEqual(set(_charge_slots(result).values()), {27})
                gates = [_gate(slot, "charge_needed") for slot in _slots_by_id(trace).values()]
                self.assertTrue(any(gates))
                self.assertTrue(all(gate["params"]["solarDipBufferPct"] == 5 for gate in gates if gate))

    def test_dip_buffer_only_miss_reads_the_reserve_floor_covered(self) -> None:
        # Minimum 15 %: above the 12 % dip floor, below dip floor + 5 pp buffer.
        # The dip buffer still sizes a charge, but the floor node is not breached.
        for rail in (True, False):
            with self.subTest(rail=rail):
                result, trace = self._solar_morning(dip_floor=12, minimum=15, rail=rail, dip_buffer=5)
                self.assertTrue(_charge_slots(result))
                slot = _slots_by_id(trace)[_slot_id(5, 45)]
                self.assertEqual(_gate(slot, "charge_needed")["state"], "true")
                floor = _node(slot, "reserve_floor_soc")
                self.assertEqual(floor["state"], "false")
                self.assertEqual(floor.get("actual"), 15.0)

    def test_solar_dip_buffer_does_not_lift_reserve_buckets(self) -> None:
        for rail in (True, False):
            with self.subTest(rail=rail):
                bare, _ = self._solar_morning(dip_floor=12, recovery=False, rail=rail)
                buffered, _ = self._solar_morning(dip_floor=12, recovery=False, rail=rail, dip_buffer=8)
                self.assertTrue(bare.slots)
                self.assertEqual(buffered.slots, bare.slots)
                # Without a dip floor there is nothing to lift.
                plain, _ = self._solar_morning(rail=rail)
                ignored, _ = self._solar_morning(rail=rail, dip_buffer=10)
                self.assertTrue(plain.slots)
                self.assertEqual(ignored.slots, plain.slots)

    def test_absent_and_zero_dip_buffer_plan_alike(self) -> None:
        for rail in (True, False):
            with self.subTest(rail=rail):
                absent, _ = self._solar_morning(dip_floor=12, minimum=10, rail=rail)
                zero, _ = self._solar_morning(dip_floor=12, minimum=10, rail=rail, dip_buffer=0)
                self.assertTrue(absent.slots)
                self.assertEqual(zero.slots, absent.slots)

    def test_absent_and_zero_buffer_plan_alike(self) -> None:
        for rail in (True, False):
            with self.subTest(rail=rail):
                absent, _ = self._solar_morning(rail=rail)
                zero, _ = self._solar_morning(rail=rail, buffer=0)
                self.assertTrue(absent.slots)
                self.assertEqual(zero.slots, absent.slots)

    def test_charge_start_margin_slots_defaults_and_rejects_invalid_values(self) -> None:
        defaulted = make_optimizer_config(
            id="grid-bridge-charge",
            kind="battery_reserve",
            params={},
            conditions=[{"reserve_floor_soc": 30}],
        )
        self.assertEqual(defaulted.params["charge_start_margin_slots"], 2)
        disabled = make_optimizer_config(
            id="grid-bridge-charge",
            kind="battery_reserve",
            params={"charge_start_margin_slots": 0},
            conditions=[{"reserve_floor_soc": 30}],
        )
        self.assertEqual(disabled.params["charge_start_margin_slots"], 0)
        with self.assertRaises(AutomationConfigError):
            make_optimizer_config(
                id="grid-bridge-charge",
                kind="battery_reserve",
                params={"charge_start_margin_slots": -1},
                conditions=[{"reserve_floor_soc": 30}],
            )

    def test_retired_sizing_params_are_rejected(self) -> None:
        for key in ("margin_pct", "max_target_soc"):
            with self.subTest(key=key), self.assertRaises(AutomationConfigError):
                make_optimizer_config(
                    id="grid-bridge-charge",
                    kind="battery_reserve",
                    params={key: 10},
                    conditions=[{"reserve_floor_soc": 30}],
                )

    def test_max_grid_charge_soc_is_an_optional_whole_percent(self) -> None:
        def read(params):
            return make_optimizer_config(
                id="grid-bridge-charge",
                kind="battery_reserve",
                params=params,
                conditions=[{"reserve_floor_soc": 30}],
            )

        self.assertNotIn("max_grid_charge_soc", read({}).params)
        for value in (1, 90, 100):
            with self.subTest(value=value):
                self.assertEqual(read({"max_grid_charge_soc": value}).params["max_grid_charge_soc"], value)
        for value in (0, 101, 90.5, "90"):
            with self.subTest(value=value), self.assertRaises(AutomationConfigError):
                read({"max_grid_charge_soc": value})
        with self.assertRaises(AutomationConfigError):
            make_optimizer_config(
                id="grid-bridge-charge",
                kind="battery_reserve",
                conditions=[{"reserve_floor_soc": 30, "params": {"max_grid_charge_soc": 0}}],
            )

    def _rail_targets(
        self,
        *,
        window_soc: float,
        battery_max_soc: float = 100.0,
        params: dict | None = None,
        conditions: list[dict] | None = None,
        condition_met: tuple[bool, ...] | None = None,
    ) -> set[int]:
        """The rail-only path: 55 % entering 08:00, ``window_soc`` at 09:00."""
        soc = _soc_series({0: 55, 6: 55, 8: 55, 9: window_soc, 10: 60})
        config = _make_config(reserve_floor_soc=50, params=params, conditions=conditions)
        result = build_battery_reserve_optimizer(config).optimize(
            _make_snapshot(
                soc_series=soc,
                import_points=_import_points({6: 2.0, 8: 6.0}),
                bands=_BANDS,
                battery_max_soc=battery_max_soc,
                condition_met_by_optimizer_id=(
                    None if condition_met is None else {config.id: condition_met}
                ),
            ),
            config,
        )
        return set(_charge_slots(result).values())

    def test_rail_target_is_capped_by_max_grid_charge_soc(self) -> None:
        # The dip asks for 55 + 45 = 100 %.
        self.assertEqual(self._rail_targets(window_soc=5), {100})
        self.assertEqual(
            self._rail_targets(window_soc=5, params={"max_grid_charge_soc": 90}), {90}
        )
        # The inverter ceiling still wins when it is the lower one.
        self.assertEqual(
            self._rail_targets(
                window_soc=5, battery_max_soc=80, params={"max_grid_charge_soc": 90}
            ),
            {80},
        )

    def test_rail_target_below_max_grid_charge_soc_is_unchanged(self) -> None:
        # The dip asks for 55 + 20 = 75 %.
        self.assertEqual(self._rail_targets(window_soc=30), {75})
        self.assertEqual(
            self._rail_targets(window_soc=30, params={"max_grid_charge_soc": 90}), {75}
        )

    def test_rail_cap_shows_in_the_charge_needed_gate(self) -> None:
        soc = _soc_series({0: 55, 6: 55, 8: 55, 9: 5, 10: 60})
        config = _make_config(reserve_floor_soc=50, params={"max_grid_charge_soc": 90})
        _, trace = run_optimizer_with_trace(
            build_battery_reserve_optimizer(config),
            _make_snapshot(
                soc_series=soc,
                import_points=_import_points({6: 2.0, 8: 6.0}),
                bands=_BANDS,
            ),
            config,
            reference_time=REFERENCE_TIME,
        )
        params = _gate(_slots_by_id(trace)[_slot_id(7, 45)], "charge_needed")["params"]
        self.assertEqual(params["targetSoc"], 90)
        self.assertEqual(params["maxGridChargeSoc"], 90)
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "cap")

    def test_rail_gate_omits_a_grid_charge_cap_that_does_not_bind(self) -> None:
        soc = _soc_series({0: 55, 6: 55, 8: 55, 9: 5, 10: 60})
        for battery_max_soc, params in ((100.0, {}), (80.0, {"max_grid_charge_soc": 90})):
            with self.subTest(battery_max_soc=battery_max_soc, params=params):
                config = _make_config(reserve_floor_soc=50, params=params)
                _, trace = run_optimizer_with_trace(
                    build_battery_reserve_optimizer(config),
                    _make_snapshot(
                        soc_series=soc,
                        import_points=_import_points({6: 2.0, 8: 6.0}),
                        bands=_BANDS,
                        battery_max_soc=battery_max_soc,
                    ),
                    config,
                    reference_time=REFERENCE_TIME,
                )
                gate = _gate(_slots_by_id(trace)[_slot_id(7, 45)], "charge_needed")
                self.assertNotIn("maxGridChargeSoc", gate["params"])

    def test_rail_grid_charge_cap_below_cheap_entry_still_protects_the_band(self) -> None:
        # The band is entered at 55 %, the dip asks for 100 % and the cap is
        # 50 %: the cheapest slots still get the capped target (a hold on the
        # inverter) instead of nothing.
        self.assertEqual(
            self._rail_targets(window_soc=5, params={"max_grid_charge_soc": 50}), {50}
        )

    def test_max_grid_charge_soc_applies_only_while_its_group_holds(self) -> None:
        # "Away tomorrow": a custom-condition group caps at 90 %, the default
        # group below it does not.
        conditions = [
            {
                "reserve_floor_soc": 50,
                "custom": [
                    {"condition": "state", "entity_id": "input_boolean.away_tomorrow", "state": "on"}
                ],
                "params": {"max_grid_charge_soc": 90},
            },
            {"reserve_floor_soc": 50},
        ]
        self.assertEqual(
            self._rail_targets(window_soc=5, conditions=conditions, condition_met=(False, True)),
            {100},
        )
        self.assertEqual(
            self._rail_targets(window_soc=5, conditions=conditions, condition_met=(True, True)),
            {90},
        )

    def test_simulated_preservation_uses_latest_hold_cutoff_without_charging(self) -> None:
        # Four late holds are enough; a simulator-backed plan must not buy
        # energy simply because all cheap slots have the same price.
        result = self._run_with_fake_simulator(holds_needed=4, charges_needed=99)
        actions = {
            slot_id: inverter_action(slot_actions).kind
            for slot_id, slot_actions in result.slots.items()
            if inverter_action(slot_actions).set_by == "automation"
        }
        self.assertEqual(
            list(actions.values()), ["stop_discharging"] * 4
        )
        self.assertEqual(min(actions), _slot_id(7, 0))

    def test_simulated_residual_charges_latest_slots_with_default_margin(self) -> None:
        result = self._run_with_fake_simulator(holds_needed=99, charges_needed=3)
        actions = {
            slot_id: inverter_action(slot_actions).kind
            for slot_id, slot_actions in result.slots.items()
            if inverter_action(slot_actions).set_by == "automation"
        }
        charges = sorted(slot_id for slot_id, kind in actions.items() if kind == "charge_to_target_soc")
        self.assertEqual(charges, [_slot_id(6, 45), _slot_id(7), _slot_id(7, 15), _slot_id(7, 30), _slot_id(7, 45)])

    def test_written_actions_record_the_optimizer_kind(self) -> None:
        result = self._run_with_fake_simulator(holds_needed=4, charges_needed=3)
        optimizers = {
            inverter_action(slot_actions).optimizer
            for slot_actions in result.slots.values()
            if inverter_action(slot_actions).set_by == "automation"
        }
        self.assertEqual(optimizers, {"battery_reserve"})

    def test_simulation_does_not_restore_inactive_document_action(self) -> None:
        inactive = ScheduleDocument(slots={
            _slot_id(6): build_controllable_actions(
                inverter=ScheduleAction(
                    kind="stop_discharging",
                    set_by="automation",
                    condition_met=False,
                )
            )
        })
        result = self._run_with_fake_simulator(
            holds_needed=4,
            charges_needed=99,
            schedule_document=inactive,
        )

        # The candidate is omitted by the forecast overlay and must not count
        # as a hold while selecting the latest cutoff.
        holds = sorted(
            slot_id for slot_id, actions in result.slots.items()
            if inverter_action(actions).kind == "stop_discharging"
            and inverter_action(actions).condition_met
        )
        self.assertEqual(holds, [_slot_id(7), _slot_id(7, 15), _slot_id(7, 30), _slot_id(7, 45)])

    def test_simulated_hold_trace_records_the_actual_action(self) -> None:
        _result, trace = self._run_with_fake_simulator(
            holds_needed=4, charges_needed=99, with_trace=True
        )

        slots = _slots_by_id(trace)
        skipped = slots[_slot_id(6)]
        self.assertEqual(skipped["verdict"], "skip")
        self.assertEqual(_gate(skipped, "slot_available")["state"], "true")
        self.assertEqual(_gate(skipped, "latest_cutoff")["state"], "false")
        selected = slots[_slot_id(7)]
        self.assertEqual(_gate(selected, "latest_cutoff")["state"], "true")

    def test_simulated_trace_marks_user_owned_slots_unavailable(self) -> None:
        owned_slot = _slot_id(6, 30)
        schedule = ScheduleDocument(slots={
            owned_slot: build_controllable_actions(
                inverter=ScheduleAction(kind="normal", set_by="user")
            )
        })
        _result, trace = self._run_with_fake_simulator(
            holds_needed=4,
            charges_needed=99,
            schedule_document=schedule,
            with_trace=True,
        )

        owned = _slots_by_id(trace)[owned_slot]
        self.assertEqual(owned["verdict"], "skip")
        self.assertEqual(_gate(owned, "slot_available")["state"], "false")
        self.assertIsNone(_gate(owned, "latest_cutoff"))

    def test_simulated_holds_when_cheap_window_is_entered_above_target(self) -> None:
        # #285: the battery enters the cheap window at 80% — above the 50%
        # bridge target — and drains to 40% by 08:00.  The entry SoC alone says
        # "not needed"; the simulated boundary says hold.
        result = self._run_with_fake_simulator(
            holds_needed=4,
            charges_needed=99,
            soc={0: 80, 6: 80, 7: 40, 9: 20, 10: 60},
        )
        holds = sorted(
            slot_id for slot_id, actions in result.slots.items()
            if inverter_action(actions).kind == "stop_discharging"
        )
        self.assertEqual(holds, [_slot_id(7), _slot_id(7, 15), _slot_id(7, 30), _slot_id(7, 45)])

    def test_simulated_writes_nothing_when_boundary_already_reaches_target(self) -> None:
        result, trace = self._run_with_fake_simulator(
            holds_needed=0, charges_needed=99, with_trace=True
        )
        self.assertEqual(result.slots, {})
        # The simulated window never dips below the floor: covered, as on the
        # rail path, so there is no charge_needed gate to answer.
        slot = _slots_by_id(trace)[_slot_id(7, 45)]
        self.assertIsNone(_gate(slot, "charge_needed"))
        self.assertEqual(_gate(slot, "window_soc_known")["state"], "true")
        self.assertEqual(_node(slot, "reserve_floor_soc")["state"], "false")
        self.assertEqual(_node(slot, "reserve_floor_soc")["actual"], 50.0)

    def test_partial_simulation_before_boundary_falls_back_to_rails(self) -> None:
        result = self._run_with_fake_simulator(
            holds_needed=0,
            charges_needed=99,
            trajectory_end=_at(7, 30),
        )

        # The stale simulated value says the target is reached, but it ends one
        # slot before the 08:00 boundary.  Rail sizing still places the bridge.
        self.assertEqual(len(_charge_slots(result)), 1)

    def test_overlapping_windows_do_not_overwrite_an_earlier_plan(self) -> None:
        # Both expensive bands share the 06:00-08:00 cheap band.  The first
        # needs a residual charge; the second is already carried by it and
        # must not replace those charges with holds.
        bands = (
            ImportBand(level="cheap", start=_at(6), end=_at(8)),
            ImportBand(level="expensive", start=_at(8), end=_at(10)),
            ImportBand(level="expensive", start=_at(9), end=_at(11)),
        )
        def boundary_soc(holds: int, charges: int, overrides) -> float:
            if charges >= 3:
                return float(max(
                    action.target_soc
                    for action in overrides.values()
                    if action.kind == "charge_to_target_soc"
                ))
            return 20.0 if holds >= 4 else 0.0

        result = self._run_with_fake_simulator(
            holds_needed=4,
            charges_needed=3,
            soc={0: 45, 6: 45, 7: 40, 8: 15, 10: 50, 11: 60},
            bands=bands,
            boundary_soc=boundary_soc,
        )
        kinds = {
            slot_id: inverter_action(actions).kind
            for slot_id, actions in result.slots.items()
        }
        self.assertEqual(
            sorted(slot_id for slot_id, kind in kinds.items() if kind == "charge_to_target_soc"),
            [_slot_id(6, 45), _slot_id(7), _slot_id(7, 15), _slot_id(7, 30), _slot_id(7, 45)],
        )
        self.assertEqual(set(_charge_slots(result).values()), {30})
        self.assertEqual(
            sorted(slot_id for slot_id, kind in kinds.items() if kind == "stop_discharging"),
            [_slot_id(6), _slot_id(6, 15), _slot_id(6, 30)],
        )

    def test_legacy_target_reads_soc_entering_the_expensive_window(self) -> None:
        # The 08:00 point is the SoC *after* 08:00-08:30; the window is entered
        # with the 07:30 point (45), so the target is 45 + dip 10 = 55.
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 2.0, 8: 6.0})
        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS),
            _make_config(),
        )
        self.assertEqual(set(_charge_slots(result).values()), {55})

    def test_real_simulation_charges_across_a_normal_band_gap(self) -> None:
        # The battery enters the cheap band at 42 % and would sit at 10 % by
        # 12:00; the window's lowest point (13:45) needs 30 %.  Sixteen normal
        # and eight expensive buckets drain 48 % after charging stops, so the
        # inverter target must be 78 %.  The 07:45 floor charge (entered at
        # 28 %) is raised to it, not replaced.
        result, trace = self._run_with_real_simulator(battery_max_soc=100.0)

        self.assertEqual(
            _charge_slots(result),
            {_slot_id(hour, minute): 78 for hour, minute in (
                (6, 45), (7, 0), (7, 15), (7, 30), (7, 45)
            )},
        )
        slot = _slots_by_id(trace)[_slot_id(7, 45)]
        params = _gate(slot, "charge_needed")["params"]
        self.assertEqual(params["chargeTargetSoc"], 78)
        self.assertEqual(params["goalSoc"], 30)
        self.assertEqual(params["projectedWindowMinSoc"], 30.0)
        self.assertNotIn("projectedBoundarySoc", params)
        self.assertEqual(_gate(slot, "cheap_window_capacity")["state"], "true")
        (observation,) = trace.reserve_floor_observations
        self.assertIsNone(observation.limit)

    def test_real_simulation_reports_cap_when_the_gap_needs_more(self) -> None:
        # Even charging to the 50 % cap leaves 18 % at 12:00, pinned at the
        # 10 % min SoC inside the window, but importing less there than without the
        # charge: the clamp hides the deficit, so every cheap slot charges to
        # the cap.  A higher battery `max_soc` would help, so the cap is the
        # limit.
        result, trace = self._run_with_real_simulator(battery_max_soc=50.0)

        self.assertEqual(set(_charge_slots(result).values()), {50})
        slot = _slots_by_id(trace)[_slot_id(7, 45)]
        params = _gate(slot, "charge_needed")["params"]
        self.assertEqual(params["chargeTargetSoc"], 50)
        self.assertEqual(params["goalSoc"], 30)
        self.assertEqual(params["projectedWindowMinSoc"], 10.0)
        self.assertEqual(_gate(slot, "cheap_window_capacity")["state"], "false")
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "cap")
        self.assertTrue(observation.bridge_written)

    def test_real_simulation_floor_step_reaches_the_autumn_dst_ambiguous_hour(self) -> None:
        # Europe/Prague falls back 03:00 CEST -> 02:00 CET on 2026-10-25.  The
        # cheap band runs 01:00-02:30 CEST and the battery (2 % per slot) only
        # sinks below the 31 % floor at 02:15 CEST, whose preceding slot lies
        # in the ambiguous hour.  The simulator keys its buckets in local time,
        # where that slot does not equal its UTC instant, so the lookup must
        # be done in UTC.
        prague = ZoneInfo("Europe/Prague")
        now = datetime(2026, 10, 25, 0, 0, tzinfo=prague)
        day = date(2026, 10, 25)
        bands = (
            ImportBand(
                level="cheap",
                start=datetime(2026, 10, 25, 1, 0, tzinfo=prague),
                end=datetime(2026, 10, 25, 2, 30, tzinfo=prague),
            ),
            ImportBand(
                level="expensive",
                start=datetime(2026, 10, 25, 2, 30, tzinfo=prague),
                end=datetime(2026, 10, 25, 5, 0, tzinfo=prague),
            ),
        )
        start_utc = now.astimezone(timezone.utc)
        series = [
            {
                "timestamp": (start_utc + timedelta(minutes=15 * index)).isoformat(
                    timespec="seconds"
                ),
                "durationHours": 0.25,
                "solarKwh": 0.0,
                "baselineHouseKwh": 0.2,
                "socPct": max(10.0, 50.0 - 2.0 * (index + 1)),
            }
            for index in range(48 * 4)
        ]
        prices = [
            {
                "timestamp": (start_utc + timedelta(minutes=30 * index)).isoformat(
                    timespec="seconds"
                ),
                "value": 3.0,
            }
            for index in range(48 * 2)
        ]
        snapshot = _make_snapshot(
            soc_series=series,
            import_points=prices,
            bands=bands,
            day_contexts={day: replace(_day_context(bands), local_date=day)},
            now=now,
        )
        snapshot = _with_real_battery(snapshot, soc=50.0, battery_max_soc=100.0)
        config = _make_config(reserve_floor_soc=31)

        result, _trace = run_optimizer_with_trace(
            build_battery_reserve_optimizer(config),
            snapshot,
            config,
            reference_time=now,
        )

        self.assertTrue(_charge_slots(result))

    def test_real_simulation_charges_when_the_clamp_hides_less_import(self) -> None:
        # A 10 kWh battery at 20 % (10 % min SoC, 20 % floor) has one cheap
        # slot left, charging at 5 kW, before a slot drawing 2.5 kWh under a
        # 10 kW discharge limit.  Both plans end that slot at the 10 % clamp,
        # but charging cuts its import from 1.5 kWh to 0.25 kWh, so the cheap
        # slot charges to the max SoC.
        bands = (
            ImportBand(level="cheap", start=_at(5), end=_at(5, 15)),
            ImportBand(level="expensive", start=_at(5, 15), end=_at(5, 30)),
        )
        series = [
            {
                "timestamp": (
                    REFERENCE_TIME + timedelta(minutes=15 * index)
                ).isoformat(timespec="seconds"),
                "durationHours": 0.25,
                "solarKwh": 0.0,
                "baselineHouseKwh": 2.5 if index == 1 else 0.0,
                "socPct": 20.0 if index == 0 else 10.0,
            }
            for index in range(48 * 4)
        ]
        prices = _import_points({5: 2.0, 6: 6.0, 7: 4.0})
        snapshot = _make_snapshot(soc_series=series, import_points=prices, bands=bands)
        snapshot = _with_real_battery(snapshot, soc=20.0, battery_max_soc=100.0)
        snapshot = replace(
            snapshot,
            context=replace(
                snapshot.context,
                battery=replace(
                    snapshot.context.battery, max_discharge_power_w=10000.0
                ),
            ),
        )
        config = _make_config(reserve_floor_soc=20)

        result, _trace = run_optimizer_with_trace(
            build_battery_reserve_optimizer(config),
            snapshot,
            config,
            reference_time=REFERENCE_TIME,
        )

        self.assertEqual(_charge_slots(result), {_slot_id(5): 100})

    def test_real_simulation_target_below_max_grid_charge_soc_is_unchanged(self) -> None:
        result, trace = self._run_with_real_simulator(
            battery_max_soc=100.0, params={"max_grid_charge_soc": 90}
        )
        self.assertEqual(set(_charge_slots(result).values()), {78})
        (observation,) = trace.reserve_floor_observations
        self.assertIsNone(observation.limit)

    def test_real_simulation_is_capped_by_max_grid_charge_soc(self) -> None:
        # The same gap as the 50 % battery cap above, with a 100 % inverter
        # ceiling and a 50 % grid-charge cap: the grid charge stops at 50 %.
        result, trace = self._run_with_real_simulator(
            battery_max_soc=100.0, params={"max_grid_charge_soc": 50}
        )
        self.assertEqual(set(_charge_slots(result).values()), {50})
        params = _gate(_slots_by_id(trace)[_slot_id(7, 45)], "charge_needed")["params"]
        self.assertEqual(params["chargeTargetSoc"], 50)
        self.assertEqual(params["maxGridChargeSoc"], 50)
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "cap")

    def _run_with_real_simulator(
        self, *, battery_max_soc: float, params: dict | None = None
    ):
        """Cheap 06-08, normal 08-12, expensive 12-14 on the real simulator.

        The house draws 0.2 kWh per 15 min (2 % of a lossless 10 kWh battery)
        with no solar, starting from 50 % at 05:00.
        """
        bands = (
            ImportBand(level="cheap", start=_at(6), end=_at(8)),
            ImportBand(level="normal", start=_at(8), end=_at(12)),
            ImportBand(level="expensive", start=_at(12), end=_at(14)),
        )
        series = [
            {
                "timestamp": (
                    REFERENCE_TIME + timedelta(minutes=15 * index)
                ).isoformat(timespec="seconds"),
                "durationHours": 0.25,
                "solarKwh": 0.0,
                "baselineHouseKwh": 0.2,
                "socPct": max(10.0, 50.0 - 2.0 * (index + 1)),
            }
            for index in range(48 * 4)
        ]
        prices = _import_points({6: 2.0, 8: 4.0, 12: 6.0, 14: 4.0})
        snapshot = _make_snapshot(
            soc_series=series, import_points=prices, bands=bands
        )
        snapshot = _with_real_battery(snapshot, soc=50.0, battery_max_soc=battery_max_soc)
        config = _make_config(params=params)
        return run_optimizer_with_trace(
            build_battery_reserve_optimizer(config),
            snapshot,
            config,
            reference_time=REFERENCE_TIME,
        )

    def _run_with_fake_simulator(
        self,
        *,
        holds_needed: int,
        charges_needed: int,
        with_trace: bool = False,
        schedule_document: ScheduleDocument | None = None,
        soc: dict[int, float] | None = None,
        bands: tuple[ImportBand, ...] = _BANDS,
        boundary_soc=None,
        trajectory_end: datetime | None = None,
        battery_max_soc: float = 100.0,
    ) -> ScheduleDocument | tuple[ScheduleDocument, object]:
        class FakeSimulator:
            def simulate(self, _demand, *, action_overrides):
                holds = sum(action.kind == "stop_discharging" for action in action_overrides.values())
                targets = [
                    action.target_soc
                    for action in action_overrides.values()
                    if action.kind == "charge_to_target_soc"
                ]
                if boundary_soc is not None:
                    soc_pct = boundary_soc(holds, len(targets), action_overrides)
                else:
                    # A charged slot does not discharge either, so it counts
                    # towards the holds; charges alone carry their target.
                    soc_pct = max(
                        50.0 if holds + len(targets) >= holds_needed else 0.0,
                        max(targets, default=0) if len(targets) >= charges_needed else 0.0,
                    )
                if trajectory_end is not None:
                    return types.SimpleNamespace(soc_by_bucket={trajectory_end: soc_pct})
                # The slot entering the boundary and every bucket of the
                # expensive windows, all flat: the window minimum is ``soc_pct``.
                return types.SimpleNamespace(soc_by_bucket={
                    _at(7, 45) + timedelta(minutes=15 * index): soc_pct
                    for index in range(14)
                })

        # Points carry end-of-slot SoC, so the 07:xx values are what the
        # expensive window at 08:00 is entered with.
        soc_series = _soc_series(soc if soc is not None else {
            0: 45,
            6: 45,
            7: 40,
            9: 20,
            10: 60,
        })
        prices = _import_points({6: 2.0, 8: 6.0})
        with patch(
            "custom_components.helman.automation.optimizers.self_sustainability.build_horizon_simulator",
            side_effect=lambda *_args, **_kwargs: FakeSimulator(),
        ):
            optimizer = build_battery_reserve_optimizer(_make_config())
            snapshot = _make_snapshot(
                soc_series=soc_series,
                import_points=prices,
                bands=bands,
                schedule_document=schedule_document,
                battery_max_soc=battery_max_soc,
            )
            if with_trace:
                return run_optimizer_with_trace(
                    optimizer, snapshot, _make_config(), reference_time=REFERENCE_TIME
                )
            return optimizer.optimize(snapshot, _make_config())

    def test_joins_a_cheap_window_across_midnight_for_ranking(self) -> None:
        previous_day = DAY - timedelta(days=1)
        cheap_start = datetime(2026, 7, 9, 22, tzinfo=TZ)
        midnight = datetime(2026, 7, 10, 0, tzinfo=TZ)
        expensive_start = datetime(2026, 7, 10, 6, tzinfo=TZ)
        expensive_end = datetime(2026, 7, 10, 22, tzinfo=TZ)
        day_contexts = {
            previous_day: _day_context((
                ImportBand(level="cheap", start=cheap_start, end=midnight),
            )),
            DAY: _day_context((
                ImportBand(level="cheap", start=midnight, end=expensive_start),
                ImportBand(
                    level="expensive", start=expensive_start, end=expensive_end
                ),
            )),
        }
        soc = []
        prices = []
        cursor = cheap_start
        while cursor < expensive_end:
            soc_pct = 45.0 if cursor < expensive_start else 40.0
            if cursor >= expensive_start + timedelta(hours=1):
                soc_pct = 20.0
            soc.append({"timestamp": cursor.isoformat(), "socPct": soc_pct})
            prices.append({"timestamp": cursor.isoformat(), "value": 2.0})
            cursor += timedelta(minutes=30)

        optimizer = build_battery_reserve_optimizer(_make_config())
        snapshot = _make_snapshot(
            soc_series=soc,
            import_points=prices,
            bands=(),
            day_contexts=day_contexts,
            now=cheap_start - timedelta(hours=1),
        )
        result, trace = run_optimizer_with_trace(
            optimizer, snapshot, _make_config(), reference_time=snapshot.context.now
        )

        charged = _charge_slots(result)
        cheap_start_id = cheap_start.isoformat(timespec="seconds")
        self.assertEqual(list(charged), [cheap_start_id])
        rank = _gate(_slots_by_id(trace)[cheap_start_id], "cheapest_rank")
        self.assertEqual(rank["params"]["rankOf"], 32)
        self.assertEqual(rank["params"]["rank"], 1)

    def test_timeline_only_joins_equal_level_exactly_adjacent_bands(self) -> None:
        start = datetime(2026, 7, 9, 22, tzinfo=TZ)
        midnight = datetime(2026, 7, 10, 0, tzinfo=TZ)
        six = datetime(2026, 7, 10, 6, tzinfo=TZ)
        contexts = {
            DAY: _day_context((
                ImportBand(level="cheap", start=midnight, end=six),
                ImportBand(level="expensive", start=six, end=six + timedelta(hours=1)),
            )),
            DAY - timedelta(days=1): _day_context((
                ImportBand(level="cheap", start=start, end=midnight),
            )),
        }
        timeline = _build_import_band_timeline(contexts.values())
        self.assertEqual(len(timeline), 2)
        self.assertEqual((timeline[0].start, timeline[0].end), (start, six))

        gap = _build_import_band_timeline((_day_context((
            ImportBand(level="cheap", start=start, end=midnight),
            ImportBand(level="cheap", start=midnight + timedelta(minutes=15), end=six),
        )),))
        self.assertEqual(len(gap), 2)
        level_change = _build_import_band_timeline((_day_context((
            ImportBand(level="cheap", start=start, end=midnight),
            ImportBand(level="expensive", start=midnight, end=six),
        )),))
        self.assertEqual(len(level_change), 2)

    def test_timeline_merges_across_dst_by_elapsed_time(self) -> None:
        berlin = ZoneInfo("Europe/Berlin")
        start = datetime(2026, 10, 24, 22, tzinfo=berlin)
        boundary = datetime(2026, 10, 25, 3, tzinfo=berlin)
        end = datetime(2026, 10, 25, 6, tzinfo=berlin)
        timeline = _build_import_band_timeline((_day_context((
            ImportBand(level="cheap", start=start, end=boundary),
        )), _day_context((
            ImportBand(level="cheap", start=boundary, end=end),
        ))))
        self.assertEqual(len(timeline), 1)
        self.assertEqual((timeline[0].start, timeline[0].end), (start, end))

    def test_does_not_bridge_an_expensive_window_across_a_coverage_gap(self) -> None:
        bands = (
            ImportBand(level="cheap", start=_at(6), end=_at(8)),
            ImportBand(level="expensive", start=_at(9), end=_at(11)),
        )
        soc = _soc_series({0: 45, 6: 45, 9: 40, 10: 20, 11: 60})
        prices = _import_points({6: 2.0, 9: 6.0})

        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(soc_series=soc, import_points=prices, bands=bands),
            _make_config(),
        )

        self.assertEqual(_charge_slots(result), {})

    def test_charges_cheapest_slots_to_bridge_dip(self) -> None:
        # SoC dips to 20 during expensive window (floor 30 -> dip 10).
        # Entering 08:00 (the 07:30 point, end-of-slot) = 40 -> target 50.
        # Entering 06:00 (the 05:30 point) = 45 -> gap 5 pts -> 0.5 kWh -> 1 slot.
        soc = _soc_series({0: 45, 6: 45, 7: 40, 9: 20, 10: 60})
        prices = _import_points({6: 2.0, 8: 6.0})  # cheap slots equal price
        # make 07:00 the cheapest cheap slot
        prices = _import_points({6: 3.0, 8: 6.0})
        prices_map = {p["timestamp"]: p for p in prices}
        prices_map[_slot_id(7, 0)]["value"] = 1.0
        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS),
            _make_config(),
        )
        charged = _charge_slots(result)
        self.assertEqual(list(charged), [_slot_id(7, 0)])
        self.assertEqual(charged[_slot_id(7, 0)], 50)

    def test_skips_when_window_never_dips_below_floor(self) -> None:
        soc = _soc_series({0: 80, 6: 80, 8: 70, 9: 60, 10: 60})
        prices = _import_points({6: 2.0, 8: 6.0})
        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS),
            _make_config(),
        )
        self.assertEqual(_charge_slots(result), {})

    def test_clamps_target_to_battery_max_soc(self) -> None:
        # Big dip pushes target above cap; clamp to battery max_soc=60.
        soc = _soc_series({0: 55, 6: 55, 8: 55, 9: 5, 10: 60})
        prices = _import_points({6: 2.0, 8: 6.0})
        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(
                soc_series=soc,
                import_points=prices,
                bands=_BANDS,
                battery_max_soc=60.0,
            ),
            _make_config(),
        )
        charged = _charge_slots(result)
        self.assertTrue(charged)
        for target in charged.values():
            self.assertEqual(target, 60)

    def test_no_bands_no_op(self) -> None:
        soc = _soc_series({0: 20, 6: 20, 8: 20})
        prices = _import_points({6: 2.0})
        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(soc_series=soc, import_points=prices, bands=()),
            _make_config(),
        )
        self.assertEqual(_charge_slots(result), {})

    def test_leaves_user_owned_slots_untouched(self) -> None:
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        prices_map = {p["timestamp"]: p for p in prices}
        prices_map[_slot_id(7, 0)]["value"] = 1.0
        schedule_document = ScheduleDocument(
            execution_enabled=True,
            slots={
                _slot_id(7, 0): {
                    "inverter": {"kind": "normal", "setBy": "user"},
                    "appliances": {},
                }
            },
        )
        result = build_battery_reserve_optimizer(_make_config()).optimize(
            _make_snapshot(
                soc_series=soc,
                import_points=prices,
                bands=_BANDS,
                schedule_document=schedule_document,
            ),
            _make_config(),
        )
        charged = _charge_slots(result)
        # 07:00 is user-owned; the next cheapest cheap slot is chosen instead.
        self.assertNotIn(_slot_id(7, 0), charged)
        self.assertEqual(len(charged), 1)

    def test_does_not_mutate_snapshot_schedule(self) -> None:
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        snapshot = _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS)
        before = deepcopy(snapshot.schedule.slots)
        build_battery_reserve_optimizer(_make_config()).optimize(
            snapshot, _make_config()
        )
        self.assertEqual(snapshot.schedule.slots, before)


def _tomorrow(hour: int, minute: int = 0) -> datetime:
    return _at(hour, minute) + timedelta(days=1)


def _id(at: datetime) -> str:
    return at.isoformat(timespec="seconds")


def _sunny(at: datetime) -> float:
    """0.5 kWh per 15 min from 08:00 to 18:00 tomorrow."""
    return 0.5 if at.date() > DAY and 8 <= at.hour < 18 else 0.0


def _heavy_until_two(at: datetime) -> float:
    """2.5 kWh per 15 min from 22:00 tonight to 02:00, 0.1 kWh otherwise."""
    return 2.5 if _at(22) <= at < _tomorrow(2) else 0.1


# Cheap tonight 22:00 - 06:00, expensive tomorrow 06:00 - 22:00.
_OVERNIGHT_BANDS = (
    ImportBand(level="cheap", start=_at(22), end=_tomorrow(6)),
    ImportBand(level="expensive", start=_tomorrow(6), end=_tomorrow(22)),
)


class BatteryReserveCheapWindowFloorTests(unittest.TestCase):
    """#668 on the real simulator: floor 20 %, battery min SoC 10 %.

    The house draws 0.1 kWh per 15 min (1 % of the lossless 10 kWh battery)
    unless a test says otherwise; a charging slot takes 1.25 kWh (12.5 %).
    """

    def test_a_restores_the_floor_and_tops_up_for_the_pre_solar_morning(self) -> None:
        # Entered at 15 %: charge back to 20 % at 22:00 and hold.  06:00-08:00
        # drains 8 % before the sun comes up, so the band ends with a top-up
        # to 28 % — the minimum lands on the floor at 07:45.
        result, trace = self._run_overnight(soc=19.0, solar=_sunny)

        self.assertEqual(
            _charge_slots(result),
            {
                _id(_at(22)): 20,
                _id(_tomorrow(5, 15)): 28,
                _id(_tomorrow(5, 30)): 28,
                _id(_tomorrow(5, 45)): 28,
            },
        )
        self.assertEqual(
            _holds(result), _ids_between(_at(22, 15), _tomorrow(5, 15))
        )
        slots = _slots_by_id(trace)
        floor_gate = _gate(slots[_id(_at(22))], "cheap_window_floor")
        self.assertEqual(floor_gate["state"], "true")
        self.assertEqual(floor_gate["params"], {"floorSoc": 20, "entrySoc": 15.0})
        params = _gate(slots[_id(_tomorrow(5, 45))], "charge_needed")["params"]
        self.assertEqual(params["goalSoc"], 20)
        self.assertEqual(params["projectedWindowMinSoc"], 20.0)
        assert_trace_contract(self, trace)

    def test_b_charges_the_floor_plus_the_whole_day_deficit(self) -> None:
        # Entered at the 10 % min SoC, no sun tomorrow: 64 expensive buckets
        # drain 64 %, so the band ends charged to 20 + 64 = 84 %.
        result, trace = self._run_overnight(soc=14.0)

        top_up = _ids_between(_tomorrow(4), _tomorrow(6))
        self.assertEqual(
            _charge_slots(result),
            {_id(_at(22)): 20, **{slot_id: 84 for slot_id in top_up}},
        )
        (observation,) = trace.reserve_floor_observations
        self.assertIsNone(observation.limit)
        self.assertEqual(
            _gate(_slots_by_id(trace)[top_up[-1]], "cheap_window_capacity")["state"],
            "true",
        )

    def test_simulated_charge_stays_below_fractional_battery_cap(self) -> None:
        # Row B short of the floor: 84 % would be needed, but 80 % is the
        # highest integral inverter target under an 80.5 % battery cap.  The
        # best minimum (16 %) is still placed, and the cap is the limit.
        result, trace = self._run_overnight(soc=14.0, battery_max_soc=80.5)

        charged = _charge_slots(result)
        self.assertEqual(charged.pop(_id(_at(22))), 20)
        self.assertEqual(set(charged.values()), {80})
        slot = _slots_by_id(trace)[_id(_tomorrow(5, 45))]
        self.assertEqual(_gate(slot, "cheap_window_capacity")["state"], "false")
        self.assertEqual(
            _gate(slot, "charge_needed")["params"]["projectedWindowMinSoc"], 16.0
        )
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "cap")

    def test_max_grid_charge_soc_caps_the_top_up_but_not_the_floor(self) -> None:
        # Row A with a 25 % grid-charge cap: the floor charge back to 20 %
        # stays, the top-up stops at 25 % instead of 28 %.
        result, trace = self._run_overnight(
            soc=19.0, solar=_sunny, params={"max_grid_charge_soc": 25}
        )
        charged = _charge_slots(result)
        self.assertEqual(charged.pop(_id(_at(22))), 20)
        self.assertEqual(set(charged.values()), {25})
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "cap")

    def test_max_grid_charge_soc_caps_the_cheap_band_floor_charge(self) -> None:
        # A cap below the floor bounds the recovery charge too.
        result, _ = self._run_overnight(soc=14.0, params={"max_grid_charge_soc": 15})
        self.assertEqual(set(_charge_slots(result).values()), {15})

    def test_max_grid_charge_soc_below_min_soc_bounds_the_bridge_target(self) -> None:
        # A cap under the battery's 10 % min SoC acts as a cap at the minimum:
        # schedule validation rejects targets below it.
        result, _ = self._run_overnight(soc=60.0, params={"max_grid_charge_soc": 5})
        targets = _charge_slots(result).values()
        self.assertTrue(targets)
        self.assertGreaterEqual(min(targets), 10)
        self.assertLessEqual(max(targets), 10)

    def test_live_soc_above_max_grid_charge_soc_plans_within_the_cap(self) -> None:
        # Live 95 % with a 90 % cap under a 100 % inverter ceiling: the plan is
        # valid and nothing it writes in the cheap band targets above 90 %.
        result, _ = self._run_overnight(
            soc=95.0, house=lambda _at: 0.3, params={"max_grid_charge_soc": 90}
        )
        targets = _charge_slots(result).values()
        self.assertTrue(targets)
        self.assertLessEqual(max(targets), 90)

    def test_solar_still_charges_above_max_grid_charge_soc(self) -> None:
        # Row A capped at 25 %: the grid stops there, but tomorrow's sun fills
        # the battery past 90 % in the forecast of the written plan.
        from custom_components.helman.automation.optimizers.self_sustainability import (
            build_horizon_simulator,
        )
        from custom_components.helman.scheduling.schedule import parse_slot_id

        snapshot = self._overnight_snapshot(soc=19.0, solar=_sunny)
        config = make_optimizer_config(
            id="grid-bridge-charge",
            kind="battery_reserve",
            params={"max_grid_charge_soc": 25},
            conditions=[{"reserve_floor_soc": 20}],
        )
        result = build_battery_reserve_optimizer(config).optimize(snapshot, config)
        self.assertEqual(max(_charge_slots(result).values()), 25)
        trajectory = build_horizon_simulator(snapshot, appliance_id=config.id).simulate(
            {},
            action_overrides={
                parse_slot_id(slot_id): inverter_action(actions)
                for slot_id, actions in result.slots.items()
            },
        ).soc_by_bucket
        self.assertGreater(max(trajectory.values()), 90)

    def test_c_sizes_the_hold_on_the_window_minimum_not_the_pinned_rail(self) -> None:
        # Entered at 92 %, no sun: the rail enters 06:00 at 60 % and pins at
        # 10 % by 18:30, so `entry + dip` would be 70 %.  Keeping 20 % at
        # 21:45 needs 84 % at 06:00: hold from midnight, no charge.
        result, trace = self._run_overnight(soc=96.0)

        self.assertEqual(_charge_slots(result), {})
        self.assertEqual(_holds(result), _ids_between(_tomorrow(0), _tomorrow(6)))
        params = _gate(_slots_by_id(trace)[_id(_tomorrow(5, 45))], "charge_needed")[
            "params"
        ]
        self.assertEqual(params["projectedWindowMinSoc"], 20.0)
        self.assertIsNone(params["chargeTargetSoc"])

    def test_d_holds_earlier_to_cover_the_pre_solar_morning(self) -> None:
        # Entered at 42 %, the battery would reach 10 % by 06:00.  `entry +
        # dip` holds from 03:30 to enter at 20 %; the morning before the sun
        # needs 28 %, so the hold starts at 01:30.  The floor step holds from
        # 03:30, the first slot that would end below the floor, and buys
        # nothing.
        result, trace = self._run_overnight(soc=46.0, solar=_sunny)

        self.assertEqual(_charge_slots(result), {})
        self.assertEqual(
            _holds(result), _ids_between(_tomorrow(1, 30), _tomorrow(6))
        )
        params = _gate(_slots_by_id(trace)[_id(_tomorrow(1, 30))], "charge_needed")[
            "params"
        ]
        self.assertEqual(params["projectedWindowMinSoc"], 20.0)

    def test_e_writes_nothing_for_a_dip_after_solar_filled_the_battery(self) -> None:
        # The sun fills the battery by noon; a heavy evening pins it at 10 %
        # anyway.  Nothing bought overnight survives the full battery.
        def house(at: datetime) -> float:
            return 0.3 if at.date() > DAY and 14 <= at.hour < 22 else 0.1

        def solar(at: datetime) -> float:
            return 1.35 if at.date() > DAY and 8 <= at.hour < 14 else 0.0

        result, trace = self._run_overnight(soc=64.0, solar=solar, house=house)

        self.assertEqual(result.slots, {})
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "cap")
        self.assertFalse(observation.bridge_written)
        gate = _gate(_slots_by_id(trace)[_id(_at(22))], "charge_needed")
        self.assertEqual(gate["state"], "false")
        self.assertEqual(gate["params"], {"goalSoc": 10.0, "solarDipFloorSoc": None, "solarDipBufferPct": None, "expensiveWindowBufferPct": None, "projectedWindowMinSoc": 10.0})

    def test_f_keeps_the_floor_even_when_the_expensive_window_is_covered(self) -> None:
        # Entered at 15 %; a light night and early sun carry the window well
        # above the floor, so the rail says covered.  The band is still
        # brought back to 20 % and held — and nothing more is bought.
        def house(at: datetime) -> float:
            return 0.02 if _at(22) <= at < _tomorrow(6) else 0.1

        def solar(at: datetime) -> float:
            return 0.6 if _tomorrow(4) <= at < _tomorrow(18) else 0.0

        result, trace = self._run_overnight(soc=17.0, solar=solar, house=house)

        self.assertEqual(_charge_slots(result), {_id(_at(22)): 20})
        self.assertEqual(_holds(result), _ids_between(_at(22, 15), _tomorrow(6)))
        slot = _slots_by_id(trace)[_id(_at(22))]
        self.assertEqual(_gate(slot, "cheap_window_floor")["state"], "true")
        self.assertEqual(_node(slot, "reserve_floor_soc")["state"], "true")
        (observation,) = trace.reserve_floor_observations
        self.assertTrue(observation.bridge_written)
        assert_trace_contract(self, trace)

    def test_g_charges_the_first_horizon_slot_from_the_live_soc(self) -> None:
        # The run starts inside the cheap band, at 15 %.
        result, trace = self._run_overnight(soc=15.0, solar=_sunny, now=_at(23))

        first = min(_charge_slots(result).items())
        self.assertEqual(first, (_id(_at(23)), 20))
        self.assertEqual(
            _gate(_slots_by_id(trace)[_id(_at(23))], "cheap_window_floor")["params"],
            {"floorSoc": 20, "entrySoc": 15.0},
        )

    def test_i_holds_a_battery_at_the_floor_instead_of_cycling_it(self) -> None:
        # #719: a run at 22:30 finds the battery back at the 20 % floor while
        # the house draws 2.5 kWh per 15 min until 02:00.  The slot is entered
        # at the floor but would end at 10 %: hold it, never charge the next
        # slot back to the floor.  Only the pre-solar top-up is bought.
        result, trace = self._run_overnight(
            soc=20.0, solar=_sunny, house=_heavy_until_two, now=_at(22, 30)
        )

        self.assertEqual(
            _charge_slots(result),
            {
                _id(_tomorrow(5, 15)): 28,
                _id(_tomorrow(5, 30)): 28,
                _id(_tomorrow(5, 45)): 28,
            },
        )
        self.assertEqual(
            _holds(result), _ids_between(_at(22, 30), _tomorrow(5, 15))
        )
        self.assertEqual(
            _gate(_slots_by_id(trace)[_id(_at(22, 30))], "cheap_window_floor")[
                "params"
            ],
            {"floorSoc": 20, "entrySoc": 20.0},
        )

    def test_j_holds_a_slot_entered_above_the_floor_that_would_end_below(
        self,
    ) -> None:
        # Entered at 25 %, the slot would end at 15 %: held whole, the few
        # percent kept for the expensive window rather than bought back.
        result, trace = self._run_overnight(
            soc=25.0, solar=_sunny, house=_heavy_until_two, now=_at(22, 30)
        )

        self.assertNotIn(_id(_at(22, 30)), _charge_slots(result))
        self.assertNotIn(_id(_at(22, 45)), _charge_slots(result))
        self.assertEqual(min(_holds(result)), _id(_at(22, 30)))
        self.assertEqual(
            _gate(_slots_by_id(trace)[_id(_at(22, 30))], "cheap_window_floor")[
                "params"
            ],
            {"floorSoc": 20, "entrySoc": 25.0},
        )

    def test_k_buffer_bridges_a_window_the_bare_reserve_covers(self) -> None:
        # Entered at 69 %, the minimum before the sun is 25 % at 07:45: above
        # the 20 % reserve, below reserve + a 10 pp buffer.  The last five
        # cheap slots are held to keep 30 %.
        bare, bare_trace = self._run_overnight(soc=69.0, solar=_sunny)
        zero, _ = self._run_overnight(
            soc=69.0, solar=_sunny, conditions={"expensive_window_buffer_pct": 0}
        )
        result, trace = self._run_overnight(
            soc=69.0, solar=_sunny, conditions={"expensive_window_buffer_pct": 10}
        )

        self.assertEqual(bare.slots, {})
        self.assertEqual(zero.slots, {})
        self.assertFalse(bare_trace.reserve_floor_observations[0].bridge_written)
        self.assertEqual(_charge_slots(result), {})
        self.assertEqual(_holds(result), _ids_between(_tomorrow(4, 45), _tomorrow(6)))
        params = _gate(_slots_by_id(trace)[_id(_tomorrow(5, 45))], "charge_needed")["params"]
        self.assertEqual(params["goalSoc"], 30)
        self.assertEqual(params["expensiveWindowBufferPct"], 10)
        self.assertEqual(params["projectedWindowMinSoc"], 30.0)
        # A buffer-only miss: the 20 % reserve itself is never breached.
        self.assertEqual(
            _node(_slots_by_id(trace)[_id(_tomorrow(5, 45))], "reserve_floor_soc")["state"],
            "false",
        )
        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.reserve_floor_soc, 20)
        self.assertTrue(observation.bridge_written)
        assert_trace_contract(self, trace)

    def test_l_buffer_leaves_the_cheap_band_floor_at_the_reserve(self) -> None:
        # Row A with a 10 pp buffer: the band is still restored to 20 %, only
        # the pre-solar top-up aims at 30 %.
        result, trace = self._run_overnight(
            soc=19.0, solar=_sunny, conditions={"expensive_window_buffer_pct": 10}
        )

        charged = _charge_slots(result)
        self.assertEqual(charged.pop(_id(_at(22))), 20)
        self.assertEqual(set(charged.values()), {38})
        slots = _slots_by_id(trace)
        self.assertEqual(
            _gate(slots[_id(_at(22))], "cheap_window_floor")["params"],
            {"floorSoc": 20, "entrySoc": 15.0},
        )
        self.assertEqual(
            _gate(slots[_id(_tomorrow(5, 45))], "charge_needed")["params"]["goalSoc"], 30
        )

    def test_h_leaves_a_cheap_band_without_expensive_band_alone(self) -> None:
        bands = (
            ImportBand(level="cheap", start=_at(22), end=_tomorrow(6)),
            ImportBand(level="normal", start=_tomorrow(6), end=_tomorrow(22)),
        )
        result, _trace = self._run_overnight(soc=19.0, bands=bands)

        self.assertEqual(result.slots, {})

    def test_horizon_ending_inside_the_window_falls_back_to_the_rail(self) -> None:
        # The expensive band runs past the horizon's end (21:00 the day after
        # tomorrow) and its only dip lies in that last, unsimulated hour.  The
        # simulator cannot see it, so the rail sizes the bridge: 60 + 10.
        last_hour = _tomorrow(21) + timedelta(days=1)
        bands = (
            ImportBand(level="cheap", start=_at(22), end=_tomorrow(6)),
            ImportBand(
                level="expensive",
                start=_tomorrow(6),
                end=last_hour + timedelta(hours=1),
            ),
        )

        def house(at: datetime) -> float:
            return 1.25 if last_hour <= at else 0.0

        result, trace = self._run_overnight(soc=60.0, house=house, bands=bands)

        self.assertTrue(_charge_slots(result))
        self.assertEqual(set(_charge_slots(result).values()), {70})
        (observation,) = trace.reserve_floor_observations
        self.assertTrue(observation.bridge_written)

    def _run_overnight(
        self,
        *,
        soc: float,
        solar=lambda _at: 0.0,
        house=lambda _at: 0.1,
        now: datetime = _at(21),
        battery_max_soc: float = 100.0,
        bands: tuple[ImportBand, ...] = _OVERNIGHT_BANDS,
        conditions: dict | None = None,
        params: dict | None = None,
    ):
        """The overnight bands on the real simulator, starting at ``soc``."""
        snapshot = self._overnight_snapshot(
            soc=soc,
            solar=solar,
            house=house,
            now=now,
            battery_max_soc=battery_max_soc,
            bands=bands,
        )
        config = make_optimizer_config(
            id="grid-bridge-charge",
            kind="battery_reserve",
            params=params or {},
            conditions=[{"reserve_floor_soc": 20} | (conditions or {})],
        )
        return run_optimizer_with_trace(
            build_battery_reserve_optimizer(config),
            snapshot,
            config,
            reference_time=now,
        )

    @staticmethod
    def _overnight_snapshot(
        *,
        soc: float,
        solar=lambda _at: 0.0,
        house=lambda _at: 0.1,
        now: datetime = _at(21),
        battery_max_soc: float = 100.0,
        bands: tuple[ImportBand, ...] = _OVERNIGHT_BANDS,
    ) -> OptimizationSnapshot:
        """``solar`` and ``house`` give kWh per 15-min bucket.  The rail is the
        same walk without any action, clamped to the battery's SoC range.
        """
        series = []
        energy = soc / 10
        for index in range(49 * 4):
            at = now + timedelta(minutes=15 * index)
            flow = solar(at) - house(at)
            energy = min(
                10.0 * battery_max_soc / 100,
                max(1.0, energy + max(-1.25, min(1.25, flow))),
            )
            series.append({
                "timestamp": _id(at),
                "durationHours": 0.25,
                "solarKwh": solar(at),
                "baselineHouseKwh": house(at),
                "socPct": energy * 10,
            })
        return _with_real_battery(
            _make_snapshot(
                soc_series=series,
                import_points=_import_points({}),
                bands=bands,
                now=now,
            ),
            soc=soc,
            battery_max_soc=battery_max_soc,
        )


def _holds(result: ScheduleDocument) -> list[str]:
    return sorted(
        slot_id
        for slot_id, actions in result.slots.items()
        if inverter_action(actions).kind == "stop_discharging"
    )


def _ids_between(start: datetime, end: datetime) -> list[str]:
    ids = []
    while start < end:
        ids.append(_id(start))
        start += timedelta(minutes=15)
    return ids


class BatteryReserveTraceContractTests(unittest.TestCase):
    def test_bridge_and_ranking_reasons_and_contract(self) -> None:
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        prices_map = {p["timestamp"]: p for p in prices}
        prices_map[_slot_id(7, 0)]["value"] = 1.0
        optimizer = build_battery_reserve_optimizer(_make_config())
        snapshot = _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS)

        _result, trace = run_optimizer_with_trace(
            optimizer, snapshot, _make_config(), reference_time=REFERENCE_TIME
        )
        assert_trace_contract(self, trace)
        step = trace_rows_payload(trace)["steps"][0]

        slots = _slots_by_id(trace)
        chosen = slots[_slot_id(7, 0)]
        self.assertEqual(chosen["verdict"], "execute")
        self.assertEqual(_gate(chosen, "window_soc_known")["state"], "true")
        self.assertEqual(_gate(chosen, "charge_needed")["state"], "true")
        self.assertEqual(_gate(chosen, "slot_available")["state"], "true")
        # Ownership is stated once, by the node the ranking owns; the writer's
        # veto would only repeat it.
        self.assertIsNone(_gate(chosen, "blocked_user_owned"))
        rank = _gate(chosen, "cheapest_rank")
        self.assertEqual(rank["state"], "true")
        self.assertEqual(rank["params"]["rank"], 1)
        self.assertEqual(rank["params"]["slotsNeeded"], 1)

    def test_ranking_is_an_ordinal_not_a_boolean(self) -> None:
        """A slot that lost to cheaper ones carries its position, not a code."""
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        prices_map = {p["timestamp"]: p for p in prices}
        prices_map[_slot_id(7, 0)]["value"] = 1.0
        optimizer = build_battery_reserve_optimizer(_make_config())
        snapshot = _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS)

        _result, trace = run_optimizer_with_trace(
            optimizer, snapshot, _make_config(), reference_time=REFERENCE_TIME
        )

        assert_trace_contract(self, trace)
        slots = _slots_by_id(trace)
        loser = slots[_slot_id(6, 0)]
        self.assertEqual(loser["verdict"], "skip")
        rank = _gate(loser, "cheapest_rank")
        self.assertEqual(rank["state"], "false")
        self.assertGreater(rank["params"]["rank"], rank["params"]["slotsNeeded"])
        # The whole 06:00-08:00 window is ranked.
        self.assertEqual(rank["params"]["rankOf"], 2 * (60 // SCHEDULE_SLOT_MINUTES))
        self.assertEqual(rank["params"]["chosenPrice"], 1.0)
        # Everything upstream of the ranking still passed for this slot.
        self.assertEqual(_gate(loser, "charge_needed")["state"], "true")
        self.assertEqual(_gate(loser, "cheap_window_capacity")["state"], "true")

    def test_a_user_owned_cheap_slot_never_reaches_the_ranking(self) -> None:
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        prices_map = {p["timestamp"]: p for p in prices}
        prices_map[_slot_id(7, 0)]["value"] = 1.0
        schedule_document = ScheduleDocument(
            execution_enabled=True,
            slots={
                _slot_id(7, 0): {
                    "inverter": {"kind": "normal", "setBy": "user"},
                    "appliances": {},
                }
            },
        )
        optimizer = build_battery_reserve_optimizer(_make_config())
        snapshot = _make_snapshot(
            soc_series=soc,
            import_points=prices,
            bands=_BANDS,
            schedule_document=schedule_document,
        )

        _result, trace = run_optimizer_with_trace(
            optimizer, snapshot, _make_config(), reference_time=REFERENCE_TIME
        )

        assert_trace_contract(self, trace)
        owned = _slots_by_id(trace)[_slot_id(7, 0)]
        self.assertEqual(owned["verdict"], "skip")
        self.assertEqual(_gate(owned, "slot_available")["state"], "false")
        # Dropped before the ranking, so it has no rank at all.
        self.assertIsNone(_gate(owned, "cheapest_rank"))

    def test_window_covered_resolves_the_floor_as_a_window_scoped_node(self) -> None:
        """`reserve_floor_soc` is self-gating: the rails leave it unevaluated.

        It is answered per *expensive* band while the slots carrying the answer
        lie in the *preceding cheap* one, so the node is window-scoped — a
        run-scoped cell would span a horizon whose answer changes per band.
        """
        soc = _soc_series({0: 80, 6: 80, 8: 70, 9: 60, 10: 60})
        prices = _import_points({6: 2.0, 8: 6.0})
        optimizer = build_battery_reserve_optimizer(_make_config())
        snapshot = _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS)

        _result, trace = run_optimizer_with_trace(
            optimizer, snapshot, _make_config(), reference_time=REFERENCE_TIME
        )
        assert_trace_contract(self, trace)

        slots = _slots_by_id(trace)
        cheap = slots[_slot_id(6, 0)]
        floor = _node(cheap, "reserve_floor_soc")
        self.assertEqual(floor["state"], "false")  # covered: no dip below the floor
        self.assertEqual(floor["scope"], "window")
        self.assertEqual(floor.get("value"), 30)
        self.assertEqual(floor.get("actual"), 60.0)  # the window's projected minimum
        self.assertEqual(cheap["verdict"], "skip")

        # A slot no bridging window reaches keeps the unevaluated placeholder:
        # nothing consulted the floor there.
        untouched = slots[_slot_id(20, 0)]
        self.assertEqual(_node(untouched, "reserve_floor_soc")["state"], "not_evaluated")
        self.assertIsNone(_gate(untouched, "window_soc_known"))

    def test_reserve_floor_observation_records_a_capacity_bound_bridge(
        self,
    ) -> None:
        # The window dips to 5 % against a 30 % floor: entering it at 40 %
        # needs a 65 % target, two cheap slots' worth of charge from 45 %,
        # but the user owns every cheap slot except 07:00.
        soc = _soc_series({0: 45, 6: 45, 7: 40, 9: 5, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        every_cheap_slot_but_07_00 = ScheduleDocument(
            execution_enabled=True,
            slots={
                _slot_id(hour, minute): build_controllable_actions(
                    inverter=ScheduleAction(kind="normal", set_by="user")
                )
                for hour, minute in (
                    (6, 0), (6, 15), (6, 30), (6, 45), (7, 15), (7, 30), (7, 45)
                )
            },
        )
        _result, trace = run_optimizer_with_trace(
            build_battery_reserve_optimizer(_make_config()),
            _make_snapshot(
                soc_series=soc,
                import_points=prices,
                bands=_BANDS,
                schedule_document=every_cheap_slot_but_07_00,
            ),
            _make_config(),
            reference_time=REFERENCE_TIME,
        )

        (observation,) = trace.reserve_floor_observations
        self.assertEqual(observation.limit, "capacity")
        self.assertTrue(observation.bridge_written)

    def test_reserve_floor_observations_record_each_overlapping_window(self) -> None:
        # Two expensive bands overlap at 09:00-10:00: the trace keeps one raw
        # observation per evaluated window, not one per slot.  The first
        # group's condition is off, so the second group answers.
        bands = _BANDS + (ImportBand(level="expensive", start=_at(9), end=_at(11)),)
        soc = _soc_series({0: 45, 6: 45, 7: 40, 9: 5, 10: 60, 11: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        config = _make_config(
            conditions=[
                {
                    "reserve_floor_soc": 50,
                    "custom": [
                        {"condition": "state", "entity_id": "input_boolean.away", "state": "on"}
                    ],
                },
                {"reserve_floor_soc": 30},
            ]
        )

        _result, trace = run_optimizer_with_trace(
            build_battery_reserve_optimizer(config),
            _make_snapshot(
                soc_series=soc,
                import_points=prices,
                bands=bands,
                condition_met_by_optimizer_id={config.id: (False, True)},
            ),
            config,
            reference_time=REFERENCE_TIME,
        )

        self.assertEqual(
            trace.reserve_floor_observations,
            tuple(
                ReserveFloorObservation(
                    optimizer_id=config.id,
                    group_index=1,
                    window=window,
                    reserve_floor_soc=30,
                    conditions_active=True,
                    projected_min_soc=5.0,
                    bridge_written=True,
                    limit=None,
                )
                for window in ((_slot_id(8), _slot_id(10)), (_slot_id(9), _slot_id(11)))
            ),
        )

    def test_reserve_floor_observations_never_reach_the_payload(self) -> None:
        # They are a diagnostic collector only: neither the trace rows nor the
        # optimizer explanations carry them to the wire or the inspector.
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})

        _result, trace = run_optimizer_with_trace(
            build_battery_reserve_optimizer(_make_config()),
            _make_snapshot(soc_series=soc, import_points=prices, bands=_BANDS),
            _make_config(),
            reference_time=REFERENCE_TIME,
        )

        self.assertEqual(len(trace.reserve_floor_observations), 1)
        self.assertNotIn("reserveFloorObservation", json.dumps(trace_rows_payload(trace)))
        for explanation in trace.optimizer_explanations():
            self.assertNotIn("reserveFloor", json.dumps(explanation.to_rows()))

    def test_battery_params_missing_is_a_skipped_step(self) -> None:
        soc = _soc_series({0: 45, 6: 45, 8: 40, 9: 20, 10: 60})
        prices = _import_points({6: 3.0, 8: 6.0})
        optimizer = build_battery_reserve_optimizer(_make_config())
        snapshot = _make_snapshot(
            soc_series=soc,
            import_points=prices,
            bands=_BANDS,
            battery_configured=False,
        )

        _result, trace = run_optimizer_with_trace(
            optimizer, snapshot, _make_config(), reference_time=REFERENCE_TIME
        )

        assert_trace_contract(self, trace)
        explanation = explanation_rows(trace)
        self.assertEqual(explanation["status"], "skipped")
        self.assertEqual(explanation.get("statusReason"), "battery_params_missing")
        self.assertEqual({slot["verdict"] for slot in explanation["slots"]}, {"skip"})


from automation_trace_contract import trace_rows_payload


class ExpensiveReserveHoldTests(unittest.TestCase):
    def _run(self, *, hold=True, solar=False, user=False, simulator=True, initial=22, cheap=False, end=10, buffer=None, dip_buffer=None):
        series = []
        for index in range(48 * 4):
            at = _at(6 if cheap else 8) + timedelta(minutes=15 * index)
            series.append({"timestamp": at.isoformat(timespec="seconds"),
                "durationHours": 0.25, "solarKwh": 1 if solar and at.hour >= 9 else 0,
                "baselineHouseKwh": 0.25, "socPct": 15})
        document = ScheduleDocument()
        if user:
            document.slots[_slot_id(8, 30)] = build_controllable_actions(
                inverter=ScheduleAction(kind="charge_to_target_soc", target_soc=25, set_by="user"))
        snapshot = _make_snapshot(soc_series=series, import_points=_import_points({8: 6}),
            bands=((ImportBand(level="cheap", start=_at(6), end=_at(8)),) if cheap else ())
                + (ImportBand(level="expensive", start=_at(8), end=_at(end)),),
            now=_at(6 if cheap else 8), schedule_document=document)
        snapshot = _with_real_battery(snapshot, soc=initial, battery_max_soc=100)
        config = make_optimizer_config(id="reserve", kind="battery_reserve",
            conditions=[{"reserve_floor_soc": 20, "hold_reserve_in_expensive_windows": hold,
                          "solar_dip_floor_soc": 12}
                | ({} if buffer is None else {"expensive_window_buffer_pct": buffer})
                | ({} if dip_buffer is None else {"solar_dip_buffer_pct": dip_buffer})])
        if not simulator:
            with patch("custom_components.helman.automation.optimizers.self_sustainability.build_horizon_simulator", return_value=None):
                return run_optimizer_with_trace(build_battery_reserve_optimizer(config), snapshot, config, reference_time=_at(6 if cheap else 8))
        return run_optimizer_with_trace(build_battery_reserve_optimizer(config), snapshot, config, reference_time=_at(6 if cheap else 8))

    def test_inside_expensive_window_holds_from_crossing_and_traces_floor(self):
        result, trace = self._run()
        self.assertEqual(len(result.slots), 8)
        for slot in _slots_by_id(trace).values():
            gate = _gate(slot, "reserve_hold")
            if gate:
                self.assertEqual(gate["params"]["requiredSoc"], 20)
                self.assertFalse(gate["params"]["solarRecovers"])
                self.assertLess(gate["params"]["projectedSoc"], 20)
                self.assertEqual(_node(slot, "reserve_floor_soc")["state"], "true")

    def test_off_and_no_simulator_do_not_hold(self):
        self.assertEqual(self._run(hold=False)[0].slots, {})
        self.assertEqual(self._run(simulator=False)[0].slots, {})

    def test_solar_recovered_dip_holds_at_dip_floor_and_releases(self):
        result, trace = self._run(solar=True, initial=14)
        self.assertTrue(result.slots)
        self.assertTrue(all(slot < _slot_id(9) for slot in result.slots))
        gates = [_gate(slot, "reserve_hold") for slot in _slots_by_id(trace).values()]
        gates = [gate for gate in gates if gate]
        self.assertTrue(gates)
        self.assertTrue(all(gate["params"]["requiredSoc"] == 12 and gate["params"]["solarRecovers"] for gate in gates))

    def test_covered_window_has_no_hold(self):
        self.assertEqual(self._run(initial=80)[0].slots, {})

    def test_buffer_does_not_raise_the_hold(self):
        # 42 % drains to 22 % inside the window: below reserve + buffer, never
        # below the reserve, so nothing holds.
        self.assertEqual(self._run(initial=42, buffer=10)[0].slots, {})
        self.assertEqual(self._run(initial=30, buffer=10)[0].slots, self._run(initial=30)[0].slots)

    def test_dip_buffer_does_not_raise_the_hold(self):
        result, trace = self._run(solar=True, initial=14, dip_buffer=5)
        self.assertEqual(result.slots, self._run(solar=True, initial=14)[0].slots)
        gates = [_gate(slot, "reserve_hold") for slot in _slots_by_id(trace).values()]
        self.assertTrue(any(gates))
        self.assertTrue(all(gate["params"]["requiredSoc"] == 12 for gate in gates if gate))

    def test_user_owned_expensive_slot_is_preserved(self):
        result, _ = self._run(user=True)
        self.assertEqual(inverter_action(result.slots[_slot_id(8, 30)]).set_by, "user")

    def test_boolean_field_is_strict_and_serializes(self):
        from custom_components.helman.automation import fields as F
        field = F.boolean("hold", default=False)
        self.assertEqual(field.to_dict()["type"], "boolean")
        for value in (True, False):
            self.assertIs(F.read_field(field, value, path="hold"), value)
        for value in (1, "true"):
            with self.assertRaises(AutomationConfigError) as raised:
                F.read_field(field, value, path="hold")
            self.assertEqual(raised.exception.code, "invalid_type")


    def test_sufficient_cheap_charge_needs_no_expensive_hold(self):
        enabled, _ = self._run(cheap=True)
        disabled, _ = self._run(cheap=True, hold=False)
        self.assertEqual(enabled.slots, disabled.slots)
        self.assertTrue(_charge_slots(enabled))
        self.assertTrue(all(slot < _slot_id(8) for slot in enabled.slots))

    def test_heat_pump_residual_preserves_cheap_plan(self):
        enabled, _ = self._run(cheap=True, end=22)
        disabled, _ = self._run(cheap=True, end=22, hold=False)
        self.assertEqual({slot: actions for slot, actions in enabled.slots.items() if slot < _slot_id(8)}, disabled.slots)
        held = [slot for slot in enabled.slots if slot >= _slot_id(8)]
        self.assertTrue(held)
        self.assertEqual(held[-1], _slot_id(21, 45))


    def test_reserve_qualifiers_are_read_per_group(self):
        config = make_optimizer_config(id="reserve", kind="battery_reserve",
            conditions=[{"reserve_floor_soc": 20, "solar_dip_floor_soc": 10, "hold_reserve_in_expensive_windows": False},
                        {"reserve_floor_soc": 30, "hold_reserve_in_expensive_windows": True}])
        self.assertEqual(config.conditions[0].condition_values["solar_dip_floor_soc"], 10)
        self.assertIs(config.conditions[0].condition_values["hold_reserve_in_expensive_windows"], False)
        self.assertNotIn("solar_dip_floor_soc", config.conditions[1].condition_values)
        self.assertIs(config.conditions[1].condition_values["hold_reserve_in_expensive_windows"], True)


if __name__ == "__main__":
    unittest.main()
