"""Which Home Assistant areas each device serves, and where its consumption counts.

A device that feeds several areas, such as a breaker, cannot say so in Home
Assistant, which allows one area per device. Helman adds the areas the user
listed and those of everything under the device, and decides in one place where
the device's own consumption counts; the cards only read the answer.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from homeassistant.helpers import entity_registry as er

from .config import (
    device_children,
    device_extra_areas,
    device_rest_area,
    device_source_entity_ids,
    iter_devices,
)

if TYPE_CHECKING:
    from homeassistant.core import HomeAssistant


@dataclass(frozen=True)
class DeviceAreas:
    """One device's areas, each once: its own, the added ones, its children's."""

    #: Every area the device serves.
    area_ids: list[str]
    #: Those it serves without its own ``extra_areas``.
    derived_area_ids: list[str]
    #: The one area its own consumption counts in. ``None`` with two or more
    #: areas is shared between them, else it counts in no area.
    counted_area_id: str | None


def resolve_device_areas(
    config: Mapping[str, Any] | None,
    *,
    known_area_ids: Collection[str],
    entity_area: Callable[[str], str | None],
) -> dict[int, DeviceAreas]:
    """Every device's areas, keyed by the ``id()`` of its config mapping.

    An added area that is no longer in ``known_area_ids`` is ignored, and so is
    a ``rest_area`` the device does not serve. One area known only from the
    children counts too, unless a childless device at any level under this one
    serves no area: then the rest may be there as well, so it counts in none.
    """
    resolved: dict[int, DeviceAreas] = {}
    # The devices that are, or have under them, a childless one without an area.
    without_area: set[int] = set()
    # A parent comes before its children in document order, so in reverse
    # every child is resolved when its parent needs it.
    for device, _parent in reversed(list(iter_devices(config))):
        own = [
            area_id
            for entity_id in device_source_entity_ids(device)
            if (area_id := entity_area(entity_id)) is not None
        ]
        extra = [
            area_id for area_id in device_extra_areas(device) if area_id in known_area_ids
        ]
        children = device_children(device)
        below = [
            area_id for child in children for area_id in resolved[id(child)].area_ids
        ]
        served = list(dict.fromkeys([*own, *extra, *below]))
        if any(id(child) in without_area for child in children) or not (children or served):
            without_area.add(id(device))
        rest_area = device_rest_area(device)
        counted = None
        if rest_area in served:
            counted = rest_area
        elif len(served) == 1 and (own or extra or id(device) not in without_area):
            counted = served[0]
        resolved[id(device)] = DeviceAreas(
            area_ids=served,
            derived_area_ids=list(dict.fromkeys([*own, *below])),
            counted_area_id=counted,
        )
    return resolved


def entity_area_id(hass: HomeAssistant, entity_id: str) -> str | None:
    """The entity's own area, else its Home Assistant device's or that one's parent's."""
    entry = er.async_get(hass).async_get(entity_id)
    return er.async_get_effective_area_id(hass, entry) if entry is not None else None
