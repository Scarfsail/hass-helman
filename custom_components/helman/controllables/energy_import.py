"""Home Assistant Energy preferences as ``devices:`` entries.

Energy preferences are an import source only: the editor's device import runs
this. Nothing reads Energy at runtime.

Pure: the preferences come in as an argument, so the caller decides where they
come from and what to do with what could not be imported.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any

from .config import (
    CONTROLLABLE_ID_INVERTER,
    SHARE_ENERGY_ENTITY_PREFIX,
    device_children,
    is_schedulable,
    iter_devices,
    own_meter,
    peek_controllable_id,
)


@dataclass(frozen=True)
class EnergyImportConflict:
    """An Energy row nested where the devices tree cannot hold it.

    ``reason`` is ``schedulable`` when the row is nested under a schedulable
    device's meter (a schedulable device is a leaf), or ``power_required`` when
    the row has no ``stat_rate`` and its parent has meterless children (the
    live split needs every metered sibling's power). Never placed: moving the
    row to the top level would count its energy twice, since the parent's
    meter already includes it.
    """

    energy_entity_id: str
    device_id: str | None
    reason: str = "schedulable"


@dataclass(frozen=True)
class EnergyImport:
    devices: list[Any]
    conflicts: list[EnergyImportConflict]
    #: External statistics (``source:stat``): no entity, so no device.
    external_statistics: list[str]
    warnings: list[EnergyImportConflict] = field(default_factory=list)


def import_energy_preferences(
    devices: list[Any],
    preferences: Mapping[str, Any] | None,
    *,
    manual: bool = False,
    resolved_devices: list[Any] | None = None,
    is_helman_entity: Callable[[str], bool] = lambda _entity_id: False,
) -> EnergyImport:
    """``devices`` with every Energy ``device_consumption`` row imported.

    Each row becomes a passive device, except a row of Helman's own
    share-energy sensors, which are devices already: ``id`` from the ``stat_consumption``
    object id, ``energy_entity_id`` = ``stat_consumption``, ``power_entity_id``
    = ``stat_rate`` when there is one. ``included_in_stat`` becomes nesting
    under the device owning that meter.

    A row whose meter a device already owns is not duplicated: that device
    keeps its identity, flags and controls and only gains a missing
    ``power_entity_id``. Existing devices keep their place relative to one
    another; the one move made is a top-level existing device going, with its
    subtree, under a *newly imported* device Energy nests it in — otherwise the
    new meter and the one inside it would both count the same energy.
    Manual previews additionally move existing nested devices beneath existing
    passive parents. Existing schedulable overlaps are warnings and leave both
    devices untouched. ``devices`` itself is not modified.

    ``resolved_devices`` is ``devices`` with the hardware profiles applied:
    meters and power entities are read from it, so a profile-backed device
    matches its exported meter, while every change lands on ``devices``. A
    device carrying a ``profile`` is never written to. A row of one of
    Helman's own entities (``is_helman_entity``) is skipped like a
    share-energy sensor's, however it was renamed.
    """
    imported = deepcopy(list(devices))
    views: dict[int, Mapping[str, Any]] = {}
    if resolved_devices is not None:
        for (device, _), (resolved, _) in zip(
            iter_devices(_tree(imported)), iter_devices(_tree(resolved_devices))
        ):
            views[id(device)] = resolved

    def view(device: Mapping[str, Any]) -> Mapping[str, Any]:
        return views.get(id(device), device)

    owners: dict[str, dict[str, Any]] = {}
    taken_ids = {CONTROLLABLE_ID_INVERTER}
    for device, _parent in iter_devices(_tree(imported)):
        if (device_id := peek_controllable_id(device)) is not None:
            taken_ids.add(device_id)
        if (meter := own_meter(view(device))) is not None:
            owners.setdefault(meter, device)

    # Manual import exposes existing overlaps without changing either side.
    # Energy can reveal a schedulable ancestor through new intermediate rows.
    frozen: set[int] = set()
    overlap_blockers: dict[int, dict[str, Any]] = {}
    if manual:
        energy_parents = {
            _entity_id(row.get("stat_consumption")): _entity_id(
                row.get("included_in_stat")
            )
            for row in _device_consumption(preferences)
        }
        for meter, owner in owners.items():
            parent_meter = energy_parents.get(meter)
            seen: set[str] = set()
            while parent_meter is not None and parent_meter not in seen:
                seen.add(parent_meter)
                parent = owners.get(parent_meter)
                if parent is not None and is_schedulable(parent):
                    frozen.update((id(owner), id(parent)))
                    overlap_blockers[id(owner)] = parent
                    break
                parent_meter = energy_parents.get(parent_meter)

    top_level = list(imported)
    new_devices: list[tuple[dict[str, Any], str | None]] = []
    existing_nesting: list[tuple[dict[str, Any], str]] = []
    external: list[str] = []
    for row in _device_consumption(preferences):
        meter = _entity_id(row.get("stat_consumption"))
        if meter is None:
            continue
        if ":" in meter:
            external.append(meter)
            continue
        owner = owners.get(meter)
        if owner is None and (
            meter.startswith(SHARE_ENERGY_ENTITY_PREFIX) or is_helman_entity(meter)
        ):
            # Helman's own estimate of a meterless child, already a device.
            continue
        power = _entity_id(row.get("stat_rate"))
        if owner is not None:
            if (
                power is not None
                and id(owner) not in frozen
                and "profile" not in owner
                and not _power(view(owner))
            ):
                owner["consumption"] = {
                    **(owner.get("consumption") or {}),
                    "power_entity_id": power,
                }
            if (parent_meter := _entity_id(row.get("included_in_stat"))) is not None:
                existing_nesting.append((owner, parent_meter))
            continue
        consumption = {"energy_entity_id": meter}
        if power is not None:
            consumption["power_entity_id"] = power
        device = {
            "id": meter_device_id(meter, taken_ids),
            "consumption": consumption,
        }
        owners[meter] = device
        new_devices.append((device, _entity_id(row.get("included_in_stat"))))

    included_in = {id(device): parent for device, parent in new_devices}
    conflicts: list[EnergyImportConflict] = []
    placed: set[int] = set()
    for device, parent_meter in new_devices:
        blocked = _blocking_container(device, included_in, owners, view)
        if blocked is not None:
            blocker, reason = blocked
            conflicts.append(
                EnergyImportConflict(
                    energy_entity_id=device["consumption"]["energy_entity_id"],
                    device_id=peek_controllable_id(blocker),
                    reason=reason,
                )
            )
            continue
        parent = owners.get(parent_meter) if parent_meter is not None else None
        # A cycle in Energy's nesting (or a row nested in itself) has no
        # parent to go under; the row stays at the top level.
        if parent is not None and _nested_in(parent, device, included_in, owners):
            parent = None
        if parent is not None and parent.get("children") is None:
            parent["children"] = []
        children = parent.get("children") if parent is not None else None
        (children if isinstance(children, list) else imported).append(device)
        placed.add(id(device))

    warnings: list[EnergyImportConflict] = []
    for owner, parent_meter in existing_nesting:
        parent = owners.get(parent_meter)
        if manual and id(owner) in overlap_blockers:
            warnings.append(
                EnergyImportConflict(
                    own_meter(view(owner)),
                    peek_controllable_id(overlap_blockers[id(owner)]),
                )
            )
            continue
        if manual and id(owner) in frozen:
            continue
        if (
            parent is None
            or (
                manual
                and not any(
                    _in_subtree(parent, root)
                    for root in imported
                    if isinstance(root, Mapping)
                )
            )
            or (not manual and id(parent) not in placed)
            or (not manual and not any(owner is device for device in top_level))
            or any(child is owner for child in device_children(parent))
            or _in_subtree(parent, owner)
        ):
            continue
        if (
            manual
            # The row may just have filled the owner's power above.
            and not (_power(owner) or _power(view(owner)))
            and any(own_meter(view(child)) is None for child in device_children(parent))
        ):
            warnings.append(
                EnergyImportConflict(
                    own_meter(view(owner)),
                    peek_controllable_id(parent),
                    "power_required",
                )
            )
            continue
        if parent.get("children") is None:
            parent["children"] = []
        if not isinstance(parent["children"], list):
            continue
        _detach(imported, owner)
        parent["children"].append(owner)
    return EnergyImport(imported, conflicts, external, warnings)


def _detach(items: list[Any], device: Mapping[str, Any]) -> None:
    """Remove ``device`` from ``items`` and every nested children list."""
    items[:] = [item for item in items if item is not device]
    for item in items:
        if isinstance(item, dict) and isinstance(item.get("children"), list):
            _detach(item["children"], device)


def _in_subtree(device: Mapping[str, Any], root: Mapping[str, Any]) -> bool:
    """Whether ``device`` is ``root`` or sits anywhere beneath it."""
    return device is root or any(
        _in_subtree(device, child) for child in device_children(root)
    )


def _blocking_container(
    device: Mapping[str, Any],
    included_in: Mapping[int, str | None],
    owners: Mapping[str, Mapping[str, Any]],
    view: Callable[[Mapping[str, Any]], Mapping[str, Any]],
) -> tuple[Mapping[str, Any], str] | None:
    """The existing device that cannot take ``device``'s branch, and why.

    Follows Energy's nesting up through the imported rows to the first
    existing device, which is where the branch would be placed. It cannot take
    it when it is schedulable (a leaf), or when it has meterless children and
    the imported row directly beneath it has no power (the live split needs
    every metered sibling's). Every row in a refused branch is refused with it:
    the existing meter already counts all of them.
    """
    seen: set[int] = set()
    while (parent_meter := included_in.get(id(device))) is not None:
        parent = owners.get(parent_meter)
        if parent is None or id(parent) in seen:
            return None
        if is_schedulable(parent):
            return parent, "schedulable"
        if id(parent) not in included_in:
            if "power_entity_id" not in device["consumption"] and any(
                own_meter(view(child)) is None for child in device_children(parent)
            ):
                return parent, "power_required"
            return None
        seen.add(id(device))
        device = parent
    return None


def _nested_in(
    device: Mapping[str, Any],
    ancestor: Mapping[str, Any],
    included_in: Mapping[int, str | None],
    owners: Mapping[str, Mapping[str, Any]],
) -> bool:
    """Whether Energy's nesting leads from ``device`` up to ``ancestor``."""
    seen: set[int] = set()
    while device is not None and id(device) not in seen:
        if device is ancestor:
            return True
        seen.add(id(device))
        parent_meter = included_in.get(id(device))
        device = owners.get(parent_meter) if parent_meter is not None else None
    return False


def _tree(devices: list[Any]) -> dict[str, Any]:
    return {"devices": {"consumers": devices}}


def _power(device: Mapping[str, Any]) -> Any:
    consumption = device.get("consumption")
    return consumption.get("power_entity_id") if isinstance(consumption, Mapping) else None


def _device_consumption(preferences: Mapping[str, Any] | None) -> list[Mapping[str, Any]]:
    rows = preferences.get("device_consumption") if isinstance(preferences, Mapping) else None
    if not isinstance(rows, list):
        return []
    return [row for row in rows if isinstance(row, Mapping)]


def _entity_id(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def meter_device_id(meter: str, taken_ids: set[str]) -> str:
    """The id a device created for ``meter`` gets, and claims in ``taken_ids``.

    The meter's object id, or ``_2``, ``_3``... on a clash — generated once and
    never changed, so a later meter swap keeps schedules and targets.
    """
    base = meter.partition(".")[2] or meter
    candidate, suffix = base, 2
    while candidate in taken_ids:
        candidate, suffix = f"{base}_{suffix}", suffix + 1
    taken_ids.add(candidate)
    return candidate
