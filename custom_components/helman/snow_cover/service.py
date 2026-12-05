"""The snow cover service: weather in, cover out, on every forecast refresh (#796).

:meth:`SnowCoverService.async_update` runs before each forecast snapshot is
built. It reads the weather entity's hourly forecast once, steps the persisted
state with :func:`.model.advance` and predicts the cover per slot over the
forecast horizon, which the bias service then applies before the live day
ratio. The state is persisted in :class:`~..storage.SnowCoverStore`: the
recorder keeps no precipitation history to rebuild it from.
"""

from __future__ import annotations

import asyncio
import logging
import statistics
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timedelta
from typing import Any

from homeassistant.const import UnitOfLength, UnitOfTemperature
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util
from homeassistant.util.unit_conversion import DistanceConverter, TemperatureConverter

from ..config_path import get as config_value
from ..config_read import parse_timestamp, read_float
from ..const import SNOW_COVER_CLEAR_BUTTON_ENTITY_ID, SNOW_COVER_SET_BUTTON_ENTITY_ID
from ..entity import registered_entity_id
from ..node_details.day_stats import (
    async_day_stats,
    in_watts,
    node_config,
    node_entity,
    node_power,
)
from ..node_details.solar import STRINGS, _positive
from ..power_reading import power_unit_factor
from ..recorder_statistics_span import query_hourly_statistics
from ..slot_grid import SLOT, SLOTS_PER_HOUR, floor_to_slot
from ..slot_grid import advance as advance_slot
from ..solar_bias_correction.models import BiasConfig
from ..vendors import INVERTER_TELEMETRY_KEY, DeviceTelemetry
from .bootstrap import async_bootstrap
from .model import (
    BASELINE_DAYS,
    TOTAL,
    SlotReading,
    SnowCoverConfig,
    SnowCoverState,
    WeatherHour,
    advance,
    baseline_shares,
    close_episode,
    hour_at,
    open_episode,
    predict,
    rebase_shares,
)

_LOGGER = logging.getLogger(__name__)

#: A saved state older than this no longer tracks the panels: snow cover was
#: switched off, or Home Assistant was down, for longer than a restart takes.
#: The cover is unknown then, and an unknown cover reads as clear, not as snow.
STALE_STATE = timedelta(days=1)

#: How long a forecast refresh waits on the weather entity's hourly forecast.
WEATHER_TIMEOUT_SECONDS = 10.0


class SnowCoverService:
    def __init__(
        self,
        hass: HomeAssistant,
        store: Any,
        cfg: SnowCoverConfig,
        bias_cfg: BiasConfig,
        *,
        read_config: Callable[[], Mapping[str, Any]],
        read_telemetry: Callable[[], Mapping[str, DeviceTelemetry]],
    ) -> None:
        self._hass = hass
        self._store = store
        self._cfg = cfg
        self._bias_cfg = bias_cfg
        self._read_config = read_config
        self._read_telemetry = read_telemetry
        self._state = SnowCoverState()
        self._weather_failed = False

    async def async_setup(self) -> None:
        await self._store.async_load()
        self._state = SnowCoverState.from_dict(self._store.data)
        updated_at = self._state.updated_at
        if updated_at is not None and dt_util.now() - updated_at > STALE_STATE:
            # The untracked gap is never counted as snow: an open episode ends
            # where tracking stopped, and every string starts clear.
            close_episode(self._state, updated_at)

    @property
    def state(self) -> SnowCoverState:
        return self._state

    @property
    def cover_by_slot(self) -> dict[datetime, float]:
        return self._state.cover_by_slot

    def training_spans(self, now: datetime) -> list[tuple[datetime, datetime]]:
        """Every logged episode, and the open one up to ``now``, as (start, end)."""
        spans = [(episode.start, episode.end) for episode in self._state.log if episode.end]
        if self._state.episode is not None:
            spans.append((self._state.episode.start, now))
        return spans

    async def async_update(
        self,
        now: datetime,
        *,
        raw_points: Sequence[Mapping[str, Any]],
        expected_points: Sequence[Mapping[str, Any]],
        actual_history: Sequence[Mapping[str, Any]],
    ) -> None:
        """Step the cover to ``now`` and predict it over the forecast horizon.

        ``raw_points`` are the raw canonical forecast, which gives the sun;
        ``expected_points`` the same corrected by the bias profile, which the
        observation measures production against; ``actual_history`` today's
        measured production per slot, which the whole array reads only
        without a solar power sensor or string power sensors.
        """
        state = self._state
        if not state.bootstrap_done:
            # One-off: a failure is not retried, the cover runs on from here.
            try:
                await async_bootstrap(self._hass, state, self._cfg, self._bias_cfg, now)
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning("Snow cover: the bootstrap failed (%r)", err)
            state.bootstrap_done = True
        strings = self._string_entities()
        today = dt_util.as_local(now).date()
        if state.shares_on != today.isoformat():
            rebase_shares(state, await self._async_baseline_shares(strings, now))
            state.shares_on = today.isoformat()
        hours = await self._async_weather_hours()
        raw = _slot_values(raw_points)
        expected = _slot_values(expected_points)
        rated_w = self._rated_power_w()

        def sun(slot: datetime) -> float:
            if rated_w is None:
                return 0.0
            return min(1.0, raw.get(slot, 0.0) * SLOTS_PER_HOUR / rated_w)

        current = floor_to_slot(now)
        elapsed: list[datetime] = []
        if state.updated_at is not None:
            # At most the last hour, as the model steps at most an hour.
            slot = max(
                floor_to_slot(state.updated_at),
                advance_slot(current, slot_count=-SLOTS_PER_HOUR),
            )
            while slot < current:
                elapsed.append(slot)
                slot = advance_slot(slot)
        readings = (
            await self._async_readings(elapsed, expected, actual_history, strings, now)
            if state.episode is not None and elapsed
            else []
        )
        advance(
            state,
            now=now,
            weather=hour_at(hours, now),
            sun=statistics.fmean(sun(slot) for slot in elapsed) if elapsed else sun(current),
            readings=readings,
            elapsed_slots=len(elapsed),
            cfg=self._cfg,
            window_days=self._bias_cfg.max_training_window_days,
        )
        end = max(raw, default=current) + SLOT
        predicted, state.clear_at = predict(
            state,
            hours=hours,
            sun_by_slot={slot: sun(slot) for slot in raw},
            start=now,
            end=end,
            cfg=self._cfg,
        )
        # Today's elapsed slots keep the cover they ran under: the live day
        # ratio measures today against it.
        state.cover_by_slot = {
            **{
                slot: value
                for slot, value in state.cover_by_slot.items()
                if slot < current and dt_util.as_local(slot).date() == today
            },
            **predicted,
        }
        await self._async_save()

    async def async_set(self, now: datetime) -> None:
        """Snow on panels: every string covered, as a snowfall would."""
        state = self._state
        state.cover = {key: 1.0 for key in state.shares}
        open_episode(state, now, "manual")
        # Observe only slots that start at or after the press: production from
        # before it was made without the snow and would undo the override.
        slot = floor_to_slot(now)
        state.updated_at = slot if slot == now else advance_slot(slot)
        await self._async_save()

    async def async_clear(self, now: datetime) -> None:
        """Panels are clear: the automatic clear, which logs the episode."""
        close_episode(self._state, now)
        # Only snowfall after the press may accumulate again.
        self._state.updated_at = now
        await self._async_save()

    @property
    def overall_percent(self) -> float:
        return round(self._state.overall * 100, 1)

    @property
    def attributes(self) -> dict[str, Any]:
        state = self._state
        episode = state.episode
        return {
            "strings": {key: round(value * 100, 1) for key, value in state.cover.items()},
            "episode_start": None if episode is None else episode.start.isoformat(),
            "source": None if episode is None else episode.source,
            "expected_clear": None if state.clear_at is None else state.clear_at.isoformat(),
        }

    @property
    def payload(self) -> dict[str, Any]:
        """The ``snowCover`` block of the solar forecast's ``biasCorrection`` (#798).

        The sensor's figures, and the two buttons the solar dialog presses.
        """
        attributes = self.attributes
        return {
            "coverPct": self.overall_percent,
            "strings": attributes["strings"],
            "source": attributes["source"],
            "episodeStart": attributes["episode_start"],
            "expectedClear": attributes["expected_clear"],
            "setButtonEntityId": registered_entity_id(
                self._hass, "button", "solar_snow_set", SNOW_COVER_SET_BUTTON_ENTITY_ID
            ),
            "clearButtonEntityId": registered_entity_id(
                self._hass,
                "button",
                "solar_snow_clear",
                SNOW_COVER_CLEAR_BUTTON_ENTITY_ID,
            ),
        }

    async def _async_save(self) -> None:
        await self._store.async_save(self._state.to_dict())

    def _string_entities(self) -> dict[str, str]:
        """Each string's power sensor the inverter's hardware profile maps, by number."""
        telemetry = self._read_telemetry().get(INVERTER_TELEMETRY_KEY)
        if telemetry is None:
            return {}
        return {
            str(string): entity_id
            for string in STRINGS
            if (entity_id := telemetry.entities.get(f"pv_power_{string}"))
        }

    def _rated_power_w(self) -> float | None:
        """The inverter's rated power, else the solar node's configured maximum, W."""
        telemetry = self._read_telemetry().get(INVERTER_TELEMETRY_KEY)
        entity_id = None if telemetry is None else telemetry.entities.get("rated_power")
        state = None if entity_id is None else self._hass.states.get(entity_id)
        if state is not None:
            value = read_float(state.state)
            factor = power_unit_factor(state.attributes.get("unit_of_measurement"))
            if value is not None and factor is not None and value > 0:
                return value * factor
        return _positive(config_value(self._read_config(), "energy_nodes.solar.max_power"))

    async def _async_baseline_shares(
        self, strings: Mapping[str, str], now: datetime
    ) -> dict[str, float]:
        """The strings' shares from the last 14 days of hourly statistics."""
        if len(strings) < 2:
            return {TOTAL: 1.0}
        end = dt_util.as_local(now).replace(minute=0, second=0, microsecond=0)
        stats = await query_hourly_statistics(
            self._hass,
            list(strings.values()),
            local_start=end - timedelta(days=BASELINE_DAYS),
            local_end=end,
        )
        hourly: dict[str, dict[datetime, float]] = {}
        for key, entity_id in strings.items():
            live = self._hass.states.get(entity_id)
            factor = power_unit_factor(
                None if live is None else live.attributes.get("unit_of_measurement")
            )
            if factor is None:
                return {TOTAL: 1.0}
            hourly[key] = {
                hour: mean * factor
                for hour, row in stats.rows_for(entity_id).items()
                if (mean := read_float(row.get("mean"))) is not None
            }
        return baseline_shares(hourly, self.training_spans(now))

    async def _async_weather_hours(self) -> list[WeatherHour]:
        """The weather entity's hourly forecast in °C and mm, or nothing."""
        entity_id = self._cfg.weather_entity_id
        try:
            # Bounded: a hung weather integration must not stall the rebuild.
            async with asyncio.timeout(WEATHER_TIMEOUT_SECONDS):
                response = await self._hass.services.async_call(
                    "weather",
                    "get_forecasts",
                    {"entity_id": entity_id, "type": "hourly"},
                    blocking=True,
                    return_response=True,
                )
            entries = (response or {})[entity_id]["forecast"]
        except Exception as err:  # noqa: BLE001
            if not self._weather_failed:
                _LOGGER.warning(
                    "Snow cover: no hourly forecast from %s (%r)", entity_id, err
                )
            self._weather_failed = True
            return []
        self._weather_failed = False
        live = self._hass.states.get(entity_id)
        attributes = {} if live is None else live.attributes
        temperature_unit = attributes.get("temperature_unit") or UnitOfTemperature.CELSIUS
        precipitation_unit = attributes.get("precipitation_unit") or UnitOfLength.MILLIMETERS
        hours: list[WeatherHour] = []
        for entry in entries or []:
            start = parse_timestamp(entry.get("datetime"))
            if start is None:
                continue
            temperature = read_float(entry.get("temperature"))
            precipitation = read_float(entry.get("precipitation")) or 0.0
            hours.append(
                WeatherHour(
                    start=dt_util.as_local(start),
                    precipitation_mm=DistanceConverter.convert(
                        precipitation, precipitation_unit, UnitOfLength.MILLIMETERS
                    ),
                    temperature_c=None
                    if temperature is None
                    else TemperatureConverter.convert(
                        temperature, temperature_unit, UnitOfTemperature.CELSIUS
                    ),
                    condition=entry.get("condition"),
                )
            )
        return sorted(hours, key=lambda hour: dt_util.as_utc(hour.start))

    async def _async_readings(
        self,
        elapsed: Sequence[datetime],
        expected: Mapping[datetime, float],
        actual_history: Sequence[Mapping[str, Any]],
        strings: Mapping[str, str],
        now: datetime,
    ) -> list[SlotReading]:
        """What each string made in the elapsed slots, beside the forecast before snow.

        Power is read in five-minute means: the per-string model reads each
        string's power sensor; the whole array reads the solar power sensor,
        else the strings' sum, else today's measured production, whose 100 Wh
        steps are too coarse for a slot.
        """

        async def strings_wh() -> dict[str, dict[datetime, float]]:
            days = await async_day_stats(
                self._hass, strings.values(), start=elapsed[0], end=now, now=now
            )
            return {
                key: _slot_energy_wh(day)
                for key, entity_id in strings.items()
                if (day := in_watts(days.get(entity_id) or {})) is not None
            }

        if set(self._state.shares) != {TOTAL}:
            actual_by_string = await strings_wh()
        else:
            # Each source in turn: one that yields no slot falls through.
            total: dict[datetime, float] = {}
            solar = node_config(self._read_config(), "solar")
            if power_id := node_entity(solar, "power"):
                days = await async_day_stats(
                    self._hass, [power_id], start=elapsed[0], end=now, now=now
                )
                day = node_power(days, solar, "solar")["power"]
                total = {} if day is None else _slot_energy_wh(day)
            if not total and strings:
                # A slot counts only when every string has it.
                by_string = await strings_wh()
                parts = [by_string.get(key, {}) for key in strings]
                total = {
                    slot: sum(part[slot] for part in parts)
                    for slot in elapsed
                    if all(slot in part for part in parts)
                }
            if not total:
                total = _slot_values(actual_history)
            actual_by_string = {TOTAL: total}
        return [
            SlotReading(
                expected_wh=expected[slot],
                actual_wh={
                    key: by_slot[slot]
                    for key, by_slot in actual_by_string.items()
                    if slot in by_slot
                },
            )
            for slot in elapsed
            if slot in expected
        ]


def _slot_values(points: Sequence[Mapping[str, Any]]) -> dict[datetime, float]:
    """``{slot start: value}`` from timestamped points."""
    values: dict[datetime, float] = {}
    for point in points:
        ts = parse_timestamp(point.get("timestamp"))
        value = read_float(point.get("value"))
        if ts is not None and value is not None:
            values[floor_to_slot(ts)] = value
    return values


def _slot_energy_wh(day: Mapping[str, Any]) -> dict[datetime, float]:
    """A day of five-minute power means folded into energy per slot, Wh.

    Each slot's power is the mean over the time it is known, so a bucket the
    statistics have not compiled yet is skipped rather than read as zero.
    """
    sums: dict[datetime, list[float]] = {}
    for point in day.get("points", []):
        start = parse_timestamp(point.get("start"))
        coverage = read_float(point.get("coverage")) or 0.0
        if start is None or coverage <= 0:
            continue
        bucket = sums.setdefault(floor_to_slot(start), [0.0, 0.0])
        bucket[0] += max(point["mean"], 0.0) * coverage
        bucket[1] += coverage
    return {
        slot: weighted / known / SLOTS_PER_HOUR
        for slot, (weighted, known) in sums.items()
    }
