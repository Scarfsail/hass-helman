"""Regression tests for the unmeasured remainder published to the card.

The remainder is ``house meter - sum(circuit meters)``. Those meters are not
sampled together: the house meter reports several times a second while each
circuit meter reports every 7-18 s. Once the circuits cover most of the house,
the resulting skew is as large as the remainder itself, so flooring the raw
difference at zero published a hard 0 a large share of the time — and the card
drops the unmeasured row below 1 W, so it kept blinking out of the breakdown.

The live tracker therefore smooths the raw difference before flooring it.
"""

from __future__ import annotations

from _fakes import FakeHass, FakeState, LiveTicks, make_live_tracker

import unittest

HOUSE = "sensor.house_power"
CIRCUIT_A = "sensor.circuit_a_power"
CIRCUIT_B = "sensor.circuit_b_power"

TREE = {
    "sources": [],
    "consumers": [
        {
            "id": "house",
            "powerSensorId": HOUSE,
            "valueType": "default",
            "children": [
                {"id": CIRCUIT_A, "powerSensorId": CIRCUIT_A, "valueType": "default",
                 "children": []},
                {"id": CIRCUIT_B, "powerSensorId": CIRCUIT_B, "valueType": "default",
                 "children": []},
                {"id": "house_unmeasured", "powerSensorId": "sensor.helman_house_unmeasured_power",
                 "isUnmeasured": True, "valueType": "default", "children": []},
            ],
        },
    ],
}


def _readings(**watts: str) -> dict[str, FakeState]:
    """Entity states for ``house``, ``a`` and ``b``; a test may change them in place."""
    names = {"house": HOUSE, "a": CIRCUIT_A, "b": CIRCUIT_B}
    return {names[key]: FakeState(value) for key, value in watts.items()}


REMAINDER = "sensor.helman_house_unmeasured_power"


class _Remainder:
    """The house remainder each live tick publishes."""

    def __init__(self, states: dict[str, FakeState]) -> None:
        hass = FakeHass(states)
        self.live = LiveTicks(
            hass,
            make_live_tracker(
                hass,
                {"data_and_learning": {"recent_power_history": {"samples": 60, "sampling_interval_seconds": 1}}},
            ),
        )
        self.live.track(TREE)

    def next(self) -> float:
        return self.live.tick()[REMAINDER]


class UnmeasuredSmoothingTests(unittest.TestCase):
    def test_meter_jitter_no_longer_blanks_the_remainder(self):
        # A 100 W remainder under a house meter that jitters +-150 W: every other
        # raw reading is negative, which used to publish 0.
        states = _readings(a="3000", b="900")
        remainder = _Remainder(states)
        cycle = [150, -150, 100, -100, 50, -50, 0]
        jitter = [cycle[i % len(cycle)] for i in range(25)]

        published: list[float] = []
        for offset in jitter:
            states[HOUSE] = FakeState(str(4000 + offset))
            published.append(remainder.next())

        # Warm-up aside, the row stays on screen and reports the real remainder.
        settled = published[len(jitter) // 2:]
        self.assertTrue(all(value >= 1.0 for value in settled), settled)
        for value in settled:
            self.assertAlmostEqual(value, 100.0, delta=30.0)

    def test_fully_metered_house_still_reports_zero(self):
        # Nothing left over: smoothing must not invent a remainder.
        states = _readings(house="3900", a="3000", b="900")
        remainder = _Remainder(states)
        for _ in range(20):
            value = remainder.next()
        self.assertEqual(value, 0.0)

    def test_sustained_step_is_followed(self):
        # A real change (a 2 kW load nobody meters) must reach the sensor, not be
        # smoothed away: within the window length the value tracks the new level.
        states = _readings(house="3900", a="3000", b="900")
        remainder = _Remainder(states)
        for _ in range(20):
            remainder.next()

        states[HOUSE].state = "5900"
        for _ in range(15):  # _UNMEASURED_SMOOTHING_WINDOW_S at a 1 s tick
            value = remainder.next()
        self.assertAlmostEqual(value, 2000.0, delta=1.0)

    def test_window_is_reset_when_the_tree_is_rebuilt(self):
        # A rebuild can re-parent a node; its old readings describe other children.
        states = _readings(house="4000", a="3000", b="900")
        remainder = _Remainder(states)
        for _ in range(10):
            self.assertEqual(remainder.next(), 100.0)

        # The remainder moves to another entity: a node re-parented elsewhere.
        moved = "sensor.helman_house_rest_power"
        consumers = [{**TREE["consumers"][0], "children": [
            *TREE["consumers"][0]["children"][:2],
            {**TREE["consumers"][0]["children"][2], "powerSensorId": moved},
        ]}]
        remainder.live.track({**TREE, "consumers": consumers})
        states[HOUSE] = FakeState("6000")

        # A fresh window: the new reading alone, not a median with the old ones.
        self.assertEqual(remainder.live.tick()[moved], 2100.0)


if __name__ == "__main__":
    unittest.main()
