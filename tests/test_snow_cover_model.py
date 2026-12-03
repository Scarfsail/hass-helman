"""The snow cover model (#796): snowfall, clearing, observation, the clear rule,
forward prediction, the baseline shares and the bootstrap's pure rules.

The replay at the end runs 26-29 Nov 2026 through the model. Its hourly data is
**synthetic**, built from the figures the prod statistics gave: snowfall on the
morning of 26 Nov, production at about 9 % of the forecast on 27 and 28 Nov,
and on 29 Nov PV1 back at about 70 % of its share while PV2 stays at about 3 %,
PV1's share of the array being 0.43.
"""

from __future__ import annotations

import asyncio
import math
from datetime import date, datetime, timedelta

import pytest
from homeassistant.util import dt as dt_util

from custom_components.helman.snow_cover import bootstrap as bootstrap_mod
from custom_components.helman.snow_cover.model import (
    CLEAR_COVER,
    TOTAL,
    SlotReading,
    SnowCoverConfig,
    SnowCoverState,
    SnowEpisode,
    WeatherHour,
    advance,
    baseline_shares,
    close_episode,
    collapse_days,
    episodes_from_days,
    hour_at,
    latest_snowy_run_start,
    observe,
    overall_cover,
    predict,
    snowfall_mm,
    step_cover,
)
from custom_components.helman.solar_bias_correction import models

CFG = SnowCoverConfig(weather_entity_id="weather.home")
SHARES = {"1": 0.43, "2": 0.57}


def _at(text: str) -> datetime:
    return datetime.fromisoformat(f"2026-11-{text}").replace(
        tzinfo=dt_util.get_default_time_zone()
    )


def _hour(start: datetime, mm: float, temperature: float, condition: str = "cloudy"):
    return WeatherHour(
        start=start, precipitation_mm=mm, temperature_c=temperature, condition=condition
    )


def _state(cover: dict[str, float], *, episode: bool = True, **kwargs) -> SnowCoverState:
    return SnowCoverState(
        cover=dict(cover),
        shares=dict(kwargs.pop("shares", SHARES)),
        episode=SnowEpisode(start=_at("26T06:00"), source="weather") if episode else None,
        **kwargs,
    )


# -- snowfall --------------------------------------------------------------


@pytest.mark.parametrize(
    ("condition", "temperature", "snow"),
    [
        ("snowy", 3.0, True),  # the condition says snow, whatever the thermometer
        ("snowy-rainy", 4.0, True),
        ("rainy", 1.0, True),  # at the snow temperature
        ("rainy", 0.5, True),
        ("rainy", 1.5, False),
    ],
)
def test_precipitation_is_snow_by_condition_or_temperature(condition, temperature, snow):
    hour = _hour(_at("26T06:00"), 2.0, temperature, condition)

    assert snowfall_mm(hour, 1.0, CFG) == (2.0 if snow else 0.0)


def test_snowfall_is_prorated_to_the_elapsed_time():
    hour = _hour(_at("26T06:00"), 2.0, -1.0, "snowy")

    assert snowfall_mm(hour, 0.25, CFG) == pytest.approx(0.5)


def test_snowfall_arms_the_cover_and_opens_a_weather_episode():
    state = _state({"1": 0.0, "2": 0.0}, episode=False, updated_at=_at("26T06:00"))
    now = _at("26T06:15")

    advance(
        state,
        now=now,
        weather=_hour(_at("26T06:00"), 2.0, -1.0, "snowy"),
        sun=0.0,
        readings=[],
        elapsed_slots=1,
        cfg=CFG,
        window_days=90,
    )

    assert state.cover == {"1": pytest.approx(0.5), "2": pytest.approx(0.5)}
    assert state.episode is not None
    assert state.episode.source == "weather"
    assert state.episode.start == _at("26T06:00")


def test_cover_never_exceeds_full():
    assert step_cover(0.8, snowfall=5.0, temperature_c=-3, sun=0, hours=1, cfg=CFG) == 1.0


def test_rain_above_the_snow_temperature_opens_nothing():
    state = _state({"1": 0.0, "2": 0.0}, episode=False, updated_at=_at("26T06:00"))

    advance(
        state,
        now=_at("26T06:15"),
        weather=_hour(_at("26T06:00"), 2.0, 4.0, "rainy"),
        sun=0.0,
        readings=[],
        elapsed_slots=1,
        cfg=CFG,
        window_days=90,
    )

    assert state.episode is None
    assert state.overall == 0.0


# -- clearing --------------------------------------------------------------


def test_clearing_melts_per_degree_hour_and_clears_per_sun_hour():
    cover = step_cover(0.8, snowfall=0.0, temperature_c=5.0, sun=0.5, hours=1.0, cfg=CFG)

    # 0.8 - 0.004 x 5 x 1 - 0.25 x 0.5 x 1
    assert cover == pytest.approx(0.655)


def test_frost_melts_nothing_and_cover_stops_at_zero():
    assert step_cover(0.5, snowfall=0, temperature_c=-4, sun=0, hours=3, cfg=CFG) == 0.5
    assert step_cover(0.1, snowfall=0, temperature_c=10, sun=1, hours=2, cfg=CFG) == 0.0


# -- observation -----------------------------------------------------------


def _reading(expected_wh: float, ratios: dict[str, float]) -> SlotReading:
    return SlotReading(
        expected_wh=expected_wh,
        actual_wh={key: SHARES[key] * expected_wh * ratio for key, ratio in ratios.items()},
    )


def test_a_clear_string_is_the_cloud_proof_reference():
    # A cloudy day at 60 % with PV2 still under snow: PV1 is the reference, so
    # the cloud does not read as snow on PV1 and PV2 is measured against PV1.
    cover = observe({"1": 0.05, "2": 0.9}, SHARES, _reading(250.0, {"1": 0.6, "2": 0.06}))

    assert cover["1"] == pytest.approx(0.0)
    assert cover["2"] == pytest.approx(0.9)


def test_with_every_string_covered_each_reads_against_the_forecast():
    cover = observe({"1": 0.9, "2": 0.9}, SHARES, _reading(250.0, {"1": 0.6, "2": 0.06}))

    assert cover["1"] == pytest.approx(0.4)
    assert cover["2"] == pytest.approx(0.94)


def test_an_overcast_slot_neither_adds_nor_clears_snow():
    # 2 Dec: overcast all day, PV1 at 21 % and PV2 at 10 % of the forecast. No
    # string is a reference, and the gap says PV2 lost at least 52 %.
    cover = observe({"1": 0.0, "2": 0.55}, SHARES, _reading(250.0, {"1": 0.21, "2": 0.10}))

    assert cover == {"1": pytest.approx(0.0), "2": pytest.approx(0.55)}


def test_a_full_cover_on_an_overcast_slot_falls_to_the_ceilings_only():
    cover = observe({"1": 1.0, "2": 1.0}, SHARES, _reading(250.0, {"1": 0.21, "2": 0.10}))

    assert cover == {"1": pytest.approx(0.79), "2": pytest.approx(0.90)}


def test_a_lone_string_is_never_its_own_reference():
    cover = observe({TOTAL: 0.17}, {TOTAL: 1.0}, SlotReading(250.0, {TOTAL: 0.86 * 250.0}))

    assert cover == {TOTAL: pytest.approx(0.14)}


@pytest.mark.parametrize(
    ("cover", "shares", "ratios"),
    [
        ({"1": 0.9, "2": 0.9}, SHARES, {"1": 0.09, "2": 0.09}),
        ({TOTAL: 0.9}, {TOTAL: 1.0}, {TOTAL: 0.09}),
    ],
    ids=["strings", "lone-string"],
)
def test_a_dark_slot_clears_nothing_by_sun(cover, shares, ratios):
    # A bright forecast and dark panels: cloud or snow, the sun is not credited.
    state = _state(cover, shares=shares, updated_at=_at("28T12:00"))

    advance(
        state,
        now=_at("28T12:15"),
        weather=_hour(_at("28T12:00"), 0.0, -1.0),
        sun=1.0,
        readings=[
            SlotReading(250.0, {key: shares[key] * 250.0 * r for key, r in ratios.items()})
        ],
        elapsed_slots=1,
        cfg=CFG,
        window_days=90,
    )

    assert state.cover == pytest.approx(cover)


def test_a_dark_slot_takes_only_its_own_share_off_the_sun():
    # An hour of four slots, one read and dark: three quarters of the sun clear.
    state = _state({"1": 0.9, "2": 0.9}, updated_at=_at("28T12:00"))

    advance(
        state,
        now=_at("28T13:00"),
        weather=_hour(_at("28T12:00"), 0.0, -1.0),
        sun=0.4,
        readings=[_reading(250.0, {"1": 0.09, "2": 0.09})],
        elapsed_slots=4,
        cfg=CFG,
        window_days=90,
    )

    # 0.9 − 0.25 × 0.3 sun × 1 h.
    assert state.cover == {"1": pytest.approx(0.825), "2": pytest.approx(0.825)}


def test_a_bright_lone_string_clears_by_sun_and_the_episode_closes():
    # Whole array at 85 % of a forecast that runs 15 % high, below freezing:
    # the ceiling holds the cover at 0.15, and only the sun takes it lower.
    state = _state({TOTAL: 0.15}, shares={TOTAL: 1.0}, updated_at=_at("29T10:00"))
    now = _at("29T10:00")
    for _ in range(12):
        now += timedelta(minutes=15)
        advance(
            state,
            now=now,
            weather=_hour(now, 0.0, -1.0),
            sun=0.3,
            readings=[SlotReading(250.0, {TOTAL: 0.85 * 250.0})],
            elapsed_slots=1,
            cfg=CFG,
            window_days=90,
        )

    assert state.episode is None


def test_observation_is_blended_by_the_expected_power():
    # 125 Wh in a quarter hour is 500 W: half the weight.
    cover = observe({TOTAL: 1.0}, {TOTAL: 1.0}, SlotReading(125.0, {TOTAL: 125.0}))

    assert cover == {TOTAL: pytest.approx(0.5)}


def test_a_dim_slot_is_no_observation():
    assert observe({TOTAL: 1.0}, {TOTAL: 1.0}, SlotReading(70.0, {TOTAL: 70.0})) is None


def test_observation_never_opens_an_episode():
    state = _state({"1": 0.0, "2": 0.0}, episode=False, updated_at=_at("27T11:45"))

    advance(
        state,
        now=_at("27T12:00"),
        weather=_hour(_at("27T12:00"), 0.0, -1.0),
        sun=0.2,
        readings=[_reading(500.0, {"1": 0.05, "2": 0.05})],
        elapsed_slots=1,
        cfg=CFG,
        window_days=90,
    )

    assert state.episode is None
    assert state.overall == 0.0


# -- the clear rule --------------------------------------------------------


def _observe_clear(state: SnowCoverState, start: datetime, slots: int) -> None:
    now = start
    for _ in range(slots):
        now += timedelta(minutes=15)
        advance(
            state,
            now=now,
            weather=_hour(now, 0.0, -1.0),
            sun=0.0,
            readings=[_reading(500.0, {"1": 1.0, "2": 1.0})],
            elapsed_slots=1,
            cfg=CFG,
            window_days=90,
        )


def test_the_episode_closes_after_two_observed_clear_hours():
    state = _state({"1": 0.05, "2": 0.05}, updated_at=_at("29T11:00"))

    _observe_clear(state, _at("29T11:00"), 7)
    assert state.episode is not None

    _observe_clear(state, _at("29T12:45"), 1)
    assert state.episode is None
    assert [episode.end for episode in state.log] == [_at("29T13:00")]
    assert state.cover == {"1": 0.0, "2": 0.0}


def test_a_string_back_above_clear_restarts_the_count():
    state = _state({"1": 0.05, "2": 0.05}, updated_at=_at("29T11:00"))
    _observe_clear(state, _at("29T11:00"), 4)
    assert state.clear_hours == pytest.approx(1.0)

    advance(
        state,
        now=_at("29T12:15"),
        weather=_hour(_at("29T12:00"), 0.0, -1.0),
        sun=0.0,
        readings=[_reading(500.0, {"1": 1.0, "2": 0.5})],
        elapsed_slots=1,
        cfg=CFG,
        window_days=90,
    )

    assert state.clear_hours == 0.0
    assert state.episode is not None


def test_the_model_alone_clears_overnight():
    state = _state({"1": 0.11, "2": 0.11}, updated_at=_at("29T22:00"))

    advance(
        state,
        now=_at("29T23:00"),
        weather=_hour(_at("29T22:00"), 0.0, 5.0),  # melts 0.02 an hour
        sun=0.0,
        readings=[],
        elapsed_slots=4,
        cfg=CFG,
        window_days=90,
    )

    assert state.episode is None
    assert state.log[-1].end == _at("29T23:00")


def test_by_day_an_update_that_reads_nothing_keeps_the_episode():
    state = _state({"1": 0.05, "2": 0.05}, updated_at=_at("29T10:30"))

    # A refresh inside the slot: no reading, but the sun is up.
    advance(
        state,
        now=_at("29T10:34"),
        weather=_hour(_at("29T10:00"), 0.0, -1.0),
        sun=0.4,
        readings=[],
        elapsed_slots=1,
        cfg=CFG,
        window_days=90,
    )

    assert state.episode is not None


def test_a_closed_episode_is_logged_and_pruned_to_the_training_window():
    state = _state({"1": 0.5, "2": 0.5})
    state.log = [SnowEpisode(start=_at("01T06:00"), source="weather", end=_at("02T12:00"))]

    close_episode(state, _at("29T13:00"))
    advance(state, now=_at("29T13:15"), weather=None, sun=0, readings=[], elapsed_slots=1, cfg=CFG, window_days=14)

    assert [episode.start for episode in state.log] == [_at("26T06:00")]


# -- forward prediction ----------------------------------------------------


def test_prediction_runs_snowfall_and_clearing_forward():
    state = _state({TOTAL: 0.5}, shares={TOTAL: 1.0})
    start = _at("29T12:00")
    hours = [
        _hour(start, 0.0, 10.0),  # melts 0.04 an hour
        _hour(start + timedelta(hours=1), 0.0, 10.0),
        _hour(start + timedelta(hours=2), 4.0, -2.0, "snowy"),  # 1 mm per slot
    ]

    by_slot, clear_at = predict(
        state,
        hours=hours,
        sun_by_slot={},
        start=start,
        end=start + timedelta(hours=3),
        cfg=CFG,
    )

    assert by_slot[start] == pytest.approx(0.5)
    assert by_slot[start + timedelta(hours=2)] == pytest.approx(0.42)
    # The first snowy slot fills the cover, which the next slot shows.
    assert by_slot[start + timedelta(hours=2, minutes=15)] == pytest.approx(1.0)
    assert clear_at is None


def test_prediction_accumulates_light_snowfall_below_the_clear_line():
    """0.2 mm/h for six freezing hours: 0.05 a slot, full cover by the fifth hour."""
    state = _state({TOTAL: 0.0}, episode=False, shares={TOTAL: 1.0})
    start = _at("29T22:00")
    hours = [_hour(start + timedelta(hours=h), 0.2, -3.0, "snowy") for h in range(6)]

    by_slot, _ = predict(
        state,
        hours=hours,
        sun_by_slot={},
        start=start,
        end=start + timedelta(hours=7),
        cfg=CFG,
    )

    assert start not in by_slot
    assert by_slot[start + timedelta(minutes=30)] == pytest.approx(0.1)
    assert by_slot[start + timedelta(hours=6)] == pytest.approx(1.0)


def test_light_snowfall_overnight_accumulates_across_updates():
    """Each 15-minute update adds 0.05, below the clear line, and keeps it."""
    state = _state({"1": 0.0, "2": 0.0}, episode=False, updated_at=_at("29T22:00"))
    now = _at("29T22:00")
    for _ in range(6 * 4):
        now += timedelta(minutes=15)
        advance(
            state,
            now=now,
            weather=_hour(now - timedelta(minutes=15), 0.2, -3.0, "snowy"),
            sun=0.0,
            readings=[],
            elapsed_slots=1,
            cfg=CFG,
            window_days=90,
        )

    assert state.episode is not None
    assert state.episode.start == _at("29T22:00")
    assert state.cover == {"1": pytest.approx(1.0), "2": pytest.approx(1.0)}
    assert state.log == []


def test_prediction_names_the_expected_clear_time_and_holds_the_last_temperature():
    state = _state({TOTAL: 0.325}, shares={TOTAL: 1.0})
    start = _at("29T12:00")

    by_slot, clear_at = predict(
        state,
        hours=[_hour(start, 0.0, 10.0)],  # 0.04 an hour, held past the hour
        sun_by_slot={},
        start=start,
        end=start + timedelta(hours=12),
        cfg=CFG,
    )

    # 0.01 a slot: 0.325 is below 0.1 from the 23rd slot on.
    assert clear_at == start + timedelta(hours=5, minutes=45)
    assert max(by_slot) < clear_at
    assert all(cover >= CLEAR_COVER for cover in by_slot.values())


def test_prediction_takes_the_sun_per_slot():
    state = _state({TOTAL: 0.5}, shares={TOTAL: 1.0})
    start = _at("29T12:00")

    by_slot, _ = predict(
        state,
        hours=[_hour(start, 0.0, -5.0)],
        sun_by_slot={start: 1.0},
        start=start,
        end=start + timedelta(minutes=30),
        cfg=CFG,
    )

    assert by_slot[start + timedelta(minutes=15)] == pytest.approx(0.5 - 0.25 / 4)


def test_without_an_episode_or_forecast_snow_nothing_is_predicted():
    state = _state({TOTAL: 0.0}, shares={TOTAL: 1.0}, episode=False)
    start = _at("29T12:00")

    assert predict(
        state, hours=[], sun_by_slot={}, start=start, end=start + timedelta(days=2), cfg=CFG
    ) == ({}, None)


def test_hour_at_past_the_forecast_holds_the_temperature_but_no_snow():
    last = _hour(_at("29T12:00"), 3.0, -2.0, "snowy")

    held = hour_at([last], _at("29T15:00"))

    assert held.temperature_c == -2.0
    assert held.precipitation_mm == 0.0


def test_overall_cover_weights_each_string_by_its_share():
    assert overall_cover({"1": 0.3, "2": 1.0}, SHARES) == pytest.approx(0.43 * 0.3 + 0.57)


# -- baseline shares and the orientation check -----------------------------


def _hours(days: int = 14) -> list[datetime]:
    start = _at("15T00:00")
    return [
        start + timedelta(days=day, hours=hour)
        for day in range(days)
        for hour in range(9, 16)
    ]


def test_a_constant_share_stays_per_string():
    hours = _hours()
    shares = baseline_shares(
        {
            "1": {hour: 430.0 + (hour.day % 3) * 4 for hour in hours},
            "2": {hour: 570.0 for hour in hours},
        },
        [],
    )

    assert set(shares) == {"1", "2"}
    assert shares["1"] == pytest.approx(0.43, abs=0.01)
    assert sum(shares.values()) == pytest.approx(1.0)


def test_a_string_that_reports_zero_power_is_dropped():
    hours = _hours()

    assert baseline_shares(
        {"1": {hour: 800.0 for hour in hours}, "2": {hour: 0.0 for hour in hours}}, []
    ) == {TOTAL: 1.0}
    assert baseline_shares(
        {
            "1": {hour: 400.0 for hour in hours},
            "2": {hour: 600.0 for hour in hours},
            "3": {hour: 0.0 for hour in hours},
        },
        [],
    ) == pytest.approx({"1": 0.4, "2": 0.6})


def test_a_few_thin_hours_off_the_share_stay_per_string():
    # Prod: PV1 at 0.435 on every well-sampled hour, and 15:00 bright enough
    # on two days only, at 0.53 and 0.46. That hour weighs little.
    hours = _hours()
    late = {hours[6]: 0.53, hours[13]: 0.46}

    def power(hour: datetime) -> tuple[float, float]:
        if hour in late:
            return 500.0 * late[hour], 500.0 * (1 - late[hour])
        if hour.hour == 15:
            return 40.0, 60.0
        return 870.0, 1130.0

    shares = baseline_shares(
        {
            "1": {hour: power(hour)[0] for hour in hours},
            "2": {hour: power(hour)[1] for hour in hours},
        },
        [],
    )

    assert shares == pytest.approx({"1": 0.435, "2": 0.565})


@pytest.mark.parametrize(
    "east_share",
    [
        # East/west roofs: 0.7 before noon, 0.3 after.
        lambda hour: 0.7 if hour < 12 else 0.3,
        # 30° apart: a steady drift, every hour within 0.04 of the all-day share.
        lambda hour: 0.44 + 0.0125 * (hour - 12),
    ],
    ids=["east-west", "30-degrees-apart"],
)
def test_a_share_that_drifts_through_the_day_falls_back_to_the_total(east_share):
    hours = _hours()
    shares = baseline_shares(
        {
            "1": {hour: 1000.0 * east_share(hour.hour) for hour in hours},
            "2": {hour: 1000.0 * (1 - east_share(hour.hour)) for hour in hours},
        },
        [],
    )

    assert shares == {TOTAL: 1.0}


def test_snow_hours_and_dim_hours_are_not_baseline():
    hours = _hours()
    snow = (hours[0], hours[0] + timedelta(days=2))
    shares = baseline_shares(
        {
            # PV2 under snow for two days, and every 15:00 too dim to count.
            "1": {hour: 430.0 if hour.hour < 15 else 100.0 for hour in hours},
            "2": {
                hour: (10.0 if snow[0] <= hour < snow[1] else 570.0)
                if hour.hour < 15
                else 200.0
                for hour in hours
            },
        },
        [snow],
    )

    assert shares["1"] == pytest.approx(0.43)


def test_one_string_or_no_usable_hour_runs_on_the_total():
    hours = _hours()

    assert baseline_shares({"1": {hour: 500.0 for hour in hours}}, []) == {TOTAL: 1.0}
    assert baseline_shares(
        {"1": {hour: 100.0 for hour in hours}, "2": {hour: 100.0 for hour in hours}}, []
    ) == {TOTAL: 1.0}


# -- state persistence -----------------------------------------------------


def test_state_round_trips_through_the_store_shape():
    state = _state(
        {"1": 0.3, "2": 0.97},
        updated_at=_at("29T11:00"),
        bootstrap_done=True,
        cover_by_slot={_at("29T11:00"): 0.68},
        clear_at=_at("30T12:15"),
    )
    state.log = [SnowEpisode(start=_at("01T06:00"), source="bootstrap", end=_at("02T00:00"))]

    assert SnowCoverState.from_dict(state.to_dict()) == state


# -- the bootstrap's rules -------------------------------------------------


def test_the_latest_snowy_run_starts_at_its_first_snowy_state():
    conditions = [
        (_at("20T08:00"), "snowy"),
        (_at("20T12:00"), "cloudy"),
        (_at("26T06:42"), "snowy"),
        (_at("26T09:00"), "snowy-rainy"),
        (_at("26T13:00"), "cloudy"),
        (_at("27T10:00"), "sunny"),
    ]

    assert latest_snowy_run_start(conditions) == _at("26T06:42")
    assert latest_snowy_run_start([(_at("26T06:42"), "rainy")]) is None


def _slot_map(per_hour: dict[int, float]) -> dict[str, float]:
    return {
        f"{hour:02d}:{minute:02d}": value / 4
        for hour, value in per_hour.items()
        for minute in (0, 15, 30, 45)
    }


_WINTER_FORECAST = {9: 1200.0, 10: 2000.0, 11: 2500.0, 12: 2500.0, 13: 1800.0, 14: 900.0}


def test_production_collapse_flags_snow_days_only():
    forecast = {
        "2026-11-26": _slot_map(_WINTER_FORECAST),
        "2026-11-27": _slot_map(_WINTER_FORECAST),
        "2026-11-28": _slot_map(_WINTER_FORECAST),
        # A cloudy day at 30 %: dim, not snow.
        "2026-11-20": _slot_map(_WINTER_FORECAST),
        # A summer clipping day: PV2 far below its share, the total fine.
        "2026-07-14": _slot_map({h: 4000.0 for h in range(9, 17)}),
        # No actuals at all: no evidence.
        "2026-11-21": _slot_map(_WINTER_FORECAST),
    }
    actual = {
        "2026-11-26": _slot_map({h: v * 0.5 for h, v in _WINTER_FORECAST.items()}),
        "2026-11-27": _slot_map({h: v * 0.09 for h, v in _WINTER_FORECAST.items()}),
        # Hour grain, as days past the raw-state horizon come back.
        "2026-11-28": {f"{h:02d}:00": v * 0.09 for h, v in _WINTER_FORECAST.items()},
        "2026-11-20": _slot_map({h: v * 0.3 for h, v in _WINTER_FORECAST.items()}),
        "2026-07-14": _slot_map({h: 3400.0 for h in range(9, 17)}),
        "2026-11-21": {},
    }

    assert collapse_days(forecast, actual, {"2026-11-28"}) == [
        date(2026, 11, 27),
        date(2026, 11, 28),
    ]


def test_production_collapse_compares_only_the_slots_with_an_actual():
    hours = (10, 11, 12)
    forecast = {"2026-11-27": _slot_map({h: 1600.0 for h in hours})}
    # One 100 Wh reading per hour against 400 Wh forecast for its slot: 25 %.
    actual = {"2026-11-27": {f"{h:02d}:15": 100.0 for h in hours}}

    assert collapse_days(forecast, actual) == []


def test_consecutive_days_are_one_episode():
    episodes = episodes_from_days([date(2026, 2, 15), date(2026, 11, 27), date(2026, 11, 28)])

    assert [(e.start.date(), e.end.date(), e.source) for e in episodes] == [
        (date(2026, 2, 15), date(2026, 2, 16), "bootstrap"),
        (date(2026, 11, 27), date(2026, 11, 29), "bootstrap"),
    ]


def test_bootstrap_opens_the_live_episode_and_logs_past_collapses(monkeypatch):
    weather_states = [
        type("S", (), {"last_changed": instant, "state": condition})()
        for instant, condition in [
            (_at("25T20:00"), "cloudy"),
            (_at("26T06:42"), "snowy"),
            (_at("26T14:00"), "cloudy"),
        ]
    ]

    async def read_states(hass, ids, start, end):
        return {"weather.home": weather_states}

    samples = [
        models.TrainerSample(date=day, forecast_wh=0.0, slot_forecast_wh=_slot_map(_WINTER_FORECAST))
        for day in ("2026-10-15", "2026-10-16", "2026-11-27", "2026-11-28")
    ]
    collapsed = _slot_map({h: v * 0.09 for h, v in _WINTER_FORECAST.items()})

    async def trainer_samples(hass, cfg, now):
        return samples

    async def actuals_window(hass, cfg, days):
        assert days == cfg.max_training_window_days
        return models.SolarActualsWindow(
            slot_actuals_by_date={
                "2026-10-15": collapsed,
                "2026-10-16": _slot_map(_WINTER_FORECAST),
                "2026-11-27": collapsed,
                "2026-11-28": collapsed,
            }
        )

    monkeypatch.setattr(bootstrap_mod, "read_states", read_states)
    monkeypatch.setattr(bootstrap_mod, "load_trainer_samples", trainer_samples)
    monkeypatch.setattr(bootstrap_mod, "load_actuals_window", actuals_window)
    state = SnowCoverState(cover={"1": 0.0, "2": 0.0}, shares=dict(SHARES))
    bias_cfg = models.BiasConfig(
        enabled=True,
        min_history_days=10,
        training_time="03:00",
        clamp_min=0.0,
        clamp_max=3.0,
        daily_energy_entity_ids=[],
        total_energy_entity_id="sensor.solar_total",
    )

    asyncio.run(bootstrap_mod.async_bootstrap(None, state, CFG, bias_cfg, _at("29T09:00")))

    assert state.episode == SnowEpisode(start=_at("26T06:42"), source="bootstrap")
    assert state.cover == {"1": 1.0, "2": 1.0}
    # 27-28 Nov lie inside the live episode; only 15 Oct is logged.
    assert [(e.start.date(), e.end.date()) for e in state.log] == [
        (date(2026, 10, 15), date(2026, 10, 16))
    ]


def test_bootstrap_clips_a_past_episode_that_overlaps_the_live_one(monkeypatch):
    async def read_states(hass, ids, start, end):
        return {"weather.home": [type("S", (), {"last_changed": _at("26T06:42"), "state": "snowy"})()]}

    DAYS = ("2026-11-24", "2026-11-25", "2026-11-26")
    samples = [
        models.TrainerSample(date=day, forecast_wh=0.0, slot_forecast_wh=_slot_map(_WINTER_FORECAST))
        for day in DAYS
    ]
    collapsed = _slot_map({h: v * 0.09 for h, v in _WINTER_FORECAST.items()})

    async def trainer_samples(hass, cfg, now):
        return samples

    async def actuals_window(hass, cfg, days):
        return models.SolarActualsWindow(slot_actuals_by_date={day: collapsed for day in DAYS})

    monkeypatch.setattr(bootstrap_mod, "read_states", read_states)
    monkeypatch.setattr(bootstrap_mod, "load_trainer_samples", trainer_samples)
    monkeypatch.setattr(bootstrap_mod, "load_actuals_window", actuals_window)
    state = SnowCoverState(cover={"1": 0.0, "2": 0.0}, shares=dict(SHARES))
    bias_cfg = models.BiasConfig(
        enabled=True,
        min_history_days=10,
        training_time="03:00",
        clamp_min=0.0,
        clamp_max=3.0,
        daily_energy_entity_ids=[],
        total_energy_entity_id="sensor.solar_total",
    )

    asyncio.run(bootstrap_mod.async_bootstrap(None, state, CFG, bias_cfg, _at("29T09:00")))

    assert state.episode == SnowEpisode(start=_at("26T06:42"), source="bootstrap")
    assert state.log == [SnowEpisode(start=_at("24T00:00"), source="bootstrap", end=_at("26T06:42"))]


# -- the 27-29 Nov replay (synthetic data) ---------------------------------

_RATED_W = 10_000.0


def _forecast_w(instant: datetime) -> float:
    """A winter day's raw forecast: up from 08:00, 3 kW at noon, down by 16:00."""
    hours = instant.hour + instant.minute / 60
    return max(0.0, 3000.0 * math.sin(math.pi * (hours - 8) / 8)) if 8 <= hours <= 16 else 0.0


def _weather(instant: datetime) -> WeatherHour:
    start = instant.replace(minute=0)
    if instant.day == 26 and 6 <= instant.hour < 11:
        return _hour(start, 1.0, -1.0, "snowy")
    temperature = {26: -1.0, 27: -1.5, 28: 0.5, 29: 1.5}[instant.day]
    return _hour(start, 0.0, temperature)


def _actual_ratio(instant: datetime) -> dict[str, float]:
    if instant.day == 26:
        return {"1": 0.05, "2": 0.05}
    if instant.day in (27, 28):
        return {"1": 0.09, "2": 0.09}
    return {"1": 0.7, "2": 0.03}


def test_replay_of_27_to_29_november_keeps_pv2_covered_and_clears_pv1():
    state = SnowCoverState(cover={"1": 0.0, "2": 0.0}, shares=dict(SHARES))
    now = _at("26T06:00")
    state.updated_at = now
    while now < _at("29T11:00"):
        slot = now
        now = now + timedelta(minutes=15)
        expected_wh = _forecast_w(slot) / 4
        advance(
            state,
            now=now,
            weather=_weather(slot),
            sun=_forecast_w(slot) / _RATED_W,
            readings=[
                SlotReading(
                    expected_wh=expected_wh,
                    actual_wh={
                        key: SHARES[key] * expected_wh * ratio
                        for key, ratio in _actual_ratio(slot).items()
                    },
                )
            ],
            elapsed_slots=1,
            cfg=CFG,
            window_days=90,
        )
        if slot == _at("28T12:00"):
            # Both strings under snow at 9 % of the forecast: held below the
            # 0.91 ceiling, less what +0.5 °C melts since midnight. The
            # forecast sun clears nothing without a reference string.
            assert state.cover["1"] == pytest.approx(0.89, abs=0.02)
            assert state.cover["2"] == pytest.approx(0.89, abs=0.02)

    assert state.cover["2"] >= 0.9
    assert state.cover["1"] < 0.4
    assert state.episode is not None
    assert state.episode.start == _at("26T06:00")


# -- the 1 Dec replay (prod slot ratios, #814) -----------------------------

#: String 1 and string 2 against share × profiled forecast, from each slot on.
_DEC_1_RATIOS = {
    "12:15": {"1": 1.37, "2": 0.24},
    "12:30": {"1": 1.56, "2": 0.31},
    "13:15": {"1": 2.03, "2": 0.60},
    "14:00": {"1": 1.62, "2": 0.67},
    "14:30": {"1": 2.53, "2": 1.12},
}


def test_replay_of_1_december_keeps_pv2_covered_on_a_sunny_day():
    # A forecast far too low, and PV2 still half under snow: whole-array mode
    # cleared the episode at 14:30. Per string PV1 is the reference.
    start = datetime.fromisoformat("2026-12-01T12:15").replace(
        tzinfo=dt_util.get_default_time_zone()
    )
    state = _state({"1": 1.0, "2": 1.0}, updated_at=start)
    slot = start
    while slot <= start.replace(hour=15, minute=0):
        ratios = _DEC_1_RATIOS[max(key for key in _DEC_1_RATIOS if key <= f"{slot:%H:%M}")]
        advance(
            state,
            now=slot + timedelta(minutes=15),
            weather=_hour(slot, 0.0, 0.0),
            sun=0.15,
            readings=[_reading(250.0, ratios)],
            elapsed_slots=1,
            cfg=CFG,
            window_days=90,
        )
        assert state.cover["2"] > 0.5, slot
        assert state.episode is not None, slot
        slot += timedelta(minutes=15)

    assert state.cover["1"] == pytest.approx(0.0)
    assert state.cover["2"] == pytest.approx(1 - 1.12 / 2.53)
