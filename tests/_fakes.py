"""Small shared doubles for Home Assistant-facing unit tests."""

from __future__ import annotations

import asyncio
import os
import selectors
from collections.abc import Iterator
from copy import deepcopy
from contextlib import ExitStack, asynccontextmanager, contextmanager
from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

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

    def set(self, entity_id: str, state: FakeState) -> None:
        """Replace an entity's state, as a state change would."""
        self._states[entity_id] = state

    def remove(self, entity_id: str) -> None:
        self._states.pop(entity_id, None)


class FakeStateTracker:
    """Stands in for ``async_track_state_change_event`` over ``hass.states``.

    ``patched(module)`` routes the module's subscriptions here; ``change`` sets
    an entity's state and tells the listeners tracking it, as Home Assistant
    does. ``tracked`` and ``removed`` record each subscription's entity ids.
    """

    def __init__(self, hass: Any) -> None:
        self._hass = hass
        self._listeners: list[tuple[list[str], Any]] = []
        self.tracked: list[list[str]] = []
        self.removed: list[list[str]] = []

    def track(self, _hass: Any, entity_ids: Any, action: Any) -> Any:
        listener = (list(entity_ids), action)
        self._listeners.append(listener)
        self.tracked.append(listener[0])

        def remove() -> None:
            self._listeners.remove(listener)
            self.removed.append(listener[0])

        return remove

    @contextmanager
    def patched(self, module: Any) -> Iterator[None]:
        with patch.object(module, "async_track_state_change_event", self.track):
            yield

    def change(self, entity_id: str, state: str) -> None:
        current = self._hass.states.get(entity_id)
        attributes = None if current is None else current.attributes
        self._hass.states.set(entity_id, FakeState(state, attributes=attributes))
        event = SimpleNamespace(
            data={
                "entity_id": entity_id,
                "old_state": current,
                "new_state": self._hass.states.get(entity_id),
            }
        )
        for entity_ids, action in list(self._listeners):
            if entity_id in entity_ids:
                action(event)


class FakeRecorder:
    """The recorder instance and its reads, over in-memory rows.

    ``states`` maps an entity id to its states in time order (``last_updated``).
    A window read behaves like the real one: rows inside the window, the start
    inclusive and the end exclusive (open when ``None``), led by the state in force
    before the window opens stamped with the window start, as
    ``include_start_time_state`` does. As the real one does,
    ``state_changes_during_period`` leaves out a row whose ``last_changed`` says
    only its attributes moved. ``statistics``
    maps a period to statistic ids to rows; an id with no rows in the window is
    left out, as the real reader does. ``windows`` records every state read,
    ``state_reads`` the entity ids each one asked for, and ``statistics_calls``
    every statistics read with its ids.
    """

    def __init__(
        self,
        states: dict[str, list[Any]] | None = None,
        statistics: dict[str, dict[str, list[dict]]] | None = None,
    ) -> None:
        self.states = {} if states is None else states
        self.statistics = {} if statistics is None else statistics
        self.windows: list[tuple[datetime, datetime]] = []
        self.state_reads: list[str] = []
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
                    entity_id=entity_id,
                    state=earlier[-1].state,
                    attributes=getattr(earlier[-1], "attributes", {}),
                    last_updated=start,
                    last_changed=start,
                ),
            )
        return window

    def state_changes_during_period(self, _hass, start, end, entity_id, *_args, **_kwargs):
        self.windows.append((start, end))
        self.state_reads.append(entity_id)
        return {
            entity_id: [
                state
                for state in self.replay(entity_id, start, end)
                if getattr(state, "last_changed", state.last_updated) == state.last_updated
            ]
        }

    def get_significant_states(self, _hass, start, end, entity_ids, *_args, **_kwargs):
        self.windows.append((start, end))
        self.state_reads.extend(entity_ids)
        return {entity_id: self.replay(entity_id, start, end) for entity_id in entity_ids}

    def statistics_during_period(
        self, _hass, start_time, end_time, statistic_ids, period, _units, _types
    ):
        self.statistics_calls.append(
            {
                "start": start_time,
                "end": end_time,
                "period": period,
                "statistic_ids": set(statistic_ids),
            }
        )
        lower, upper = start_time.timestamp(), end_time.timestamp()
        result = {}
        for statistic_id, rows in self.statistics.get(period, {}).items():
            inside = [row for row in rows if lower <= row["start"] < upper]
            if statistic_id in statistic_ids and inside:
                result[statistic_id] = inside
        return result


class FakeCircuit:
    """The recorded history of a metered circuit and the lights on it.

    Times are seconds from ``start``. A light's level is ``0`` for off,
    ``True`` for on without a brightness, a fraction for a dimmed one and
    ``None`` for ``unavailable``; the meter follows a second after every change,
    and like the recorder it keeps changed readings only.
    """

    def __init__(self, start: datetime) -> None:
        self.start = start
        self._loads: list[list[tuple[float, float]]] = []

    def load(self, *changes: tuple[float, float]) -> None:
        """Something else on the circuit: ``(seconds, watts from then on)``."""
        self._loads.append(sorted((at + 1.0 if at else 0.0, watts) for at, watts in changes))

    def light(self, full_w: float, *levels: tuple[float, float | bool | None]) -> list[Any]:
        """A light drawing ``full_w`` at full brightness; its recorded states."""
        self.load(*((at, full_w * (level or 0.0)) for at, level in levels))
        states: list[Any] = []
        for at, level in levels:
            value = "unavailable" if level is None else "on" if level else "off"
            dimmed = level and level is not True
            updated = self.start + timedelta(seconds=at)
            same = states and states[-1].state == value
            states.append(
                SimpleNamespace(
                    entity_id="light.fake",
                    state=value,
                    attributes={"brightness": round(level * 255)} if dimmed else {},
                    last_updated=updated,
                    last_changed=states[-1].last_changed if same else updated,
                )
            )
        return states

    def power(self, *, gaps: tuple[tuple[float, float], ...] = (), kilo: bool = False) -> list[Any]:
        """The meter's readings, ``unavailable`` between each of ``gaps``."""
        times = sorted(
            {0.0}
            | {at for load in self._loads for at, _ in load}
            | {at for gap in gaps for at in gap}
        )
        states: list[Any] = []
        for at in times:
            watts = sum(
                next((watts for since, watts in reversed(load) if since <= at), 0.0)
                for load in self._loads
            )
            value = str(watts / 1000 if kilo else watts)
            if any(start <= at < end for start, end in gaps):
                value = "unavailable"
            if not states or states[-1].state != value:
                states.append(
                    SimpleNamespace(
                        state=value,
                        attributes={"unit_of_measurement": "kW" if kilo else "W"},
                        last_updated=self.start + timedelta(seconds=at),
                    )
                )
        return states


class FakeBus:
    """The event bus: ``fired`` records every event; listeners hear the ones fired after them."""

    def __init__(self) -> None:
        self.fired: list[tuple[str, dict]] = []
        self.listeners: dict[str, list[Any]] = {}

    def async_fire(self, event_type: str, event_data: dict | None = None) -> None:
        self.fired.append((event_type, dict(event_data or {})))
        event = SimpleNamespace(event_type=event_type, data=dict(event_data or {}))
        for listener in list(self.listeners.get(event_type, ())):
            listener(event)

    def async_listen(self, event_type: str, listener: Any) -> Any:
        self.listeners.setdefault(event_type, []).append(listener)
        return lambda: self.listeners[event_type].remove(listener)

    def async_listen_once(self, event_type: str, listener: Any) -> Any:
        def once(event: Any) -> None:
            unsub()
            listener(event)

        unsub = self.async_listen(event_type, once)
        return unsub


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


class FakeDevices(FakeServices):
    """Service calls that switch devices, each reporting its new state on its own.

    Each call is recorded with its context; the device then reports its new
    state soon after, as a Zigbee2MQTT device does. A call on a ``failing``
    entity raises after it is recorded, one on an unavailable entity goes nowhere
    without an error, as in Home Assistant. The first ``drops[entity]`` calls of an
    entity are lost, and its first ``hangs[entity]`` calls return only once
    ``release`` is set. ``reports[entity]`` is the state its device reports
    instead of the one asked for, ``delays[entity]`` the seconds its next reports
    take; ``on_call[entity]()`` runs, awaited if it is async, inside the call. ``sent`` is every
    call as ``(loop time, entity id, service)``.
    """

    def __init__(self, hass: FakeHass, failing: set[str] = frozenset()) -> None:
        super().__init__(hass)
        self.contexts: list[object] = []
        self.sent: list[tuple[float, str, str]] = []
        self._failing = failing
        self.tracker = FakeStateTracker(hass)
        self.drops: dict[str, float] = {}
        self.hangs: dict[str, float] = {}
        self.release = asyncio.Event()
        self.reports: dict[str, str] = {}
        self.delays: dict[str, list[float]] = {}
        self.on_call: dict[str, object] = {}

    async def async_call(self, domain, service, data, *, blocking, context=None) -> None:
        from homeassistant.exceptions import HomeAssistantError

        loop = asyncio.get_running_loop()
        entity_id = data["entity_id"]
        self.calls.append((domain, service, data, blocking))
        self.contexts.append(context)
        self.sent.append((loop.time(), entity_id, service))
        current = self._hass.states.get(entity_id)
        if current is not None and current.state == "unavailable":
            return
        if entity_id in self.on_call:
            result = self.on_call[entity_id]()
            if asyncio.iscoroutine(result):
                await result
        if entity_id in self._failing:
            raise HomeAssistantError("boom")
        if self.hangs.get(entity_id, 0) > 0:
            self.hangs[entity_id] -= 1
            await self.release.wait()
        if self.drops.get(entity_id, 0) > 0:
            self.drops[entity_id] -= 1
            return
        current = self._hass.states.get(entity_id)
        if service == "toggle":
            off = current is not None and current.state == "off"
            service = "turn_on" if off else "turn_off"
        reported = self.reports.get(entity_id) or data.get("option") or (
            "off" if service == "turn_off" else "heat" if domain == "climate" else "on"
        )
        delays = self.delays.get(entity_id)
        loop.call_later(
            delays.pop(0) if delays else 0, self.tracker.change, entity_id, reported
        )


class FakePointTimers:
    """Stands in for ``async_track_point_in_utc_time``: timers a test fires itself.

    ``patched(module)`` routes the module's timers here; ``instants`` are the
    armed ones in order, and ``fire(at)`` runs the one armed for ``at``.
    """

    def __init__(self) -> None:
        self._timers: list[tuple[datetime, Any]] = []

    @property
    def instants(self) -> list[datetime]:
        return sorted(at for at, _action in self._timers)

    def track(self, _hass: Any, action: Any, at: datetime) -> Any:
        timer = (at, action)
        self._timers.append(timer)
        return lambda: self._timers.remove(timer) if timer in self._timers else None

    def fire(self, at: datetime) -> None:
        [timer] = [timer for timer in self._timers if timer[0] == at]
        self._timers.remove(timer)
        timer[1](at)

    @contextmanager
    def patched(self, module: Any) -> Iterator[None]:
        with patch.object(module, "async_track_point_in_utc_time", self.track):
            yield


def run_in_fake_time(coro: Any) -> Any:
    """``asyncio.run`` on a loop whose clock jumps to the next timer instead of waiting."""

    class JumpingSelector(selectors.DefaultSelector):
        def select(self, timeout=None):
            events = super().select(None if timeout is None else 0)
            if not events and timeout:
                loops[0].now += timeout
            return events

    class FakeTimeLoop(asyncio.SelectorEventLoop):
        now = 0.0

        def __init__(self) -> None:
            loops.append(self)
            super().__init__(JumpingSelector())

        def time(self) -> float:
            return self.now

    loops: list[FakeTimeLoop] = []
    return asyncio.run(coro, loop_factory=FakeTimeLoop)


async def advance(seconds: float) -> None:
    """Advance run_in_fake_time's clock, running intervening timers in order."""
    loop = asyncio.get_running_loop()
    reached = asyncio.Event()
    loop.call_later(seconds, reached.set)
    await reached.wait()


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
    """Config entries; ``async_reload`` reloads nothing and reports ``reload_result``."""

    def __init__(self, entries: list[Any] | None = None) -> None:
        self.entries = list(entries or [])
        self.reload_result = True
        self.reload_calls: list[str] = []

    async def async_reload(self, entry_id: str) -> bool:
        self.reload_calls.append(entry_id)
        return self.reload_result

    def async_entries(self, domain: str | None = None) -> list[Any]:
        return [e for e in self.entries if domain is None or e.domain == domain]

    def async_get_entry(self, entry_id: str) -> Any:
        return next((e for e in self.entries if e.entry_id == entry_id), None)


class FakeEntityRegistry:
    """The entity registry ``er.async_get`` returns for a ``FakeHass``; empty until a test seeds it."""

    def __init__(self) -> None:
        self._entries: dict[str, SimpleNamespace] = {}

    def add(
        self,
        entity_id: str,
        *,
        has_entity_name: bool = False,
        device_id: str | None = None,
        area_id: str | None = None,
        name: str | None = None,
        original_name: str | None = None,
    ) -> None:
        """Register ``entity_id`` with the fields Helman reads off a ``RegistryEntry``."""
        self._entries[entity_id] = SimpleNamespace(
            entity_id=entity_id,
            has_entity_name=has_entity_name,
            device_id=device_id,
            area_id=area_id,
            name=name,
            original_name=original_name,
        )

    def async_get(self, entity_id: str) -> SimpleNamespace | None:
        return self._entries.get(entity_id)

    def async_get_entity_id(self, _domain: str, _platform: str, _unique_id: str) -> None:
        """Nothing is registered by unique id: every reader gets its default."""


class FakeDeviceRegistry:
    """The device registry ``dr.async_get`` returns for a ``FakeHass``; empty until a test seeds it."""

    def __init__(self) -> None:
        self._devices: dict[str, Any] = {}

    def add(
        self,
        device_id: str,
        *,
        area_id: str | None = None,
        parent_device_id: str | None = None,
    ) -> None:
        """Register a device, or with ``parent_device_id`` a child one, which Home Assistant tells by its class."""
        from homeassistant.helpers import device_registry as dr

        self._devices[device_id] = (
            SimpleNamespace(id=device_id, area_id=area_id)
            if parent_device_id is None
            else dr.ChildDeviceEntry(
                config_entry_id="entry",
                id=device_id,
                area_id=area_id,
                parent_device_id=parent_device_id,
            )
        )

    def async_get(self, device_id: str, *, include_child_devices: bool = True) -> Any:
        return self._devices.get(device_id)


class FakeAreaRegistry:
    """The area registry ``ar.async_get`` returns for a ``FakeHass``; empty until a test seeds it."""

    def __init__(self) -> None:
        self._areas: dict[str, SimpleNamespace] = {}

    def add(self, area_id: str) -> None:
        self._areas[area_id] = SimpleNamespace(id=area_id)

    def remove(self, area_id: str) -> None:
        del self._areas[area_id]

    def async_list_areas(self) -> list[SimpleNamespace]:
        return list(self._areas.values())


class FakeHass:
    """Home Assistant's core object; ``config_dir`` is where a real ``Store`` reads and writes."""

    def __init__(
        self, states: dict[str, FakeState] | None = None, *, config_dir: str = "/tmp"
    ) -> None:
        from homeassistant.helpers import area_registry as ar
        from homeassistant.helpers import device_registry as dr
        from homeassistant.helpers import entity_registry as er

        self.data: dict = {
            er.DATA_REGISTRY: FakeEntityRegistry(),
            dr.DATA_REGISTRY: FakeDeviceRegistry(),
            ar.DATA_REGISTRY: FakeAreaRegistry(),
        }
        self.config = SimpleNamespace(
            config_dir=config_dir,
            time_zone="Europe/Prague",
            path=lambda *parts: os.path.join(config_dir, *parts),
        )
        self.states = FakeStates(states)
        self.bus = FakeBus()
        self.services = FakeServices(self)
        self.config_entries = FakeConfigEntries()
        from homeassistant.core import CoreState

        #: Started, unless a test is starting it.
        self.state = CoreState.running

    def async_run_hass_job(self, job: Any, *args: Any, background: bool = False) -> Any:
        result = job.target(*args)
        if asyncio.iscoroutine(result):
            return asyncio.create_task(result)
        return result

    @property
    def loop(self) -> asyncio.AbstractEventLoop:
        return asyncio.get_running_loop()

    def async_create_task(self, coro):
        return asyncio.create_task(coro)

    def async_create_background_task(self, coro, name, eager_start=True):
        return asyncio.create_task(coro, name=name)

    async def async_add_executor_job(self, func, *args):
        return func(*args)

    def verify_event_loop_thread(self, what: str) -> None:
        """Lets the real dispatcher send; the tests run on the loop."""


def write_stored_document(hass: FakeHass, key: str, data: Any, *, version: int) -> None:
    """Leave ``data`` under ``key`` as Home Assistant's ``Store`` writes it at ``version``."""
    import json

    path = hass.config.path(".storage", key)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(
            {"version": version, "minor_version": 1, "key": key, "data": data}, handle
        )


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


async def price_beat(service: Any, builder: Any, reference_time: datetime) -> None:
    """A refresh beat at ``reference_time`` on which ``builder`` is the price builder.

    ``builder`` stands in for a ``GridPriceForecastBuilder``: its
    ``build_export_price_snapshot`` is the source read the beat ingests, its
    ``build`` the grid price snapshot.
    """
    from custom_components.helman.forecast import service as forecast_service_module

    with (
        forecast_builders(),
        patch.object(
            forecast_service_module, "GridPriceForecastBuilder", return_value=builder
        ),
    ):
        await service.async_refresh(reason="slot_refresh", reference_time=reference_time)


async def warm_pipeline(
    service: Any, *, adjusted_house_forecast: dict, battery_forecast: dict | None = None
) -> None:
    """Build ``service``'s appliance pipeline once, its simulation standing in.

    The rebuild returns ``adjusted_house_forecast`` (and ``battery_forecast``), so
    the readers served from the warm pipeline see exactly these.
    """
    from custom_components.helman.forecast import service as forecast_service_module

    rebuild = SimpleNamespace(
        adjusted_house_forecast=adjusted_house_forecast,
        projection_plan=None,
        battery_forecast={"status": "not_configured"}
        if battery_forecast is None
        else battery_forecast,
    )
    with patch.object(
        forecast_service_module, "build_forecast_rebuild", return_value=rebuild
    ):
        await service.battery_forecast()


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
    forecast_fields = {
        "_cached_forecast", "_cached_solar_forecast", "_pipeline_cache",
        "_automation_input_bundle", "_grid_price_snapshot_cache",
    }
    for name, value in overrides.items():
        setattr(coordinator.forecast if name in forecast_fields else coordinator, name, value)
    return coordinator


@contextmanager
def in_memory_stores(documents: dict[str, Any] | None = None) -> Iterator[dict[str, Any]]:
    """Home Assistant's ``Store`` over ``documents``, keyed by storage key.

    A load returns a copy of the key's document (None when absent); a save
    replaces it. Yields the mapping.
    """
    from homeassistant.helpers.storage import Store

    documents = {} if documents is None else documents

    async def async_load(store):
        return deepcopy(documents.get(store.key))

    async def async_save(store, data):
        documents[store.key] = deepcopy(data)

    def async_delay_save(store, data_func, delay=0):
        documents[store.key] = deepcopy(data_func())

    with (
        patch.object(Store, "async_load", async_load),
        patch.object(Store, "async_save", async_save),
        patch.object(Store, "async_delay_save", async_delay_save),
    ):
        yield documents


@asynccontextmanager
async def running_coordinator(
    *,
    executor: Any = None,
    documents: dict[str, Any] | None = None,
    prepare: Any = None,
    **overrides: Any,
):
    """A coordinator set up as Home Assistant sets it up, unloaded on exit.

    Takes ``make_coordinator``'s arguments; the stores are in memory, holding
    ``documents`` (see ``in_memory_stores``). A given ``executor`` stands in for the
    schedule's own from before setup, so setup starts it; ``prepare`` is called
    with the coordinator just before setup.
    """
    with in_memory_stores(documents):
        coordinator = make_coordinator(**overrides)
        if executor is not None:
            coordinator.schedule.executor = executor
        if prepare is not None:
            prepare(coordinator)
        await coordinator.async_setup()
        try:
            yield coordinator
        finally:
            await coordinator.async_unload()


class FakeTreeBuilder:
    """Stands in for ``HelmanTreeBuilder`` (patch it in): every build returns ``tree``.

    A set ``release`` parks each build until it fires; ``entered`` fires once a
    build has started.
    """

    def __init__(self, tree: dict) -> None:
        self.tree = tree
        self.release: asyncio.Event | None = None
        self.entered = asyncio.Event()

    def __call__(self, _hass, _config) -> FakeTreeBuilder:
        return self

    async def build(self) -> SimpleNamespace:
        self.entered.set()
        if self.release is not None:
            await self.release.wait()
        from custom_components.helman.tree_builder import TreeIndex

        return SimpleNamespace(tree=self.tree, index=TreeIndex.from_tree(self.tree))


class LiveTicks:
    """Runs a live tracker's tick by hand and reads what each tick sent.

    Tracking arms no real timer: ``track`` captures the tick the tracker arms,
    ``tick`` runs it and returns the values it sent on the live-tick signal.
    """

    def __init__(self, hass: Any, tracker: Any, entry_id: str = "helman-entry") -> None:
        from custom_components.helman.const import SIGNAL_LIVE_TICK

        self.tracker = tracker
        self.sent = capture_signal(hass, SIGNAL_LIVE_TICK, entry_id)
        self.armed: list[Any] = []

    def track(self, tree: dict) -> None:
        from custom_components.helman import live_power
        from custom_components.helman.tree_builder import TreeIndex

        def _arm(_hass: Any, action: Any, _interval: Any) -> Any:
            self.armed.append(action)
            return lambda: None

        with patch.object(live_power, "async_track_time_interval", side_effect=_arm):
            self.tracker.track(tree, TreeIndex.from_tree(tree))

    def tick(self, now: datetime | None = None) -> dict:
        from homeassistant.util import dt as dt_util

        self.armed[-1](dt_util.utcnow() if now is None else now)
        return self.sent[-1]

    def history(self, entity_id: str) -> list[float]:
        return self.tracker.get_history()["entity_history"][entity_id]


def learned_member(entity_id: str, kw: float | None, source: str | None = "steps", **extra: Any) -> dict:
    """One member of a meter's stored ``shared_meters`` entry."""
    return {
        "entity_id": entity_id,
        "kw": kw,
        "source": source,
        "changes": 0,
        "dimmable": False,
        "together_with": [],
        **extra,
    }


def make_live_tracker(hass: Any, config: dict, *, learned: dict | None = None):
    """A ``LivePowerTracker`` over ``config``, sending on the default entry's signal.

    ``config`` is read live, so a test may edit it in place afterwards, and so
    is ``learned``, the adopted ``shared_meters``.
    """
    from custom_components.helman.live_power import LivePowerTracker

    return LivePowerTracker(
        hass,
        FakeConfigEntry().entry_id,
        read_config=lambda: config,
        read_learned_meters=lambda: learned or {},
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
    ev_solar_live: Any = None,
    battery_reserve_floor_soc: float | None = None,
    original_house_forecast: dict | None = None,
    vehicle_remaining_capacity_kwh_by_vehicle_id: dict | None = None,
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
        EvSolarLiveState,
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
            original_house_forecast=original_house_forecast or {},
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
            ev_solar_live=ev_solar_live or EvSolarLiveState(),
            battery_reserve_floor_soc=battery_reserve_floor_soc,
            vehicle_remaining_capacity_kwh_by_vehicle_id=(
                vehicle_remaining_capacity_kwh_by_vehicle_id or {}
            ),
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
KITCHEN_LEARNED = {
    KITCHEN_ENERGY: {
        "idle_kw": 0.0,
        "members": {"dishwasher": learned_member(DISHWASHER_SWITCH, 1.0)},
    }
}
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
    """The integration store: config, schedule and the persisted forecast snapshots.

    ``saved_snapshots`` records every ``(house, solar)`` pair a refresh persists.
    """

    def __init__(
        self,
        *,
        schedule_document: dict | None = None,
        config: dict | None = None,
        forecast_snapshot: dict | None = None,
        solar_forecast_snapshot: dict | None = None,
    ) -> None:
        self.config = config or {}
        self.config_save_lock = asyncio.Lock()
        self.schedule_document = (
            {"executionEnabled": False, "slotMinutes": 15, "slots": {}}
            if schedule_document is None
            else schedule_document
        )
        self.forecast_snapshot = forecast_snapshot
        self.solar_forecast_snapshot = solar_forecast_snapshot
        self.saved_schedule_documents: list[dict] = []
        self.saved_snapshots: list[tuple[dict, dict]] = []

    async def async_save(self, config: dict, *, validation_config: dict | None = None) -> None:
        """What ``helman/save_config`` stores."""
        self.config = config

    async def async_save_schedule_document(self, schedule_document: dict) -> None:
        self.schedule_document = schedule_document
        self.saved_schedule_documents.append(schedule_document)

    async def async_save_snapshots(self, *, house_snapshot: dict, solar_snapshot: dict) -> None:
        self.forecast_snapshot = house_snapshot
        self.solar_forecast_snapshot = solar_snapshot
        self.saved_snapshots.append((house_snapshot, solar_snapshot))


@contextmanager
def forecast_builders(*, house=None, raw_solar=None, canonical=None, house_build=None):
    """Stand in for the house and solar builders a refresh runs.

    Yields the patched builder classes. ``canonical`` is what the solar
    response builder makes of the raw build; ``house_build`` replaces the house
    builder's ``build``.
    """
    from custom_components.helman.forecast import service as forecast_service_module

    house_snapshot = {"status": "unavailable"} if house is None else house
    with ExitStack() as stack:
        house_cls = stack.enter_context(
            patch.object(
                forecast_service_module,
                "ConsumptionForecastBuilder",
                return_value=SimpleNamespace(
                    build=house_build or AsyncMock(return_value=house_snapshot)
                ),
            )
        )
        solar_cls = stack.enter_context(
            patch.object(
                forecast_service_module,
                "SolarForecastBuilder",
                return_value=SimpleNamespace(
                    build=AsyncMock(return_value={} if raw_solar is None else raw_solar)
                ),
            )
        )
        if canonical is not None:
            stack.enter_context(
                patch.object(
                    forecast_service_module,
                    "build_solar_forecast_response",
                    side_effect=lambda *_args, **_kwargs: deepcopy(canonical),
                )
            )
        yield house_cls, solar_cls


def make_forecast_service(
    *,
    hass: Any = None,
    storage: FakeStorage | None = None,
    bias: Any = None,
    snow_cover: Any = None,
    publish: Any = None,
    request_replan: Any = None,
    registry: Any = None,
    runtime_history: Any = None,
):
    """A ``ForecastService`` through its constructor, with the stored snapshots loaded.

    The schedule, training and conditions are a coordinator's over the same
    hass and storage; ``bias`` and ``snow_cover`` are what the providers hand
    out, ``publish`` and ``request_replan`` the callbacks (no-ops by default),
    ``registry`` the appliances registry holder (by default one holding the
    appliances of the stored config), ``runtime_history`` the appliance runtime
    reader (a real one by default).
    """
    from custom_components.helman.appliance_runtime_history import (
        ApplianceRuntimeHistoryReader,
    )
    from custom_components.helman.appliances.config import (
        build_appliances_runtime_registry,
    )
    from custom_components.helman.appliances.registry_holder import (
        AppliancesRegistryHolder,
    )
    from custom_components.helman.battery_state import (
        read_battery_soc_bounds,
        read_battery_soc_bounds_config,
    )
    from custom_components.helman.forecast.service import ForecastService
    from custom_components.helman.scheduling.schedule import read_schedule_control_config
    from custom_components.helman.scheduling.schedule_service import ScheduleService
    from custom_components.helman.today_slot_readers import (
        TodaySlotBoundaryStateReader,
        TodaySlotEnergyReader,
    )

    hass = FakeHass() if hass is None else hass
    storage = FakeStorage() if storage is None else storage
    coordinator = make_coordinator(_hass=hass, _storage=storage)
    config = coordinator.config
    if registry is None:
        registry = AppliancesRegistryHolder(
            hass, lambda: config, build_appliances_runtime_registry(config)
        )

    async def no_replan(**_kwargs: Any) -> None:
        return None

    async def no_reality_check(_now: datetime) -> bool:
        return False

    # The schedule normalizes against the same registry the service reads.
    schedule = ScheduleService(
        hass,
        storage,
        registry,
        read_battery_soc_bounds=lambda: (
            None
            if (bounds := read_battery_soc_bounds_config(config)) is None
            else read_battery_soc_bounds(hass, bounds)
        ),
        announce_changed=lambda: None,
        read_control_config=lambda: read_schedule_control_config(config),
        read_battery_state=lambda: None,
        check_reality_and_maybe_replan=no_reality_check,
    )
    service = ForecastService(
        hass,
        storage,
        FakeConfigEntry(),
        config_provider=lambda: config,
        schedule=schedule,
        registry=registry,
        training=coordinator.training,
        conditions=coordinator.conditions,
        slot_history=TodaySlotEnergyReader(hass),
        battery_boundary_history=TodaySlotBoundaryStateReader(hass),
        appliance_runtime_history=runtime_history or ApplianceRuntimeHistoryReader(hass),
        bias_provider=lambda: bias,
        snow_cover_provider=lambda: snow_cover,
        publish=publish or (lambda _reason: None),
        request_replan=request_replan or no_replan,
        ev_hold=coordinator.ev_hold,
        ev_solar=coordinator.ev_solar,
    )
    service.load_stored_snapshots()
    return service


def _solar_response(snapshot, **kwargs):
    response = deepcopy(snapshot)
    corrected_points = kwargs.get("corrected_points")
    if corrected_points:
        response["adjustedPoints"] = deepcopy(corrected_points)
    response.pop("rawPoints", None)
    response.pop("correctedPoints", None)
    return response


@contextmanager
def forecast_response_builders():
    """Stand in for every response builder get_forecast calls.

    The payload shaping is covered by the response-builder tests; here only
    what get_forecast itself decides is under test.
    """
    from unittest.mock import Mock

    from custom_components.helman.forecast import service as forecast_module

    with ExitStack() as stack:
        for name, kwargs in (
            (
                "GridPriceForecastBuilder",
                {
                    "return_value": SimpleNamespace(
                        build=Mock(
                            return_value={
                                "export": {"status": "available", "currentPrice": 2.5},
                                "import": {"status": "available", "currentPrice": 7.0},
                            }
                        ),
                        build_export_price_snapshot=Mock(
                            return_value={"status": "available", "currentPrice": 2.5}
                        ),
                    )
                },
            ),
            ("build_solar_forecast_response", {"side_effect": _solar_response}),
            ("build_house_forecast_response", {"return_value": {"kind": "house"}}),
            ("build_battery_forecast_response", {"return_value": {"kind": "battery"}}),
            ("build_grid_flow_forecast_snapshot", {"return_value": {"kind": "grid"}}),
            (
                "build_grid_flow_forecast_response",
                {"return_value": {"kind": "grid-flow"}},
            ),
            (
                "build_grid_price_forecast_response",
                {
                    "return_value": {
                        "exportPriceUnit": "CZK/kWh",
                        "currentExportPrice": 2.5,
                        "exportPricePoints": [],
                        "importPriceUnit": "CZK/kWh",
                        "currentImportPrice": 7.0,
                        "importPricePoints": [],
                    }
                },
            ),
        ):
            stack.enter_context(patch.object(forecast_module, name, **kwargs))
        yield


def stored_house_snapshot(config: dict, **fields: Any) -> dict:
    """A persisted house snapshot that answers ``config``, so loading keeps it."""
    from custom_components.helman.const import (
        FORECAST_CANONICAL_GRANULARITY_MINUTES,
        HOUSE_FORECAST_MODEL_ID,
        MAX_FORECAST_DAYS,
    )
    from custom_components.helman.consumption_forecast_builder import (
        read_house_forecast_request,
    )

    request = read_house_forecast_request(config)
    return {
        "status": "available",
        "model": HOUSE_FORECAST_MODEL_ID,
        "actualHistory": [],
        "trainingWindowDays": request.training_window_days,
        "requiredHistoryDays": request.min_history_days,
        "configFingerprint": request.config_fingerprint,
        "sourceGranularityMinutes": FORECAST_CANONICAL_GRANULARITY_MINUTES,
        "forecastDaysAvailable": MAX_FORECAST_DAYS,
        **fields,
    }


def stored_bias_payload(*, profile: Any = None, metadata: Any, explainability: Any = None) -> dict:
    """What the bias store holds after a training run that produced these models."""
    from dataclasses import asdict

    from custom_components.helman.solar_bias_correction.models import (
        training_explainability_to_payload,
    )

    return {
        "profile": None if profile is None else asdict(profile),
        "metadata": asdict(metadata),
        "trainingExplainability": training_explainability_to_payload(explainability),
    }


def stored_bias_document(metadata: Any, profile: Any = None) -> dict:
    """The bias store's document after a run that left these models."""
    from custom_components.helman.const import SOLAR_BIAS_SUPPORTED_STORE_VERSION

    return {
        "version": SOLAR_BIAS_SUPPORTED_STORE_VERSION,
        **stored_bias_payload(profile=profile, metadata=metadata),
    }


def solar_bias_config(*, enabled: bool = True, **extra: Any) -> dict:
    """A config whose solar bias is ``enabled`` and trains on the PV meters."""
    return {
        "energy_nodes": {
            "solar": {
                "forecast": {
                    "daily_energy_entity_ids": ["sensor.pv_today"],
                    "total_energy_entity_id": "sensor.pv_total",
                }
            }
        },
        "data_and_learning": {
            "training_time": "03:00",
            "solar_bias": {
                "enabled": enabled,
                "min_history_days": 2,
                "clamp_min": 0.3,
                "clamp_max": 2.0,
            },
        },
        **extra,
    }


def solar_inspector(
    hass: Any,
    store: Any,
    cfg: Any,
    *,
    bias_service: Any = None,
    snow_spans: Any = None,
    profile: Any = None,
    metadata: Any = None,
    explainability: Any = None,
    **kwargs: Any,
):
    """A ``SolarInspector`` over a bias service that loaded ``store`` under ``cfg``.

    With ``metadata``, the store first holds what a training run that produced
    these models left. ``bias_service`` replaces that service; the rest goes to
    the inspector.
    """
    from custom_components.helman.solar_bias_correction.service import (
        SolarBiasCorrectionService,
    )
    from custom_components.helman.solar_inspector.service import SolarInspector

    if metadata is not None:
        store.profile = stored_bias_payload(
            profile=profile, metadata=metadata, explainability=explainability
        )
    if bias_service is None:
        bias_service = SolarBiasCorrectionService(hass, store, cfg, snow_spans=snow_spans)
        bias_service.load_stored_profile()
    return SolarInspector(hass, bias_service=bias_service, **kwargs)


def trained_bias_service(
    cfg: Any,
    *,
    hass: Any = None,
    factors: dict[str, float] | None = None,
    last_outcome: str = "profile_trained",
    error_reason: str | None = None,
    **kwargs: Any,
):
    """A ``SolarBiasCorrectionService`` that loaded a stored profile of ``factors``.

    The profile is trained against ``cfg``, so it is current, not stale.
    """
    from dataclasses import asdict

    from custom_components.helman.solar_bias_correction.models import SolarBiasMetadata
    from custom_components.helman.solar_bias_correction.service import (
        SolarBiasCorrectionService,
    )
    from custom_components.helman.solar_bias_correction.trainer import compute_fingerprint

    factors = {} if factors is None else factors
    values = sorted(factors.values()) or [1.0]
    store = DummyStore()
    store.profile = {
        "profile": {"factors": factors, "omitted_slots": []},
        "metadata": asdict(
            SolarBiasMetadata(
                trained_at="2026-04-24T03:00:00+02:00",
                training_config_fingerprint=compute_fingerprint(cfg),
                usable_days=12,
                dropped_days=[],
                factor_min=values[0],
                factor_max=values[-1],
                factor_median=values[len(values) // 2],
                omitted_slot_count=0,
                last_outcome=last_outcome,
                error_reason=error_reason,
            )
        ),
    }
    service = SolarBiasCorrectionService(
        FakeHass() if hass is None else hass, store, cfg, **kwargs
    )
    service.load_stored_profile()
    return service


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

    def manual_run_appliance_ids(self) -> frozenset[str]:
        return frozenset()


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


@contextmanager
def inspector_recorder(
    *,
    meters: dict[str, dict[datetime, float]] | None = None,
    numeric: dict[str, dict[datetime, float]] | None = None,
    prices: dict[str, dict[datetime, float]] | None = None,
) -> Iterator[SimpleNamespace]:
    """The recorder reads the solar inspector makes for a day, served from memory.

    ``meters`` maps a cumulative meter to its kWh per slot start (the one
    batched meter read), ``numeric`` a numeric entity (SoC and its bounds) to
    its readings by instant, and ``prices`` a price entity to its rate per slot
    start. The yielded namespace records each read's entity ids in
    ``meter_reads``, ``numeric_reads`` and ``price_reads``.
    """
    from custom_components.helman import recorder_slot_energy, recorder_statistics_span
    from custom_components.helman.solar_inspector import service as inspector_service

    reads = SimpleNamespace(meter_reads=[], numeric_reads=[], price_reads=[])

    async def _meters(_hass, entity_ids, **_kwargs):
        reads.meter_reads.append(list(entity_ids))
        return recorder_slot_energy.SlotEnergyBatch(
            by_entity=dict(meters or {}), liveness_instants=[]
        )

    async def _numeric(_hass, entity_ids, *_args, **_kwargs):
        reads.numeric_reads.append(list(entity_ids))
        return {
            entity_id: [
                SimpleNamespace(state=str(value), last_updated=instant)
                for instant, value in sorted((numeric or {}).get(entity_id, {}).items())
            ]
            for entity_id in entity_ids
        }

    async def _prices(_hass, entity_ids, **_kwargs):
        reads.price_reads.append(list(entity_ids))
        return {
            entity_id: recorder_statistics_span.PriceHistory(by_slot=by_slot)
            for entity_id, by_slot in (prices or {}).items()
            if entity_id in entity_ids
        }

    with patch.object(
        recorder_slot_energy, "query_cumulative_slot_energy_changes_for_entities", _meters
    ), patch.object(inspector_service, "read_states", _numeric), patch.object(
        recorder_statistics_span, "query_price_history", _prices
    ):
        yield reads


def flow_directions(payload: dict, first: str, second: str) -> list[tuple[str, float, float]]:
    """An inspector day's two directions of one flow, as ``[(slot, first Wh, second Wh)]``.

    Fails where the two series do not cover the same slots.
    """
    series = payload["series"]
    assert [p["slot"] for p in series[first]] == [p["slot"] for p in series[second]]
    return [
        (a["slot"], a["valueWh"], b["valueWh"])
        for a, b in zip(series[first], series[second], strict=True)
    ]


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


EV_SOLAR_CHARGER_POWER = ev_charger_power_entity("garage-ev")


def ev_solar_config(
    *, conditions: list[dict] | None = None, system_optimizers: list[dict] | None = None, **params: Any
) -> dict:
    """The valid config with ``garage-ev`` charging ``kona`` from the solar surplus.

    ``params`` are the optimizer's own; the charger's lowest gear needs 1.4 kW.
    """
    config = _valid_config()
    charger = config["devices"]["consumers"][0]
    charger["consumption"]["power_entity_id"] = EV_SOLAR_CHARGER_POWER
    config["automation"] = {
        "enabled": True,
        "appliance_optimizers": [
            {
                "id": "ev-solar",
                "kind": "ev_solar_charging",
                "target": {"controllable_id": "garage-ev", "vehicle_id": "kona"},
                "params": params,
                "conditions": conditions or [{}],
            }
        ],
        "system_optimizers": system_optimizers or [],
    }
    return config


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

    def _track(self, _hass: Any, entity_ids: list[str], action: Any):
        self.tracked.append(list(entity_ids))
        #: What Home Assistant calls on a state change of a tracked entity.
        self.on_state_changed = action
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
        self.on_state_changed(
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
