from __future__ import annotations

import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

from custom_components.helman import shared_meter_fit as recorder_module
from custom_components.helman.controllables.config import (
    share_energy_entity_id,
    share_power_entity_id,
)
from custom_components.helman.training import appliance_energy as appliance_energy_module
from _fakes import (
    DISHWASHER_ENERGY,
    DISHWASHER_KWH,
    DISHWASHER_POWER,
    DISHWASHER_SWITCH,
    KITCHEN_ENERGY,
    KITCHEN_OWN_KW,
    KITCHEN_POWER,
    KITCHEN_REMAINDER_KWH,
    FakeCircuit,
    FakeHass,
    FakeRecorder,
    kitchen_config,
    learned_member,
)

ApplianceEnergyTrainingJob = appliance_energy_module.ApplianceEnergyTrainingJob
ApplianceEnergyTrainingRequest = appliance_energy_module.ApplianceEnergyTrainingRequest
DeviceSubject = appliance_energy_module.DeviceSubject
SharedMeterMember = appliance_energy_module.SharedMeterMember
SharedMeter = appliance_energy_module.SharedMeter
read_request = appliance_energy_module.read_appliance_energy_training_request

#: The zone ``conftest`` pins Home Assistant to, where the days are counted.
TZ = ZoneInfo("Europe/Prague")
#: The run's reference time: a one-day lookback is exactly local 2026-03-20.
NOW = datetime(2026, 3, 21, 0, 0, tzinfo=TZ)
_SHARED_METER = "sensor.jistic_klimatizace_energy"


def _metered(
    key: str,
    *,
    controllable_id: str | None = None,
    switch: str | None = None,
    power: str | None = None,
    history_average: bool = False,
    lookback_days: int = 1,
):
    """A device with its own meter, keyed by it."""
    return DeviceSubject(
        device_key=key,
        controllable_id=controllable_id,
        power_entity_id=power,
        running_signal=(switch, "switch") if switch is not None else None,
        lookback_days=lookback_days,
        history_average=history_average,
    )


def _share(device_id: str) -> str:
    """A meterless child's share-energy sensor."""
    return share_energy_entity_id(device_id)


def _child(
    device_id: str,
    *,
    history_average: bool = False,
    lookback_days: int = 1,
    power: bool = False,
):
    """A meterless child, keyed by its share-energy sensor, run by its switch."""
    return DeviceSubject(
        device_key=_share(device_id),
        controllable_id=device_id,
        power_entity_id=share_power_entity_id(device_id) if power else None,
        running_signal=(f"switch.{device_id}", "switch"),
        lookback_days=lookback_days,
        history_average=history_average,
    )


def _shared(*children, metered_children=(), **options):
    return SharedMeter(
        tuple(
            SharedMeterMember.for_signal(
                child.controllable_id, f"switch.{child.controllable_id}", "switch"
            )
            for child in children
        ),
        tuple(metered_children),
        **options,
    )


def _powers(section, meter=_SHARED_METER):
    """What a stored meter taught: each member's kW and where it came from."""
    return {
        key: (member["kw"], member["source"])
        for key, member in section["shared_meters"][meter]["members"].items()
    }


class _FakeStore:
    def __init__(self) -> None:
        self.section: dict | None = None
        self.writes: list[str] = []

    @property
    def appliance_energy(self) -> dict | None:
        return self.section

    async def async_record_appliance_energy(
        self,
        *,
        data,
        fingerprint,
        trained_at,
        last_outcome,
        failed_appliances,
        shared_meters,
        devices,
    ) -> None:
        self.section = {
            "data": data,
            "fingerprint": fingerprint,
            "trained_at": trained_at,
            "last_outcome": last_outcome,
            "error_reason": None,
            "failed_appliances": failed_appliances,
            "shared_meters": shared_meters,
            "devices": devices,
        }
        self.writes.append(last_outcome)

    async def async_record_appliance_energy_failure(
        self, *, last_outcome, error_reason, attempted_at
    ) -> None:
        previous = self.section or {}
        self.section = {
            **{key: previous.get(key) for key in ("data", "fingerprint", "trained_at")},
            "last_outcome": last_outcome,
            "error_reason": error_reason,
        }
        self.writes.append(last_outcome)


class _FakeRecorder:
    """Stands in for the one history read per entity: canned states, every call kept.

    A meter comes back with ``kWh`` as its unit, a power sensor with ``W`` and
    anything else with none, as the live states would give them.
    """

    def __init__(self, states: dict[str, list], *, error_ids=()) -> None:
        self._states = states
        self._error_ids = set(error_ids)
        self.calls: list[str] = []

    async def __call__(
        self, _hass, entity_id, _start, _end, *, with_unit=False, with_brightness=False
    ):
        self.calls.append(entity_id)
        if entity_id in self._error_ids:
            raise RuntimeError("recorder is down")
        unit = "W" if "power" in entity_id else "kWh"
        return self._states.get(entity_id, []), unit if with_unit else None


def _at(hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 3, 20, hour, minute, tzinfo=TZ)


def _switch(*changes: tuple[str, int]) -> list[SimpleNamespace]:
    return [
        SimpleNamespace(state=state, last_updated=_at(hour)) for state, hour in changes
    ]


def _meter_readings(*readings: tuple[float, int]) -> list[SimpleNamespace]:
    return [
        SimpleNamespace(
            state=str(value),
            attributes={"unit_of_measurement": "kWh"},
            last_updated=_at(hour),
        )
        for value, hour in readings
    ]


def _power(*readings: tuple[float, int]) -> list[SimpleNamespace]:
    return [
        SimpleNamespace(state=str(value), last_updated=_at(hour))
        for value, hour in readings
    ]


class ApplianceEnergyTrainingJobTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        patcher = patch.object(appliance_energy_module.dt_util, "now", return_value=NOW)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _install(self, recorder: _FakeRecorder) -> _FakeRecorder:
        patcher = patch.object(recorder_module, "read_entity_history", recorder)
        patcher.start()
        self.addCleanup(patcher.stop)
        return recorder

    def _make_job(self, store, subjects, *, on_trained=None, shared_meters=None):
        return ApplianceEnergyTrainingJob(
            FakeHass(),
            store,
            read_request=lambda: ApplianceEnergyTrainingRequest(
                subjects=tuple(subjects), shared_meters=shared_meters or {}
            ),
            on_trained=on_trained,
        )

    async def test_a_shared_meter_is_split_among_the_members_running(self) -> None:
        """Both run for the first hour, only A for the second.

        A alone draws 1 kW and both 1.5 kW, so on a complete circuit B is worth
        0.5 kW, which the live split hands the shared hour out by. Each one's
        figures come from its share sensors, which accumulated exactly that
        split: A learns (1 + 1) / 2 h and B 0.5 / 1 h.
        """
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.ac-a": _switch(("off", 0), ("on", 10), ("off", 12)),
                    "switch.ac-b": _switch(("off", 0), ("on", 10), ("off", 11)),
                    _SHARED_METER: _meter_readings((0.0, 10), (1.5, 11), (2.5, 12)),
                    _share("ac-a"): _meter_readings((0.0, 10), (1.0, 11), (2.0, 12)),
                    _share("ac-b"): _meter_readings((0.0, 10), (0.5, 11), (0.5, 12)),
                    share_power_entity_id("ac-a"): _power((0, 0), (1000, 10), (0, 12)),
                    share_power_entity_id("ac-b"): _power((0, 0), (500, 10), (0, 11)),
                }
            )
        )
        a = _child("ac-a", history_average=True, power=True)
        b = _child("ac-b", history_average=True, power=True)
        job = self._make_job(
            store, [a, b], shared_meters={_SHARED_METER: _shared(a, b, complete=True)}
        )

        outcome = await job.async_train()

        self.assertEqual(outcome, "estimates_trained")
        self.assertEqual(store.section["data"], {"ac-a": 1.0, "ac-b": 0.5})
        self.assertEqual(
            _powers(store.section), {"ac-a": (1.0, "energy"), "ac-b": (0.5, "energy")}
        )
        self.assertEqual(store.section["devices"][_share("ac-a")]["running_kw"], 1.0)
        self.assertEqual(store.section["devices"][_share("ac-b")]["running_kw"], 0.5)

    async def test_the_kitchen_dishwasher_learns_its_share_and_the_circuit_its_total(
        self,
    ) -> None:
        """The dishwasher's record is its 1 kWh, the circuit's its 1.3 kWh total,
        so 0.3 kWh is what the dishwasher leaves of it."""
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    KITCHEN_ENERGY: _meter_readings((0.0, 0), (0.0, 10), (KITCHEN_OWN_KW, 11), (KITCHEN_OWN_KW, 23)),
                    KITCHEN_POWER: _power((0, 0), (KITCHEN_OWN_KW * 1000, 10), (0, 11)),
                    DISHWASHER_SWITCH: _switch(("off", 0), ("on", 10), ("off", 11)),
                    DISHWASHER_ENERGY: _meter_readings((0.0, 0), (0.0, 10), (DISHWASHER_KWH, 11), (DISHWASHER_KWH, 23)),
                    DISHWASHER_POWER: _power((0, 0), (DISHWASHER_KWH * 1000, 10), (0, 11)),
                }
            )
        )
        request = read_request(kitchen_config(), [])
        self.assertEqual(
            [(subject.device_key, subject.power_entity_id) for subject in request.subjects],
            [(KITCHEN_ENERGY, KITCHEN_POWER), (DISHWASHER_ENERGY, DISHWASHER_POWER)],
        )
        job = ApplianceEnergyTrainingJob(FakeHass(), store, read_request=lambda: request)

        await job.async_train()

        devices = store.section["devices"]
        dishwasher = devices[DISHWASHER_ENERGY]["daily_kwh"]["mean"]
        self.assertEqual(dishwasher, DISHWASHER_KWH)
        self.assertEqual(devices[DISHWASHER_ENERGY]["running_kw"], DISHWASHER_KWH)
        self.assertAlmostEqual(
            devices[KITCHEN_ENERGY]["daily_kwh"]["mean"] - dishwasher, KITCHEN_REMAINDER_KWH
        )

    async def test_a_non_schedulable_metered_device_and_a_passive_child_get_records(
        self,
    ) -> None:
        """Neither is on ``history_average``, yet both learn their usage.

        The fridge meters itself and reports its power; the pump is a passive
        meterless child of the breaker. Neither goes into ``data``.
        """
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "sensor.fridge_energy": _meter_readings((0.0, 0), (1.0, 12), (2.0, 23)),
                    "sensor.fridge_power": _power((0, 0), (100, 10), (0, 12)),
                    "switch.pump": _switch(("off", 0), ("on", 10), ("off", 11)),
                    _SHARED_METER: _meter_readings((0.0, 0), (0.0, 10), (0.4, 11), (0.4, 23)),
                    _share("pump"): _meter_readings((0.0, 0), (0.0, 10), (0.4, 11), (0.4, 23)),
                    share_power_entity_id("pump"): _power((0, 0), (400, 10), (0, 11)),
                }
            )
        )
        fridge = _metered("sensor.fridge_energy", power="sensor.fridge_power")
        # Not a learner, so the default window, as the request gives it.
        pump = _child("pump", power=True, lookback_days=30)
        job = self._make_job(
            store, [fridge, pump], shared_meters={_SHARED_METER: _shared(pump)}
        )

        outcome = await job.async_train()

        self.assertEqual(outcome, "estimates_trained")
        self.assertEqual(store.section["data"], {})
        self.assertEqual(store.section["failed_appliances"], {})
        fridge_record = store.section["devices"]["sensor.fridge_energy"]
        self.assertEqual(fridge_record["daily_kwh"]["mean"], 2.0)
        self.assertEqual(fridge_record["running_kw"], 0.1)
        self.assertNotIn("on_kwh_per_hour", fridge_record)
        pump_record = store.section["devices"][_share("pump")]
        self.assertEqual(pump_record["running_kw"], 0.4)
        self.assertEqual(pump_record["on_kwh_per_hour"], 0.4)

    async def test_the_estimate_is_the_records_switch_on_figure(self) -> None:
        """On 10:00-12:00 over 3 kWh: 1.5 kWh per switched-on hour."""
        switch = _switch(("off", 0), ("on", 10), ("off", 12))
        meter = _meter_readings((0.0, 0), (0.0, 10), (3.0, 12), (3.0, 23))
        store = _FakeStore()
        self._install(
            _FakeRecorder({"switch.dishwasher": switch, "sensor.dishwasher_energy": meter})
        )
        dishwasher = _metered(
            "sensor.dishwasher_energy",
            controllable_id="dishwasher",
            switch="switch.dishwasher",
            history_average=True,
        )

        await self._make_job(store, [dishwasher]).async_train()

        self.assertEqual(store.section["data"], {"dishwasher": 1.5})
        self.assertEqual(
            store.section["devices"]["sensor.dishwasher_energy"]["on_kwh_per_hour"], 1.5
        )

    async def test_a_meter_owning_appliance_gets_a_lone_estimate(self) -> None:
        """A boiler that owns the meter its pump shares is a metered device.

        It learns from its whole meter by its own switch -- never routed into
        the shared split it is no member of, which left it with no history.
        """
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.boiler": _switch(("off", 0), ("on", 10), ("off", 12)),
                    "switch.pump": _switch(("off", 0)),
                    _SHARED_METER: _meter_readings((0.0, 0), (0.0, 10), (4.0, 12), (4.0, 23)),
                    _share("pump"): _meter_readings((0.0, 0), (0.0, 23)),
                }
            )
        )
        boiler = _metered(
            _SHARED_METER,
            controllable_id="boiler",
            switch="switch.boiler",
            history_average=True,
        )
        pump = _child("pump")
        job = self._make_job(
            store, [boiler, pump], shared_meters={_SHARED_METER: _shared(pump)}
        )

        await job.async_train()

        self.assertEqual(store.section["data"], {"boiler": 2.0})
        self.assertEqual(store.section["failed_appliances"], {})

    async def test_a_childs_record_is_read_from_its_share_energy_sensor(self) -> None:
        """Not from its parent's meter: the 0.4 kWh its share sensor accumulated."""
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.pump": _switch(("off", 0), ("on", 10), ("off", 11)),
                    _SHARED_METER: _meter_readings((0.0, 0), (0.0, 10), (5.0, 11), (5.0, 23)),
                    _share("pump"): _meter_readings((0.0, 0), (0.0, 10), (0.4, 11), (0.4, 23)),
                }
            )
        )
        pump = _child("pump")
        job = self._make_job(store, [pump], shared_meters={_SHARED_METER: _shared(pump)})

        await job.async_train()

        self.assertEqual(
            store.section["devices"][_share("pump")]["daily_kwh"],
            {"mean": 0.4, "median": 0.4, "min": 0.4, "max": 0.4, "days": 1},
        )

    async def test_a_metered_devices_runs_begin_where_its_signal_does(self) -> None:
        """Power goes back to midnight, the switch only to 06:00: the 18 h
        observed hold one run, which is 1.33 a day, not 1."""
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "sensor.heater_energy": _meter_readings((0.0, 0), (1.0, 11), (1.0, 23)),
                    "sensor.heater_power": _power((0, 0), (1000, 10), (0, 11)),
                    "switch.heater": _switch(("off", 6), ("on", 10), ("off", 11)),
                }
            )
        )
        heater = _metered(
            "sensor.heater_energy", power="sensor.heater_power", switch="switch.heater"
        )

        await self._make_job(store, [heater]).async_train()

        self.assertEqual(
            store.section["devices"]["sensor.heater_energy"]["runs_per_day"], 1.3333
        )

    async def test_a_meter_without_history_records_no_zero_days(self) -> None:
        """No meter rows at all is no evidence the pump idled: it learns
        nothing new, and keeps what it learned before."""
        store = _FakeStore()
        previous = {"daily_kwh": {"mean": 0.4, "median": 0.4, "min": 0.4, "max": 0.4, "days": 1}}
        store.section = {"data": {}, "fingerprint": "old", "devices": {_share("pump"): previous}}
        self._install(
            _FakeRecorder({"switch.pump": _switch(("off", 0), ("on", 10), ("off", 11))})
        )
        pump = _child("pump")
        job = self._make_job(store, [pump], shared_meters={_SHARED_METER: _shared(pump)})

        outcome = await job.async_train()

        self.assertEqual(outcome, "no_history")
        self.assertEqual(store.section["devices"], {_share("pump"): previous})

    async def test_a_meterless_child_keeps_its_record_stored_under_its_id(self) -> None:
        """Before it read its share-energy sensor a meterless child's record
        was keyed by its id: until the sensor's history answers, that record is
        carried over under the new key."""
        store = _FakeStore()
        previous = {"daily_kwh": {"mean": 0.4, "median": 0.4, "min": 0.4, "max": 0.4, "days": 1}}
        store.section = {"data": {}, "fingerprint": "old", "devices": {"pump": previous}}
        self._install(
            _FakeRecorder({"switch.pump": _switch(("off", 0), ("on", 10), ("off", 11))})
        )
        pump = _child("pump")
        job = self._make_job(store, [pump], shared_meters={_SHARED_METER: _shared(pump)})

        await job.async_train()

        self.assertEqual(store.section["devices"], {_share("pump"): previous})

    async def test_a_metered_device_without_history_keeps_its_record(self) -> None:
        store = _FakeStore()
        previous = {"daily_kwh": {"mean": 2.0, "median": 2.0, "min": 2.0, "max": 2.0, "days": 1}}
        store.section = {
            "data": {},
            "fingerprint": "old",
            "devices": {"sensor.fridge_energy": previous},
        }
        self._install(_FakeRecorder({}))
        fridge = _metered("sensor.fridge_energy", power="sensor.fridge_power")

        await self._make_job(store, [fridge]).async_train()

        self.assertEqual(store.section["devices"], {"sensor.fridge_energy": previous})
        self.assertEqual(
            store.section["failed_appliances"],
            {"sensor.fridge_energy": "no usable history"},
        )

    async def test_an_estimate_that_rounds_to_nothing_is_a_failure(self) -> None:
        """Stored, a 0.0 would be dropped on adoption without a word; listed
        as failed, the appliance's fixed fallback is visible."""
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.dishwasher": _switch(("off", 0), ("on", 1), ("off", 23)),
                    "sensor.dishwasher_energy": _meter_readings(
                        (0.0, 0), (0.0, 1), (0.00001, 23)
                    ),
                }
            )
        )
        dishwasher = _metered(
            "sensor.dishwasher_energy",
            controllable_id="dishwasher",
            switch="switch.dishwasher",
            history_average=True,
        )

        await self._make_job(store, [dishwasher]).async_train()

        self.assertEqual(store.section["data"], {})
        self.assertEqual(
            store.section["failed_appliances"],
            {"dishwasher": "non-positive estimate: 0.0"},
        )

    async def test_every_entity_is_read_exactly_once(self) -> None:
        """The heater's meter is a device of its own and the breaker's metered
        child; its switch is its signal. Each is still read once."""
        store = _FakeStore()
        recorder = self._install(
            _FakeRecorder(
                {
                    _SHARED_METER: _meter_readings((0.0, 0), (5.0, 23)),
                    "sensor.heater_energy": _meter_readings((0.0, 0), (3.0, 23)),
                }
            )
        )
        breaker = _metered(_SHARED_METER, power="sensor.breaker_power")
        heater = _metered(
            "sensor.heater_energy",
            controllable_id="heater",
            switch="switch.heater",
            power="sensor.heater_power",
            history_average=True,
            lookback_days=7,
        )
        pump = _child("pump")
        job = self._make_job(
            store,
            [breaker, heater, pump],
            shared_meters={
                _SHARED_METER: _shared(
                    pump,
                    metered_children=["sensor.heater_energy"],
                    metered_children_power=("sensor.heater_power",),
                    power_entity_id="sensor.breaker_power",
                    switch_entity_id="switch.breaker",
                )
            },
        )

        await job.async_train()

        self.assertEqual(
            sorted(recorder.calls),
            sorted(
                [
                    _SHARED_METER,
                    "sensor.breaker_power",
                    "sensor.heater_energy",
                    "sensor.heater_power",
                    "switch.breaker",
                    "switch.heater",
                    "switch.pump",
                    _share("pump"),
                ]
            ),
        )

    async def test_a_parents_daily_energy_includes_its_metered_children(self) -> None:
        """The breaker read 5 kWh, 3 of them the heater's own meter: its record
        is its total, as its power sensor and its today tile are."""
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    _SHARED_METER: _meter_readings((0.0, 0), (5.0, 23)),
                    "sensor.heater_energy": _meter_readings((0.0, 0), (3.0, 23)),
                }
            )
        )
        # Neither learns a forecast figure, so both read the default window.
        breaker = _metered(_SHARED_METER, lookback_days=30)
        heater = _metered("sensor.heater_energy", lookback_days=30)
        pump = _child("pump")
        job = self._make_job(
            store,
            [breaker, heater, pump],
            shared_meters={
                _SHARED_METER: _shared(pump, metered_children=["sensor.heater_energy"])
            },
        )

        await job.async_train()

        devices = store.section["devices"]
        self.assertEqual(devices[_SHARED_METER]["daily_kwh"]["mean"], 5.0)
        self.assertEqual(devices["sensor.heater_energy"]["daily_kwh"]["mean"], 3.0)

    async def test_a_failing_read_costs_only_that_device(self) -> None:
        """The dishwasher's switch cannot be read: it keeps its previous record,
        drops to its fixed figure, and the washer learns as usual."""
        store = _FakeStore()
        previous_record = {"daily_kwh": {"mean": 1.1}}
        store.section = {
            "data": {"dishwasher": 0.9},
            "fingerprint": "old",
            "devices": {"sensor.dishwasher_energy": previous_record, "gone": {}},
        }
        self._install(
            _FakeRecorder(
                {
                    "switch.washer": _switch(("off", 0), ("on", 10), ("off", 11)),
                    "sensor.washer_energy": _meter_readings((0.0, 0), (0.0, 10), (0.8, 11), (0.8, 23)),
                },
                error_ids=("switch.dishwasher",),
            )
        )
        dishwasher = _metered(
            "sensor.dishwasher_energy",
            controllable_id="dishwasher",
            switch="switch.dishwasher",
            history_average=True,
        )
        washer = _metered(
            "sensor.washer_energy",
            controllable_id="washer",
            switch="switch.washer",
            history_average=True,
        )

        with self.assertLogs(appliance_energy_module.__name__, level="ERROR"):
            outcome = await self._make_job(store, [dishwasher, washer]).async_train()

        self.assertEqual(outcome, "estimates_trained")
        # Out of ``data``: the reader falls back to its configured figure.
        self.assertEqual(store.section["data"], {"washer": 0.8})
        self.assertEqual(
            store.section["failed_appliances"], {"dishwasher": "recorder is down"}
        )
        self.assertEqual(
            store.section["devices"]["sensor.dishwasher_energy"], previous_record
        )
        self.assertIn("sensor.washer_energy", store.section["devices"])
        self.assertNotIn("gone", store.section["devices"])
        self.assertEqual(appliance_energy_module.health_for(store.section), "degraded")

    async def test_a_fixed_sharer_takes_its_share_but_is_no_estimate(self) -> None:
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.ac-a": _switch(("on", 10), ("off", 11)),
                    "switch.ac-fixed": _switch(("on", 10), ("off", 11)),
                    _SHARED_METER: _meter_readings((0.0, 10), (1.0, 11), (2.0, 12)),
                    _share("ac-a"): _meter_readings((0.0, 10), (0.5, 11), (0.5, 12)),
                    _share("ac-fixed"): _meter_readings((0.0, 10), (0.5, 11), (0.5, 12)),
                }
            )
        )
        a = _child("ac-a", history_average=True)
        fixed = _child("ac-fixed")
        job = self._make_job(
            store, [a, fixed], shared_meters={_SHARED_METER: _shared(a, fixed)}
        )

        await job.async_train()

        self.assertEqual(store.section["data"], {"ac-a": 0.5})
        self.assertIn(_share("ac-fixed"), store.section["devices"])

    async def test_a_failed_shared_read_fails_every_member_under_its_key(self) -> None:
        """Passive members too: the run must not look healthy on an old result.

        Their records and estimates are their own sensors', which still read.
        """
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.dishwasher": _switch(("off", 0), ("on", 10), ("off", 11)),
                    "sensor.dishwasher_energy": _meter_readings((0.0, 0), (0.0, 10), (0.8, 11), (0.8, 23)),
                    "switch.ac-a": _switch(("off", 0), ("on", 10), ("off", 11)),
                    _share("ac-a"): _meter_readings((0.0, 0), (0.0, 10), (0.6, 11), (0.6, 23)),
                    _share("pump"): _meter_readings((0.0, 0), (0.0, 23)),
                },
                error_ids=("sensor.breaker_power",),
            )
        )
        dishwasher = _metered(
            "sensor.dishwasher_energy",
            controllable_id="dishwasher",
            switch="switch.dishwasher",
            history_average=True,
        )
        a = _child("ac-a", history_average=True)
        pump = _child("pump")
        job = self._make_job(
            store,
            [dishwasher, a, pump],
            shared_meters={
                _SHARED_METER: _shared(a, pump, power_entity_id="sensor.breaker_power")
            },
        )

        with self.assertLogs(appliance_energy_module.__name__, level="WARNING") as logs:
            outcome = await job.async_train()

        self.assertEqual(outcome, "estimates_trained")
        self.assertEqual(store.section["data"], {"dishwasher": 0.8, "ac-a": 0.6})
        self.assertTrue(any("ac-a, pump" in line for line in logs.output))
        self.assertEqual(
            store.section["failed_appliances"],
            {"ac-a": "recorder is down", "pump": "recorder is down"},
        )
        self.assertEqual(appliance_energy_module.health_for(store.section), "degraded")

    async def _learn_steps(self, light_w, blinks, *, previous=None, **options):
        """One run over a breaker feeding a lamp and an unknown 100 W, the lamp
        switched on and off ``blinks`` times; what it stored for the lamp."""
        circuit = FakeCircuit(_at(0))
        circuit.load((0, 100))
        states = circuit.light(
            light_w,
            (0, 0),
            *((600 * (index + 1), index % 2 == 0) for index in range(2 * blinks)),
        )
        store = _FakeStore()
        if previous is not None:
            store.section = {
                "shared_meters": {_SHARED_METER: {"idle_kw": 0.1, "members": {"lamp": previous}}}
            }
        self._install(
            _FakeRecorder({"switch.lamp": states, "sensor.breaker_power": circuit.power()})
        )
        lamp = _child("lamp")
        shared = _shared(lamp, power_entity_id="sensor.breaker_power", **options)
        job = self._make_job(store, [lamp], shared_meters={_SHARED_METER: shared})

        await job.async_train()

        return store.section["shared_meters"][_SHARED_METER]["members"]["lamp"]

    async def test_a_member_learns_from_its_steps_on_any_circuit(self) -> None:
        self.assertEqual(
            await self._learn_steps(40, 3),
            learned_member("switch.lamp", 0.04, changes=6),
        )

    async def test_what_becomes_of_the_previous_result(self) -> None:
        steps = learned_member("switch.lamp", 0.06, changes=17)
        energy = learned_member("switch.lamp", 0.06, "energy")
        seen = learned_member("switch.lamp", None, None)
        for name, light_w, blinks, options, previous, expected in (
            ("too little evidence keeps it", 0, 1, {}, steps, steps),
            ("unconvincing evidence drops it", 0, 3, {}, steps, {**seen, "changes": 6}),
            ("it was learned from another entity", 0, 1, {},
             {**steps, "entity_id": "switch.old_lamp"}, {**seen, "changes": 2}),
            ("no energy to fit keeps an estimate", 0, 1, {"complete": True}, energy, energy),
            ("an estimate ends with the complete circuit", 0, 1, {}, energy, {**seen, "changes": 2}),
        ):
            with self.subTest(name):
                self.assertEqual(
                    await self._learn_steps(light_w, blinks, previous=previous, **options),
                    expected,
                )

    def _install_history(self, states: dict[str, list]) -> None:
        """``states`` behind the real reader."""
        recorder = FakeRecorder(states)
        for name in ("state_changes_during_period", "get_significant_states"):
            self.enterContext(patch.object(recorder_module, name, getattr(recorder, name)))
        self.enterContext(
            patch.object(recorder_module, "get_instance", lambda _hass: recorder)
        )

    async def test_a_light_configured_with_capitals_still_reads(self) -> None:
        """The recorder stores ids lowered, and ``get_significant_states`` looks
        them up as they are given."""
        self._install_history(
            {"light.lamp": FakeCircuit(_at(0)).light(40, (0, 0), (600, 0.5))}
        )

        states, _unit = await recorder_module.read_entity_history(
            FakeHass(), "light.Lamp", _at(0), _at(1), with_brightness=True
        )

        self.assertEqual([state.state for state in states], ["off", "on"])

    async def test_the_steps_are_read_in_watts_and_with_every_brightness(self) -> None:
        """Through the real reader: the meter reports kW, and the lamp is dimmed
        from 100 % to 60 % while it stays on, a row where only its attributes
        moved. Its off steps are 60 % of what they would be at full."""
        circuit = FakeCircuit(_at(0))
        lamp = circuit.light(
            80,
            (0, 0),
            *(
                change
                for index in range(4)
                for change in (
                    (600 + index * 1800, 1.0),
                    (1200 + index * 1800, 0.6),
                    (1800 + index * 1800, 0),
                )
            ),
        )
        self._install_history(
            {"light.lamp": lamp, "sensor.breaker_power": circuit.power(kilo=True)}
        )
        store = _FakeStore()
        shared = SharedMeter(
            (SharedMeterMember.for_signal("lamp", "light.lamp", "switch"),),
            power_entity_id="sensor.breaker_power",
        )
        job = self._make_job(store, [_child("lamp")], shared_meters={_SHARED_METER: shared})

        await job.async_train()

        self.assertEqual(
            store.section["shared_meters"][_SHARED_METER]["members"]["lamp"],
            learned_member("light.lamp", 0.08, changes=8, dimmable=True),
        )

    async def test_a_complete_circuits_idle_power_is_learned_with_its_breaker_on(
        self,
    ) -> None:
        circuit = FakeCircuit(_at(0))
        circuit.load((0, 16), (6 * 3600, 0))
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.door": _switch(("off", 0)),
                    "switch.breaker": _switch(("on", 0), ("off", 6)),
                    "sensor.breaker_power": circuit.power(),
                }
            )
        )
        door = _child("door")
        shared = _shared(
            door,
            complete=True,
            power_entity_id="sensor.breaker_power",
            switch_entity_id="switch.breaker",
        )

        await self._make_job(
            store, [door], shared_meters={_SHARED_METER: shared}
        ).async_train()

        self.assertEqual(store.section["shared_meters"][_SHARED_METER]["idle_kw"], 0.016)

    async def test_a_failing_meter_read_keeps_its_previous_result_and_records(
        self,
    ) -> None:
        """The section is replaced whole; one bad read must not reset the split.

        Only the failing meter's result carries over: a meter nobody shares any
        more is dropped with the rest of the old section.
        """
        store = _FakeStore()
        previous = {"idle_kw": 0.1, "members": {"ac-a": learned_member("switch.ac-a", 1.2)}}
        store.section = {
            "data": {},
            "fingerprint": "old",
            "shared_meters": {_SHARED_METER: previous, "sensor.gone": previous},
            "devices": {_share("ac-a"): {"running_kw": 1.2}},
        }
        self._install(_FakeRecorder({}, error_ids=("sensor.breaker_power",)))
        a, b = _child("ac-a"), _child("ac-b")
        job = self._make_job(
            store,
            [a, b],
            shared_meters={
                _SHARED_METER: _shared(a, b, power_entity_id="sensor.breaker_power")
            },
        )

        with self.assertLogs(appliance_energy_module.__name__, level="ERROR"):
            await job.async_train()

        self.assertEqual(store.section["shared_meters"], {_SHARED_METER: previous})
        self.assertEqual(store.section["devices"], {_share("ac-a"): {"running_kw": 1.2}})

    async def test_no_subjects_records_not_configured_without_reading(self) -> None:
        """Nothing to learn, and nothing read.

        Recorded rather than skipped so the stored fingerprint matches what
        startup computes — otherwise every restart would schedule a refit.
        """
        store = _FakeStore()
        recorder = self._install(_FakeRecorder({}))

        outcome = await self._make_job(store, []).async_train()

        self.assertEqual(outcome, "not_configured")
        self.assertEqual(store.section["data"], {})
        self.assertEqual(store.section["devices"], {})
        self.assertEqual(recorder.calls, [])

    async def test_an_appliance_without_usable_history_is_a_failure(self) -> None:
        """Leaving its id out is what makes the reader use its configured figure."""
        store = _FakeStore()
        self._install(_FakeRecorder({}))
        dishwasher = _metered(
            "sensor.dishwasher_energy",
            controllable_id="dishwasher",
            switch="switch.dishwasher",
            history_average=True,
        )

        outcome = await self._make_job(store, [dishwasher]).async_train()

        self.assertEqual(outcome, "no_history")
        self.assertEqual(store.section["data"], {})
        self.assertEqual(
            store.section["failed_appliances"], {"dishwasher": "no usable history"}
        )
        self.assertEqual(appliance_energy_module.health_for(store.section), "degraded")

    async def test_a_clean_run_records_no_failures(self) -> None:
        store = _FakeStore()
        self._install(
            _FakeRecorder(
                {
                    "switch.dishwasher": _switch(("off", 0), ("on", 10), ("off", 11)),
                    "sensor.dishwasher_energy": _meter_readings((0.0, 0), (0.0, 10), (0.8, 11), (0.8, 23)),
                }
            )
        )
        dishwasher = _metered(
            "sensor.dishwasher_energy",
            controllable_id="dishwasher",
            switch="switch.dishwasher",
            history_average=True,
        )

        await self._make_job(store, [dishwasher]).async_train()

        self.assertEqual(store.section["failed_appliances"], {})
        self.assertEqual(appliance_energy_module.health_for(store.section), "ok")

    async def test_a_request_that_cannot_be_built_is_recorded_as_a_failure(
        self,
    ) -> None:
        """Building the request reads live config; its failure is a failed run,
        persisted like any other rather than escaping to the batch."""
        store = _FakeStore()
        store.section = {
            "data": {"dishwasher": 0.8},
            "fingerprint": "old",
            "trained_at": "2026-08-01T03:00:00+02:00",
            "last_outcome": "estimates_trained",
            "error_reason": None,
            "failed_appliances": {"boiler": "gone"},
        }

        def _raise():
            raise RuntimeError("registry is broken")

        calls: list[int] = []

        async def _on_trained() -> None:
            calls.append(1)

        job = ApplianceEnergyTrainingJob(
            SimpleNamespace(), store, read_request=_raise, on_trained=_on_trained
        )

        with self.assertLogs(appliance_energy_module.__name__, level="ERROR"):
            outcome = await job.async_train()

        self.assertEqual(outcome, "training_failed")
        self.assertEqual(store.writes, ["training_failed"])
        self.assertEqual(store.section["error_reason"], "registry is broken")
        self.assertEqual(store.section["data"], {"dishwasher": 0.8})
        self.assertEqual(len(calls), 1)

    async def test_store_failure_preserves_the_previous_estimates(self) -> None:
        store = _FakeStore()
        store.section = {
            "data": {"dishwasher": 0.8},
            "fingerprint": "old",
            "trained_at": "2026-08-01T03:00:00+02:00",
            "last_outcome": "estimates_trained",
            "error_reason": None,
        }

        async def _explode(*_args, **_kwargs):
            raise RuntimeError("store is broken")

        store.async_record_appliance_energy = _explode
        self._install(_FakeRecorder({}))
        job = self._make_job(store, [_metered("sensor.dishwasher_energy")])

        with self.assertLogs(appliance_energy_module.__name__, level="ERROR"):
            outcome = await job.async_train()

        self.assertEqual(outcome, "training_failed")
        self.assertEqual(store.section["data"], {"dishwasher": 0.8})
        self.assertEqual(store.section["error_reason"], "store is broken")

    async def test_on_trained_is_announced(self) -> None:
        store = _FakeStore()
        self._install(_FakeRecorder({}))
        calls: list[int] = []

        async def _on_trained() -> None:
            calls.append(1)

        job = self._make_job(
            store, [_metered("sensor.dishwasher_energy")], on_trained=_on_trained
        )

        await job.async_train()

        self.assertEqual(len(calls), 1)


class ApplianceEnergyFingerprintTests(unittest.TestCase):
    @staticmethod
    def _fingerprint(*subjects, shared_meters=None) -> str:
        return ApplianceEnergyTrainingRequest(
            subjects, shared_meters=shared_meters or {}
        ).fingerprint

    def test_lookback_change_moves_the_fingerprint(self) -> None:
        self.assertNotEqual(
            self._fingerprint(_metered("sensor.a", lookback_days=30)),
            self._fingerprint(_metered("sensor.a", lookback_days=60)),
        )

    def test_entity_change_moves_the_fingerprint(self) -> None:
        self.assertNotEqual(
            self._fingerprint(_metered("sensor.a", power="sensor.a_power")),
            self._fingerprint(_metered("sensor.a", power="sensor.other")),
        )

    def test_the_forecast_strategy_moves_the_fingerprint(self) -> None:
        """Whether a device's figure goes into ``data`` changes the answer."""
        self.assertNotEqual(
            self._fingerprint(_metered("sensor.a", controllable_id="a")),
            self._fingerprint(
                _metered("sensor.a", controllable_id="a", history_average=True)
            ),
        )

    def test_adding_a_sharer_moves_the_fingerprint(self) -> None:
        """A new device on the meter shrinks everyone else's share."""
        a, b, c = _child("ac-a"), _child("ac-b"), _child("ac-c")

        self.assertNotEqual(
            self._fingerprint(a, b, shared_meters={_SHARED_METER: _shared(a, b)}),
            self._fingerprint(a, b, shared_meters={_SHARED_METER: _shared(a, b, c)}),
        )

    def test_what_a_shared_meter_is_learned_from_moves_the_fingerprint(self) -> None:
        """Above all the switch saying its circuit is complete, which decides
        what may be learned, so flipping it retrains right away."""
        a = _child("ac-a")

        def _with(**options):
            return self._fingerprint(a, shared_meters={_SHARED_METER: _shared(a, **options)})

        base = {
            "power_entity_id": "sensor.power",
            "switch_entity_id": "switch.breaker",
            "metered_children": ("sensor.heater_energy",),
            "metered_children_power": ("sensor.heater_power",),
        }
        for change in (
            {"complete": True},
            {"power_entity_id": "sensor.other"},
            {"switch_entity_id": None},
            {"metered_children_power": (None,)},
        ):
            with self.subTest(change):
                self.assertNotEqual(_with(**base), _with(**{**base, **change}))

    def test_subject_order_does_not_move_the_fingerprint(self) -> None:
        self.assertEqual(
            self._fingerprint(_metered("sensor.a"), _metered("sensor.b")),
            self._fingerprint(_metered("sensor.b"), _metered("sensor.a")),
        )

    def test_the_order_of_metered_children_does_not_move_the_fingerprint(self) -> None:
        a = _child("ac-a")
        energy = ("sensor.heater_energy", "sensor.fridge_energy")
        power = ("sensor.heater_power", None)

        self.assertEqual(
            *(
                self._fingerprint(
                    a,
                    shared_meters={
                        _SHARED_METER: _shared(
                            a,
                            metered_children=energy[::step],
                            metered_children_power=power[::step],
                        )
                    },
                )
                for step in (1, -1)
            )
        )


if __name__ == "__main__":
    unittest.main()
