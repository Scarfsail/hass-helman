"""Battery ETAs honour the configured power polarity.

The ETA pair is the one power reading in the live tick that does not go
through ``value_type``: it works off the raw history buffer and splits it by
sign. That makes it the single place where an inverted battery sensor fails
*silently* -- no exception, no ``unavailable``, just time-to-full and
time-to-empty confidently reporting each other's value. A tree-level fix cannot
reach it, so it is tested on its own.
"""

from __future__ import annotations

from unittest.mock import patch

from custom_components.helman import live_power as live_power_module
from custom_components.helman.const import (
    BATTERY_TIME_TO_EMPTY_ENTITY_ID,
    BATTERY_TIME_TO_FULL_ENTITY_ID,
)
from _fakes import FakeHass, FakeState, LiveTicks, make_live_tracker

import unittest

BATTERY = "sensor.battery_power"
HOUSE = "sensor.house_power"

TREE = {
    "sources": [
        {"id": BATTERY, "powerSensorId": BATTERY, "sourceType": "battery",
         "valueType": "negative", "children": []},
    ],
    "consumers": [
        {"id": "house", "powerSensorId": HOUSE, "valueType": "default", "children": []},
    ],
}

# A 10 kWh battery at 50 % between 10 % and 90 %: 4 kWh to full, 4 kWh to empty.
_BATTERY_STATES = {
    "sensor.battery_remaining": FakeState("5", attributes={"unit_of_measurement": "kWh"}),
    "sensor.battery_soc": FakeState("50"),
    "sensor.battery_min_soc": FakeState("10"),
    "sensor.battery_max_soc": FakeState("90"),
}


def _make_tracker(battery_power: str, polarity: str | None) -> LiveTicks:
    entities = {
        "power": BATTERY,
        "remaining_energy": "sensor.battery_remaining",
        "capacity": "sensor.battery_soc",
        "min_soc": "sensor.battery_min_soc",
        "max_soc": "sensor.battery_max_soc",
    }
    if polarity is not None:
        entities["power_polarity"] = polarity

    hass = FakeHass(
        {BATTERY: FakeState(battery_power), HOUSE: FakeState("1000"), **_BATTERY_STATES}
    )
    config = {
        "data_and_learning": {"recent_power_history": {"samples": 5, "sampling_interval_seconds": 1}},
        "energy_nodes": {"battery": {"entities": entities}},
    }
    live = LiveTicks(hass, make_live_tracker(hass, config))
    live.config = config
    live.track(TREE)
    return live


def _minutes(live: LiveTicks, entity_id: str):
    """The minutes the last tick sent for one ETA sensor."""
    return live.sent[-1][entity_id][0]


def _run(battery_power: str, polarity: str | None) -> LiveTicks:
    live = _make_tracker(battery_power, polarity)
    for _ in range(3):
        live.tick()
    return live


class BatteryEtaPolarityTests(unittest.TestCase):
    # 4 kWh at 2 kW is 120 minutes, at 1.5 kW 160.

    def test_default_polarity_reads_positive_as_charging(self):
        live = _run("2000", None)
        self.assertAlmostEqual(_minutes(live, BATTERY_TIME_TO_FULL_ENTITY_ID), 120.0)
        self.assertIsNone(_minutes(live, BATTERY_TIME_TO_EMPTY_ENTITY_ID))

    def test_default_polarity_reads_negative_as_discharging(self):
        live = _run("-1500", None)
        self.assertAlmostEqual(_minutes(live, BATTERY_TIME_TO_EMPTY_ENTITY_ID), 160.0)
        self.assertIsNone(_minutes(live, BATTERY_TIME_TO_FULL_ENTITY_ID))

    def test_inverted_polarity_reads_positive_as_discharging(self):
        """The silent-swap case: same reading, opposite meaning."""
        live = _run("2000", "positive_is_discharging")
        self.assertAlmostEqual(_minutes(live, BATTERY_TIME_TO_EMPTY_ENTITY_ID), 120.0)
        self.assertIsNone(_minutes(live, BATTERY_TIME_TO_FULL_ENTITY_ID))

    def test_inverted_polarity_reads_negative_as_charging(self):
        live = _run("-1500", "positive_is_discharging")
        self.assertAlmostEqual(_minutes(live, BATTERY_TIME_TO_FULL_ENTITY_ID), 160.0)
        self.assertIsNone(_minutes(live, BATTERY_TIME_TO_EMPTY_ENTITY_ID))

    def test_explicit_default_matches_absent_key(self):
        absent = _run("2000", None)
        explicit = _run("2000", "positive_is_charging")
        for entity_id in (BATTERY_TIME_TO_FULL_ENTITY_ID, BATTERY_TIME_TO_EMPTY_ENTITY_ID):
            self.assertEqual(_minutes(explicit, entity_id), _minutes(absent, entity_id))

    def test_no_estimate_above_48_hours(self):
        # 4 kWh in either direction: 48 h is 83.3 W.
        for sign, entity_id in (
            ("", BATTERY_TIME_TO_FULL_ENTITY_ID),
            ("-", BATTERY_TIME_TO_EMPTY_ENTITY_ID),
        ):
            with self.subTest(entity_id=entity_id):
                self.assertAlmostEqual(
                    _minutes(_run(f"{sign}84", None), entity_id), 4000 / 84 * 60
                )
                self.assertEqual(
                    _run(f"{sign}83", None).sent[-1][entity_id], (None, "", None)
                )


if __name__ == "__main__":
    unittest.main()


def test_tick_tolerates_null_energy_nodes_and_battery():
    for nodes in (None, {"battery": None}, {"battery": {"entities": None}}):
        live = _make_tracker("2000", None)
        live.config["energy_nodes"] = nodes
        values = live.tick()
        assert values[BATTERY_TIME_TO_FULL_ENTITY_ID] == (None, "", None)
        assert values[BATTERY_TIME_TO_EMPTY_ENTITY_ID] == (None, "", None)


def test_a_raising_eta_still_sends_the_other_live_values():
    live = _make_tracker("2000", None)

    with patch.object(
        live_power_module,
        "read_battery_live_state",
        side_effect=RuntimeError("odd battery state"),
    ):
        values = live.tick()

    assert len(live.sent) == 1
    assert values["sensor.helman_consumer_total_power"] == 1000.0
    assert BATTERY_TIME_TO_FULL_ENTITY_ID not in values
