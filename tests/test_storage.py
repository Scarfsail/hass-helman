from __future__ import annotations

import asyncio
from copy import deepcopy
import pytest

#: Every repair issue raised, as ``(domain, issue_id, kwargs)``.
issues: list[tuple[str, str, dict]] = []


@pytest.fixture(autouse=True)
def _issue_registry(monkeypatch):
    from homeassistant.helpers import issue_registry

    issues.clear()
    monkeypatch.setattr(
        issue_registry,
        "async_create_issue",
        lambda hass, domain, issue_id, **kwargs: issues.append((domain, issue_id, kwargs)),
    )


from custom_components.helman.const import (
    CONFIG_BRIDGE_RELEASE,
    CONFIG_DOCUMENT_VERSION,
    FORECAST_SNAPSHOT_STORAGE_KEY,
    MINIMUM_CONFIG_DOCUMENT_VERSION,
    STORAGE_KEY,
)
from custom_components.helman import storage as helman_storage
from custom_components.helman.storage import HelmanStorage
from custom_components.helman.recent_power_history import read_recent_power_history


class _FakeStore:
    def __init__(self, document: dict | None = None) -> None:
        self.document = document
        self.saved: list[dict] = []

    async def async_save(self, payload: dict) -> None:
        self.saved.append(payload)
        self.document = payload

    async def async_load(self) -> dict | None:
        return self.document


def test_save_snapshots_skips_when_unchanged(monkeypatch) -> None:
    snapshot_store = _FakeStore()
    monkeypatch.setattr(
        helman_storage.storage,
        "Store",
        lambda hass, version, key: (
            snapshot_store if key == FORECAST_SNAPSHOT_STORAGE_KEY else _FakeStore()
        ),
    )
    storage = HelmanStorage(object())

    payload = {"a": 1}
    asyncio.run(storage.async_save_snapshots(house_snapshot=payload, solar_snapshot=None))
    asyncio.run(storage.async_save_snapshots(house_snapshot=payload, solar_snapshot=None))
    assert len(snapshot_store.saved) == 1


@pytest.fixture
def config_store(monkeypatch) -> _FakeStore:
    """The config ``Store`` a ``HelmanStorage`` built in the test reads and writes."""
    store = _FakeStore()
    monkeypatch.setattr(
        helman_storage.storage,
        "Store",
        lambda hass, version, key: store if key == STORAGE_KEY else _FakeStore(),
    )
    return store


def _load(
    config_store: _FakeStore, document: dict | None, *, loads: bool = True
) -> HelmanStorage:
    config_store.document = document
    storage = HelmanStorage(object())
    assert asyncio.run(storage.async_load()) is loads
    return storage


def test_a_partial_recent_power_history_resolves_omitted_defaults_without_storing_them(
    config_store: _FakeStore,
) -> None:
    # Regression (PR #302 review): readers must agree on omitted values without
    # materializing defaults in the revision-bearing stored document.
    stored = {"recent_power_history": {"samples": 90}}
    storage = _load(
        config_store,
        {"config_version": CONFIG_DOCUMENT_VERSION, "data_and_learning": stored},
    )

    assert storage.config["data_and_learning"] == stored
    assert read_recent_power_history(storage.config) == {
        "samples": 90,
        "sampling_interval_seconds": 5,
    }


def test_a_fresh_install_starts_on_the_defaults_and_writes_nothing(
    config_store: _FakeStore,
) -> None:
    storage = _load(config_store, None)

    assert storage.config == {"energy_nodes": {}, "config_version": CONFIG_DOCUMENT_VERSION}
    assert config_store.saved == []
    assert issues == []


def test_a_current_document_loads_without_writing_the_store(
    config_store: _FakeStore,
) -> None:
    document = {"config_version": CONFIG_DOCUMENT_VERSION, "devices": {"consumers": []}}

    storage = _load(config_store, document)

    assert storage.config == {"energy_nodes": {}, **document}
    assert config_store.saved == []
    assert issues == []


@pytest.mark.parametrize(
    ("document", "version"),
    [
        (
            {"config_version": MINIMUM_CONFIG_DOCUMENT_VERSION - 1, "devices": {"consumers": []}},
            MINIMUM_CONFIG_DOCUMENT_VERSION - 1,
        ),
        # A persisted empty document is not a fresh install: it has no version.
        ({}, 1),
    ],
)
def test_an_older_document_is_refused_with_a_repair_issue_and_left_unchanged(
    config_store: _FakeStore, document: dict, version: int
) -> None:
    stored = deepcopy(document)

    _load(config_store, stored, loads=False)

    assert stored == document
    assert config_store.saved == []
    assert [(domain, issue_id) for domain, issue_id, _ in issues] == [
        ("helman", "config_version_unsupported")
    ]
    placeholders = issues[0][2]["translation_placeholders"]
    assert placeholders == {
        "version": str(version),
        "minimum": str(MINIMUM_CONFIG_DOCUMENT_VERSION),
        "bridge_release": CONFIG_BRIDGE_RELEASE,
    }


def test_a_save_stamps_the_current_version(config_store: _FakeStore) -> None:
    storage = _load(config_store, None)

    asyncio.run(storage.async_save({"energy_nodes": {}}))

    assert config_store.saved[-1]["config_version"] == CONFIG_DOCUMENT_VERSION
