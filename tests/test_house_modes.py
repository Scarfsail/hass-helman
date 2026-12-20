"""The house mode periods: which mode an instant is in, what each mode learns
from, and the websocket commands that edit the list (#874)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from unittest.mock import Mock
from zoneinfo import ZoneInfo

import pytest

from _fakes import (
    FakeConnection,
    FakeHass,
    FakeStorage,
    in_memory_stores,
    loaded_config_entries,
    make_coordinator,
)
from custom_components.helman import websockets
from custom_components.helman.const import (
    CONFIG_DOCUMENT_VERSION,
    DOMAIN,
    HOUSE_MODES_STORAGE_KEY,
    STORAGE_KEY,
)
from custom_components.helman.house_modes import (
    HouseMode,
    HouseModeTimeline,
    HousePeriod,
    merge_spans,
)
from custom_components.helman.storage import HelmanStorage, config_revision

PRAGUE = ZoneInfo("Europe/Prague")
UTC = ZoneInfo("UTC")
NOW = datetime(2026, 7, 20, 10, 30, tzinfo=PRAGUE)
MIN_DAYS = 14


def _at(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=PRAGUE).astimezone(UTC)


def _timeline(*periods: tuple[str, str, str | None]) -> HouseModeTimeline:
    """Periods as (mode, start, end), in local wall time."""
    return HouseModeTimeline(
        tuple(
            HousePeriod(str(index), mode, _at(start), None if end is None else _at(end))
            for index, (mode, start, end) in enumerate(periods)
        )
    )


def test_periods_are_half_open_and_a_mixed_hour_has_no_mode():
    timeline = _timeline(
        ("vacation", "2026-07-01T08:15", "2026-07-03T10:00"),
        ("guests", "2026-07-03T10:00", None),
    )

    assert [
        timeline.mode_at(_at(text))
        for text in (
            "2026-07-01T08:00",
            "2026-07-01T08:15",
            "2026-07-03T09:59",
            "2026-07-03T10:00",
            "2030-01-01T00:00",
        )
    ] == ["normal", "vacation", "vacation", "guests", "guests"]
    assert [
        timeline.mode_of_hour(_at(text))
        for text in (
            "2026-07-01T07:00",
            "2026-07-01T08:00",
            "2026-07-01T09:00",
            "2026-07-03T09:00",
            "2026-07-03T10:00",
        )
    ] == ["normal", None, "vacation", "vacation", "guests"]


# The window: 56 days before 2026-07-20, up to its last whole hour.
WINDOW_START = "2026-05-25T00:00"
CUTOFF = "2026-07-20T10:00"


@pytest.mark.parametrize(
    ("periods", "mode", "window", "older"),
    [
        pytest.param(
            [
                ("vacation", "2026-03-01T00:00", "2026-03-20T00:00"),
                ("vacation", "2026-07-01T00:00", "2026-07-16T00:00"),
            ],
            "vacation",
            [("2026-07-01T00:00", "2026-07-16T00:00")],
            [],
            id="enough in the window",
        ),
        pytest.param(
            [
                ("vacation", "2026-01-01T00:00", "2026-01-20T00:00"),
                ("vacation", "2026-04-01T08:15", "2026-04-04T10:30"),
                ("vacation", "2026-07-01T00:00", "2026-07-11T00:00"),
            ],
            "vacation",
            [("2026-07-01T00:00", "2026-07-11T00:00")],
            # 4 days short: 3 d 1 h from April, the remaining 23 h from January.
            [
                ("2026-01-19T01:00", "2026-01-20T00:00"),
                ("2026-04-01T09:00", "2026-04-04T10:00"),
            ],
            id="older time is added newest first until there is enough",
        ),
        pytest.param(
            [("vacation", "2026-07-01T00:00", "2026-07-03T00:00")],
            "vacation",
            [("2026-07-01T00:00", "2026-07-03T00:00")],
            [],
            id="no older time",
        ),
        pytest.param(
            [("vacation", "2026-05-01T00:00", "2026-07-18T00:00")],
            "normal",
            [("2026-07-18T00:00", "2026-07-20T10:00")],
            [("2026-04-19T10:00", "2026-05-01T00:00")],
            id="normal after a long vacation",
        ),
        pytest.param(
            [("vacation", "2026-07-19T08:00", None)],
            "vacation",
            [("2026-07-19T08:00", "2026-07-20T10:00")],
            [],
            id="an open period",
        ),
        pytest.param(
            [("vacation", "2026-05-10T00:00", "2026-05-30T00:00")],
            "vacation",
            [("2026-05-25T00:00", "2026-05-30T00:00")],
            [("2026-05-16T00:00", "2026-05-25T00:00")],
            id="a period across the window's start",
        ),
        pytest.param(
            [("vacation", "2026-06-01T00:00", "2026-06-02T00:00")],
            "normal",
            [
                ("2026-05-25T00:00", "2026-06-01T00:00"),
                ("2026-06-02T00:00", "2026-07-20T10:00"),
            ],
            [],
            id="normal with enough left in its window",
        ),
    ],
)
def test_training_spans(periods, mode, window, older):
    spans = _timeline(*periods).training_spans(
        mode,
        window_start=_at(WINDOW_START),
        cutoff=_at(CUTOFF),
        min_history_days=MIN_DAYS,
    )

    assert spans.window == [(_at(start), _at(end)) for start, end in window]
    assert spans.older == [(_at(start), _at(end)) for start, end in older]


def test_a_window_shortened_by_daylight_saving_alone_reaches_no_further():
    """14 local days across the spring change are 14 days less an hour."""
    window_start, cutoff = _at("2026-03-20T00:00"), _at("2026-04-03T00:00")
    assert cutoff - window_start == timedelta(days=MIN_DAYS, hours=-1)

    spans = HouseModeTimeline().training_spans(
        "normal", window_start=window_start, cutoff=cutoff, min_history_days=MIN_DAYS
    )

    assert spans == ([(window_start, cutoff)], [])


def test_older_stretches_that_touch_are_one_read():
    timeline = _timeline(
        ("vacation", "2026-05-01T00:00", "2026-05-03T00:00"),
        ("guests", "2026-05-03T00:00", "2026-05-05T00:00"),
        ("guests", "2026-05-08T10:15", "2026-05-09T00:00"),
    )
    spans = [
        timeline.training_spans(
            mode,
            window_start=_at(WINDOW_START),
            cutoff=_at(CUTOFF),
            min_history_days=MIN_DAYS,
        )
        for mode in ("normal", "vacation", "guests")
    ]

    assert merge_spans(span for mode_spans in spans for span in mode_spans.older) == [
        (_at("2026-05-01T00:00"), _at("2026-05-05T00:00")),
        (_at("2026-05-08T11:00"), _at("2026-05-09T00:00")),
    ]


def test_nights_in_a_mode_without_its_own_forecast_stay_normal_time():
    nights = _timeline(
        *(
            ("night", f"{start:%Y-%m-%dT%H:%M}", f"{start + timedelta(hours=8):%Y-%m-%dT%H:%M}")
            for start in (datetime(2026, 6, 7, 23) + timedelta(days=day) for day in range(42))
        )
    )
    window = {"window_start": _at("2026-06-08T00:00"), "cutoff": _at(CUTOFF)}

    def normal_window(own_forecast: bool) -> list:
        mode = HouseMode("night", "Night", None, None, own_forecast)
        return (
            nights.own_forecast({"night": mode})
            .training_spans("normal", **window, min_history_days=MIN_DAYS)
            .window
        )

    assert normal_window(False) == [(window["window_start"], window["cutoff"])]
    assert len(normal_window(True)) == 42


# --- the websocket commands --------------------------------------------------


class _UserConnection(FakeConnection):
    """Not an administrator's."""

    class user:
        is_admin = False


class _AdminConnection(FakeConnection):
    class user:
        is_admin = True


class _Commands:
    """The real handlers over a coordinator whose stores are in memory."""

    def __init__(self, config: dict | None = None) -> None:
        self.hass = FakeHass()
        storage = FakeStorage(config=config)
        self.hass.data[DOMAIN] = {"storage": storage}
        self.coordinator = make_coordinator(_hass=self.hass, _storage=storage)
        self.hass.config_entries = loaded_config_entries(self.coordinator)

    async def call(self, name: str, **msg):
        """The command's result, or its error's (code, message)."""
        connection = _UserConnection()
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


@pytest.fixture
def documents(freeze_now):
    freeze_now(NOW)
    with in_memory_stores() as documents:
        yield documents


def test_a_period_is_added_edited_and_deleted(documents):
    async def run():
        commands = _Commands()
        assert await commands.save("2026-08-01T18:00", "2026-08-08T15:00") == {"success": True}
        [added] = await commands.periods()
        # Moving it within its own time is no conflict with itself.
        assert await commands.save("2026-08-02T18:00", period_id=added["id"]) == {
            "success": True
        }
        edited = await commands.periods()
        saved = [dict(p) for p in documents[HOUSE_MODES_STORAGE_KEY]["periods"]]
        await commands.call("delete_house_mode_period", period_id=added["id"])
        return added, edited, saved, await commands.periods()

    added, edited, saved, left = asyncio.run(run())

    assert (added["mode"], added["start"], added["end"]) == (
        "vacation",
        "2026-08-01T18:00:00+02:00",
        "2026-08-08T15:00:00+02:00",
    )
    assert edited == [{**added, "start": "2026-08-02T18:00:00+02:00", "end": None}]
    assert saved == [{**added, "start": "2026-08-02T16:00:00+00:00", "end": None}]
    assert left == []


def test_a_period_across_a_clock_change_keeps_its_local_times(documents):
    async def run():
        commands = _Commands()
        # The spring change, and an end in the repeated autumn hour: its first.
        await commands.save("2026-03-28T18:00", "2026-03-30T18:00")
        await commands.save("2026-10-24T18:00", "2026-10-25T02:30")
        return await commands.periods()

    assert [(p["start"], p["end"]) for p in asyncio.run(run())] == [
        ("2026-03-28T18:00:00+01:00", "2026-03-30T18:00:00+02:00"),
        ("2026-10-24T18:00:00+02:00", "2026-10-25T02:30:00+02:00"),
    ]


def test_an_overlap_names_the_period_in_the_way(documents):
    async def run():
        commands = _Commands()
        await commands.save("2026-08-01T18:00", "2026-08-08T15:00")
        [first] = await commands.periods()
        overlaps = [
            await commands.save("2026-08-08T14:45", "2026-08-09T00:00"),
            await commands.save("2026-07-01T00:00"),
        ]
        # One may start where another ends.
        touching = await commands.save("2026-08-08T15:00")
        return first, overlaps, touching

    first, overlaps, touching = asyncio.run(run())

    assert overlaps == [{"success": False, "conflict": first}] * 2
    assert touching == {"success": True}


@pytest.mark.parametrize(
    ("msg", "code"),
    [
        ({"start": "2026-08-02T10:00", "end": "2026-08-02T10:00"}, "end_before_start"),
        ({"start": "2026-08-02T10:00", "end": "2026-08-01T10:00"}, "end_before_start"),
        ({"start": "2026-03-29T02:30"}, "skipped_time"),
        ({"start": "2026-08-02T10:05"}, "invalid_time"),
        ({"start": "2026-08-02"}, "invalid_time"),
        ({"start": "2026-08-02T10:00", "mode": "guests"}, "unknown_mode"),
        ({"start": "2026-08-02T10:00", "mode": "normal"}, "unknown_mode"),
        ({"start": "2026-08-02T10:00", "period_id": "gone"}, "unknown_period"),
    ],
)
def test_a_period_that_cannot_be_is_refused(documents, msg, code):
    async def run():
        commands = _Commands()
        error = await commands.save(**msg)
        return error, await commands.periods()

    (refused, message), periods = asyncio.run(run())

    assert refused == code
    assert message
    assert periods == []


def test_a_list_that_could_not_be_saved_is_not_served(documents, monkeypatch):
    from homeassistant.helpers.storage import Store

    async def full_disk(_store, _data):
        raise OSError("disk full")

    async def run():
        commands = _Commands()
        with monkeypatch.context() as patched:
            patched.setattr(Store, "async_save", full_disk)
            with pytest.raises(OSError):
                await commands.save("2026-08-01T18:00")
            with pytest.raises(OSError):
                await commands.coordinator.house_modes.async_switch("vacation", {"vacation"})
        return await commands.periods()

    assert asyncio.run(run()) == []


def test_edits_at_the_same_moment_are_checked_against_each_other(documents):
    async def run():
        commands = _Commands()
        results = await asyncio.gather(
            commands.save("2026-08-01T18:00"), commands.save("2026-08-02T18:00")
        )
        return results, await commands.periods()

    results, periods = asyncio.run(run())

    assert [result["success"] for result in results] == [True, False]
    assert len(periods) == 1


def test_an_edit_after_unload_is_refused(documents):
    async def run():
        commands = _Commands()
        await commands.coordinator.house_modes.async_unload()
        with pytest.raises(ValueError, match="restarting"):
            await commands.coordinator.house_modes.async_switch("normal", set())
        return await commands.save("2026-08-01T18:00")

    assert asyncio.run(run())[0] == "not_loaded"
    assert HOUSE_MODES_STORAGE_KEY not in documents


def _modes_config(*modes: tuple[str, str]) -> dict:
    return {
        "energy_nodes": {"house": {"modes": [{"id": id, "name": name} for id, name in modes]}}
    }


@pytest.mark.parametrize(
    ("config", "expected"),
    [
        ({}, [("normal", None), ("vacation", None)]),
        (_modes_config(), [("normal", None)]),
        (
            _modes_config(("guests", "Guests"), ("vacation", "Away")),
            [("normal", None), ("guests", "Guests"), ("vacation", "Away")],
        ),
    ],
)
def test_the_modes_come_from_the_config(documents, config, expected):
    modes = asyncio.run(_Commands(config).call("get_house_modes"))["modes"]

    assert [(mode["id"], mode["name"]) for mode in modes] == expected
    assert not any(mode["inUse"] for mode in modes)


def test_each_mode_carries_its_look_and_whether_it_has_its_own_forecast(documents):
    def look(config: dict) -> list[tuple]:
        modes = asyncio.run(_Commands(config).call("get_house_modes"))["modes"]
        return [(mode["icon"], mode["color"], mode["ownForecast"]) for mode in modes]

    night = {"id": "night", "name": "Night", "icon": "mdi:sleep", "color": "#6366f1"}
    assert look({}) == [(None, None, True), ("mdi:beach", "#f97316", True)]
    assert look(
        {"energy_nodes": {"house": {"modes": [night, {"id": "guests", "name": "Guests"}]}}}
    ) == [(None, None, True), ("mdi:sleep", "#6366f1", False), (None, None, False)]


def test_a_mode_with_periods_cannot_be_removed(documents):
    """By neither validate nor save; an unused one can."""

    async def run():
        commands = _Commands(_modes_config(("vacation", "Away"), ("guests", "Guests")))
        await commands.save("2026-08-01T18:00", mode="guests")

        def errors(config: dict) -> list[tuple[str, str]]:
            connection = _AdminConnection()
            websockets.ws_validate_config.__wrapped__(
                commands.hass, connection, {"id": 1, "config": config}
            )
            return [
                (error["code"], error["message"])
                for error in connection.results[0][1]["errors"]
                if error["code"] == "house_mode_in_use"
            ]

        return (
            errors(_modes_config(("vacation", "Away"))),
            errors(_modes_config(("guests", "Renamed"))),
        )

    removed, renamed = asyncio.run(run())

    assert len(removed) == 1
    assert "Guests" in removed[0][1]
    assert renamed == []


class _Saves(_Commands):
    """The commands over the real config storage; a reload starts a new coordinator."""

    AWAY = _modes_config(("vacation", "Away"))
    BOTH = _modes_config(("vacation", "Away"), ("guests", "Guests"))

    @classmethod
    async def start(cls, documents: dict) -> _Saves:
        documents[STORAGE_KEY] = {**cls.BOTH, "config_version": CONFIG_DOCUMENT_VERSION}
        saves = cls()
        saves.storage = HelmanStorage(saves.hass)
        await saves.storage.async_load()
        saves.hass.data[DOMAIN] = {"storage": saves.storage}
        await saves._reload()
        saves.hass.config_entries.async_reload = saves._reload
        assert await saves.save("2026-07-19T18:00", mode="guests") == {"success": True}
        assert await saves.save("2026-07-01T18:00", "2026-07-02T18:00") == {"success": True}
        return saves

    async def _reload(self, _entry_id: str | None = None) -> bool:
        await self.coordinator.house_modes.async_unload()
        self.coordinator = make_coordinator(_hass=self.hass, _storage=self.storage)
        await self.coordinator.house_modes.async_load()
        self.hass.config_entries.entries[0].runtime_data = self.coordinator
        return True

    def send(self, command: str, config: dict, **msg):
        """One of the two admin commands that take a config."""
        connection = _AdminConnection()
        handler = getattr(websockets, f"ws_{command}").__wrapped__
        outcome = getattr(handler, "__wrapped__", handler)(
            self.hass, connection, {"id": 1, "config": config, **msg}
        )
        return outcome, connection

    async def save_config(self, config: dict, **msg):
        """The reply, or its error's code."""
        outcome, connection = self.send("save_config", config, **msg)
        await outcome
        return connection.errors[0][1] if connection.errors else connection.results[0][1]

    async def modes_with_periods(self) -> list[str]:
        return [period["mode"] for period in await self.periods()]

    def stored_modes(self, documents: dict) -> list[str]:
        assert self.storage.config == documents[STORAGE_KEY]
        return [mode["id"] for mode in self.storage.config["energy_nodes"]["house"]["modes"]]


def _lose_writes(monkeypatch, key: str) -> None:
    """Writes of ``key`` fail as on a full disk: Home Assistant only logs them."""
    from homeassistant.helpers.storage import Store

    save = Store.async_save

    async def async_save(store, data):
        if store.key != key:
            await save(store, data)

    monkeypatch.setattr(Store, "async_save", async_save)


def test_deleting_a_confirmed_mode_takes_only_its_periods(documents):
    async def run():
        saves = await _Saves.start(documents)
        assert saves.coordinator.house_modes.timeline.mode_at(NOW) == "guests"

        refused = await saves.save_config(saves.AWAY)
        assert not refused["success"]
        assert await saves.modes_with_periods() == ["vacation", "guests"]
        # A mode the draft keeps is not removed, whatever was confirmed.
        kept = await saves.save_config(saves.BOTH, remove_house_modes=["guests"])
        assert kept["success"]
        assert await saves.modes_with_periods() == ["vacation", "guests"]

        _, checked = saves.send("validate_config", saves.AWAY, remove_house_modes=["guests"])
        assert checked.results[0][1]["valid"]
        saved = await saves.save_config(saves.AWAY, remove_house_modes=["guests"])
        assert saved["success"]
        assert await saves.modes_with_periods() == ["vacation"]
        assert saves.stored_modes(documents) == ["vacation"]
        assert saves.coordinator.house_modes.timeline.mode_at(NOW) == "normal"

    asyncio.run(run())


@pytest.mark.parametrize("confirmation", [{}, {"remove_house_modes": ["guests"]}])
def test_no_mode_can_be_dropped_while_the_coordinator_is_unloaded(documents, confirmation):
    async def run():
        saves = await _Saves.start(documents)
        await saves.coordinator.house_modes.async_unload()
        saves.hass.config_entries.entries[0].runtime_data = None

        assert await saves.save_config(saves.AWAY, **confirmation) == "not_loaded"
        assert saves.stored_modes(documents) == ["vacation", "guests"]
        periods = documents[HOUSE_MODES_STORAGE_KEY]["periods"]
        assert [p["mode"] for p in periods] == ["vacation", "guests"]

    asyncio.run(run())


def test_a_save_during_reload_does_not_repeat_the_first_deletion(documents, monkeypatch):
    async def run():
        saves = await _Saves.start(documents)
        entries = saves.hass.config_entries
        reload = entries.async_reload
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold_reload(entry_id):
            entered.set()
            await release.wait()
            return await reload(entry_id)

        async with asyncio.timeout(5):
            with monkeypatch.context() as patched:
                patched.setattr(entries, "async_reload", hold_reload)
                renamed = _modes_config(("vacation", "Holiday"))
                first = asyncio.create_task(
                    saves.save_config(renamed, remove_house_modes=["guests"])
                )
                await entered.wait()
            _, checked = saves.send("validate_config", _modes_config())
            assert "Holiday" in checked.results[0][1]["errors"][0]["message"]
            second = await saves.save_config(saves.AWAY)
            release.set()
            assert (await first)["success"]
            assert second["success"]
        assert await saves.modes_with_periods() == ["vacation"]

    asyncio.run(run())


def test_nothing_is_saved_when_the_periods_cannot_be_removed(documents, monkeypatch):
    async def run():
        saves = await _Saves.start(documents)
        with monkeypatch.context() as patched:
            _lose_writes(patched, HOUSE_MODES_STORAGE_KEY)
            reply = await saves.save_config(saves.AWAY, remove_house_modes=["guests"])
        assert reply == "house_mode_periods_not_removed"
        assert await saves.modes_with_periods() == ["vacation", "guests"]
        assert saves.stored_modes(documents) == ["vacation", "guests"]
        assert await saves.save("2026-06-01T18:00", "2026-06-02T18:00") == {"success": True}

    asyncio.run(run())


def test_a_config_that_cannot_be_stored_says_the_periods_are_gone(documents, monkeypatch):
    async def run():
        saves = await _Saves.start(documents)
        with monkeypatch.context() as patched:
            _lose_writes(patched, STORAGE_KEY)
            more = _modes_config(("vacation", "Away"), ("guests", "Guests"), ("trip", "Trip"))
            assert await saves.save_config(more) == "config_not_stored"
            reply = await saves.save_config(saves.AWAY, remove_house_modes=["guests"])
        assert reply == "config_not_stored_periods_removed"
        assert await saves.modes_with_periods() == ["vacation"]
        assert saves.stored_modes(documents) == ["vacation", "guests"]
        # Reloaded, so the periods can be edited again.
        assert await saves.save("2026-08-01T18:00", mode="guests") == {"success": True}

    asyncio.run(run())


def _hold_writes(monkeypatch, key: str) -> tuple[asyncio.Event, asyncio.Event]:
    """Park writes of ``key`` until the second event; the first says one is parked."""
    from homeassistant.helpers.storage import Store

    save, entered, release = Store.async_save, asyncio.Event(), asyncio.Event()

    async def async_save(store, data):
        if store.key == key:
            entered.set()
            await release.wait()
        await save(store, data)

    monkeypatch.setattr(Store, "async_save", async_save)
    return entered, release


def test_a_second_save_of_the_same_revision_waits_and_conflicts(documents, monkeypatch):
    async def run():
        saves = await _Saves.start(documents)
        entered, release = _hold_writes(monkeypatch, STORAGE_KEY)
        revision = config_revision(saves.storage.config)
        first = asyncio.create_task(
            saves.save_config(
                saves.AWAY, remove_house_modes=["guests"], expected_revision=revision
            )
        )
        await entered.wait()
        second = asyncio.create_task(
            saves.save_config(_modes_config(), expected_revision=revision)
        )
        release.set()
        async with asyncio.timeout(5):
            assert (await first)["success"]
            assert (await second)["conflict"]
        assert saves.stored_modes(documents) == ["vacation"]

    asyncio.run(run())


def test_a_period_being_saved_keeps_its_unconfirmed_mode(documents, monkeypatch):
    """The config was valid when checked; the period lands before the removal."""

    async def run():
        saves = await _Saves.start(documents)
        for period in await saves.periods():
            if period["mode"] == "guests":
                await saves.call("delete_house_mode_period", period_id=period["id"])
        entered, release = _hold_writes(monkeypatch, HOUSE_MODES_STORAGE_KEY)
        period = asyncio.create_task(saves.save("2026-08-01T18:00", mode="guests"))
        await entered.wait()
        config = asyncio.create_task(saves.save_config(saves.AWAY))
        release.set()
        async with asyncio.timeout(5):
            assert await period == {"success": True}
            assert await config == "house_mode_in_use"
        assert await saves.modes_with_periods() == ["vacation", "guests"]
        assert saves.stored_modes(documents) == ["vacation", "guests"]

    asyncio.run(run())


def test_switches_share_precise_boundaries_and_keep_future_bookings(documents, freeze_now):
    async def run():
        commands = _Commands()
        service = commands.coordinator.house_modes
        allowed = {"vacation", "guests"}
        await commands.save("2026-07-20T14:00", "2026-07-20T16:00")
        await service.async_switch("vacation", allowed)
        original, booking = service.timeline.periods
        await service.async_switch("vacation", allowed)
        assert service.timeline.periods == (original, booking)
        instant = NOW + timedelta(seconds=13, microseconds=123456)
        freeze_now(instant)
        await service.async_switch("guests", allowed)
        first, second, later = service.timeline.periods
        assert first.id == original.id and first.end == second.start == instant
        assert second.end == booking.start and later == booking
        freeze_now(instant + timedelta(microseconds=1))
        await service.async_switch("normal", allowed)
        assert service.timeline.periods[1].end == instant + timedelta(microseconds=1)
        await asyncio.gather(*(service.async_switch(mode, allowed) for mode in ("guests", "vacation")))
        assert [p.mode for p in service.timeline.periods] == ["vacation", "guests", "vacation", "vacation"]
        assert service.timeline.periods[-1] == booking

    asyncio.run(run())


def test_keep_resolves_latest_end_and_precise_autumn_start(documents, freeze_now):
    async def run():
        commands = _Commands()
        service = commands.coordinator.house_modes
        start = datetime(2026, 10, 25, 2, 15, 30, 123456, tzinfo=PRAGUE, fold=1)
        freeze_now(start)
        await service.async_switch("vacation", {"vacation"})
        [period] = await commands.periods()
        assert period["start"].endswith("02:15:30.123456+01:00")
        freeze_now(_at("2026-10-25T05:10"))
        await service.async_switch("normal", set())
        [closed] = await commands.periods()
        for end, expected in [("keep", closed["end"]), ("2026-10-25T06:00", "2026-10-25T06:00:00+01:00"), (None, None)]:
            assert await commands.save("keep", end, period_id=period["id"]) == {"success": True}
            assert await commands.periods() == [{**period, "end": expected}]

    asyncio.run(run())


def test_touching_periods_are_continuous_for_learning_only(documents, freeze_now):
    async def run():
        commands = _Commands()
        await commands.save("2026-07-20T09:00", "2026-07-20T10:30")
        await commands.save("2026-07-20T10:30", "2026-07-20T14:00")
        service = commands.coordinator.house_modes
        hour = _at("2026-07-20T10:00")
        end = _at("2026-07-20T14:00")
        assert service.timeline.mode_of_hour(hour) == "vacation"
        assert service.timeline.nth_hour_end("vacation", 5, now=end) == end
        later = service.timeline.periods[1]
        freeze_now(hour)
        await service.async_switch("normal", set())
        first, second = service.timeline.periods
        assert first.end == hour and second == later

    asyncio.run(run())


async def _add_house_select(commands, monkeypatch, cleanups):
    from custom_components.helman.select import HelmanHouseModeSelect

    entity = HelmanHouseModeSelect(commands.hass.config_entries.async_entries("helman")[0])
    entity.hass = commands.hass
    monkeypatch.setattr(entity, "async_write_ha_state", Mock())
    monkeypatch.setattr(entity, "async_on_remove", cleanups.append)
    await entity.async_added_to_hass()
    return entity


def test_house_select_publishes_and_returns_before_forecast_finishes(documents, monkeypatch):
    async def run():
        commands = _Commands()
        cleanups = []
        entity = await _add_house_select(commands, monkeypatch, cleanups)
        entity.async_write_ha_state.reset_mock()
        started, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def blocked_refresh(**kwargs):
            started.set()
            await release.wait()
            finished.set()

        monkeypatch.setattr(commands.coordinator.forecast, "async_refresh", blocked_refresh)
        try:
            async with asyncio.timeout(5):
                await entity.async_select_option("vacation")
                await started.wait()
                assert entity.current_option == "vacation"
                entity.async_write_ha_state.assert_called_once()
                release.set()
                await finished.wait()
        finally:
            release.set()
            while cleanups:
                cleanups.pop()()

    asyncio.run(run())


def test_house_select_reschedules_and_restarts_from_storage(documents, freeze_now, monkeypatch):
    from homeassistant.exceptions import HomeAssistantError
    from custom_components.helman import select
    from custom_components.helman.storage import HouseModesStore

    timers = {}
    cleanups = []

    def track(hass, callback, instant):
        assert not timers
        timers[instant] = callback
        return lambda: timers.pop(instant, None)

    def remove():
        while cleanups:
            cleanups.pop()()
        assert not timers

    async def run():
        monkeypatch.setattr(select, "async_track_point_in_utc_time", track)
        commands = _Commands(_modes_config(("unknown", "Guests"), ("vacation", "Away")))
        entity = await _add_house_select(commands, monkeypatch, cleanups)
        mapped = (await commands.call("get_house_modes"))["modes"][1]["option"]
        assert mapped != "unknown" and entity.options == ["normal", mapped, "vacation"]
        assert entity.current_option == "normal"
        with pytest.raises(HomeAssistantError):
            await entity.async_select_option("unknown")
        with monkeypatch.context() as patch:
            patch.setattr(HouseModesStore, "async_save", Mock(side_effect=OSError("disk full")))
            with pytest.raises(HomeAssistantError, match="disk full"):
                await entity.async_select_option(mapped)
        assert entity.current_option == "normal"
        await commands.save("2026-07-20T14:00", "2026-07-20T16:00")
        await entity.async_select_option(mapped)
        assert entity.current_option == mapped
        assert (await commands.periods())[0]["mode"] == "unknown"
        assert list(timers) == [_at("2026-07-20T14:00")]
        remove()
        missing = _Commands(_modes_config())
        await missing.coordinator.house_modes.async_load()
        unavailable = await _add_house_select(missing, monkeypatch, cleanups)
        assert not unavailable.available and unavailable.options == ["normal"]
        remove()
        freeze_now(_at("2026-07-20T15:00"))
        restarted = _Commands(_modes_config(("unknown", "Friends"), ("vacation", "Holiday")))
        await restarted.coordinator.house_modes.async_load()
        entity = await _add_house_select(restarted, monkeypatch, cleanups)
        assert entity.current_option == "vacation" and entity.options[1] == mapped
        at = _at("2026-07-20T16:00")
        freeze_now(at)
        timers[at](at)
        assert entity.current_option == "normal" and not timers
        remove()

    asyncio.run(run())
