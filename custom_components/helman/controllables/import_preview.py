"""A draft-only Energy import, including the changes a user must review."""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Mapping
from typing import Any
from dataclasses import asdict
from .config import (
    iter_devices,
    peek_controllable_id,
    read_consumers,
    read_devices_section,
)
from .energy_import import import_energy_preferences
from ..config_validation import validate_config_document


def preview_energy_import(
    config: dict[str, Any],
    preferences: Mapping[str, Any] | None,
    *,
    resolve: Callable[[dict[str, Any]], dict[str, Any]] = lambda config: config,
    is_helman_entity: Callable[[str], bool] = lambda _entity_id: False,
) -> dict[str, Any]:
    """The import of ``preferences`` into the draft ``config``, for review.

    ``resolve`` applies the hardware profiles: meters are matched and the
    proposal validated as the config runs, while the proposed devices stay the
    unresolved draft's, so no profile-owned field is ever written.
    """
    resolved = resolve(config)
    result = import_energy_preferences(
        read_consumers(config) or [],
        preferences,
        manual=True,
        resolved_devices=read_consumers(resolved) or [],
        is_helman_entity=is_helman_entity,
    )
    proposed = {
        **config,
        "devices": {**read_devices_section(config), "consumers": result.devices},
    }
    # Imported devices always get an id, so an id-less one is an existing
    # half-edited device: it cannot be matched across the import, and the
    # import neither adds it nor changes it.
    before = {
        device_id: (d, peek_controllable_id(p) if p else None)
        for d, p in iter_devices(config)
        if (device_id := peek_controllable_id(d)) is not None
    }
    additions, power, moves = [], [], []
    for device, parent in iter_devices(proposed):
        device_id = peek_controllable_id(device)
        if device_id is None:
            continue
        parent_id = peek_controllable_id(parent) if parent else None
        consumption = device.get("consumption") or {}
        if device_id not in before:
            additions.append(
                {
                    "deviceId": device_id,
                    "parentId": parent_id,
                    "energyEntityId": consumption.get("energy_entity_id"),
                    "powerEntityId": consumption.get("power_entity_id"),
                }
            )
            continue
        previous, previous_parent = before[device_id]
        value = consumption.get("power_entity_id")
        if value and not (previous.get("consumption") or {}).get("power_entity_id"):
            power.append({"deviceId": device_id, "entityId": value})
        if previous_parent != parent_id:
            moves.append(
                {
                    "deviceId": device_id,
                    "fromParentId": previous_parent,
                    "parentId": parent_id,
                }
            )
    skipped = [asdict(conflict) for conflict in result.conflicts]
    skipped.extend(
        {
            "energy_entity_id": statistic,
            "reason": "external_statistic",
            "device_id": None,
        }
        for statistic in result.external_statistics
    )
    # Reasons are codes; the editor words them in the user's language.
    warnings = [asdict(conflict) for conflict in result.warnings]
    return {
        "devices": result.devices,
        "additions": additions,
        "powerEntities": power,
        "nestingChanges": moves,
        "skippedRows": skipped,
        "warnings": warnings,
        "validation": _new_errors_only(resolved, resolve(proposed)),
    }


def _new_errors_only(
    config: dict[str, Any], proposed: dict[str, Any]
) -> dict[str, Any]:
    """The proposed draft's validation, limited to errors the import adds.

    Applying is refused only for errors the import introduces; the draft's own
    errors are not the import's to fix, and Save still refuses them. Errors are
    compared by how often each code occurs, not by path: a move shifts index
    paths and can change which of two devices an error is reported on.
    """
    existing = Counter(issue.code for issue in validate_config_document(config).errors)
    report = validate_config_document(proposed).to_dict()
    added = Counter(issue["code"] for issue in report["errors"]) - existing
    errors = [issue for issue in report["errors"] if added[issue["code"]]]
    return {**report, "valid": not errors, "errors": errors}
