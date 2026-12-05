"""The snow cover service (#796): one update per forecast refresh, and the buttons."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from _fakes import FakeState, FakeStates
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

from custom_components.helman.snow_cover import service as service_mod
from custom_components.helman.snow_cover.model import TOTAL, SnowCoverConfig
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.vendors import INVERTER_TELEMETRY_KEY


def _at(text: str) -> datetime:
    return datetime.fromisoformat(f"2026-11-{text}").replace(
        tzinfo=dt_util.get_default_time_zone()
    )


class _Store:
    """``SnowCoverStore`` in memory: ``data`` is the saved document."""

    data = None

    async def async_load(self):
        pass

    async def async_save(self, payload):
        self.data = payload


class _Services:
    def __init__(self, forecast):
        self.forecast = forecast
        self.calls = []

    async def async_call(self, domain, service, data, *, blocking, return_response):
        self.calls.append((domain, service, data))
        return {data["entity_id"]: {"forecast": self.forecast}}


class _Hass(SimpleNamespace):
    __hash__ = object.__hash__  # the registry lookup caches on the hass


def _service(
    forecast,
    *,
    max_power=10000,
    solar_entities=None,
    strings=None,
    store=None,
    registry_ids=None,
    weather_call=None,
):
    """A set-up service; ``store`` is what it loads, ``registry_ids`` the renamed unique ids.

    ``weather_call`` replaces the weather service's answer to ``get_forecasts``.
    """
    services = _Services(forecast)
    if weather_call is not None:
        services.async_call = weather_call
    registry_ids = registry_ids or {}
    hass = _Hass(
        data={
            er.DATA_REGISTRY: SimpleNamespace(
                async_get_entity_id=lambda domain, platform, unique_id: registry_ids.get(unique_id)
            )
        },
        config_entries=SimpleNamespace(
            async_entries=lambda domain: [SimpleNamespace(entry_id="entry1")]
        ),
        services=services,
        states=FakeStates(
            {"weather.home": FakeState("snowy", attributes={"temperature_unit": "°C"})}
        ),
    )
    bias_cfg = models.BiasConfig(
        enabled=True,
        min_history_days=10,
        training_time="03:00",
        clamp_min=0.0,
        clamp_max=3.0,
        daily_energy_entity_ids=[],
        total_energy_entity_id=None,
    )
    service = service_mod.SnowCoverService(
        hass,
        _Store() if store is None else store,
        SnowCoverConfig(weather_entity_id="weather.home"),
        bias_cfg,
        read_config=lambda: {
            "energy_nodes": {
                "solar": {"max_power": max_power, "entities": solar_entities or {}}
            }
        },
        read_telemetry=lambda: (
            {INVERTER_TELEMETRY_KEY: SimpleNamespace(entities=strings)} if strings else {}
        ),
    )
    asyncio.run(service.async_setup())
    return service


@pytest.fixture(autouse=True)
def _no_bootstrap(monkeypatch):
    async def bootstrap(*args):
        return None

    monkeypatch.setattr(service_mod, "async_bootstrap", bootstrap)


def _points(start: datetime, values: list[float]) -> list[dict]:
    return [
        {"timestamp": (start + timedelta(minutes=15 * i)).isoformat(), "value": value}
        for i, value in enumerate(values)
    ]


def _snowy_hours(start: datetime, hours: int, mm: float = 2.0) -> list[dict]:
    return [
        {
            "datetime": (start + timedelta(hours=h)).isoformat(),
            "condition": "snowy",
            "temperature": -2.0,
            "precipitation": mm,
        }
        for h in range(hours)
    ]


def _update(service, now, raw, actual=()):
    asyncio.run(
        service.async_update(
            now, raw_points=raw, expected_points=raw, actual_history=list(actual)
        )
    )


def test_the_first_update_steps_nothing_and_the_next_one_snows():
    start = _at("26T06:00")
    raw = _points(start, [0.0] * 48)
    service = _service(_snowy_hours(start, 6))

    _update(service, start, raw)
    assert service.state.episode is None
    assert service.state.shares == {TOTAL: 1.0}
    assert service.state.bootstrap_done is True
    # The forecast snowfall is predicted even before an episode opens.
    assert service.cover_by_slot[start + timedelta(minutes=30)] == pytest.approx(1.0)

    _update(service, start + timedelta(minutes=15), raw)
    assert service.state.episode.source == "weather"
    # 2 mm/h for a quarter hour against 1 mm for full cover.
    assert service.state.cover == {TOTAL: pytest.approx(0.5)}
    assert service.overall_percent == 50.0
    assert service.attributes["episode_start"] == start.isoformat()
    assert service.attributes["strings"] == {TOTAL: 50.0}


def test_the_total_string_is_observed_against_todays_actuals():
    start = _at("27T10:00")
    raw = _points(start, [500.0] * 8)  # 2 kW
    service = _service([])
    asyncio.run(service.async_set(start - timedelta(minutes=15)))
    _update(service, start, raw)

    # 10:00-10:15 produced 9 % of the forecast.
    _update(service, start + timedelta(minutes=15), raw, _points(start, [45.0]))

    assert service.state.cover[TOTAL] == pytest.approx(0.91, abs=0.01)


_PV = {"pv_power_1": "sensor.pv1", "pv_power_2": "sensor.pv2"}


@pytest.mark.parametrize(
    ("solar_entities", "strings", "silent", "read"),
    [
        # The solar power sensor first, over the strings and the energy meter.
        ({"power": "sensor.solar_power"}, _PV, set(), [["sensor.solar_power"]]),
        # Else the strings' sum.
        ({}, _PV, set(), [["sensor.pv1", "sensor.pv2"]]),
        # Else today's energy meter.
        ({}, {}, set(), []),
        # A source that yields no slot falls through to the next.
        (
            {"power": "sensor.solar_power"},
            _PV,
            {"sensor.solar_power"},
            [["sensor.solar_power"], ["sensor.pv1", "sensor.pv2"]],
        ),
        ({}, _PV, {"sensor.pv2"}, [["sensor.pv1", "sensor.pv2"]]),
    ],
    ids=["solar-power", "summed-strings", "energy-meter", "silent-power", "silent-string"],
)
def test_the_whole_array_reads_power_means_before_the_energy_meter(
    monkeypatch, solar_entities, strings, silent, read
):
    start = _at("27T10:00")
    watts = {"sensor.solar_power": 180.0, "sensor.pv1": 80.0, "sensor.pv2": 100.0}
    calls = []

    async def day_stats(hass, entity_ids, *, start, end, now):
        calls.append(list(entity_ids))
        return {
            entity_id: {
                "unit": "W",
                "points": [
                    {
                        "start": (start + timedelta(minutes=5 * i)).isoformat(),
                        "mean": watts[entity_id],
                        "min": watts[entity_id],
                        "max": watts[entity_id],
                        "coverage": 1.0,
                    }
                    for i in range(3)
                ],
            }
            for entity_id in entity_ids
            if entity_id not in silent
        }

    async def no_hourly_history(*args, **kwargs):
        # No usable hour: the strings' shares fall back to the whole array.
        return SimpleNamespace(rows_for=lambda entity_id: {})

    monkeypatch.setattr(service_mod, "async_day_stats", day_stats)
    monkeypatch.setattr(service_mod, "query_hourly_statistics", no_hourly_history)
    raw = _points(start, [500.0] * 8)  # 2 kW
    service = _service([], solar_entities=solar_entities, strings=strings)
    asyncio.run(service.async_set(start - timedelta(minutes=15)))
    _update(service, start, raw)

    # 10:00-10:15 made 180 W, 9 % of the forecast: 45 Wh. The energy meter
    # reads 500 Wh where a power source should win over it.
    meter_read = not read or silent & set(read[-1])
    meter = _points(start, [45.0 if meter_read else 500.0])
    _update(service, start + timedelta(minutes=15), raw, meter)

    # Each update with an elapsed slot reads the same sources in turn.
    assert calls == read * (len(calls) // len(read)) if read else calls == []
    assert len(calls) >= len(read)
    assert service.state.cover[TOTAL] == pytest.approx(0.91, abs=0.01)


def test_production_before_a_manual_press_does_not_undo_it():
    start = _at("27T10:00")
    raw = _points(start, [500.0] * 8)  # 2 kW
    service = _service([])
    _update(service, start, raw)

    # Pressed at 10:20: 10:00-10:15 ran snow-free, 10:15-10:20 too.
    asyncio.run(service.async_set(start + timedelta(minutes=20)))
    _update(service, start + timedelta(minutes=20), raw, _points(start, [500.0]))
    assert service.state.cover == {TOTAL: 1.0}
    _update(service, start + timedelta(minutes=30), raw, _points(start, [500.0, 500.0]))
    assert service.state.cover == {TOTAL: pytest.approx(1.0)}
    assert service.state.episode.source == "manual"

    # 10:30-10:45 is the first slot after the press, and it is observed.
    _update(
        service, start + timedelta(minutes=45), raw, _points(start, [500.0, 500.0, 45.0])
    )
    assert service.state.cover[TOTAL] == pytest.approx(0.91, abs=0.01)


def test_snowfall_from_before_a_clear_press_does_not_undo_it():
    start = _at("26T06:00")
    raw = _points(start, [0.0] * 48)
    service = _service(_snowy_hours(start, 6))
    _update(service, start, raw)

    asyncio.run(service.async_clear(start + timedelta(minutes=10)))
    _update(service, start + timedelta(minutes=10), raw)

    assert service.state.cover == {TOTAL: 0.0}
    assert service.state.episode is None


def test_todays_elapsed_slots_keep_the_cover_they_ran_under():
    start = _at("27T10:00")
    raw = _points(start, [500.0] * 8)
    service = _service([])
    asyncio.run(service.async_set(start))
    _update(service, start, raw)
    first = service.cover_by_slot[start]

    asyncio.run(service.async_clear(start + timedelta(minutes=20)))
    _update(service, start + timedelta(minutes=30), raw)

    # The 10:00 and 10:15 slots ran under snow; nothing is predicted after the clear.
    assert set(service.cover_by_slot) == {start, start + timedelta(minutes=15)}
    assert service.cover_by_slot[start] == first


def test_set_opens_a_manual_episode_and_clear_logs_it():
    service_store = _Store()
    service = _service([], store=service_store)
    asyncio.run(service.async_set(_at("27T08:00")))

    assert service.state.cover == {TOTAL: 1.0}
    assert service.state.episode.source == "manual"
    assert service.training_spans(_at("27T09:00")) == [(_at("27T08:00"), _at("27T09:00"))]

    asyncio.run(service.async_clear(_at("27T12:00")))

    assert service.state.episode is None
    assert service.state.cover == {TOTAL: 0.0}
    assert service.training_spans(_at("27T13:00")) == [(_at("27T08:00"), _at("27T12:00"))]
    # Persisted, and read back the same.
    reloaded = _service([], store=service_store)
    assert reloaded.state == service.state


def test_the_payload_carries_the_sensor_figures_and_the_buttons():
    service = _service([])
    asyncio.run(service.async_set(_at("27T08:00")))

    assert service.payload == {
        "coverPct": 100.0,
        "strings": {TOTAL: 100.0},
        "source": "manual",
        "episodeStart": _at("27T08:00").isoformat(),
        "expectedClear": None,
        "setButtonEntityId": "button.helman_solar_snow_set",
        "clearButtonEntityId": "button.helman_solar_snow_clear",
    }


def test_a_renamed_button_resolves_to_its_registry_id():
    renamed = {
        "entry1_solar_snow_set": "button.snow_on",
        "entry1_solar_snow_clear": "button.snow_off",
    }
    service = _service([], registry_ids=renamed)

    assert service.payload["setButtonEntityId"] == "button.snow_on"
    assert service.payload["clearButtonEntityId"] == "button.snow_off"


def test_a_failing_weather_call_predicts_from_the_cover_alone():
    async def broken(*args, **kwargs):
        raise RuntimeError("no hourly forecast")

    service = _service([], weather_call=broken)
    asyncio.run(service.async_set(_at("27T08:00")))
    _update(service, _at("27T08:00"), _points(_at("27T08:00"), [0.0] * 4))

    assert service.cover_by_slot[_at("27T08:00")] == 1.0


def test_snow_in_the_first_repeated_fall_back_hour_is_predicted():
    # 00:00 and 01:00 UTC on the night the clocks go back are both 02:00 in Prague.
    # Snow falls in the first of them only, and the weather lists its hours
    # newest first: sorted on the wall clock, the dry second hour came first.
    start = datetime(2026, 10, 24, 23, 0, tzinfo=timezone.utc)
    forecast = _snowy_hours(start, 4, mm=0.0)
    forecast[1]["precipitation"] = 2.0
    service = _service(list(reversed(forecast)))
    local_start = dt_util.as_local(start)

    _update(service, local_start, _points(local_start, [0.0] * 16))

    after_the_night = dt_util.as_local(datetime(2026, 10, 25, 2, 0, tzinfo=timezone.utc))
    assert service.cover_by_slot.get(after_the_night) == pytest.approx(1.0)


def test_a_hung_weather_call_times_out_and_the_update_runs_on(monkeypatch):
    async def hung(*args, **kwargs):
        await asyncio.Event().wait()

    service = _service([], weather_call=hung)
    monkeypatch.setattr(service_mod, "WEATHER_TIMEOUT_SECONDS", 0.01)
    asyncio.run(service.async_set(_at("27T08:00")))
    _update(service, _at("27T08:00"), _points(_at("27T08:00"), [0.0] * 4))

    assert service.state.updated_at == _at("27T08:00")
    assert service.cover_by_slot[_at("27T08:00")] == 1.0


def test_a_failing_bootstrap_is_not_retried(monkeypatch, caplog):
    calls = []

    async def broken(*args):
        calls.append(args)
        raise RuntimeError("recorder unavailable")

    monkeypatch.setattr(service_mod, "async_bootstrap", broken)
    service = _service([])
    raw = _points(_at("27T08:00"), [0.0] * 8)

    _update(service, _at("27T08:00"), raw)
    _update(service, _at("27T08:15"), raw)

    assert len(calls) == 1
    assert service.state.bootstrap_done is True
    assert service.state.updated_at == _at("27T08:15")
    assert caplog.text.count("the bootstrap failed") == 1


def test_a_stale_saved_state_closes_its_episode_where_tracking_stopped(freeze_now):
    store = _Store()
    service = _service([], store=store)
    asyncio.run(service.async_set(_at("27T08:00")))
    _update(service, _at("27T09:00"), _points(_at("27T09:00"), [0.0] * 4))

    freeze_now(_at("29T09:00"))
    reloaded = _service([], store=store)

    assert reloaded.state.episode is None
    assert reloaded.state.cover == {TOTAL: 0.0}
    assert reloaded.training_spans(_at("29T09:00")) == [(_at("27T08:00"), _at("27T09:00"))]


def test_a_recent_saved_state_keeps_its_episode(freeze_now):
    store = _Store()
    service = _service([], store=store)
    asyncio.run(service.async_set(_at("27T08:00")))
    _update(service, _at("27T09:00"), _points(_at("27T09:00"), [0.0] * 4))

    freeze_now(_at("27T12:00"))
    reloaded = _service([], store=store)

    assert reloaded.state.episode is not None
    assert reloaded.state.cover == {TOTAL: 1.0}


def test_the_buttons_press_through_the_coordinator_and_the_sensor_reads_the_service():
    from unittest.mock import AsyncMock

    from custom_components.helman.button import async_setup_entry as setup_buttons
    from custom_components.helman.sensor import HelmanSolarSnowCoverSensor

    service = _service([])
    asyncio.run(service.async_set(_at("27T08:00")))
    coordinator = SimpleNamespace(snow_cover=service, async_mark_snow_cover=AsyncMock())
    entry = SimpleNamespace(entry_id="entry-1", runtime_data=coordinator)
    buttons = []
    asyncio.run(setup_buttons(None, entry, buttons.extend))

    for button in buttons:
        asyncio.run(button.async_press())

    assert [b.entity_id for b in buttons] == [
        "button.helman_solar_snow_set",
        "button.helman_solar_snow_clear",
    ]
    assert [call.args for call in coordinator.async_mark_snow_cover.await_args_list] == [
        (True,),
        (False,),
    ]
    sensor = HelmanSolarSnowCoverSensor(coordinator, entry)
    assert sensor.entity_id == "sensor.helman_solar_snow_cover"
    assert sensor.native_value == 100.0
    assert sensor.extra_state_attributes["source"] == "manual"


def test_marking_snow_rebuilds_the_forecast():
    from unittest.mock import AsyncMock

    from _fakes import make_coordinator

    coordinator = make_coordinator()
    coordinator.snow_cover = SimpleNamespace(async_set=AsyncMock(), async_clear=AsyncMock())
    coordinator.forecast.async_refresh = AsyncMock()

    asyncio.run(coordinator.async_mark_snow_cover(True))
    asyncio.run(coordinator.async_mark_snow_cover(False))

    coordinator.snow_cover.async_set.assert_awaited_once()
    coordinator.snow_cover.async_clear.assert_awaited_once()
    assert [call.kwargs for call in coordinator.forecast.async_refresh.await_args_list] == [
        {"reason": "snow_cover_changed", "fresh": True},
        {"reason": "snow_cover_changed", "fresh": True},
    ]

