"""Live share power: a meterless child's part of its parent's own power.

The AC breaker meters four air conditioners together. Each one's live power is
the breaker's *own* power — its reading minus its metered children's — split
among whichever of them are running in the ratio of their learned power (evenly
before any is learned), and the breaker's remainder is own power minus those
shares. The tree is built by the real tree builder and the
split computed by the real live tracker, so the wiring between the two is what
is tested, not a hand-written tree.
"""

from __future__ import annotations

from _fakes import FakeHass, FakeRecorder, LiveTicks, make_live_tracker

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
REMAINDER = "sensor.helman_unmeasured_power_breaker_energy"
ROOMS = ("obyvak", "bartik", "adelka")


def _share(room: str) -> str:
    return f"sensor.helman_share_power_klima_{room}"


def _devices(
    *, metered_child: bool = False, tolerance_percent: float | None = None
) -> list[dict]:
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
    consumption: dict = {"energy_entity_id": BREAKER, "power_entity_id": BREAKER_POWER}
    if tolerance_percent is not None:
        consumption["children_tolerance_percent"] = tolerance_percent
    return [{"id": "breaker", "consumption": consumption, "children": children}]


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
    tolerance_percent: float | None = None,
    weights: dict[str, float | None] | None = None,
    units: dict[str, str] | None = None,
    tree: dict | None = None,
) -> LiveTicks:
    """A live tracker on the tree the builder makes of the AC breaker config
    (or on ``tree``), driven tick by tick."""
    config = {
        "data_and_learning": {"recent_power_history": {"samples": 60, "sampling_interval_seconds": 1}},
        "energy_nodes": {"house": {"entities": {"power": HOUSE}}},
        "devices": {
            "consumers": _devices(
                metered_child=metered_child, tolerance_percent=tolerance_percent
            )
        },
    }
    hass = FakeHass()
    hass.states = _States(states, units)
    if tree is None:
        tree = _build_tree(hass, config)
    live = LiveTicks(hass, make_live_tracker(hass, config, weights=weights))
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

    def test_no_child_running_leaves_everything_on_the_remainder(self) -> None:
        _c, (remainder, shares) = self._run(())

        self.assertEqual(shares, {_share(room): 0.0 for room in ROOMS})
        self.assertEqual(remainder, 1000.0)

    def test_one_running_child_takes_the_whole_own_power(self) -> None:
        _c, (remainder, shares) = self._run(("bartik",))

        self.assertEqual(
            shares,
            {_share("obyvak"): 0.0, _share("bartik"): 1000.0, _share("adelka"): 0.0},
        )
        self.assertEqual(remainder, 0.0)

    def test_three_running_children_split_it_evenly(self) -> None:
        _c, (remainder, shares) = self._run(ROOMS)

        for room in ROOMS:
            self.assertAlmostEqual(shares[_share(room)], 1000.0 / 3)
        self.assertAlmostEqual(sum(shares.values()) + remainder, 1000.0)
        self.assertAlmostEqual(remainder, 0.0)

    def test_running_children_share_by_their_learned_power(self) -> None:
        # Learned 2 kW and 1 kW: 1,000 W of own power goes 2:1, all of it.
        _c, (remainder, shares) = self._run(
            ("obyvak", "bartik"),
            weights={"klima-obyvak": 2.0, "klima-bartik": 1.0, "klima-adelka": 1.5},
        )

        self.assertAlmostEqual(shares[_share("obyvak")], 2000 / 3)
        self.assertAlmostEqual(shares[_share("bartik")], 1000 / 3)
        self.assertEqual(shares[_share("adelka")], 0.0)
        self.assertAlmostEqual(remainder, 0.0)

    def test_with_a_tolerance_the_excess_reaches_the_parents_remainder(self) -> None:
        # Learned 300 W and 200 W, 10 % tolerance: capped at 330 W and 220 W,
        # and the other 450 W of the breaker's 1,000 W is its unmeasured row.
        _c, (remainder, shares) = self._run(
            ("obyvak", "bartik"),
            tolerance_percent=10,
            weights={"klima-obyvak": 0.3, "klima-bartik": 0.2},
        )

        self.assertAlmostEqual(shares[_share("obyvak")], 330.0)
        self.assertAlmostEqual(shares[_share("bartik")], 220.0)
        self.assertAlmostEqual(remainder, 450.0)

    def test_shares_are_not_subtracted_and_repeated_ticks_are_stable(self) -> None:
        # The share sensors exist and read back what was published; subtracting
        # them from their own input would shrink every following tick.
        extra = {_share(room): "500" for room in ROOMS}
        extra[REMAINDER] = "0"
        live, first = self._run(("obyvak",), extra=extra)

        for _ in range(30):
            self.assertEqual(_tick(live), first)
        self.assertEqual(first[1][_share("obyvak")], 1000.0)

    def test_a_metered_child_is_subtracted_before_the_split(self) -> None:
        _c, (remainder, shares) = self._run(("obyvak",), extra={HEATER_POWER: "600"})

        self.assertEqual(shares[_share("obyvak")], 400.0)
        self.assertEqual(remainder, 0.0)

    def test_an_unavailable_metered_child_makes_shares_and_remainder_unavailable(self) -> None:
        # Not 1,000 W for the running child and 0 W left over, as reading the
        # missing 600 W heater as 0 W would give.
        _c, (remainder, shares) = self._run(("obyvak",), extra={HEATER_POWER: "unavailable"})

        self.assertEqual(shares, {_share(room): None for room in ROOMS})
        self.assertIsNone(remainder)

    def test_an_unavailable_parent_makes_them_unavailable(self) -> None:
        _c, (remainder, shares) = self._run(("obyvak",), extra={BREAKER_POWER: "unknown"})

        self.assertEqual(shares, {_share(room): None for room in ROOMS})
        self.assertIsNone(remainder)

    def test_a_parent_without_power_publishes_unavailable_shares(self) -> None:
        # No power sensor, so no remainder node: the shares still get a value,
        # and it is unavailable, not a sensor stuck at "unknown".
        live, _ = self._run(("obyvak",))
        del live.config["devices"]["consumers"][0]["consumption"]["power_entity_id"]
        live.track(_build_tree(live.hass, live.config))

        remainder, shares = _tick(live)

        self.assertNotIn(REMAINDER, live.sent[-1])
        self.assertIsNone(remainder)
        self.assertEqual(shares, {_share(room): None for room in ROOMS})

    def test_the_tick_publishes_unavailable_and_records_zero(self) -> None:
        live, (remainder, shares) = self._run(
            ("obyvak",), extra={HEATER_POWER: "unavailable"}
        )

        self.assertIsNone(remainder)
        self.assertIsNone(shares[_share("obyvak")])
        self.assertEqual(live.history(_share("obyvak")), [0.0])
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
