from __future__ import annotations
import hashlib
import json
import logging
from collections.abc import Mapping
from functools import partial
from typing import Any
from homeassistant.helpers import storage
from homeassistant.core import HomeAssistant
from .automation.migration import (
    DeviceLabels,
    EntitySuggestions,
    migrate_config_document,
    needs_migration,
)
from .recent_power_history import compact_recent_power_history
from .config_validation import validate_config_document
from .const import (
    CONFIG_DOCUMENT_VERSION,
    DOMAIN,
    FORECAST_SNAPSHOT_STORAGE_KEY,
    FORECAST_SNAPSHOT_STORAGE_VERSION,
    SCHEDULE_STORAGE_KEY,
    SCHEDULE_STORAGE_VERSION,
    SNOW_COVER_STORAGE_KEY,
    SNOW_COVER_STORAGE_VERSION,
    STORAGE_KEY,
    STORAGE_VERSION,
)

_LOGGER = logging.getLogger(__name__)

# Nightly training artifacts. Deliberately not folded into
# `helman.forecast_snapshot`: that store holds outputs and is rewritten every
# 15 minutes behind a hash guard, while these are written once a day and have a
# lifetime and a versioning story of their own.
TRAINING_ARTIFACTS_STORAGE_KEY = f"{DOMAIN}.training_artifacts"
TRAINING_ARTIFACTS_STORAGE_VERSION = 1

DEFAULT_CONFIG: dict[str, Any] = {
    "energy_nodes": {},
}


def config_revision(config: dict[str, Any]) -> str:
    """Stable revision for the exact stored document."""
    encoded = json.dumps(config, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha1(encoded).hexdigest()


class HelmanStorage:
    def __init__(self, hass: HomeAssistant) -> None:
        self._hass = hass
        self._store = storage.Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self._config: dict[str, Any] = {}
        self._snapshot_store = storage.Store(
            hass, FORECAST_SNAPSHOT_STORAGE_VERSION, FORECAST_SNAPSHOT_STORAGE_KEY
        )
        self._snapshot: dict[str, Any] | None = None
        self._solar_snapshot: dict[str, Any] | None = None
        self._schedule_store = storage.Store(
            hass, SCHEDULE_STORAGE_VERSION, SCHEDULE_STORAGE_KEY
        )
        self._schedule_document: dict[str, Any] | None = None

    async def async_load(self) -> None:
        stored = await self._store.async_load() or {}
        self._config = {**DEFAULT_CONFIG, **stored}
        # A fresh install has no document to upgrade, so it imports nothing
        # from Energy, backfills nothing and starts with an empty device list.
        await self._async_migrate_config(upgrade=bool(stored))
        snapshot_document = await self._snapshot_store.async_load()
        if isinstance(snapshot_document, dict) and "house" in snapshot_document:
            self._snapshot = snapshot_document.get("house")
            solar_snapshot = snapshot_document.get("solar")
            self._solar_snapshot = (
                solar_snapshot if isinstance(solar_snapshot, dict) else None
            )
        else:
            self._snapshot = (
                snapshot_document if isinstance(snapshot_document, dict) else None
            )
            self._solar_snapshot = None
        self._schedule_document = await self._schedule_store.async_load()

    async def _async_migrate_config(self, *, upgrade: bool) -> None:
        """Bring a stored config up to the current document version, once.

        Persists only when something actually changed, so a config already at
        the current version never rewrites the store on every start. Energy
        preferences and the registries are read only then: the upgrade to
        version 21 imports the former, the one to version 23 backfills devices
        from the entity registry, and the one to version 26 turns HA labels
        into device groups.
        """
        if not needs_migration(self._config):
            return
        preferences = await self._async_energy_preferences() if upgrade else None
        migrated, migrated_optimizer_ids = migrate_config_document(
            self._config,
            preferences,
            self._entity_suggestions() if upgrade else None,
            self._device_labels() if upgrade else None,
        )
        # Not every step reshapes optimizers any more, so only name them when
        # some were actually rewritten.
        if migrated_optimizer_ids:
            _LOGGER.info(
                "Migrated Helman config to version %s; optimizers moved to the "
                "target/params/conditions shape: %s",
                CONFIG_DOCUMENT_VERSION,
                ", ".join(migrated_optimizer_ids),
            )
        else:
            _LOGGER.info(
                "Migrated Helman config to version %s", CONFIG_DOCUMENT_VERSION
            )
        self._config = migrated
        await self._store.async_save(migrated)

    async def _async_energy_preferences(self) -> Mapping[str, Any] | None:
        # Imported here, not at module level: nothing else in Helman reads
        # Energy preferences, and only an upgrade needs them.
        from homeassistant.components.energy import data as energy_data

        manager = await energy_data.async_get_manager(self._hass)
        return manager.data

    def _entity_suggestions(self) -> EntitySuggestions:
        # Imported here for the same reason as the Energy preferences: only an
        # upgrade reads the registries.
        from .controllables.suggestions import suggest_entities

        return partial(suggest_entities, self._hass)

    def _device_labels(self) -> DeviceLabels:
        """``entity id -> label names`` from every entity on its HA device.

        What the card grouped devices by before version 26; read only by that
        upgrade, so the registries are imported here for the same reason.
        """
        from homeassistant.helpers import entity_registry as er
        from homeassistant.helpers import label_registry as lr

        ent_reg = er.async_get(self._hass)
        lbl_reg = lr.async_get(self._hass)
        entities_by_device: dict[str, list[Any]] = {}
        for entity in ent_reg.entities.values():
            if entity.device_id:
                entities_by_device.setdefault(entity.device_id, []).append(entity)

        def labels(entity_id: str) -> list[str]:
            ent_entry = ent_reg.async_get(entity_id)
            if not ent_entry or not ent_entry.device_id:
                return []
            label_ids: set[str] = set()
            for entity in entities_by_device.get(ent_entry.device_id, []):
                label_ids.update(entity.labels)
            return [
                label_entry.name
                for label_id in label_ids
                if (label_entry := lbl_reg.async_get_label(label_id))
            ]

        return labels

    @property
    def config(self) -> dict[str, Any]:
        """Unresolved; use ``active_config`` or ``resolve_vendor_config``."""
        return self._config

    @property
    def forecast_snapshot(self) -> dict[str, Any] | None:
        return self._snapshot

    @property
    def solar_forecast_snapshot(self) -> dict[str, Any] | None:
        return self._solar_snapshot

    @property
    def schedule_document(self) -> dict[str, Any] | None:
        return self._schedule_document

    async def async_save(
        self, new_config: dict[str, Any], *, validation_config: dict[str, Any] | None = None
    ) -> None:
        # Websocket saves validate the vendor-resolved form, while persistence
        # keeps the submitted profile references. Other callers validate raw.
        validation = validate_config_document(
            validation_config if validation_config is not None else new_config
        )
        if not validation.valid:
            raise ValueError("Cannot save invalid Helman config")
        canonical = compact_recent_power_history(new_config)
        self._config = canonical
        await self._store.async_save(canonical)

    async def async_save_snapshots(
        self,
        *,
        house_snapshot: dict[str, Any],
        solar_snapshot: dict[str, Any] | None,
    ) -> None:
        new_hash = self._snapshot_hash(house_snapshot, solar_snapshot)
        if new_hash == getattr(self, "_last_saved_hash", None):
            self._snapshot = house_snapshot
            self._solar_snapshot = solar_snapshot
            return
        self._snapshot = house_snapshot
        self._solar_snapshot = solar_snapshot
        self._last_saved_hash = new_hash
        await self._snapshot_store.async_save(
            {"house": house_snapshot, "solar": solar_snapshot}
        )

    @staticmethod
    def _snapshot_hash(
        house_snapshot: dict[str, Any] | None,
        solar_snapshot: dict[str, Any] | None,
    ) -> str:
        payload = json.dumps(
            {"house": house_snapshot, "solar": solar_snapshot},
            sort_keys=True,
            default=str,
        )
        return hashlib.sha1(payload.encode("utf-8")).hexdigest()

    async def async_save_schedule_document(
        self, schedule_document: dict[str, Any]
    ) -> None:
        self._schedule_document = schedule_document
        await self._schedule_store.async_save(schedule_document)


class TrainingArtifactsStore:
    """Persistence for what the nightly training batch produces.

    Persisted payload shape (v1)::

        {"version": 1,
         "house_consumption": {"data": {...}, "fingerprint": str,
                               "trained_at": str, "last_attempt_at": str,
                               "last_outcome": str,
                               "error_reason": str | None},
         "appliance_energy":  {"data": {appliance_id: kwh_per_hour},
                               "fingerprint": str, "trained_at": str,
                               "last_attempt_at": str, "last_outcome": str,
                               "error_reason": str | None,
                               "failed_appliances": {appliance_id: reason},
                               "shared_meter_weights": {member_id: kw | None},
                               "devices": {device_key: record}}}

    Every section is the same shape, so they share the read/write helpers below.
    No store version bump for ``appliance_energy``: a document written before it
    existed simply has no such key, and a missing section already means "nothing
    trained yet" to every reader.

    Nor for ``last_attempt_at`` and ``failed_appliances``, on the same argument:
    a section written before them simply lacks the key. ``trained_at`` is when
    the served ``data`` was produced; ``last_attempt_at`` is when training last
    ran at all, and moves on a failure while ``trained_at`` stays pinned.
    ``failed_appliances`` is written by a successful appliance run only and is
    dropped by a wholesale failure, which produced no per-appliance results.

    Nor for ``shared_meter_weights``, each shared meter member's learned power,
    which the live split shares a parent's own power by: a section without it
    splits evenly, as before it existed. Unlike ``failed_appliances`` it
    outlives a wholesale failure, like ``data``: a fit that could not run does
    not make the last weights wrong.

    Nor for ``devices``, each consumer device's usage record by the card's
    ``deviceKey`` (see ``training.device_stats``): a section without it has
    simply learned no records yet. It outlives a wholesale failure the same
    way.

    Solar bias keeps its own store: the bias service already owns its
    fingerprint, ``trained_at`` and ``last_outcome`` there, and a second copy
    would be two sources of truth that drift.
    """

    HOUSE_CONSUMPTION = "house_consumption"
    APPLIANCE_ENERGY = "appliance_energy"

    def __init__(self, hass: HomeAssistant) -> None:
        self._store = storage.Store(
            hass,
            TRAINING_ARTIFACTS_STORAGE_VERSION,
            TRAINING_ARTIFACTS_STORAGE_KEY,
        )
        self._document: dict[str, Any] = {}

    async def async_load(self) -> None:
        stored = await self._store.async_load()
        if (
            not isinstance(stored, dict)
            or stored.get("version") != TRAINING_ARTIFACTS_STORAGE_VERSION
        ):
            self._document = {}
            return
        self._document = stored

    @property
    def house_consumption(self) -> dict[str, Any] | None:
        return self._read_section(self.HOUSE_CONSUMPTION)

    @property
    def appliance_energy(self) -> dict[str, Any] | None:
        return self._read_section(self.APPLIANCE_ENERGY)

    async def async_record_house_consumption(
        self,
        *,
        data: dict[str, Any],
        fingerprint: str,
        trained_at: str,
        last_outcome: str,
    ) -> None:
        """Store a freshly fitted profile, replacing whatever was there."""
        await self._async_record(
            self.HOUSE_CONSUMPTION,
            data=data,
            fingerprint=fingerprint,
            trained_at=trained_at,
            last_outcome=last_outcome,
        )

    async def async_record_house_consumption_failure(
        self,
        *,
        last_outcome: str,
        error_reason: str | None,
        attempted_at: str,
    ) -> None:
        """Record a failed refit **without** dropping the previous profile."""
        await self._async_record_failure(
            self.HOUSE_CONSUMPTION,
            attempted_at=attempted_at,
            last_outcome=last_outcome,
            error_reason=error_reason,
        )

    async def async_record_appliance_energy(
        self,
        *,
        data: dict[str, float],
        fingerprint: str,
        trained_at: str,
        last_outcome: str,
        failed_appliances: dict[str, str],
        shared_meter_weights: dict[str, float | None],
        devices: dict[str, dict[str, Any]],
    ) -> None:
        """Store freshly resolved per-appliance when-active hourly energy.

        ``failed_appliances`` maps each appliance whose estimate could not be
        resolved to why; those fall back to their configured hourly energy.
        Another device that learned nothing is listed by its ``deviceKey``.
        ``shared_meter_weights`` is every shared meter member's learned kW,
        and ``devices`` every device's usage record.
        """
        await self._async_record(
            self.APPLIANCE_ENERGY,
            data=data,
            fingerprint=fingerprint,
            trained_at=trained_at,
            last_outcome=last_outcome,
            failed_appliances=failed_appliances,
            shared_meter_weights=shared_meter_weights,
            devices=devices,
        )

    async def async_record_appliance_energy_failure(
        self,
        *,
        last_outcome: str,
        error_reason: str | None,
        attempted_at: str,
    ) -> None:
        """Record a failed resolve, keeping the previous estimates, weights and records."""
        await self._async_record_failure(
            self.APPLIANCE_ENERGY,
            attempted_at=attempted_at,
            last_outcome=last_outcome,
            error_reason=error_reason,
            kept=("shared_meter_weights", "devices"),
        )

    def _read_section(self, name: str) -> dict[str, Any] | None:
        section = self._document.get(name)
        return section if isinstance(section, dict) else None

    async def _async_record(
        self,
        name: str,
        *,
        data: Any,
        fingerprint: str,
        trained_at: str,
        last_outcome: str,
        **extra: Any,
    ) -> None:
        await self._async_write_section(name, {
            "data": data,
            "fingerprint": fingerprint,
            "trained_at": trained_at,
            "last_attempt_at": trained_at,
            "last_outcome": last_outcome,
            "error_reason": None,
            **extra,
        })

    async def _async_record_failure(
        self,
        name: str,
        *,
        last_outcome: str,
        error_reason: str | None,
        attempted_at: str,
        kept: tuple[str, ...] = (),
    ) -> None:
        """Record a failure while preserving whatever was last trained.

        The same rule the bias service applies in ``profile_is_usable``:
        a fit that could not run does not make the last one wrong. This is what
        makes "older than 48 h, refit fails" keep serving with a banner instead
        of blanking the card.

        The failing run's own time goes into ``last_attempt_at``; ``trained_at``
        stays with the preserved ``data`` it describes. ``kept`` names a
        section's other trained results, preserved the same way.
        """
        previous = self._read_section(name) or {}
        await self._async_write_section(name, {
            **{
                key: previous.get(key)
                for key in ("data", "fingerprint", "trained_at", *kept)
            },
            "last_attempt_at": attempted_at,
            "last_outcome": last_outcome,
            "error_reason": error_reason,
        })

    async def _async_write_section(self, name: str, section: dict[str, Any]) -> None:
        self._document = {
            **self._document,
            "version": TRAINING_ARTIFACTS_STORAGE_VERSION,
            name: section,
        }
        await self._store.async_save(self._document)


class SolarBiasCorrectionStore:
    """Persistence for solar bias correction profiles.

    Persisted payload shape (v1/v2):
      {"version": 1|2, "profile": {...}, "metadata": {...}}
    """

    def __init__(self, hass: HomeAssistant) -> None:
        from .const import (
            SOLAR_BIAS_STORAGE_KEY,
            SOLAR_BIAS_STORAGE_VERSION,
            SOLAR_BIAS_SUPPORTED_STORE_VERSION,
        )

        self._store = storage.Store(
            hass,
            SOLAR_BIAS_STORAGE_VERSION,
            SOLAR_BIAS_STORAGE_KEY,
        )
        self._store._async_migrate_func = self._async_migrate_store
        self._profile: dict[str, Any] | None = None
        self._supported_versions = {1, SOLAR_BIAS_SUPPORTED_STORE_VERSION}

    async def _async_migrate_store(
        self,
        old_major_version: int,
        _old_minor_version: int,
        old_data: dict[str, Any],
    ) -> dict[str, Any]:
        if old_major_version == 1:
            return old_data

        raise NotImplementedError

    async def async_load(self) -> None:
        stored = await self._store.async_load()
        if not stored:
            self._profile = None
            return

        # Version gating: unsupported versions are treated as no profile
        version = stored.get("version")
        if version not in self._supported_versions:
            self._profile = None
            return

        self._profile = stored

    @property
    def profile(self) -> dict[str, Any] | None:
        return self._profile

    async def async_save(self, payload: dict[str, Any]) -> None:
        self._profile = payload
        await self._store.async_save(payload)


class SnowCoverStore:
    """Persistence for the snow cover state (#796).

    The recorder keeps no precipitation history, so the cover cannot be rebuilt
    after a restart: it lives here, rewritten on every forecast refresh. One
    document, the shape :meth:`SnowCoverState.to_dict` writes.
    """

    def __init__(self, hass: HomeAssistant) -> None:
        self._store = storage.Store(
            hass, SNOW_COVER_STORAGE_VERSION, SNOW_COVER_STORAGE_KEY
        )
        self._data: dict[str, Any] | None = None

    async def async_load(self) -> None:
        stored = await self._store.async_load()
        self._data = stored if isinstance(stored, dict) else None

    @property
    def data(self) -> dict[str, Any] | None:
        return self._data

    async def async_save(self, payload: dict[str, Any]) -> None:
        self._data = payload
        await self._store.async_save(payload)
