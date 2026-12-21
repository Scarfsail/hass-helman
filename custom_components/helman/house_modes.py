"""House modes (#874): the periods the house spends away from normal.

A period puts the house in a mode from one instant to another; unmarked time is
``normal``. The house consumption fit learns each mode from its own time only,
and the forecast uses the profile of the mode each slot falls in. Every caller
asks :class:`HouseModeTimeline`; none compares times itself.

Periods are half-open (``start <= t < end``) and hold UTC instants, so a length
across a clock change is the time that really passed.
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from hashlib import sha256
from typing import TYPE_CHECKING, Any, NamedTuple

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.event import async_track_point_in_utc_time
from homeassistant.util import dt as dt_util

from .const import HOUSE_MODE_NORMAL
from .slot_grid import SLOT, SLOT_MINUTES, floor_to_slot, wall_time_exists

if TYPE_CHECKING:
    from .storage import HouseModesStore

_HOUR = timedelta(hours=1)


@dataclass(frozen=True)
class HouseMode:
    """One configured mode besides normal; the frontend fills in what is None."""

    id: str
    name: str | None
    icon: str | None
    color: str | None
    #: Learns from its own time and forecasts it; otherwise it counts as normal.
    own_forecast: bool
    #: The other modes whose devices this one turns off too.
    also_off_from: tuple[str, ...] = ()


_NORMAL = HouseMode(HOUSE_MODE_NORMAL, None, None, None, own_forecast=True)


def expand_off_modes(direct: Iterable[str], modes: Mapping[str, HouseMode]) -> list[str]:
    """``direct`` and every mode that takes from one of them, through others included.

    In the order of ``modes``, then any id of ``direct`` that is none of them.
    """
    reached = list(dict.fromkeys(direct))
    for source in reached:  # It grows while it is read.
        reached.extend(
            id
            for id, mode in modes.items()
            if source in mode.also_off_from and id not in reached
        )
    return [*(id for id in modes if id in reached), *(id for id in reached if id not in modes)]


def mode_metadata(modes: Mapping[str, HouseMode]) -> list[dict[str, Any]]:
    """What the frontend needs to show each mode, normal first.

    ``option`` is the mode's select option: a namespace is reserved for ids
    that cannot be literal Home Assistant states.
    """
    result = []
    for item in (_NORMAL, *modes.values()):
        mode = option = item.id
        if (
            mode in {"unknown", "unavailable"}
            or mode.startswith("helman_id_")
            or len(mode) > 255
            or mode.strip() != mode
        ):
            option = "helman_id_" + sha256(mode.encode()).hexdigest()
        result.append(
            {
                "id": mode,
                "name": item.name,
                "option": option,
                "icon": item.icon,
                "color": item.color,
                "ownForecast": item.own_forecast,
            }
        )
    return result


def nearest_slot(instant: datetime) -> datetime:
    start = dt_util.as_utc(floor_to_slot(instant))
    return start if instant - start < SLOT / 2 else start + SLOT


class HouseModesError(ValueError):
    """A period that cannot be saved or found; ``code`` is the websocket error."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class HousePeriod:
    """One period the house spends in a mode; ``end`` is None while it is open."""

    id: str
    mode: str
    start: datetime
    end: datetime | None

    def overlaps(self, other: HousePeriod) -> bool:
        return (other.end is None or self.start < other.end) and (
            self.end is None or other.start < self.end
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "mode": self.mode,
            "start": self.start.isoformat(),
            "end": None if self.end is None else self.end.isoformat(),
        }

    def to_local_dict(self) -> dict[str, Any]:
        """The period as the frontend gets it, in Home Assistant's time zone."""
        return {
            **self.to_dict(),
            "start": dt_util.as_local(self.start).isoformat(),
            "end": None if self.end is None else dt_util.as_local(self.end).isoformat(),
        }


class Span(NamedTuple):
    """Whole hours of one mode, ``start`` inclusive and ``end`` exclusive."""

    start: datetime
    end: datetime


class ModeSpans(NamedTuple):
    """The hours one mode learns from."""

    #: Inside the training window.
    window: list[Span]
    #: Before it, when the window holds too little of the mode.
    older: list[Span]

    def covers(self, instant: datetime) -> bool:
        return any(span.start <= instant < span.end for span in (*self.older, *self.window))


@dataclass(frozen=True)
class HouseModeTimeline:
    """Which mode the house is in at any instant. Immutable, so a worker thread may hold one."""

    #: Sorted by start, never overlapping.
    periods: tuple[HousePeriod, ...] = ()

    def mode_at(self, instant: datetime) -> str:
        period = self.period_at(instant)
        return HOUSE_MODE_NORMAL if period is None else period.mode

    def period_at(self, instant: datetime) -> HousePeriod | None:
        instant = dt_util.as_utc(instant)
        return next(
            (
                period
                for period in self.periods
                if period.start <= instant and (period.end is None or instant < period.end)
            ),
            None,
        )

    def own_forecast(self, modes: Mapping[str, HouseMode]) -> HouseModeTimeline:
        """Only the periods of ``modes`` with their own forecast; the rest is normal time.

        What learning, refits, the forecast and its shading all read.
        """
        return HouseModeTimeline(
            tuple(
                period
                for period in self.periods
                if period.mode in modes and modes[period.mode].own_forecast
            )
        )

    def forecast(self) -> HouseModeTimeline:
        periods = []
        for period in self.periods:
            start = nearest_slot(period.start)
            end = None if period.end is None else nearest_slot(period.end)
            if end is None or start < end:
                periods.append(replace(period, start=start, end=end))
        return HouseModeTimeline(tuple(periods))

    def _continuous(self) -> Iterable[HousePeriod]:
        previous = None
        for period in self.periods:
            if previous and previous.mode == period.mode and previous.end == period.start:
                previous = replace(previous, end=period.end)
            else:
                if previous:
                    yield previous
                previous = period
        if previous:
            yield previous

    def mode_of_hour(self, start: datetime) -> str | None:
        """The mode of the hour from ``start``; None when the mode changes inside it."""
        start = dt_util.as_utc(start)
        end = start + _HOUR
        for period in self._continuous():
            if start < period.start < end or (
                period.end is not None and start < period.end < end
            ):
                return None
        return self.mode_at(start)

    def history(self, until: datetime) -> list[dict[str, Any]]:
        """The periods cut at ``until``, JSON-safe: equal for equal histories.

        What follows ``until`` -- a future period, whether a running one has an
        end -- leaves no trace.
        """
        until = dt_util.as_utc(until)
        return [
            {
                "mode": period.mode,
                "start": period.start.isoformat(),
                "end": (
                    until if period.end is None else min(period.end, until)
                ).isoformat(),
            }
            for period in self.periods
            if period.start < until
        ]

    def training_spans(
        self,
        mode: str,
        *,
        window_start: datetime,
        cutoff: datetime,
        min_history_days: int,
    ) -> ModeSpans:
        """The hours ``mode`` learns from: its window time, then older time if short.

        Older time is added newest first until there is enough. Normal reaches
        back only when marked time took hours from its window: a window that
        daylight saving alone made short stays as it is.
        """
        window = self._whole_hours(mode, window_start, cutoff)
        missing = timedelta(days=min_history_days) - _total(window)
        if missing <= timedelta(0) or (
            mode == HOUSE_MODE_NORMAL
            and not self.shortens_normal(window_start=window_start, cutoff=cutoff)
        ):
            return ModeSpans(window, [])

        # Everything before the first period is normal, so one minimum before
        # it is as far as any mode can need to look.
        reach = min([window_start, *(period.start for period in self.periods)])
        older: list[Span] = []
        for span in reversed(
            self._whole_hours(mode, reach - timedelta(days=min_history_days) - _HOUR, window_start)
        ):
            start = max(span.start, span.end - missing)
            older.insert(0, Span(start, span.end))
            missing -= span.end - start
            if missing <= timedelta(0):
                break
        return ModeSpans(window, older)

    def shortens_normal(self, *, window_start: datetime, cutoff: datetime) -> bool:
        """Does marked time take hours from normal between these instants?"""
        normal = self._whole_hours(HOUSE_MODE_NORMAL, window_start, cutoff)
        return _total(normal) < cutoff - window_start

    def nth_hour_end(self, mode: str, count: int, *, now: datetime) -> datetime | None:
        """When ``mode``'s ``count``-th whole hour ended, or None if it has not yet."""
        if not self.periods:
            return None
        left = count * _HOUR
        for span in self._whole_hours(mode, self.periods[0].start, dt_util.as_utc(now)):
            if span.end - span.start >= left:
                return span.start + left
            left -= span.end - span.start
        return None

    def _whole_hours(self, mode: str, start: datetime, end: datetime) -> list[Span]:
        """``mode``'s time in ``[start, end)``, shrunk to local whole hours, oldest first."""
        pieces: list[tuple[str, datetime, datetime]] = []
        cursor = start
        for period in self._continuous():
            period_start = max(period.start, start)
            period_end = end if period.end is None else min(period.end, end)
            if period_end <= period_start:
                continue
            pieces.append((HOUSE_MODE_NORMAL, cursor, period_start))
            pieces.append((period.mode, period_start, period_end))
            cursor = period_end
        pieces.append((HOUSE_MODE_NORMAL, cursor, end))

        spans = []
        for piece_mode, piece_start, piece_end in pieces:
            if piece_mode != mode:
                continue
            first = last_whole_hour(piece_start)
            if first < piece_start:
                first += _HOUR
            last = last_whole_hour(piece_end)
            if first < last:
                spans.append(Span(first, last))
        return spans


def last_whole_hour(instant: datetime) -> datetime:
    """The local hour ``instant`` falls in, as its UTC start."""
    return dt_util.as_utc(floor_to_slot(instant, interval_minutes=60))


def merge_spans(spans: Iterable[Span]) -> list[Span]:
    """``spans`` sorted, with touching ones joined."""
    merged: list[Span] = []
    for span in sorted(spans):
        if merged and span.start <= merged[-1].end:
            merged[-1] = Span(merged[-1].start, max(merged[-1].end, span.end))
        else:
            merged.append(span)
    return merged


def _total(spans: Iterable[Span]) -> timedelta:
    return sum((span.end - span.start for span in spans), timedelta(0))


def parse_wall_time(value: str) -> datetime:
    """A form's ``YYYY-MM-DDTHH:MM`` in Home Assistant's time zone, as a UTC instant.

    The first of a repeated autumn hour; a time the spring change skips is refused.
    """
    try:
        wall = datetime.strptime(value, "%Y-%m-%dT%H:%M")
    except ValueError:
        raise HouseModesError(
            "invalid_time", "Times must use the YYYY-MM-DDTHH:MM format"
        ) from None
    if wall.minute % SLOT_MINUTES:
        raise HouseModesError(
            "invalid_time", f"Times must be on the {SLOT_MINUTES}-minute grid"
        )
    local = wall.replace(tzinfo=dt_util.DEFAULT_TIME_ZONE)
    if not wall_time_exists(local):
        raise HouseModesError(
            "skipped_time", f"{value.replace('T', ' ')} does not exist: the clocks skip it"
        )
    return dt_util.as_utc(local)


class HouseModesService:
    """Owns the list of periods: checks each edit, saves it, then serves it.

    The one place that knows the current mode: it follows every saved edit and
    every planned start and end.
    """

    def __init__(
        self,
        hass: HomeAssistant,
        store: HouseModesStore,
        *,
        on_changed: Callable[[HouseModeTimeline, HouseModeTimeline, datetime], None],
        on_mode_changed: Callable[[], None],
    ) -> None:
        self._hass = hass
        self._store = store
        #: Called with the list before and after each saved edit.
        self._on_changed = on_changed
        #: Called when ``mode`` has become another one.
        self._on_mode_changed = on_mode_changed
        #: The mode the house is in now.
        self.mode = HOUSE_MODE_NORMAL
        self._cancel_boundary: Callable[[], None] | None = None
        self._lock = asyncio.Lock()
        self._unloaded = False
        self.timeline = HouseModeTimeline()

    async def async_load(self) -> None:
        self.timeline = HouseModeTimeline(
            tuple(
                HousePeriod(
                    id=raw["id"],
                    mode=raw["mode"],
                    start=datetime.fromisoformat(raw["start"]),
                    end=None if raw["end"] is None else datetime.fromisoformat(raw["end"]),
                )
                for raw in await self._store.async_load()
            )
        )
        self._follow()

    async def async_unload(self) -> None:
        """Let an edit being saved finish, and refuse later ones.

        The next coordinator reads the store once, so nothing may be written to
        it from here after that.
        """
        async with self._lock:
            self._close()

    @callback
    def _close(self) -> None:
        self._unloaded = True
        if self._cancel_boundary is not None:
            self._cancel_boundary()
            self._cancel_boundary = None

    @callback
    def _follow(self) -> bool:
        """Read the current mode and wait for the next planned start or end; was it new?"""
        if self._cancel_boundary is not None:
            self._cancel_boundary()
            self._cancel_boundary = None
        now = dt_util.utcnow()
        boundary = next(
            (
                at
                for period in self.timeline.periods
                for at in (period.start, period.end)
                if at is not None and at > now
            ),
            None,
        )
        if boundary is not None:
            self._cancel_boundary = async_track_point_in_utc_time(
                self._hass, self._on_boundary, boundary
            )
        before, self.mode = self.mode, self.timeline.mode_at(now)
        return self.mode != before

    @callback
    def _on_boundary(self, _now: datetime) -> None:
        self._announce()

    @callback
    def _announce(self) -> None:
        if self._follow():
            self._on_mode_changed()

    async def async_switch(self, mode: str, allowed: Iterable[str]) -> None:
        async with self._lock:
            self._check_loaded()
            if mode != HOUSE_MODE_NORMAL and mode not in allowed:
                raise HouseModesError("unknown_mode", f"Unknown house mode '{mode}'")
            now = dt_util.utcnow()
            current = self.timeline.period_at(now)
            if mode == (current.mode if current else HOUSE_MODE_NORMAL):
                return
            periods = [p for p in self.timeline.periods if p is not current]
            if current and current.start < now:
                periods.append(replace(current, end=now))
            if mode != HOUSE_MODE_NORMAL:
                end = next((p.start for p in periods if p.start > now), None)
                periods.append(HousePeriod(uuid.uuid4().hex, mode, now, end))
            await self._async_replace(tuple(periods), now)

    async def async_save_period(
        self, *, mode: str, start: str, end: str | None, period_id: str | None = None
    ) -> HousePeriod | None:
        """Add a period, or edit the one with ``period_id``.

        Returns the period in the way when they overlap, and saves nothing then.
        """
        async with self._lock:
            others = self._without(period_id) if period_id is not None else self.timeline.periods
            old = next((p for p in self.timeline.periods if p.id == period_id), None)
            start_at = old.start if old and start == "keep" else parse_wall_time(start)
            end_at = old.end if old and end == "keep" else (
                None if end is None else parse_wall_time(end)
            )
            if end_at is not None and end_at <= start_at:
                raise HouseModesError("end_before_start", "The end must be after the start")
            period = HousePeriod(period_id or uuid.uuid4().hex, mode, start_at, end_at)
            conflict = next((other for other in others if period.overlaps(other)), None)
            if conflict is None:
                await self._async_replace((*others, period), dt_util.utcnow())
            return conflict

    async def async_delete_period(self, period_id: str) -> None:
        async with self._lock:
            await self._async_replace(self._without(period_id), dt_util.utcnow())

    async def async_remove_modes(
        self, dropped: Mapping[str, HouseMode], *, confirmed: Collection[str]
    ) -> bool:
        """Delete every period of the ``dropped`` modes; says whether there were any.

        The config that drops them is stored next and the entry reloaded, so a
        success refuses later edits, like :meth:`async_unload`, and tells
        nobody. Refused while a mode that is not ``confirmed`` has periods.
        """
        async with self._lock:
            self._check_loaded()
            for period in self.timeline.periods:
                if period.mode in dropped and period.mode not in confirmed:
                    name = dropped[period.mode].name or period.mode
                    raise HouseModesError(
                        "house_mode_in_use", f"The house mode '{name}' has periods"
                    )
            kept = tuple(p for p in self.timeline.periods if p.mode not in dropped)
            removed = len(kept) < len(self.timeline.periods)
            if removed:
                await self._async_store(HouseModeTimeline(kept))
            self._close()
            return removed

    def _without(self, period_id: str) -> tuple[HousePeriod, ...]:
        others = tuple(p for p in self.timeline.periods if p.id != period_id)
        if len(others) == len(self.timeline.periods):
            raise HouseModesError("unknown_period", "The period no longer exists")
        return others

    def _check_loaded(self) -> None:
        if self._unloaded:
            raise HouseModesError("not_loaded", "Helman is restarting; try again")

    async def _async_replace(self, periods: tuple[HousePeriod, ...], now: datetime) -> None:
        self._check_loaded()
        before = self.timeline
        after = HouseModeTimeline(tuple(sorted(periods, key=lambda period: period.start)))
        await self._async_store(after)
        self._announce()
        self._on_changed(before, after, now)

    async def _async_store(self, timeline: HouseModeTimeline) -> None:
        await self._store.async_save([period.to_dict() for period in timeline.periods])
        self.timeline = timeline
