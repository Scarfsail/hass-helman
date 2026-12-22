"""The house mode websocket commands over a coordinator whose stores are in memory."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
from unittest.mock import patch

from _fakes import (
    FakeConnection,
    FakeHass,
    FakeStorage,
    loaded_config_entries,
    make_coordinator,
)

from custom_components.helman import websockets
from custom_components.helman.const import DOMAIN


class UserConnection(FakeConnection):
    """Not an administrator's."""

    class user:
        is_admin = False


class AdminConnection(FakeConnection):
    class user:
        is_admin = True


class HouseModeCommands:
    """The real handlers over a coordinator whose stores are in memory."""

    def __init__(self, config: dict | None = None) -> None:
        self.hass = FakeHass()
        storage = FakeStorage(config=config)
        self.hass.data[DOMAIN] = {"storage": storage}
        self.coordinator = make_coordinator(_hass=self.hass, _storage=storage)
        self.hass.config_entries = loaded_config_entries(self.coordinator)

    async def call(self, name: str, **msg):
        """The command's result, or its error's (code, message)."""
        connection = UserConnection()
        handler = getattr(websockets, f"ws_{name}")
        outcome = getattr(handler, "__wrapped__", handler)(
            self.hass, connection, {"id": 1, "type": f"helman/{name}", **msg}
        )
        if asyncio.iscoroutine(outcome):
            await outcome
        if connection.errors:
            return connection.errors[0][1:]
        return connection.results[0][1]

    async def save(self, start: str, end: str | None = None, *, mode="vacation", **msg):
        if end is not None:
            msg["end"] = end
        return await self.call("save_house_mode_period", mode=mode, start=start, **msg)

    async def periods(self) -> list[dict]:
        return (await self.call("get_house_modes"))["periods"]


@contextmanager
def lose_writes(key: str) -> Iterator[None]:
    """Writes of ``key`` fail as on a full disk: Home Assistant only logs them."""
    from homeassistant.helpers.storage import Store

    save = Store.async_save

    async def async_save(store, data):
        if store.key != key:
            await save(store, data)

    with patch.object(Store, "async_save", async_save):
        yield


@contextmanager
def hold_writes(
    key: str, *, when=lambda data: True
) -> Iterator[tuple[asyncio.Event, asyncio.Event]]:
    """Park writes of ``key`` until the second event; the first says one is parked."""
    from homeassistant.helpers.storage import Store

    save, entered, release = Store.async_save, asyncio.Event(), asyncio.Event()

    async def async_save(store, data):
        if store.key == key and when(data):
            entered.set()
            await release.wait()
        await save(store, data)

    with patch.object(Store, "async_save", async_save):
        yield entered, release
