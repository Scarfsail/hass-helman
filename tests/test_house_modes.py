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
from custom_components.helman.const import HOUSE_MODES_STORAGE_KEY
from custom_components.helman.house_modes import HouseModeTimeline, HousePeriod, merge_spans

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
        self.coordinator = make_coordinator(
            _hass=self.hass, _storage=FakeStorage(config=config)
        )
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
        "data_and_learning": {
            "house_consumption": {"modes": [{"id": id, "name": name} for id, name in modes]}
        }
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
