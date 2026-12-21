"""The house modes' control switch, and Helman's own EV charging switches.

The control switch pauses and resumes the switching of devices by house mode.

An EV charging switch drives the hardware profile's charging writes, one per
device whose hardware profile has ``charging``. The profile points the
device's ``controls.charge`` at it, so the executor, the card and the user's
own automations turn charging on and off the way they would a hand-made
template switch. Its state is the charger's, read from the profile's state
entity; turning it on or off writes the profile's commands.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import STATE_UNAVAILABLE
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_track_state_change_event

from .const import (
    EV_CHARGING_UNIQUE_ID_PREFIX,
    HOUSE_MODE_DEVICES_ENTITY_ID,
    SIGNAL_HOUSE_MODE_DEVICES,
    entry_signal,
)
from .entity import (
    ConsumerDeviceBinding,
    consumer_device_binding,
    foreign_device_consumer_counts,
    node_device_info,
    remove_stale_entities,
)
from .scheduling.actuation import async_write_vendor_entity
from .vendors import (
    VendorDevice,
    ev_charging_entity_id,
    ev_charging_unique_id,
    find_charging_devices,
    resolve_unique_ids,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    async_add_entities([HelmanHouseModeDevicesSwitch(entry)])
    charging_devices = find_charging_devices(hass, coordinator.config)
    # A device back on Custom, or gone: drop its switch.
    kept = {ev_charging_unique_id(device_id) for device_id, _ in charging_devices}
    remove_stale_entities(
        hass,
        entry,
        "switch",
        lambda unique_id: (
            unique_id.startswith(EV_CHARGING_UNIQUE_ID_PREFIX) and unique_id not in kept
        ),
    )
    counts = foreign_device_consumer_counts(hass, entry, coordinator.config)
    async_add_entities(
        [
            HelmanEvChargingSwitch(
                device_id,
                vendor_device,
                binding=consumer_device_binding(
                    hass,
                    entry,
                    coordinator.config,
                    device_id=device_id,
                    device=vendor_device.device,
                    counts=counts,
                ),
            )
            for device_id, vendor_device in charging_devices
        ]
    )


class HelmanHouseModeDevicesSwitch(SwitchEntity):
    """Whether a change of the house mode switches devices, and how far it got."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_translation_key = "house_mode_devices"
    _unrecorded_attributes = frozenset({"progress", "waiting", "failed", "totals"})

    def __init__(self, entry: ConfigEntry) -> None:
        self._coordinator = entry.runtime_data
        self._attr_device_info = node_device_info(entry, "house")
        self.entity_id = HOUSE_MODE_DEVICES_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_house_mode_devices"
        self._signal = entry_signal(SIGNAL_HOUSE_MODE_DEVICES, entry.entry_id)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self.async_on_remove(
            async_dispatcher_connect(self.hass, self._signal, self.async_write_ha_state)
        )

    @property
    def is_on(self) -> bool:
        return self._coordinator.house_mode_devices.enabled

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return self._coordinator.house_mode_devices.progress

    async def async_turn_on(self, **kwargs: Any) -> None:
        await self._coordinator.house_mode_devices.async_set_enabled(True)

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self._coordinator.house_mode_devices.async_set_enabled(False)


class HelmanEvChargingSwitch(SwitchEntity):
    """Whether the charger charges, on the device it drives.

    On while the profile's state entity is in its on state, and unavailable
    while that entity is. A command write is repeated when the command select
    already shows it, so the charger acts on a command it already displays.
    """

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_translation_key = "ev_charging"

    def __init__(
        self,
        device_id: str,
        vendor_device: VendorDevice,
        *,
        binding: ConsumerDeviceBinding,
    ) -> None:
        binding.apply(self)
        self.entity_id = ev_charging_entity_id(device_id)
        self._attr_unique_id = ev_charging_unique_id(device_id)
        self._vendor_device = vendor_device
        self._entity_ids: dict[tuple[str, str], str | None] = {}
        self._untrack_state: Callable[[], None] | None = None
        # One command sequence at a time: interleaved, an on and an off could
        # leave the charger in either.
        self._lock = asyncio.Lock()

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._async_resolve()
        # A renamed vendor entity, or rows that reach the charger's device
        # after Helman loaded, are picked up without a reload.
        self.async_on_remove(
            self.hass.bus.async_listen(
                er.EVENT_ENTITY_REGISTRY_UPDATED, self._async_registry_updated
            )
        )
        self.async_on_remove(self._async_untrack)

    @callback
    def _async_registry_updated(self, _event: Event) -> None:
        self._async_resolve()
        self.async_write_ha_state()

    @callback
    def _async_resolve(self) -> None:
        """Resolve the profile's entities and track the state entity."""
        vendor_device = self._vendor_device
        charging = vendor_device.profile.charging
        self._entity_ids = resolve_unique_ids(
            self.hass,
            vendor_device.profile,
            vendor_device.entry,
            charging.templates,
            device_id=vendor_device.device_id,
        )
        self._async_untrack()
        state_entity_id = self._entity_ids[charging.state[0]]
        if state_entity_id is not None:
            self._untrack_state = async_track_state_change_event(
                self.hass, [state_entity_id], self._async_state_changed
            )

    @callback
    def _async_untrack(self) -> None:
        if self._untrack_state is not None:
            self._untrack_state()
            self._untrack_state = None

    @callback
    def _async_state_changed(self, _event: Event) -> None:
        self.async_write_ha_state()

    @property
    def available(self) -> bool:
        state = self._state_entity_state()
        return state is not None and state.state != STATE_UNAVAILABLE

    @property
    def is_on(self) -> bool | None:
        state = self._state_entity_state()
        if state is None:
            return None
        return state.state == self._vendor_device.profile.charging.state[1]

    async def async_turn_on(self, **kwargs: Any) -> None:
        charging = self._vendor_device.profile.charging
        async with self._lock:
            await self._async_command(charging.on_option)

    async def async_turn_off(self, **kwargs: Any) -> None:
        charging = self._vendor_device.profile.charging
        async with self._lock:
            # Resolved before the first write, so a missing entity fails the
            # turn-off without applying half of it.
            after_off = [
                (self._entity_id(template), option)
                for template, option in charging.after_off
            ]
            await self._async_command(charging.off_option)
            for entity_id, option in after_off:
                await async_write_vendor_entity(self.hass, entity_id, option)

    async def _async_command(self, option: str) -> None:
        """Write ``option`` to the command select, twice if it already shows it."""
        entity_id = self._entity_id(self._vendor_device.profile.charging.command)
        state = self.hass.states.get(entity_id)
        await async_write_vendor_entity(self.hass, entity_id, option)
        if state is not None and state.state == option:
            await async_write_vendor_entity(self.hass, entity_id, option)

    def _state_entity_state(self) -> Any:
        entity_id = self._entity_ids.get(self._vendor_device.profile.charging.state[0])
        return None if entity_id is None else self.hass.states.get(entity_id)

    def _entity_id(self, template: tuple[str, str]) -> str:
        entity_id = self._entity_ids.get(template)
        if entity_id is None:
            profile = self._vendor_device.profile
            raise HomeAssistantError(
                f"The {profile.label} profile has no {profile.platform} "
                f"{template[0]} entity for {template[1]} on "
                f"{self._vendor_device.path}"
            )
        return entity_id
