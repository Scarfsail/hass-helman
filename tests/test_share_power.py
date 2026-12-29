"""Live share power: a meterless child's part of its parent's own power.

The AC breaker meters four air conditioners together. Each one's live power is
the breaker's *own* power — its reading minus its metered children's — split by
their learned power, and the breaker's remainder is own power minus those
shares. The breaker feeds nothing else unless a test says so. The tree is built by the real tree builder and the
split computed by the real live tracker, so the wiring between the two is what
is tested, not a hand-written tree.
"""

from __future__ import annotations

from _fakes import FakeHass, FakeRecorder, LiveTicks, learned_member, make_live_tracker

import asyncio
import importlib
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from custom_components.helman.appliance_runtime_history import (
    ApplianceRuntimeHistoryReader,
    ApplianceRuntimeRequest,
)
from custom_components.helman.controllables.config import (
    is_active_state,
    running_active_states,
)
from custom_components.helman.power_reading import state_watts

tree_builder = importlib.import_module("custom_components.helman.tree_builder")
recorder_module = importlib.import_module(
    "custom_components.helman.appliance_runtime_history"
)
appliance_energy_module = importlib.import_module(
    "custom_components.helman.training.appliance_energy"
)

HOUSE = "sensor.house_power"
BREAKER_POWER = "sensor.breaker_power"
HEATER_POWER = "sensor.heater_power"
BREAKER = "sensor.breaker_energy"
BREAKER_SWITCH = "switch.breaker"
REMAINDER = "sensor.helman_unmeasured_power_breaker_energy"
ROOMS = ("living_room", "bedroom", "office")


def _share(room: str) -> str:
    return f"sensor.helman_share_power_klima_{room}"


def _learned(idle_kw: float = 0.0, **members: dict) -> dict:
    """The breaker's stored ``shared_meters`` entry, rooms by name."""
    return {
        BREAKER: {
            "idle_kw": idle_kw,
            "members": {f"klima-{room}": member for room, member in members.items()},
        }
    }


def _ac(room: str, kw: float | None, source: str | None = "steps") -> dict:
    return learned_member(f"climate.{room}", kw, source)


def _devices(*, metered_child: bool = False, complete: bool = True) -> list[dict]:
    children: list[dict] = [
        {
            "id": f"klima-{room}",
            "kind": "climate",
            "schedulable": True,
            "controls": {"climate": {"entity_id": f"climate.{room}"}},
        }
        for room in ROOMS
    ]
    if metered_child:
        children.insert(
            0,
            {
                "id": "heater",
                "consumption": {
                    "energy_entity_id": "sensor.heater_energy",
                    "power_entity_id": HEATER_POWER,
                },
            },
        )
    return [
        {
            "id": "breaker",
            "controls": {"switch": {"entity_id": BREAKER_SWITCH}},
            "consumption": {
                "energy_entity_id": BREAKER,
                "power_entity_id": BREAKER_POWER,
                "all_devices_known": complete,
            },
            "children": children,
        }
    ]


class _States:
    """States by entity id; ``units`` gives an entity a unit of measurement."""

    def __init__(self, mapping: dict[str, str], units: dict[str, str] | None = None) -> None:
        self.mapping = mapping
        self.units = units or {}

    def get(self, entity_id: str):
        raw = self.mapping.get(entity_id)
        if raw is None:
            return None
        unit = self.units.get(entity_id)
        return SimpleNamespace(
            state=raw, attributes={} if unit is None else {"unit_of_measurement": unit}
        )


def make_breaker_tracker(
    states: dict[str, str],
    *,
    metered_child: bool = False,
    complete: bool = True,
    learned: dict | None = None,
    units: dict[str, str] | None = None,
    tree: dict | None = None,
) -> LiveTicks:
    """A live tracker on the tree the builder makes of the AC breaker config
    (or on ``tree``), driven tick by tick."""
    config = {
        "data_and_learning": {"recent_power_history": {"samples": 60, "sampling_interval_seconds": 1}},
        "energy_nodes": {"house": {"entities": {"power": HOUSE}}},
        "devices": {"consumers": _devices(metered_child=metered_child, complete=complete)},
    }
    hass = FakeHass()
    hass.states = _States(states, units)
    if tree is None:
        tree = _build_tree(hass, config)
    live = LiveTicks(hass, make_live_tracker(hass, config, learned=learned))
    live.config = config
    live.hass = hass
    live.track(tree)
    return live


def _build_tree(hass, config) -> dict:
    return asyncio.run(tree_builder.HelmanTreeBuilder(hass, config).build()).tree


def _tick(live: LiveTicks) -> tuple[float | None, dict]:
    """One tick: the breaker's remainder and each room's share, as sent."""
    values = live.tick(datetime(2026, 9, 26, 12, 0, 0, tzinfo=timezone.utc))
    return values.get(REMAINDER), {_share(room): values[_share(room)] for room in ROOMS}


class SharePowerTests(unittest.TestCase):
    def _run(
        self,
        running: tuple[str, ...],
        *,
        extra: dict[str, str] | None = None,
        **tracker_options,
    ):
        states = {
            HOUSE: "3000",
            BREAKER_POWER: "1000",
            **{f"climate.{room}": "heat" if room in running else "off" for room in ROOMS},
            **(extra or {}),
        }
        live = make_breaker_tracker(
            states, metered_child=HEATER_POWER in states, **tracker_options
        )
        return live, _tick(live)

    def test_power_reading_converts_live_units_before_polarity(self) -> None:
        # The reading every live power goes through.
        for unit, expected in (("kW", 2400), ("KW", 2400), ("kw", 2400), ("MW", 2400000), ("mW", None), ("W", 2.4), ("w", 2.4), (None, 2.4), ("VA", None)):
            with self.subTest(unit=unit):
                state = SimpleNamespace(
                    state="-2.4", attributes={"unit_of_measurement": unit}
                )
                self.assertEqual(state_watts(state, "negative"), expected)

    def test_tick_converts_mixed_units_before_computing_remainder(self) -> None:
        tree = {
            "sources": [],
            "consumers": [
                {
                    "id": "house",
                    "powerSensorId": HOUSE,
                    "children": [
                        {"id": "a", "powerSensorId": BREAKER_POWER, "children": []},
                        {"id": "b", "powerSensorId": HEATER_POWER, "children": []},
                        {"id": "rest", "powerSensorId": "sensor.house_rest", "isUnmeasured": True, "children": []},
                    ],
                }
            ],
        }
        live = make_breaker_tracker(
            {HOUSE: "2.4", BREAKER_POWER: "150", HEATER_POWER: "500"},
            units={HOUSE: "kW"},
            tree=tree,
        )

        self.assertEqual(live.tick()["sensor.house_rest"], 1750.0)

    def test_a_complete_circuit_leaves_nothing_unmeasured(self) -> None:
        """Idle 90 W split among all three, the rest by learned power."""
        learned = _learned(
            0.09, living_room=_ac("living_room", 2.0, "energy"), bedroom=_ac("bedroom", 1.0)
        )
        for running, expected in (
            ((), (1000 / 3, 1000 / 3, 1000 / 3)),
            (("bedroom",), (30, 940, 30)),
            (("living_room", "bedroom"), (30 + 910 * 2 / 3, 30 + 910 / 3, 30)),
        ):
            with self.subTest(running=running):
                _c, (remainder, shares) = self._run(running, learned=learned)

                for room, watts in zip(ROOMS, expected):
                    self.assertAlmostEqual(shares[_share(room)], watts)
                self.assertAlmostEqual(remainder, 0.0)

    def test_nothing_is_unmeasured_as_a_complete_circuits_breaker_goes_off_and_on(
        self,
    ) -> None:
        """The smoothing holds the old power for some ticks after the switch:
        it still belongs to the children, evenly, since none of them runs."""
        live, _first = self._run(("bedroom",), extra={BREAKER_SWITCH: "on"})
        for switch, power in (("off", "0"), ("on", "1000")):
            live.hass.states.mapping.update({BREAKER_SWITCH: switch, BREAKER_POWER: power})
            for tick in range(20):
                with self.subTest(switch=switch, tick=tick):
                    remainder, shares = _tick(live)

                    self.assertAlmostEqual(remainder, 0.0)
                    self.assertTrue(all(watts >= 0 for watts in shares.values()))
                    self.assertEqual(
                        shares[_share("living_room")] == shares[_share("bedroom")],
                        switch == "off" or sum(shares.values()) == 0,
                    )

    def test_a_circuit_with_other_devices_hands_out_learned_power_only(self) -> None:
        _c, (remainder, shares) = self._run(
            ROOMS,
            complete=False,
            learned=_learned(0.09, living_room=_ac("living_room", 0.3), bedroom=_ac("bedroom", None, None)),
        )

        self.assertEqual(
            shares, {_share("living_room"): 300.0, _share("bedroom"): None, _share("office"): None}
        )
        # What an unavailable share may draw is not known, so it stays unmeasured.
        self.assertEqual(remainder, 700.0)

    def test_a_result_the_current_config_makes_void_is_not_used(self) -> None:
        """Stored before the config changed, and no refit has run since."""
        for name, member in (
            ("estimated from energy on a complete circuit", _ac("bedroom", 0.3, "energy")),
            ("learned from a replaced entity", _ac("old_unit", 0.3)),
        ):
            with self.subTest(name):
                _c, (remainder, shares) = self._run(
                    ("bedroom",), complete=False, learned=_learned(bedroom=member)
                )

                self.assertIsNone(shares[_share("bedroom")])
                self.assertEqual(remainder, 1000.0)

    def test_shares_are_not_subtracted_and_repeated_ticks_are_stable(self) -> None:
        # The share sensors exist and read back what was published; subtracting
        # them from their own input would shrink every following tick.
        extra = {_share(room): "500" for room in ROOMS}
        extra[REMAINDER] = "0"
        live, first = self._run(("living_room",), extra=extra)

        for _ in range(30):
            self.assertEqual(_tick(live), first)
        self.assertEqual(first[1][_share("living_room")], 1000.0)

    def test_a_metered_child_is_subtracted_before_the_split(self) -> None:
        _c, (remainder, shares) = self._run(("living_room",), extra={HEATER_POWER: "600"})

        self.assertEqual(shares[_share("living_room")], 400.0)
        self.assertEqual(remainder, 0.0)

    def test_an_unavailable_metered_child_makes_shares_and_remainder_unavailable(self) -> None:
        # Not 1,000 W for the running child and 0 W left over, as reading the
        # missing 600 W heater as 0 W would give.
        _c, (remainder, shares) = self._run(("living_room",), extra={HEATER_POWER: "unavailable"})

        self.assertEqual(shares, {_share(room): None for room in ROOMS})
        self.assertIsNone(remainder)

    def test_an_unavailable_parent_makes_them_unavailable(self) -> None:
        _c, (remainder, shares) = self._run(("living_room",), extra={BREAKER_POWER: "unknown"})

        self.assertEqual(shares, {_share(room): None for room in ROOMS})
        self.assertIsNone(remainder)

    def test_a_parent_without_power_publishes_unavailable_shares(self) -> None:
        # No power sensor, so no remainder node: the shares still get a value,
        # and it is unavailable, not a sensor stuck at "unknown".
        live, _ = self._run(("living_room",))
        del live.config["devices"]["consumers"][0]["consumption"]["power_entity_id"]
        live.track(_build_tree(live.hass, live.config))

        remainder, shares = _tick(live)

        self.assertNotIn(REMAINDER, live.sent[-1])
        self.assertIsNone(remainder)
        self.assertEqual(shares, {_share(room): None for room in ROOMS})

    def test_the_tick_publishes_unavailable_and_records_zero(self) -> None:
        live, (remainder, shares) = self._run(
            ("living_room",), extra={HEATER_POWER: "unavailable"}
        )

        self.assertIsNone(remainder)
        self.assertIsNone(shares[_share("living_room")])
        self.assertEqual(live.history(_share("living_room")), [0.0])
        self.assertEqual(live.history(REMAINDER), [0.0])


class RunningPredicateTests(unittest.TestCase):
    """The live split and the history split agree on what "running" is."""

    VALUES = (
        "on",
        "off",
        "heat",
        "cool",
        "auto",
        "dry",
        "fan_only",
        "HEAT",
        " on ",
        "opening",
        "closing",
        "open",
        "closed",
        "OPENING",
        "unavailable",
        "unknown",
        None,
    )

    def test_the_live_predicate_is_the_one_training_uses(self) -> None:
        start = datetime(2026, 9, 26, tzinfo=timezone.utc)
        for activity, entity_id in (
            ("switch", "switch.plug"),
            ("climate", "climate.ac"),
            ("cover", "cover.garage"),
        ):
            member = appliance_energy_module.SharedMeterMember.for_signal(
                "device", entity_id, activity
            )
            running_values = set()
            for value in self.VALUES:
                with self.subTest(activity=activity, value=value):
                    # Training: an hour in this state, read as runtime or not.
                    recorder = FakeRecorder(
                        {entity_id: [SimpleNamespace(state=value, attributes={}, last_updated=start)]}
                    )
                    with (
                        patch.object(
                            recorder_module,
                            "get_significant_states",
                            recorder.get_significant_states,
                        ),
                        patch.object(recorder_module, "get_instance", lambda _hass: recorder),
                    ):
                        hours = asyncio.run(
                            ApplianceRuntimeHistoryReader(
                                SimpleNamespace()
                            ).async_query_active_hours_by_local_date(
                                [
                                    ApplianceRuntimeRequest(
                                        key="device",
                                        entity_id=entity_id,
                                        active_states=member.active_states,
                                        lookback_days=1,
                                    )
                                ],
                                reference_time=start + timedelta(hours=1),
                            )
                        )
                    trained = any(hours.get("device", {}).values())

                    # Live: the predicate the share split asks of the signal.
                    live = is_active_state(value, running_active_states(activity))

                    self.assertEqual(live, trained)
                    if trained:
                        running_values.add(value)
            # Both sides answered, not merely agreed on nothing.
            self.assertTrue(running_values, activity)

if __name__ == "__main__":
    unittest.main()
