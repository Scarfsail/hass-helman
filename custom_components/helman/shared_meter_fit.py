from __future__ import annotations

from bisect import bisect_left
from collections.abc import Mapping, Sequence
from datetime import datetime, timedelta
from typing import Any

from homeassistant.components.recorder import get_instance
from homeassistant.components.recorder.history import (
    get_significant_states,
    state_changes_during_period,
)
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from .appliance_runtime_history import build_active_state_intervals
from .energy_unwrap import (
    _ENERGY_TOLERANCE_KWH,
    _EnergyObservation,
    _build_unwrapped_energy_observations,
)
from .recorder_slot_energy import (
    _parse_energy_observations,
    _sample_energy_observations_at_boundaries,
)
from .shared_meter_split import fit_member_weights


def estimate_hourly_energy_kwh(
    states: list[Any],
    active_states: tuple[str, ...],
    energy_states: list[Any],
    window_start: datetime,
    window_end: datetime,
    default_unit: Any,
) -> float | None:
    """A device's energy per hour its activity entity is active, from its own meter.

    Intervals with a missing sample or a negative delta are skipped. ``None``
    when history did not answer: it never ran, or what it used rounds to nothing.
    """
    intervals = build_active_state_intervals(
        states=states,
        window_start=window_start,
        window_end=window_end,
        active_states=active_states,
    )
    # These boundaries are active-state transitions, not a fixed slot grid, so
    # the staleness limit's "multiple of the interval" shape does not apply --
    # this estimator is out of scope for the carry-staleness rule and keeps
    # the plain carry-forward.
    own_deltas = own_energy_observations(
        _observation_pairs(
            _parse_energy_observations(energy_states, default_unit=default_unit)
        ),
        [],
        [boundary for interval in intervals for boundary in interval],
    )
    energy_kwh = 0.0
    active_hours = 0.0
    for start, end in intervals:
        if (delta := own_deltas.get(start)) is not None:
            energy_kwh += delta
            active_hours += (end - start).total_seconds() / 3600
    if active_hours <= 0 or energy_kwh <= _ENERGY_TOLERANCE_KWH:
        return None
    return round(energy_kwh / active_hours, 4)


def fit_members_from_energy(
    members: Mapping[str, tuple[list[Any], tuple[str, ...]]],
    energy_states: list[Any],
    window_start: datetime,
    window_end: datetime,
    default_unit: Any,
    *,
    metered_children: Sequence[tuple[list[Any], Any]] = (),
    switched_off: Sequence[tuple[datetime, datetime]] = (),
) -> dict[str, float | None]:
    """Each member's average power in kW while it runs, from the meter's energy.

    The backup for a member its on/off steps do not teach, on a circuit that
    feeds nothing but its members. Each member is ``(activity entity states,
    active states)``, and every one is in the answer, ``None`` for one that
    hardly ran.

    Every member's active-interval boundaries, and the window's two edges,
    together cut the window into segments, and within one segment the set of
    running members is constant -- see
    :func:`.shared_meter_split.fit_member_weights`, which also takes the
    standby out of the time nobody runs. The energy of a segment is the
    meter's *own* -- see :func:`own_energy_observations` -- so what
    ``metered_children`` (each ``(states, default unit)``) measured is left out.
    Segments with a missing sample or a negative delta are skipped, and so is
    the time the parent was ``switched_off``: no member runs then, whatever its
    signal says.
    """
    intervals_by_member = {
        key: build_active_state_intervals(
            states=states,
            window_start=window_start,
            window_end=window_end,
            active_states=active_states,
        )
        for key, (states, active_states) in members.items()
    }
    spans = [*intervals_by_member.values(), switched_off]
    boundaries = sorted(
        {window_start, window_end}
        | {boundary for intervals in spans for interval in intervals for boundary in interval}
    )
    own_deltas = own_energy_observations(
        _observation_pairs(
            _parse_energy_observations(energy_states, default_unit=default_unit)
        ),
        [
            _observation_pairs(
                _parse_energy_observations(states, default_unit=child_unit)
            )
            for states, child_unit in metered_children
        ],
        boundaries,
    )
    running_at = {
        key: _starts_within(boundaries, intervals)
        for key, intervals in intervals_by_member.items()
    }
    off_at = _starts_within(boundaries, switched_off)
    #: ``(running members, duration h, own kWh)``, nobody-running ones included.
    segments = [
        (
            tuple(key for key, starts in running_at.items() if start in starts),
            (end - start).total_seconds() / 3600,
            own_deltas[start],
        )
        for start, end in zip(boundaries, boundaries[1:])
        if start in own_deltas and start not in off_at
    ]
    fitted = fit_member_weights(segments)
    return {
        key: None if (weight := fitted.get(key)) is None else round(weight, 4)
        for key in members
    }


def _starts_within(
    boundaries: Sequence[datetime], intervals: Sequence[tuple[datetime, datetime]]
) -> set[datetime]:
    """The boundaries that start a segment inside one of ``intervals``, all sorted.

    Every end of an interval is a boundary, so a segment lies inside an interval
    exactly when it starts there.
    """
    return {
        boundary
        for start, end in intervals
        for boundary in boundaries[bisect_left(boundaries, start) : bisect_left(boundaries, end)]
    }


def own_energy_observations(
    meter: Sequence[tuple[datetime, float]],
    metered_children: Sequence[Sequence[tuple[datetime, float]]],
    timestamps: Sequence[datetime],
) -> dict[datetime, float]:
    """A meter's *own* energy between consecutive ``timestamps``.

    Own energy is the meter's reading minus its metered children's readings:
    what the meter measured that no sub-meter behind it did. Each argument is a
    cumulative series of ``(instant, kWh)`` readings; every series is unwrapped
    first (resets and glitches handled per meter, see
    :func:`_build_unwrapped_energy_observations`), then sampled at the caller's
    ``timestamps`` (sorted) by carrying the last reading forward — activity
    transitions for a shared-meter split, slot boundaries for the baseline. The
    answer is keyed by each interval's start. An interval is left out when the
    meter has no reading at either end, or when the own delta is negative
    beyond float noise (children reading ahead of their parent), the way a
    negative meter delta always was. A child with no reading at either end
    (a sub-meter newer than its parent, a statistics gap) subtracts nothing:
    dropping the parent's interval instead would push its energy into whatever
    the caller treats a missing interval as. Totals are the caller's to
    aggregate, afterwards.

    A meter with no metered children is its own energy, unchanged.
    """
    samples = [
        _sample_energy_observations_at_boundaries(
            _build_unwrapped_energy_observations(
                [
                    _EnergyObservation(updated_at=instant, value_kwh=value)
                    for instant, value in sorted(series, key=lambda pair: pair[0])
                ]
            ),
            list(timestamps),
        )
        for series in (meter, *metered_children)
    ]
    own: dict[datetime, float] = {}
    for start, end in zip(timestamps, timestamps[1:]):
        delta = 0.0
        for index, sampled in enumerate(samples):
            start_sample = sampled.get(start)
            end_sample = sampled.get(end)
            if start_sample is None or end_sample is None:
                if index == 0:
                    break
                continue
            change = end_sample.value_kwh - start_sample.value_kwh
            delta += change if index == 0 else -change
        else:
            # Tolerance rather than zero: a sub-meter that measured everything
            # leaves float noise, not a negative reading.
            if delta >= -_ENERGY_TOLERANCE_KWH:
                own[start] = max(delta, 0.0)
    return own


def own_energy_changes(
    meter_changes: Mapping[datetime, float],
    metered_children_changes: Sequence[Mapping[datetime, float]],
    *,
    slot: timedelta,
) -> dict[datetime, float]:
    """:func:`own_energy_observations` for callers that hold per-slot changes.

    The baseline fit and the forecast actuals read ``{slot start: kWh}`` rather
    than raw readings. With no metered children the meter's changes pass
    through untouched. Otherwise each series is rebuilt as a cumulative one over
    the meter's slots (a slot a child is missing subtracts nothing) and handed to the one own-energy definition, so there is no second
    arithmetic for the same question.
    """
    if not metered_children_changes:
        return dict(meter_changes)
    slots = sorted(meter_changes)
    boundaries = sorted({boundary for start in slots for boundary in (start, start + slot)})

    def cumulative(changes: Mapping[datetime, float]) -> list[tuple[datetime, float]]:
        total, series = 0.0, []
        for start in slots:
            series.append((start, total))
            total += max(0.0, changes.get(start, 0.0))
            series.append((start + slot, total))
        return series

    own = own_energy_observations(
        cumulative(meter_changes),
        [cumulative(changes) for changes in metered_children_changes],
        boundaries,
    )
    return {start: own[start] for start in slots if start in own}


def _observation_pairs(
    observations: list[_EnergyObservation],
) -> list[tuple[datetime, float]]:
    return [(item.updated_at, item.value_kwh) for item in observations]


def lookback_window(
    reference_time: datetime, lookback_days: int
) -> tuple[datetime, datetime]:
    """``lookback_days`` back from ``reference_time``, as a UTC pair."""
    if (
        isinstance(lookback_days, bool)
        or not isinstance(lookback_days, int)
        or lookback_days <= 0
    ):
        raise ValueError("lookback_days must be a positive integer")

    local_end = dt_util.as_local(reference_time)
    local_start = local_end - timedelta(days=lookback_days)
    return dt_util.as_utc(local_start), dt_util.as_utc(local_end)


async def read_entity_history(
    hass: HomeAssistant,
    entity_id: str,
    utc_start: datetime,
    utc_end: datetime,
    *,
    with_unit: bool = False,
    with_brightness: bool = False,
) -> tuple[list[Any], Any]:
    """One entity's states over the window, and a sensor's live unit.

    One read on the recorder executor. ``with_unit`` is for a meter or a power
    sensor, and the unit is ``None`` without it. A sensor's unit does not change
    across its history, so once its live state has given one the attributes join
    buys nothing. Without one the join is the only source of a unit, and
    dropping it would normalize every row to None and hand back an empty
    history. ``with_brightness`` is for a light: every write and its attributes,
    since a plain read drops the rows where only the brightness moved (see
    :mod:`.solar_forecast_backfill`). Anything else is read for its state alone.
    """
    unit = None
    if with_unit and (live := hass.states.get(entity_id)) is not None:
        unit = live.attributes.get("unit_of_measurement")

    def _query() -> Mapping[str, list[Any]]:
        if with_brightness:
            return get_significant_states(
                hass,
                utc_start,
                utc_end,
                # Looked up as stored, lowered; the other read lowers it itself.
                [entity_id.lower()],
                include_start_time_state=True,
                significant_changes_only=False,
                no_attributes=False,
            )
        no_attributes = not with_unit or unit is not None
        return state_changes_during_period(
            hass,
            utc_start,
            utc_end,
            entity_id,
            no_attributes,
            False,
            None,
            True,
        )

    history = await get_instance(hass).async_add_executor_job(_query)
    return history.get(entity_id) or history.get(entity_id.lower()) or [], unit
