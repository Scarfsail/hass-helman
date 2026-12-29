"""Reading the ``devices:`` tree — one entry point for every device reader.

Config version 20 replaced the flat ``controllables:`` list with a tree of
devices; since version 28 it is ``devices.consumers`` alone (every
energy-consuming device, schedulable or passive, with ``children`` for what
sits behind a device's meter). Every reader walks it through
:func:`iter_devices`, so "which devices are there" is one question asked once.
The inverter is not a device: it lives at ``energy_nodes.inverter`` and is read
through :func:`find_inverter_device` alone, though it stays a controllable
under the reserved id :data:`CONTROLLABLE_ID_INVERTER`.

What lives here is what would otherwise be derived twice: a device's kind and
id, whether Helman may schedule it, which meter it draws from (its *effective
meter*), which meters are carved out of the house baseline, which devices split
a meter, and a device's display name. The per-kind runtime readers stay in
:mod:`..appliances.config` and
:func:`..scheduling.schedule.read_schedule_control_config`.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Iterator, Mapping
from typing import TYPE_CHECKING, Any

from homeassistant.helpers import entity_registry as er

from .kinds import (
    CONTROLLABLE_KIND_CLIMATE,
    CONTROLLABLE_KIND_EV_CHARGER,
    CONTROLLABLE_KIND_GENERIC,
    CONTROLLABLE_KIND_INVERTER,
)

if TYPE_CHECKING:
    from homeassistant.core import HomeAssistant

#: The controllable id of the inverter, implied by ``energy_nodes.inverter``.
#: Reserved: config validation refuses it to every consumer, so an optimizer
#: targeting ``inverter`` can only ever mean the inverter.
CONTROLLABLE_ID_INVERTER = "inverter"

#: Device = one mapping of the tree; ``(device, parent)`` is what the flattening
#: generator yields, ``parent`` being ``None`` at the top level.
Device = Mapping[str, Any]


def read_devices_section(config: Mapping[str, Any] | None) -> Mapping[str, Any]:
    """The ``devices:`` section object — ``{}`` when absent or not a mapping.

    It holds the device tree under ``consumers`` next to the device-level
    settings (``name_cleaner_regex``, ``energy_dashboard_sync``).
    """
    if not isinstance(config, Mapping):
        return {}
    section = config.get("devices")
    return section if isinstance(section, Mapping) else {}


def read_consumers(config: Mapping[str, Any] | None) -> Any:
    """The raw ``devices.consumers`` value — ``None`` when absent.

    Returned unvalidated on purpose: the runtime reader logs a bad type and
    carries on, while the config validator reports it, and both need to tell
    "absent" apart from "present but wrong".
    """
    return read_devices_section(config).get("consumers")


def read_groupings(config: Mapping[str, Any] | None) -> Any:
    """The raw ``devices.groupings`` value — ``None`` when absent.

    Since config version 26 each grouping (an umbrella such as "breakers")
    lists its groups; a device names its group per grouping in
    :func:`device_groups`. Unvalidated, with the same "absent vs wrong"
    contract as :func:`read_consumers`.
    """
    return read_devices_section(config).get("groupings")


def device_groups(device: Device) -> dict[str, str]:
    """A device's own ``groups``: grouping id -> group id.

    Only string pairs are read; anything else is the validator's to report.
    A child without an entry here has no group of its own.
    """
    groups = device.get("groups")
    if not isinstance(groups, Mapping):
        return {}
    return {
        grouping_id: group_id
        for grouping_id, group_id in groups.items()
        if isinstance(grouping_id, str) and isinstance(group_id, str)
    }


#: The phases a consumer can be wired to: one of the three, or all three.
DEVICE_PHASES = ("L1", "L2", "L3", "3ph")


def device_phase(device: Device) -> str | None:
    """A device's own ``phase``, the house wiring it is on; ``None`` when unassigned.

    Anything but a known phase reads as unassigned; the validator reports it.
    A child without one of its own may be on its parent's: that is the node
    detail's to decide, not this reader's.
    """
    phase = device.get("phase")
    return phase if phase in DEVICE_PHASES else None


#: The two wires a distribution box can hang on. Reserved: no box takes one as its id.
BACKUP_LINE = "backup_line"
GRID_LINE = "grid_line"
DISTRIBUTION_LINES = (BACKUP_LINE, GRID_LINE)

#: What a breaker can power in the areas it serves.
ROOM_CIRCUITS = ("lights", "sockets")


def read_distribution_boxes(
    config: Mapping[str, Any] | None,
) -> dict[str, Mapping[str, Any]]:
    """``devices.distribution_boxes`` by box id, in config order.

    A box without a usable id is left out, and so is a repeated id after the
    first; the validator reports both.
    """
    raw_boxes = read_devices_section(config).get("distribution_boxes")
    boxes: dict[str, Mapping[str, Any]] = {}
    for box in raw_boxes if isinstance(raw_boxes, list) else []:
        box_id = box.get("id") if isinstance(box, Mapping) else None
        if isinstance(box_id, str) and box_id.strip() and box_id not in DISTRIBUTION_LINES:
            boxes.setdefault(box_id, box)
    return boxes


def distribution_box_feeds(
    box_id: str, boxes: Mapping[str, Mapping[str, Any]]
) -> list[str]:
    """What feeds a box, nearest first: the boxes above it, then their line.

    A chain that comes back to itself ends there, with ``box_id`` in it when
    the box is part of the loop.
    """
    feeds: list[str] = []
    feed = boxes[box_id].get("fed_by")
    while isinstance(feed, str) and feed not in feeds:
        feeds.append(feed)
        feed = boxes[feed].get("fed_by") if feed in boxes else None
    return feeds


def is_backed_up(box_id: str, boxes: Mapping[str, Mapping[str, Any]]) -> bool | None:
    """Whether a box works in a power cut; ``None`` when no line is known above it."""
    line = next(reversed(distribution_box_feeds(box_id, boxes)), None)
    return line == BACKUP_LINE if line in DISTRIBUTION_LINES else None


def device_distribution_box(
    device: Device, parent: Device | None, boxes: Mapping[str, Mapping[str, Any]]
) -> str | None:
    """The box a top-level device's breaker sits in; the devices under it share it."""
    box_id = device.get("distribution_box")
    if parent is not None or not isinstance(box_id, str) or box_id not in boxes:
        return None
    return box_id


def is_breaker(device: Device, parent: Device | None) -> bool:
    """Whether a top-level device's switch cuts the power to everything behind it."""
    return parent is None and device.get("breaker") is True


def device_room_circuit(device: Device, parent: Device | None) -> list[str]:
    """What a breaker powers in its areas, of :data:`ROOM_CIRCUITS`; empty for only its devices."""
    circuits = device.get("room_circuit")
    if not is_breaker(device, parent) or not isinstance(circuits, list):
        return []
    return [circuit for circuit in ROOM_CIRCUITS if circuit in circuits]


def device_extra_areas(device: Device) -> list[str]:
    """The Home Assistant areas the user added to the ones a device serves by itself."""
    areas = device.get("extra_areas")
    if not isinstance(areas, list):
        return []
    return [area_id for area_id in areas if isinstance(area_id, str)]


def device_rest_area(device: Device) -> str | None:
    """The area the user counts a device's own consumption in; ``None`` leaves it to the rule."""
    area_id = device.get("rest_area")
    return area_id if isinstance(area_id, str) else None


def group_exists(
    config: Mapping[str, Any] | None, grouping_id: str, group_id: str
) -> bool:
    """Whether ``devices.groupings`` declares ``group_id`` under ``grouping_id``.

    Tells an unknown group apart from an empty one.
    """
    groupings = read_groupings(config)
    if not isinstance(groupings, list):
        return False
    for grouping in groupings:
        if not isinstance(grouping, Mapping) or grouping.get("id") != grouping_id:
            continue
        groups = grouping.get("groups")
        return isinstance(groups, list) and any(
            isinstance(group, Mapping) and group.get("id") == group_id
            for group in groups
        )
    return False


def group_member_entities(
    config: Mapping[str, Any] | None, grouping_id: str, group_id: str
) -> tuple[list[str], list[str]]:
    """``(entity ids, skipped device ids)`` of a group's direct members.

    A member is a consumer whose own :func:`device_groups` puts it in the
    group; a child does not inherit its parent's group here. Each member's
    entity is its :func:`running_signal`, in tree order, de-duplicated; a
    member without one is reported by id in the second list instead.
    """
    entity_ids: list[str] = []
    skipped: list[str] = []
    for device, _parent in iter_devices(config):
        if device_groups(device).get(grouping_id) != group_id:
            continue
        signal = running_signal(device)
        if signal is None:
            device_id = peek_controllable_id(device)
            if device_id is not None:
                skipped.append(device_id)
        elif signal[0] not in entity_ids:
            entity_ids.append(signal[0])
    return entity_ids, skipped


def read_name_cleaner_regex(config: Mapping[str, Any] | None) -> str | None:
    """``devices.name_cleaner_regex`` — the only reader of the device-name regex.

    ``None`` when unset. It has no default on purpose: absent means "clean
    nothing", and an empty string is not a value validation accepts, so filling
    one in on load would make an untouched document fail to save.
    """
    regex = read_devices_section(config).get("name_cleaner_regex")
    return regex if isinstance(regex, str) and regex else None


def entity_friendly_name(hass: HomeAssistant, entity_id: str) -> str | None:
    """An entity's display name for Helman — only ever a non-empty string.

    Its own name (the registry ``name`` a user set, else ``original_name``)
    when its registry entry does not set ``has_entity_name``, belongs to a
    device and the own name is not empty: since HA 2026 such a legacy entity's
    ``friendly_name`` is prefixed with its device's name, which is the board
    or hub it is wired to, not the thing it controls. The own name is what the
    friendly name was before, and keeps a name that already contained the
    device's. Otherwise its ``friendly_name`` attribute, where the device
    prefix of a ``has_entity_name`` entity is the meaningful part. ``None``
    when the entity has no state.

    The one lookup every surface names a device through, so the card, the
    inspector, the runtimes and the Devices editor cannot drift apart.
    """
    state = hass.states.get(entity_id)
    if state is None:
        return None
    entry = er.async_get(hass).async_get(entity_id)
    if (
        entry is not None
        and not entry.has_entity_name
        and entry.device_id
        and (own_name := entry.name or entry.original_name)
    ):
        return own_name
    name = state.attributes.get("friendly_name")
    return name if isinstance(name, str) and name else None


def iter_devices(
    config: Mapping[str, Any] | None,
) -> Iterator[tuple[Device, Device | None]]:
    """Every device as ``(device, parent)``, in document order.

    The consumer tree depth first, a parent before its children, which is the
    order the document reads in. Anything
    that is not a mapping is skipped, and so is a ``children`` value that is
    not a list — the validator reports both.
    """
    for _path, device, parent in iter_device_paths(config):
        if isinstance(device, Mapping):
            yield device, parent


def iter_device_paths(
    config: Mapping[str, Any] | None,
) -> Iterator[tuple[str, Any, Device | None]]:
    """:func:`iter_devices` with each entry's document path, non-mappings included.

    For the readers that must say *where* something is — validation and the
    runtime registry's log lines: ``devices.consumers[1].children[0]``.
    """
    consumers = read_consumers(config)
    if isinstance(consumers, list):
        yield from _iter_children(consumers, None, "devices.consumers")


def _iter_children(
    devices: list[Any], parent: Device | None, path: str
) -> Iterator[tuple[str, Any, Device | None]]:
    for index, device in enumerate(devices):
        device_path = f"{path}[{index}]"
        yield device_path, device, parent
        if not isinstance(device, Mapping):
            continue
        children = device.get("children")
        if isinstance(children, list):
            yield from _iter_children(children, device, f"{device_path}.children")


def device_children(device: Device) -> list[Device]:
    """A device's direct children that are mappings."""
    children = device.get("children")
    if not isinstance(children, list):
        return []
    return [child for child in children if isinstance(child, Mapping)]


def peek_controllable_kind(value: Any) -> str | None:
    """The kind of one device, without reading the rest of it.

    ``kind`` is optional and defaults to ``generic``; a declared value that is
    not a string, or is blank, reads as ``None`` for the validator to report.
    """
    if not isinstance(value, Mapping):
        return None
    if "kind" not in value:
        return CONTROLLABLE_KIND_GENERIC
    kind = value.get("kind")
    if not isinstance(kind, str):
        return None
    return kind.strip() or None


def peek_controllable_id(value: Any) -> str | None:
    """The declared ``id`` of one device, without reading the rest of it."""
    if not isinstance(value, Mapping):
        return None
    controllable_id = value.get("id")
    if not isinstance(controllable_id, str):
        return None
    return controllable_id.strip() or None


def is_schedulable(device: Device) -> bool:
    """Whether Helman may plan and execute this device.

    Only when it says ``schedulable: true``; the inverter is not a device and
    always is.
    """
    return device.get("schedulable") is True


def own_meter(device: Device) -> str | None:
    """The device's own ``consumption.energy_entity_id``, stripped."""
    consumption = device.get("consumption")
    if not isinstance(consumption, Mapping):
        return None
    entity_id = consumption.get("energy_entity_id")
    if not isinstance(entity_id, str) or not entity_id.strip():
        return None
    return entity_id.strip()


def is_estimated(device: Device, parent: Device | None) -> bool:
    """Whether this device is a child without its own meter.

    Its energy and power are Helman's estimate of its share of its parent's
    meter, not a reading: the card marks it ``≈``.
    """
    return parent is not None and own_meter(device) is None


def device_energy_entity(device: Device, parent: Device | None) -> str | None:
    """The entity this device's energy is read from.

    Its own meter, else -- for a child without one -- the share-energy sensor
    Helman publishes for it. ``None`` for a meterless child without an id.
    """
    if not is_estimated(device, parent):
        return own_meter(device)
    device_id = peek_controllable_id(device)
    return share_energy_entity_id(device_id) if device_id is not None else None


def device_power_entity(device: Device, parent: Device | None) -> str | None:
    """The entity this device's power is read from.

    Its configured ``consumption.power_entity_id``, else -- for a child without
    its own meter -- the share-power sensor Helman publishes for it.
    """
    if not is_estimated(device, parent):
        consumption = device.get("consumption")
        power = consumption.get("power_entity_id") if isinstance(consumption, Mapping) else None
        return power.strip() if isinstance(power, str) and power.strip() else None
    device_id = peek_controllable_id(device)
    return share_power_entity_id(device_id) if device_id is not None else None


def ev_charger_power_entity_ids(config: Mapping[str, Any] | None) -> dict[str, str]:
    """``{controllable_id: power entity}`` for every EV charger with its own measured power.

    Its configured ``consumption.power_entity_id`` only: an estimated charger's
    share sensor is Helman's guess at a split, and cannot tell a charge
    starting from its parent's meter moving.
    """
    chargers: dict[str, str] = {}
    for device, parent in iter_devices(config):
        if peek_controllable_kind(device) != CONTROLLABLE_KIND_EV_CHARGER:
            continue
        controllable_id = peek_controllable_id(device)
        if controllable_id is None or is_estimated(device, parent):
            continue
        power = device_power_entity(device, parent)
        if power is not None:
            chargers[controllable_id] = power
    return chargers


def running_signal(device: Device) -> tuple[str, str] | None:
    """``(entity id, "switch" | "climate" | "cover")`` telling when this device runs.

    A meterless child's share of its parent's meter follows this entity. An EV
    charger's ``charge`` control is a switch, so it runs while that is on.
    ``None`` when the device names none of these controls.
    """
    controls = device.get("controls")
    if not isinstance(controls, Mapping):
        return None
    keys = ["switch", CONTROLLABLE_KIND_CLIMATE, "cover"]
    if peek_controllable_kind(device) == CONTROLLABLE_KIND_EV_CHARGER:
        keys.insert(1, "charge")
    for key in keys:
        control = controls.get(key)
        if not isinstance(control, Mapping):
            continue
        entity_id = control.get("entity_id")
        if isinstance(entity_id, str) and entity_id.strip():
            return entity_id.strip(), RUNNING_ACTIVITY_BY_CONTROL[key]
    return None


def mode_control_entity(device: Device) -> str | None:
    """The entity a house mode switches this device with, ``None`` when it cannot.

    Its :func:`running_signal` unless that is a cover. A schedulable device has
    none: its schedule decides when it runs.
    """
    signal = None if is_schedulable(device) else running_signal(device)
    if signal is None or signal[1] == "cover":
        return None
    domain = signal[0].partition(".")[0]
    return signal[0] if domain in (*SWITCH_CONTROL_DOMAINS, CONTROLLABLE_KIND_CLIMATE) else None


def device_off_in_modes(device: Device) -> list[str]:
    """The house modes this device is off in; it is on in the others. Empty: left alone."""
    modes = device.get("off_in_modes")
    return modes if isinstance(modes, list) else []


#: The running activity each running-signal control reports: ``switch`` and an
#: EV charger's ``charge`` are switches, ``climate`` is a climate entity, and
#: ``cover`` is a cover. The one definition —
#: :attr:`.spec.ControllableSpec.running_control` reads it too.
RUNNING_ACTIVITY_BY_CONTROL: dict[str, str] = {
    "switch": "switch",
    "charge": "switch",
    CONTROLLABLE_KIND_CLIMATE: CONTROLLABLE_KIND_CLIMATE,
    "cover": "cover",
}


#: What "running" means for each running signal: a switch or light is on, a
#: media player is in any state other than "off" / "unavailable" (spelling out
#: Home Assistant's closed MediaPlayerState set, with standby counting as on
#: by decision), and a climate entity is heating or cooling. Named once so a
#: shared meter's members are judged exactly as a lone appliance of the same
#: kind would be.
SWITCH_ACTIVE_STATES: tuple[str, ...] = (
    "on",
    "idle",
    "playing",
    "paused",
    "buffering",
    "standby",
)
#: The domains a ``controls.switch`` entity may use: a light's on/off state
#: means exactly what a switch's does, and a media player supports turn_on,
#: turn_off and toggle with any non-off state counting as on.
SWITCH_CONTROL_DOMAINS: tuple[str, ...] = (
    "switch",
    "light",
    "media_player",
    "fan",
)
CLIMATE_ACTIVE_STATES: tuple[str, ...] = ("heat", "cool")
COVER_ACTIVE_STATES: tuple[str, ...] = ("opening", "closing")


def running_active_states(activity: str) -> tuple[str, ...]:
    """The active states of a :func:`running_signal`'s activity.

    With :func:`is_active_state`, the one definition of "running" for a
    meterless child: the learning from its parent's meter and the live share
    power both ask it, so the two cannot disagree.
    """
    if activity == "switch":
        return SWITCH_ACTIVE_STATES
    if activity == CONTROLLABLE_KIND_CLIMATE:
        return CLIMATE_ACTIVE_STATES
    if activity == "cover":
        return COVER_ACTIVE_STATES
    return ()


def is_active_state(value: Any, active_states: Collection[str]) -> bool:
    """Whether a state value is one of ``active_states`` (lower-case)."""
    return isinstance(value, str) and value.strip().lower() in active_states


def is_switch_on(state: Any) -> bool:
    """Whether a switch control's state counts as on."""
    return is_active_state(state, SWITCH_ACTIVE_STATES)


def read_controllable_kinds_by_id(
    config: Mapping[str, Any] | None,
) -> dict[str, str]:
    """``device id -> kind`` for the inverter and every device naming both.

    The lookup an optimizer's ``target.controllable_id`` resolves against. It
    reads the raw document rather than a runtime registry on purpose: the
    validator must answer "does this id name something, and what kind is it"
    even for a device whose per-kind config is broken enough that no runtime
    object could be built from it — otherwise one bad appliance would be
    reported twice, once as itself and once as every optimizer aiming at it.

    The inverter, when configured, is indexed under
    :data:`CONTROLLABLE_ID_INVERTER`. First wins on a duplicate id; validation
    rejects duplicates separately.
    """
    kinds_by_id: dict[str, str] = {}
    if find_inverter_device(config):
        kinds_by_id[CONTROLLABLE_ID_INVERTER] = CONTROLLABLE_KIND_INVERTER
    for device, _parent in iter_devices(config):
        kind = peek_controllable_kind(device)
        controllable_id = peek_controllable_id(device)
        if kind is None or controllable_id is None:
            continue
        kinds_by_id.setdefault(controllable_id, kind)
    return kinds_by_id


def read_schedulable_ids(config: Mapping[str, Any] | None) -> set[str]:
    """The ids of every schedulable device — what an optimizer may target.

    The inverter, when configured, always is, under
    :data:`CONTROLLABLE_ID_INVERTER`.
    """
    schedulable_ids: set[str] = set()
    if find_inverter_device(config):
        schedulable_ids.add(CONTROLLABLE_ID_INVERTER)
    for device, _parent in iter_devices(config):
        if not is_schedulable(device):
            continue
        controllable_id = peek_controllable_id(device)
        if controllable_id is not None:
            schedulable_ids.add(controllable_id)
    return schedulable_ids


def _device_label(device: Device, fallback: str) -> str:
    """A device's configured name, falling back when it declares none."""
    name = device.get("name")
    return name.strip() if isinstance(name, str) and name.strip() else fallback


def read_schedulable_consumers(
    config: Mapping[str, Any] | None,
) -> list[dict[str, Any]]:
    """``[{id, label, energy_entity_id, deferrable}]`` — every schedulable consumer.

    The forecast's itemisation is keyed by device id, so this is keyed by id
    too, and a device that declares none is skipped: nothing can be scheduled
    against it. ``energy_entity_id`` is :func:`device_energy_entity`, and
    Every schedulable device is a carved leaf.
    """
    shared_ids = shared_member_ids(config)
    consumers: list[dict[str, Any]] = []
    seen: set[str] = set()
    for device, parent in iter_devices(config):
        if not is_schedulable(device):
            continue
        controllable_id = peek_controllable_id(device)
        if controllable_id is None or controllable_id in seen:
            continue
        if is_estimated(device, parent) and controllable_id not in shared_ids:
            continue
        seen.add(controllable_id)
        consumers.append(
            {
                "id": controllable_id,
                "label": _device_label(device, controllable_id),
                "energy_entity_id": device_energy_entity(device, parent),
                "deferrable": True,
            }
        )
    return consumers


def read_carved_meters(
    config: Mapping[str, Any] | None,
) -> list[dict[str, Any]]:
    """``[{energy_entity_id, label, ids}]`` — schedulable leaves carved from house load."""
    carved: list[dict[str, Any]] = []
    seen: set[str] = set()
    shared_ids = shared_member_ids(config)
    for device, parent in iter_devices(config):
        if not is_schedulable(device):
            continue
        device_id = peek_controllable_id(device)
        if is_estimated(device, parent) and device_id not in shared_ids:
            continue
        meter = device_energy_entity(device, parent)
        if meter is None or meter in seen:
            continue
        seen.add(meter)
        carved.append(
            {
                "energy_entity_id": meter,
                "label": _device_label(device, meter),
                "ids": [device_id] if device_id is not None else [],
            }
        )
    return carved


def read_shared_meters(
    config: Mapping[str, Any] | None,
) -> dict[str, dict[str, Any]]:
    """Every meter with meterless children, by its energy entity: who shares it and how.

    The one source of truth for "which devices split this meter". Per meter:

    * ``members``: the owner's meterless children, schedulable or passive — a
      passive child still runs and still draws from the meter — each
      ``(id, running-signal entity, "switch" | "climate" | "cover")``. A child
      without an id or a running signal is skipped (validation requires both).
    * ``metered_children``: the energy entities of the owner's children with
      their own meter, whose readings own energy subtracts before the split,
      and ``metered_children_power``, the power sensor of each, or ``None``.
    * ``power_entity_id`` and ``switch_entity_id``: the owner's power sensor
      and switch, or ``None``.
    * ``complete``: the owner's ``consumption.all_devices_known``. Nothing else
      draws from the meter, so all its power belongs to its children.
      Never without a power sensor: there is then no power to hand out, and
      the editor hides the setting.
    """
    shared: dict[str, dict[str, Any]] = {}
    for device, _parent in iter_devices(config):
        meter = own_meter(device)
        if meter is None or meter in shared:
            continue
        children = device_children(device)
        members = [
            (child_id, *signal)
            for child in children
            if own_meter(child) is None
            and (child_id := peek_controllable_id(child)) is not None
            and (signal := running_signal(child)) is not None
        ]
        if members:
            power = device_power_entity(device, None)
            metered = [child for child in children if own_meter(child) is not None]
            shared[meter] = {
                "members": members,
                "metered_children": [own_meter(child) for child in metered],
                "metered_children_power": [
                    device_power_entity(child, device) for child in metered
                ],
                "power_entity_id": power,
                "switch_entity_id": _switch_entity(device),
                "complete": power is not None
                and device["consumption"].get("all_devices_known") is True,
            }
    return shared


def shared_member_ids(config: Mapping[str, Any] | None) -> set[str]:
    """The ids of every meterless child :func:`read_shared_meters` splits a meter among.

    Exactly the children the coordinator publishes share sensors for, so the
    only ones whose :func:`device_energy_entity` names a published entity.
    """
    return {
        member[0]
        for shared in read_shared_meters(config).values()
        for member in shared["members"]
    }


def _switch_entity(device: Device) -> str | None:
    controls = device.get("controls")
    switch = controls.get("switch") if isinstance(controls, Mapping) else None
    entity_id = switch.get("entity_id") if isinstance(switch, Mapping) else None
    return entity_id.strip() if isinstance(entity_id, str) and entity_id.strip() else None


def find_inverter_device(config: Mapping[str, Any] | None) -> Mapping[str, Any]:
    """``energy_nodes.inverter``, or an empty mapping when absent or not one.

    The only reader of the inverter's location: its id and kind are implied by
    it, so the mapping holds just ``controls`` and ``profile``.
    """
    if not isinstance(config, Mapping):
        return {}
    energy_nodes = config.get("energy_nodes")
    if not isinstance(energy_nodes, Mapping):
        return {}
    inverter = energy_nodes.get("inverter")
    return inverter if isinstance(inverter, Mapping) else {}


def resolve_device_name(
    device: Device,
    *,
    friendly_name: Callable[[str], str | None],
    cleaner_regex: str | None = None,
) -> str:
    """The name every surface shows for a device.

    The ``name`` override, else the friendly name of ``power_entity_id``, else
    of ``energy_entity_id``, else of the control entity — a looked-up friendly
    name cleaned with ``cleaner_regex`` (``devices.name_cleaner_regex``, read
    by :func:`read_name_cleaner_regex`). The device id when none of them
    resolves. ``friendly_name`` maps an entity id to its friendly name or
    ``None``, so the caller decides where states come from.
    """
    name = device.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    for entity_id in device_source_entity_ids(device):
        friendly = friendly_name(entity_id)
        if friendly:
            cleaned = clean_name(friendly, cleaner_regex)
            if cleaned:
                return cleaned
    return peek_controllable_id(device) or ""


def device_source_entity_ids(device: Device) -> list[str]:
    """The entities a device is read through, in the order its name is looked up.

    ``power_entity_id``, ``energy_entity_id``, then each control entity, stripped,
    the unset ones left out.
    """
    consumption = device.get("consumption")
    consumption = consumption if isinstance(consumption, Mapping) else {}
    candidates = [
        consumption.get("power_entity_id"),
        consumption.get("energy_entity_id"),
        *_control_entity_ids(device),
    ]
    return [
        entity_id.strip()
        for entity_id in candidates
        if isinstance(entity_id, str) and entity_id.strip()
    ]


def resolve_device_icon(
    device: Device,
    *,
    entity_icon: Callable[[str], str | None],
) -> str | None:
    """The icon a device's row shows: the ``icon`` override, else its power sensor's.

    ``entity_icon`` maps an entity id to its ``icon`` state attribute or
    ``None``, as :func:`resolve_device_name`'s ``friendly_name`` does for names.
    """
    icon = device.get("icon")
    if isinstance(icon, str) and icon.strip():
        return icon
    consumption = device.get("consumption")
    power = consumption.get("power_entity_id") if isinstance(consumption, Mapping) else None
    if not isinstance(power, str) or not power.strip():
        return None
    return entity_icon(power.strip())


def _control_entity_ids(device: Device) -> list[Any]:
    controls = device.get("controls")
    if not isinstance(controls, Mapping):
        return []
    return [
        control.get("entity_id")
        for control in controls.values()
        if isinstance(control, Mapping)
    ]


def share_sensor_slug(device_id: str) -> str:
    """The object-id part of a meterless child's share sensor.

    Lower case, every run of anything but ``a-z0-9`` one underscore, so two ids
    differing only in punctuation or case slug alike -- which validation
    rejects, since they would publish into one entity.
    """
    return re.sub(r"[^a-z0-9]+", "_", device_id.lower()).strip("_")


def share_power_entity_id(device_id: str) -> str:
    """The Helman sensor publishing a meterless child's share of its parent's power."""
    return f"sensor.helman_share_power_{share_sensor_slug(device_id)}"


#: Every share-energy sensor's entity id starts with this.
SHARE_ENERGY_ENTITY_PREFIX = "sensor.helman_share_energy_"


def share_energy_entity_id(device_id: str) -> str:
    """The Helman sensor accumulating a meterless child's share power into energy."""
    return f"{SHARE_ENERGY_ENTITY_PREFIX}{share_sensor_slug(device_id)}"


def clean_name(name: str, pattern: str | None) -> str:
    """``name`` with ``devices.name_cleaner_regex`` removed; unchanged on a bad pattern."""
    if pattern:
        try:
            return re.sub(pattern, "", name).strip()
        except re.error:
            pass
    return name
