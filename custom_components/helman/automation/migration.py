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
