from __future__ import annotations

import unittest
from datetime import timezone
from types import SimpleNamespace
from unittest.mock import patch

from homeassistant.components.recorder import history

from _fakes import FakeHass as SharedFakeHass

from custom_components import helman as helman_init
from custom_components.helman import recorder_statistics_span as span_mod
from custom_components.helman.const import DATA_CHANGED_KIND_CONFIG, EVENT_DATA_CHANGED
from custom_components.helman.storage import config_revision


class _FakeStorage:
    load_calls = 0
    #: Stands for a stored config too old to load.
    refuses = False

    def __init__(self, _hass) -> None:
        self.loaded = False
        self.config = {}

    async def async_load(self) -> bool:
        self.loaded = True
        type(self).load_calls += 1
        return not type(self).refuses


class _FakeCoordinator:
    fail_setup = False
    unload_calls = 0

    def __init__(self, _hass, storage, entry) -> None:
        self.storage = storage
        self.entry = entry
        self.house_mode_devices = SimpleNamespace(async_stop_for_reload=lambda: True)

    async def async_setup(self) -> None:
        if type(self).fail_setup:
            raise RuntimeError("coordinator setup failed")

    async def async_unload(self) -> None:
        type(self).unload_calls += 1


class FakeConfigEntry:
    def __init__(self, entry_id: str = "entry-1") -> None:
        self.entry_id = entry_id


class FakeConfigEntries:
    def __init__(self) -> None:
        self.forward_calls: list[tuple[str, tuple[str, ...]]] = []
        self.unload_calls: list[tuple[str, tuple[str, ...]]] = []

    async def async_forward_entry_setups(self, entry, platforms) -> None:
        self.forward_calls.append((entry.entry_id, tuple(platforms)))

    async def async_unload_platforms(self, entry, platforms) -> bool:
        self.unload_calls.append((entry.entry_id, tuple(platforms)))
        return True


class FakeHass(SharedFakeHass):
    def __init__(self) -> None:
        super().__init__()
        self.config_entries = FakeConfigEntries()
        self.is_running = False


class InitRecoveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.helman_init = helman_init
        self.panel_mod = SimpleNamespace(register_calls=0)
        self.websockets_mod = SimpleNamespace(register_calls=0)
        self.group_services_mod = SimpleNamespace(register_calls=0, schema_updates=0)
        self.storage_mod = SimpleNamespace(HelmanStorage=_FakeStorage)
        self.coordinator_mod = SimpleNamespace(HelmanCoordinator=_FakeCoordinator)
        _FakeStorage.load_calls = 0
        _FakeStorage.refuses = False
        _FakeCoordinator.fail_setup = False
        _FakeCoordinator.unload_calls = 0

        async def register_panel(_hass):
            self.panel_mod.register_calls += 1

        def register_websockets(_hass):
            self.websockets_mod.register_calls += 1

        async def register_services(_hass):
            self.group_services_mod.register_calls += 1

        def update_schemas(_hass):
            self.group_services_mod.schema_updates += 1

        async def nothing(_hass):
            return None

        self.stale_device_cleanups: list = []

        replacements = {
            "HelmanStorage": _FakeStorage,
            "HelmanCoordinator": _FakeCoordinator,
            "async_register_panel": register_panel,
            "async_register_websocket_commands": register_websockets,
            "async_register_group_services": register_services,
            "async_update_group_service_schemas": update_schemas,
            "async_register_frontend": nothing,
            "async_unregister_frontend": nothing,
            "remove_stale_devices": lambda hass, entry: self.stale_device_cleanups.append(
                entry.entry_id
            ),
        }
        for name, replacement in replacements.items():
            self.enterContext(patch.object(self.helman_init, name, replacement))

    async def test_async_setup_initializes_storage_and_panel(self) -> None:
        hass = FakeHass()

        result = await self.helman_init.async_setup(hass, {})

        self.assertTrue(result)
        self.assertIn("helman", hass.data)
        self.assertIn("storage", hass.data["helman"])
        self.assertEqual(self.storage_mod.HelmanStorage.load_calls, 1)
        self.assertEqual(self.panel_mod.register_calls, 1)
        self.assertEqual(self.websockets_mod.register_calls, 1)
        self.assertEqual(self.group_services_mod.register_calls, 1)

    async def test_async_setup_fails_when_the_stored_config_is_refused(self) -> None:
        hass = FakeHass()
        _FakeStorage.refuses = True

        result = await self.helman_init.async_setup(hass, {})

        self.assertFalse(result)
        self.assertNotIn("storage", hass.data["helman"])
        self.assertEqual(self.panel_mod.register_calls, 0)

    async def test_an_entry_older_than_version_3_is_a_migration_error(self) -> None:
        for version in (1, 2):
            with self.subTest(version=version), self.assertLogs(
                "custom_components.helman", "ERROR"
            ):
                self.assertFalse(
                    await self.helman_init.async_migrate_entry(
                        FakeHass(), SimpleNamespace(version=version)
                    )
                )

        self.assertTrue(
            await self.helman_init.async_migrate_entry(
                FakeHass(), SimpleNamespace(version=3)
            )
        )

    async def test_runtime_entry_setup_announces_config_once(self) -> None:
        hass = FakeHass()
        hass.is_running = True

        await self.helman_init.async_setup_entry(hass, FakeConfigEntry())

        self.assertEqual(
            [data for event, data in hass.bus.fired if event == EVENT_DATA_CHANGED],
            [{"kind": DATA_CHANGED_KIND_CONFIG, "revision": config_revision({})}],
        )
        # Once the platforms have put every entity on its device.
        self.assertEqual(self.stale_device_cleanups, ["entry-1"])

    async def test_setup_entry_failure_keeps_storage_available_for_recovery(self) -> None:
        hass = FakeHass()
        await self.helman_init.async_setup(hass, {})
        self.coordinator_mod.HelmanCoordinator.fail_setup = True

        entry = FakeConfigEntry()
        with self.assertRaisesRegex(RuntimeError, "coordinator setup failed"):
            await self.helman_init.async_setup_entry(hass, entry)

        self.assertIn("storage", hass.data["helman"])
        self.assertFalse(hasattr(entry, "runtime_data"))
        self.assertNotIn("entry-1", hass.data["helman"])

    async def test_platform_setup_failure_unloads_the_coordinator(self) -> None:
        hass = FakeHass()
        await self.helman_init.async_setup(hass, {})

        async def fail(entry, platforms):
            raise RuntimeError("platform setup failed")

        hass.config_entries.async_forward_entry_setups = fail
        entry = FakeConfigEntry()
        with self.assertRaisesRegex(RuntimeError, "platform setup failed"):
            await self.helman_init.async_setup_entry(hass, entry)

        self.assertFalse(hasattr(entry, "runtime_data"))
        self.assertEqual(self.coordinator_mod.HelmanCoordinator.unload_calls, 1)
        self.assertEqual(self.stale_device_cleanups, [])

    async def test_async_unload_entry_keeps_storage_after_runtime_unload(self) -> None:
        hass = FakeHass()
        await self.helman_init.async_setup(hass, {})
        entry = FakeConfigEntry()
        await self.helman_init.async_setup_entry(hass, entry)
        self.assertEqual(self.group_services_mod.schema_updates, 1)
        self.assertIs(entry.runtime_data.entry, entry)

        result = await self.helman_init.async_unload_entry(hass, entry)

        self.assertTrue(result)
        self.assertIn("storage", hass.data["helman"])
        self.assertNotIn("entry-1", hass.data["helman"])
        self.assertEqual(self.coordinator_mod.HelmanCoordinator.unload_calls, 1)

    async def test_async_unload_entry_drops_the_recorder_probe_cache(self) -> None:
        """A reload starts asking the recorder again rather than inheriting answers.

        Where each entity's raw history begins is cached for hours, which is
        what keeps the probe off every request -- and exactly why it must not
        survive the entry that filled it: a reload is how a changed
        configuration takes effect, and the entities being asked about may not
        be the same ones any more.
        """
        hass = FakeHass()
        await self.helman_init.async_setup(hass, {})
        entry = FakeConfigEntry()
        await self.helman_init.async_setup_entry(hass, entry)
        probes = []

        async def _executor(func, *args):
            return func(*args)

        def _oldest_state(_hass, _start, _end, entity_id, *args, **kwargs):
            probes.append(entity_id)
            return {}

        async def _ask():
            await span_mod.query_oldest_state_date(hass, "sensor.a", local_tz=timezone.utc)

        with patch.object(
            span_mod,
            "get_instance",
            lambda _hass: SimpleNamespace(async_add_executor_job=_executor),
        ), patch.object(history, "state_changes_during_period", _oldest_state):
            await _ask()
            await _ask()
            self.assertEqual(probes, ["sensor.a"])

            await self.helman_init.async_unload_entry(hass, entry)
            await _ask()

        self.assertEqual(probes, ["sensor.a", "sensor.a"])


if __name__ == "__main__":
    unittest.main()
