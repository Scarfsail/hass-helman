from __future__ import annotations

import asyncio
import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import patch

from _fakes import (
    FakeHass,
    FakeState,
    FakeStorage,
    forecast_builders,
    make_forecast_service,
    running_coordinator,
)
from automation_pipeline_support import clock_at_reference_time  # noqa: F401  (autouse)
from custom_components.helman.forecast import service as forecast_module
from custom_components.helman.automation import input_bundle as input_bundle_module
from custom_components.helman.automation import config as automation_config_module
from custom_components.helman.controllables import config as controllables_config_module
from custom_components.helman.forecast import assembly
from custom_components.helman.appliances import execution as execution_module
from custom_components.helman.scheduling import schedule as schedule_module
from custom_components.helman.training.appliance_energy import DeviceSubject

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:16:00+01:00")

OptimizerInstanceConfig = automation_config_module.OptimizerInstanceConfig
AutomationInputBundle = input_bundle_module.AutomationInputBundle


def _make_house_forecast() -> dict:
    return {
        "status": "available",
        "generatedAt": "2026-03-20T21:16:00+01:00",
        "currentSlot": {
            "timestamp": "2026-03-20T21:15:00+01:00",
            "nonDeferrable": {"value": 0.5},
        },
        "series": [],
    }


def _make_raw_forecast_result() -> dict:
    return {
        "solar": {
            "status": "available",
            "points": [{"timestamp": "2026-03-20T21:15:00+01:00", "value": 0.4}],
        },
        "grid": {
            "export": {"status": "available", "unit": "CZK/kWh"},
            "import": {"status": "available", "unit": "CZK/kWh"},
        },
    }


POOL_PUMP = {
    "kind": "generic",
    "schedulable": True,
    "id": "pool-pump",
    "name": "Pool Pump",
    "controls": {"switch": {"entity_id": "switch.pool_pump"}},
    "consumption": {
        "projection": {"strategy": "fixed", "hourly_energy_kwh": 0.8},
    },
}


def _service(config=None, **kwargs):
    """A forecast service over a store holding ``config`` (no devices by default)."""
    return make_forecast_service(
        storage=FakeStorage(config={} if config is None else config), **kwargs
    )


async def _refresh_bundle(service, *, house=None, **builders):
    """Refresh ``service`` with ``house`` built; return the bundle it serves."""
    with forecast_builders(
        house=_make_house_forecast() if house is None else house, **builders
    ):
        await service.async_refresh(reason="slot_refresh", reference_time=REFERENCE_TIME)
    return service.get_automation_input_bundle()


class AutomationInputBundleTests(unittest.IsolatedAsyncioTestCase):
    def test_dataclass_stores_expected_fields(self) -> None:
        bundle = AutomationInputBundle(
            original_house_forecast={"status": "available"},
            solar_forecast={"points": []},
            grid_price_forecast={"importPricePoints": []},
            when_active_hourly_energy_kwh_by_appliance_id={"pool": 1.2},
        )

        self.assertEqual(bundle.original_house_forecast["status"], "available")
        self.assertEqual(bundle.solar_forecast["points"], [])
        self.assertEqual(bundle.grid_price_forecast["importPricePoints"], [])
        self.assertEqual(
            bundle.when_active_hourly_energy_kwh_by_appliance_id,
            {"pool": 1.2},
        )

    async def test_refresh_builds_bundle_from_canonical_inputs(self) -> None:
        service = _service({"devices": {"consumers": [POOL_PUMP]}})
        house_forecast = _make_house_forecast()
        canonical_solar = {
            "points": [{"timestamp": "2026-03-20T21:15:00+01:00", "value": 0.1}],
            "correctedPoints": [
                {"timestamp": "2026-03-20T21:15:00+01:00", "value": 0.08}
            ],
        }
        # The refresh stamps the canonical snapshot with its build time and
        # the raw points it was built from.
        corrected_solar = {
            "generatedAt": REFERENCE_TIME.isoformat(),
            "rawPoints": canonical_solar["points"],
            "points": [
                {"timestamp": "2026-03-20T21:15:00+01:00", "value": 0.08}
            ],
            "correctedPoints": [
                {"timestamp": "2026-03-20T21:15:00+01:00", "value": 0.08}
            ],
            "adjustedPoints": [
                {"timestamp": "2026-03-20T21:15:00+01:00", "value": 0.08}
            ],
        }
        canonical_grid_price = {
            "import": {
                "unit": "CZK/kWh",
                "currentPrice": 7.0,
                "points": [
                    {"timestamp": "2026-03-20T21:15:00+01:00", "value": 1.0}
                ],
            },
            "export": {
                "unit": "CZK/kWh",
                "currentPrice": 2.5,
                "points": [],
            },
        }

        with patch.object(
            service, "grid_price_snapshot", return_value=canonical_grid_price
        ):
            bundle = await _refresh_bundle(
                service, house=house_forecast, canonical=canonical_solar
            )

        self.assertEqual(
            bundle,
            AutomationInputBundle(
                original_house_forecast=house_forecast,
                solar_forecast=corrected_solar,
                grid_price_forecast=canonical_grid_price,
                when_active_hourly_energy_kwh_by_appliance_id={"pool-pump": 0.8},
            ),
        )

    async def test_resolved_map_includes_unscheduled_generic_and_climate_candidates(
        self,
    ) -> None:
        service = _service(
            {
                "devices": {"consumers": [
                    {
                        "kind": "generic",
                        "schedulable": True,
                        "id": "dishwasher",
                        "name": "Dishwasher",
                        "controls": {"switch": {"entity_id": "switch.dishwasher"}},
                        "consumption": {
                            "projection": {
                                "strategy": "fixed",
                                "hourly_energy_kwh": 1.2,
                            },
                        },
                    },
                    {
                        "kind": "climate",
                        "schedulable": True,
                        "id": "living-room-hvac",
                        "name": "Living Room HVAC",
                        "controls": {
                            "climate": {"entity_id": "climate.living_room"}
                        },
                        "consumption": {
                            "energy_entity_id": (
                                "sensor.living_room_hvac_energy_total"
                            ),
                            "projection": {
                                "strategy": "history_average",
                                "hourly_energy_kwh": 1.5,
                                "lookback_days": 30,
                            },
                        },
                    },
                    {
                        "kind": "ev_charger",
                        "schedulable": True,
                        "id": "garage-ev",
                        "name": "Garage EV",
                        "limits": {"max_charging_power_kw": 11.0},
                        "controls": {
                            "charge": {"entity_id": "switch.ev_nabijeni"},
                            "use_mode": {
                                "entity_id": (
                                    "select.solax_ev_charger_charger_use_mode"
                                ),
                                "values": {
                                    "Fast": {"behavior": "fixed_max_power"},
                                    "ECO": {"behavior": "surplus_aware"},
                                },
                            },
                            "eco_gear": {
                                "entity_id": "select.solax_ev_charger_eco_gear",
                                "values": {"6A": {"min_power_kw": 1.4}},
                            },
                        },
                        "vehicles": [
                            {
                                "id": "kona",
                                "name": "Kona",
                                "telemetry": {
                                    "soc_entity_id": "sensor.kona_ev_battery_level"
                                },
                                "limits": {
                                    "battery_capacity_kwh": 64.0,
                                    "max_charging_power_kw": 11.0,
                                },
                            }
                        ],
                    },
                ]}
            }
        )
        service.training.appliance_energy_estimates = {"living-room-hvac": 0.9}

        resolved = (
            await _refresh_bundle(service)
        ).when_active_hourly_energy_kwh_by_appliance_id

        self.assertEqual(
            resolved,
            {
                "dishwasher": 1.2,
                "living-room-hvac": 0.9,
            },
        )

    async def test_history_average_resolution_preserves_fixed_history_and_fallback_values(
        self,
    ) -> None:
        service = _service(
            {
                "devices": {"consumers": [
                    {
                        "kind": "generic",
                        "schedulable": True,
                        "id": "dishwasher",
                        "name": "Dishwasher",
                        "controls": {"switch": {"entity_id": "switch.dishwasher"}},
                        "consumption": {
                            "energy_entity_id": "sensor.dishwasher_energy_total",
                            "projection": {
                                "strategy": "history_average",
                                "hourly_energy_kwh": 1.2,
                                "lookback_days": 30,
                            },
                        },
                    },
                    {
                        "kind": "climate",
                        "schedulable": True,
                        "id": "living-room-hvac",
                        "name": "Living Room HVAC",
                        "controls": {
                            "climate": {"entity_id": "climate.living_room"}
                        },
                        "consumption": {
                            "energy_entity_id": (
                                "sensor.living_room_hvac_energy_total"
                            ),
                            "projection": {
                                "strategy": "history_average",
                                "hourly_energy_kwh": 1.5,
                                "lookback_days": 30,
                            },
                        },
                    },
                    {
                        "kind": "generic",
                        "schedulable": True,
                        "id": "pool-pump",
                        "name": "Pool Pump",
                        "controls": {"switch": {"entity_id": "switch.pool_pump"}},
                        "consumption": {
                            "projection": {
                                "strategy": "fixed",
                                "hourly_energy_kwh": 0.7,
                            },
                        },
                    },
                ]}
            }
        )
        # living-room-hvac is absent from the stored estimates, which is what a
        # history window that never answered leaves behind.
        service.training.appliance_energy_estimates = {"dishwasher": 0.8}

        resolved = (
            await _refresh_bundle(service)
        ).when_active_hourly_energy_kwh_by_appliance_id

        self.assertEqual(
            resolved,
            {
                "dishwasher": 0.8,
                "living-room-hvac": 1.5,
                "pool-pump": 0.7,
            },
        )

    async def test_failed_bundle_refresh_keeps_previous_bundle(self) -> None:
        service = _service({"devices": {"consumers": [POOL_PUMP]}})
        previous_bundle = await _refresh_bundle(service)

        with (
            patch.object(service, "grid_price_snapshot", side_effect=RuntimeError()),
            self.assertLogs(forecast_module.__name__, level="ERROR"),
        ):
            await _refresh_bundle(service)

        self.assertEqual(service.get_automation_input_bundle(), previous_bundle)

    async def test_refresh_forecast_updates_bundle_after_house_refresh(self) -> None:
        service = _service()
        await _refresh_bundle(service)
        snapshot = {**_make_house_forecast(), "generatedAt": "2026-03-20T21:30:00+01:00"}

        bundle = await _refresh_bundle(service, house=snapshot)

        self.assertEqual(bundle.original_house_forecast, snapshot)


class RuntimeHistoryRequirementsTests(unittest.TestCase):
    """Which appliances the recorder is queried for, and how far back.

    The daily minimum and the consecutive-skip guard both run on what the
    appliance *actually* did, and both read it out of the map this decides. An
    empty map is not an error anywhere downstream: ``delivered_hours`` falls
    back to 0.0, so the day looks untouched however long the appliance ran, and
    every past day looks idle to the skip guard. Nothing raises, nothing warns,
    and the plan is quietly wrong -- which is why this needs pinning at the
    seam rather than only in the optimizers, whose tests hand the map in ready
    made.
    """

    def test_the_appliance_is_read_from_target_not_params(self) -> None:
        # `target` is identity -- a condition group may never override it --
        # and every other reader takes the appliance from there.
        config = SimpleNamespace(
            enabled=True,
            enabled_appliance_optimizers=[
                # The real config object, not a stand-in: the coordinator reads
                # the target through `controllable_ids`, and a namespace that
                # answered `target` alone would pass while the property it
                # actually calls went untested.
                OptimizerInstanceConfig(
                    id="pool",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "pool-filtration"}]},
                    params={"daily_minimum": {"max_consecutive_skips": 2}},
                ),
            ],
        )

        requirements = assembly.resolve_runtime_history_requirements(config)

        # The skip window plus today, keyed by the appliance that needs it.
        self.assertEqual(requirements, {"pool-filtration": 3})

    def test_every_member_of_a_group_gets_the_optimizers_lookback(self) -> None:
        # Each member runs its own daily-minimum chain against the one shared
        # `max_consecutive_skips`, so each needs its own history -- not just
        # the first member's.
        config = SimpleNamespace(
            enabled=True,
            enabled_appliance_optimizers=[
                OptimizerInstanceConfig(
                    id="acs",
                    kind="appliance_runtime",
                    target={
                        "controllables": [
                            {"controllable_id": "ac-living", "climate_mode": "cool"},
                            {"controllable_id": "ac-bedroom", "climate_mode": "cool"},
                        ]
                    },
                    params={"daily_minimum": {"max_consecutive_skips": 2}},
                ),
            ],
        )

        requirements = assembly.resolve_runtime_history_requirements(config)

        self.assertEqual(requirements, {"ac-living": 3, "ac-bedroom": 3})

    def test_each_appliance_gets_its_own_lookback(self) -> None:
        """One tolerant appliance no longer widens everybody else's window.

        The lookback used to be the largest ``max_consecutive_skips`` across
        every rule, applied to every appliance: a pool tolerating a fortnight
        of skips made the dishwasher read a fortnight too, for days its own
        skip guard can never look at.
        """
        config = SimpleNamespace(
            enabled=True,
            enabled_appliance_optimizers=[
                OptimizerInstanceConfig(
                    id="pool",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "pool-filtration"}]},
                    params={"daily_minimum": {"max_consecutive_skips": 13}},
                ),
                OptimizerInstanceConfig(
                    id="dishwasher",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "dishwasher"}]},
                    params={"daily_minimum": {"max_consecutive_skips": 1}},
                ),
                # A second rule on the same appliance: the widest of the two
                # wins, because either may be the one that runs.
                OptimizerInstanceConfig(
                    id="dishwasher-evening",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "dishwasher"}]},
                    params={"daily_minimum": {"max_consecutive_skips": 3}},
                ),
                # No skip block at all: today plus yesterday is the floor.
                OptimizerInstanceConfig(
                    id="boiler",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "boiler"}]},
                    params={},
                ),
            ],
        )

        requirements = assembly.resolve_runtime_history_requirements(config)

        self.assertEqual(
            requirements,
            {"pool-filtration": 14, "dishwasher": 4, "boiler": 1},
        )

    def test_no_appliance_optimizers_need_no_history(self) -> None:
        # `resolve_runtime_history_requirements` walks the appliance bucket
        # only -- a system-kind optimizer like `charge_hold` cannot land there
        # (config parsing rejects it with `wrong_bucket`), so there is nothing
        # left to filter by kind any more.
        config = SimpleNamespace(enabled=True, enabled_appliance_optimizers=[])

        self.assertIsNone(assembly.resolve_runtime_history_requirements(config))


class ApplianceRuntimeHistoryResolutionTests(unittest.IsolatedAsyncioTestCase):
    """What the coordinator hands the batched reader, and what it does with the answer."""

    APPLIANCES = {
        "devices": {"consumers": [
            {
                "kind": "generic",
                "schedulable": True,
                "id": "pool-filtration",
                "name": "Pool",
                "controls": {"switch": {"entity_id": "switch.pool"}},
                "consumption": {
                    "energy_entity_id": "sensor.appliance_energy",
                    "projection": {
                        "strategy": "fixed",
                        "hourly_energy_kwh": 1.0,
                    },
                },
            },
            {
                "kind": "generic",
                "schedulable": True,
                "id": "dishwasher",
                "name": "Dishwasher",
                "controls": {"switch": {"entity_id": "switch.dishwasher"}},
                "consumption": {
                    "energy_entity_id": "sensor.appliance_energy",
                    "projection": {
                        "strategy": "fixed",
                        "hourly_energy_kwh": 1.0,
                    },
                },
            },
            {
                "kind": "generic",
                "schedulable": True,
                "id": "unreferenced",
                "name": "Unreferenced",
                "controls": {"switch": {"entity_id": "switch.unreferenced"}},
                "consumption": {
                    "energy_entity_id": "sensor.appliance_energy",
                    "projection": {
                        "strategy": "fixed",
                        "hourly_energy_kwh": 1.0,
                    },
                },
            },
        ]}
    }


    @staticmethod
    def _config():
        return SimpleNamespace(
            enabled=True,
            enabled_appliance_optimizers=[
                OptimizerInstanceConfig(
                    id="pool",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "pool-filtration"}]},
                    params={"daily_minimum": {"max_consecutive_skips": 4}},
                ),
                OptimizerInstanceConfig(
                    id="dishwasher",
                    kind="appliance_runtime",
                    target={"controllables": [{"controllable_id": "dishwasher"}]},
                    params={"daily_minimum": {"max_consecutive_skips": 0}},
                ),
            ],
        )

    async def _resolve(self, reader, automation_config=None):
        """The runtime hours a refresh hands the automation, read through ``reader``."""
        service = _service(self.APPLIANCES, runtime_history=reader)
        with patch.object(
            forecast_module,
            "read_automation_config",
            return_value=automation_config or self._config(),
        ):
            bundle = await _refresh_bundle(service)
        return bundle.runtime_hours_by_appliance_id_by_local_date

    async def test_one_batched_call_carries_every_referenced_appliance(self) -> None:
        seen = []

        class _Reader:
            async def async_query_active_hours_by_local_date(
                self, requests, *, reference_time
            ):
                seen.append(list(requests))
                return {request.key: {"answered": request.lookback_days} for request in requests}

        result = await self._resolve(_Reader())
        SWITCH_ACTIVE_STATES = controllables_config_module.SWITCH_ACTIVE_STATES

        # One call, not one per appliance, and the unreferenced appliance is
        # not in it at all.
        self.assertEqual(len(seen), 1)
        self.assertEqual(
            [(r.key, r.entity_id, r.active_states, r.lookback_days) for r in seen[0]],
            [
                ("pool-filtration", "switch.pool", SWITCH_ACTIVE_STATES, 5),
                ("dishwasher", "switch.dishwasher", SWITCH_ACTIVE_STATES, 1),
            ],
        )
        self.assertEqual(
            result,
            {
                "pool-filtration": {"answered": 5},
                "dishwasher": {"answered": 1},
            },
        )

    async def test_the_lookback_reads_where_the_real_config_keeps_the_skips(
        self,
    ) -> None:
        """Through the real loader, not a hand-built params dict.

        ``max_consecutive_skips`` has already moved once -- it used to live
        under ``params.skip`` -- and reading the retired key resolved a
        one-day lookback for every appliance, silently, because a hand-built ``params`` proves only that
        the reader agrees with the test. This builds the optimizer the way the
        integration does and pins the lookback to the same place the consumer
        reads (``params.daily_minimum.max_consecutive_skips``).
        """
        seen = []

        class _Reader:
            async def async_query_active_hours_by_local_date(
                self, requests, *, reference_time
            ):
                seen.append(list(requests))
                return {request.key: {} for request in requests}

        automation_config = automation_config_module.read_automation_config(
            {
                "automation": {
                    "enabled": True,
                    "appliance_optimizers": [
                        {
                            "id": "pool",
                            "kind": "appliance_runtime",
                            "target": {"controllables": [{"controllable_id": "pool-filtration"}]},
                            "conditions": [{}],
                            "params": {
                                "daily_minimum": {
                                    "min_hours_per_day": 2.0,
                                    "max_consecutive_skips": 3,
                                }
                            },
                        }
                    ],
                }
            }
        )
        await self._resolve(_Reader(), automation_config)

        self.assertEqual(
            [(request.key, request.lookback_days) for request in seen[0]],
            [("pool-filtration", 4)],
        )

    async def test_an_appliance_the_reader_could_not_answer_comes_back_empty(
        self,
    ) -> None:
        class _Reader:
            async def async_query_active_hours_by_local_date(
                self, requests, *, reference_time
            ):
                # The pool's read failed; the dishwasher's did not.
                return {"dishwasher": {"hours": 1.0}}

        result = await self._resolve(_Reader())

        self.assertEqual(result["pool-filtration"], {})
        self.assertEqual(result["dishwasher"], {"hours": 1.0})

    async def test_a_reader_that_raises_leaves_every_appliance_empty(self) -> None:
        class _Reader:
            async def async_query_active_hours_by_local_date(
                self, requests, *, reference_time
            ):
                raise RuntimeError("database is locked")

        result = await self._resolve(_Reader())

        self.assertEqual(result, {"pool-filtration": {}, "dishwasher": {}})


class ApplianceActiveByIdTests(unittest.TestCase):
    """The in-flight pin protects helman's own runs, never a manual one."""

    APPLIANCES = {
        "devices": {"consumers": [
            {
                "kind": "generic",
                "schedulable": True,
                "id": "dishwasher",
                "name": "Dishwasher",
                "controls": {"switch": {"entity_id": "switch.dishwasher"}},
                "consumption": {
                    "energy_entity_id": "sensor.appliance_energy",
                    "projection": {
                        "strategy": "fixed",
                        "hourly_energy_kwh": 1.0,
                    },
                },
            },
        ]}
    }

    def _read(self, *, current_action=None, manual_run=False, switch="on"):
        slot_id = schedule_module.format_slot_id(
            schedule_module.build_horizon_start(REFERENCE_TIME)
        )
        slots = {} if current_action is None else {slot_id: {"dishwasher": current_action}}
        service = make_forecast_service(
            hass=FakeHass({"switch.dishwasher": FakeState(switch)}),
            storage=FakeStorage(
                config=self.APPLIANCES,
                schedule_document={
                    "executionEnabled": True,
                    "slotMinutes": 15,
                    "slots": slots,
                },
            ),
        )
        # Empty executor memory unless flagged: what a restart looks like.
        if manual_run:
            service.schedule.executor.runtime.appliance_memories = {
                "dishwasher": execution_module.ApplianceExecutionMemory(
                    last_active_slot_id=slot_id,
                    last_action_signature=None,
                    last_enabled=False,
                    manual_run_slot_id=slot_id,
                )
            }
        inputs = asyncio.run(service.gather_compute_inputs(started_at=REFERENCE_TIME))
        return inputs.appliance_active_by_id

    def test_a_running_appliance_with_no_current_action_is_not_in_flight(self) -> None:
        self.assertEqual(self._read(), {"dishwasher": False})

    def test_a_run_helman_planned_for_this_slot_is_in_flight(self) -> None:
        self.assertEqual(self._read(current_action={"on": True}), {"dishwasher": True})

    def test_a_planned_run_that_is_not_running_is_not_in_flight(self) -> None:
        self.assertEqual(
            self._read(current_action={"on": True}, switch="off"),
            {"dishwasher": False},
        )

    def test_a_candidate_action_does_not_make_it_in_flight(self) -> None:
        self.assertEqual(
            self._read(current_action={"on": True, "conditionMet": False}),
            {"dishwasher": False},
        )

    def test_a_manual_run_is_not_in_flight_even_with_a_current_action(self) -> None:
        self.assertEqual(
            self._read(current_action={"on": True}, manual_run=True),
            {"dishwasher": False},
        )


class ApplianceEnergyAdoptionTests(unittest.IsolatedAsyncioTestCase):
    """Adopting the nightly estimates, and what the two readers do with them."""

    DISHWASHER = {
        "kind": "generic",
        "schedulable": True,
        "id": "dishwasher",
        "name": "Dishwasher",
        "controls": {"switch": {"entity_id": "switch.dishwasher"}},
        "consumption": {
            "energy_entity_id": "sensor.dishwasher_energy",
            "projection": {
                "strategy": "history_average",
                "hourly_energy_kwh": 1.2,
                "lookback_days": 30,
            },
        },
    }

    async def _make_coordinator(self, *, section, appliances=None):
        # The request reads shared meters from the config and the appliances
        # from the registry set up off it, so both see the same document.
        config = {
            "devices": {
                "consumers": appliances if appliances is not None else [self.DISHWASHER]
            }
        }
        coordinator = await self.enterAsyncContext(
            running_coordinator(_storage=FakeStorage(config=config))
        )
        coordinator.training.store = SimpleNamespace(appliance_energy=section)
        return coordinator

    def _fingerprint_for(self, coordinator):
        return coordinator.training.read_appliance_request().fingerprint

    async def test_a_fixed_sharer_of_a_meter_is_in_the_split_but_not_resolved(self) -> None:
        """The request's shared meters come from the tree, fixed children included.

        A ``fixed`` runtime reads no meter, so only the tree can say it sits
        behind the breaker too — and it has to be counted when it runs.
        """
        def _ac(controllable_id, strategy):
            projection = {"strategy": strategy, "hourly_energy_kwh": 1.5}
            return {
                "kind": "climate",
                "schedulable": True,
                "id": controllable_id,
                "name": controllable_id,
                "controls": {"climate": {"entity_id": f"climate.{controllable_id}"}},
                "consumption": {"projection": projection},
            }

        coordinator = await self._make_coordinator(
            section=None,
            appliances=[
                {
                    "id": "breaker",
                    "consumption": {
                        "energy_entity_id": "sensor.jistic_klimatizace_energy"
                    },
                    "children": [
                        _ac("ac_1", "history_average"),
                        _ac("ac_2", "fixed"),
                    ],
                }
            ],
        )

        request = coordinator.training.read_appliance_request()

        # Every device is a subject, keyed by and reading its energy entity:
        # the breaker its meter, each meterless child its share-energy sensor.
        # Only the history_average one feeds a forecast estimate.
        self.assertEqual(
            [
                (s.device_key, s.power_entity_id, s.history_average)
                for s in request.subjects
            ],
            [
                ("sensor.jistic_klimatizace_energy", None, False),
                ("sensor.helman_share_energy_ac_1", "sensor.helman_share_power_ac_1", True),
                ("sensor.helman_share_energy_ac_2", "sensor.helman_share_power_ac_2", False),
            ],
        )
        shared = request.shared_meters["sensor.jistic_klimatizace_energy"]
        self.assertEqual(shared.metered_children, ())
        self.assertEqual(
            [
                (m.controllable_id, m.entity_id, m.active_states)
                for m in shared.members
            ],
            [
                ("ac_1", "climate.ac_1", ("heat", "cool")),
                ("ac_2", "climate.ac_2", ("heat", "cool")),
            ],
        )

    async def test_matching_fingerprint_adopts_without_scheduling_a_refit(self) -> None:
        coordinator = await self._make_coordinator(section=None)
        section = {
            "data": {"dishwasher": 0.83},
            "fingerprint": self._fingerprint_for(coordinator),
        }
        coordinator.training.store = SimpleNamespace(appliance_energy=section)

        reason = coordinator.training.adopt_appliance_energy()

        self.assertIsNone(reason)
        self.assertEqual(coordinator.training.appliance_energy_estimates, {"dishwasher": 0.83})

    async def test_no_stored_section_asks_for_a_refit(self) -> None:
        coordinator = await self._make_coordinator(section=None)

        reason = coordinator.training.adopt_appliance_energy()

        self.assertEqual(reason, "no_stored_estimates")
        self.assertEqual(coordinator.training.appliance_energy_estimates, {})

    async def test_stale_fingerprint_refits_but_keeps_serving_the_old_estimates(self) -> None:
        """Unlike the house profile, a stale fingerprint does not blank the map.

        The entries are per appliance, so the ones that did not change are still
        right; dropping them would push those appliances onto their fixed
        fallback for no reason until the refit lands.
        """
        coordinator = await self._make_coordinator(
            section={"data": {"dishwasher": 0.83}, "fingerprint": "stale"}
        )

        reason = coordinator.training.adopt_appliance_energy()

        self.assertEqual(reason, "config_changed")
        self.assertEqual(coordinator.training.appliance_energy_estimates, {"dishwasher": 0.83})

    async def test_junk_values_in_the_stored_map_are_discarded(self) -> None:
        coordinator = await self._make_coordinator(
            section={
                "data": {
                    "dishwasher": 0.83,
                    "negative": -1.0,
                    "zero": 0,
                    "text": "0.9",
                    "boolean": True,
                },
                "fingerprint": "stale",
            }
        )

        coordinator.training.adopt_appliance_energy()

        self.assertEqual(coordinator.training.appliance_energy_estimates, {"dishwasher": 0.83})

    async def test_the_shared_meter_weights_are_adopted_for_the_live_split(self) -> None:
        # An unlearned member stays None (it takes the others' mean); junk is
        # read as unlearned rather than as a weight.
        coordinator = await self._make_coordinator(
            section={
                "data": {},
                "fingerprint": "stale",
                "shared_meter_weights": {"ac-1": 1.2, "ac-2": None, "ac-3": "x"},
            }
        )

        coordinator.training.adopt_appliance_energy()

        self.assertEqual(
            coordinator.training.shared_meter_weights,
            {"ac-1": 1.2, "ac-2": None, "ac-3": None},
        )

    async def test_a_fixed_appliance_learns_a_record_but_no_estimate(self) -> None:
        coordinator = await self._make_coordinator(
            section=None,
            appliances=[
                {
                    "kind": "generic",
                    "schedulable": True,
                    "id": "pool-pump",
                    "name": "Pool Pump",
                    "controls": {"switch": {"entity_id": "switch.pool_pump"}},
                    "consumption": {
                        "energy_entity_id": "sensor.pool_pump_energy",
                        "power_entity_id": "sensor.pool_pump_power",
                        "projection": {"strategy": "fixed", "hourly_energy_kwh": 0.7},
                    },
                },
            ],
        )

        request = coordinator.training.read_appliance_request()

        self.assertEqual(
            request.subjects,
            (
                DeviceSubject(
                    device_key="sensor.pool_pump_energy",
                    controllable_id="pool-pump",
                    power_entity_id="sensor.pool_pump_power",
                    running_signal=("switch.pool_pump", "switch"),
                ),
            ),
        )

    async def test_projection_uses_stored_values_and_the_fixed_figure_for_the_rest(
        self,
    ) -> None:
        """An untrained appliance projects its configured hourly energy, so it
        degrades rather than disappearing."""
        untrained = {
            **self.DISHWASHER,
            "id": "never-trained",
            "name": "Never trained",
            "controls": {"switch": {"entity_id": "switch.never_trained"}},
        }
        next_slot = REFERENCE_TIME.replace(minute=30, second=0)
        slot_id = schedule_module.format_slot_id(next_slot)
        service = make_forecast_service(
            storage=FakeStorage(
                config={"devices": {"consumers": [self.DISHWASHER, untrained]}},
                schedule_document={
                    "executionEnabled": True,
                    "slotMinutes": 15,
                    "slots": {
                        slot_id: {"dishwasher": {"on": True}, "never-trained": {"on": True}}
                    },
                },
            )
        )
        service.training.appliance_energy_estimates = {"dishwasher": 0.83}
        house = {
            **_make_house_forecast(),
            "series": [
                {"timestamp": next_slot.isoformat(), "nonDeferrable": {"value": 0.5}}
            ],
        }
        await _refresh_bundle(service, house=house)

        projections = await service.get_appliance_projections()

        self.assertEqual(
            {
                appliance_id: [point["energyKwh"] for point in entry["series"]]
                for appliance_id, entry in projections["appliances"].items()
            },
            # A quarter of the hourly figure per 15-minute slot.
            {"dishwasher": [0.2075], "never-trained": [0.3]},
        )

if __name__ == "__main__":
    unittest.main()
