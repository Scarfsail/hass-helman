"""Manual Energy imports preserve identity and expose physical overlaps."""
from copy import deepcopy
from unittest.mock import patch

import pytest

from custom_components.helman.controllables import import_preview
from custom_components.helman.controllables.import_preview import preview_energy_import
from custom_components.helman.config_validation import validate_config_document


def device(id, meter, **fields):
    consumption = {"energy_entity_id": meter}
    if fields.get("schedulable"):
        consumption["projection"] = {"strategy": "fixed", "hourly_energy_kwh": 1}
    return {"id": id, "consumption": consumption, **fields}


def row(meter, parent=None, power=None):
    return {"stat_consumption": meter, "included_in_stat": parent, "stat_rate": power}


def test_null_devices_section_imports_as_an_empty_draft():
    config = {"devices": None}
    result = preview_energy_import(
        config, {"device_consumption": [row("sensor.passive")]}
    )
    assert result["validation"]["valid"], result["validation"]
    assert result["devices"] == [
        {"id": "passive", "consumption": {"energy_entity_id": "sensor.passive"}}
    ]
    assert len(result["additions"]) == 1
    assert config == {"devices": None}


def test_meterless_child_with_null_consumption_keeps_valid_preview_unchanged():
    child = {
        "id": "child",
        "consumption": None,
        "controls": {"switch": {"entity_id": "switch.child"}},
    }
    parent = device("parent", "sensor.energy", children=[child])
    parent["consumption"]["power_entity_id"] = "sensor.power"
    config = {"devices": {"consumers": [parent]}}
    assert validate_config_document(config).valid
    result = preview_energy_import(config, {"device_consumption": []})
    assert result["validation"]["valid"]
    assert result["devices"] == config["devices"]["consumers"]
    assert result["additions"] == result["powerEntities"] == result["nestingChanges"] == []


def test_null_children_accept_new_and_existing_nested_energy_rows():
    for existing in (False, True):
        parent = device("parent", "sensor.parent", children=None)
        child = device("child", "sensor.child")
        devices = [parent, child] if existing else [parent]
        result = preview(devices, row("sensor.child", "sensor.parent"))
        assert result["validation"]["valid"], result["validation"]
        assert len(result["devices"]) == 1
        assert result["devices"][0]["children"][0]["consumption"]["energy_entity_id"] == "sensor.child"
        assert parent["children"] is None


def preview(devices, *rows):
    return preview_energy_import(
        {"devices": {"consumers": devices}}, {"device_consumption": list(rows)}
    )


def test_existing_device_moves_with_subtree_controls_and_targets():
    child = device(
        "plug",
        "sensor.plug",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.plug"}},
    )
    old = device("old", "sensor.old", children=[child])
    parent = device("parent", "sensor.parent")
    config = {
        "devices": {"consumers": [old, parent]},
        "automation": {
            "enabled": True,
            "appliance_optimizers": [
                {
                    "id": "target",
                    "kind": "appliance_runtime",
                    "target": {"controllables": [{"controllable_id": "plug"}]},
                    "conditions": [{"min_soc_pct": 80}],
                }
            ],
        },
    }
    saved = deepcopy(config)
    result = preview_energy_import(
        config, {"device_consumption": [row("sensor.old", "sensor.parent")]}
    )
    assert result["nestingChanges"] == [
        {"deviceId": "old", "fromParentId": None, "parentId": "parent"}
    ]
    assert result["devices"] == [{**parent, "children": [old]}]
    assert config == saved
    assert result["validation"]["valid"], result["validation"]
    assert validate_config_document({**config, "devices": {"consumers": result["devices"]}}).valid
    assert result["devices"][0]["children"][0]["children"][0] == child


def test_preview_valid_idempotent_and_preserves_configuration():
    original = device(
        "heater",
        "sensor.heater",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.heater"}},
    )
    preferences = {
        "device_consumption": [
            row("sensor.heater", power="sensor.heater_power"),
            row("sensor.passive"),
        ]
    }
    result = preview_energy_import({"devices": {"consumers": [original]}}, preferences)
    assert result["validation"]["valid"], result["validation"]
    next_result = preview_energy_import({"devices": {"consumers": result["devices"]}}, preferences)
    assert next_result["devices"] == result["devices"]
    assert (
        next_result["additions"]
        == next_result["powerEntities"]
        == next_result["nestingChanges"]
        == []
    )
    assert result["devices"][0]["id"] == "heater"
    assert result["devices"][0]["schedulable"] is True
    assert result["devices"][0]["controls"] == original["controls"]


def test_existing_schedulable_overlap_warns_new_overlap_skips_other_rows_apply():
    parent = device(
        "breaker",
        "sensor.breaker",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.breaker"}},
    )
    child = device(
        "heater",
        "sensor.heater",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.heater"}},
    )
    result = preview(
        [parent, child],
        row("sensor.heater", "sensor.breaker"),
        row("sensor.new", "sensor.breaker"),
        row("sensor.other"),
        row("external:stat"),
    )
    assert result["devices"][:2] == [parent, child]
    assert result["nestingChanges"] == []
    assert result["warnings"][0]["device_id"] == "breaker"
    assert result["warnings"][0]["energy_entity_id"] == "sensor.heater"
    assert {item["reason"] for item in result["skippedRows"]} == {
        "schedulable",
        "external_statistic",
    }
    assert result["additions"][0]["deviceId"] == "other"
    assert result["validation"]["valid"], result["validation"]


def test_existing_nested_device_can_move_without_duplicating_it():
    child = device("child", "sensor.child")
    source = device("source", "sensor.source", children=[child])
    destination = device("destination", "sensor.destination")
    result = preview([source, destination], row("sensor.child", "sensor.destination"))
    assert result["devices"] == [
        {**source, "children": []},
        {**destination, "children": [child]},
    ]
    assert result["validation"]["valid"], result["validation"]


def _parent_with_meterless_child():
    parent = device(
        "parent",
        "sensor.parent",
        children=[{"id": "lamp", "controls": {"switch": {"entity_id": "switch.lamp"}}}],
    )
    parent["consumption"]["power_entity_id"] = "sensor.parent_power"
    return parent


def test_move_without_power_is_left_to_editor_if_shared_live_split_needs_it():
    parent = _parent_with_meterless_child()
    child = device("child", "sensor.child")
    result = preview([parent, child], row("sensor.child", "sensor.parent"))
    assert result["devices"] == [parent, child]
    assert result["warnings"][0]["reason"] == "power_required"
    assert result["validation"]["valid"], result["validation"]


@pytest.mark.parametrize("helman_meter", [False, True], ids=["meter", "helman meter"])
def test_a_row_filling_the_power_moves_the_device_beside_meterless_children(helman_meter):
    # The power the row brings satisfies the live split; a device owning a
    # Helman-platform meter is matched like any other.
    parent = _parent_with_meterless_child()
    result = preview_energy_import(
        {"devices": {"consumers": [parent, device("child", "sensor.child")]}},
        {"device_consumption": [row("sensor.child", "sensor.parent", "sensor.child_power")]},
        is_helman_entity=lambda entity_id: helman_meter,
    )
    assert result["warnings"] == []
    [moved] = result["devices"]
    assert moved["children"][1] == {
        "id": "child",
        "consumption": {
            "energy_entity_id": "sensor.child",
            "power_entity_id": "sensor.child_power",
        },
    }
    assert result["validation"]["valid"], result["validation"]


def test_an_unowned_helman_entity_row_is_not_imported():
    result = preview_energy_import(
        {"devices": {"consumers": []}},
        {"device_consumption": [row("sensor.renamed_share_energy")]},
        is_helman_entity=lambda entity_id: True,
    )
    assert result["devices"] == [] and result["additions"] == []


def test_existing_overlap_freezes_power_fills_for_both_meters():
    parent = device(
        "parent",
        "sensor.parent",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.parent"}},
    )
    child = device("child", "sensor.child")
    result = preview(
        [parent, child],
        row("sensor.parent", power="sensor.parent_power"),
        row("sensor.child", "sensor.parent", "sensor.child_power"),
    )
    assert result["devices"] == [parent, child]
    assert result["powerEntities"] == []
    assert result["warnings"]


def test_existing_device_is_not_lost_when_energy_parent_is_skipped():
    parent = device(
        "parent",
        "sensor.parent",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.parent"}},
    )
    child = device("child", "sensor.child")
    result = preview(
        [parent, child],
        row("sensor.middle", "sensor.parent"),
        row("sensor.child", "sensor.middle"),
    )
    assert result["devices"] == [parent, child]
    assert result["nestingChanges"] == []
    assert result["validation"]["valid"]


def test_new_device_additions_show_the_power_sensor_they_write():
    result = preview_energy_import(
        {"devices": {"consumers": []}},
        {"device_consumption": [row("sensor.kettle", power="sensor.kettle_power")]},
    )
    assert result["devices"][0]["consumption"]["power_entity_id"] == "sensor.kettle_power"
    assert result["additions"] == [
        {
            "deviceId": "kettle",
            "parentId": None,
            "energyEntityId": "sensor.kettle",
            "powerEntityId": "sensor.kettle_power",
        }
    ]


def test_meter_below_a_schedulable_ancestor_warns_through_a_passive_parent():
    schedulable = device(
        "breaker",
        "sensor.breaker",
        schedulable=True,
        controls={"switch": {"entity_id": "switch.breaker"}},
    )
    passive = device("room", "sensor.room")
    leaf = device("lamp", "sensor.lamp")
    result = preview(
        [schedulable, passive, leaf],
        row("sensor.room", "sensor.breaker"),
        row("sensor.lamp", "sensor.room"),
    )
    # Both meters sit inside the breaker's, so both overlaps are reported and
    # neither device moves, even though the lamp's direct parent is passive.
    assert result["devices"] == [schedulable, passive, leaf]
    assert sorted(
        (w["energy_entity_id"], w["device_id"]) for w in result["warnings"]
    ) == [("sensor.lamp", "breaker"), ("sensor.room", "breaker")]


def test_invalid_children_value_yields_a_preview_not_an_exception():
    parent = device("parent", "sensor.parent", children={})
    child = device("child", "sensor.child")
    result = preview([parent, child], row("sensor.child", "sensor.parent"))
    assert result["devices"] == [parent, child]
    # The invalid children value is the draft's own error, not the import's.
    assert result["validation"]["valid"], result["validation"]


def test_existing_draft_errors_do_not_block_an_import():
    broken = {"id": "broken", "schedulable": True}
    config = {"devices": {"consumers": [broken]}}
    assert not validate_config_document(config).valid
    result = preview_energy_import(
        config, {"device_consumption": [row("sensor.kettle")]}
    )
    assert result["additions"][0]["deviceId"] == "kettle"
    assert result["validation"]["valid"], result["validation"]
    assert result["validation"]["errors"] == []


def test_errors_the_import_introduces_still_block_it():
    broken = {"id": "broken", "schedulable": True}
    config = {"devices": {"consumers": []}}

    def validate_with_the_import_broken(document):
        # The imported device stands in for one the validator rejects.
        consumers = (document.get("devices") or {}).get("consumers") or []
        if any(consumer.get("id") == "kettle" for consumer in consumers):
            document = {"devices": {"consumers": [broken]}}
        return validate_config_document(document)

    with patch.object(
        import_preview, "validate_config_document", validate_with_the_import_broken
    ):
        result = preview_energy_import(
            config, {"device_consumption": [row("sensor.kettle")]}
        )

    assert not result["validation"]["valid"]
    assert result["validation"]["errors"]


def test_existing_error_on_a_device_shifted_by_a_move_does_not_block():
    a = device("a", "sensor.a")
    b = device("b", "sensor.b")
    broken = {"id": "broken", "schedulable": True}
    config = {"devices": {"consumers": [a, b, broken]}}
    errors = validate_config_document(config).errors
    assert any(issue.path.startswith("devices.consumers[2]") for issue in errors)
    result = preview_energy_import(
        config, {"device_consumption": [row("sensor.a", "sensor.b")]}
    )
    # The move shifts "broken" from devices.consumers[2] to devices.consumers[1]; its error is still its own.
    assert result["devices"] == [{**b, "children": [a]}, broken]
    assert result["validation"]["valid"], result["validation"]


def test_existing_error_on_a_device_without_an_id_does_not_block_a_move():
    a = device("a", "sensor.a")
    b = device("b", "sensor.b")
    half_edited = {"kind": "generic"}
    config = {"devices": {"consumers": [a, b, half_edited]}}
    assert not validate_config_document(config).valid
    result = preview_energy_import(
        config, {"device_consumption": [row("sensor.a", "sensor.b")]}
    )
    assert result["devices"] == [{**b, "children": [a]}, half_edited]
    assert result["validation"]["valid"], result["validation"]


def test_devices_without_ids_report_no_phantom_changes():
    parent = device("parent", "sensor.parent", children=[{"kind": "generic"}])
    loose = {"kind": "generic"}
    result = preview_energy_import(
        {"devices": {"consumers": [parent, loose]}}, {"device_consumption": []}
    )
    assert result["additions"] == result["powerEntities"] == result["nestingChanges"] == []
