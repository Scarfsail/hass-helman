"""Switching devices by house mode (#881), through the select, the websocket
commands and the config save, over a coordinator that is really set up.

The devices are ``FakeDevices``, the loop's clock jumps to the next timer, and
the planned starts and ends are fired by hand.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import asynccontextmanager, nullcontext
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from _fakes import (
    FakeDevices,
    FakePointTimers,
    FakeState,
    advance,
    in_memory_stores,
    loaded_config_entries,
    make_coordinator,
    run_in_fake_time,
)
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import CoreState
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from house_modes_support import (
    AdminConnection,
    HouseModeCommands,
    hold_writes,
    lose_writes,
)

from custom_components.helman import (
    async_unload_entry,
    house_mode_devices,
    house_modes,
    live_power,
    websockets,
)
from custom_components.helman.const import (
    CONFIG_DOCUMENT_VERSION,
    DOMAIN,
    HOUSE_MODE_DEVICES_STORAGE_KEY,
    HOUSE_MODES_STORAGE_KEY,
    SIGNAL_HOUSE_MODE_DEVICES,
    STORAGE_KEY,
    entry_signal,
)
from custom_components.helman.ev_sessions import service as ev_sessions_service
from custom_components.helman.forecast import service as forecast_service
from custom_components.helman.scheduling import schedule_executor
from custom_components.helman.select import HelmanHouseModeSelect
from custom_components.helman.storage import HelmanStorage
from custom_components.helman.switch import HelmanHouseModeDevicesSwitch
from custom_components.helman.training import batch
from custom_components.helman.verified_send import CONFIRM_TIMEOUT_S

PRAGUE = ZoneInfo("Europe/Prague")
NOW = datetime(2026, 7, 20, 10, 30, tzinfo=PRAGUE)

BREAKER, SOCKET, TV, PUMP, LAMP = (
    "switch.breaker",
    "switch.socket",
    "media_player.tv",
    "switch.pump",
    "light.lamp",
)
#: Night keeps the socket and the TV off; Away the breaker before it and the pump too.
OFF_IN = {BREAKER: ["away"], SOCKET: ["night", "away"], TV: ["night", "away"], PUMP: ["away"]}
OFF = {"normal": set(), "night": {SOCKET, TV}, "away": {BREAKER, SOCKET, TV, PUMP}}
ASSIGNED = set(OFF_IN)


def _device(entity_id: str, **extra) -> dict:
    id = entity_id.split(".")[1]
    device = {
        "id": id,
        "name": id.title(),
        "consumption": {
            "energy_entity_id": f"sensor.{id}_energy",
            "power_entity_id": f"sensor.{id}_power",
        },
        "controls": {"switch": {"entity_id": entity_id}},
        **extra,
    }
    if entity_id in OFF_IN:
        device["off_in_modes"] = [*OFF_IN[entity_id]]
    return device


def _config() -> dict:
    return {
        "config_version": CONFIG_DOCUMENT_VERSION,
        "energy_nodes": {
            "house": {
                "entities": {"power": "sensor.house_power"},
                "modes": [{"id": "night", "name": "Night"}, {"id": "away", "name": "Away"}],
            }
        },
        "devices": {
            "consumers": [
                _device(BREAKER, children=[_device(SOCKET)]),
                _device(TV),
                _device(PUMP),
                _device(LAMP),
            ]
        },
    }


def _edited(change: Callable[[dict], None]) -> dict:
    """``_config`` after ``change`` was made to its devices by id."""
    config = _config()
    consumers = config["devices"]["consumers"]
    change(
        {device["id"]: device for device in (*consumers, *consumers[0]["children"])}
        | {"consumers": consumers, "house": config["energy_nodes"]["house"]}
    )
    return config


class _House(HouseModeCommands):
    """The commands over the real config storage; a save reloads the entry for real."""

    def __init__(self, documents: dict) -> None:
        super().__init__()
        self.documents = documents
        self.devices = self.hass.services = FakeDevices(self.hass)
        self.hass.states = self.hass.states.__class__(
            {
                entity_id: FakeState("off" if entity_id == LAMP else "on")
                for entity_id in (*OFF_IN, LAMP)
            }
        )
        self.storage = HelmanStorage(self.hass)
        self.hass.data[DOMAIN] = {"storage": self.storage}

    async def load(self) -> None:
        await self.storage.async_load()
        self.coordinator = make_coordinator(_hass=self.hass, _storage=self.storage)
        self.hass.config_entries = loaded_config_entries(self.coordinator)
        self.hass.config_entries.async_reload = self.reload
        subscriptions = len(self.devices.tracker.tracked)
        await self.coordinator.async_setup()
        if self.hass.state == CoreState.running:
            await self.until(lambda: len(self.devices.tracker.tracked) > subscriptions)

    async def reload(self, _entry_id: str | None = None) -> bool:
        await self.coordinator.async_unload()
        await self.load()
        return True

    async def restart(self, config: dict | None = None, *, meanwhile: Callable = lambda: None):
        """Stop Helman, let ``meanwhile`` happen, and start it with ``config``."""
        await self.coordinator.async_unload()
        meanwhile()
        if config is not None:
            self.documents[STORAGE_KEY] = deepcopy(config)
        await self.load()

    @property
    def entry(self):
        return self.hass.config_entries.entries[0]

    @property
    def switch(self) -> HelmanHouseModeDevicesSwitch:
        return HelmanHouseModeDevicesSwitch(self.entry)

    async def select(self, mode: str) -> None:
        await HelmanHouseModeSelect(self.entry).async_select_option(mode)

    async def save_config(self, config: dict, **msg) -> dict | str:
        connection = AdminConnection()
        handler = websockets.ws_save_config.__wrapped__.__wrapped__
        await handler(self.hass, connection, {"id": 1, "config": config, **msg})
        return connection.errors[0][1] if connection.errors else connection.results[0][1]

    async def until(self, reached: Callable[[], bool]) -> None:
        async with asyncio.timeout(120):
            while not reached():
                await asyncio.sleep(0.01)

    async def settled(self) -> None:
        """The run under way has ended."""
        await self.until(lambda: self.progress["progress"] is None)

    @property
    def progress(self) -> dict:
        return self.switch.extra_state_attributes

    def ids(self, which: str) -> list[str]:
        return [item["device_id"] for item in self.progress[which]]

    def set(self, entity_id: str, state: str) -> None:
        self.devices.tracker.change(entity_id, state)

    def off(self) -> set[str]:
        return {e for e in (*OFF_IN, LAMP) if self.hass.states.get(e).state == "off"} - {LAMP}

    def take(self) -> list[tuple[str, str]]:
        """The commands sent since the last call, as ``(entity id, service)``."""
        sent = [(entity_id, service) for _at, entity_id, service in self.devices.sent]
        self.devices.sent.clear()
        return sent

    @property
    def stored(self) -> dict:
        return self.documents[HOUSE_MODE_DEVICES_STORAGE_KEY]


@pytest.fixture
def timers():
    return FakePointTimers()


@pytest.fixture
def run(freeze_now, timers, monkeypatch):
    """``run(scenario)`` runs ``scenario(house)`` with the house set up and in normal."""
    freeze_now(NOW)
    # The rest of Helman keeps still: its timers read the frozen clock.
    for module, timer in (
        (batch, "async_track_time_change"),
        (forecast_service, "async_track_time_change"),
        (schedule_executor, "async_track_time_interval"),
        (ev_sessions_service, "async_track_time_interval"),
        (live_power, "async_track_time_interval"),
    ):
        monkeypatch.setattr(module, timer, lambda *_args, **_kwargs: lambda: None)

    @asynccontextmanager
    async def set_up(config):
        with in_memory_stores({STORAGE_KEY: config}) as documents:
            house = _House(documents)
            with timers.patched(house_modes), house.devices.tracker.patched(house_mode_devices):
                await house.load()
                await house.until(lambda: HOUSE_MODE_DEVICES_STORAGE_KEY in documents)
                try:
                    yield house
                finally:
                    await house.coordinator.async_unload()

    def run(scenario, config: dict | None = None):
        async def main():
            async with set_up(config or _config()) as house:
                return await scenario(house)

        return run_in_fake_time(main())

    return run


def _turned(service: str, *entity_ids: str) -> list[tuple[str, str]]:
    return [(entity_id, f"turn_{service}") for entity_id in entity_ids]


# --- a changed mode ----------------------------------------------------------


def test_every_change_gives_each_assigned_device_the_new_modes_state(run):
    """Only what is not there yet is sent: Off from the leaves up, On from the root down."""

    async def scenario(house):
        for mode, expected in (
            ("night", _turned("off", SOCKET, TV)),
            ("away", _turned("off", PUMP, BREAKER)),
            ("normal", _turned("on", BREAKER, TV, PUMP, SOCKET)),
            ("away", _turned("off", SOCKET, TV, PUMP, BREAKER)),
            ("night", _turned("on", BREAKER, PUMP)),
            ("normal", _turned("on", TV, SOCKET)),
        ):
            await house.select(mode)
            await house.settled()
            assert house.take() == expected, mode
            assert house.off() == OFF[mode]
            assert house.progress["waiting"] == house.progress["failed"] == []

    run(scenario)


def test_a_mode_also_turns_off_what_the_modes_it_takes_from_do(run):
    def link(devices):
        for id in ("breaker", "socket", "tv", "pump"):
            devices[id].pop("off_in_modes", None)
        devices["tv"]["off_in_modes"] = ["night"]
        devices["pump"]["off_in_modes"] = ["away"]
        devices["house"]["modes"] = [
            {"id": "night", "name": "Night"},
            {"id": "away", "name": "Away", "also_off_from": ["night"]},
            {"id": "vacation", "name": "Vacation", "also_off_from": ["away"]},
        ]

    async def scenario(house):
        for mode, expected in (
            ("vacation", _turned("off", TV, PUMP)),
            ("normal", _turned("on", TV, PUMP)),
        ):
            await house.select(mode)
            await house.settled()
            assert house.take() == expected, mode

    run(scenario, _edited(link))


def test_off_comes_before_on_and_the_starts_are_spaced(run):
    def swap(devices):
        devices["pump"]["off_in_modes"] = ["night"]
        devices["house"].update(mode_switch_delay_ms=800, mode_switch_off_pause_s=0)

    async def scenario(house):
        await house.select("night")
        await house.settled()
        house.take()
        await house.select("away")
        await house.settled()
        first = house.devices.sent[0][0]
        return [(round(at - first, 3), e, service) for at, e, service in house.devices.sent]

    assert run(scenario, _edited(swap)) == [
        (0.0, BREAKER, "turn_off"),
        (0.8, PUMP, "turn_on"),
    ]


@pytest.mark.parametrize("trigger", ["select", "new period", "period edit", "deleted period"])
def test_every_way_to_change_the_mode_now_switches(run, trigger):
    async def scenario(house):
        if trigger == "select":
            await house.select("away")
        elif trigger == "new period":
            await house.save("2026-07-20T10:00", mode="away")
        else:
            await house.save("2026-07-20T10:00", mode="away")
            [period] = await house.periods()
            await house.settled()
            assert house.off() == OFF["away"]
            house.take()
            if trigger == "period edit":
                await house.save("2026-07-20T10:00", mode="night", period_id=period["id"])
                await house.settled()
                assert house.off() == OFF["night"]
            else:
                await house.call("delete_house_mode_period", period_id=period["id"])
                await house.settled()
                assert house.off() == set()
            return
        await house.settled()
        assert house.off() == OFF["away"]

    run(scenario)


def test_planned_starts_and_ends_switch_and_edits_elsewhere_do_not(run, timers, freeze_now):
    start, end = (datetime(2026, 7, 20, hour, tzinfo=PRAGUE) for hour in (14, 16))

    async def scenario(house):
        house.set(PUMP, "off")  # Reapplying Normal would turn it back on.
        await house.save("2026-07-01T10:00", "2026-07-02T10:00", mode="away")
        await house.settled()
        await house.save("2026-07-20T14:00", "2026-07-20T16:00", mode="away")
        await house.settled()
        assert house.take() == []
        for instant, mode in ((start, "away"), (end, "normal")):
            freeze_now(instant)
            timers.fire(instant)
            await house.settled()
            assert house.off() == OFF[mode]
        # A switch to the mode the house is in already is no change either.
        house.take()
        house.set(PUMP, "off")
        await house.select("normal")
        await house.settled()
        assert house.take() == []

    run(scenario)


def test_a_socket_behind_a_breaker_is_switched_once_it_has_power(run):
    async def scenario(house):
        await house.select("away")
        await house.settled()
        house.set(SOCKET, "unavailable")
        house.take()
        await house.select("night")
        await house.settled()
        assert house.take() == _turned("on", BREAKER, PUMP)
        assert house.ids("waiting") == ["socket"]
        house.set(SOCKET, "on")
        await house.settled()
        assert house.take() == _turned("off", SOCKET)
        assert house.off() == OFF["night"]

    run(scenario)


def test_devices_sharing_a_control_are_switched_once(run):
    def share(devices):
        devices["pump"]["controls"] = deepcopy(devices["tv"]["controls"])
        devices["pump"]["off_in_modes"] = ["night", "away"]

    async def scenario(house):
        house.set(TV, "unavailable")
        await house.select("night")
        await house.settled()
        assert house.ids("waiting") == ["tv", "pump"]
        house.set(TV, "playing")
        await house.settled()
        assert house.take() == _turned("off", SOCKET, TV)

    run(scenario, _edited(share))


# --- what waits for what -----------------------------------------------------

STRIP = "switch.strip"


def _strip_between(**extra) -> Callable[[dict], None]:
    """A power strip between the breaker and the socket."""

    def change(devices):
        devices["breaker"]["children"] = [_device(STRIP, children=[devices["socket"]], **extra)]

    return change


def _pauses(off: int, on: int) -> Callable[[dict], None]:
    return lambda devices: devices["house"].update(
        mode_switch_off_pause_s=off, mode_switch_on_pause_s=on
    )


OTHERS_OFF = [(0.5, TV, "off"), (1.0, PUMP, "off")]
OTHERS_ON = [(0.5, TV, "on"), (1.0, PUMP, "on")]


@dataclass
class _Timeline:
    """A change of mode at 0 s, what happens after it, and every command it leads to."""

    modes: tuple[str, str]
    sent: list[tuple[float, str, str]]
    #: States before the change, and the ones reported later by themselves.
    states: dict[str, str] = field(default_factory=dict)
    reports: list[tuple[float, str, str]] = field(default_factory=list)
    #: Another mode, chosen at a time.
    then: tuple[float, str] | None = None
    drops: dict[str, int] = field(default_factory=dict)
    delays: dict[str, float] = field(default_factory=dict)
    change: Callable[[dict], None] = lambda devices: None


TO_AWAY, TO_NORMAL, TO_NIGHT = ("normal", "away"), ("away", "normal"), ("away", "night")
TIMELINES = {
    "a breaker turns off after its socket": _Timeline(
        TO_AWAY, [(0, SOCKET, "off"), *OTHERS_OFF, (5, BREAKER, "off")]
    ),
    "a socket is turned on after its breaker": _Timeline(
        TO_NORMAL, [(0, BREAKER, "on"), *OTHERS_ON, (20, SOCKET, "on")]
    ),
    "the pauses are settings": _Timeline(
        TO_AWAY, [(0, SOCKET, "off"), *OTHERS_OFF, (3, BREAKER, "off")], change=_pauses(3, 7)
    ),
    "also the one for On": _Timeline(
        TO_NORMAL, [(0, BREAKER, "on"), *OTHERS_ON, (7, SOCKET, "on")], change=_pauses(3, 7)
    ),
    "no pause still waits for a socket to confirm": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), *OTHERS_OFF, (2, BREAKER, "off")],
        delays={SOCKET: 2},
        change=_pauses(0, 0),
    ),
    "no pause still waits for a breaker to confirm": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, (2, SOCKET, "on")],
        delays={BREAKER: 2},
        change=_pauses(0, 0),
    ),
    "a socket confirms on its second attempt": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), *OTHERS_OFF, (5, SOCKET, "off"), (10, BREAKER, "off")],
        drops={SOCKET: 1},
    ),
    "a socket never confirms": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), *OTHERS_OFF, *((at, SOCKET, "off") for at in (5, 10))]
        + [(15, BREAKER, "off")],
        drops={SOCKET: 3},
    ),
    "a breaker never confirms": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, *((at, BREAKER, "on") for at in (5, 10))]
        + [(15, SOCKET, "on")],
        drops={BREAKER: 3},
    ),
    "a socket is unavailable": _Timeline(
        TO_AWAY,
        [(0, BREAKER, "off"), *OTHERS_OFF],
        states={SOCKET: "unavailable"},
    ),
    "a breaker is unavailable": _Timeline(
        TO_NORMAL,
        [(0, TV, "on"), (0.5, PUMP, "on"), (1, SOCKET, "on")],
        states={BREAKER: "unavailable"},
    ),
    "a socket returns within the pause": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, (3, SOCKET, "on")],
        states={SOCKET: "unavailable"},
        reports=[(3, SOCKET, "off")],
    ),
    "a socket returns before its breaker confirms": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, (4, SOCKET, "on")],
        states={SOCKET: "unavailable"},
        delays={BREAKER: 4},
        reports=[(2, SOCKET, "off")],
    ),
    "a socket returns after the pause": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, (30, SOCKET, "on")],
        states={SOCKET: "unavailable"},
        reports=[(30, SOCKET, "off")],
    ),
    # The report of Off is the state from before it lost power.
    "a socket that is to stay off comes up on": _Timeline(
        TO_NIGHT,
        [(0, BREAKER, "on"), (0.5, PUMP, "on"), (20, SOCKET, "off")],
        reports=[(3, SOCKET, "off"), (6, SOCKET, "on")],
    ),
    "one that returns with its old state comes up on": _Timeline(
        TO_NIGHT,
        [(0, BREAKER, "on"), (0.5, PUMP, "on"), (4, SOCKET, "off")],
        states={SOCKET: "unavailable"},
        delays={BREAKER: 4},
        reports=[(2, SOCKET, "off"), (3, SOCKET, "on")],
    ),
    "the device between them is not assigned": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), *OTHERS_OFF, (5, BREAKER, "off")],
        change=_strip_between(),
    ),
    "an early return does not count for a breaker turned on after it": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, (20, STRIP, "on"), (40, SOCKET, "on")],
        states={STRIP: "off", SOCKET: "unavailable"},
        reports=[(3, SOCKET, "off")],
        change=_strip_between(off_in_modes=["away"]),
    ),
    "a socket that drops out lets its breaker go": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), (0.5, TV, "off"), (1, PUMP, "off"), (1.5, BREAKER, "off")]
        + [(5, SOCKET, "off")],
        drops={SOCKET: 1},
        reports=[(1.2, SOCKET, "unavailable"), (1.3, SOCKET, "on")],
    ),
    "a socket that keeps dropping out lets the others go first": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), (6, BREAKER, "off"), (12, TV, "off"), (18, PUMP, "off")]
        + [(at, SOCKET, "off") for at in (24, 29, 34)],
        drops={SOCKET: 3},
        reports=[
            (at + after, SOCKET, state)
            for at in (0, 6, 12)
            for after, state in ((1, "unavailable"), (5.5, "on"))
        ],
        change=lambda devices: devices["house"].update(mode_switch_delay_ms=6000),
    ),
    "its later confirmation starts no pause": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), (0.5, BREAKER, "off"), (1, TV, "off"), (1.5, PUMP, "off")],
        delays={SOCKET: 0.3},
        reports=[(0.1, SOCKET, "unavailable"), (0.2, SOCKET, "on")],
    ),
    "back to normal during the Off pause": _Timeline(
        TO_AWAY,
        [(0, SOCKET, "off"), *OTHERS_OFF, (2, TV, "on"), (2.5, PUMP, "on"), (3, SOCKET, "on")],
        then=(2, "normal"),
    ),
    "back to away during the On pause": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON]
        + [(5, BREAKER, "off"), (5.5, TV, "off"), (6, PUMP, "off")],
        then=(5, "away"),
    ),
    "on to night during the On pause": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, (5, TV, "off"), (20, SOCKET, "off")],
        then=(5, "night"),
        reports=[(10, SOCKET, "on")],
    ),
    # The breaker's repeated On is confirmed at the end of its window.
    "an early return counts from the On of the run before": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON]
        + [(2, TV, "off"), (2.5, BREAKER, "on"), (7.5, SOCKET, "off")],
        states={SOCKET: "unavailable"},
        delays={BREAKER: 4},
        reports=[(1.5, SOCKET, "on")],
        then=(2, "night"),
    ),
    "a return during a failed On does not count for the next one": _Timeline(
        TO_NORMAL,
        [(0, BREAKER, "on"), *OTHERS_ON, *((at, BREAKER, "on") for at in (5, 10))]
        + [(at, SOCKET, "on") for at in (15, 20, 25)]
        + [(32, TV, "off"), (32.5, BREAKER, "on"), (52.5, SOCKET, "off")],
        states={SOCKET: "unavailable"},
        drops={BREAKER: 3, SOCKET: 3},
        reports=[(7, SOCKET, "off"), (40, SOCKET, "on")],
        then=(32, "night"),
    ),
}


@pytest.mark.parametrize("line", TIMELINES.values(), ids=TIMELINES)
def test_a_device_waits_for_those_above_and_behind_it(run, line):
    async def scenario(house):
        start, mode = line.modes
        await house.select(start)
        await house.settled()
        for entity_id, state in line.states.items():
            house.set(entity_id, state)
        house.devices.drops.update(line.drops)
        house.devices.delays.update({e: [delay] for e, delay in line.delays.items()})
        house.take()
        loop = asyncio.get_running_loop()
        # Past the time between devices since the last command.
        await advance(1)
        began = loop.time()
        for at, entity_id, state in line.reports:
            loop.call_at(began + at, house.set, entity_id, state)
        await house.select(mode)
        if line.then is not None:
            at, mode = line.then
            await advance(at)
            await house.select(mode)
        await advance(60)
        assert [
            (round(at - began, 2), entity_id, service.removeprefix("turn_"))
            for at, entity_id, service in house.devices.sent
        ] == line.sent

    run(scenario, _edited(line.change))


def test_try_again_waits_for_the_socket_again(run):
    async def scenario(house):
        house.devices.drops.update({SOCKET: 4, BREAKER: 3})
        await house.select("away")
        await house.settled()
        assert house.ids("failed") == ["socket", "breaker"]
        house.take()
        await house.call("retry_house_mode_devices")
        await house.settled()
        assert house.take() == _turned("off", SOCKET, SOCKET, BREAKER)

    run(scenario)


def test_try_again_does_not_wait_for_a_pause_elsewhere(run):
    async def scenario(house):
        house.devices.drops[TV] = 3
        await house.select("away")
        await house.until(lambda: house.ids("failed") == ["tv"])
        assert house.take()[-1] == (TV, "turn_off")
        await house.call("retry_house_mode_devices")
        await advance(1)
        assert house.take() == _turned("off", TV)
        assert BREAKER not in house.off()

    run(scenario, _edited(_pauses(30, 20)))


def test_pausing_the_switching_during_a_wait_sends_nothing_until_resumed(run):
    async def scenario(house):
        await house.select("away")
        await house.until(lambda: len(house.devices.sent) == 3)
        await house.switch.async_turn_off()
        assert house.take() == _turned("off", SOCKET, TV, PUMP)
        await advance(30)
        assert house.take() == []
        await house.switch.async_turn_on()
        await house.settled()
        assert house.take() == _turned("off", BREAKER)

    run(scenario)


# --- a change during a run ---------------------------------------------------


@pytest.mark.parametrize("late,raises", [(0.0, False), (3.0, False), (3.0, True)])
def test_changing_back_at_once_ends_with_everything_on(run, late, raises):
    """Also when the first Off is reported after the second run's On call returned."""

    async def scenario(house):
        house.devices.delays[SOCKET] = [late, 0.1]
        await house.select("night")
        await house.until(lambda: house.devices.sent)
        if not late:
            await house.until(lambda: SOCKET in house.off())
        if raises:
            def fail_once():
                house.devices.on_call.clear()
                raise HomeAssistantError("failed send")

            house.devices.on_call[SOCKET] = fail_once
        await house.select("normal")
        await house.settled()
        assert house.off() == set()
        sent = house.take()
        assert sent[:2] == [(SOCKET, "turn_off"), (SOCKET, "turn_on")]
        # The late report of Off is noticed and answered; nothing else was touched.
        assert sent[2:] == ([(SOCKET, "turn_on")] if late else [])
        assert house.stored["pending"] == {} and house.stored["unconfirmed"] == []

    run(scenario)


@pytest.mark.parametrize("preparing", [None, SOCKET, TV])
def test_cancelling_during_a_write_keeps_only_commands_actually_sent(run, preparing):
    async def scenario(house):
        house.devices.hangs[SOCKET] = 1
        with hold_writes(
            HOUSE_MODE_DEVICES_STORAGE_KEY,
            when=lambda data: preparing is None or preparing in data["unconfirmed"],
        ) as (entered, release):
            await house.select("away")
            await house.until(entered.is_set)
            pause = asyncio.create_task(house.switch.async_turn_off())
            await house.settled()
            release.set()
        await pause
        sent = [SOCKET] if preparing == TV else []
        assert house.take() == _turned("off", *sent)
        assert not house.stored["enabled"]
        assert set(house.stored["pending"]) == ASSIGNED
        assert house.stored["unconfirmed"] == sent
        house.set(SOCKET, "off")
        await house.switch.async_turn_on()
        await house.settled()
        # The breaker waits only for a socket that was sent its command.
        order = (SOCKET, TV, PUMP, BREAKER) if sent else (BREAKER, TV, PUMP)
        assert house.take() == _turned("off", *order)
        assert house.off() == OFF["away"]

    run(scenario)


@pytest.mark.parametrize("attempt", [1, 2])
def test_pausing_during_confirmation_or_retry_stops_further_calls(run, attempt):
    async def scenario(house):
        house.devices.drops[SOCKET] = 3
        await house.select("night")
        await house.until(lambda: [e for _, e, _ in house.devices.sent].count(SOCKET) == attempt)
        await house.switch.async_turn_off()
        assert house.take() == _turned("off", SOCKET, *([TV, SOCKET] if attempt == 2 else []))
        assert house.stored["unconfirmed"] == [SOCKET]
        await house.restart()
        assert house.take() == []

    run(scenario)


def test_failed_initial_write_prevents_dispatch_until_retry(run):
    async def scenario(house):
        with lose_writes(HOUSE_MODE_DEVICES_STORAGE_KEY):
            await house.select("away")
            await house.settled()
            assert house.stored["mode"] == "normal"
            assert house.take() == []
        await house.call("retry_house_mode_devices")
        await house.settled()
        assert house.off() == OFF["away"]

    run(scenario)


@pytest.mark.parametrize("enabled", [False, True])
def test_a_failed_switch_write_leaves_the_previous_state(run, enabled):
    async def scenario(house):
        if enabled:
            await house.switch.async_turn_off()
            await house.select("away")
        with (
            lose_writes(HOUSE_MODE_DEVICES_STORAGE_KEY),
            pytest.raises(HomeAssistantError, match=HOUSE_MODE_DEVICES_STORAGE_KEY),
        ):
            await (house.switch.async_turn_on() if enabled else house.switch.async_turn_off())
        assert house.switch.is_on == house.stored["enabled"] == (not enabled)
        assert house.take() == []

    run(scenario)


def test_a_mode_changed_by_the_command_itself_wins(run):
    async def scenario(house):
        async def back_to_normal() -> None:
            house.devices.on_call.clear()
            await house.select("normal")

        house.devices.on_call[SOCKET] = back_to_normal
        await house.select("night")
        await house.settled()
        assert house.take() == [(SOCKET, "turn_off"), (SOCKET, "turn_on")]
        assert house.stored["mode"] == "normal" and house.stored["pending"] == {}

    run(scenario)


# --- devices that did not switch ---------------------------------------------


@pytest.mark.parametrize("state", ["off", "unavailable"])
def test_first_send_checks_state_after_writing_the_marker(run, state):
    async def scenario(house):
        with hold_writes(
            HOUSE_MODE_DEVICES_STORAGE_KEY,
            when=lambda data: SOCKET in data["unconfirmed"],
        ) as (entered, release):
            await house.select("night")
            await house.until(entered.is_set)
            # The state is already visible but its event has not arrived yet.
            house.hass.states.set(SOCKET, FakeState(state))
            release.set()
        await house.settled()
        assert house.take() == _turned("off", TV)
        assert house.ids("waiting") == (["socket"] if state == "unavailable" else [])
        assert house.stored["unconfirmed"] == []

    run(scenario)


def test_a_socket_that_lost_power_gets_no_retry_until_available(run):
    async def scenario(house):
        def lose_power() -> None:
            house.devices.on_call.clear()
            house.set(SOCKET, "unavailable")

        house.devices.drops[SOCKET] = 1
        house.devices.on_call[SOCKET] = lose_power
        await house.select("away")
        await house.settled()
        assert house.take() == _turned("off", SOCKET, BREAKER, TV, PUMP)
        assert house.ids("waiting") == ["socket"]
        house.set(SOCKET, "on")
        await house.settled()
        assert house.take() == _turned("off", SOCKET)

    run(scenario)


def test_reaching_target_while_queued_retires_even_the_last_device(run):
    async def scenario(house):
        await house.select("away")
        await house.until(lambda: len(house.devices.sent) == 3)
        house.set(BREAKER, "off")
        house.set(BREAKER, "on")
        await house.until(lambda: BREAKER not in house.stored["pending"])
        await house.settled()
        await house.restart()
        await house.settled()
        assert house.take() == _turned("off", SOCKET, TV, PUMP)

    run(scenario)


def test_exhausted_attempts_do_not_force_a_later_send(run):
    async def scenario(house):
        house.devices.drops[TV] = 3
        await house.select("night")
        await house.settled()
        assert house.ids("failed") == ["tv"]
        assert house.stored["unconfirmed"] == []
        house.take()
        await house.select("normal")
        await house.settled()
        assert house.take() == _turned("on", SOCKET)

    run(scenario)


def test_an_unconfirmed_control_reused_by_another_device_is_forgotten(run):
    async def scenario(house):
        house.devices.drops[SOCKET] = 1
        await house.select("night")
        await house.until(lambda: house.devices.sent)
        assert house.stored["unconfirmed"] == [SOCKET]
        house.take()
        await house.restart(
            _edited(lambda devices: devices["socket"].update(id="replacement")),
            meanwhile=lambda: house.set(SOCKET, "off"),
        )
        await house.settled()
        assert house.take() == _turned("off", TV)
        assert house.stored["unconfirmed"] == []

    run(scenario)


def test_an_unconfirmed_device_fails_until_it_is_retried_or_comes_back(run):
    async def scenario(house):
        house.devices.drops[TV] = 6
        await house.select("night")
        await house.settled()
        assert house.take().count((TV, "turn_off")) == 3
        assert house.progress["failed"] == [{"device_id": "tv", "target": "turn_off"}]
        assert house.progress["totals"] == {"turn_off": 2, "turn_on": 2}

        # A change that is no return from unavailable is not answered.
        house.set(TV, "paused")
        assert await house.call("retry_house_mode_devices") == {"success": True}
        assert house.progress["progress"] == {"target": "turn_off", "done": 0, "total": 1}
        await house.settled()
        assert house.take() == _turned("off", TV, TV, TV)

        house.set(TV, "unavailable")
        assert (house.ids("waiting"), house.ids("failed")) == (["tv"], [])
        house.set(TV, "on")
        await house.settled()
        assert house.take() == _turned("off", TV)
        assert house.off() == OFF["night"]
        assert house.progress["failed"] == []

    run(scenario)


def test_a_device_that_comes_back_during_its_last_attempt_is_tried_again(run):
    async def scenario(house):
        house.devices.drops[TV] = 3
        await house.select("night")
        await house.until(lambda: [e for _, e, _ in house.devices.sent].count(TV) == 3)
        house.set(TV, "unavailable")
        house.set(TV, "on")
        await house.settled()
        assert house.off() == OFF["night"]

    run(scenario)


def test_a_device_that_gets_there_by_itself_is_done_and_then_left_alone(run):
    async def scenario(house):
        house.set(PUMP, "unavailable")
        house.devices.drops[TV] = 3
        await house.select("away")
        await house.settled()
        assert (house.ids("waiting"), house.ids("failed")) == (["pump"], ["tv"])
        house.take()
        house.set(PUMP, "off")
        house.set(TV, "off")
        assert house.progress["waiting"] == house.progress["failed"] == []
        # Confirmed: a manual change stands, also over a restart and a save.
        house.set(PUMP, "on")
        await house.restart()
        await house.settled()
        await house.save_config(_edited(lambda devices: devices["lamp"].update(name="Other")))
        await house.settled()
        assert house.take() == []
        await house.select("night")
        await house.settled()
        assert house.off() == OFF["night"]

    run(scenario)


@pytest.mark.parametrize("missing", ["unavailable", "unknown", None])
def test_a_device_without_a_state_is_switched_when_it_has_one(run, missing):
    async def scenario(house):
        if missing is None:
            house.hass.states.remove(PUMP)
        else:
            house.set(PUMP, missing)
        await house.select("away")
        await house.settled()
        assert house.ids("waiting") == ["pump"]
        assert PUMP not in {entity_id for entity_id, _service in house.take()}
        await house.restart()
        await house.settled()
        assert house.take() == []
        house.set(PUMP, "on")
        await house.settled()
        assert house.take() == _turned("off", PUMP)

    run(scenario)


# --- restarts and saves ------------------------------------------------------


def _drop(*ids: str) -> Callable[[dict], None]:
    """The devices by id leave every list."""

    def change(devices):
        for id in ids:
            del devices[id]["off_in_modes"]

    return change


def _remove(id: str) -> Callable[[dict], None]:
    return lambda devices: devices["consumers"].remove(devices[id])


def _schedulable(devices: dict) -> None:
    _drop("pump")(devices)
    devices["pump"].update(
        schedulable=True,
        consumption={
            **devices["pump"]["consumption"],
            "projection": {"strategy": "fixed", "hourly_energy_kwh": 1.0},
        },
    )


def _other_control(devices: dict) -> None:
    devices["pump"]["controls"]["switch"]["entity_id"] = "switch.other"


@pytest.mark.parametrize(
    ("change", "sent"),
    [
        pytest.param(lambda devices: None, [], id="the same config"),
        pytest.param(
            lambda devices: devices["lamp"].update(off_in_modes=["away"]),
            _turned("off", LAMP),
            id="newly off in the mode",
        ),
        pytest.param(
            lambda devices: devices["lamp"].update(off_in_modes=["night"]),
            [],
            id="assigned to another mode only",
        ),
        pytest.param(
            lambda devices: devices["pump"].update(off_in_modes=["night"]),
            _turned("on", PUMP),
            id="no longer off in the mode",
        ),
        pytest.param(_drop("pump", "tv"), _turned("on", TV, PUMP), id="its list emptied"),
        pytest.param(_remove("pump"), [], id="deleted"),
        pytest.param(_schedulable, [], id="schedulable now"),
        pytest.param(_other_control, [], id="another control that is newly off"),
    ],
)
def test_a_saved_config_changes_only_what_the_mode_keeps_off(run, change, sent):
    async def scenario(house):
        await house.select("away")
        await house.settled()
        house.take()
        house.set(LAMP, "on")
        house.set("switch.other", "on")
        assert (await house.save_config(_edited(change)))["success"]
        await house.settled()
        assert house.take() == sent
        assert house.stored["pending"] == {}
        if change is _other_control:
            assert house.stored["off"]["switch.other"] == ["pump"]

    run(scenario)


@pytest.mark.parametrize("change", [_remove("pump"), _schedulable, _other_control])
def test_a_waiting_device_that_is_no_longer_there_is_forgotten(run, change):
    async def scenario(house):
        house.set(PUMP, "unavailable")
        await house.select("away")
        await house.settled()
        house.take()
        assert PUMP in house.stored["pending"]
        assert (await house.save_config(_edited(change)))["success"]
        await house.settled()
        house.set(PUMP, "on")
        await house.settled()
        assert house.take() == []
        assert house.stored["pending"] == {}

    run(scenario)


@pytest.mark.parametrize("fail", [False, True])
def test_config_write_stops_queued_commands_and_failure_resumes_them(run, fail):
    async def scenario(house):
        house.devices.delays[SOCKET] = [2]
        await house.select("away")
        await house.until(lambda: house.devices.sent)
        with (
            lose_writes(STORAGE_KEY) if fail else nullcontext(),
            hold_writes(STORAGE_KEY) as (entered, release),
        ):
            save = asyncio.create_task(house.save_config(_edited(_schedulable)))
            await house.until(entered.is_set)
            await house.until(lambda: SOCKET in house.off())
            assert house.take() == _turned("off", SOCKET)
            release.set()
            reply = await save
        await house.settled()
        if fail:
            assert reply == "config_not_stored"
            assert PUMP in house.off()
        else:
            assert reply["success"]
            assert PUMP not in house.off()

    run(scenario)


def test_refused_unload_after_config_save_resumes_switching(run, monkeypatch):
    async def scenario(house):
        entries = house.hass.config_entries

        async def reload(entry_id):
            return await async_unload_entry(house.hass, entries.async_get_entry(entry_id))

        async def refuse(*args):
            return False

        monkeypatch.setattr(entries, "async_reload", reload)
        monkeypatch.setattr(entries, "async_unload_platforms", refuse, raising=False)
        reply = await house.save_config(_config())
        assert not reply["reloadSucceeded"] and reply["reloadError"] is None

        await house.select("night")
        await house.settled()
        assert house.take() == _turned("off", SOCKET, TV)

    run(scenario)


@pytest.mark.parametrize("platforms", [True, False])
def test_unload_stops_the_queue_before_waiting_for_platforms_or_periods(run, monkeypatch, platforms):
    async def scenario(house):
        house.devices.delays[SOCKET] = [2]
        await house.select("away")
        await house.until(lambda: house.devices.sent)
        if platforms:
            entered, release = asyncio.Event(), asyncio.Event()

            async def block(*args):
                entered.set()
                await release.wait()
                return False

            monkeypatch.setattr(
                house.hass.config_entries, "async_unload_platforms", block, raising=False
            )
            unload = asyncio.create_task(async_unload_entry(house.hass, house.entry))
            await house.until(entered.is_set)
        else:
            with hold_writes(HOUSE_MODES_STORAGE_KEY) as (entered, release):
                edit = asyncio.create_task(
                    house.save("2026-07-01T10:00", "2026-07-02T10:00", mode="night")
                )
                await house.until(entered.is_set)
            unload = asyncio.create_task(house.coordinator.async_unload())
        await house.until(lambda: SOCKET in house.off())
        assert house.take() == _turned("off", SOCKET)
        release.set()
        await unload
        if not platforms:
            await edit

    run(scenario)


@pytest.mark.parametrize("change", [_remove("pump"), _schedulable, _other_control])
def test_paused_reload_durably_forgets_a_removed_device(run, change):
    async def scenario(house):
        house.set(PUMP, "unavailable")
        await house.select("away")
        await house.settled()
        await house.switch.async_turn_off()
        house.take()
        await house.restart(_edited(change))
        await house.until(lambda: PUMP not in house.stored["pending"])
        assert PUMP not in house.stored["off"]
        house.set(PUMP, "off")
        await house.restart(_edited(_drop("pump")))
        await house.switch.async_turn_on()
        await house.settled()
        assert house.take() == []

    run(scenario)


def test_the_assignment_reverses_a_waiting_devices_target(run):
    """Both ways: the active mode leaves its list, and comes back into it."""

    async def scenario(house):
        house.set(PUMP, "unavailable")
        await house.select("away")
        await house.settled()
        without = _edited(_drop("pump"))
        await house.save_config(without)
        await house.settled()
        assert house.progress["waiting"] == [{"device_id": "pump", "target": "turn_on"}]
        # Still owed after another save, though no list names the device now.
        await house.save_config(without)
        await house.settled()
        assert house.progress["waiting"] == [{"device_id": "pump", "target": "turn_on"}]
        await house.save_config(_config())
        await house.settled()
        assert house.progress["waiting"] == [{"device_id": "pump", "target": "turn_off"}]
        house.take()
        house.set(PUMP, "on")
        await house.settled()
        assert house.take() == _turned("off", PUMP)

    run(scenario)


def test_nothing_is_sent_when_nothing_is_stored_yet(run):
    async def scenario(house):
        await house.select("away")
        await house.settled()
        await house.restart(
            meanwhile=lambda: (
                house.documents.pop(HOUSE_MODE_DEVICES_STORAGE_KEY),
                house.set(PUMP, "on"),
                house.take(),
            )
        )
        await house.until(lambda: HOUSE_MODE_DEVICES_STORAGE_KEY in house.documents)
        await house.settled()
        assert house.take() == []
        assert house.stored["mode"] == "away" and set(house.stored["off"]) == OFF["away"]

    run(scenario)


def test_a_mode_that_changed_while_helman_was_down_is_a_full_switch(run, freeze_now):
    async def scenario(house):
        await house.save("2026-07-20T10:00", "2026-07-20T12:00", mode="night")
        await house.settled()
        house.take()
        # Switched off by hand: normal turns on every assigned device.
        house.set(PUMP, "off")
        await house.restart(
            _edited(_drop("tv")),
            meanwhile=lambda: freeze_now(datetime(2026, 7, 20, 13, tzinfo=PRAGUE)),
        )
        await house.settled()
        assert house.take() == _turned("on", TV, PUMP, SOCKET)

    run(scenario)


def test_mode_changes_wait_for_home_assistant_to_start(run):
    async def scenario(house):
        house.hass.state = CoreState.starting
        await house.restart()
        await house.select("night")
        house.devices.tracker.change(SOCKET, "unavailable")
        await house.settled()
        assert house.take() == []
        house.hass.state = CoreState.running
        house.hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        await house.until(lambda: house.ids("waiting") == ["socket"])
        await house.settled()
        assert house.take() == _turned("off", TV)

    run(scenario)


def test_a_reload_during_a_run_continues_with_the_unconfirmed_devices(run):
    async def scenario(house):
        house.devices.drops[TV] = 1
        stored = []
        house.devices.on_call[SOCKET] = lambda: stored.append(
            (set(house.stored["pending"]), house.stored["unconfirmed"])
        )
        await house.select("away")
        await house.until(lambda: house.devices.sent)
        # The work was stored before the first command.
        assert stored == [(OFF["away"], [SOCKET])]
        await house.until(lambda: {SOCKET, TV} <= {e for _, e, _ in house.devices.sent})
        assert set(house.stored["pending"]) == {BREAKER, TV, PUMP}
        # A finished device is not repeated, not even one changed by hand since.
        house.set(SOCKET, "on")
        house.take()
        await house.coordinator.async_unload()
        # The pump, the TV's first retry and the breaker's pause would now be due.
        await advance(CONFIRM_TIMEOUT_S)
        assert house.take() == []
        assert house.stored["unconfirmed"] == [TV]
        await house.load()
        await house.settled()
        assert house.take() == _turned("off", BREAKER, TV, PUMP)
        assert house.off() == OFF["away"] - {SOCKET}

    run(scenario)


def test_deleting_the_active_mode_turns_its_devices_on(run):
    """Also the one that was off in no other mode; one made schedulable is left alone."""

    def without_away(devices):
        devices["house"]["modes"].pop()
        del devices["breaker"]["off_in_modes"]
        for id in ("socket", "tv"):
            devices[id]["off_in_modes"] = ["night"]
        _schedulable(devices)

    async def scenario(house):
        await house.select("away")
        await house.settled()
        house.take()
        saved = await house.save_config(_edited(without_away), remove_house_modes=["away"])
        assert saved["success"], saved
        await house.settled()
        assert house.take() == _turned("on", BREAKER, TV, SOCKET)

    run(scenario)


# --- the control switch ------------------------------------------------------


def test_the_paused_switch_sends_nothing_and_resuming_applies_the_mode(run):
    async def scenario(house):
        assert house.switch.is_on
        await house.switch.async_turn_off()
        await house.select("away")
        await house.call("retry_house_mode_devices")
        await house.restart(_edited(lambda devices: devices["lamp"].update(off_in_modes=["away"])))
        await house.settled()
        assert house.take() == []
        assert not house.switch.is_on
        house.set(LAMP, "on")
        await house.switch.async_turn_on()
        await house.settled()
        assert house.take() == _turned("off", SOCKET, TV, PUMP, LAMP, BREAKER)
        # Resuming applies to all of them, also one changed by hand before.
        await house.switch.async_turn_off()
        house.set(PUMP, "on")
        await house.switch.async_turn_on()
        await house.settled()
        assert house.take() == _turned("off", PUMP)

    run(scenario)


def test_the_switch_carries_the_progress_of_each_half(run):
    def swap(devices):
        devices["pump"]["off_in_modes"] = ["night"]
        devices["house"]["mode_switch_off_pause_s"] = 0

    async def scenario(house):
        seen = []

        def note() -> None:
            progress = house.progress["progress"]
            if progress is not None and progress not in seen:
                seen.append(progress)

        await house.select("night")
        await house.settled()
        async_dispatcher_connect(
            house.hass, entry_signal(SIGNAL_HOUSE_MODE_DEVICES, "helman-entry"), note
        )
        await house.select("away")
        await house.settled()
        return seen

    assert run(scenario, _edited(swap)) == [
        {"target": "turn_off", "done": 0, "total": 3},
        {"target": "turn_off", "done": 1, "total": 3},
        {"target": "turn_off", "done": 2, "total": 3},
        {"target": "turn_on", "done": 0, "total": 1},
    ]
