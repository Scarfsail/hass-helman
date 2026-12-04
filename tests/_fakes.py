"""Small shared doubles for Home Assistant-facing unit tests."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest


@contextmanager
def frozen_now(now: datetime) -> Iterator[None]:
    """Hold Home Assistant's clock (``dt_util.now`` and ``utcnow``) at ``now``.

    For ``unittest`` files; pytest files take the ``freeze_now`` fixture.
    """
    from homeassistant.util import dt as dt_util

    def _now(time_zone=None) -> datetime:
        return now.astimezone(time_zone or dt_util.DEFAULT_TIME_ZONE)

    with patch.object(dt_util, "now", _now), patch.object(
        dt_util, "utcnow", lambda: now.astimezone(timezone.utc)
    ):
        yield


@pytest.fixture
def freeze_now() -> Iterator[Any]:
    """``freeze_now(now)`` holds the clock at ``now`` for the rest of the test."""
    with ExitStack() as stack:
        yield lambda now: stack.enter_context(frozen_now(now))


class DummyStore:
    """In-memory replacement for ``homeassistant.helpers.storage.Store``."""

    profile = None

    def __init__(self, hass: Any = None, version: int = 1, key: str = "") -> None:
        self._data: Any = None

    async def async_load(self) -> Any:
        return self._data

    async def async_save(self, data: Any) -> None:
        self._data = data
        self.saved = data

    def async_delay_save(self, data_func: Any, delay: float = 0) -> None:
        """Written at once: what a delayed save writes is what the test reads."""
        self._data = data_func()
        self.saved = self._data


class FakeConnection:
    def __init__(self) -> None:
        self.results: list[tuple[int, Any]] = []
        self.errors: list[tuple[int, str, str]] = []

    def send_result(self, msg_id: int, result: Any) -> None:
        self.results.append((msg_id, result))

    def send_error(self, msg_id: int, code: str, message: str) -> None:
        self.errors.append((msg_id, code, message))


class FakeState:
    def __init__(self, state: str, *, attributes: dict | None = None) -> None:
        self.state = state
        self.attributes = attributes or {}


class FakeStates:
    def __init__(self, states: dict[str, FakeState] | None = None) -> None:
        self._states = {} if states is None else states

    def get(self, entity_id: str) -> FakeState | None:
        return self._states.get(entity_id)


class FakeRecorder:
    """The recorder instance and its reads, over in-memory rows.

    ``states`` maps an entity id to its states in time order (``last_updated``).
    A window read behaves like the real one: rows inside the window, the start
    inclusive and the end exclusive (open when ``None``), led by the state in force
    before the window opens stamped with the window start, as
    ``include_start_time_state`` does. ``statistics``
    maps a period to statistic ids to rows; an id with no rows in the window is
    left out, as the real reader does. ``windows`` records every state read.
    """

    def __init__(
        self,
        states: dict[str, list[Any]] | None = None,
        statistics: dict[str, dict[str, list[dict]]] | None = None,
    ) -> None:
        self.states = {} if states is None else states
        self.statistics = {} if statistics is None else statistics
        self.windows: list[tuple[datetime, datetime]] = []
        self.statistics_calls: list[dict] = []

    async def async_add_executor_job(self, func, *args):
        return func(*args)

    def replay(self, entity_id: str, start: datetime, end: datetime) -> list[Any]:
        states = self.states.get(entity_id, [])
        window = [
            state
            for state in states
            if start <= state.last_updated and (end is None or state.last_updated < end)
        ]
        earlier = [state for state in states if state.last_updated < start]
        if earlier:
            window.insert(
                0,
                SimpleNamespace(
                    state=earlier[-1].state,
                    attributes=getattr(earlier[-1], "attributes", {}),
                    last_updated=start,
                    last_changed=start,
                ),
            )
        return window

    def state_changes_during_period(self, _hass, start, end, entity_id, *_args, **_kwargs):
        self.windows.append((start, end))
        return {entity_id: self.replay(entity_id, start, end)}

    def get_significant_states(self, _hass, start, end, entity_ids, *_args, **_kwargs):
        self.windows.append((start, end))
        return {entity_id: self.replay(entity_id, start, end) for entity_id in entity_ids}

    def statistics_during_period(
        self, _hass, start_time, end_time, statistic_ids, period, _units, _types
    ):
        self.statistics_calls.append({"start": start_time, "end": end_time, "period": period})
        lower, upper = start_time.timestamp(), end_time.timestamp()
        result = {}
        for statistic_id, rows in self.statistics.get(period, {}).items():
            inside = [row for row in rows if lower <= row["start"] < upper]
            if statistic_id in statistic_ids and inside:
                result[statistic_id] = inside
        return result


class FakeBus:
    def __init__(self) -> None:
        self.fired: list[tuple[str, dict]] = []

    def async_fire(self, event_type: str, event_data: dict | None = None) -> None:
        self.fired.append((event_type, dict(event_data or {})))


class FakeServices:
    """Service calls; a finished call shows on its entity, as a blocking call leaves it.

    ``calls`` records ``(domain, service, data, blocking)``. ``error`` makes every
    call raise. A set ``release`` parks every call until the event fires -- a
    stalled or slow service -- and ``entered`` fires once a call is parked.
    ``auto_turn_on = False`` leaves a switch off after ``turn_on``.
    """

    def __init__(self, hass: FakeHass) -> None:
        self._hass = hass
        self.calls: list[tuple[str, str, dict, bool]] = []
        self.error: Exception | None = None
        self.release: asyncio.Event | None = None
        self.entered = asyncio.Event()
        self.auto_turn_on = True

    async def async_call(
        self, domain: str, service: str, data: dict, *, blocking: bool, context=None
    ) -> None:
        if self.error is not None:
            raise self.error
        self.calls.append((domain, service, data, blocking))
        if self.release is not None:
            self.entered.set()
            await self.release.wait()
        state = self._hass.states.get(data.get("entity_id"))
        if state is None:
            return
        if (domain, service) == ("switch", "turn_on"):
            if self.auto_turn_on:
                state.state = "on"
        elif (domain, service) == ("switch", "turn_off"):
            state.state = "off"
        elif (domain, service) == ("climate", "set_hvac_mode"):
            state.state = data["hvac_mode"]
        elif service == "select_option":
            state.state = data["option"]


class FakeConfigEntry:
    """A Helman config entry; ``runtime_data`` is set only when given."""

    def __init__(
        self, entry_id: str = "helman-entry", *, domain: str = "helman", **attrs: Any
    ) -> None:
        self.entry_id = entry_id
        self.domain = domain
        for name, value in attrs.items():
            setattr(self, name, value)


class FakeConfigEntries:
    def __init__(self, entries: list[Any] | None = None) -> None:
        self.entries = list(entries or [])

    def async_entries(self, domain: str | None = None) -> list[Any]:
        return [e for e in self.entries if domain is None or e.domain == domain]

    def async_get_entry(self, entry_id: str) -> Any:
        return next((e for e in self.entries if e.entry_id == entry_id), None)


class FakeHass:
    def __init__(self, states: dict[str, FakeState] | None = None) -> None:
        self.data: dict = {}
        self.config = SimpleNamespace(
            config_dir="/tmp",
            time_zone="Europe/Prague",
            path=lambda *parts: "/".join(("/tmp", *parts)),
        )
        self.states = FakeStates(states)
        self.bus = FakeBus()
        self.services = FakeServices(self)
        self.config_entries = FakeConfigEntries()

    def async_create_task(self, coro):
        return asyncio.create_task(coro)

    def async_create_background_task(self, coro, name):
        return asyncio.create_task(coro, name=name)

    async def async_add_executor_job(self, func, *args):
        return func(*args)

    def verify_event_loop_thread(self, what: str) -> None:
        """Lets the real dispatcher send; the tests run on the loop."""


def loaded_config_entries(coordinator: Any) -> FakeConfigEntries:
    """Config entries holding one Helman entry loaded with ``coordinator``."""
    return FakeConfigEntries([FakeConfigEntry(runtime_data=coordinator)])


def hass_with_coordinator(coordinator: Any, **attrs: Any) -> FakeHass:
    """A hass whose loaded Helman entry carries ``coordinator`` as runtime data."""
    hass = FakeHass()
    hass.config_entries = loaded_config_entries(coordinator)
    for name, value in attrs.items():
        setattr(hass, name, value)
    return hass


def capture_signal(hass: Any, signal: str, entry_id: str = "helman-entry") -> list:
    """Record every payload sent on this entry's ``signal``, through the real dispatcher."""
    from homeassistant.core import callback
    from homeassistant.helpers.dispatcher import async_dispatcher_connect

    from custom_components.helman.const import entry_signal

    sent: list = []
    async_dispatcher_connect(
        hass, entry_signal(signal, entry_id), callback(lambda payload: sent.append(payload))
    )
    return sent


def hold_pipeline(coordinator: Any, pipeline: Any) -> None:
    """Cache ``pipeline`` for the readers that serve it without a key check."""
    from datetime import datetime, timezone

    from custom_components.helman.forecast.service import (
        _PipelineCacheEntry,
        _PipelineCacheKey,
    )

    # A key no live lookup can equal (no real slot starts in year 1), so the
    # entry is well-formed for every reader but never a cache hit.
    never_a_hit = _PipelineCacheKey(
        slot_start=None,
        house_generated_at=None,
        solar_signature=None,
        schedule_sig=(),
        appliance_sig=(),
        effective_sig=None,
    )
    coordinator.forecast._pipeline_cache = (
        None
        if pipeline is None
        else _PipelineCacheEntry(
            key=never_a_hit,
            expires_at=datetime(1, 1, 1, tzinfo=timezone.utc),
            snapshot=pipeline,
        )
    )


def make_coordinator(**overrides):
    """Build a coordinator through its real constructor, then set test state."""
    from custom_components.helman.coordinator import HelmanCoordinator

    hass = overrides.pop("_hass", None)
    storage = overrides.pop("_storage", None)
    entry = overrides.pop("_entry", None)
    if hass is None:
        hass = FakeHass()
    if storage is None:
        storage = FakeStorage(
            schedule_document={"executionEnabled": False, "slotMinutes": 15, "slots": {}}
        )
    if entry is None:
        entry = FakeConfigEntry()
    coordinator = HelmanCoordinator(hass, storage, entry)
    # The schedule lock under its pre-ScheduleService name, for
    # test_coordinator_schedule_execution.py, which is held unchanged and holds
    # the lock around the persist call it reaches on the coordinator.
    coordinator._schedule_lock = coordinator.schedule._lock
    forecast_fields = {
        "_cached_forecast", "_cached_solar_forecast", "_pipeline_cache",
        "_automation_input_bundle", "_grid_price_snapshot_cache",
    }
    for name, value in overrides.items():
        setattr(coordinator.forecast if name in forecast_fields else coordinator, name, value)
    return coordinator


def make_live_tracker(hass: Any, config: dict, *, weights: dict | None = None):
    """A ``LivePowerTracker`` over ``config``, sending on the default entry's signal.

    ``config`` is read live, so a test may edit it in place afterwards.
    """
    from custom_components.helman.live_power import LivePowerTracker

    return LivePowerTracker(
        hass,
        FakeConfigEntry().entry_id,
        read_config=lambda: config,
        read_shared_meter_weights=lambda: weights or {},
    )


def make_optimization_context(
    *,
    now: datetime,
    battery_state: Any = None,
    solar_forecast: dict | None = None,
    import_price_forecast: dict | None = None,
    export_price_forecast: dict | None = None,
    appliance_registry: Any = None,
    when_active_hourly_energy_kwh_by_appliance_id: dict | None = None,
    runtime_hours_by_appliance_id_by_local_date: dict | None = None,
    battery_max_charge_power_kw: float | None = None,
    battery_max_discharge_power_kw: float | None = None,
    battery_charge_efficiency: float | None = None,
    battery_discharge_efficiency: float | None = None,
    day_contexts: dict | None = None,
    condition_met_by_optimizer_id: dict[str, tuple[bool, ...]] | None = None,
    custom_condition_results_by_optimizer_id: dict | None = None,
    appliance_active_by_id: dict[str, bool] | None = None,
    ev_hold_live: Any = None,
):
    """An ``OptimizationContext`` from the flat fields an optimizer reads.

    The context holds the run's input bundle, live inputs and battery settings
    by reference and derives these fields from them; this builds the three
    containers that derive to the values given. ``condition_met_by_optimizer_id``
    is folded from the custom results, so a plain per-group map becomes one
    entry-less group result per bool. The usable capacity is the battery
    state's own ``nominal_capacity_kwh``.
    """
    from custom_components.helman.appliances.state import AppliancesRuntimeRegistry
    from custom_components.helman.automation.compute_inputs import (
        ComputeInputs,
        CustomConditionGroupResult,
        EvHoldLiveState,
    )
    from custom_components.helman.automation.input_bundle import AutomationInputBundle
    from custom_components.helman.automation.snapshot import OptimizationContext
    from custom_components.helman.battery_state import BatteryForecastSettings

    def kw_to_w(value_kw: float | None) -> float | None:
        return None if value_kw is None else value_kw * 1000

    custom_results = dict(custom_condition_results_by_optimizer_id or {})
    for optimizer_id, met_by_group in (condition_met_by_optimizer_id or {}).items():
        custom_results[optimizer_id] = tuple(
            CustomConditionGroupResult(index=index, met=met)
            for index, met in enumerate(met_by_group)
        )
    grid_price_forecast = {}
    if import_price_forecast is not None:
        grid_price_forecast["import"] = import_price_forecast
    if export_price_forecast is not None:
        grid_price_forecast["export"] = export_price_forecast
    return OptimizationContext(
        now=now,
        inputs=AutomationInputBundle(
            original_house_forecast={},
            solar_forecast={} if solar_forecast is None else solar_forecast,
            grid_price_forecast=grid_price_forecast,
            when_active_hourly_energy_kwh_by_appliance_id=(
                when_active_hourly_energy_kwh_by_appliance_id or {}
            ),
            runtime_hours_by_appliance_id_by_local_date=(
                runtime_hours_by_appliance_id_by_local_date or {}
            ),
        ),
        live=ComputeInputs(
            battery_live_state=battery_state,
            appliances_registry=appliance_registry,
            custom_condition_results_by_optimizer_id=custom_results,
            appliance_active_by_id=appliance_active_by_id or {},
            ev_hold_live=ev_hold_live or EvHoldLiveState(),
        ),
        battery=BatteryForecastSettings(
            charge_efficiency=battery_charge_efficiency,
            discharge_efficiency=battery_discharge_efficiency,
            max_charge_power_w=kw_to_w(battery_max_charge_power_kw),
            max_discharge_power_w=kw_to_w(battery_max_discharge_power_kw),
        ),
        appliance_registry=(
            AppliancesRuntimeRegistry()
            if appliance_registry is None
            else appliance_registry
        ),
        day_contexts={} if day_contexts is None else day_contexts,
    )


def _valid_config() -> dict:
    return {
        "energy_nodes": {
            "inverter": _inverter_controllable(),
            "house": {
                "entities": {
                    "power": "sensor.house_power",
                },
                "forecast": {
                    "total_energy_entity_id": "sensor.house_energy_total",
                },
            },
            "solar": {
                "entities": {
                    "power": "sensor.solar_power",
                    "today_energy": "sensor.solar_today",
                },
                "forecast": {
                    "daily_energy_entity_ids": [
                        "sensor.solar_day_1",
                        "sensor.solar_day_2",
                    ],
                    "total_energy_entity_id": "sensor.solar_total",
                },
            },
            "battery": {
                "entities": {
                    "power": "sensor.battery_power",
                    "remaining_energy": "sensor.battery_remaining",
                    "capacity": "sensor.battery_soc",
                    "min_soc": "sensor.battery_min_soc",
                    "max_soc": "sensor.battery_max_soc",
                },
                "forecast": {
                    "charge_efficiency": 0.95,
                    "discharge_efficiency": 0.95,
                    "max_charge_power_w": 5000,
                    "max_discharge_power_w": 5000,
                },
            },
            "grid": {
                "entities": {
                    "power": "sensor.grid_power",
                },
                "forecast": {
                    "sell_price_entity_id": "sensor.grid_sell_price",
                    "import_price_unit": "CZK/kWh",
                    "import_price_windows": [
                        {"start": "00:00", "end": "06:00", "price": 2.5},
                        {"start": "06:00", "end": "00:00", "price": 3.5},
                    ],
                },
            },
        },
        "data_and_learning": {
            "house_consumption": {
                "min_history_days": 14,
                "training_window_days": 56,
            },
            "recent_power_history": {
                "sampling_interval_seconds": 5,
                "samples": 60,
            },
        },
        "devices": {"name_cleaner_regex": r"\s+", "groupings": [
            {
                "id": "rooms",
                "name": "Rooms",
                "groups": [{"id": "garage", "name": "Garage", "short_name": "G"}],
            }
        ], "consumers": [
            {
                "kind": "ev_charger",
                "schedulable": True,
                "id": "garage-ev",
                "name": "Garage EV",
                "groups": {"rooms": "garage"},
                "limits": {
                    "max_charging_power_kw": 11.0,
                },
                "controls": {
                    "charge": {
                        "entity_id": "switch.ev_nabijeni",
                    },
                    "use_mode": {
                        "entity_id": "input_select.ev_use_mode",
                        "values": {
                            "Fast": {"behavior": "fixed_max_power"},
                            "ECO": {"behavior": "surplus_aware"},
                        },
                    },
                    "eco_gear": {
                        "entity_id": "input_select.ev_eco_gear",
                        "values": {
                            "6A": {"min_power_kw": 1.4},
                            "10A": {"min_power_kw": 2.3},
                        },
                    },
                },
                "vehicles": [
                    {
                        "id": "kona",
                        "name": "Kona",
                        "telemetry": {
                            "soc_entity_id": "sensor.kona_soc",
                            "charge_limit_entity_id": "number.kona_charge_limit",
                        },
                        "limits": {
                            "battery_capacity_kwh": 64.0,
                            "max_charging_power_kw": 11.0,
                        },
                    }
                ],
                "consumption": {"energy_entity_id": "sensor.ev_energy_total"},
            }
        ]},
    }


def _inverter_controllable() -> dict:
    return {
        "controls": {
            "mode": {
                "entity_id": "input_select.fv_mode",
                "options": {
                    "normal": "Normal",
                    "charge_to_target_soc": "Charge",
                    "discharge_to_target_soc": "Discharge",
                    "stop_charging": "Stop charging",
                    "stop_discharging": "Stop discharging",
                    "stop_export": "Stop export",
                },
            }
        },
    }


def _generic_appliance(*, strategy: str = "fixed") -> dict:
    appliance = {
        "kind": "generic",
        "schedulable": True,
        "id": "dishwasher",
        "name": "Dishwasher",
        "controls": {
            "switch": {"entity_id": "switch.dishwasher"},
        },
        "consumption": {
            "energy_entity_id": "sensor.dishwasher_energy_total",
            "projection": {
                "strategy": strategy,
                "hourly_energy_kwh": 1.2,
            },
        },
    }
    if strategy == "history_average":
        appliance["consumption"]["projection"]["lookback_days"] = 30
    return appliance


def _climate_appliance(*, strategy: str = "fixed") -> dict:
    appliance = {
        "kind": "climate",
        "schedulable": True,
        "id": "living-room-hvac",
        "name": "Living Room HVAC",
        "controls": {
            "climate": {
                "entity_id": "climate.living_room",
            }
        },
        "consumption": {
            "energy_entity_id": "sensor.living_room_hvac_energy_total",
            "projection": {
                "strategy": strategy,
                "hourly_energy_kwh": 1.5,
            },
        },
    }
    if strategy == "history_average":
        appliance["consumption"]["projection"]["lookback_days"] = 30
    return appliance


def _ac_breaker() -> dict:
    """The live AC breaker: a passive meter owner, four climate children behind it.

    The children have no meter of their own and draw from the breaker's; the
    breaker names a power sensor, which the live split of those children needs.
    """
    children = []
    for index in range(4):
        climate = _climate_appliance(strategy="history_average")
        climate["id"] = f"ac-{index}"
        climate["name"] = f"AC {index}"
        climate["controls"]["climate"]["entity_id"] = f"climate.ac_{index}"
        del climate["consumption"]["energy_entity_id"]
        children.append(climate)
    # A fixed child is allowed too: it still counts toward the divisor.
    children[3]["consumption"]["projection"] = {
        "strategy": "fixed",
        "hourly_energy_kwh": 1.5,
    }
    return {
        "id": "jistic_klimatizace_energy",
        "consumption": {
            "energy_entity_id": "sensor.jistic_klimatizace_energy",
            "power_entity_id": "sensor.jistic_klimatizace_power",
        },
        "children": children,
    }


def _study_breaker(*, plug_power: bool = True) -> dict:
    """A passive breaker with one sub-metered schedulable plug and one meterless lamp."""
    plug = _generic_appliance(strategy="history_average")
    plug["id"] = "study-plug"
    plug["consumption"]["energy_entity_id"] = "sensor.study_plug_energy"
    if plug_power:
        plug["consumption"]["power_entity_id"] = "sensor.study_plug_power"
    return {
        "id": "study",
        "consumption": {
            "energy_entity_id": "sensor.study_energy",
            "power_entity_id": "sensor.study_power",
        },
        "children": [
            plug,
            {"id": "study-lamp", "controls": {"switch": {"entity_id": "switch.lamp"}}},
        ],
    }



#: The kitchen: a metered circuit whose own load is 1.3 kW for one hour, and a
#: meterless dishwasher behind it, learned at 1 kW and running that whole hour,
#: under a 0 % tolerance -- so the dishwasher is handed exactly 1 kWh and
#: 0.3 kWh stays on the circuit's remainder. The tree, the device report and the
#: device-stats record must all agree on that split.
KITCHEN_ENERGY = "sensor.kitchen_energy"
KITCHEN_POWER = "sensor.kitchen_power"
DISHWASHER_SWITCH = "switch.dishwasher"
DISHWASHER_ENERGY = "sensor.helman_share_energy_dishwasher"
DISHWASHER_POWER = "sensor.helman_share_power_dishwasher"
KITCHEN_OWN_KW = 1.3
DISHWASHER_WEIGHTS = {"dishwasher": 1.0}
DISHWASHER_KWH = 1.0
KITCHEN_REMAINDER_KWH = 0.3


def ev_charger_config() -> dict:
    """One schedulable EV charger (``garage-ev``) with one vehicle (``kona``)."""
    return {
        "devices": {"consumers": [
            {
                "kind": "ev_charger",
                "schedulable": True,
                "id": "garage-ev",
                "name": "Garage EV",
                "limits": {
                    "max_charging_power_kw": 11.0,
                },
                "controls": {
                    "charge": {
                        "entity_id": "switch.ev_nabijeni",
                    },
                    "use_mode": {
                        "entity_id": "select.solax_ev_charger_charger_use_mode",
                        "values": {
                            "Fast": {"behavior": "fixed_max_power"},
                            "ECO": {"behavior": "surplus_aware"},
                        },
                    },
                    "eco_gear": {
                        "entity_id": "select.solax_ev_charger_eco_gear",
                        "values": {
                            "6A": {"min_power_kw": 1.4},
                            "10A": {"min_power_kw": 2.3},
                            "16A": {"min_power_kw": 3.7},
                        },
                    },
                },
                "vehicles": [
                    {
                        "id": "kona",
                        "name": "Kona",
                        "telemetry": {
                            "soc_entity_id": "sensor.kona_ev_battery_level",
                            "charge_limit_entity_id": "number.kona_ac_charging_limit",
                        },
                        "limits": {
                            "battery_capacity_kwh": 64.0,
                            "max_charging_power_kw": 11.0,
                        },
                    }
                ],
            }
        ]}
    }


def kitchen_config() -> dict:
    """The kitchen circuit and its meterless dishwasher, under the house."""
    return {
        "data_and_learning": {"recent_power_history": {"samples": 60, "sampling_interval_seconds": 1}},
        "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
        "devices": {
            "consumers": [
                {
                    "id": "kitchen",
                    "name": "Kitchen",
                    "consumption": {
                        "energy_entity_id": KITCHEN_ENERGY,
                        "power_entity_id": KITCHEN_POWER,
                        "children_tolerance_percent": 0,
                    },
                    "children": [
                        {
                            "id": "dishwasher",
                            "name": "Dishwasher",
                            "controls": {"switch": {"entity_id": DISHWASHER_SWITCH}},
                        }
                    ],
                }
            ]
        },
    }


REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:07:00+01:00")
CURRENT_SLOT_ID = "2026-03-20T21:00:00+01:00"

def _domains_payload(kind: str, target_soc: int | None = None) -> dict:
    inverter = {"kind": kind}
    if target_soc is not None:
        inverter["targetSoc"] = target_soc
    return {
        "inverter": inverter,
    }


class FakeStorage:
    def __init__(
        self,
        *,
        schedule_document: dict,
        config: dict | None = None,
        forecast_snapshot: dict | None = None,
    ) -> None:
        self.config = config or {}
        self.schedule_document = schedule_document
        self.forecast_snapshot = forecast_snapshot
        self.saved_schedule_documents: list[dict] = []

    async def async_save_schedule_document(self, schedule_document: dict) -> None:
        self.schedule_document = schedule_document
        self.saved_schedule_documents.append(schedule_document)


class FakeExecutor:
    def __init__(self) -> None:
        self.is_running = True
        self.events: list[str] = []
        self.start_calls = 0
        self.stop_calls = 0
        self.unload_calls = 0
        self.reset_runtime_calls = 0
        self.reconcile_calls: list[str] = []
        self.requested_reconciles: list[str] = []
        self.restore_calls: list[str] = []
        self.reconcile_error: Exception | None = None
        self.restore_error: Exception | None = None
        from custom_components.helman.scheduling.runtime_status import (
            ScheduleExecutionStatus,
        )
        self.execution_status = ScheduleExecutionStatus()
        self.get_status_calls = 0

    async def async_start(self) -> None:
        self.events.append("start")
        self.start_calls += 1

    async def async_stop(self) -> None:
        self.events.append("stop")
        self.stop_calls += 1

    async def async_unload(self) -> None:
        self.events.append("unload")
        self.unload_calls += 1

    async def async_reconcile_and_wait(self, *, reason: str) -> None:
        self.events.append(f"reconcile:{reason}")
        self.reconcile_calls.append(reason)
        if self.reconcile_error is not None:
            raise self.reconcile_error

    def request_reconcile(self, *, reason: str) -> None:
        self.events.append(f"request_reconcile:{reason}")
        self.requested_reconciles.append(reason)

    async def async_restore_normal(self, *, reason: str) -> None:
        self.events.append(f"restore:{reason}")
        self.restore_calls.append(reason)
        if self.restore_error is not None:
            raise self.restore_error

    def get_execution_status(self):
        self.events.append("get_execution_status")
        self.get_status_calls += 1
        return self.execution_status

    def reset_runtime(self) -> None:
        self.events.append("reset_runtime")
        self.reset_runtime_calls += 1

    def clear_appliance_memories(self) -> None:
        self.events.append("clear_appliance_memories")


def _bias_service_config(
    cfg,
    *,
    house=None,
    grid_import=None,
    grid_export=None,
    battery_charge=None,
    battery_discharge=None,
    price=None,
    soc=None,
    soc_bounds=None,
    carved=(),
    scheduled=(),
):
    """A service's real config document for inspector fixtures."""
    forecast = {}
    if price is not None:
        forecast = {
            "import_price_unit": price.unit,
            "import_price_windows": [
                {
                    "start": f"{w.start_minutes // 60:02d}:{w.start_minutes % 60:02d}",
                    "end": f"{w.end_minutes // 60:02d}:{w.end_minutes % 60:02d}",
                    "price": w.price,
                }
                for w in price.windows
            ],
        }
    devices = []
    for consumer in carved:
        ids = consumer.get("ids", [])
        device = {
            "name": consumer.get("label"),
            "consumption": {"energy_entity_id": consumer.get("energy_entity_id")},
        }
        if len(ids) <= 1:
            device.update(schedulable=True)
            if ids:
                device["id"] = ids[0]
        else:
            device["children"] = [{"id": key, "schedulable": True} for key in ids]
        device.setdefault("children", []).extend(
            {"consumption": {"energy_entity_id": meter}}
            for meter in consumer.get("metered_children", [])
        )
        devices.append(device)
    for consumer in scheduled:
        devices.append(
            {
                "id": consumer.get("id"),
                "name": consumer.get("label"),
                "schedulable": True,
                "consumption": {"energy_entity_id": consumer.get("energy_entity_id")},
            }
        )
    battery_entities = {
        "today_charge_energy": battery_charge,
        "today_discharge_energy": battery_discharge,
    }
    if soc is not None:
        battery_entities.update(
            capacity=soc,
            remaining_energy="sensor.remaining",
            min_soc="sensor.min_soc",
            max_soc="sensor.max_soc",
        )
    if soc_bounds is not None:
        battery_entities.update(min_soc=soc_bounds[0], max_soc=soc_bounds[1])
    return {
        "devices": {"consumers": devices},
        "data_and_learning": {
            "solar_bias": {"total_energy_entity_id": cfg.total_energy_entity_id}
        },
        "energy_nodes": {
            "solar": {
                "forecast": {"daily_energy_entity_ids": cfg.daily_energy_entity_ids}
            },
            "house": {"forecast": {"total_energy_entity_id": house}},
            "grid": {
                "entities": {"today_import": grid_import, "today_export": grid_export},
                "forecast": forecast,
            },
            "battery": {"entities": battery_entities},
        },
    }


class FakeInspectorLiveSources:
    """Fake implementing InspectorLiveSources protocol for inspector tests."""

    def __init__(
        self,
        *,
        canonical_solar_forecast: Any = None,
        battery_forecast: Any = None,
        house_forecast_snapshot: Any = None,
        house_forecast_composition: Any = None,
        house_device_consumers: Any = None,
        battery_soc_bounds: Any = None,
        grid_price_snapshot: Any = None,
    ) -> None:
        self._canonical_solar_forecast = canonical_solar_forecast
        self._battery_forecast = battery_forecast
        self._house_forecast_snapshot = house_forecast_snapshot
        self._house_forecast_composition = house_forecast_composition
        self._house_device_consumers = house_device_consumers
        self._battery_soc_bounds = battery_soc_bounds
        self._grid_price_snapshot = grid_price_snapshot

    async def canonical_solar_forecast(
        self, *, reference_time: datetime
    ) -> dict[str, Any] | None:
        target = self._canonical_solar_forecast
        if target is None:
            return None
        if callable(target):
            try:
                res = target(reference_time=reference_time)
            except TypeError:
                res = target()
        else:
            res = target
        if asyncio.iscoroutine(res):
            return await res
        return res

    async def battery_forecast(self) -> dict[str, Any] | None:
        target = self._battery_forecast
        if target is None:
            return None
        res = target() if callable(target) else target
        if asyncio.iscoroutine(res):
            return await res
        return res

    def house_forecast_snapshot(self) -> dict[str, Any] | None:
        target = self._house_forecast_snapshot
        if target is None:
            return None
        return target() if callable(target) else target

    def house_forecast_composition(self) -> dict[str, Any] | None:
        target = self._house_forecast_composition
        if target is None:
            return None
        return target() if callable(target) else target

    async def house_device_consumers(self) -> list[dict[str, Any]]:
        target = self._house_device_consumers
        if target is None:
            return []
        res = target() if callable(target) else target
        if asyncio.iscoroutine(res):
            return await res
        return res

    def battery_soc_bounds(self) -> tuple[float, float] | None:
        target = self._battery_soc_bounds
        if target is None:
            return None
        return target() if callable(target) else target

    def grid_price_snapshot(
        self, reference_time: datetime | None = None
    ) -> dict[str, Any]:
        target = self._grid_price_snapshot
        if target is None:
            return {}
        if callable(target):
            try:
                res = target(reference_time=reference_time)
            except TypeError:
                res = target()
            return res or {}
        return target or {}



#: The entities ``ev_hold_config`` names.
EV_HOLD_SOLAR = "sensor.solar_power"


def ev_charger_power_entity(charger_id: str) -> str:
    return f"sensor.{charger_id}_power"


def ev_hold_config(
    *,
    chargers: tuple[str, ...] = ("ev_a",),
    sensor_grace_seconds: int = 60,
    conditions: list[dict] | None = None,
) -> dict:
    """A config with measured EV chargers, a solar power sensor and one EV hold."""
    return {
        "energy_nodes": {"solar": {"entities": {"power": EV_HOLD_SOLAR}}},
        "devices": {
            "consumers": [
                {
                    "id": charger_id,
                    "kind": "ev_charger",
                    "consumption": {"power_entity_id": ev_charger_power_entity(charger_id)},
                }
                for charger_id in chargers
            ]
        },
        "automation": {
            "system_optimizers": [
                {
                    "id": "ev-hold",
                    "kind": "battery_hold_while_ev_charging",
                    "params": {
                        "ev_chargers": [{"controllable_id": charger_id} for charger_id in chargers],
                        "sensor_grace_seconds": sensor_grace_seconds,
                    },
                    "conditions": conditions or [{}],
                }
            ]
        },
    }


def power_state(value: Any, when: datetime, unit: str = "W") -> SimpleNamespace:
    """A power sensor's state as Home Assistant reports it."""
    return SimpleNamespace(
        state=str(value), attributes={"unit_of_measurement": unit}, last_updated=when
    )


class EvHoldHarness:
    """An ``EvHoldWatcher`` over a fake ``hass``, recording its listeners and re-plan requests.

    ``request_replan`` defaults to appending each request's reason to
    ``requests``; pass the trigger coordinator's to see real coalescing.
    """

    def __init__(
        self,
        config: dict,
        states: dict[str, FakeState] | None = None,
        *,
        request_replan: Any = None,
    ) -> None:
        from custom_components.helman.automation.config import read_automation_config
        from custom_components.helman.automation.ev_hold_watcher import EvHoldWatcher

        self.config = config
        self.hass = FakeHass(states)
        self.requests: list[str] = []
        self.tracked: list[list[str]] = []
        self.removed: list[list[str]] = []
        self.watcher = EvHoldWatcher(
            self.hass,
            read_config=lambda: self.config,
            read_automation_config=lambda: read_automation_config(self.config),
            request_replan=request_replan or self._request,
        )

    async def _request(self, *, reason: str) -> None:
        self.requests.append(reason)

    def _track(self, _hass: Any, entity_ids: list[str], _action: Any):
        self.tracked.append(list(entity_ids))
        return lambda: self.removed.append(list(entity_ids))

    async def setup(self) -> None:
        from unittest.mock import patch

        from custom_components.helman.automation import ev_hold_watcher

        with patch.object(
            ev_hold_watcher, "async_track_state_change_event", side_effect=self._track
        ):
            await self.watcher.async_setup()

    async def event(self, entity_id: str, value: Any, when: datetime, unit: str = "W") -> None:
        """A state change, and a turn of the loop for the request it may start."""
        self.watcher._on_state_changed(
            SimpleNamespace(
                data={"entity_id": entity_id, "new_state": power_state(value, when, unit)}
            )
        )
        await asyncio.sleep(0)

    def publish(self, live: Any, condition_met: tuple[bool, ...] | None = None) -> None:
        """Record a successful run that read ``live`` as its inputs."""
        self.watcher.record_plan(
            SimpleNamespace(
                context=SimpleNamespace(
                    ev_hold_live=live,
                    condition_met_by_optimizer_id=(
                        {} if condition_met is None else {"ev-hold": condition_met}
                    ),
                )
            )
        )
