"""What each device behind a shared meter draws, from the steps it makes.

When a light on a breaker is switched on, the breaker's power goes up by what
the light draws, whatever else hangs on the circuit. :func:`learn_from_steps`
compares the meter's own power shortly before and after every on/off change of
its members and solves all those steps together. A member is only answered for
when its steps agree with each other: one that is on while a computer runs, but
moves the meter by nothing when it switches, has learned nothing.

:func:`idle_power_w` is what a circuit draws while none of its members runs.

Pure and Home Assistant free, like :mod:`.shared_meter_split`.
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import reduce
from itertools import combinations
from typing import Any

from .shared_meter_split import (
    light_brightness,
    non_negative_least_squares,
    running_level,
)
from .training.device_stats import (
    Piece,
    Span,
    covers,
    held_pieces,
    intersect,
    percentile,
)

#: A change this soon after the previous one belongs to the same event.
_SAME_EVENT = timedelta(seconds=5)
#: A signal that was away switches with everything else on its power strip for
#: this long after it is back, so its changes say nothing about it alone, nor
#: about a member switched in the same event.
_BACK_AGAIN = timedelta(seconds=120)
#: How far around an event the meter is read, and how close to it: a meter
#: reports with a delay, and a device needs a moment to settle.
_BEFORE_START = timedelta(seconds=60)
_BEFORE_END = timedelta(seconds=2)
_AFTER_START = timedelta(seconds=10)
_AFTER_END = timedelta(seconds=70)
_BEFORE_NEXT_EVENT = timedelta(seconds=1)
_MIN_WINDOW = timedelta(seconds=15)
#: A smaller change of level is none.
_MIN_LEVEL_CHANGE = 0.1
#: Added to a step's variance, W², so a perfectly quiet meter is not trusted
#: without limit.
_BASE_VARIANCE = 4.0
_RIDGE = 1e-4
_ROUNDS = 40
#: An event agrees with the fit within this many W, or this share of the step.
_AGREES_W = 3.0
_AGREES_FRACTION = 0.25
#: Two members with fewer agreeing events apart than this are one to the meter.
_MIN_APART = 3
#: The least evidence, in equally good events, that settles a member either way.
MIN_EVIDENCE = 4.0
_MIN_POWER_W = 3.0
#: The least time without a member running that tells the idle power.
_MIN_IDLE = timedelta(hours=1)


@dataclass(frozen=True)
class MemberHistory:
    """One member's running signal over the window."""

    #: Its level over time, 0 while it does not run.
    levels: Sequence[Piece]
    #: When it was switched on or off, between two known states.
    changes: Sequence[datetime]
    #: Where it is known not to run.
    off: Sequence[Span]
    #: Where it was away, or back too shortly for a change of its level to count.
    unsettled: Sequence[Span]
    #: Whether it is a light that reported a brightness.
    dimmable: bool


@dataclass(frozen=True)
class StepResult:
    """What the steps say about one member."""

    #: Its power at full level, or ``None`` when the steps do not agree on one.
    kw: float | None
    #: How many equally good events stand behind the answer, ``None`` included.
    evidence: float
    #: The agreeing changes of a learned member, else every usable one seen.
    changes: int
    #: The members it always switches with, whose power is learned as one.
    together_with: tuple[str, ...]


@dataclass(frozen=True)
class _Step:
    """One event: how far the meter moved, and whose level changed by how much."""

    watts: float
    weight: float
    changes: Mapping[str, float]

    def change_of(self, unit: Collection[str]) -> float:
        """The summed level change of members fitted as one, 0 when they cancel."""
        change = sum(self.changes.get(member, 0.0) for member in unit)
        return change if abs(change) >= _MIN_LEVEL_CHANGE else 0.0


class _Timeline:
    """Sorted pieces, cut to a window without scanning them all."""

    def __init__(self, pieces: Sequence[Piece]) -> None:
        self._pieces = pieces
        self._starts = [piece[0] for piece in pieces]

    def within(self, span: Span) -> list[Piece]:
        start, end = span
        first = max(bisect_right(self._starts, start) - 1, 0)
        last = bisect_right(self._starts, end)
        return intersect(self._pieces[first:last], [span])


def read_member(
    states: Sequence[Any],
    active_states: Collection[str],
    window_start: datetime,
    window_end: datetime,
) -> MemberHistory:
    """A member's history, from the states of its running signal.

    The parent's switch is left to the callers, who drop the time it is off.
    """
    changes: list[datetime] = []
    unsettled: list[Span] = []
    dimmable = False
    was_running: bool | None = None
    away_since: datetime | None = None
    for state in states:
        if state.last_updated >= window_end:
            break
        if not _is_known(state):
            was_running = None
            away_since = away_since or state.last_updated
            continue
        if away_since is not None:
            unsettled.append((away_since, state.last_updated + _BACK_AGAIN))
            away_since = None
        running = running_level(state, active_states) is not None
        if (
            was_running is not None
            and running != was_running
            and (not unsettled or state.last_updated > unsettled[-1][1])
        ):
            changes.append(state.last_updated)
        was_running = running
        dimmable = dimmable or light_brightness(state) is not None
    if away_since is not None:
        unsettled.append((away_since, window_end))
    return MemberHistory(
        levels=held_pieces(
            states,
            lambda state: running_level(state, active_states) or 0.0,
            window_start,
            window_end,
        ),
        changes=changes,
        off=known_spans(
            states,
            lambda state: _is_known(state) and running_level(state, active_states) is None,
            window_start,
            window_end,
        ),
        unsettled=unsettled,
        dimmable=dimmable,
    )


def known_spans(
    states: Sequence[Any],
    holds: Callable[[Any], bool],
    window_start: datetime,
    window_end: datetime,
) -> list[Span]:
    """The time between a state ``holds`` accepts and the next one."""
    return [
        (start, end)
        for start, end, _ in held_pieces(
            states, lambda state: 1.0 if holds(state) else None, window_start, window_end
        )
    ]


def own_power_pieces(
    parent: Sequence[Piece], metered_children: Sequence[Sequence[Piece]]
) -> list[Piece]:
    """The parent's power minus its metered children's; a gap in any is a gap."""
    return reduce(
        lambda own, child: [
            (start, end, watts - child_watts)
            for start, end, watts, child_watts in intersect(own, child)
        ],
        metered_children,
        list(parent),
    )


def idle_power_w(
    own: Sequence[Piece],
    members: Sequence[MemberHistory],
    switch_on: Sequence[Span] | None,
) -> float | None:
    """The circuit's median own power while no member runs, in W.

    Only while every member is known not to run and the parent's switch is on;
    ``switch_on`` is ``None`` for a parent without one. Never below 0: meters read
    at different moments can differ to a negative value. ``None`` without an hour
    of such time.
    """
    spans = [member.off for member in members]
    if switch_on is not None:
        spans.append(switch_on)
    idle = intersect(own, reduce(intersect, spans))
    if sum((end - start for start, end, _ in idle), timedelta()) < _MIN_IDLE:
        return None
    return max(0.0, percentile(idle, 0.5))


def learn_from_steps(
    own: Sequence[Piece],
    members: Mapping[str, MemberHistory],
    switch_on: Sequence[Span] | None,
) -> dict[str, StepResult]:
    """Each member's power, from what ``own`` did when it was switched."""
    steps = _read_steps(own, members, switch_on)
    units: list[tuple[str, ...]] = [(member,) for member in members]
    while True:
        powers, errors = _fit(steps, units)
        agrees = [
            abs(error) <= max(_AGREES_W, _AGREES_FRACTION * abs(step.watts - error))
            for step, error in zip(steps, errors)
        ]
        pair = _always_together(steps, units, agrees)
        if pair is None:
            break
        units = [unit for unit in units if unit not in pair] + [pair[0] + pair[1]]

    results: dict[str, StepResult] = {}
    for unit, power_w in zip(units, powers):
        for member in unit:
            changed = [index for index, step in enumerate(steps) if member in step.changes]
            # One light off and its twin on says nothing about their power.
            own_steps = [index for index in changed if steps[index].change_of(unit)]
            weights = [steps[index].weight for index in own_steps]
            evidence = (
                sum(weights) ** 2 / sum(weight**2 for weight in weights) if weights else 0.0
            )
            agreeing = sum(agrees[index] for index in own_steps)
            learned = (
                evidence >= MIN_EVIDENCE
                and agreeing * 2 >= len(own_steps)
                and power_w >= _MIN_POWER_W
            )
            results[member] = StepResult(
                kw=round(power_w / 1000, 4) if learned else None,
                evidence=evidence,
                changes=agreeing if learned else len(changed),
                together_with=tuple(other for other in unit if other != member),
            )
    return results


def _is_known(state: Any) -> bool:
    value = getattr(state, "state", None)
    return isinstance(value, str) and value.strip().lower() not in (
        "",
        "unavailable",
        "unknown",
    )


def _read_steps(
    own: Sequence[Piece],
    members: Mapping[str, MemberHistory],
    switch_on: Sequence[Span] | None,
) -> list[_Step]:
    """Every event with a clean look at the meter on both sides of it."""
    events: list[Span] = []
    for change in sorted(change for member in members.values() for change in member.changes):
        if events and change - events[-1][1] <= _SAME_EVENT:
            events[-1] = (events[-1][0], change)
        else:
            events.append((change, change))

    # Own power while the parent's switch is on: the rest is a gap like any other.
    power = _Timeline(own if switch_on is None else intersect(own, switch_on))
    levels = {member: _Timeline(history.levels) for member, history in members.items()}
    steps: list[_Step] = []
    for index, (first, last) in enumerate(events):
        before = (first - _BEFORE_START, first - _BEFORE_END)
        after = (last + _AFTER_START, last + _AFTER_END)
        if index > 0:
            before = (max(before[0], events[index - 1][1] + _AFTER_START), before[1])
        if index + 1 < len(events):
            after = (after[0], min(after[1], events[index + 1][0] - _BEFORE_NEXT_EVENT))
        if any(end - start < _MIN_WINDOW for start, end in (before, after)):
            continue
        power_before, power_after = power.within(before), power.within(after)
        if not covers(power_before, before) or not covers(power_after, after):
            continue
        changes = {
            member: change
            for member, timeline in levels.items()
            if abs(
                change := _median(timeline.within(after)) - _median(timeline.within(before))
            )
            >= _MIN_LEVEL_CHANGE
        }
        # Whoever moved with a member that was away or just back may have been
        # woken with it, unless that one was switched itself. One that is away
        # but did not move takes nobody along.
        settled = not any(
            start < after[1] and end > before[0]
            for member in changes
            if not any(first <= change <= last for change in members[member].changes)
            for start, end in members[member].unsettled
        )
        if changes and settled:
            steps.append(
                _Step(
                    watts=_median(power_after) - _median(power_before),
                    weight=1
                    / (_variance(power_before) + _variance(power_after) + _BASE_VARIANCE),
                    changes=changes,
                )
            )
    return steps


def _median(pieces: Sequence[Piece]) -> float:
    """The time-weighted median; 0 before a member's first state."""
    return percentile(pieces, 0.5) if pieces else 0.0


def _variance(pieces: Sequence[Piece]) -> float:
    seconds = [(end - start).total_seconds() for start, end, _ in pieces]
    total = sum(seconds)
    mean = sum(piece[2] * part for piece, part in zip(pieces, seconds)) / total
    return sum((piece[2] - mean) ** 2 * part for piece, part in zip(pieces, seconds)) / total


def _fit(
    steps: Sequence[_Step], units: Sequence[tuple[str, ...]]
) -> tuple[list[float], list[float]]:
    """Each unit's power per member and each step's error, both in W.

    Non-negative least squares, re-weighted by the errors it leaves.

    An event that does not fit, because another load switched in the same
    minute, loses weight each round, so the answer follows the majority instead
    of the mean.
    """
    if not steps:
        return [0.0] * len(units), []
    rows = [
        [(column, change) for column, unit in enumerate(units) if (change := step.change_of(unit))]
        for step in steps
    ]
    ridge = _RIDGE * sum(step.weight for step in steps)
    weights = [step.weight for step in steps]
    powers: list[float] = []
    errors: list[float] = []
    for _ in range(_ROUNDS):
        gram = [
            [ridge if row == column else 0.0 for column in range(len(units))]
            for row in range(len(units))
        ]
        rhs = [0.0] * len(units)
        for step, row, weight in zip(steps, rows, weights):
            for column, change in row:
                rhs[column] += weight * change * step.watts
                for other, other_change in row:
                    gram[column][other] += weight * change * other_change
        powers = non_negative_least_squares(gram, rhs)
        errors = [
            step.watts - sum(change * powers[column] for column, change in row)
            for step, row in zip(steps, rows)
        ]
        weights = [
            step.weight / max(abs(error), 1.0) for step, error in zip(steps, errors)
        ]
    return powers, errors


def _always_together(
    steps: Sequence[_Step], units: Sequence[tuple[str, ...]], agrees: Sequence[bool]
) -> tuple[tuple[str, ...], tuple[str, ...]] | None:
    """The two units most often switched in one event that no events tell apart."""
    changed = [
        {unit for unit in units if step.change_of(unit)}
        for step in steps
    ]
    found = None
    most = 0
    for pair in combinations(units, 2):
        both = sum(unit_set.issuperset(pair) for unit_set in changed)
        apart = sum(
            agreed and len(unit_set.intersection(pair)) == 1
            for unit_set, agreed in zip(changed, agrees)
        )
        if both > most and apart < _MIN_APART and both >= apart:
            found, most = pair, both
    return found
