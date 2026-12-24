"""When each live sensor publishes: at once from its own step, else on the first tick 30 s later (#411)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from _fakes import FakeConfigEntry, FakeHass, FakeState

from custom_components.helman import sensor as sensor_module

#: Seconds between ticks the time-stepped cases run at; 7 does not divide 30.
TICKS_S = (1, 5, 7)

BATTERY_SOURCE = "sensor.battery_remaining_energy"
NO_ESTIMATE = (None, "", None)


class _Published:
    """What a sensor published, on a clock the test moves."""

    def __init__(self, monkeypatch, sensor, states=None) -> None:
        self.now = 1000.0
        self.sensor = sensor
        self.hass = sensor.hass = FakeHass(states)
        #: ``(now, available, state, attributes)`` per write.
        self.writes: list[tuple] = []
        monkeypatch.setattr(
            sensor_module, "time", SimpleNamespace(monotonic=lambda: self.now)
        )
        monkeypatch.setattr(
            sensor,
            "async_write_ha_state",
            lambda: self.writes.append((self.now, *self.public())),
        )

    def public(self) -> tuple:
        sensor = self.sensor
        return sensor.available, sensor.native_value, sensor.extra_state_attributes

    def send(self, value) -> bool:
        """Send one tick's value; whether it was published.

        A suppressed tick leaves the public value and attributes as published.
        """
        writes = len(self.writes)
        before = self.public()
        self.sensor.update_value(value)
        published = len(self.writes) > writes
        assert published or self.public() == before
        return published

    def publish_offsets(self, tick_s: int, duration_s: int, value_at) -> list[int]:
        """Send ``value_at(tick number, now)`` every ``tick_s``; the offsets published at."""
        start = self.now
        offsets = []
        for tick in range(duration_s // tick_s + 1):
            self.now = start + tick * tick_s
            if self.send(value_at(tick, self.now)):
                offsets.append(tick * tick_s)
        return offsets


def _fallback_offsets(tick_s: int, duration_s: int) -> list[int]:
    """The first tick, then every first tick at least 30 s after the last publication."""
    gap = {1: 30, 5: 30, 7: 35}[tick_s]
    return list(range(0, duration_s + 1, gap))


def _untracked():
    return sensor_module.HelmanUnmeasuredPowerSensor(
        FakeConfigEntry(), "house", "sensor.house_power"
    )


def _share():
    return sensor_module.HelmanSharePowerSensor(
        FakeConfigEntry(), "klima-obyvak", "sensor.helman_share_power_klima_obyvak"
    )


def _consumer_total():
    return sensor_module.HelmanConsumptionTotalSensor(FakeConfigEntry())


def _supply_total():
    return sensor_module.HelmanProductionTotalSensor(FakeConfigEntry())


def _house():
    return sensor_module.HelmanHousePhasePowerSensor(FakeConfigEntry(), None)


def _house_l1():
    return sensor_module.HelmanHousePhasePowerSensor(FakeConfigEntry(), 1)


def _power(monkeypatch, make) -> _Published:
    return _Published(monkeypatch, make(), {"sensor.house_power": FakeState("5000")})


POWER_SENSORS = (_untracked, _share, _consumer_total, _supply_total, _house, _house_l1)


@pytest.mark.parametrize(
    ("makes", "first", "below", "step"),
    [
        # 5 W, however large the value.
        ((_untracked, _share), 100.0, 104.9, 105.0),
        ((_untracked, _share), 5000.0, 4995.1, 4995.0),
        # 10 W, or 2 % of the published value where that is more.
        ((_consumer_total, _supply_total), 100.0, 109.9, 110.0),
        ((_consumer_total, _supply_total), 5000.0, 5099.9, 5100.0),
        ((_consumer_total, _supply_total), 5000.0, 4900.1, 4900.0),
        # 20 W, or 2 %.
        ((_house, _house_l1), 100.0, 119.9, 120.0),
        ((_house, _house_l1), 5000.0, 5099.9, 5100.0),
        ((_house, _house_l1), 5000.0, 4900.1, 4900.0),
    ],
)
def test_power_publishes_at_once_from_its_step(
    monkeypatch, makes, first, below, step
) -> None:
    for make in makes:
        published = _power(monkeypatch, make)
        assert published.send(first)
        assert not published.send(below)
        assert published.send(step)
        assert published.sensor.native_value == round(step)


@pytest.mark.parametrize("make", POWER_SENSORS)
def test_power_none_and_back_publish_at_once(monkeypatch, make) -> None:
    published = _power(monkeypatch, make)
    assert published.send(400.0)
    assert published.send(None)
    assert not published.sensor.available
    assert not published.send(None)
    assert published.send(400.0)
    assert published.sensor.available


@pytest.mark.parametrize("tick_s", TICKS_S)
def test_power_small_changes_wait_or_add_up(monkeypatch, tick_s) -> None:
    for make in POWER_SENSORS:
        # Also an unchanged value.
        for drift_w in (0.0, 0.1):
            published = _power(monkeypatch, make)
            assert published.publish_offsets(
                tick_s, 105, lambda tick, _now: 200.0 + drift_w * tick
            ) == _fallback_offsets(tick_s, 105)

    # 8 W a tick against 20 W: every third tick, long before the 30 s.
    published = _power(monkeypatch, _house)
    assert published.publish_offsets(
        tick_s, 6 * tick_s, lambda tick, _now: 200.0 + 8 * tick
    ) == [0, 3 * tick_s, 6 * tick_s]


@pytest.mark.parametrize("tick_s", TICKS_S)
def test_untracked_power_follows_its_parent_s_availability_on_the_fallback(
    monkeypatch, tick_s
) -> None:
    published = _power(monkeypatch, _untracked)
    start = published.now

    def unchanged_value(_tick, now):
        parent = "unavailable" if 0 < now - start < 40 else "5000"
        published.hass.states.set("sensor.house_power", FakeState(parent))
        return 200.0

    published.publish_offsets(tick_s, 70, unchanged_value)
    assert [(now - start, available) for now, available, *_ in published.writes] == list(
        zip(_fallback_offsets(tick_s, 70), (True, False, True), strict=True)
    )


def test_share_sensor_takes_the_tree_s_entity_id_and_a_translated_name() -> None:
    sensor = _share()
    assert sensor.entity_id == "sensor.helman_share_power_klima_obyvak"
    assert sensor.unique_id == "helman-entry_share_power_klima-obyvak"
    assert sensor.translation_key == "share_power"


def _battery(monkeypatch) -> _Published:
    return _Published(
        monkeypatch,
        sensor_module.HelmanBatteryTimeSensor(
            FakeConfigEntry(), [BATTERY_SOURCE], "discharging"
        ),
        {BATTERY_SOURCE: FakeState("5")},
    )


def _estimate(minutes: float, now: float, target_soc: int = 10) -> tuple:
    """An estimate whose ``target_time`` names the finish time, as the tracker's does."""
    return minutes, f"finish {now + minutes * 60:.1f}", target_soc


@pytest.mark.parametrize(
    ("first", "below", "step"),
    [
        # A minute while 5 % of the remaining time is less.
        (10.0, 10.9, 11.0),
        (11.0, 10.1, 10.0),
        # 5 % of the smaller remaining time, growing and shrinking.
        (100.0, 104.9, 105.0),
        (105.0, 100.1, 100.0),
        # Months to hours, as when the load jumps.
        (130_000.0, 125_000.0, 300.0),
    ],
)
def test_battery_estimate_publishes_at_once_from_its_step(
    monkeypatch, first, below, step
) -> None:
    published = _battery(monkeypatch)
    assert published.send(_estimate(first, published.now))
    assert not published.send(_estimate(below, published.now))
    minutes, target_time, target_soc = _estimate(step, published.now)
    assert published.send((minutes, target_time, target_soc))
    assert published.public() == (
        True, step, {"target_time": target_time, "target_soc": target_soc}
    )


@pytest.mark.parametrize("tick_s", TICKS_S)
def test_battery_estimate_small_moves_wait_or_add_up(monkeypatch, tick_s) -> None:
    # A steady countdown: the minutes fall on every tick, the finish time stands still.
    published = _battery(monkeypatch)
    finish = published.now + 600 * 60
    assert published.publish_offsets(
        tick_s, 105, lambda _tick, now: _estimate((finish - now) / 60, now)
    ) == _fallback_offsets(tick_s, 105)

    # The finish time slips 25 s a tick against a minute: every third tick.
    published = _battery(monkeypatch)
    finish = published.now + 10 * 60
    assert published.publish_offsets(
        tick_s, 6 * tick_s,
        lambda tick, now: _estimate((finish + 25 * tick - now) / 60, now),
    ) == [0, 3 * tick_s, 6 * tick_s]


def test_battery_estimate_publishes_other_changes_at_once(monkeypatch) -> None:
    published = _battery(monkeypatch)
    assert published.send(NO_ESTIMATE)
    assert not published.send(NO_ESTIMATE)
    assert published.send(_estimate(100.0, published.now))
    assert published.send(_estimate(100.0, published.now, target_soc=20))
    assert published.send(NO_ESTIMATE)

    # Idle → unavailable → idle: the estimate itself stays the same.
    published.hass.states.set(BATTERY_SOURCE, FakeState("unavailable"))
    assert published.send(NO_ESTIMATE)
    assert not published.send(NO_ESTIMATE)
    published.hass.states.set(BATTERY_SOURCE, FakeState("5"))
    assert published.send(NO_ESTIMATE)
    assert [available for _now, available, *_ in published.writes[-3:]] == [
        True, False, True
    ]


def _ratio(monkeypatch) -> _Published:
    return _Published(
        monkeypatch, sensor_module.HelmanSourceRatioSensor(FakeConfigEntry(), "solar")
    )


@pytest.mark.parametrize(
    ("first", "below", "step"),
    [
        (50.0, 50.9, 51.0),
        # 1.0 only once the difference is rounded: 4.1 - 3.1 is 0.999…
        (3.1, 4.0, 4.1),
        (100.0, 99.1, 99.0),
        # Leaving and reaching 0.0, as published: 0.04 still reads 0.0.
        (0.0, 0.04, 0.1),
        (0.5, 0.1, 0.04),
    ],
)
def test_ratio_publishes_at_once_from_its_step(monkeypatch, first, below, step) -> None:
    published = _ratio(monkeypatch)
    assert published.send(first)
    assert not published.send(below)
    assert published.send(step)
    assert published.sensor.native_value == round(step, 1)


@pytest.mark.parametrize("tick_s", TICKS_S)
def test_ratio_small_changes_wait_or_add_up(monkeypatch, tick_s) -> None:
    published = _ratio(monkeypatch)
    assert published.publish_offsets(
        tick_s, 105, lambda tick, _now: 50.0 + 0.01 * tick
    ) == _fallback_offsets(tick_s, 105)

    published = _ratio(monkeypatch)
    assert published.publish_offsets(
        tick_s, 6 * tick_s, lambda tick, _now: 50.0 + 0.4 * tick
    ) == [0, 3 * tick_s, 6 * tick_s]
