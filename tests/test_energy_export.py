"""Helman's device tree as Energy's ``device_consumption`` rows, and their diff."""

from __future__ import annotations

from copy import deepcopy

import pytest

from _fakes import _ac_breaker, _study_breaker
from custom_components.helman.controllables.energy_export import (
    build_energy_device_rows,
    diff_energy_rows,
)

AC_METER = "sensor.jistic_klimatizace_energy"
STUDY_METER = "sensor.study_energy"
FRIENDLY_NAMES = {
    "sensor.jistic_klimatizace_power": "Klimatizace power",
    "sensor.study_plug_2_energy": "Study plug 2 power",
}


def dev_mirror_config() -> dict:
    """The dev mirror's shape: the AC breaker with four meterless climate
    children, the study breaker with two sub-metered plugs, and a device whose
    profile meter failed to resolve."""
    study = _study_breaker()
    second = deepcopy(study["children"][0])
    second["id"] = "study-plug-2"
    del second["name"]
    second["controls"]["switch"]["entity_id"] = "switch.study_plug_2"
    second["consumption"]["energy_entity_id"] = "sensor.study_plug_2_energy"
    del second["consumption"]["power_entity_id"]
    study["children"][1] = second
    return {
        "devices": {
            "name_cleaner_regex": " power$",
            "consumers": [
                _ac_breaker(),
                study,
                {"id": "garage-ev", "name": "Garage EV", "kind": "ev_charger"},
            ],
        }
    }


def build(config=None):
    return build_energy_device_rows(
        dev_mirror_config() if config is None else config, FRIENDLY_NAMES.get
    )


@pytest.mark.parametrize(
    ("meter", "expected"),
    [
        pytest.param(
            AC_METER,
            {
                "stat_consumption": AC_METER,
                "stat_rate": "sensor.jistic_klimatizace_power",
                "name": "Klimatizace",
            },
            id="top-level meter, name resolved and cleaned",
        ),
        pytest.param(
            "sensor.helman_share_energy_ac_2",
            {
                "stat_consumption": "sensor.helman_share_energy_ac_2",
                "stat_rate": "sensor.helman_share_power_ac_2",
                "name": "AC 2",
                "included_in_stat": AC_METER,
            },
            id="meterless child through its share sensors",
        ),
        pytest.param(
            "sensor.study_plug_energy",
            {
                "stat_consumption": "sensor.study_plug_energy",
                "stat_rate": "sensor.study_plug_power",
                "name": "Dishwasher",
                "included_in_stat": STUDY_METER,
            },
            id="nested meter, name override",
        ),
        pytest.param(
            "sensor.study_plug_2_energy",
            {
                "stat_consumption": "sensor.study_plug_2_energy",
                "name": "Study plug 2",
                "included_in_stat": STUDY_METER,
            },
            id="no power entity: stat_rate omitted",
        ),
    ],
)
def test_each_device_exports_as_one_row(meter, expected):
    [row] = [row for row in build().rows if row["stat_consumption"] == meter]
    assert row == expected


def test_rows_follow_the_tree_and_a_device_without_energy_is_skipped():
    export = build()

    assert [row["stat_consumption"] for row in export.rows] == [
        AC_METER,
        *(f"sensor.helman_share_energy_ac_{index}" for index in range(4)),
        STUDY_METER,
        "sensor.study_plug_energy",
        "sensor.study_plug_2_energy",
    ]
    assert export.skipped == [
        {"deviceId": "garage-ev", "name": "Garage EV", "reason": "no_energy_entity"}
    ]


def test_a_share_sensor_exports_under_the_id_it_is_registered_as():
    renamed = {("energy", "ac-0"): "sensor.ac_living_room_energy"}

    rows = build_energy_device_rows(
        dev_mirror_config(),
        FRIENDLY_NAMES.get,
        lambda kind, device_id: renamed.get(
            (kind, device_id), f"sensor.helman_share_{kind}_{device_id}"
        ),
    ).rows

    assert rows[1]["stat_consumption"] == "sensor.ac_living_room_energy"


ROWS = build().rows
FIRST, SECOND, THIRD = ROWS[0], ROWS[5], ROWS[6]


@pytest.mark.parametrize(
    ("current", "rows", "expected"),
    [
        pytest.param(
            [FIRST, {"stat_consumption": "sensor.pool_energy"}],
            [FIRST, SECOND],
            {
                "added": [SECOND],
                "removed": [{"stat_consumption": "sensor.pool_energy"}],
                "unchanged": [FIRST],
                "order_changed": False,
            },
            id="Energy row absent from Helman is removed",
        ),
        pytest.param(
            [{"stat_consumption": "source:stat"}, FIRST, FIRST],
            [FIRST],
            {
                "removed": [{"stat_consumption": "source:stat"}, FIRST],
                "unchanged": [FIRST],
            },
            id="external statistic and duplicate are removed",
        ),
        pytest.param(
            [{**FIRST, "name": "Old"}],
            [FIRST],
            {"changed": [{"before": {**FIRST, "name": "Old"}, "after": FIRST}]},
            id="renamed row is changed",
        ),
        pytest.param(
            [THIRD, SECOND],
            [SECOND, THIRD],
            {"added": [], "removed": [], "changed": [], "order_changed": True},
            id="reorder only",
        ),
    ],
)
def test_diff_against_energy(current, rows, expected):
    diff = diff_energy_rows(current, rows)

    assert {key: diff[key] for key in expected} == expected
