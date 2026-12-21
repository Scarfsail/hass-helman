"""One-way migration of the stored config document, on load.

Pure ``dict -> dict``: no Home Assistant and no storage. The oldest document
it upgrades is ``MINIMUM_CONFIG_DOCUMENT_VERSION``; ``storage`` refuses an
older one before it gets here.

Runs on **load only**. The save path rejects an old shape instead of rewriting
it (see ``validate_config_document``): hand-editing is a save-path concern, and
silently rewriting a user's YAML under them is worse than refusing it.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from copy import deepcopy
from typing import Any

from ..const import CONFIG_DOCUMENT_VERSION, MINIMUM_CONFIG_DOCUMENT_VERSION

#: ``version -> step`` taking a document from ``version`` to ``version + 1``.
#: The next schema change bumps ``CONFIG_DOCUMENT_VERSION`` and adds its step
#: here. Each step must read exactly the shape its predecessor wrote.
MIGRATIONS: dict[int, Callable[[dict[str, Any]], dict[str, Any]]] = {}


def _drop_device_labels(document: dict[str, Any]) -> dict[str, Any]:
    """v32 -> v33: the two label texts fed only the retired entity suggestions.

    A missing or malformed ``devices`` passes through; validation reports it.
    """
    devices = document.get("devices")
    if isinstance(devices, dict):
        devices.pop("power_sensor_label", None)
        devices.pop("power_switch_label", None)
    return document


MIGRATIONS[32] = _drop_device_labels

#: The colours v33 gave the house modes by their place in the list.
_V33_HOUSE_MODE_COLORS = ("#f97316", "#3b82f6", "#14b8a6", "#ec4899", "#84cc16", "#b91c1c")


def _move_house_modes(document: dict[str, Any]) -> dict[str, Any]:
    """v33 -> v34: the house modes live on the House node and carry their look.

    Every mode had its own forecast and a colour by its place in the list. An
    absent list stays absent: it still means Vacation alone.
    """
    house_consumption = (document.get("data_and_learning") or {}).get("house_consumption") or {}
    modes = house_consumption.pop("modes", None)
    if modes is None:
        return document
    energy_nodes = document["energy_nodes"] = document.get("energy_nodes") or {}
    house = energy_nodes["house"] = energy_nodes.get("house") or {}
    house["modes"] = [
        {
            **mode,
            "color": _V33_HOUSE_MODE_COLORS[index % len(_V33_HOUSE_MODE_COLORS)],
            "own_forecast": True,
        }
        for index, mode in enumerate(modes)
    ]
    return document


MIGRATIONS[33] = _move_house_modes


def document_version(document: Mapping[str, Any]) -> int:
    """Absent or unreadable ``config_version`` means version 1, pre-unification."""
    version = document.get("config_version")
    return version if isinstance(version, int) and not isinstance(version, bool) else 1


def is_supported(document: Mapping[str, Any]) -> bool:
    """Whether the load path can bring ``document`` to the current version."""
    return document_version(document) >= MINIMUM_CONFIG_DOCUMENT_VERSION


def needs_migration(document: Mapping[str, Any]) -> bool:
    return document_version(document) < CONFIG_DOCUMENT_VERSION


def migrate_config_document(document: Mapping[str, Any]) -> dict[str, Any]:
    """Run every step from ``document``'s version up to the current one.

    ``document`` must be supported (:func:`is_supported`); it is not mutated.
    """
    migrated = deepcopy(dict(document))
    version = document_version(document)
    while version < CONFIG_DOCUMENT_VERSION:
        migrated = MIGRATIONS[version](migrated)
        version += 1
    migrated["config_version"] = CONFIG_DOCUMENT_VERSION
    return migrated
