"""Where Helman's entities land on HA's real registries, and the device cleanup.

A current install, set up through real entity platforms: each entity lands on
its node, consumer or real hardware device, and the hardware device it links to
stays its own integration's. :func:`remove_stale_devices` then removes a
Helman device no entity is on any more, and nothing else.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import timedelta
from types import MappingProxyType
from unittest.mock import AsyncMock, patch

from homeassistant.config_entries import ConfigEntries, ConfigEntry
from homeassistant import loader
from homeassistant.core import HomeAssistant
from homeassistant.helpers import (
    area_registry as ar,
)
from homeassistant.helpers import (
    device_registry as dr,
)
from homeassistant.helpers import (
    entity_registry as er,
)
from homeassistant.helpers import (
    floor_registry as fr,
)
from homeassistant.helpers import frame
from homeassistant.helpers import (
    label_registry as lr,
)
from homeassistant.helpers.entity_platform import EntityPlatform

from custom_components.helman.const import DOMAIN
from custom_components.helman.entity import (
    consumer_device_binding,
    device_owner_entry_ids,
    remove_stale_devices,
)
from custom_components.helman.select import HelmanInverterModeSelect
from custom_components.helman.sensor import (
    HelmanBatteryTimeSensor,
    HelmanShareEnergySensor,
    HelmanSharePowerSensor,
    HelmanUnmeasuredPowerSensor,
)
from custom_components.helman.switch import HelmanEvChargingSwitch
from custom_components.helman.vendors import PROFILES, VendorDevice

CHARGER = {"kind": "ev_charger", "id": "garage-ev", "name": "Garage EV"}
CONFIG = {
    "devices": {
        "consumers": [
            {
                "id": "boiler",
                "name": "Boiler",
                "consumption": {"energy_entity_id": "sensor.boiler_energy"},
                "children": [
                    {"id": "pump", "consumption": {"power_entity_id": "sensor.pump_power"}}
                ],
            },
            CHARGER,
        ]
    }
}


def _config_entry(domain: str, entry_id: str) -> ConfigEntry:
    return ConfigEntry(
        data={},
        discovery_keys=MappingProxyType({}),
        domain=domain,
        entry_id=entry_id,
        minor_version=1,
        options={},
        source="user",
        subentries_data=None,
        title=domain,
        unique_id=None,
        version=1,
    )


async def _hass(tmp_path) -> HomeAssistant:
    hass = HomeAssistant(str(tmp_path))
    # What HA's bootstrap sets up: newer HA reports deprecated registry use
    # through the frame helper, which names the integration via the loader.
    loader.async_setup(hass)
    frame.async_setup(hass)
    hass.config_entries = ConfigEntries(hass, {})
    # The entity registry waits for the config entries to be loaded (an empty
    # store here); without this it never finishes loading on newer HA.
    await hass.config_entries.async_initialize()
    dr.async_setup(hass)
    for registry in (lr, fr, ar, dr, er):
        await registry.async_load(hass, load_empty=True)
    return hass


async def _add(hass, entry, domain, entities) -> None:
    platform = EntityPlatform(
        hass=hass,
        logger=logging.getLogger(__name__),
        domain=domain,
        platform_name=DOMAIN,
        platform=None,
        scan_interval=timedelta(seconds=30),
        entity_namespace=None,
    )
    platform.config_entry = entry
    await platform.async_add_entities(entities)


async def _install(tmp_path) -> dict:
    hass = await _hass(tmp_path)
    helman = _config_entry(DOMAIN, "helman-entry")
    shelly = _config_entry("shelly", "shelly-entry")
    # Registered, not set up: neither integration runs in this test.
    with patch.object(hass.config_entries, "async_setup", AsyncMock(return_value=True)):
        for entry in (helman, shelly):
            await hass.config_entries.async_add(entry)
    dev_reg = dr.async_get(hass)
    ent_reg = er.async_get(hass)

    # A consumer an earlier config had, whose entities are gone.
    orphan = dev_reg.async_get_or_create(
        config_entry_id=helman.entry_id,
        identifiers={(DOMAIN, f"{helman.entry_id}_device_gone")},
        name="Gone",
    )
    hardware = dev_reg.async_get_or_create(
        config_entry_id=shelly.entry_id,
        identifiers={("shelly", "pump-relay")},
        name="Pump relay",
    )
    native = ent_reg.async_get_or_create(
        "sensor",
        "shelly",
        "pump-relay-power",
        config_entry=shelly,
        device_id=hardware.id,
        suggested_object_id="pump_power",
    )

    charger = VendorDevice(
        path="devices.consumers[1]",
        device=CHARGER,
        profile=PROFILES["solax_ev_charger"],
        entry=None,
    )
    pump = consumer_device_binding(hass, helman, CONFIG, device_id="pump")
    with (
        patch.object(HelmanBatteryTimeSensor, "async_added_to_hass", AsyncMock()),
        patch.object(HelmanUnmeasuredPowerSensor, "async_added_to_hass", AsyncMock()),
        patch.object(HelmanSharePowerSensor, "async_added_to_hass", AsyncMock()),
        patch.object(HelmanShareEnergySensor, "async_added_to_hass", AsyncMock()),
        patch.object(HelmanInverterModeSelect, "async_added_to_hass", AsyncMock()),
        patch.object(HelmanEvChargingSwitch, "async_added_to_hass", AsyncMock()),
    ):
        await _add(
            hass,
            helman,
            "sensor",
            [
                HelmanBatteryTimeSensor(helman, [], "charging"),
                HelmanUnmeasuredPowerSensor(
                    helman,
                    "sensor.boiler_energy",
                    None,
                    binding=consumer_device_binding(
                        hass, helman, CONFIG, meter_entity_id="sensor.boiler_energy"
                    ),
                ),
                HelmanSharePowerSensor(
                    helman, "pump", "sensor.helman_share_power_pump", binding=pump
                ),
                HelmanShareEnergySensor(helman, "pump", binding=pump),
            ],
        )
        await _add(
            hass,
            helman,
            "select",
            [HelmanInverterModeSelect(None, helman, PROFILES["solax_inverter"], None)],
        )
        await _add(
            hass,
            helman,
            "switch",
            [
                HelmanEvChargingSwitch(
                    "garage-ev",
                    charger,
                    binding=consumer_device_binding(
                        hass, helman, CONFIG, device=CHARGER
                    ),
                )
            ],
        )
    remove_stale_devices(hass, helman)
    result = {
        "dev_reg": dev_reg,
        "ent_reg": ent_reg,
        "orphan": orphan,
        "hardware": hardware,
        "native": native,
        "rows": {
            row.unique_id: row
            for row in er.async_entries_for_config_entry(ent_reg, helman.entry_id)
        },
        "device_count": len(dev_reg.devices),
    }
    await hass.async_stop(force=True)
    return result


def _device(result, unique_id):
    return result["dev_reg"].async_get(result["rows"][unique_id].device_id)


def test_each_entity_lands_on_its_node_consumer_or_hardware_device(tmp_path) -> None:
    result = asyncio.run(_install(tmp_path))
    hardware = result["hardware"]

    assert _device(result, "helman-entry_battery_time_to_full").name == "Helman Battery"
    assert _device(result, "helman_inverter_mode").name == "Helman Inverter"
    unmeasured = _device(result, "helman-entry_unmeasured_power_boiler_energy")
    assert unmeasured.identifiers == {(DOMAIN, "helman-entry_device_boiler")}
    assert unmeasured.name == "Boiler"
    assert _device(result, "helman_ev_charging_garage-ev").name == "Garage EV"
    for unique_id in ("helman-entry_share_power_pump", "helman-entry_share_energy_pump"):
        linked = _device(result, unique_id)
        assert linked.id == hardware.id
        assert linked.identifiers == hardware.identifiers
        assert device_owner_entry_ids(linked) == {"shelly-entry"}


def test_the_cleanup_removes_the_orphan_and_spares_the_hardware(tmp_path) -> None:
    result = asyncio.run(_install(tmp_path))
    dev_reg = result["dev_reg"]

    assert dev_reg.async_get(result["orphan"].id) is None
    hardware = dev_reg.async_get(result["hardware"].id)
    assert hardware is not None
    assert device_owner_entry_ids(hardware) == {"shelly-entry"}
    native = result["ent_reg"].async_get(result["native"].entity_id)
    assert native == result["native"]
    # The pump relay and four Helman devices: no duplicate of the hardware.
    assert result["device_count"] == 5
