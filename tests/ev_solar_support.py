"""A live ``EvSolarWatcher`` driven the way Home Assistant and the executor drive it (#917)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import replace
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

from _fakes import (
    EV_SOLAR_CHARGER_POWER,
    FakeConfigEntries,
    FakeConfigEntry,
    FakeDevices,
    FakeHass,
    FakeState,
    FakeStateTracker,
    FakeStorage,
    _inverter_controllable,
    advance,
    ev_solar_config,
    running_coordinator,
)

SOLAR = "sensor.solar_power"
HOUSE = "sensor.house_power"
BATTERY_SOC = "sensor.battery_soc"
MAX_SOC = "sensor.battery_max_soc"
CHARGE_SWITCH = "switch.ev_nabijeni"
CAR_SOC = "sensor.kona_soc"
CHARGE_LIMIT = "number.kona_charge_limit"
RUN_MODE = "sensor.ev_run_mode"
USE_MODE = "input_select.ev_use_mode"
ECO_GEAR = "input_select.ev_eco_gear"
INVERTER_MODE = "input_select.fv_mode"
CHARGER_ID = "garage-ev"

START = datetime.fromisoformat("2026-03-20T11:00:00+01:00")


def solar_states(**overrides: str) -> dict[str, FakeState]:
    """A sunny noon: 4 kW of sun, 500 W of house, a full battery and a waiting car."""
    values = {
        SOLAR: "4000",
        HOUSE: "500",
        EV_SOLAR_CHARGER_POWER: "0",
        BATTERY_SOC: "100",
        "sensor.battery_min_soc": "10",
        MAX_SOC: "100",
        CHARGE_SWITCH: "off",
        CAR_SOC: "40",
        CHARGE_LIMIT: "80",
        RUN_MODE: "Preparing",
        **overrides,
    }
    return {entity_id: FakeState(value) for entity_id, value in values.items()}


def run_mode_telemetry() -> dict[str, Any]:
    """The charger's SolaX profile telemetry, with only its run mode."""
    from custom_components.helman.vendors.solax_ev_charger import PROFILE

    return {CHARGER_ID: SimpleNamespace(profile=PROFILE, entities={"run_mode": RUN_MODE})}


class EvSolarHarness:
    """The watcher over fake states, with a clock, a plan and the executor's reports.

    ``replans`` and ``reconciles`` hold the reasons requested so far. Time only
    moves through :meth:`wait`, which evaluates every 30 seconds as the
    executor's tick does and plans again at each slot boundary.
    """

    def __init__(
        self,
        test: Any,
        *,
        config: dict | None = None,
        now: datetime = START,
        states: dict[str, str] | None = None,
        **params: Any,
    ) -> None:
        from homeassistant.util import dt as dt_util

        from custom_components.helman.appliances.config import (
            build_appliances_runtime_registry,
        )
        from custom_components.helman.automation import ev_solar_watcher
        from custom_components.helman.automation.config import read_automation_config

        self.now = now
        self.config = config or ev_solar_config(**params)
        self.hass = FakeHass(solar_states(**(states or {})))
        self.tracker = FakeStateTracker(self.hass)
        self.replans: list[str] = []
        self.reconciles: list[str] = []
        self.registry = build_appliances_runtime_registry(self.config)
        self.basis_changes: dict[str, Any] = {}
        test.enterContext(patch.object(dt_util, "now", lambda time_zone=None: self.now))
        test.enterContext(self.tracker.patched(ev_solar_watcher))

        async def request_replan(*, reason: str) -> None:
            self.replans.append(reason)

        self.watcher = ev_solar_watcher.EvSolarWatcher(
            self.hass,
            read_config=lambda: self.config,
            read_automation_config=lambda: read_automation_config(self.config),
            read_registry=lambda: self.registry,
            read_telemetry=run_mode_telemetry,
            request_replan=request_replan,
            request_reconcile=lambda *, reason: self.reconciles.append(reason),
        )

    async def setup(self, *, stored_charge: Any = None, execution_enabled: bool = True) -> Any:
        """Set up and let the executor look at the charger; returns what it takes over."""
        await self.watcher.async_setup(
            execution_enabled=execution_enabled, stored_charge=stored_charge
        )
        return self.first_reconcile()

    def first_reconcile(self, *, slot_is_users: bool = False) -> Any:
        takeover = self.watcher.take_over_at_startup(
            self.now, slot_is_users=lambda _charger_id: slot_is_users
        )
        self.watcher.evaluate(self.now)
        return takeover

    async def ready(self, **basis_changes: Any) -> "EvSolarHarness":
        """Set up, planned, and the two minutes of surplus a start needs behind it."""
        await self.setup()
        self.basis_changes = basis_changes
        await self.plan()
        await self.wait(120)
        self.forget_requests()
        return self

    async def charging(self, **basis_changes: Any) -> "EvSolarHarness":
        await self.ready(**basis_changes)
        await self.start()
        self.forget_requests()
        return self

    def forget_requests(self) -> None:
        self.replans.clear()
        self.reconciles.clear()

    async def plan(self, *, live: Any = None, **changes: Any) -> None:
        """A successful run from the present live state, or from an earlier ``live`` one.

        A slot's change given as a tuple holds one value per slot of the basis.
        """
        from custom_components.helman.automation.config import read_automation_config
        from custom_components.helman.automation.optimizers.ev_solar_charging import (
            resolve_solar_charge_target,
            startup_basis,
        )

        self.basis_changes.update(changes)
        optimizer = read_automation_config(self.config).appliance_optimizers[0]
        target = resolve_solar_charge_target(
            optimizer, appliance_registry=self.registry, path="automation"
        )
        basis = startup_basis(target, optimizer, self.now)
        slot_changes = {
            key: value
            for key, value in self.basis_changes.items()
            if key in ("stop_export", "price_ok", "user_owned")
        }
        basis = replace(
            basis,
            slots=tuple(
                replace(
                    slot,
                    **{
                        key: value[index] if isinstance(value, tuple) else value
                        for key, value in slot_changes.items()
                    },
                )
                for index, slot in enumerate(basis.slots)
            ),
            **{
                "battery_capacity_kwh": 10.0,
                "surplus_by_bucket": (),
                **{
                    key: value
                    for key, value in self.basis_changes.items()
                    if key not in slot_changes
                },
            },
        )
        self.watcher.record_plan(basis, live or self.watcher.snapshot(self.now))
        self.watcher.check_after_run(self.now, recorded=True)
        await asyncio.sleep(0)

    async def wait(self, seconds: float, *, plan: bool = True) -> None:
        end = self.now + timedelta(seconds=seconds)
        while self.now < end:
            before = self.now
            self.now = min(self.now + timedelta(seconds=30), end)
            self.watcher.evaluate(self.now)
            if plan and (before.hour, before.minute // 15) != (
                self.now.hour,
                self.now.minute // 15,
            ):
                await self.plan()
        await asyncio.sleep(0)

    async def set(self, entity_id: str, value: Any) -> None:
        self.tracker.change(entity_id, str(value))
        await asyncio.sleep(0)

    # -- what the executor does --------------------------------------------------

    async def start(self) -> None:
        """A start the charger accepts."""
        self.watcher.start_issued(CHARGER_ID, solar=True)
        await self.set(RUN_MODE, "Charging")
        await self.set(CHARGE_SWITCH, "on")
        self.watcher.start_finished(CHARGER_ID, solar=True, ok=True)

    async def refuse_start(self) -> None:
        self.watcher.start_issued(CHARGER_ID, solar=True)
        self.watcher.start_finished(CHARGER_ID, solar=True, ok=False)
        await self.stop()

    async def stop(self, *, ok: bool = True) -> None:
        self.watcher.stop_issued(CHARGER_ID)
        if ok:
            await self.set(CHARGE_SWITCH, "off")
        self.watcher.stop_finished(CHARGER_ID, ok=ok)

    @property
    def session(self) -> str:
        return self.watcher.snapshot(self.now).session

    @property
    def may(self) -> tuple[bool, bool]:
        """``(start, stay)``."""
        return self.watcher.permit.may_start, self.watcher.permit.may_stay

    @property
    def reason(self) -> str:
        return self.watcher.permit.reason


SOLAR_ACTION = {"charge": True, "vehicleId": "kona", "useMode": "ECO", "ecoGear": "6A"}


def solar_schedule(*slot_ids: str, execution_enabled: bool = True) -> dict[str, Any]:
    """A stored schedule whose slots hold the solar optimizer's own action."""
    from custom_components.helman.const import EV_SOLAR_CHARGING_KIND

    return {
        "executionEnabled": execution_enabled,
        "slotMinutes": 15,
        "slots": {
            slot_id: {
                CHARGER_ID: {
                    **SOLAR_ACTION,
                    "setBy": "automation",
                    "optimizer": EV_SOLAR_CHARGING_KIND,
                }
            }
            for slot_id in slot_ids
        },
    }


class SolarExecution:
    """The real coordinator, planning and executing a solar charge.

    The watcher, trigger coordinator, runner, optimizer, schedule store and
    executor are real; only the forecast is left out, so no slot is ever
    expected to have a surplus. Runs under ``run_in_fake_time``: time is the
    loop's, the executor's own 30 second interval ticks, and a charger call
    changes the switch as a device does.
    """

    def __init__(self, hass: FakeHass, storage: FakeStorage) -> None:
        self.coordinator: Any = None
        self.hass = hass
        self.devices: FakeDevices = hass.services
        self.storage = storage
        #: Every run raises while set.
        self.planning_fails = False
        self._skip = 0
        self._inverter_waits = asyncio.Event()
        self._inverter_goes_on = asyncio.Event()

    async def wait(self, seconds: float) -> None:
        await advance(seconds)

    async def wait_until(self, clock: str) -> None:
        """Until ``HH:MM:SS`` of the day."""
        from homeassistant.util import dt as dt_util

        now = dt_util.now()
        hour, minute, second = map(int, clock.split(":"))
        await advance(
            (now.replace(hour=hour, minute=minute, second=second, microsecond=0) - now)
            .total_seconds()
        )

    async def start_charging(self) -> "SolarExecution":
        """Plan, and wait for the two minutes of surplus and the start they permit."""
        await self.plan()
        await self.wait(125)
        assert self.is_charging, "the solar charge did not start"
        self.forget_calls()
        return self

    async def start_behind_the_inverter(self) -> None:
        """As far as the reconcile that starts the charge, parked in its inverter call."""
        self.fail_inverter()
        await self.set_slot(slot_id_at(START), inverter={"kind": "stop_charging"})
        # Permitted at the tick after two minutes, planned half a second later.
        await self.wait_until("11:02:00")
        await self.wait(0.2)
        self.block_inverter()
        await self.wait(1)
        assert self.inverter_is_blocked and self.slot(slot_id_at(START))[CHARGER_ID]
        self.forget_calls()

    def fail_inverter(self) -> None:
        """Every inverter call fails, so each reconcile sends it again."""
        self.devices.on_call[INVERTER_MODE] = fail

    def block_inverter(self) -> None:
        """The next inverter calls wait for ``release_inverter``."""

        async def wait_for_release() -> None:
            self._inverter_waits.set()
            await self._inverter_goes_on.wait()

        self.devices.on_call[INVERTER_MODE] = wait_for_release

    @property
    def inverter_is_blocked(self) -> bool:
        return self._inverter_waits.is_set()

    async def release_inverter(self) -> None:
        self._inverter_goes_on.set()
        await self.wait(1)

    def fail_stops(self, count: int, *, switch: str = CHARGE_SWITCH) -> None:
        """The next ``count`` stops of the charger fail."""
        left = [count]

        def fail_a_stop() -> None:
            if self.devices.calls[-1][1] == "turn_off" and left[0]:
                left[0] -= 1
                fail()

        self.devices.on_call[switch] = fail_a_stop

    async def set(self, entity_id: str, value: Any) -> None:
        """An entity changes on its own, and everything that sets off runs."""
        self.devices.tracker.change(entity_id, str(value))
        await self.wait(1)

    async def add_charging_switch(self) -> None:
        """Helman's own switch of the profiled charger, added as its platform does.

        Its state is the entity's own, and a call to it reaches the entity.
        """
        from custom_components.helman import switch as switch_module

        added: list[Any] = []
        with self.devices.tracker.patched(switch_module):
            await switch_module.async_setup_entry(
                self.hass, FakeConfigEntry(runtime_data=self.coordinator), added.extend
            )
            [switch] = [
                entity
                for entity in added
                if isinstance(entity, switch_module.HelmanEvChargingSwitch)
            ]
            switch.hass = self.hass
            await switch.async_added_to_hass()

        def write_state() -> None:
            state = ("on" if switch.is_on else "off") if switch.available else "unavailable"
            self.devices.tracker.change(switch.entity_id, state)

        def call() -> Any:
            service = self.devices.calls[-1][1]
            return switch.async_turn_on() if service == "turn_on" else switch.async_turn_off()

        switch.async_write_ha_state = write_state
        self.devices.on_call[switch.entity_id] = call
        # The fake device behind the call reports nothing on its own.
        self.devices.drops[switch.entity_id] = float("inf")
        write_state()

    async def plan(self) -> Any:
        result = await self.coordinator.run_automation(reason="test")
        await self.wait(0.01)
        return result

    async def set_slot(self, slot_id: str, **controllables: dict) -> None:
        """The user edits a slot."""
        from custom_components.helman.scheduling.schedule import ScheduleSlot

        await self.coordinator.set_schedule(
            slots=[
                ScheduleSlot(
                    id=slot_id,
                    controllables=controllables,
                )
            ],
            set_by="user",
        )
        await self.wait(1)

    async def restore(self) -> None:
        await self.coordinator.schedule.executor.async_restore_normal(reason="test")

    def forget_calls(self) -> None:
        self._skip = len(self.devices.calls)

    @property
    def charger_calls(self) -> list[str]:
        """What was sent to the charger since ``forget_calls``: on, off or an option."""
        names = {"turn_on": "on", "turn_off": "off"}
        return [
            data.get("option") or names[service]
            for _domain, service, data, _blocking in self.devices.calls[self._skip :]
            if data["entity_id"] in (CHARGE_SWITCH, USE_MODE, ECO_GEAR)
        ]

    @property
    def is_charging(self) -> bool:
        return self.hass.states.get(CHARGE_SWITCH).state == "on"

    def slot(self, slot_id: str) -> dict[str, Any]:
        return self.storage.schedule_document["slots"].get(slot_id, {})


@asynccontextmanager
async def solar_execution(
    *,
    start: datetime = START,
    states: dict[str, str] | None = None,
    missing: tuple[str, ...] = (),
    schedule: dict[str, Any] | None = None,
    config: dict | None = None,
    entries: tuple[Any, ...] = (),
) -> AsyncIterator[SolarExecution]:
    """A set up coordinator at ``start``; ``missing`` entities do not exist yet.

    ``entries`` are the config entries a hardware profile binds to.
    """
    from homeassistant.util import dt as dt_util

    from custom_components.helman import coordinator as coordinator_module
    from custom_components.helman.automation import ev_hold_watcher, ev_solar_watcher
    from custom_components.helman.automation.input_bundle import AutomationInputBundle
    from custom_components.helman.forecast.service import ForecastService

    options = list(_inverter_controllable()["controls"]["mode"]["options"].values())
    entities = solar_states(
        **{INVERTER_MODE: "Normal", USE_MODE: "Fast", ECO_GEAR: "10A", **(states or {})}
    )
    entities[INVERTER_MODE].attributes["options"] = options
    entities[USE_MODE].attributes["options"] = ["Fast", "ECO"]
    entities[ECO_GEAR].attributes["options"] = ["6A", "10A"]
    for entity_id in missing:
        del entities[entity_id]
    hass = FakeHass(entities)
    hass.config_entries = FakeConfigEntries(list(entries))
    devices = hass.services = FakeDevices(hass)
    storage = FakeStorage(
        schedule_document=schedule or solar_schedule(), config=config or ev_solar_config()
    )
    # Its use is learned from the recorder, which is not there.
    storage.config["devices"]["consumers"][0].get("consumption", {}).pop(
        "energy_entity_id", None
    )
    loop = asyncio.get_running_loop()
    opened_at = loop.time()
    bundle = AutomationInputBundle(
        original_house_forecast={},
        solar_forecast={},
        grid_price_forecast={},
        when_active_hourly_energy_kwh_by_appliance_id={},
    )

    execution = SolarExecution(hass, storage)

    def build_snapshot(**kwargs: Any) -> Any:
        if execution.planning_fails:
            raise RuntimeError("no plan")
        return snapshot_without_forecast(**kwargs)

    async def no_forecast(self: Any, **_kwargs: Any) -> None:
        """Plans are the test's to run, and those the watcher asks for."""

    with (
        patch.object(
            dt_util,
            "now",
            lambda time_zone=None: start + timedelta(seconds=loop.time() - opened_at),
        ),
        patch.object(coordinator_module, "build_automation_snapshot", build_snapshot),
        patch.object(ForecastService, "get_automation_input_bundle", lambda self: bundle),
        patch.object(ForecastService, "async_refresh", no_forecast),
        patch.object(ForecastService, "start_refresh_timer", lambda self: None),
        devices.tracker.patched(ev_hold_watcher),
        devices.tracker.patched(ev_solar_watcher),
    ):
        async with running_coordinator(_hass=hass, _storage=storage) as coordinator:
            execution.coordinator = coordinator
            yield execution


def slot_id_at(when: datetime) -> str:
    from custom_components.helman.scheduling.schedule import (
        build_horizon_start,
        format_slot_id,
    )

    return format_slot_id(build_horizon_start(when))


def fail() -> None:
    from homeassistant.exceptions import HomeAssistantError

    raise HomeAssistantError("refused")


def snapshot_without_forecast(
    *,
    config: dict,
    control_config: Any,
    appliances_registry: Any,
    schedule_document: Any,
    input_bundle: Any,
    reference_time: datetime,
    compute_inputs: Any,
    day_contexts: Any = None,
) -> Any:
    """Built straight from the run's live inputs: every forecast is empty."""
    from custom_components.helman.automation.snapshot import (
        OptimizationContext,
        OptimizationSnapshot,
    )
    from custom_components.helman.battery_state import BatteryForecastSettings

    empty = {"status": "available", "series": []}
    return OptimizationSnapshot(
        schedule=schedule_document,
        adjusted_house_forecast=empty,
        battery_forecast=empty,
        grid_forecast=empty,
        context=OptimizationContext(
            now=reference_time,
            inputs=input_bundle,
            live=compute_inputs,
            battery=BatteryForecastSettings(1.0, 1.0, None, None),
            appliance_registry=appliances_registry,
            day_contexts=day_contexts or {},
        ),
    )
