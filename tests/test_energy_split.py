"""The one split of supply into flows, shared by the device reports and the live ratios."""

import pytest

from custom_components.helman.energy_split import EnergySplit, split_supply


@pytest.mark.parametrize(
    ("supply", "split"),
    [
        # Solar short of the charge: it all goes into the battery, the grid
        # tops the charge up and carries the whole house.
        (
            dict(grid_import=2400, grid_export=0, solar=600, battery_charge=2000, battery_discharge=0),
            EnergySplit(
                solar_to_grid=0,
                battery_to_grid=0,
                solar_to_battery=600,
                grid_to_battery=1400,
                grid_to_house=1000,
                battery_to_house=0,
                solar_to_house=0,
            ),
        ),
        # Export comes from solar before the battery.
        (
            dict(grid_import=0, grid_export=1700, solar=200, battery_charge=0, battery_discharge=2000),
            EnergySplit(
                solar_to_grid=200,
                battery_to_grid=1500,
                solar_to_battery=0,
                grid_to_battery=0,
                grid_to_house=0,
                battery_to_house=500,
                solar_to_house=0,
            ),
        ),
    ],
    ids=["solar charges the battery before the house", "export comes from solar before the battery"],
)
def test_supply_is_split_in_priority_order(supply, split):
    assert split_supply(**supply) == split


def test_solar_left_after_export_and_charge_is_the_house_share():
    split = split_supply(
        grid_import=0, grid_export=2400, solar=6500, battery_charge=3200, battery_discharge=0
    )
    assert (split.solar_to_grid, split.solar_to_battery, split.solar_to_house) == (2400, 3200, 900)
