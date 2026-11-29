"""How measured supply splits between the house, the battery and the grid.

One rule for the hourly device reports and the live source ratios. Solar
exports first, then charges the battery, as a hybrid inverter's panels charge
it before anything reaches the house side; the grid charges what solar did not
and carries the rest of the house; a discharging battery exports only what
solar did not. Works in any unit, as long as every input shares it.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class EnergySplit:
    solar_to_grid: float
    battery_to_grid: float
    solar_to_battery: float
    grid_to_battery: float
    grid_to_house: float
    battery_to_house: float
    # Unclamped: solar left after export and charge. A caller with a house
    # meter clamps it against what the house took.
    solar_to_house: float


def split_supply(
    *,
    grid_import: float,
    grid_export: float,
    solar: float,
    battery_charge: float,
    battery_discharge: float,
) -> EnergySplit:
    """Split non-negative supply and take-up figures into the flows between nodes."""
    solar_to_grid = min(solar, grid_export)
    battery_to_grid = min(battery_discharge, grid_export - solar_to_grid)
    solar_to_battery = min(solar - solar_to_grid, battery_charge)
    grid_to_battery = min(grid_import, battery_charge - solar_to_battery)
    return EnergySplit(
        solar_to_grid=solar_to_grid,
        battery_to_grid=battery_to_grid,
        solar_to_battery=solar_to_battery,
        grid_to_battery=grid_to_battery,
        grid_to_house=grid_import - grid_to_battery,
        battery_to_house=battery_discharge - battery_to_grid,
        solar_to_house=solar - solar_to_grid - solar_to_battery,
    )
