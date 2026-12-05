"""The measured house consumption per phase the tick publishes (#458).

On-grid each phase is the inverter's output minus the meter's export plus the
EPS output; off-grid it is the EPS output alone. A missing inverter or meter
reading leaves the phase unavailable, never 0 W, and the total is unavailable
whenever a phase is.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from _fakes import FakeHass, FakeState, LiveTicks, make_live_tracker

from custom_components.helman import live_power as live_power_module
from custom_components.helman.const import (
    HOUSE_CONSUMPTION_ENTITY_ID,
    house_consumption_phase_entity_id,
)
from custom_components.helman.vendors import (
    INVERTER_TELEMETRY_KEY,
    PROFILES,
    DeviceTelemetry,
)

RUN_MODE = "sensor.solax_run_mode"


def _entity(quantity: str, phase: int) -> str:
    return f"sensor.solax_{quantity}_l{phase}"


def _telemetry():
    profile = PROFILES["solax_inverter"]
    entities = {key: None for key in profile.telemetry}
    entities["run_mode"] = RUN_MODE
    for phase in (1, 2, 3):
        for quantity in ("ac_power", "grid_power", "eps_power"):
            entities[f"{quantity}_l{phase}"] = _entity(quantity, phase)
    return DeviceTelemetry(profile=profile, entry=None, entities=entities)


def _tick(states: dict[str, str], *, telemetry=True) -> dict:
    """One live tick over ``states``, with the Solax inverter resolved or not."""
    hass = FakeHass({entity_id: FakeState(raw) for entity_id, raw in states.items()})
    live = LiveTicks(hass, make_live_tracker(hass, {}))
    resolved = {INVERTER_TELEMETRY_KEY: _telemetry()} if telemetry else {}
    with patch.object(live_power_module, "resolve_vendor_telemetry", return_value=resolved):
        live.track({"sources": [], "consumers": []})
    return live.tick()


def _phase_powers(states: dict[str, str], **kwargs) -> dict[int, float | None]:
    """The house consumption each phase's sensor was sent."""
    values = _tick(states, **kwargs)
    return {phase: values[house_consumption_phase_entity_id(phase)] for phase in (1, 2, 3)}


def _phases(**readings: str) -> dict[str, str]:
    """``ac1="1000", grid1="200"`` → the entity states they name."""
    names = {"ac": "ac_power", "grid": "grid_power", "eps": "eps_power"}
    return {_entity(names[key[:-1]], int(key[-1])): value for key, value in readings.items()}


class HousePhasePowerTests(unittest.TestCase):
    def test_on_grid_phase_is_inverter_output_minus_export_plus_eps(self):
        # The Solax meter reads positive while exporting.
        states = (
            _phases(
                ac1="1000", grid1="200", eps1="50",
                ac2="300", grid2="-400",
                ac3="0", grid3="-150", eps3="0",
            )
        )

        powers = _phase_powers(states)

        self.assertEqual(powers[1], 850.0)
        # A missing EPS reading counts as 0 W; an import adds to the inverter's output.
        self.assertEqual(powers[2], 700.0)
        self.assertEqual(powers[3], 150.0)

    def test_a_sampling_skew_below_zero_floors_the_phase_at_zero(self):
        # The meter read a larger export than the inverter's output it was polled beside.
        states = _phases(ac1="500", grid1="650", ac2="0", grid2="0", ac3="0", grid3="0")

        self.assertEqual(_phase_powers(states)[1], 0.0)

    def test_a_missing_inverter_or_meter_reading_leaves_the_phase_unavailable(self):
        states = (
            {
                **_phases(ac1="1000", eps1="50", grid2="100", ac3="200", grid3="0"),
                _entity("ac_power", 2): "unavailable",
            }
        )

        powers = _phase_powers(states)

        self.assertIsNone(powers[1])
        self.assertIsNone(powers[2])
        self.assertEqual(powers[3], 200.0)

    def test_off_grid_counts_only_the_eps_output(self):
        states = (
            {
                RUN_MODE: "Off-Grid",
                **_phases(ac1="900", grid1="0", eps1="400", ac2="900", eps2="300", ac3="900"),
            }
        )

        powers = _phase_powers(states)

        self.assertEqual(powers, {1: 400.0, 2: 300.0, 3: None})

    def test_without_an_inverter_profile_every_phase_is_unavailable(self):
        states = _phases(ac1="1000", grid1="0")

        self.assertEqual(
            _phase_powers(states, telemetry=False), {1: None, 2: None, 3: None}
        )

    def test_the_tick_publishes_each_phase_and_their_sum(self):
        values = _tick(
            _phases(ac1="500", grid1="0", ac2="600", grid2="-100", ac3="100", grid3="0")
        )

        self.assertEqual(self._house_values(values), [1300.0, 500.0, 700.0, 100.0])

    def test_the_total_is_unavailable_when_any_phase_is(self):
        values = _tick(_phases(ac1="500", grid1="0", ac2="600", grid2="0"))

        self.assertEqual(self._house_values(values), [None, 500.0, 600.0, None])

    @staticmethod
    def _house_values(values: dict) -> list:
        """The tick's total, then phases 1-3."""
        return [values[HOUSE_CONSUMPTION_ENTITY_ID]] + [
            values[house_consumption_phase_entity_id(phase)] for phase in (1, 2, 3)
        ]


if __name__ == "__main__":
    unittest.main()
