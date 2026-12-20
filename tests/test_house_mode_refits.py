"""When the house fit is made again because of the house modes (#874).

Run through a set-up coordinator: the real service, batch, job and store over a
fake clock, with only the recorder's hourly read replaced. The house draws
2 kWh an hour, and 0.5 while nobody is in (``AWAY``).
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from homeassistant.util import dt as dt_util

from _fakes import (
    FakeConnection,
    FakeHass,
    FakeState,
    FakeStorage,
    loaded_config_entries,
    running_coordinator,
)
from custom_components.helman.const import (
    DATA_CHANGED_KIND_HOUSE_MODES,
    DOMAIN,
    EVENT_DATA_CHANGED,
    HOUSE_MODES_STORAGE_KEY,
    SLOT_ALIGNED_REFRESH_REASON,
)
from custom_components.helman.forecast import service as forecast_service_module
from custom_components.helman.slot_grid import slot_starts
from custom_components.helman.storage import TRAINING_ARTIFACTS_STORAGE_KEY
from custom_components.helman.training import batch as batch_module
from custom_components.helman.training import house_consumption as house_module
from custom_components.helman.websockets import ws_save_config

PRAGUE = ZoneInfo("Europe/Prague")
NOW = datetime(2026, 7, 20, 10, 30, tzinfo=PRAGUE)
AWAY = (datetime(2026, 7, 10, tzinfo=PRAGUE), datetime(2026, 7, 12, tzinfo=PRAGUE))
HOUSE_METER = "sensor.house_total"
CONFIG = {
    "energy_nodes": {"house": {"forecast": {"total_energy_entity_id": HOUSE_METER}}}
}
def _config(mode: str, *, own_forecast: bool) -> dict:
    """``CONFIG`` with ``mode`` as the one house mode."""
    house = {
        **CONFIG["energy_nodes"]["house"],
        "modes": [{"id": mode, "name": mode.title(), "own_forecast": own_forecast}],
    }
    return {"energy_nodes": {"house": house}}


#: The forecast's kWh per slot on a normal hour and on an away one.
NORMAL_SLOT, AWAY_SLOT = 0.5, 0.125


class _Recorder:
    """The hourly read: ``reads`` lists the (start, end) of each one.

    A set ``release`` parks a read until it fires; ``entered`` fires once one is
    parked. ``error`` fails every read. Nothing was recorded before ``since``.
    """

    def __init__(self) -> None:
        self.reads: list[tuple[datetime, datetime]] = []
        self.release: asyncio.Event | None = None
        self.entered = asyncio.Event()
        self.error: Exception | None = None
        self.since = datetime(2025, 1, 1, tzinfo=PRAGUE)

    async def query(self, _hass, entity_ids, *, local_start, local_end):
        self.reads.append((local_start, local_end))
        if self.release is not None:
            self.entered.set()
            await self.release.wait()
        if self.error is not None:
            raise self.error
        return {
            entity_id: {
                hour: 0.5 if AWAY[0] <= hour < AWAY[1] or hour >= NOW else 2.0
                for hour in slot_starts(
                    max(local_start, self.since), local_end, interval_minutes=60, utc=True
                )
            }
            for entity_id in entity_ids
        }


@pytest.fixture
def recorder(monkeypatch, freeze_now):
    freeze_now(NOW)
    recorder = _Recorder()
    monkeypatch.setattr(house_module, "query_spliced_hourly_energy", recorder.query)
    # The daily and quarter-hour timers: the tests make those runs themselves.
    for module in (batch_module, forecast_service_module):
        monkeypatch.setattr(module, "async_track_time_change", lambda *_a, **_k: lambda: None)
    return recorder


async def _until(predicate) -> None:
    async with asyncio.timeout(10):
        while not predicate():
            await asyncio.sleep(0)


class _House:
    """A running coordinator, and what its forecast and event bus show."""

    def __init__(self, coordinator, hass: FakeHass, storage: FakeStorage) -> None:
        self.coordinator = coordinator
        self.storage = storage
        self.hass = hass
        self.periods = coordinator.house_modes

    def announced(self) -> int:
        return self.hass.bus.fired.count(
            (EVENT_DATA_CHANGED, {"kind": DATA_CHANGED_KIND_HOUSE_MODES})
        )

    async def settled(self) -> None:
        """Wait for startup publication and any fit, which awaits its own rebuild."""
        await _until(lambda: self.storage.forecast_snapshot is not None)
        await _until(lambda: not self.coordinator.training_batch.is_running)

    async def mark(self, start: datetime, end: datetime | None, **kwargs) -> None:
        announced = self.announced()
        conflict = await self.periods.async_save_period(
            mode="vacation",
            start=f"{start:%Y-%m-%dT%H:%M}",
            end=None if end is None else f"{end:%Y-%m-%dT%H:%M}",
            **kwargs,
        )
        assert conflict is None
        await _until(lambda: self.announced() > announced)

    async def unmark(self) -> None:
        announced = self.announced()
        await self.periods.async_delete_period(self.periods.timeline.periods[0].id)
        await _until(lambda: self.announced() > announced)

    async def quarter_hour(self) -> None:
        await self.coordinator.forecast.async_refresh(
            reason=SLOT_ALIGNED_REFRESH_REASON, reference_time=dt_util.now()
        )
        await self.settled()

    def learned(self, mode: str = "vacation") -> int | None:
        return self.mode(mode)["learnedHours"]

    def mode(self, mode: str) -> dict:
        return next(
            entry
            for entry in self.coordinator.get_house_modes()["modes"]
            if entry["id"] == mode
        )

    def forecast(self) -> dict:
        return self.storage.forecast_snapshot

    def forecast_values(self) -> set[float]:
        snapshot = self.forecast()
        assert snapshot["status"] == "available"
        return {slot["nonDeferrable"]["value"] for slot in snapshot["series"]}


@asynccontextmanager
async def _house(documents: dict | None = None, config: dict = CONFIG, *, settle: bool = True):
    hass = FakeHass({HOUSE_METER: FakeState("1", attributes={"unit_of_measurement": "kWh"})})
    storage = FakeStorage(config=config)
    async with running_coordinator(
        _hass=hass, _storage=storage, documents=documents
    ) as coordinator:
        house = _House(coordinator, hass, storage)
        if settle:
            await house.settled()
            if coordinator.training.house_profile is None:
                # The first start: the refit it asked for joined another job's run.
                await coordinator.training_batch.async_run_house_consumption(reason="test")
        yield house


def test_marking_a_past_period_refits_both_modes_and_deleting_it_reverses_it(recorder):
    async def run():
        async with _house() as house:
            before = house.learned("normal"), house.forecast_values()
            recorder.reads.clear()

            await house.mark(*AWAY)
            # Announced before the refit: the forecast never went away.
            assert house.forecast()["status"] == "available"
            await house.settled()
            assert len(recorder.reads) == 1
            assert (house.learned("normal"), house.learned()) == (before[0] - 48, 48)
            assert house.forecast_values() == {NORMAL_SLOT}

            await house.unmark()
            await house.settled()
            assert (house.learned("normal"), house.learned()) == (before[0], 0)
            assert house.forecast_values() == before[1]

    asyncio.run(run())


def test_a_future_period_changes_the_forecast_and_refits_nothing(recorder):
    async def run():
        async with _house() as house:
            await house.mark(*AWAY)
            await house.settled()
            recorder.reads.clear()

            await house.mark(NOW + timedelta(hours=12), None)

            assert house.forecast_values() == {NORMAL_SLOT, AWAY_SLOT}
            await house.settled()
            assert recorder.reads == []

    asyncio.run(run())


def test_an_edit_during_another_job_ends_with_a_fit_on_the_new_list(recorder, monkeypatch):
    async def run():
        async with _house() as house:
            started, release = asyncio.Event(), asyncio.Event()

            async def slow_train() -> str:
                started.set()
                await release.wait()
                return "not_configured"

            monkeypatch.setattr(
                house.coordinator.training.appliance_energy_job, "async_train", slow_train
            )
            other = asyncio.create_task(
                house.coordinator.training_batch.async_run_appliance_energy(reason="test")
            )
            await started.wait()
            recorder.reads.clear()

            await house.mark(*AWAY)
            assert recorder.reads == []
            release.set()
            await other
            await _until(lambda: house.learned() == 48)
            await house.settled()
            assert len(recorder.reads) == 1

    asyncio.run(run())


def test_an_edit_undone_while_its_fit_runs_is_fitted_again(recorder):
    async def run():
        async with _house() as house:
            normal = house.learned("normal")
            recorder.reads.clear()
            recorder.release = asyncio.Event()
            await house.mark(*AWAY)
            await recorder.entered.wait()

            await house.unmark()
            recorder.release.set()
            await _until(lambda: len(recorder.reads) == 2)
            await house.settled()

            assert (house.learned("normal"), house.learned()) == (normal, 0)
            assert len(recorder.reads) == 2

    asyncio.run(run())


def test_an_edit_of_hours_since_the_last_training_refits(recorder, freeze_now):
    async def run():
        async with _house() as house:
            freeze_now(NOW + timedelta(hours=14))
            recorder.reads.clear()

            await house.mark(NOW.replace(hour=11, minute=0), None)
            await house.settled()

            assert len(recorder.reads) == 1
            assert house.learned() == 13

    asyncio.run(run())


def test_a_failed_fit_is_not_repeated_and_the_forecast_stays(recorder):
    async def run():
        async with _house() as house:
            recorder.reads.clear()
            recorder.error = RuntimeError("recorder is down")

            await house.mark(*AWAY)
            await house.settled()
            await house.quarter_hour()

            assert len(recorder.reads) == 1
            assert house.forecast()["status"] == "available"

    asyncio.run(run())


def test_a_running_mode_is_refitted_when_its_twelfth_whole_hour_ends(recorder, freeze_now):
    async def run():
        async with _house() as house:
            # From 10:15, so the first whole hour is 11 to 12.
            await house.mark(NOW.replace(minute=15), None)
            await house.settled()
            recorder.reads.clear()

            freeze_now(NOW.replace(hour=22, minute=45))
            await house.quarter_hour()
            assert recorder.reads == []
            assert AWAY_SLOT not in house.forecast_values()

            freeze_now(NOW.replace(hour=23, minute=0))
            await house.quarter_hour()
            assert len(recorder.reads) == 1
            assert house.learned() == 12
            assert house.forecast_values() == {AWAY_SLOT}

            # In use now: nothing more to ask for.
            freeze_now(NOW.replace(hour=23, minute=15))
            await house.quarter_hour()
            assert len(recorder.reads) == 1

    asyncio.run(run())


def test_a_short_twelve_hour_fit_waits_for_the_nightly_run(recorder, freeze_now):
    async def run():
        async with _house() as house:
            await house.mark(NOW.replace(minute=15), None)
            await house.settled()
            recorder.reads.clear()
            recorder.error = RuntimeError("recorder is down")

            for hour in (0, 1, 2):
                freeze_now(NOW.replace(hour=23, minute=0) + timedelta(hours=hour))
                await house.quarter_hour()

            assert len(recorder.reads) == 1

    asyncio.run(run())


def _stored_period(start: datetime, end: datetime | None, mode: str = "vacation") -> dict:
    return {
        "id": f"{start:%d%m}",
        "mode": mode,
        "start": start.astimezone(ZoneInfo("UTC")).isoformat(),
        "end": None if end is None else end.astimezone(ZoneInfo("UTC")).isoformat(),
    }


def _stored_fit(documents: dict) -> dict:
    return documents[TRAINING_ARTIFACTS_STORAGE_KEY]["house_consumption"]["data"]


@pytest.mark.parametrize(
    ("case", "refits"),
    [
        ("nothing changed", 0),
        ("an open period runs on", 0),
        ("a future period", 0),
        ("a fit from before house modes", 0),
        ("a fit from before house modes, and a past period", 1),
        ("a past period the fit did not read", 1),
    ],
)
def test_a_restart_refits_only_when_the_stored_fit_read_other_periods(
    recorder, freeze_now, case, refits
):
    async def run():
        documents: dict = {}
        async with _house(documents) as house:
            if case == "an open period runs on":
                await house.mark(AWAY[0], None)
                await house.settled()
        freeze_now(NOW + timedelta(hours=5))
        if "before house modes" in case:
            for key in ("trained_until", "periods", "modes", "learned_hours"):
                del _stored_fit(documents)[key]
        if "past period" in case:
            documents[HOUSE_MODES_STORAGE_KEY] = {"periods": [_stored_period(*AWAY)]}
        if case == "a future period":
            documents[HOUSE_MODES_STORAGE_KEY] = {
                "periods": [_stored_period(NOW + timedelta(days=2), None)]
            }
        recorder.reads.clear()

        async with _house(documents) as house:
            assert house.forecast()["status"] == "available"
            assert len(recorder.reads) == refits
            if refits:
                assert house.learned() == 48

    asyncio.run(run())


def test_the_out_of_date_fit_is_served_until_the_refit_lands(recorder):
    async def run():
        documents: dict = {}
        async with _house(documents) as house:
            await house.mark(*AWAY)
            await house.settled()
        documents[HOUSE_MODES_STORAGE_KEY] = {"periods": []}
        recorder.error = RuntimeError("recorder is down")

        async with _house(documents) as house:
            assert house.forecast_values() == {NORMAL_SLOT}
            assert house.learned() == 48

    asyncio.run(run())


def test_a_fit_a_superseded_run_wrote_from_older_periods_is_made_again(recorder):
    async def run():
        documents: dict = {}
        async with _house(documents) as house:
            superseded = documents[TRAINING_ARTIFACTS_STORAGE_KEY]
            await house.mark(*AWAY)
            await house.settled()
            assert house.learned() == 48

            recorder.reads.clear()
            documents[TRAINING_ARTIFACTS_STORAGE_KEY] = superseded
            await house.coordinator.async_reload_training_artifacts()
            assert house.forecast()["status"] == "available"
            await house.settled()

            assert len(recorder.reads) == 1
            assert house.learned() == 48

    asyncio.run(run())


def test_unloading_stops_a_refit(recorder):
    async def run():
        documents: dict = {}
        async with _house(documents) as house:
            recorder.release = asyncio.Event()
            await house.mark(*AWAY)
            await recorder.entered.wait()
            batch = house.coordinator.training_batch
            await house.coordinator.async_unload()
            assert not batch.is_running
        recorder.release = None
        assert _stored_fit(documents)["periods"] == []

        # The next start finds the fit out of date and makes it.
        async with _house(documents) as house:
            assert house.learned() == 48

    asyncio.run(run())


def test_marking_nearly_all_of_a_young_history_stops_the_forecast(recorder, monkeypatch):
    recorder.since = NOW.replace(hour=0, minute=0) - timedelta(days=20)

    async def run():
        async with _house() as house:
            assert house.forecast()["status"] == "available"
            assert house.coordinator.get_automation_input_bundle() is not None

            await house.mark(NOW - timedelta(days=60), NOW.replace(hour=3, minute=0))
            await house.settled()
            snapshot = house.forecast()
            assert snapshot["status"] == "insufficient_history"
            assert snapshot["historyDaysAvailable"] == 20
            assert house.coordinator.get_automation_input_bundle() is None

            await house.unmark()
            await house.settled()
            assert house.forecast()["status"] == "available"
            assert house.coordinator.get_automation_input_bundle() is not None

    asyncio.run(run())


def test_the_older_reads_are_whole_hours_and_never_overlap(recorder):
    async def run():
        async with _house() as house:
            recorder.reads.clear()
            # Both the vacation and normal are short of 14 days in the window.
            await house.mark(datetime(2026, 2, 1, 8, 15), datetime(2026, 2, 5, 9, 45))
            await house.mark(datetime(2026, 5, 1, 10, 15), datetime(2026, 5, 3, 9, 30))
            await house.settled()
        return recorder.reads[-3:]

    window, *older = asyncio.run(run())

    utc = [(start.astimezone(ZoneInfo("UTC")), end.astimezone(ZoneInfo("UTC")))
           for start, end in older]
    assert [(start.isoformat(), end.isoformat()) for start, end in utc] == [
        ("2026-02-01T08:00:00+00:00", "2026-02-05T08:00:00+00:00"),
        ("2026-05-01T09:00:00+00:00", "2026-05-03T07:00:00+00:00"),
    ]
    assert window == (
        datetime(2026, 5, 25, tzinfo=PRAGUE),
        datetime(2026, 7, 20, 10, tzinfo=PRAGUE),
    )


def test_switch_saving_across_hour_refreshes_without_refit(recorder, freeze_now, monkeypatch):
    from custom_components.helman.storage import HouseModesStore

    async def run():
        async with _house() as house:
            await house.mark(*AWAY)
            await house.settled()
            recorder.reads.clear()
            announced = house.announced()
            save = HouseModesStore.async_save

            async def cross_hour(store, periods):
                freeze_now(NOW.replace(hour=11, minute=0))
                await save(store, periods)

            monkeypatch.setattr(HouseModesStore, "async_save", cross_hour)
            freeze_now(NOW.replace(minute=59, second=59, microsecond=900000))
            await house.periods.async_switch("vacation", {"vacation"})
            await _until(lambda: house.announced() > announced)
            await house.settled()
            assert house.forecast_values() == {AWAY_SLOT}
            assert recorder.reads == []

    asyncio.run(run())


@pytest.mark.parametrize("own_forecast", [False, True])
def test_nightly_periods_take_normals_nights_only_with_their_own_forecast(
    recorder, own_forecast
):
    midnight = NOW.replace(hour=0, minute=0)
    recorder.since = midnight - timedelta(days=42)
    nights = [
        _stored_period(
            midnight - timedelta(days=day, hours=1),
            midnight - timedelta(days=day, hours=-7),
            "night",
        )
        for day in range(42, -1, -1)
    ]

    async def run():
        documents = {HOUSE_MODES_STORAGE_KEY: {"periods": nights}}
        async with _house(documents, _config("night", own_forecast=own_forecast)) as house:
            # A night normal has learned nothing of is forecast as zero.
            assert (0.0 in house.forecast_values()) is own_forecast
            assert house.mode("night")["inUse"] is own_forecast

    asyncio.run(run())


def test_switching_to_a_mode_that_counts_as_normal_touches_no_forecast(recorder, freeze_now):
    async def run():
        async with _house(config=_config("night", own_forecast=False)) as house:
            recorder.reads.clear()
            announced, snapshots = house.announced(), len(house.storage.saved_snapshots)

            await house.periods.async_switch("night", {"night"})

            assert house.announced() == announced + 1
            assert len(house.storage.saved_snapshots) == snapshots
            modes = house.coordinator.get_house_modes()
            assert [period["mode"] for period in modes["periods"]] == ["night"]
            assert modes["forecastPeriods"] == []
            freeze_now(NOW + timedelta(hours=14))
            await house.quarter_hour()
            assert recorder.reads == []

    asyncio.run(run())


def test_saving_a_confirmed_deletion_returns_only_that_modes_hours_to_normal(recorder):
    async def run():
        config = _config("guests", own_forecast=True)
        config["energy_nodes"]["house"]["modes"].append(
            {"id": "vacation", "name": "Vacation", "own_forecast": True}
        )
        periods = [
            _stored_period(*AWAY),
            _stored_period(AWAY[1], AWAY[1] + timedelta(days=1), "guests"),
        ]
        documents = {HOUSE_MODES_STORAGE_KEY: {"periods": periods}}
        async with _house(documents, config) as house:
            normal = house.learned("normal")
            assert (house.learned(), house.learned("guests")) == (48, 24)
            house.hass.data[DOMAIN] = {"storage": house.storage}
            house.hass.config_entries = loaded_config_entries(house.coordinator)
            connection = FakeConnection()
            connection.user = SimpleNamespace(is_admin=True)
            await ws_save_config.__wrapped__.__wrapped__(
                house.hass,
                connection,
                {
                    "id": 1,
                    "config": _config("guests", own_forecast=True),
                    "remove_house_modes": ["vacation"],
                },
            )
            assert not connection.errors
            assert connection.results[0][1]["success"]
            assert house.hass.config_entries.reload_calls

        # Complete the requested reload with the saved config, periods and fit.
        recorder.reads.clear()
        async with _house(documents, house.storage.config) as reloaded:
            assert len(recorder.reads) == 1
            assert [p.mode for p in reloaded.periods.timeline.periods] == ["guests"]
            assert (reloaded.learned("normal"), reloaded.learned("guests")) == (normal + 48, 24)
            assert reloaded.mode("guests")["inUse"]

    asyncio.run(run())


def test_turning_a_modes_own_forecast_off_refits_and_never_reports_it_as_learned(recorder):
    async def forecast_values(house):
        forecast = (await house.coordinator.get_forecast())["house_consumption"]
        return {slot["nonDeferrable"]["value"] for slot in forecast["series"]}

    async def check_disabled(house):
        assert (house.learned(), house.mode("vacation")["inUse"]) == (0, False)
        modes = house.coordinator.get_house_modes()
        assert len(modes["periods"]) == 2
        assert modes["forecastPeriods"] == []
        assert await forecast_values(house) == {NORMAL_SLOT}

    async def run():
        documents: dict = {}
        async with _house(documents, _config("vacation", own_forecast=True)) as house:
            normal = house.learned("normal")
            await house.mark(*AWAY)
            await house.settled()
            assert house.learned() == 48
            await house.mark(NOW + timedelta(hours=12), None)
            assert await forecast_values(house) == {NORMAL_SLOT, AWAY_SLOT}
        config = _config("vacation", own_forecast=False)

        recorder.release = asyncio.Event()
        recorder.error = RuntimeError("recorder is down")
        async with _house(documents, config, settle=False) as house:
            await _until(recorder.entered.is_set)
            await _until(lambda: house.forecast() is not None)
            await check_disabled(house)
            recorder.release.set()
            await house.settled()
            await check_disabled(house)
            # The old fit still stands for Normal.
            assert house.learned("normal") == normal - 48

        recorder.release = None
        recorder.error = None
        recorder.reads.clear()
        async with _house(documents, config) as house:
            assert len(recorder.reads) == 1
            assert (house.learned("normal"), house.learned()) == (normal, 0)

    asyncio.run(run())
