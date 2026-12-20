"""The timeline-backed House mode and the hardware profile's inverter mode.

The inverter select is created only when the inverter's hardware profile carries a mode table. The
profile points ``controls.mode`` at it with the action kinds as options, so the
executor, actual history, the roster and the card read and write it the way
they read and write a hand-made ``input_select``. Picking an option, whether
the executor or the user does it, applies the profile's vendor writes.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from homeassistant.components.select import SelectEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_track_point_in_utc_time
from homeassistant.helpers.restore_state import RestoreEntity
from homeassistant.util import dt as dt_util

from .const import (
    HOUSE_MODE_ENTITY_ID,
    INVERTER_MODE_ENTITY_ID,
    INVERTER_MODE_UNIQUE_ID,
    SIGNAL_HOUSE_MODES,
    entry_signal,
)
from .consumption_forecast_builder import read_house_modes
from .entity import node_device_info, remove_stale_entities
from .house_modes import mode_metadata
from .scheduling.actuation import async_write_vendor_entity
from .scheduling.schedule import INVERTER_ACTION_KINDS
from .vendors import VendorProfile, find_mode_vendor, resolve_unique_ids
from .vendors.modes import (
    ModeWritesError,
    bind_mode_writes,
    first_matching_option,
    mode_write_templates,
    register_matches,
)

_LOGGER = logging.getLogger(__name__)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    async_add_entities([HelmanHouseModeSelect(entry)])
    mode_vendor = find_mode_vendor(hass, coordinator.config)
    if mode_vendor is None:
        # Back on Custom: drop the select.
        remove_stale_entities(
            hass, entry, "select", lambda unique_id: unique_id == INVERTER_MODE_UNIQUE_ID
        )
        return
    profile, vendor_entry = mode_vendor
    async_add_entities(
        [HelmanInverterModeSelect(coordinator, entry, profile, vendor_entry)]
    )


class HelmanHouseModeSelect(SelectEntity):
    """The live mode follows the saved timeline, including scheduled changes."""

    _attr_has_entity_name = True
    _attr_translation_key = "house_mode"
    _attr_should_poll = False

    def __init__(self, entry: ConfigEntry) -> None:
        self._coordinator = entry.runtime_data
        self._attr_device_info = node_device_info(entry, "house")
        self.entity_id = HOUSE_MODE_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_house_mode"
        self._signal = entry_signal(SIGNAL_HOUSE_MODES, entry.entry_id)
        self._options_by_id = {
            item["id"]: item["option"]
            for item in mode_metadata(read_house_modes(self._coordinator.config))
        }
        self._attr_options = list(self._options_by_id.values())
        self._cancel = None

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self.async_on_remove(async_dispatcher_connect(self.hass, self._signal, self._publish))
        self.async_on_remove(self._cancel_timer)
        self._publish()

    @callback
    def _cancel_timer(self) -> None:
        if self._cancel:
            self._cancel()
            self._cancel = None

    @callback
    def _publish(self, *_: Any) -> None:
        self._cancel_timer()
        now = dt_util.utcnow()
        timeline = self._coordinator.house_modes.timeline
        self._attr_current_option = self._options_by_id.get(timeline.mode_at(now))
        self._attr_available = self._attr_current_option is not None
        boundary = next(
            (at for p in timeline.periods for at in (p.start, p.end) if at and at > now),
            None,
        )
        if boundary:
            self._cancel = async_track_point_in_utc_time(self.hass, self._publish, boundary)
        self.async_write_ha_state()

    async def async_select_option(self, option: str) -> None:
        for mode, value in self._options_by_id.items():
            if option == value:
                try:
                    await self._coordinator.house_modes.async_switch(
                        mode, read_house_modes(self._coordinator.config)
                    )
                except Exception as err:
                    raise HomeAssistantError(str(err)) from err
                return
        raise HomeAssistantError(f"Unknown house mode option '{option}'")


class HelmanInverterModeSelect(SelectEntity, RestoreEntity):
    """The inverter's commanded mode, one option per schedule action kind.

    Shows the last commanded mode, not what the inverter is doing, the same as
    the ``input_select`` it replaces. After a restart it restores that option;
    the executor picks it again whenever a register drifted from it, and a
    pick of the current option rewrites, with a warning, only those registers.
    """

    _attr_has_entity_name = True
    _attr_translation_key = "inverter_mode"
    _attr_should_poll = False

    def __init__(
        self,
        coordinator: Any,
        entry: ConfigEntry,
        profile: VendorProfile,
        vendor_entry: Any | None,
    ) -> None:
        self._attr_device_info = node_device_info(entry, "inverter")
        self.entity_id = INVERTER_MODE_ENTITY_ID
        self._attr_unique_id = INVERTER_MODE_UNIQUE_ID
        self._attr_options = list(INVERTER_ACTION_KINDS)
        self._attr_current_option = None
        self._coordinator = coordinator
        self._profile = profile
        self._vendor_entry = vendor_entry
        # One option's writes at a time: interleaved, two picks could leave
        # the inverter in a mix of both.
        self._lock = asyncio.Lock()

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        last_state = await self.async_get_last_state()
        if last_state is not None and last_state.state in self.options:
            self._attr_current_option = last_state.state
        else:
            # Nothing to restore (the first start under the profile): the
            # option the vendor entities are already in, so the executor has
            # a state to compare against rather than "unknown".
            self._attr_current_option = self._vendor_option()

    async def async_select_option(self, option: str) -> None:
        async with self._lock:
            writes = self._writes(option)
            if option == self._attr_current_option:
                # The executor re-picks the option only when a register
                # drifted: the inverter left the mode on its own.
                drifted = self.drifted_writes(option)
                if not drifted:
                    return
                _LOGGER.warning(
                    "Inverter drifted from '%s': %s; re-applying",
                    option,
                    ", ".join(
                        f"{entity_id} was '{self._actual(entity_id)}', "
                        f"expected '{target}'"
                        for entity_id, target in drifted
                    ),
                )
            for entity_id, target in writes:
                # Checked right before each write: an earlier write can move
                # a later register (Manual Mode resets the manual mode). On a
                # re-apply an unreadable register is left alone.
                if option == self._attr_current_option and self._unreadable(
                    entity_id, target
                ):
                    continue
                if not self._in_target(entity_id, target):
                    await async_write_vendor_entity(self.hass, entity_id, target)
            if option != self._attr_current_option:
                self._attr_current_option = option
                self.async_write_ha_state()

    def drifted_writes(self, option: str) -> list[tuple[str, str | float]]:
        """The writes of ``option`` whose register reads off target.

        A register that cannot be read (the link is down) is not drift. Raises
        :class:`HomeAssistantError` when the option's writes cannot be bound.
        """
        return [
            (entity_id, target)
            for entity_id, target in self._writes(option)
            if register_matches(self.hass.states.get(entity_id), entity_id, target)
            is False
        ]

    def _vendor_option(self) -> str | None:
        """The first option whose writes the vendor entities already match."""
        bound = {}
        for option in self.options:
            try:
                bound[option] = self._writes(option)
            except HomeAssistantError:
                bound[option] = None
        return first_matching_option(bound, self.hass.states.get)

    def _writes(self, option: str) -> list[tuple[str, str | float]]:
        """The vendor writes for ``option``, in order, as ``(entity id, target)``.

        Everything is resolved before the first write, so a missing entity or
        setting fails the option without applying half of it.
        """
        profile = self._profile
        try:
            writes = mode_write_templates(profile, option, self._coordinator.config)
            entity_ids = resolve_unique_ids(
                self.hass,
                profile,
                self._vendor_entry,
                [template for template, _ in writes],
            )
            return bind_mode_writes(profile, option, writes, entity_ids)
        except ModeWritesError as err:
            raise HomeAssistantError(str(err)) from err

    def _in_target(self, entity_id: str, target: str | float) -> bool:
        return register_matches(self.hass.states.get(entity_id), entity_id, target) is True

    def _unreadable(self, entity_id: str, target: str | float) -> bool:
        return register_matches(self.hass.states.get(entity_id), entity_id, target) is None

    def _actual(self, entity_id: str) -> str | None:
        state = self.hass.states.get(entity_id)
        return None if state is None else state.state
