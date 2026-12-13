"""Helman's device tree as the Energy dashboard's individual devices.

The reverse of :mod:`.energy_import`: Helman's ``devices`` tree overwrites
Energy's ``device_consumption``, and nothing else in Energy's preferences.
Every device becomes one row, in tree order, named as the card names it; a
meterless child exports through the share sensors Helman publishes for it,
nested under its parent's meter.

:func:`build_energy_device_rows` and :func:`diff_energy_rows` are pure;
:func:`async_preview_energy_export` and :func:`async_export_to_energy` read
Energy and the saved config and are what the websocket commands and the
auto-sync after a Save run.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import partial
from typing import TYPE_CHECKING, Any

from homeassistant.helpers import entity_registry as er

from ..const import DOMAIN, ENERGY_DASHBOARD_SYNC_DEFAULT
from ..storage import config_revision
from .config import (
    device_power_entity,
    entity_friendly_name,
    is_estimated,
    iter_devices,
    own_meter,
    peek_controllable_id,
    read_devices_section,
    read_name_cleaner_regex,
    resolve_device_name,
    share_energy_entity_id,
    share_power_entity_id,
    shared_member_ids,
)

if TYPE_CHECKING:
    from homeassistant.core import HomeAssistant

    from ..storage import HelmanStorage

#: ``(kind, device id) -> entity id`` of a meterless child's share sensor,
#: ``kind`` being ``"energy"`` or ``"power"``.
ShareEntity = Callable[[str, str], str]

#: The setting that exports after every successful Save; absent means off.
ENERGY_DASHBOARD_SYNC_KEY = "energy_dashboard_sync"


def generated_share_entity(kind: str, device_id: str) -> str:
    """A share sensor's generated entity id, for one not (yet) in the registry."""
    if kind == "energy":
        return share_energy_entity_id(device_id)
    return share_power_entity_id(device_id)


def read_energy_dashboard_sync(config: Mapping[str, Any] | None) -> bool:
    """``devices.energy_dashboard_sync``: whether a Save exports to Energy."""
    value = read_devices_section(config).get(ENERGY_DASHBOARD_SYNC_KEY)
    return value if isinstance(value, bool) else ENERGY_DASHBOARD_SYNC_DEFAULT


@dataclass(frozen=True)
class EnergyExport:
    #: Energy's ``device_consumption`` rows, in tree order.
    rows: list[dict[str, str]]
    #: ``{deviceId, name, reason}`` of each device left out.
    skipped: list[dict[str, Any]]


def build_energy_device_rows(
    config: Mapping[str, Any],
    friendly_name: Callable[[str], str | None],
    share_entity: ShareEntity = generated_share_entity,
) -> EnergyExport:
    """Every device of the vendor-resolved ``config`` as an Energy row.

    ``stat_consumption`` is the device's own meter, or for a meterless child
    Helman splits a meter for, its share-energy sensor; ``stat_rate`` its
    power entity or share-power sensor, left out when it has none;
    ``included_in_stat`` the parent's row. A device with no energy entity is
    skipped, reason ``no_energy_entity``. The inverter is not a consumer, so
    it is never visited.
    """
    shared = shared_member_ids(config)
    cleaner_regex = read_name_cleaner_regex(config)
    exported: dict[int, str] = {}
    rows: list[dict[str, str]] = []
    skipped: list[dict[str, Any]] = []
    for device, parent in iter_devices(config):
        device_id = peek_controllable_id(device)
        name = resolve_device_name(
            device, friendly_name=friendly_name, cleaner_regex=cleaner_regex
        )
        if not is_estimated(device, parent):
            energy = own_meter(device)
            power = device_power_entity(device, parent)
        elif device_id in shared:
            energy = share_entity("energy", device_id)
            power = share_entity("power", device_id)
        else:
            energy = power = None
        if energy is None:
            skipped.append(
                {"deviceId": device_id, "name": name, "reason": "no_energy_entity"}
            )
            continue
        row = {"stat_consumption": energy}
        if power is not None:
            row["stat_rate"] = power
        if name:
            row["name"] = name
        if parent is not None and (parent_meter := exported.get(id(parent))):
            row["included_in_stat"] = parent_meter
        exported[id(device)] = energy
        rows.append(row)
    return EnergyExport(rows, skipped)


def diff_energy_rows(current: list[Any], rows: list[dict[str, str]]) -> dict[str, Any]:
    """What writing ``rows`` over Energy's ``current`` rows changes.

    Rows match by ``stat_consumption``; an Energy row matching none, or
    repeating a meter an earlier row already matched, is ``removed``.
    ``changed`` carries ``before`` and ``after`` of a matched row that
    differs. ``order_changed`` is whether the matched rows come in another
    order. Whether to write at all is ``current == rows``: tree order is
    authoritative.
    """
    proposed = {row["stat_consumption"] for row in rows}
    matched: dict[str, Mapping[str, Any]] = {}
    removed: list[Any] = []
    for row in current:
        meter = row.get("stat_consumption") if isinstance(row, Mapping) else None
        if isinstance(meter, str) and meter in proposed and meter not in matched:
            matched[meter] = row
        else:
            removed.append(row)
    added, changed, unchanged = [], [], []
    for row in rows:
        before = matched.get(row["stat_consumption"])
        if before is None:
            added.append(row)
        elif dict(before) == row:
            unchanged.append(row)
        else:
            changed.append({"before": dict(before), "after": row})
    common_order = [row["stat_consumption"] for row in rows if row["stat_consumption"] in matched]
    return {
        "added": added,
        "removed": removed,
        "changed": changed,
        "unchanged": unchanged,
        "order_changed": list(matched) != common_order,
    }


def export_fingerprint(current: list[Any], rows: list[dict[str, str]]) -> str:
    """One hash over Energy's rows and the proposed ones: a preview's identity."""
    return config_revision({"current": current, "rows": rows})


@dataclass(frozen=True)
class EnergyExportResult:
    #: ``written``, ``unchanged``, ``stale`` (the fingerprint no longer
    #: matches), ``superseded`` (a later Save replaced the config) or
    #: ``held_back`` (a hardware profile did not fully resolve).
    outcome: str
    detail: str | None = None


@dataclass(frozen=True)
class _Proposal:
    current: list[Any]
    export: EnergyExport
    issues: list[Any]

    @property
    def fingerprint(self) -> str:
        return export_fingerprint(self.current, self.export.rows)


def _propose(hass: HomeAssistant, manager: Any, config: Mapping[str, Any]) -> _Proposal:
    """Energy's rows and the ones ``config`` exports, resolved once. Never awaits."""
    from ..vendors import resolve_vendor_config

    resolved, issues = resolve_vendor_config(hass, config)
    export = build_energy_device_rows(
        resolved, partial(entity_friendly_name, hass), _registered_share_entity(hass)
    )
    data = manager.data
    current = data.get("device_consumption") if isinstance(data, Mapping) else None
    return _Proposal(list(current or []), export, issues)


def _registered_share_entity(hass: HomeAssistant) -> ShareEntity:
    """Share sensors by their registered entity id, so a renamed one exports as renamed."""
    from ..sensor import HelmanShareEnergySensor, HelmanSharePowerSensor

    entries = hass.config_entries.async_entries(DOMAIN)
    registry = er.async_get(hass)

    def share_entity(kind: str, device_id: str) -> str:
        if entries:
            sensor = HelmanShareEnergySensor if kind == "energy" else HelmanSharePowerSensor
            unique_id = sensor.unique_id_for(entries[0], device_id)
            if entity_id := registry.async_get_entity_id("sensor", DOMAIN, unique_id):
                return entity_id
        return generated_share_entity(kind, device_id)

    return share_entity


async def _async_manager(hass: HomeAssistant) -> Any:
    from homeassistant.components.energy import data as energy_data

    return await energy_data.async_get_manager(hass)


async def async_preview_energy_export(
    hass: HomeAssistant, storage: HelmanStorage
) -> dict[str, Any]:
    """What exporting the saved config would change in Energy, and its fingerprint."""
    manager = await _async_manager(hass)
    proposal = _propose(hass, manager, storage.config)
    diff = diff_energy_rows(proposal.current, proposal.export.rows)
    return {
        "rows": proposal.export.rows,
        "added": diff["added"],
        "removed": diff["removed"],
        "changed": diff["changed"],
        "unchanged": diff["unchanged"],
        "orderChanged": diff["order_changed"],
        "skipped": proposal.export.skipped,
        "fingerprint": proposal.fingerprint,
    }


async def async_export_to_energy(
    hass: HomeAssistant,
    storage: HelmanStorage,
    *,
    fingerprint: str | None = None,
    revision: str | None = None,
    skip_on_resolution_issues: bool = False,
) -> EnergyExportResult:
    """Overwrite Energy's ``device_consumption`` with the saved config's devices.

    The saved config is read once the Energy manager is acquired, and from
    there to the write nothing awaits, so what is compared is what is written.
    ``fingerprint`` (a manual Apply) must match the preview's; ``revision``
    (an auto-sync) must still be the stored one. ``skip_on_resolution_issues``
    writes nothing while a consumer device's hardware profile does not fully
    resolve, so an integration outage cannot delete Energy rows; issues
    elsewhere (the inverter's) do not touch the rows. Writes only on a
    difference.
    """
    manager = await _async_manager(hass)
    config = storage.config
    if revision is not None and config_revision(config) != revision:
        return EnergyExportResult("superseded")
    proposal = _propose(hass, manager, config)
    if fingerprint is not None and proposal.fingerprint != fingerprint:
        return EnergyExportResult("stale")
    consumer_issues = [
        issue for issue in proposal.issues if issue.path.startswith("devices.consumers")
    ]
    if skip_on_resolution_issues and consumer_issues:
        return EnergyExportResult(
            "held_back", "; ".join(issue.message for issue in consumer_issues)
        )
    if proposal.current == proposal.export.rows:
        return EnergyExportResult("unchanged")
    await manager.async_update({"device_consumption": proposal.export.rows})
    return EnergyExportResult("written")
