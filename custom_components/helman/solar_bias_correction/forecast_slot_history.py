"""Read the per-slot solar forecast back out of Helman's own forecast sensor.

``sensor.helman_solar_forecast_current`` publishes the raw forecast for the
slot in progress, in Wh, on the slot-aligned refresh beat. Its recorder history
is therefore a stair-step of what the provider said about each slot *while that
slot had not yet begun* — the measurement the bias trainer is fitted to. This
module turns that history back into ``HH:MM -> Wh`` maps, which is a regrouping
by day and slot rather than a conversion: the entity already carries the slot's
own energy.

Three things about the read are easy to get wrong, and each produces
plausible numbers rather than an error. This module is where they were worked
out and is still where they are explained, but they are no longer *implemented*
here: :func:`~.forecast_slot_sampling.resolve_forecast_slot_values` is the one
implementation, shared with the house and battery current-slot readers, because
a drift between two copies of this rule would shift a curve by one slot and
still look entirely believable — which is how the original bug survived a green
suite.

* **Prefer the slot's own write to a sampled instant.** The refresh fires at
  ``:00/:15/:30/:45`` but publishes at the *end* of a long rebuild, so how
  late the row lands is not knowable in advance. Taking the first numeric row
  inside the slot tolerates a slow write of up to a full slot, and still
  prefers the boundary write over the provider's mid-slot republications,
  which land later in the same slot and carry the revision this whole
  measurement exists to avoid.
* **Hold the last value forward when a slot has no row.** Home Assistant
  records a row only when the state actually changes — measured on this
  instance, a flat overnight stretch is one row for twelve slots. Treating a
  slot with no row of its own as missing would blank most of the night and
  every overcast hour.
* **Stop holding at an ``unavailable``.** Home Assistant writes one when the
  integration stops or the entity drops out, and carrying the last numeric
  value across that gap would mint forecast data for slots nothing was ever
  believed about — which the trainer would then fit to, and which would draw
  a false curve for the inspector. A non-numeric row ends the hold; the next
  numeric one starts it again. This is not this module's own trade: all three
  readers of a Helman forecast sensor's history follow it, and
  :func:`~.forecast_slot_sampling.resolve_forecast_slot_values` is where the
  rule now lives.

  A crash hard enough to leave no ``unavailable`` behind defeats this, because
  from the state history alone that gap is indistinguishable from a flat night.
  The residue is bounded by the day gates in the trainer rather than by
  anything here.

One recorder read serves a whole window. The trainer asks for thirty days at
once rather than thirty times for one.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from functools import partial
from typing import Any
from zoneinfo import ZoneInfo

from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from ..recorder_states import numeric_timeline, read_states
from ..slot_grid import SLOT_MINUTES, SLOTS_PER_HOUR, day_slots
from .forecast_slot_sampling import resolve_forecast_slot_values

try:
    from ..recorder_statistics_span import (
        query_hourly_statistics,
        query_oldest_state_date,
    )
except Exception:  # pragma: no cover - Home Assistant API compatibility
    query_hourly_statistics = None  # type: ignore[assignment]
    query_oldest_state_date = None  # type: ignore[assignment]

#: The entity this module reads. Helman publishes it; see
#: ``HelmanSolarForecastCurrentSensor``.
SOLAR_FORECAST_CURRENT_ENTITY = "sensor.helman_solar_forecast_current"

#: Every correction layer's current-slot entity, by layer (#805). The raw one is
#: the trainer's archive; the other three are recorded for display only, and the
#: inspector reads them back for past days through the same slot rules.
SOLAR_FORECAST_LAYER_ENTITIES: dict[str, str] = {
    "raw": SOLAR_FORECAST_CURRENT_ENTITY,
    "profiled": "sensor.helman_solar_forecast_current_profiled",
    "snow_aware": "sensor.helman_solar_forecast_current_snow_aware",
    "final": "sensor.helman_solar_forecast_current_corrected",
}

#: What the statistics tail's ``mean`` is multiplied by to reach one slot's Wh.
#:
#: The rows come back from ``statistics_during_period`` converted to the unit
#: class's display unit, and :data:`~..recorder_statistics_span.STATISTICS_UNITS`
#: asks for kWh; the sensor records Wh. Both halves of that -- the ask and the
#: metadata's ``unit_class: "energy"`` -- have to hold for the factor to be
#: right, which is why ``test_solar_forecast_statistics_tail`` pins it against
#: what ``solar_forecast_backfill`` actually writes rather than asserting it
#: here.
_KWH_TO_WH = 1000.0


async def load_forecast_slots_for_window(
    hass: HomeAssistant,
    *,
    first_date: date,
    last_date: date,
) -> dict[str, dict[str, float]]:
    """``{"YYYY-MM-DD": {"HH:MM": wh}}`` for every day in the inclusive range.

    A day the sensor was not publishing on simply does not appear, which the
    trainer already treats as "no sample for this day".
    """
    slots_by_entity = await _load_slots_by_entity(
        hass, [SOLAR_FORECAST_CURRENT_ENTITY], first_date=first_date, last_date=last_date
    )
    return slots_by_entity[SOLAR_FORECAST_CURRENT_ENTITY]


async def _load_slots_by_entity(
    hass: HomeAssistant,
    entity_ids: list[str],
    *,
    first_date: date,
    last_date: date,
    hold_until: datetime | None = None,
    strict: bool = False,
) -> dict[str, dict[str, dict[str, float]]]:
    """``{entity_id: {"YYYY-MM-DD": {"HH:MM": wh}}}``, from one recorder read.

    ``hold_until`` is :func:`resolve_forecast_slot_values`'s; ``strict`` is
    :func:`read_states`'s.
    """
    if last_date < first_date:
        return {entity_id: {} for entity_id in entity_ids}

    local_tz = ZoneInfo(str(hass.config.time_zone))
    window_start = datetime.combine(first_date, time.min, tzinfo=local_tz)
    window_end = datetime.combine(last_date, time.min, tzinfo=local_tz) + timedelta(days=1)

    timelines = await _load_timelines(
        hass, entity_ids, window_start, window_end, strict=strict
    )
    slot_starts = _slot_starts_for_window(first_date, last_date, local_tz=local_tz)
    slots_by_entity: dict[str, dict[str, dict[str, float]]] = {}
    for entity_id in entity_ids:
        days: dict[str, dict[str, float]] = {}
        slots_by_entity[entity_id] = days
        timeline = timelines.get(entity_id)
        if not timeline:
            continue
        # One call over the whole window rather than one per day: the helper's
        # cursor carries the standing value across midnight by itself, which is
        # the only thing that made this loop awkward to share in the first place.
        resolved = resolve_forecast_slot_values(
            timeline, slot_starts, slot_minutes=SLOT_MINUTES, hold_until=hold_until
        )
        for slot_start, value_wh in resolved.items():
            slots = days.setdefault(slot_start.date().isoformat(), {})
            slots[f"{slot_start.hour:02d}:{slot_start.minute:02d}"] = value_wh
    return slots_by_entity


def _slot_starts_for_window(
    first_date: date,
    last_date: date,
    *,
    local_tz: ZoneInfo,
) -> list[datetime]:
    """Every slot start in the inclusive range, as local wall-clock instants.

    Built per day from that day's local midnight rather than by stepping one
    cursor across the window, so a day always contributes its 96 wall-clock
    labels ``00:00``..``23:45`` -- the keys the callers index by. Stepping in
    absolute time instead would give a DST day 92 or 100 slots and shift every
    label after the transition.
    """
    starts: list[datetime] = []
    day = first_date
    while day <= last_date:
        starts.extend(day_slots(day, tzinfo=local_tz, wall_clock=True))
        day += timedelta(days=1)
    return starts


@dataclass(frozen=True)
class ForecastSlotWindow:
    """A window's recorded forecast, and which of its days are hour-grain.

    ``hourly_grain_dates`` is the honesty in the payload: for those days the
    four slots of an hour each carry a **quarter of the hour's forecast**, which
    is a weight rather than a measurement. Nothing here knows how the hour's
    energy was really distributed inside itself, and the readers must not read
    the quarters as if it did.
    """

    slots_by_date: dict[str, dict[str, float]]
    hourly_grain_dates: set[str] = field(default_factory=set)


async def load_spliced_forecast_slots_for_window(
    hass: HomeAssistant,
    *,
    first_date: date,
    last_date: date,
) -> ForecastSlotWindow:
    """The recorded forecast for a window deeper than ``purge_keep_days``.

    The sensor's raw states are what this module reads, and raw states are what
    the recorder purges -- eight days on the instance #173 was written from. A
    ninety-day training window would therefore find a forecast for eight of its
    days and, since a day with no forecast is no sample at all, train on eight.

    ``solar_forecast_backfill`` has been writing this same entity's hourly
    statistics since long before anything read them, precisely for this. So the
    tail comes from there: one wide statistics read for every day before the
    sensor's own states begin, and the existing per-slot state reader for every
    day after.

    **Where the two meet is probed, not assumed** --
    :func:`~..recorder_statistics_span.query_oldest_state_date`, the same probe
    the house window splices on, and the splice lands on the local midnight
    *after* the oldest state's date because states begin part-way through their
    first day.

    **The hour-to-slot conversion lives in one place.**
    :func:`forecast_slots_from_hourly_statistics` turns the tail's rows into the
    slot map, and both this window splice and the inspector's statistics day
    (``StatisticsDay.solar_forecast_layers_by_slot``) go through it -- one
    implementation of the ``mean x 4`` recovery, the :data:`_KWH_TO_WH` unit
    factor, and the four-equal-quarters weighting, because getting any of them
    wrong is a silent constant on every tail day. ``hourly_grain_dates`` names
    every day this splice drew that way.
    """
    if query_hourly_statistics is None or query_oldest_state_date is None:
        return ForecastSlotWindow(
            slots_by_date=await load_forecast_slots_for_window(
                hass, first_date=first_date, last_date=last_date
            )
        )
    if last_date < first_date:
        return ForecastSlotWindow(slots_by_date={})

    local_tz = ZoneInfo(str(hass.config.time_zone))
    oldest_state_date = await query_oldest_state_date(
        hass, SOLAR_FORECAST_CURRENT_ENTITY, local_tz=local_tz
    )
    # No raw state at all means the whole window is tail, which is the honest
    # reading of it rather than an error: the back-fill may still hold it.
    splice_date = (
        min(max(oldest_state_date + timedelta(days=1), first_date), last_date + timedelta(days=1))
        if oldest_state_date is not None
        else last_date + timedelta(days=1)
    )

    slots_by_date: dict[str, dict[str, float]] = {}
    hourly_grain_dates: set[str] = set()
    if splice_date > first_date:
        tail = await query_hourly_statistics(
            hass,
            [SOLAR_FORECAST_CURRENT_ENTITY],
            local_start=datetime.combine(first_date, time.min, tzinfo=local_tz),
            local_end=datetime.combine(splice_date, time.min, tzinfo=local_tz),
        )
        slots_by_date.update(
            forecast_slots_from_hourly_statistics(
                tail.rows_for(SOLAR_FORECAST_CURRENT_ENTITY), local_tz=local_tz
            )
        )
        hourly_grain_dates.update(slots_by_date)

    if splice_date <= last_date:
        slots_by_date.update(
            await load_forecast_slots_for_window(
                hass, first_date=splice_date, last_date=last_date
            )
        )

    return ForecastSlotWindow(
        slots_by_date=slots_by_date, hourly_grain_dates=hourly_grain_dates
    )


def forecast_slots_from_hourly_statistics(
    rows_by_utc_hour: dict[datetime, dict[str, Any]],
    *,
    local_tz: ZoneInfo,
) -> dict[str, dict[str, float]]:
    """The hourly-statistics tail as the same ``{day: {"HH:MM": wh}}`` map.

    This is the one-day-or-many conversion the training window splice
    (:func:`load_spliced_forecast_slots_for_window`) and the inspector's
    statistics day (``StatisticsDay.solar_forecast_layers_by_slot``, one day sliced out
    of the result) both read through, so the arithmetic exists once.

    **The ``mean`` is one slot's Wh.** The sensor's state is the current slot's
    energy in Wh; ``solar_forecast_backfill`` writes each hour's time-weighted
    mean of it, and four equal slots make up an hour -- so the hour's forecast
    energy is ``mean x 4`` and one slot's share is the mean itself. The
    :data:`_KWH_TO_WH` factor is the other half: the rows come back converted to
    the energy class's display unit, kWh. Getting either wrong is invisible -- a
    constant factor on every tail day that the fit then absorbs and the chart
    then draws.

    **The four quarters are a weight, not a shape.** Splitting the hour evenly
    is not a claim about within-hour production; it is what lets an hour's one
    number reach the four slots it covers with equal weight. The same wording
    ``ForecastSlotWindow`` uses is the wording the readers must reuse.

    Rows are keyed by the hour's UTC instant, so the local date and hour are
    resolved per row rather than assumed -- and the autumn fall-back day's two
    01:00 hours are *added* into one set of slot keys rather than one silently
    replacing the other. The actuals side folds its repeated hour the same way,
    so the day's ratio is unchanged by the doubling; the slots of that one hour
    simply carry twice the weight of their neighbours.
    """
    days: dict[str, dict[str, float]] = {}
    for utc_hour, row in sorted(rows_by_utc_hour.items()):
        mean = row.get("mean")
        if mean is None:
            continue
        try:
            slot_wh = float(mean) * _KWH_TO_WH
        except (TypeError, ValueError):
            continue
        local_hour = utc_hour.astimezone(local_tz)
        slots = days.setdefault(local_hour.date().isoformat(), {})
        for index in range(SLOTS_PER_HOUR):
            slot_key = f"{local_hour.hour:02d}:{index * SLOT_MINUTES:02d}"
            slots[slot_key] = round(slots.get(slot_key, 0.0) + slot_wh, 4)
    return days


async def load_forecast_layer_slots_for_day(
    hass: HomeAssistant,
    target_date: date,
    *,
    hold_until: datetime | None = None,
    strict: bool = False,
) -> dict[str, dict[str, float]]:
    """``{layer: {"HH:MM": wh}}`` for one day, every layer in one recorder read.

    Keyed as :data:`SOLAR_FORECAST_LAYER_ENTITIES`; a layer nothing was
    recorded for that day maps to an empty slot map.
    """
    slots_by_entity = await _load_slots_by_entity(
        hass,
        list(SOLAR_FORECAST_LAYER_ENTITIES.values()),
        first_date=target_date,
        last_date=target_date,
        hold_until=hold_until,
        strict=strict,
    )
    return {
        layer: slots_by_entity[entity_id].get(target_date.isoformat(), {})
        for layer, entity_id in SOLAR_FORECAST_LAYER_ENTITIES.items()
    }


async def _load_timelines(
    hass: HomeAssistant,
    entity_ids: list[str],
    window_start: datetime,
    window_end: datetime,
    *,
    strict: bool = False,
) -> dict[str, list[tuple[datetime, float | None]]]:
    """Per entity, (instant, Wh or None) pairs across the window, oldest first.

    ``None`` is an ``unavailable`` or otherwise non-numeric row, kept rather
    than dropped so it can end a hold-forward instead of silently extending
    one across a stretch nothing was published in.

    ``include_start_time_state`` matters: a window opening mid-flat-stretch has
    no row of its own until the value next moves, and without the synthesised
    boundary state every slot before that move would read as missing.
    """
    states_by_entity = await read_states(
        hass,
        entity_ids,
        window_start,
        window_end,
        include_start_state=True,
        no_attributes=True,
        strict=strict,
    )
    return {
        entity_id: numeric_timeline(
            states_by_entity.get(entity_id) or [], keep_non_numeric=True
        )
        for entity_id in entity_ids
    }
