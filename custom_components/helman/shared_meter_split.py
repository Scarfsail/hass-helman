"""How a meter's own power is shared among the devices drawing from it.

A metered parent's meterless children have no meter of their own, only a
running signal, so their power is a share of the parent's *own* power. The
share follows each child's learned power: :mod:`.shared_meter_steps` learns it
from what the meter does when the child switches, and :func:`fit_member_weights`
is the backup on a circuit that feeds nothing else. :func:`split_own_power`
hands out own power by it, for the live share sensors.

Pure and Home Assistant free: the coordinator's live path uses it as much as
training does.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping
from typing import Any

from .controllables.config import is_active_state

#: The ridge term, relative to the trace of the normal equations. Small enough
#: not to bias a well-determined fit; large enough that members which always
#: run together get equal weights, and near-identical ones stable weights.
_RIDGE = 1e-6


def fit_member_weights(
    segments: Iterable[tuple[Collection[str], float, float]],
    *,
    min_running_hours: float = 1.0,
) -> dict[str, float | None]:
    """Each member's learned power in kW, from segments of one meter's history.

    Each segment is ``(running ids, duration_h, own_kwh)``: a stretch with a
    constant set of running members, and the own energy the meter measured over
    it. Segments where nobody runs, the window's edges included, set the
    baseline: the duration-weighted mean power then, or 0 without such time.
    It only keeps standby out of the weights and is not returned.

    Every other segment asks ``own_kwh / duration_h - baseline`` to be the sum
    of its running members' powers, weighted by its duration. That is a
    non-negative least-squares fit, solved on the accumulated normal equations
    with a small ridge term. A member that ran less than ``min_running_hours``
    stays in the fit, so its energy is not pushed onto its siblings, but its
    answer is ``None``: too little history to say.
    """
    segments = list(segments)
    idle_hours = sum(hours for running, hours, _ in segments if not running)
    idle_kwh = sum(kwh for running, _, kwh in segments if not running)
    baseline_kw = idle_kwh / idle_hours if idle_hours > 0 else 0.0

    ids = sorted({member for running, _, _ in segments for member in running})
    index = {member: position for position, member in enumerate(ids)}
    gram = [[0.0] * len(ids) for _ in ids]
    rhs = [0.0] * len(ids)
    for running, hours, kwh in segments:
        if not running or hours <= 0:
            continue
        target_kw = kwh / hours - baseline_kw
        columns = {index[member] for member in running}
        for row in columns:
            rhs[row] += hours * target_kw
            for column in columns:
                gram[row][column] += hours

    # Before the ridge, the diagonal is each member's running hours.
    running_hours = [gram[row][row] for row in range(len(ids))]
    ridge = _RIDGE * sum(running_hours)
    for row in range(len(ids)):
        gram[row][row] += ridge

    powers = non_negative_least_squares(gram, rhs)
    return {
        member: powers[index[member]]
        if running_hours[index[member]] >= min_running_hours
        else None
        for member in ids
    }


def running_level(
    state: Any, active_states: Collection[str], *, parent_switch: Any = None
) -> float | None:
    """How hard a member runs, from its signal's state; ``None`` while it does not.

    A member runs when its signal is active and its parent's switch is not known
    to be off. Its level is a light's brightness as a fraction of full, else 1.
    The one definition for the learning and the live split.
    """
    if not is_active_state(getattr(state, "state", None), active_states):
        return None
    if is_active_state(getattr(parent_switch, "state", None), ("off",)):
        return None
    brightness = light_brightness(state)
    return 1.0 if brightness is None else min(max(brightness / 255, 0.0), 1.0)


def light_brightness(state: Any) -> Any:
    """The brightness a light reports, 0-255; another entity's is not its level."""
    if not getattr(state, "entity_id", "").startswith("light."):
        return None
    return (getattr(state, "attributes", None) or {}).get("brightness")


def usable_members(
    learned: Mapping[str, Any] | None,
    entity_ids: Mapping[str, str],
    *,
    complete: bool,
) -> dict[str, dict[str, Any]]:
    """What a meter's stored result still says about its members, by member id.

    ``learned`` is one meter's entry of the store's ``shared_meters`` and
    ``entity_ids`` each current member's running signal. A result learned from
    another signal is about another device, and one estimated from the meter's
    energy holds only while the circuit is ``complete``. The config can change
    before a refit has run, so everybody who reads a stored result asks here.
    """
    stored = (learned or {}).get("members") or {}
    return {
        member: entry
        for member, entity_id in entity_ids.items()
        if (entry := stored.get(member)) is not None
        and entry["entity_id"] == entity_id
        and (complete or entry["source"] != "energy")
    }


def split_own_power(
    own_w: float,
    levels: Mapping[str, float | None],
    learned_w: Mapping[str, float],
    *,
    complete: bool,
    idle_w: float = 0.0,
) -> dict[str, float | None]:
    """``own_w`` shared among a meter's members, in W; ``None`` is unknown.

    ``levels`` has every member, ``None`` for one that does not run -- see
    :func:`running_level` -- and ``learned_w`` the power at full level of those
    that have learned it.

    On a ``complete`` circuit all of ``own_w`` goes to the members. Each keeps an
    equal part of the idle power, running or not, and the running ones get the
    rest by learned power times level, an unlearned one counting as the mean of
    the learned ones running. While nobody runs, everything is idle power.

    Otherwise something else may draw from the meter too: a running member gets
    what it has learned and no more, scaled down when ``own_w`` does not reach,
    and ``None`` when it has learned nothing.
    """
    running = {member: level for member, level in levels.items() if level is not None}
    if not complete:
        expected = {
            member: learned_w[member] * level
            for member, level in running.items()
            if member in learned_w
        }
        total = sum(expected.values())
        scale = own_w / total if total > own_w else 1.0
        return {
            member: 0.0
            if member not in running
            else expected[member] * scale
            if member in expected
            else None
            for member in levels
        }

    idle_w = min(idle_w, own_w) if running else own_w
    learned = [learned_w[member] for member in running if member in learned_w]
    mean_w = sum(learned) / len(learned) if learned else 0.0
    weights = {
        member: learned_w.get(member, mean_w) * level for member, level in running.items()
    }
    total = sum(weights.values())

    def active_w(member: str) -> float:
        if member not in running:
            return 0.0
        fraction = weights[member] / total if total > 0 else 1 / len(running)
        return (own_w - idle_w) * fraction

    return {member: idle_w / len(levels) + active_w(member) for member in levels}


def non_negative_least_squares(
    gram: list[list[float]], rhs: list[float]
) -> list[float]:
    """Minimise ``x·G·x/2 - b·x`` subject to ``x >= 0``, for a positive definite ``G``.

    Lawson and Hanson's active-set method on the normal equations. Coordinate
    descent would reach the same unique minimum in theory, but on members that
    always run together it creeps towards it by the ridge's factor per sweep,
    so it would stop far from equal weights. The active set solves each
    candidate set exactly instead, which with a handful of unknowns is a few
    small eliminations.
    """
    size = len(rhs)
    solution = [0.0] * size
    passive: set[int] = set()
    tolerance = 1e-12 * max((abs(value) for value in rhs), default=0.0)
    # Each pass adds one member; the cap only guards against float noise
    # re-adding one the inner loop just dropped.
    for _ in range(3 * size + 1):
        gradient = [
            rhs[row] - sum(gram[row][column] * solution[column] for column in range(size))
            for row in range(size)
        ]
        candidates = [
            row for row in range(size) if row not in passive and gradient[row] > tolerance
        ]
        if not candidates:
            break
        passive.add(max(candidates, key=gradient.__getitem__))
        while True:
            trial = _solve_on(gram, rhs, passive)
            if all(trial[row] > 0 for row in passive):
                break
            # Step from the current solution towards the trial as far as stays
            # feasible, then drop whichever members that step zeroes.
            step = min(
                solution[row] / (solution[row] - trial[row])
                if solution[row] > trial[row]
                else 0.0
                for row in passive
                if trial[row] <= 0
            )
            solution = [
                value + step * (trial[row] - value) for row, value in enumerate(solution)
            ]
            passive = {row for row in passive if solution[row] > 0}
            if not passive:
                trial = [0.0] * size
                break
        solution = trial
    return solution


def _solve_on(
    gram: list[list[float]], rhs: list[float], rows: set[int]
) -> list[float]:
    """``G·x = b`` restricted to ``rows``, zero elsewhere, by Gaussian elimination.

    ``G`` is positive definite (the ridge sees to that), so every pivot is
    positive and no pivoting is needed.
    """
    order = sorted(rows)
    matrix = [[gram[row][column] for column in order] + [rhs[row]] for row in order]
    size = len(order)
    for pivot in range(size):
        for below in range(pivot + 1, size):
            factor = matrix[below][pivot] / matrix[pivot][pivot]
            for column in range(pivot, size + 1):
                matrix[below][column] -= factor * matrix[pivot][column]
    values = [0.0] * size
    for pivot in reversed(range(size)):
        values[pivot] = (
            matrix[pivot][size]
            - sum(matrix[pivot][column] * values[column] for column in range(pivot + 1, size))
        ) / matrix[pivot][pivot]
    result = [0.0] * len(rhs)
    for position, row in enumerate(order):
        result[row] = values[position]
    return result
