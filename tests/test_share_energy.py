"""Share energy: a meterless child's share power, accumulated into kWh.

The live tracker sends each share's energy over the tick, and the sensor adds
it to a total it keeps across restarts. The tracker is the real one on the
AC-breaker tree from ``test_share_power``, so the wiring between the split and
the sensor is what is tested.
"""

from __future__ import annotations

import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, Mock, patch

from homeassistant.components.sensor import SensorExtraStoredData
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.restore_state import RestoreEntity

from homeassistant.core import CoreState

from custom_components.helman import coordinator as coordinator_module
from custom_components.helman import sensor as sensor_module
from custom_components.helman.const import SIGNAL_LIVE_TICK, entry_signal
from _fakes import (
    FakeConfigEntry,
    FakeHass,
    FakeTreeBuilder,
    frozen_now,
    running_coordinator,
)
from test_share_power import (
    BREAKER_POWER,
    HEATER_POWER,
    HOUSE,
    ROOMS,
    make_breaker_tracker,
)

_real_sleep = asyncio.sleep


async def _no_wait(_seconds: float) -> None:
    await _real_sleep(0)

ENERGY = "sensor.helman_share_energy_klima_bedroom"
NOW = datetime(2026, 11, 1, 12, 0, 0, tzinfo=timezone.utc)


def _states(**extra: str) -> dict[str, str]:
    return {
        HOUSE: "3000",
        BREAKER_POWER: "1000",
        **{f"climate.{room}": "heat" if room == "bedroom" else "off" for room in ROOMS},
        **extra,
    }


class TrackerShareEnergyTests(unittest.TestCase):
    def _tracker(self, started: datetime, **extra: str):
        """The tracker, its tick started at ``started``; it ticks every second."""
        with frozen_now(started):
            return make_breaker_tracker(_states(**extra), metered_child=HEATER_POWER in extra)

    def _sent(self, **extra: str) -> dict:
        return self._tracker(NOW - timedelta(seconds=2), **extra).tick(NOW)

    def test_each_share_sends_its_energy_over_the_tick(self) -> None:
        sent = self._sent()

        # 1,000 W for a 2 s tick, and 0 W for the children that are off.
        self.assertAlmostEqual(sent[ENERGY], 1000 * 2 / 3_600_000)
        self.assertEqual(sent["sensor.helman_share_energy_klima_living_room"], 0.0)

    def test_energy_spans_the_real_time_since_the_last_tick_across_a_restart(self) -> None:
        started = NOW
        live = self._tracker(started)
        # A tree rebuild restarts the timer, but keeps the interval open.
        with frozen_now(started + timedelta(seconds=2)):
            live.track(live.tracker.tree)

        first = live.tick(started + timedelta(seconds=2.5))
        # A stall far longer than a tick is capped at three ticks.
        second = live.tick(started + timedelta(seconds=2.5 + 600))

        self.assertAlmostEqual(first[ENERGY], 1000 * 2.5 / 3_600_000)
        self.assertAlmostEqual(second[ENERGY], 1000 * 3 / 3_600_000)

    def test_an_unavailable_share_sends_no_energy(self) -> None:
        sent = self._sent(**{HEATER_POWER: "unavailable"})

        self.assertIsNone(sent["sensor.helman_share_power_klima_bedroom"])
        self.assertNotIn(ENERGY, sent)


class ShareEnergySensorTests(unittest.IsolatedAsyncioTestCase):
    async def _added(
        self,
        *,
        restored: float | None,
        start: list | None = None,
        sensor=None,
        registry=None,
    ):
        self.hass = FakeHass()
        self.entry = FakeConfigEntry()
        if sensor is None:
            sensor = sensor_module.HelmanShareEnergySensor(self.entry, "klima-bedroom")
        sensor.hass = self.hass
        sensor.async_write_ha_state = Mock()
        last = None if restored is None else SensorExtraStoredData(restored, "kWh")
        # The starting total each attempt finds; by default the restored one.
        self.start = AsyncMock(side_effect=start or [restored])
        with (
            patch.object(RestoreEntity, "async_added_to_hass", AsyncMock()),
            # By default the share-power sensor is not registered.
            patch.object(
                sensor_module.er,
                "async_get",
                return_value=registry
                or Mock(async_get_entity_id=Mock(return_value=None)),
            ),
            patch.object(
                sensor_module.HelmanShareEnergySensor,
                "async_get_last_sensor_data",
                AsyncMock(return_value=last),
            ),
            patch.object(sensor_module, "async_initial_share_energy_total", self.start),
            # A failed start's retry comes round at once.
            patch("asyncio.sleep", _no_wait),
        ):
            await sensor.async_added_to_hass()
            for _ in range(5):
                await asyncio.sleep(0)
        return sensor

    def _tick(self, values: dict) -> None:
        async_dispatcher_send(
            self.hass, entry_signal(SIGNAL_LIVE_TICK, self.entry.entry_id), values
        )

    async def test_identity(self) -> None:
        sensor = await self._added(restored=0.0)

        self.assertEqual(sensor.entity_id, ENERGY)
        self.assertEqual(sensor.unique_id, "helman-entry_share_energy_klima-bedroom")
        self.assertEqual(sensor.translation_key, "share_energy")
        self.assertEqual(sensor.state_class, "total_increasing")
        self.assertEqual(sensor.device_class, "energy")
        self.assertEqual(sensor.native_unit_of_measurement, "kWh")

    async def test_tick_energy_accumulates_into_the_total(self) -> None:
        sensor = await self._added(restored=1.0)

        for _ in range(36):
            self._tick({ENERGY: 1000 * 10 / 3_600_000})

        # 1 kW for 360 s is 0.1 kWh.
        self.assertAlmostEqual(sensor.extra_restore_state_data.native_value, 1.1)
        self.assertEqual(sensor.native_value, 1.1)

    async def test_ticks_without_its_energy_add_nothing(self) -> None:
        sensor = await self._added(restored=1.0)

        self._tick({"sensor.helman_share_power_klima_bedroom": None})

        self.assertEqual(sensor.extra_restore_state_data.native_value, 1.0)
        self.assertTrue(sensor.available)

    async def test_the_restored_total_is_handed_to_the_start_and_its_answer_published(
        self,
    ) -> None:
        # The recorder held a later total than the restore file.
        sensor = await self._added(restored=4.25, start=[4.5])

        self.start.assert_awaited_once_with(
            self.hass,
            restored=4.25,
            source_entity_id="sensor.helman_share_power_klima_bedroom",
            target_entity_id=ENERGY,
            store_key="helman-entry_share_energy_klima-bedroom",
        )
        self.assertEqual(sensor.native_value, 4.5)
        sensor.async_write_ha_state.assert_called_once()

    async def test_the_source_is_resolved_through_the_registry(self) -> None:
        registry = Mock()
        registry.async_get_entity_id.return_value = "sensor.renamed_share"
        await self._added(restored=1.0, registry=registry)

        registry.async_get_entity_id.assert_called_once_with(
            "sensor", "helman", "helman-entry_share_power_klima-bedroom"
        )
        self.assertEqual(
            self.start.await_args.kwargs["source_entity_id"], "sensor.renamed_share"
        )

    async def test_the_unrounded_total_is_restored(self) -> None:
        sensor = await self._added(restored=1.0)
        self._tick({ENERGY: 0.004})

        self.assertEqual(sensor.native_value, 1.0)
        self.assertEqual(sensor.extra_restore_state_data.native_value, 1.004)

    async def test_a_rename_keeps_the_total_held_in_memory(self) -> None:
        sensor = await self._added(restored=2.0)
        self._tick({ENERGY: 0.5})

        # Home Assistant re-adds the same object under the new id, with nothing
        # restored there.
        sensor = await self._added(restored=None, sensor=sensor)

        self.assertEqual(sensor.native_value, 2.5)
        self.start.assert_not_called()

    async def test_the_total_never_decreases(self) -> None:
        sensor = await self._added(restored=2.0)
        published = []
        sensor.async_write_ha_state = Mock(
            side_effect=lambda: published.append(sensor.native_value)
        )

        for watts in (0.0, 1500.0, 0.0, 300.0, 2000.0, 0.0):
            self._tick({ENERGY: watts * 60 / 3_600_000})

        self.assertEqual(published, sorted(published))
        self.assertGreater(sensor.extra_restore_state_data.native_value, 2.0)

    async def test_unavailable_until_the_total_is_known_and_retried_after_a_failure(
        self,
    ) -> None:
        # The first attempt fails, and the sensor is removed during the retry.
        sensor = await self._added(restored=None, start=[None, asyncio.CancelledError()])

        self.assertFalse(sensor.available)
        self.assertEqual(self.start.await_count, 2)
        # Ticks before the total is known are dropped.
        self._tick({ENERGY: 0.5})
        self.assertIsNone(sensor.native_value)

    async def test_a_failed_start_is_retried_until_it_publishes(self) -> None:
        sensor = await self._added(restored=None, start=[None, None, 7.5])

        self.assertEqual(self.start.await_count, 3)
        self.assertTrue(sensor.available)
        self.assertEqual(sensor.native_value, 7.5)
        sensor.async_write_ha_state.assert_called_once()

        self._tick({ENERGY: 0.25})
        self.assertEqual(sensor.native_value, 7.75)


def _share_tree(*share_ids: str) -> dict:
    """A breaker whose meterless children are ``share_ids``."""
    return {
        "sources": [],
        "consumers": [
            {
                "id": "breaker",
                "powerSensorId": BREAKER_POWER,
                "children": [
                    {
                        "id": share_id,
                        "deviceId": share_id,
                        "isEstimated": True,
                        "powerSensorId": f"sensor.helman_share_power_{share_id.replace('-', '_')}",
                        "displayName": share_id,
                    }
                    for share_id in share_ids
                ],
            }
        ],
    }


class ShareEntityLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_share_energy_sensor_comes_and_goes_with_its_share_power_sensor(self) -> None:
        hass = FakeHass()
        hass.state = CoreState.starting
        entry = FakeConfigEntry()
        trees = FakeTreeBuilder(_share_tree("klima-bedroom"))
        self.enterContext(patch.object(coordinator_module, "HelmanTreeBuilder", trees))
        coordinator = await self.enterAsyncContext(
            running_coordinator(_hass=hass, _entry=entry)
        )
        added: list = []
        registry = Mock()
        with (
            patch(
                "custom_components.helman.coordinator.er.async_get", return_value=registry
            ),
            patch(
                "custom_components.helman.entity.er.async_entries_for_config_entry",
                return_value=[],
            ),
            patch(
                "custom_components.helman.coordinator.remove_stale_devices"
            ) as remove_stale_devices,
        ):
            coordinator.set_entity_factory(
                added.extend,
                {
                    "share": lambda node_id, entity_id, name: [
                        sensor_module.HelmanSharePowerSensor(entry, node_id, entity_id),
                        sensor_module.HelmanShareEnergySensor(entry, node_id),
                    ]
                },
            )
            self.assertEqual(
                [entity.entity_id for entity in added],
                ["sensor.helman_share_power_klima_bedroom", ENERGY],
            )

            # The child is gone from the tree.
            trees.tree = _share_tree()
            remove_stale_devices.assert_not_called()
            hass.bus.async_fire("entity_registry_updated", {"entity_id": "sensor.unrelated"})
            for _ in range(5):
                await asyncio.sleep(0)

        self.assertEqual(
            [c.args[0] for c in registry.async_remove.call_args_list],
            ["sensor.helman_share_power_klima_bedroom", ENERGY],
        )
        # The device they sat on goes with them.
        remove_stale_devices.assert_called_once_with(hass, entry)

if __name__ == "__main__":
    unittest.main()
