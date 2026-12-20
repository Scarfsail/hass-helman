"""Helman's inverter mode select applies the SolaX profile's writes."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock, patch

import pytest
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.restore_state import RestoreEntity

from custom_components.helman import select as select_module
from custom_components.helman.scheduling import actuation as actuation_module
from custom_components.helman.select import HelmanInverterModeSelect
from custom_components.helman.vendors import PROFILES

USE_MODE = "select.solax_charger_use_mode"
MANUAL_MODE = "select.solax_manual_mode_select"
EXPORT_LIMIT = "number.solax_export_control_user_limit"

#: The prod registry on 2026-10-09: unique id → entity id.
SOLAX_CONTROLS = {
    "SolaX_charger_use_mode": USE_MODE,
    "SolaX_manual_mode_select": MANUAL_MODE,
    "SolaX_export_control_user_limit": EXPORT_LIMIT,
}

#: The issue's table, as the prod automation ``rezim_fv_solax_rezimy`` writes
#: it: the use mode, then the manual mode, then the export limit.
EXPECTED_CALLS = {
    "normal": [(USE_MODE, "Self Use Mode"), (EXPORT_LIMIT, 9900)],
    "charge_to_target_soc": [
        (USE_MODE, "Manual Mode"),
        (MANUAL_MODE, "Force Charge"),
        (EXPORT_LIMIT, 9900),
    ],
    "discharge_to_target_soc": [
        (USE_MODE, "Manual Mode"),
        (MANUAL_MODE, "Force Discharge"),
        (EXPORT_LIMIT, 9900),
    ],
    "stop_charging": [(USE_MODE, "Feedin Priority"), (EXPORT_LIMIT, 9900)],
    "stop_discharging": [
        (USE_MODE, "Manual Mode"),
        (MANUAL_MODE, "Stop Charge and Discharge"),
        (EXPORT_LIMIT, 9900),
    ],
    "stop_export": [(USE_MODE, "Self Use Mode"), (EXPORT_LIMIT, 0)],
}

VENDOR_ENTRY = NS(entry_id="solax-entry", title="SolaX", options={}, data={})


def _resolve(_hass, _profile, entry, templates):
    return {
        template: SOLAX_CONTROLS.get(template[1].format(name=entry.title))
        for template in templates
    }


def build(states=None, *, grid=None):
    """A select over fake hass; ``states`` maps entity id → state string."""
    calls: list[tuple[str, object]] = []

    async def async_call(domain, service, data, *, blocking):
        assert blocking is True
        assert (domain, service) == (
            ("number", "set_value") if domain == "number" else ("select", "select_option")
        )
        calls.append((data["entity_id"], data.get("option", data.get("value"))))

    hass = NS(
        states=NS(
            get=lambda entity_id: (
                NS(state=states[entity_id]) if entity_id in (states or {}) else None
            )
        ),
        services=NS(async_call=AsyncMock(side_effect=async_call)),
    )
    coordinator = NS(
        config={
            "energy_nodes": {
                "grid": {"max_allowed_export_power": 9900} if grid is None else grid
            }
        }
    )
    entity = HelmanInverterModeSelect(
        coordinator, NS(entry_id="helman-entry"), PROFILES["solax_inverter"], VENDOR_ENTRY
    )
    entity.hass = hass
    entity.async_write_ha_state = Mock()
    return entity, calls


def restore(entity, option):
    """Add ``entity`` to hass with ``option`` as its last recorded state."""
    with (
        patch.object(RestoreEntity, "async_added_to_hass", AsyncMock()),
        patch.object(
            RestoreEntity, "async_get_last_state", AsyncMock(return_value=NS(state=option))
        ),
    ):
        asyncio.run(entity.async_added_to_hass())


def select(entity, option):
    with patch.object(select_module, "resolve_unique_ids", side_effect=_resolve):
        asyncio.run(entity.async_select_option(option))


def test_identity():
    entity, _calls = build()

    assert entity.unique_id == "helman_inverter_mode"
    assert entity.entity_id == "select.helman_inverter_mode"
    assert entity.translation_key == "inverter_mode"
    assert entity.options == [
        "normal",
        "stop_charging",
        "stop_discharging",
        "charge_to_target_soc",
        "discharge_to_target_soc",
        "stop_export",
    ]


@pytest.mark.parametrize("option", list(EXPECTED_CALLS))
def test_each_option_writes_the_table_in_order(option):
    entity, calls = build(
        {USE_MODE: "Back Up Mode", MANUAL_MODE: "unknown", EXPORT_LIMIT: "5000"}
    )

    select(entity, option)

    assert calls == EXPECTED_CALLS[option]
    assert entity.current_option == option
    entity.async_write_ha_state.assert_called_once()


def test_an_entity_already_in_its_target_state_is_skipped():
    entity, calls = build(
        {USE_MODE: "Manual Mode", MANUAL_MODE: "Force Charge", EXPORT_LIMIT: "9900.0"}
    )

    select(entity, "stop_discharging")

    assert calls == [(MANUAL_MODE, "Stop Charge and Discharge")]


def test_the_same_option_rewrites_a_drifted_register_and_warns(caplog):
    entity, calls = build(
        {
            USE_MODE: "Self Use Mode",
            MANUAL_MODE: "Stop Charge and Discharge",
            EXPORT_LIMIT: "9900",
        }
    )
    restore(entity, "stop_discharging")

    with caplog.at_level("WARNING", logger=select_module.__name__):
        select(entity, "stop_discharging")

    assert calls == [(USE_MODE, "Manual Mode")]
    assert [record.getMessage() for record in caplog.records] == [
        "Inverter drifted from 'stop_discharging': "
        f"{USE_MODE} was 'Self Use Mode', expected 'Manual Mode'; re-applying"
    ]
    entity.async_write_ha_state.assert_not_called()


def test_the_same_option_rechecks_a_register_an_earlier_repair_resets():
    states = {
        USE_MODE: "Self Use Mode",
        MANUAL_MODE: "Stop Charge and Discharge",
        EXPORT_LIMIT: "9900",
    }
    entity, calls = build(states)
    restore(entity, "stop_discharging")
    recorded = entity.hass.services.async_call.side_effect

    async def resetting(domain, service, data, *, blocking):
        await recorded(domain, service, data, blocking=blocking)
        if data["entity_id"] == USE_MODE:
            # Switching back to Manual Mode resets the manual mode.
            states[USE_MODE] = "Manual Mode"
            states[MANUAL_MODE] = "Force Charge"

    entity.hass.services.async_call.side_effect = resetting

    select(entity, "stop_discharging")

    assert calls == [
        (USE_MODE, "Manual Mode"),
        (MANUAL_MODE, "Stop Charge and Discharge"),
    ]


@pytest.mark.parametrize(
    "use_mode",
    [
        "Manual Mode",
        # A dropped link is not drift: no warning, no write to the dead entity.
        "unavailable",
    ],
    ids=["matching registers", "unreadable register"],
)
def test_the_same_option_writes_nothing(caplog, use_mode):
    entity, calls = build(
        {
            USE_MODE: use_mode,
            MANUAL_MODE: "Stop Charge and Discharge",
            EXPORT_LIMIT: "9900",
        }
    )
    restore(entity, "stop_discharging")

    with caplog.at_level("WARNING", logger=select_module.__name__):
        select(entity, "stop_discharging")

    assert calls == []
    assert caplog.records == []
    entity.async_write_ha_state.assert_not_called()



def test_drifted_writes_lists_only_registers_definitively_off_target():
    entity, _calls = build(
        {
            USE_MODE: "Self Use Mode",
            MANUAL_MODE: "unavailable",
            EXPORT_LIMIT: "9900",
        }
    )

    # What the executor asks before it picks the current option again.
    with patch.object(select_module, "resolve_unique_ids", side_effect=_resolve):
        drifted = entity.drifted_writes("stop_discharging")

    assert drifted == [(USE_MODE, "Manual Mode")]


def test_a_failed_write_surfaces_and_keeps_the_last_option():
    entity, _calls = build()
    restore(entity, "normal")
    entity.hass.services.async_call = AsyncMock(side_effect=RuntimeError("modbus"))

    with pytest.raises(HomeAssistantError, match=USE_MODE):
        select(entity, "stop_charging")

    assert entity.current_option == "normal"
    entity.async_write_ha_state.assert_not_called()


def test_a_stalled_write_times_out_and_releases_the_lock():
    entity, _calls = build()

    async def stall(*_args, **_kwargs):
        await asyncio.sleep(3600)

    entity.hass.services.async_call = AsyncMock(side_effect=stall)

    with patch.object(actuation_module, "SERVICE_CALL_TIMEOUT_SECONDS", 0.01), pytest.raises(
        HomeAssistantError, match="Timed out"
    ):
        select(entity, "stop_charging")

    # The lock is free again: the next pick goes through.
    entity.hass.services.async_call = AsyncMock()
    with patch.object(select_module, "resolve_unique_ids", side_effect=_resolve):
        asyncio.run(asyncio.wait_for(entity.async_select_option("stop_charging"), 1))
    assert entity.current_option == "stop_charging"


def test_without_an_export_cap_nothing_is_written():
    entity, calls = build(grid={})

    with pytest.raises(HomeAssistantError, match="max_allowed_export_power"):
        select(entity, "normal")

    assert calls == []


def test_stop_export_needs_no_export_cap():
    entity, calls = build(grid={})

    select(entity, "stop_export")

    assert calls == EXPECTED_CALLS["stop_export"]


def test_an_unresolved_vendor_entity_writes_nothing():
    entity, calls = build()

    with patch.object(
        select_module,
        "resolve_unique_ids",
        side_effect=lambda hass, profile, entry, templates: dict.fromkeys(templates),
    ), pytest.raises(HomeAssistantError, match="charger_use_mode"):
        asyncio.run(entity.async_select_option("normal"))

    assert calls == []


def test_restore_shows_the_last_option_without_applying_it():
    entity, calls = build()

    with (
        patch.object(RestoreEntity, "async_added_to_hass", AsyncMock()),
        patch.object(
            HelmanInverterModeSelect,
            "async_get_last_state",
            AsyncMock(return_value=NS(state="stop_export")),
        ),
    ):
        asyncio.run(entity.async_added_to_hass())

    assert entity.current_option == "stop_export"
    assert calls == []
    entity.hass.services.async_call.assert_not_called()


@pytest.mark.parametrize(
    ("states", "expected"),
    [
        ({USE_MODE: "Manual Mode", MANUAL_MODE: "Force Charge", EXPORT_LIMIT: "9900.0"},
         "charge_to_target_soc"),
        ({USE_MODE: "Self Use Mode", MANUAL_MODE: "Force Charge", EXPORT_LIMIT: "0"},
         "stop_export"),
        ({USE_MODE: "Back Up Mode", MANUAL_MODE: "Force Charge", EXPORT_LIMIT: "9900"}, None),
    ],
)
def test_without_a_restored_state_the_vendor_state_is_the_option(states, expected):
    entity, calls = build(states)

    with (
        patch.object(RestoreEntity, "async_added_to_hass", AsyncMock()),
        patch.object(
            HelmanInverterModeSelect, "async_get_last_state", AsyncMock(return_value=None)
        ),
        patch.object(select_module, "resolve_unique_ids", side_effect=_resolve),
    ):
        asyncio.run(entity.async_added_to_hass())

    assert entity.current_option == expected
    assert calls == []


def _setup(config, registered=None):
    added: list = []
    registry = NS(async_remove=Mock())
    rows = (
        []
        if registered is None
        else [NS(domain="select", unique_id="helman_inverter_mode", entity_id=registered)]
    )
    hass = NS(
        config_entries=NS(
            async_get_entry=lambda entry_id: NS(
                entry_id=entry_id,
                domain="solax_modbus",
                disabled_by=None,
                source="user",
            )
        ),
    )
    with (
        patch("homeassistant.helpers.entity_registry.async_get", return_value=registry),
        patch(
            "homeassistant.helpers.entity_registry.async_entries_for_config_entry",
            return_value=rows,
        ),
    ):
        asyncio.run(
            select_module.async_setup_entry(
                hass, NS(entry_id="helman-entry", runtime_data=NS(config=config)), added.extend
            )
        )
    return added, registry


def test_the_select_exists_only_with_the_solax_profile():
    [house], _ = _setup({"energy_nodes": {"inverter": {}}})
    assert house.options == ["normal", "vacation"]

    profile = {"id": "solax_inverter", "entry_id": "solax-entry"}
    [house, entity], _registry = _setup({"energy_nodes": {"inverter": {"profile": profile}}})
    assert isinstance(entity, HelmanInverterModeSelect)


def test_back_on_custom_the_registered_select_is_removed():
    added, registry = _setup(
        {"energy_nodes": {"inverter": {}}}, registered="select.helman_inverter_mode"
    )

    assert not any(isinstance(item, HelmanInverterModeSelect) for item in added)
    registry.async_remove.assert_called_once_with("select.helman_inverter_mode")


# --- The shared definition of "the registers hold this mode" --------------------

from custom_components.helman.vendors.modes import (  # noqa: E402
    first_matching_option,
    register_matches,
)


@pytest.mark.parametrize(
    ("state", "entity_id", "target", "expected"),
    [
        (NS(state="Self Use Mode"), USE_MODE, "Self Use Mode", True),
        (NS(state="Back Up Mode"), USE_MODE, "Self Use Mode", False),
        (NS(state="9900.0"), EXPORT_LIMIT, 9900, True),
        (NS(state="5000"), EXPORT_LIMIT, 9900, False),
        # Unreadable is not a mismatch.
        (None, USE_MODE, "Self Use Mode", None),
        (NS(state="unavailable"), USE_MODE, "Self Use Mode", None),
        (NS(state="None"), USE_MODE, "Self Use Mode", None),
        (NS(state="unknown"), EXPORT_LIMIT, 9900, None),
    ],
)
def test_a_register_matches_mismatches_or_is_unreadable(state, entity_id, target, expected):
    assert register_matches(state, entity_id, target) is expected


def test_an_unreadable_register_matches_no_option_and_writes_anyway():
    entity, calls = build({USE_MODE: "unavailable", EXPORT_LIMIT: "9900"})

    with (
        patch.object(select_module, "resolve_unique_ids", side_effect=_resolve),
        patch.object(RestoreEntity, "async_added_to_hass", AsyncMock()),
        patch.object(RestoreEntity, "async_get_last_state", AsyncMock(return_value=None)),
    ):
        # Nothing to restore: the option is read off the registers, and none matches.
        asyncio.run(entity.async_added_to_hass())
    assert entity.current_option is None
    select(entity, "normal")

    # The write is not skipped on a register that cannot be read.
    assert calls == [(USE_MODE, "Self Use Mode")]


def test_an_unbound_option_never_matches():
    states = {USE_MODE: NS(state="Self Use Mode")}

    assert first_matching_option(
        {"normal": None, "stop_export": [(USE_MODE, "Self Use Mode")]}, states.get
    ) == "stop_export"
