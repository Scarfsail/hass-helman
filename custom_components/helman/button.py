"""The snow cover buttons (#796): "Snow on panels" and "Panels are clear".

They exist only while snow cover is active. Pressing one acts exactly like the
automatic trigger or clear: "Snow on panels" covers every string and opens an
episode (source ``manual``), after which the observation runs as usual;
"Panels are clear" closes and logs the episode. Either then rebuilds the
forecast, so the plan and the snow cover sensor follow at once.
"""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import SNOW_COVER_CLEAR_BUTTON_ENTITY_ID, SNOW_COVER_SET_BUTTON_ENTITY_ID
from .entity import node_device_info, remove_stale_entities

_SNOW_BUTTONS = (
    ("solar_snow_set", SNOW_COVER_SET_BUTTON_ENTITY_ID, True),
    ("solar_snow_clear", SNOW_COVER_CLEAR_BUTTON_ENTITY_ID, False),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    if coordinator.snow_cover is None:
        unique_ids = {f"{entry.entry_id}_{key}" for key, _, _ in _SNOW_BUTTONS}
        remove_stale_entities(hass, entry, "button", unique_ids.__contains__)
        return
    async_add_entities(
        HelmanSnowCoverButton(coordinator, entry, key, entity_id, covered)
        for key, entity_id, covered in _SNOW_BUTTONS
    )


class HelmanSnowCoverButton(ButtonEntity):
    _attr_has_entity_name = True

    def __init__(
        self, coordinator, entry: ConfigEntry, key: str, entity_id: str, covered: bool
    ) -> None:
        self._coordinator = coordinator
        self._covered = covered
        self.entity_id = entity_id
        self._attr_unique_id = f"{entry.entry_id}_{key}"
        self._attr_translation_key = key
        self._attr_icon = "mdi:snowflake" if covered else "mdi:snowflake-off"
        self._attr_device_info = node_device_info(entry, "solar")

    async def async_press(self) -> None:
        await self._coordinator.async_mark_snow_cover(self._covered)
