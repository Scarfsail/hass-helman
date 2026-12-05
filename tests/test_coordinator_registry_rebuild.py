"""Registry rebuilds retain live history and stop at unload."""

from __future__ import annotations

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

from homeassistant.core import CoreState

from _fakes import (
    FakeConfigEntry,
    FakeTreeBuilder,
    FakeHass,
    FakeState,
    capture_signal,
    make_live_tracker,
    running_coordinator,
)
from custom_components.helman import coordinator as coordinator_module
from custom_components.helman import live_power as live_power_module
from custom_components.helman.const import (
    SIGNAL_LIVE_TICK,
    house_consumption_phase_entity_id,
)
from custom_components.helman.tree_builder import TreeIndex
from custom_components.helman.vendors import DeviceTelemetry, PROFILES


TREE = {
    "sources": [],
    "consumers": [
        {"id": "house", "powerSensorId": "sensor.house_power", "children": [{"id": "house_unmeasured", "isUnmeasured": True, "powerSensorId": "sensor.helman_unmeasured"}]}
    ],
}


class RegistryRebuildTests(unittest.IsolatedAsyncioTestCase):
    async def _running(self, tree: dict = TREE, *, hass: FakeHass | None = None, **overrides):
        """A set-up coordinator over ``tree``, its live ticks captured.

        Home Assistant is still starting, so no startup refresh or training runs.
        """
        hass = FakeHass() if hass is None else hass
        hass.state = CoreState.starting
        entry = overrides.setdefault("_entry", FakeConfigEntry())
        self.trees = FakeTreeBuilder(tree)
        self.ticks: list = []
        self.stopped: list = []

        def _arm(_hass, action, _interval):
            self.ticks.append(action)
            return lambda: self.stopped.append(True)

        self.enterContext(
            patch.object(coordinator_module, "HelmanTreeBuilder", self.trees)
        )
        self.enterContext(
            patch.object(live_power_module, "async_track_time_interval", side_effect=_arm)
        )
        coordinator = await self.enterAsyncContext(
            running_coordinator(_hass=hass, **overrides)
        )
        self.sent = capture_signal(hass, SIGNAL_LIVE_TICK, entry.entry_id)
        return coordinator, hass

    def _fire_tick(self) -> dict:
        """Run the live tick now armed; returns the values it sent."""
        self.ticks[-1](live_power_module.dt_util.utcnow())
        return self.sent[-1]

    @staticmethod
    async def _registry_updated(hass, entity_id: str) -> None:
        hass.bus.async_fire("entity_registry_updated", {"entity_id": entity_id})
        await asyncio.sleep(0)

    async def test_factory_setup_removes_only_orphaned_dynamic_sensor_rows(self) -> None:
        coordinator, _hass = await self._running(
            {
                "sources": [],
                "consumers": [
                    {
                        "id": "house",
                        "powerSensorId": "sensor.house",
                        "children": [
                            {"id": "house_unmeasured", "isUnmeasured": True},
                            {
                                "id": "share",
                                "deviceId": "share",
                                "isEstimated": True,
                                "powerSensorId": "sensor.share",
                                "displayName": "Share",
                            },
                        ],
                    }
                ],
            },
            _entry=FakeConfigEntry("entry"),
        )
        rows = [
            SimpleNamespace(
                domain=domain, unique_id=unique_id, entity_id=f"{domain}.{index}"
            )
            for index, (domain, unique_id) in enumerate([
                ("sensor", "entry_unmeasured_power_old"),
                ("sensor", "entry_share_power_old"),
                ("sensor", "entry_share_energy_old"),
                ("sensor", "entry_unmeasured_power_house"),
                ("sensor", "entry_share_power_share"),
                ("sensor", "entry_share_energy_share"),
                ("sensor", "entry_forecast"),
                ("switch", "entry_share_power_old"),
            ])
        ]

        def entities(*unique_ids):
            return lambda *_args: [
                SimpleNamespace(unique_id=unique_id) for unique_id in unique_ids
            ]

        registry = Mock()
        with (
            patch("custom_components.helman.entity.er.async_get", return_value=registry),
            patch(
                "custom_components.helman.entity.er.async_entries_for_config_entry",
                return_value=rows,
            ),
        ):
            coordinator.set_entity_factory(
                Mock(),
                {
                    "unmeasured": entities("entry_unmeasured_power_house"),
                    "share": entities(
                        "entry_share_power_share", "entry_share_energy_share"
                    ),
                },
            )
        self.assertEqual(
            registry.async_remove.call_args_list,
            [call("sensor.0"), call("sensor.1"), call("sensor.2")],
        )

    async def test_registry_rebuild_cannot_arm_tick_after_unload(self) -> None:
        coordinator, hass = await self._running()
        self.assertEqual(len(self.ticks), 1)
        self.trees.tree = {**TREE, "consumers": []}
        self.trees.release = asyncio.Event()
        self.trees.entered.clear()

        hass.bus.async_fire("entity_registry_updated", {"entity_id": "sensor.unrelated"})
        await self.trees.entered.wait()
        await coordinator.async_unload()
        self.trees.release.set()
        await asyncio.sleep(0)

        # Setup's tick stopped at unload; the rebuild armed no other.
        self.assertEqual(self.stopped, [True])
        self.assertEqual(len(self.ticks), 1)

    async def test_unrelated_registry_event_keeps_history(self) -> None:
        coordinator, hass = await self._running(
            hass=FakeHass({"sensor.house_power": FakeState("123")})
        )
        self._fire_tick()

        await self._registry_updated(hass, "sensor.unrelated")

        # The same tree: the tick is not even restarted.
        self.assertEqual((len(self.ticks), self.stopped), (1, []))
        self.assertEqual(
            coordinator.live.get_history()["entity_history"]["sensor.house_power"],
            [123.0],
        )

    async def test_unchanged_tree_refreshes_renamed_inverter_telemetry(self) -> None:
        states = {
            "sensor.house_power": FakeState("123"),
            "sensor.old_ac_l1": FakeState("100"),
            "sensor.new_ac_l1": FakeState("300"),
        }
        for phase in (1, 2, 3):
            states[f"sensor.grid_l{phase}"] = FakeState("0")
            if phase != 1:
                states[f"sensor.ac_l{phase}"] = FakeState("100")
        profile = PROFILES["solax_inverter"]
        entities = {key: None for key in profile.telemetry}
        entities.update(
            {
                "ac_power_l1": "sensor.old_ac_l1",
                **{f"ac_power_l{phase}": f"sensor.ac_l{phase}" for phase in (2, 3)},
                **{f"grid_power_l{phase}": f"sensor.grid_l{phase}" for phase in (1, 2, 3)},
            }
        )

        def resolve_telemetry(_hass, _config):
            return {
                "inverter": DeviceTelemetry(
                    profile=profile, entry=None, entities=entities.copy()
                )
            }

        self.enterContext(
            patch.object(
                live_power_module, "resolve_vendor_telemetry", side_effect=resolve_telemetry
            )
        )
        coordinator, hass = await self._running(hass=FakeHass(states))
        phase_1 = house_consumption_phase_entity_id(1)
        self.assertEqual(self._fire_tick()[phase_1], 100.0)

        entities["ac_power_l1"] = "sensor.new_ac_l1"
        await self._registry_updated(hass, "sensor.new_ac_l1")

        self.assertEqual(self._fire_tick()[phase_1], 300.0)
        self.assertEqual(
            coordinator.live.get_history()["entity_history"]["sensor.house_power"],
            [123.0, 123.0],
        )

    async def test_changed_tree_keeps_surviving_history(self) -> None:
        coordinator, hass = await self._running(
            hass=FakeHass({"sensor.house_power": FakeState("20")})
        )
        self._fire_tick()
        hass.states.set("sensor.house_power", FakeState("30"))
        self._fire_tick()
        self.trees.tree = {
            **TREE,
            "consumers": [
                *TREE["consumers"],
                {"id": "other", "powerSensorId": "sensor.other_power", "children": []},
            ],
        }

        await self._registry_updated(hass, "sensor.unrelated")
        hass.states.set("sensor.house_power", FakeState("40"))
        values = self._fire_tick()

        # A new tick runs on the new tree; the house keeps its readings.
        self.assertEqual(len(self.ticks), 2)
        history = coordinator.live.get_history()["entity_history"]
        self.assertEqual(history["sensor.house_power"], [20.0, 30.0, 40.0])
        self.assertEqual(history["sensor.other_power"], [0.0])
        # The unmeasured remainder's smoothing window survived too: the median
        # of 20, 30 and 40, not a fresh window's 40.
        self.assertEqual(values["sensor.helman_unmeasured"], 30.0)


class LivePowerTrackerLifecycleTests(unittest.TestCase):
    def test_retracking_rearms_one_tick_and_unload_drops_everything(self) -> None:
        tracker = make_live_tracker(
            FakeHass(),
            {"data_and_learning": {"recent_power_history": {"samples": 5, "sampling_interval_seconds": 5}}},
        )
        armed: list = []
        stopped: list = []

        def _arm(_hass, _action, interval):
            armed.append(interval.total_seconds())
            return lambda: stopped.append(True)

        with patch.object(live_power_module, "async_track_time_interval", side_effect=_arm):
            tracker.track(TREE, TreeIndex.from_tree(TREE))
            tracker.track(TREE, TreeIndex.from_tree(TREE))
            self.assertEqual((armed, stopped), ([5.0, 5.0], [True]))

            tracker.unload()
            self.assertEqual(tracker.get_history(), {"entity_history": {}})
            tracker.track(TREE, TreeIndex.from_tree(TREE))

        self.assertEqual((armed, stopped), ([5.0, 5.0], [True, True]))
        self.assertEqual(tracker.get_history(), {"entity_history": {}})


if __name__ == "__main__":
    unittest.main()
