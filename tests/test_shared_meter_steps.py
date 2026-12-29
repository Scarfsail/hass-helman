"""Learning what each device draws from the steps its circuit's meter makes.

Each circuit is a ``FakeCircuit``: lights and other loads at known powers, and
the meter's readings they add up to.
"""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone

import pytest

from _fakes import FakeCircuit
from custom_components.helman.shared_meter_steps import (
    idle_power_w,
    known_spans,
    learn_from_steps,
    own_power_pieces,
    read_member,
)
from custom_components.helman.training.device_stats import power_pieces

START = datetime(2026, 3, 20, tzinfo=timezone.utc)
HOUR = 3600
#: How far apart the tests switch things: wider than an event's two windows.
APART = 600


def _pieces(states, end):
    return power_pieces(states, "default", START, end)


def _learn(circuit, lights, *, hours=24, gaps=(), switch=None):
    end = START + timedelta(hours=hours)
    return learn_from_steps(
        _pieces(circuit.power(gaps=gaps), end),
        {key: read_member(states, ("on",), START, end) for key, states in lights.items()},
        None
        if switch is None
        else known_spans(switch, lambda state: state.state == "on", START, end),
    )


def _blink(times, *, since=APART, level=True):
    """On and off ``times`` times, every change on its own."""
    return [
        (since + index * APART, level if index % 2 == 0 else 0) for index in range(2 * times)
    ]


def test_a_clean_light_learns_its_power():
    circuit = FakeCircuit(START)
    circuit.load((0, 35))
    light = circuit.light(60, (0, 0), *_blink(4))

    result = _learn(circuit, {"light": light})["light"]

    assert result.kw == pytest.approx(0.06, abs=1e-4)
    assert result.changes == 8
    assert result.together_with == ()


def test_a_light_is_learned_beside_a_computer():
    # The computer's draw wanders by tens of watts and jumps now and then.
    noise = random.Random(936)
    circuit = FakeCircuit(START)
    circuit.load(*((at, 120 + noise.gauss(0, 6)) for at in range(0, 24 * HOUR, 11)))
    circuit.load(*((at, noise.choice((0, 0, 90))) for at in range(0, 24 * HOUR, 1700)))
    light = circuit.light(40, (0, 0), *_blink(40))

    result = _learn(circuit, {"light": light})["light"]

    assert result.kw == pytest.approx(0.04, abs=0.003)
    assert result.changes > 40


def test_a_light_that_moves_the_meter_by_nothing_is_not_learned():
    # On while the computer is, which draws a different power each time.
    circuit = FakeCircuit(START)
    circuit.load((0, 0), *((300 + index * 2 * APART, 139 * (index % 2 == 0)) for index in range(8)))
    light = circuit.light(0, (0, 0), *_blink(4))

    result = _learn(circuit, {"light": light})["light"]

    assert result.kw is None
    assert result.evidence >= 4
    assert result.changes == 8


def test_a_load_on_the_same_power_strip_is_not_taken_for_the_light():
    # The strip wakes the light and an amplifier, and the light is set a moment
    # later; it never switches on its own.
    circuit = FakeCircuit(START)
    states, amplifier = [(0, None)], [(0, 0)]
    for index in range(8):
        on = APART + index * 2 * APART
        states += [(on, True), (on + 30, 0), (on + 60, True), (on + APART, None)]
        amplifier += [(on, 120), (on + APART, 0)]
    circuit.load(*amplifier)
    light = circuit.light(10, *states)

    result = _learn(circuit, {"light": light})["light"]

    assert result.kw is None
    assert result.changes == 0


def test_a_member_just_back_is_not_taken_into_anothers_event():
    # The same strip, with a device beside it that is switched at the same time.
    circuit = FakeCircuit(START)
    switched = _blink(4)
    device = circuit.light(20, (0, 0), *((at + 2, level) for at, level in switched))
    states, amplifier = [(0, None)], [(0, 0)]
    for at, on in switched:
        states += [(at, 0), (at + 2, True)] if on else [(at, None)]
        amplifier.append((at + 2, 100 if on else 0))
    circuit.load(*amplifier)
    light = circuit.light(10, *states)

    result = _learn(circuit, {"device": device, "light": light})

    assert [member.kw for member in result.values()] == [None, None]
    assert [member.evidence for member in result.values()] == [0, 0]


def test_a_light_switched_well_after_it_was_back_is_learned():
    # Back 150 s before every change, and away for a moment after it: both within
    # the event's windows, but the change itself counts.
    circuit = FakeCircuit(START)
    states = [(0, 0)]
    for at, level in _blink(4):
        states += [(at - 160, None), (at - 150, not level), (at, level)]
        states += [(at + 20, None), (at + 30, level)]
    light = circuit.light(60, *states)

    result = _learn(circuit, {"light": light})["light"]

    assert result.kw == pytest.approx(0.06, abs=1e-4)
    assert result.changes == 8


def test_a_dead_light_does_not_stop_its_circuit_from_learning():
    circuit = FakeCircuit(START)
    light = circuit.light(60, (0, 0), *_blink(4))
    # One is away all day, the other just before every change, and off after it.
    dead = circuit.light(40, (0, None))
    flaky = circuit.light(
        40,
        (0, 0),
        *(state for at, _ in _blink(4) for state in ((at - 20, None), (at - 10, 0))),
    )

    result = _learn(circuit, {"light": light, "dead": dead, "flaky": flaky})

    assert result["light"].kw == pytest.approx(0.06, abs=1e-4)
    assert result["light"].changes == 8


def test_a_dimmed_light_learns_its_power_at_full_brightness():
    # Set to 60 % in the evening, and dimmed to 4 % by the time it goes off:
    # those steps are near 0 W and say nothing.
    circuit = FakeCircuit(START)
    levels = [(0, 0)]
    for index in range(6):
        on = APART + index * 4 * APART
        levels += [(on, 0.6), (on + APART, 0.2), (on + 2 * APART, 0.04), (on + 3 * APART, 0)]
    light = circuit.light(50, *levels)
    end = START + timedelta(hours=24)

    result = _learn(circuit, {"light": light})["light"]

    assert result.kw == pytest.approx(0.05, abs=1e-4)
    assert result.changes == 6
    assert read_member(light, ("on",), START, end).dimmable


def test_only_a_light_is_dimmable():
    # A switch that has a brightness of its own is learned at level 1.
    circuit = FakeCircuit(START)
    states = circuit.light(50, (0, 0), (APART, 0.2))
    for state in states:
        state.entity_id = "switch.display"
    member = read_member(states, ("on",), START, START + timedelta(hours=1))

    assert not member.dimmable
    assert [level for _, _, level in member.levels] == [0.0, 1.0]


def test_two_lights_always_switched_together_share_their_power_evenly():
    circuit = FakeCircuit(START)
    first = circuit.light(62, (0, 0), *_blink(5))
    second = circuit.light(20, (0, 0), *((at + 2, level) for at, level in _blink(5)))

    result = _learn(circuit, {"first": first, "second": second})

    assert result["first"].kw == result["second"].kw == pytest.approx(0.041, abs=1e-4)
    assert result["first"].together_with == ("second",)
    assert result["second"].together_with == ("first",)


def test_three_changes_apart_tell_two_lights_from_each_other():
    circuit = FakeCircuit(START)
    # The first alone goes off, on and off again after the ones they share.
    alone = [(8 * HOUR + index * APART, bool(index % 2)) for index in range(3)]
    together = [*_blink(5), (7 * HOUR, True)]
    first = circuit.light(62, (0, 0), *together, *alone)
    second = circuit.light(20, (0, 0), *together)

    result = _learn(circuit, {"first": first, "second": second})

    assert result["first"].kw == pytest.approx(0.062, abs=1e-3)
    assert result["second"].kw == pytest.approx(0.02, abs=1e-3)
    assert result["first"].together_with == ()


def test_two_that_alternate_are_not_told_from_a_third_by_it():
    # Four times one goes off as the other comes on, then all three switch. In
    # between, the one still on goes off unseen, in a gap of the meter.
    circuit = FakeCircuit(START)
    together = _blink(4, since=6 * APART)
    first = circuit.light(30, (0, 0), *_blink(2), *together)
    second = circuit.light(
        30, (0, True), *((at, not level) for at, level in _blink(2)), (5 * APART, 0), *together
    )
    third = circuit.light(30, (0, 0), *together)

    result = _learn(
        circuit,
        {"first": first, "second": second, "third": third},
        gaps=((5 * APART - 30, 5 * APART + 30),),
    )

    assert [member.kw for member in result.values()] == pytest.approx([0.03] * 3, abs=1e-4)


def test_a_member_is_not_accepted_on_its_partners_evidence():
    circuit = FakeCircuit(START)
    # Both three times, and the first alone twice.
    first = circuit.light(30, (0, 0), *_blink(2), (5 * APART, True))
    second = circuit.light(30, (0, 0), *_blink(1), (5 * APART, True))

    result = _learn(circuit, {"first": first, "second": second})

    assert result["first"].kw == pytest.approx(0.03, abs=1e-4)
    assert result["first"].together_with == ("second",)
    assert result["second"].kw is None
    assert result["second"].evidence == pytest.approx(3)


def test_two_equal_lights_that_alternate_are_not_learned():
    circuit = FakeCircuit(START)
    first = circuit.light(40, (0, 0), *_blink(6))
    second = circuit.light(40, (0, True), *((at, not level) for at, level in _blink(6)))

    result = _learn(circuit, {"first": first, "second": second})

    assert [member.kw for member in result.values()] == [None, None]
    assert [member.evidence for member in result.values()] == [0, 0]


@pytest.mark.parametrize("broken", ("gap", "parent switch"))
def test_an_event_without_a_clean_look_at_the_meter_is_skipped(broken):
    circuit = FakeCircuit(START)
    light = circuit.light(60, (0, 0), *_blink(4))
    # Within the minute before the first change, and after the second.
    spans = ((APART - 40, APART - 30), (2 * APART + 20, 2 * APART + 30))
    switch = FakeCircuit(START).light(
        0, (0, True), *(change for start, end in spans for change in ((start, 0), (end, True)))
    )

    result = _learn(
        circuit,
        {"light": light},
        gaps=spans if broken == "gap" else (),
        switch=switch if broken == "parent switch" else None,
    )["light"]

    assert result.changes == 6
    assert result.kw == pytest.approx(0.06, abs=1e-4)


def test_own_power_leaves_out_the_metered_children_and_their_gaps():
    circuit, heater = FakeCircuit(START), FakeCircuit(START)
    circuit.load((0, 1000), (HOUR, 700))
    heater.load((0, 600))
    end = START + timedelta(hours=2)

    own = own_power_pieces(
        _pieces(circuit.power(), end), [_pieces(heater.power(gaps=((60, 120),)), end)]
    )

    assert {watts for _, _, watts in own} == {400, 100}
    assert sum((stop - start for start, stop, _ in own), timedelta()) == timedelta(
        hours=2, seconds=-60
    )


def test_idle_power_ignores_the_time_the_circuit_is_off_or_a_member_unknown():
    # 16 W at rest, 150 W while the door moves, 0 W with the breaker off for
    # most of the day.
    circuit = FakeCircuit(START)
    circuit.load((0, 16), (2 * HOUR, 0), (20 * HOUR, 16))
    door = circuit.light(134, (0, 0), (HOUR, True), (HOUR + 30, 0), (21 * HOUR, None))
    breaker = FakeCircuit(START).light(0, (0, True), (2 * HOUR, 0), (20 * HOUR, True))
    end = START + timedelta(hours=24)
    member = read_member(door, ("on",), START, end)
    on = known_spans(breaker, lambda state: state.state == "on", START, end)

    assert idle_power_w(_pieces(circuit.power(), end), [member], on) == 16
    assert idle_power_w(_pieces(circuit.power(), end), [member], None) == 0


@pytest.mark.parametrize(
    ("watts", "hours", "expected"), ((-3, 2, 0.0), (16, 0.9, None)), ids=("negative", "too short")
)
def test_idle_power_is_never_negative_and_needs_an_hour(watts, hours, expected):
    circuit = FakeCircuit(START)
    circuit.load((0, watts))
    end = START + timedelta(hours=hours)
    member = read_member(circuit.light(0, (0, 0)), ("on",), START, end)

    assert idle_power_w(_pieces(circuit.power(), end), [member], None) == expected
