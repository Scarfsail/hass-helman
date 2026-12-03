"""Snow cover on the panels: the pure model (#796).

Everything here is arithmetic on values the service has already read, so it is
tested without Home Assistant. The cover is a share per string, 0 to 1: the
part of the string's production that snow takes away.

* **Snowfall** arms it: precipitation counts as snow when the weather says
  snowy or it is cold enough, and fills each string's cover.
* **Clearing** melts it with temperature and sun.
* **Observation** measures it while an episode is open, from each string's
  production against its share of the forecast; a clear string is the
  cloud-proof reference for a covered one. Without one, a cloud dims every
  string alike, so the gap between strings bounds the cover from below and
  the shortfall against the forecast bounds it from above: clouds neither
  add snow nor clear it. In a dark slot, with no string making half its
  forecast, the forecast sun clears nothing. It never opens an episode.
* **The clear rule** closes the episode once every string has stayed below
  10 % for two observed hours, or once the model alone takes them there
  without daylight to observe.

Strings with differently oriented panels fall back to one virtual string,
:data:`TOTAL`, the whole array against the whole forecast (#799, #814).
"""

from __future__ import annotations

import statistics
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any

from homeassistant.util import dt as dt_util

from ..config_path import get as config_value
from ..config_read import read_entity_id, read_float, read_mapping
from ..const import (
    SNOW_COVER_DEFAULT_CLEARING_PER_SUN_HOUR,
    SNOW_COVER_DEFAULT_ENABLED,
    SNOW_COVER_DEFAULT_FULL_COVER_SNOWFALL_MM,
    SNOW_COVER_DEFAULT_MELT_PER_DEGREE_HOUR,
    SNOW_COVER_DEFAULT_SNOW_TEMPERATURE_C,
)
from ..slot_grid import SLOT, SLOTS_PER_HOUR, floor_to_slot

#: The virtual string: the whole array, share 1.
TOTAL = "total"
#: The weather conditions that are snow whatever the temperature.
SNOW_CONDITIONS = frozenset({"snowy", "snowy-rainy"})
EPISODE_SOURCES = ("weather", "manual", "bootstrap")

#: A slot is observed only when the forecast expects at least this much, W.
OBSERVE_MIN_EXPECTED_W = 300.0
#: The observation is blended in fully from this expected power, W.
OBSERVE_FULL_WEIGHT_W = 1000.0
#: A string producing at least this share of its forecast, while the model
#: holds it nearly clear, is the cloud-proof reference for the others.
REFERENCE_MIN_RATIO = 0.5
REFERENCE_MAX_COVER = 0.2
#: Below this every string counts as clear.
CLEAR_COVER = 0.1
#: How long every string must stay clear in observed slots before the
#: episode closes, hours.
CLEAR_OBSERVED_HOURS = 2.0
#: The longest gap one update steps the model over, hours: a restart after a
#: long outage must not credit the current hour's snowfall for all of it.
MAX_STEP_HOURS = 1.0

#: Baseline string shares: the snow-free hours of the last 14 days with the
#: strings producing at least 400 W together.
BASELINE_DAYS = 14
BASELINE_MIN_TOTAL_W = 400.0
#: A string whose hour-of-day shares stray further than this from its all-day
#: share, weighted by each hour's energy, is on a differently oriented roof.
ORIENTATION_MAX_DEVIATION = 0.02

#: The bootstrap's production-collapse rule: a day is snow when at least 3 of
#: its hours had a raw forecast of 1 kWh or more and produced under 12 % of it.
COLLAPSE_MIN_FORECAST_WH = 1000.0
COLLAPSE_MAX_RATIO = 0.12
COLLAPSE_MIN_HOURS = 3


@dataclass(frozen=True)
class SnowCoverConfig:
    weather_entity_id: str
    snow_temperature_c: float = SNOW_COVER_DEFAULT_SNOW_TEMPERATURE_C
    full_cover_snowfall_mm: float = SNOW_COVER_DEFAULT_FULL_COVER_SNOWFALL_MM
    melt_per_degree_hour: float = SNOW_COVER_DEFAULT_MELT_PER_DEGREE_HOUR
    clearing_per_sun_hour: float = SNOW_COVER_DEFAULT_CLEARING_PER_SUN_HOUR


def read_snow_cover_config(config: Mapping[str, Any]) -> SnowCoverConfig | None:
    """The snow cover settings, or ``None`` while snow cover is not active.

    Active means switched on (the default) **and** a weather entity set in the
    solar forecast inputs; a trained bias profile is not needed.
    """
    weather = read_entity_id(
        config_value(config, "energy_nodes.solar.forecast.weather_entity_id")
    )
    snow = read_mapping(config_value(config, "data_and_learning.solar_bias.snow_cover"))
    if weather is None or snow.get("enabled", SNOW_COVER_DEFAULT_ENABLED) is not True:
        return None

    def number(key: str, default: float) -> float:
        value = read_float(snow.get(key))
        return default if value is None else value

    return SnowCoverConfig(
        weather_entity_id=weather,
        snow_temperature_c=number(
            "snow_temperature_c", SNOW_COVER_DEFAULT_SNOW_TEMPERATURE_C
        ),
        full_cover_snowfall_mm=number(
            "full_cover_snowfall_mm", SNOW_COVER_DEFAULT_FULL_COVER_SNOWFALL_MM
        ),
        melt_per_degree_hour=number(
            "melt_per_degree_hour", SNOW_COVER_DEFAULT_MELT_PER_DEGREE_HOUR
        ),
        clearing_per_sun_hour=number(
            "clearing_per_sun_hour", SNOW_COVER_DEFAULT_CLEARING_PER_SUN_HOUR
        ),
    )


@dataclass
class SnowEpisode:
    start: datetime
    source: str
    end: datetime | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "start": self.start.isoformat(),
            "source": self.source,
            "end": None if self.end is None else self.end.isoformat(),
        }

    @classmethod
    def from_dict(cls, raw: Any) -> SnowEpisode | None:
        if not isinstance(raw, Mapping):
            return None
        start = _parse_datetime(raw.get("start"))
        source = raw.get("source")
        if start is None or source not in EPISODE_SOURCES:
            return None
        return cls(start=start, source=source, end=_parse_datetime(raw.get("end")))


@dataclass
class SnowCoverState:
    """What the service persists between updates."""

    #: Cover per string key ("1", "2", or :data:`TOTAL`), 0 to 1.
    cover: dict[str, float] = field(default_factory=lambda: {TOTAL: 0.0})
    #: Each string's baseline share of the array's production.
    shares: dict[str, float] = field(default_factory=lambda: {TOTAL: 1.0})
    #: The local date the shares were computed on.
    shares_on: str | None = None
    episode: SnowEpisode | None = None
    #: Closed episodes, pruned to the training window.
    log: list[SnowEpisode] = field(default_factory=list)
    #: Observed hours every string has stayed below :data:`CLEAR_COVER`.
    clear_hours: float = 0.0
    updated_at: datetime | None = None
    bootstrap_done: bool = False
    #: The overall cover per slot: today's elapsed slots as they were applied,
    #: and the prediction from the current slot on. Only slots with cover.
    cover_by_slot: dict[datetime, float] = field(default_factory=dict)
    #: The first predicted slot clear of snow while an episode is open.
    clear_at: datetime | None = None

    @property
    def overall(self) -> float:
        return overall_cover(self.cover, self.shares)

    def to_dict(self) -> dict[str, Any]:
        return {
            "cover": dict(self.cover),
            "shares": dict(self.shares),
            "shares_on": self.shares_on,
            "episode": None if self.episode is None else self.episode.to_dict(),
            "log": [episode.to_dict() for episode in self.log],
            "clear_hours": self.clear_hours,
            "updated_at": None if self.updated_at is None else self.updated_at.isoformat(),
            "bootstrap_done": self.bootstrap_done,
            "cover_by_slot": {
                slot.isoformat(): value for slot, value in self.cover_by_slot.items()
            },
            "clear_at": None if self.clear_at is None else self.clear_at.isoformat(),
        }

    @classmethod
    def from_dict(cls, raw: Any) -> SnowCoverState:
        if not isinstance(raw, Mapping):
            return cls()
        shares = _float_map(raw.get("shares")) or {TOTAL: 1.0}
        cover = _float_map(raw.get("cover"))
        cover_by_slot: dict[datetime, float] = {}
        for key, value in read_mapping(raw.get("cover_by_slot")).items():
            slot = _parse_datetime(key)
            number = read_float(value)
            if slot is not None and number is not None:
                cover_by_slot[slot] = number
        return cls(
            cover={key: cover.get(key, 0.0) for key in shares},
            shares=shares,
            shares_on=raw.get("shares_on") if isinstance(raw.get("shares_on"), str) else None,
            episode=SnowEpisode.from_dict(raw.get("episode")),
            log=[
                episode
                for episode in map(SnowEpisode.from_dict, raw.get("log") or [])
                if episode is not None and episode.end is not None
            ],
            clear_hours=read_float(raw.get("clear_hours")) or 0.0,
            updated_at=_parse_datetime(raw.get("updated_at")),
            bootstrap_done=raw.get("bootstrap_done") is True,
            cover_by_slot=cover_by_slot,
            clear_at=_parse_datetime(raw.get("clear_at")),
        )


@dataclass(frozen=True)
class WeatherHour:
    """One hour of the weather entity's hourly forecast, in °C and mm."""

    start: datetime
    precipitation_mm: float
    temperature_c: float | None
    condition: str | None


@dataclass(frozen=True)
class SlotReading:
    """One elapsed slot: the forecast before snow and what each string made, Wh."""

    expected_wh: float
    actual_wh: Mapping[str, float]


def overall_cover(cover: Mapping[str, float], shares: Mapping[str, float]) -> float:
    """``Σ share_i × c_i``: the share of the array's production snow takes."""
    return _clamp(sum(share * cover.get(key, 0.0) for key, share in shares.items()))


def hour_at(hours: Sequence[WeatherHour], instant: datetime) -> WeatherHour | None:
    """The forecast hour holding ``instant``; past either end, the nearest one.

    Before the first hour its values stand in for now. Past the last one only
    its temperature holds: no snow is forecast beyond the forecast.
    """
    if not hours:
        return None
    if instant < hours[0].start:
        return hours[0]
    for hour in hours:
        if hour.start <= instant < hour.start + timedelta(hours=1):
            return hour
    last = hours[-1]
    return WeatherHour(
        start=last.start,
        precipitation_mm=0.0,
        temperature_c=last.temperature_c,
        condition=None,
    )


def snowfall_mm(hour: WeatherHour | None, hours: float, cfg: SnowCoverConfig) -> float:
    """The snow that falls in ``hours`` of ``hour``, mm of water.

    Precipitation is snow when the condition says so or the temperature is at
    or below the snow temperature.
    """
    if hour is None or hours <= 0 or hour.precipitation_mm <= 0:
        return 0.0
    is_snow = hour.condition in SNOW_CONDITIONS or (
        hour.temperature_c is not None and hour.temperature_c <= cfg.snow_temperature_c
    )
    return hour.precipitation_mm * hours if is_snow else 0.0


def step_cover(
    cover: float,
    *,
    snowfall: float,
    temperature_c: float | None,
    sun: float,
    hours: float,
    cfg: SnowCoverConfig,
) -> float:
    """One string's cover after ``hours`` of snowfall, melt and sun.

    ``c = min(1, c + snowfall / full_cover)``, then
    ``c -= melt × max(T, 0) × h + clearing × sun × h``.
    """
    covered = min(1.0, cover + snowfall / cfg.full_cover_snowfall_mm)
    warmth = max(temperature_c or 0.0, 0.0)
    cleared = (
        cfg.melt_per_degree_hour * warmth + cfg.clearing_per_sun_hour * sun
    ) * hours
    return _clamp(covered - cleared)


def observe(
    cover: Mapping[str, float],
    shares: Mapping[str, float],
    reading: SlotReading,
) -> dict[str, float] | None:
    """The cover after one slot's observation, or ``None`` when it says nothing.

    ``r_i = actual_i / (share_i × expected)``. With two strings or more, one
    with ``r ≥ 0.5`` the model holds below 0.2 is the reference:
    ``c_j = 1 − r_j / r_best``, which clouds cannot fake, since they dim every
    string alike. Without one the observation is a band: a cloud takes its
    share too, so ``1 − r_i`` is a ceiling on each string's cover, and the gap
    to the best string a floor, ``1 − (1 − c_best) × r_j / r_best``, with the
    best string's cover clamped to its ceiling first. Each string's cover is
    clamped into its band; should the floor pass the ceiling (a forecast that
    came in too low), the floor wins. A lone string gets its ceiling only.
    Blended into the model with weight ``min(1, expected / 1000 W)``.
    """
    ratios = _ratios(shares, reading)
    if not ratios:
        return None
    best = max(ratios, key=ratios.__getitem__)
    best_ratio = ratios[best]
    if _has_reference(cover, ratios):
        observed = {key: _clamp(1 - ratio / best_ratio) for key, ratio in ratios.items()}
    else:
        best_cover = min(cover.get(best, 0.0), _clamp(1 - best_ratio))
        observed = {}
        for key, ratio in ratios.items():
            floor = 1 - (1 - best_cover) * ratio / best_ratio if best_ratio > 0 else 0.0
            ceiling = _clamp(1 - ratio)
            observed[key] = _clamp(max(floor, min(cover.get(key, 0.0), ceiling)))
    weight = min(1.0, reading.expected_wh * SLOTS_PER_HOUR / OBSERVE_FULL_WEIGHT_W)
    return {
        key: value + weight * (observed[key] - value) if key in observed else value
        for key, value in cover.items()
    }


def _ratios(shares: Mapping[str, float], reading: SlotReading) -> dict[str, float]:
    """Each string's ``r_i = actual_i / (share_i × expected)``; none in a dim slot."""
    if reading.expected_wh * SLOTS_PER_HOUR < OBSERVE_MIN_EXPECTED_W:
        return {}
    return {
        key: reading.actual_wh[key] / (share * reading.expected_wh)
        for key, share in shares.items()
        if share > 0 and key in reading.actual_wh
    }


def _has_reference(cover: Mapping[str, float], ratios: Mapping[str, float]) -> bool:
    """Whether the best of two strings or more is clear enough to be the reference."""
    best = max(ratios, key=ratios.__getitem__)
    return (
        len(ratios) >= 2
        and ratios[best] >= REFERENCE_MIN_RATIO
        and cover.get(best, 0.0) < REFERENCE_MAX_COVER
    )


def open_episode(state: SnowCoverState, start: datetime, source: str) -> None:
    """Open an episode unless one is open: a later snowfall extends it."""
    if state.episode is None:
        state.episode = SnowEpisode(start=start, source=source)
        state.clear_hours = 0.0


def close_episode(state: SnowCoverState, end: datetime) -> None:
    """Close the open episode into the log and clear every string."""
    if state.episode is not None:
        state.episode.end = end
        state.log.append(state.episode)
        state.episode = None
    state.cover = {key: 0.0 for key in state.shares}
    state.clear_hours = 0.0


def advance(
    state: SnowCoverState,
    *,
    now: datetime,
    weather: WeatherHour | None,
    sun: float,
    readings: Sequence[SlotReading],
    elapsed_slots: int,
    cfg: SnowCoverConfig,
    window_days: int,
) -> None:
    """Step ``state`` from its last update to ``now``: snowfall, clearing,
    observation, clear rule, in that order.

    ``weather`` is the current forecast hour, ``sun`` the raw forecast power
    over the elapsed time as a share of the rated power, ``readings`` the
    elapsed slots, of the ``elapsed_slots`` in the step. While an episode is
    open, a dark slot (no string makes half its forecast) clears nothing by
    sun: the forecast sun may be behind a cloud, and the observation's ceiling
    clears what the panels show clear. Its share of the elapsed slots is taken
    off the sun; melt stays.
    """
    hours = 0.0
    if state.updated_at is not None:
        hours = min(
            max((now - state.updated_at).total_seconds() / 3600, 0.0), MAX_STEP_HOURS
        )
    snow = snowfall_mm(weather, hours, cfg)
    if snow > 0:
        open_episode(state, now - timedelta(hours=hours), "weather")
    temperature = None if weather is None else weather.temperature_c
    if state.episode is not None and readings:
        dark = sum(
            1
            for reading in readings
            if (ratios := _ratios(state.shares, reading))
            and max(ratios.values()) < REFERENCE_MIN_RATIO
        )
        sun *= 1 - dark / elapsed_slots
    state.cover = {
        key: step_cover(
            value, snowfall=snow, temperature_c=temperature, sun=sun, hours=hours, cfg=cfg
        )
        for key, value in state.cover.items()
    }

    if state.episode is not None:
        observed_slots = 0
        for reading in readings:
            observed = observe(state.cover, state.shares, reading)
            if observed is None:
                continue
            state.cover = observed
            observed_slots += 1
            if not all(value < CLEAR_COVER for value in state.cover.values()):
                state.clear_hours = 0.0
            elif snow == 0:
                state.clear_hours += 1 / SLOTS_PER_HOUR
        all_clear = all(value < CLEAR_COVER for value in state.cover.values())
        # The model alone clears only overnight: by day an update that read
        # nothing (a refresh inside the slot, a dim slot) waits for the panels.
        # While snow falls nothing clears: light snow builds the cover up in
        # steps each below the clear line.
        if snow == 0 and (
            state.clear_hours >= CLEAR_OBSERVED_HOURS
            or (observed_slots == 0 and all_clear and sun == 0)
        ):
            close_episode(state, now)

    # Never backwards: a manual override sets it ahead to the next slot start.
    state.updated_at = now if state.updated_at is None else max(now, state.updated_at)
    prune_log(state, now, window_days)


def rebase_shares(state: SnowCoverState, shares: Mapping[str, float]) -> None:
    """Adopt new baseline shares; a change of strings starts each at the overall cover."""
    if set(shares) != set(state.shares):
        overall = state.overall
        state.cover = {key: overall for key in shares}
    state.shares = dict(shares)


def prune_log(state: SnowCoverState, now: datetime, window_days: int) -> None:
    cutoff = now - timedelta(days=window_days)
    state.log = [episode for episode in state.log if episode.end and episode.end >= cutoff]


def predict(
    state: SnowCoverState,
    *,
    hours: Sequence[WeatherHour],
    sun_by_slot: Mapping[datetime, float],
    start: datetime,
    end: datetime,
    cfg: SnowCoverConfig,
) -> tuple[dict[datetime, float], datetime | None]:
    """The overall cover per slot from the slot holding ``start`` to ``end``.

    Snowfall and clearing run forward over the hourly weather forecast, forecast
    snowfall included. Once the overall cover drops below 10 % the strings are
    taken as clear, as the clear rule would, unless snow is falling. Returns the slots with cover and
    the first clear slot while an episode is open (the expected clear time).
    """
    cover = dict(state.cover)
    by_slot: dict[datetime, float] = {}
    clear_at: datetime | None = None
    slot = floor_to_slot(start)
    hours_per_slot = SLOT.total_seconds() / 3600
    while slot < end:
        weather = hour_at(hours, slot)
        snow = snowfall_mm(weather, hours_per_slot, cfg)
        overall = overall_cover(cover, state.shares)
        if overall >= CLEAR_COVER:
            by_slot[slot] = overall
        elif snow == 0:
            # While snow falls the strings are not cleared: light snow builds
            # the cover up in steps each below the clear line.
            if clear_at is None and state.episode is not None:
                clear_at = slot
            cover = {key: 0.0 for key in cover}
        cover = {
            key: step_cover(
                value,
                snowfall=snow,
                temperature_c=None if weather is None else weather.temperature_c,
                sun=sun_by_slot.get(slot, 0.0),
                hours=hours_per_slot,
                cfg=cfg,
            )
            for key, value in cover.items()
        }
        slot = dt_util.as_local(dt_util.as_utc(slot) + SLOT)
    return by_slot, clear_at


def baseline_shares(
    hourly_w: Mapping[str, Mapping[datetime, float]],
    snow_spans: Sequence[tuple[datetime, datetime]],
) -> dict[str, float]:
    """Each string's share of the array, or ``{TOTAL: 1}`` when it cannot be per string.

    ``hourly_w`` is each string's mean power per hour. The share is the median
    of ``p_i / total`` over the hours outside any snow span with the strings
    making at least 400 W together. The same hours give a median per hour of
    the day, and each string's deviation
    ``D = Σ_h E_h × |median_h − share| / Σ_h E_h``, with ``E_h`` the array's
    summed power over that hour of the day's samples, so a few thin hours
    weigh little. A string with ``D`` above 0.02 means the strings face
    different ways, and the model runs on the total. Fewer than
    two strings, or no usable hour, run on the total too. A string that
    reports no power is dropped first, so one left runs on the total.
    """
    keys = sorted(hourly_w)
    if len(keys) < 2:
        return {TOTAL: 1.0}
    hours = set.intersection(*(set(hourly_w[key]) for key in keys))
    samples: dict[str, list[float]] = {key: [] for key in keys}
    by_hour: dict[int, dict[str, list[float]]] = {}
    energy_by_hour: dict[int, float] = {}
    for hour in sorted(hours):
        if any(start <= hour < end for start, end in snow_spans):
            continue
        powers = {key: max(hourly_w[key][hour], 0.0) for key in keys}
        total = sum(powers.values())
        if total < BASELINE_MIN_TOTAL_W:
            continue
        hour_of_day = dt_util.as_local(hour).hour
        for key, power in powers.items():
            samples[key].append(power / total)
            by_hour.setdefault(hour_of_day, {k: [] for k in keys})[key].append(power / total)
        energy_by_hour[hour_of_day] = energy_by_hour.get(hour_of_day, 0.0) + total
    if not samples[keys[0]]:
        return {TOTAL: 1.0}
    shares = {key: statistics.median(values) for key, values in samples.items()}
    energy = sum(energy_by_hour.values())
    for key in keys:
        deviation = sum(
            energy_by_hour[hour] * abs(statistics.median(per_key[key]) - shares[key])
            for hour, per_key in by_hour.items()
        )
        if deviation / energy > ORIENTATION_MAX_DEVIATION:
            return {TOTAL: 1.0}
    shares = {key: share for key, share in shares.items() if share > 0.0}
    if len(shares) < 2:
        return {TOTAL: 1.0}
    total_share = sum(shares.values())
    return {key: share / total_share for key, share in shares.items()}


def latest_snowy_run_start(
    conditions: Iterable[tuple[datetime, str]],
) -> datetime | None:
    """When the latest run of ``snowy``/``snowy-rainy`` states began, or ``None``."""
    start: datetime | None = None
    latest: datetime | None = None
    for instant, condition in sorted(conditions, key=lambda pair: pair[0]):
        if condition in SNOW_CONDITIONS:
            if start is None:
                start = instant
            latest = start
        else:
            start = None
    return latest


def collapse_days(
    forecast_wh_by_date: Mapping[str, Mapping[str, float]],
    actual_wh_by_date: Mapping[str, Mapping[str, float]],
    hourly_days: Collection[str] = (),
) -> list[date]:
    """The days production collapsed: snow, by the bootstrap's strict rule.

    Both maps are ``{date: {"HH:MM": Wh}}``, at fifteen-minute grain, or at
    hour grain on ``hourly_days`` (either side keyed ``HH:00`` with the whole
    hour), and are folded to hours. A day counts when at least 3 hours had a
    raw forecast of 1 kWh or more and produced under 12 % of it. Off the hour
    grain the forecast is summed over the slots that have an actual only, so a
    missing reading is no evidence rather than zero production. No
    temperature is needed: weather temperatures are not kept long enough.
    """
    flagged: list[date] = []
    for day, forecast in sorted(forecast_wh_by_date.items()):
        actual = actual_wh_by_date.get(day)
        if not actual:
            continue
        if day not in hourly_days:
            forecast = {key: wh for key, wh in forecast.items() if key in actual}
        forecast_hours = _fold_to_hours(forecast)
        actual_hours = _fold_to_hours(actual)
        collapsed = sum(
            1
            for hour, forecast_wh in forecast_hours.items()
            if forecast_wh >= COLLAPSE_MIN_FORECAST_WH
            and hour in actual_hours
            and actual_hours[hour] < COLLAPSE_MAX_RATIO * forecast_wh
        )
        if collapsed >= COLLAPSE_MIN_HOURS:
            flagged.append(date.fromisoformat(day))
    return flagged


def episodes_from_days(days: Sequence[date]) -> list[SnowEpisode]:
    """Runs of consecutive days as closed episodes, each from local midnight to midnight."""
    episodes: list[SnowEpisode] = []
    for day in sorted(days):
        start = dt_util.start_of_local_day(day)
        end = dt_util.start_of_local_day(day + timedelta(days=1))
        if episodes and episodes[-1].end == start:
            episodes[-1].end = end
        else:
            episodes.append(SnowEpisode(start=start, source="bootstrap", end=end))
    return episodes


def _fold_to_hours(slots: Mapping[str, float]) -> dict[int, float]:
    hours: dict[int, float] = {}
    for key, value in slots.items():
        try:
            hour = int(key.split(":", 1)[0])
        except (AttributeError, ValueError):
            continue
        hours[hour] = hours.get(hour, 0.0) + float(value)
    return hours


def _float_map(raw: Any) -> dict[str, float]:
    return {
        key: number
        for key, value in read_mapping(raw).items()
        if isinstance(key, str) and (number := read_float(value)) is not None
    }


def _parse_datetime(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        return datetime.fromisoformat(raw)
    except ValueError:
        return None


def _clamp(value: float) -> float:
    return min(max(value, 0.0), 1.0)
