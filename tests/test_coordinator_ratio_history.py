"""Regression tests for the source-ratio history buffers filled by the tick.

The Lovelace card colours each consumer's past history bars by attributing the
consumer's power to the sources (solar/battery/grid) using the *recorded* source
ratio history returned by ``get_history()``. Two properties must hold:

1. The ratio history must be **present** in ``get_history()`` at all. The ratio
   deques are created when ``LivePowerTracker.track`` takes the tree (during the
   coordinator's ``async_setup``), but the ratio *sensor entities* are only added later, by
   the sensor platform. So the buffers must be derived from the device tree —
   otherwise the ratio history is missing entirely and the card paints every
   past consumer bucket with its fallback colour instead of the source colour.

2. The ratio deques must advance in lockstep with the power deques (one append
   per tick), so ``applyHistory`` reads an aligned ratio for each bucket.
"""

from __future__ import annotations

from _fakes import FakeHass, FakeState, LiveTicks, make_live_tracker

import unittest
from datetime import datetime, timezone

HOUSE = "sensor.house_power"
SOLAR = "sensor.solar_power"
GRID = "sensor.grid_power"
BATTERY = "sensor.battery_power"
SOLAR_RATIO = "sensor.helman_solar_source_ratio"
GRID_RATIO = "sensor.helman_grid_source_ratio"
BATTERY_RATIO = "sensor.helman_battery_source_ratio"

# The device tree exactly as get_device_tree would return it: source nodes carry
# their ratioSensorId, which is what tracking derives the ratio buffers from.
TREE = {
    "sources": [
        {"id": SOLAR, "powerSensorId": SOLAR, "sourceType": "solar",
         "valueType": "positive", "ratioSensorId": SOLAR_RATIO, "children": []},
        {"id": GRID, "powerSensorId": GRID, "sourceType": "grid",
         "valueType": "default", "ratioSensorId": GRID_RATIO, "children": []},
    ],
    "consumers": [
        {"id": "house", "powerSensorId": HOUSE, "valueType": "default", "children": []},
    ],
}

# The tree as the builder makes it with a battery, in Helman's convention:
# positive grid is export, positive battery is charging, so both source nodes
# read the negative side as supply.
TREE_WITH_BATTERY = {
    "sources": [
        {"id": SOLAR, "powerSensorId": SOLAR, "sourceType": "solar",
         "valueType": "default", "ratioSensorId": SOLAR_RATIO, "children": []},
        {"id": BATTERY, "powerSensorId": BATTERY, "sourceType": "battery",
         "valueType": "negative", "ratioSensorId": BATTERY_RATIO, "children": []},
        {"id": GRID, "powerSensorId": GRID, "sourceType": "grid",
         "valueType": "negative", "ratioSensorId": GRID_RATIO, "children": []},
    ],
    "consumers": [
        {"id": "house", "powerSensorId": HOUSE, "valueType": "default", "children": []},
    ],
}


NOW = datetime(2026, 7, 11, 12, 0, 0, tzinfo=timezone.utc)


def _track(states: dict[str, str], tree: dict = TREE) -> LiveTicks:
    """A live tracker on ``tree`` over ``states``, driven tick by tick."""
    hass = FakeHass({entity_id: FakeState(raw) for entity_id, raw in states.items()})
    live = LiveTicks(
        hass,
        make_live_tracker(
            hass,
            {"data_and_learning": {"recent_power_history": {"samples": 5, "sampling_interval_seconds": 1}}},
        ),
    )
    live.track(tree)
    return live


class RatioHistoryTests(unittest.TestCase):
    def test_ratio_history_is_present_and_aligned_without_registered_sensors(self):
        # Solar carries the whole 1 kW house load; grid contributes nothing. The ratio
        # sensor entities are NOT registered yet (the startup ordering that broke this).
        live = _track({HOUSE: "1000", SOLAR: "1000", GRID: "0"})

        ticks = 3  # fewer than history_buckets (5) so any desync would show as length skew
        for _ in range(ticks):
            live.tick(NOW)

        history = live.tracker.get_history()["entity_history"]

        # (1) The ratio history must exist at all — this is the bug the card hit.
        self.assertIn(SOLAR_RATIO, history)
        self.assertIn(GRID_RATIO, history)

        # (2) One append per tick, aligned with the consumer power buffer.
        self.assertEqual(len(history[HOUSE]), ticks)
        self.assertEqual(len(history[SOLAR_RATIO]), ticks)
        self.assertEqual(len(history[GRID_RATIO]), ticks)

        # Pure computed ratios: all solar, no grid, no interleaved zeros.
        self.assertEqual(history[SOLAR_RATIO], [100.0, 100.0, 100.0])
        self.assertEqual(history[GRID_RATIO], [0.0, 0.0, 0.0])

    def test_the_tick_sends_each_ratio_under_its_entity_id(self):
        sent = _track({HOUSE: "1000", SOLAR: "1000", GRID: "0"}).tick(NOW)

        self.assertEqual(sent[SOLAR_RATIO], 100.0)
        self.assertEqual(sent[GRID_RATIO], 0.0)

    def _ratios_for(self, states: dict[str, str]) -> dict[str, float]:
        sent = _track(states, TREE_WITH_BATTERY).tick(NOW)
        return {eid: sent[eid] for eid in (SOLAR_RATIO, BATTERY_RATIO, GRID_RATIO)}

    def test_solar_charging_the_battery_leaves_the_house_to_the_grid(self):
        # Stop discharging with a little sun: solar 146 W charges the battery,
        # the grid imports the house's 657 W.
        ratios = self._ratios_for({HOUSE: "657", SOLAR: "146", BATTERY: "146", GRID: "-657"})
        self.assertEqual(ratios, {SOLAR_RATIO: 0.0, BATTERY_RATIO: 0.0, GRID_RATIO: 100.0})

    def test_self_consumption_is_all_solar(self):
        ratios = self._ratios_for({HOUSE: "1000", SOLAR: "1000", BATTERY: "0", GRID: "0"})
        self.assertEqual(ratios, {SOLAR_RATIO: 100.0, BATTERY_RATIO: 0.0, GRID_RATIO: 0.0})

    def test_ratio_sensors_are_marked_virtual(self):
        # The ratio sensors have states of their own, which the tick must not
        # also read into their history: one computed value per tick.
        live = _track(
            {HOUSE: "1000", SOLAR: "1000", GRID: "0", SOLAR_RATIO: "55", GRID_RATIO: "45"}
        )

        live.tick(NOW)

        self.assertEqual(live.history(SOLAR_RATIO), [100.0])
        self.assertEqual(live.history(GRID_RATIO), [0.0])


if __name__ == "__main__":
    unittest.main()
