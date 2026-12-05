"""Own energy: a meter's reading minus its metered children's.

One definition, :func:`~custom_components.helman.shared_meter_fit.own_energy_observations`,
serves every path that reads a carved or shared meter -- the shared-meter
split, the house baseline fit and the forecast actuals. These fixtures are the
two live shapes it exists for: the study breaker with a sub-metered plug, and a
breaker whose meterless children split what its sub-meters do not measure.
"""

from __future__ import annotations

import importlib
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from _fakes import FakeHass


series = importlib.import_module("custom_components.helman.shared_meter_fit")
devices = importlib.import_module("custom_components.helman.controllables.config")
house_training = importlib.import_module(
    "custom_components.helman.training.house_consumption"
)
profiles = importlib.import_module(
    "custom_components.helman.consumption_forecast_profiles"
)
forecast_builder = importlib.import_module(
    "custom_components.helman.consumption_forecast_builder"
)
appliance_energy = importlib.import_module(
    "custom_components.helman.training.appliance_energy"
)

HOUSE = "sensor.house_energy"
STUDY = "sensor.study_energy"
PLUG = "sensor.plug_energy"
LAMP = "sensor.helman_share_energy_lamp"


def _at(hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 3, 20, hour, minute, tzinfo=timezone.utc)


def _study(*, lamp_schedulable: bool) -> dict:
    """The study breaker: a schedulable sub-metered plug and a meterless lamp."""
    return {
        "devices": {"consumers": [
            {
                "id": "study",
                "consumption": {"energy_entity_id": STUDY},
                "children": [
                    {
                        "id": "plug",
                        "schedulable": True,
                        "consumption": {"energy_entity_id": PLUG},
                    },
                    {
                        "id": "lamp",
                        "schedulable": lamp_schedulable,
                        "controls": {"switch": {"entity_id": "switch.lamp"}},
                    },
                ],
            }
        ]}
    }


def _meter(*readings: tuple[datetime, float]) -> list[SimpleNamespace]:
    return [
        SimpleNamespace(
            state=str(value),
            attributes={"unit_of_measurement": "kWh"},
            last_updated=instant,
        )
        for instant, value in readings
    ]


def _switch(*changes: tuple[str, datetime]) -> list[SimpleNamespace]:
    return [SimpleNamespace(state=state, last_updated=at) for state, at in changes]


class OwnEnergyObservationTests(unittest.TestCase):
    def test_a_meter_without_children_is_its_own_energy(self) -> None:
        meter = [(_at(10), 5.0), (_at(11), 6.0), (_at(12), 8.0)]

        self.assertEqual(
            series.own_energy_observations(meter, [], [_at(10), _at(11), _at(12)]),
            {_at(10): 1.0, _at(11): 2.0},
        )

    def test_metered_children_are_subtracted_per_interval(self) -> None:
        meter = [(_at(10), 0.0), (_at(11), 1.0), (_at(12), 3.0)]
        plug = [(_at(10), 0.0), (_at(11), 0.6), (_at(12), 0.6)]

        own = series.own_energy_observations(meter, [plug], [_at(10), _at(11), _at(12)])

        self.assertAlmostEqual(own[_at(10)], 0.4)
        self.assertAlmostEqual(own[_at(11)], 2.0)

    def test_each_series_is_unwrapped_before_subtracting(self) -> None:
        # The plug's counter resets at 11:00; unwrapped it still measured 0.5.
        meter = [(_at(10), 0.0), (_at(11), 1.0), (_at(12), 2.0)]
        plug = [(_at(10), 40.0), (_at(10, 30), 40.5), (_at(11), 0.0), (_at(12), 0.5)]

        own = series.own_energy_observations(meter, [plug], [_at(10), _at(11), _at(12)])

        self.assertAlmostEqual(own[_at(10)], 0.5)
        self.assertAlmostEqual(own[_at(11)], 0.5)

    def test_a_negative_own_delta_is_skipped(self) -> None:
        # The child's reading runs ahead of its parent's: no own energy to give.
        meter = [(_at(10), 0.0), (_at(11), 0.5)]
        plug = [(_at(10), 0.0), (_at(11), 0.7)]

        self.assertEqual(
            series.own_energy_observations(meter, [plug], [_at(10), _at(11)]), {}
        )

    def test_slot_changes_pass_through_without_children(self) -> None:
        changes = {_at(10): 1.25, _at(11): -0.1}

        self.assertEqual(
            series.own_energy_changes(changes, [], slot=timedelta(hours=1)), changes
        )

    def test_slot_changes_subtract_children_on_the_meters_slots(self) -> None:
        # The child has no 11:00 slot (a statistics gap, or a sub-meter newer
        # than its parent): it subtracts nothing there, the parent's slot stays.
        own = series.own_energy_changes(
            {_at(10): 1.0, _at(11): 2.0, _at(13): 1.5},
            [{_at(10): 0.25, _at(13): 0.5}],
            slot=timedelta(hours=1),
        )

        self.assertEqual(set(own), {_at(10), _at(11), _at(13)})
        self.assertAlmostEqual(own[_at(10)], 0.75)
        self.assertAlmostEqual(own[_at(11)], 2.0)
        self.assertAlmostEqual(own[_at(13)], 1.0)

    def test_a_child_without_readings_yet_subtracts_nothing(self) -> None:
        # The plug was installed at 11:00; the breaker's 10:00 interval stays.
        meter = [(_at(10), 0.0), (_at(11), 1.0), (_at(12), 3.0)]
        plug = [(_at(11), 5.0), (_at(12), 5.5)]

        own = series.own_energy_observations(meter, [plug], [_at(10), _at(11), _at(12)])

        self.assertAlmostEqual(own[_at(10)], 1.0)
        self.assertAlmostEqual(own[_at(11)], 1.5)


class SharedMeterOwnEnergyTests(unittest.TestCase):
    """The split of a meter among its meterless children uses own energy."""

    def test_a_meterless_child_trains_on_the_parents_own_share(self) -> None:
        """1,000 W on the parent, 600 W on a metered sibling: 400 W is the child's."""
        parent = _meter((_at(10), 0.0), (_at(11), 1.0), (_at(12), 2.0))
        sibling = _meter((_at(10), 0.0), (_at(11), 0.6), (_at(12), 1.2))

        estimates = series.estimate_shared_meter_hourly_energy_kwh(
            {"lamp": (_switch(("on", _at(10)), ("off", _at(12))), ("on",))},
            parent,
            _at(10),
            _at(12),
            "kWh",
            metered_children=[(sibling, "kWh")],
        )

        self.assertEqual(estimates.estimates, {"lamp": 0.4})

    def test_two_children_running_half_an_hour_each_get_their_own_half(self) -> None:
        """0.8 kWh while A ran, 0.2 kWh while B ran -- not 0.5 kWh each."""
        meter = _meter((_at(10), 0.0), (_at(10, 30), 0.8), (_at(11), 1.0))

        estimates = series.estimate_shared_meter_hourly_energy_kwh(
            {
                "a": (_switch(("on", _at(10)), ("off", _at(10, 30))), ("on",)),
                "b": (_switch(("on", _at(10, 30)), ("off", _at(11))), ("on",)),
            },
            meter,
            _at(10),
            _at(11),
            "kWh",
        )

        self.assertEqual(estimates.estimates, {"a": 1.6, "b": 0.4})


class HouseBaselineOwnEnergyTests(unittest.TestCase):
    """The baseline subtracts each carved meter's own energy, once."""

    #: One hour: 3 kWh in the house, 1 kWh on the study breaker, 0.6 of it the plug.
    _ROWS = {
        HOUSE: [{"start": _at(10).timestamp(), "change": 3.0}],
        STUDY: [{"start": _at(10).timestamp(), "change": 1.0}],
        PLUG: [{"start": _at(10).timestamp(), "change": 0.6}],
        LAMP: [{"start": _at(10).timestamp(), "change": 0.4}],
    }

    def _fit(self, config: dict):
        consumers = devices.read_carved_meters(config)
        histories = [
            profiles.ConsumerHistoryData(
                entity_id=consumer["energy_entity_id"],
                label=consumer["label"],
                values_by_ts=profiles.rows_to_dict(self._ROWS[consumer["energy_entity_id"]]),
                query_succeeded=True,
            )
            for consumer in consumers
        ]
        profile = profiles.fit_house_profile(
            self._ROWS[HOUSE], histories, today_local=_at(10).date()
        )
        local = profiles.dt_util.as_local(_at(10))
        slot = profiles.HourOfWeekWinsorizedMeanProfile.slot_index(
            local.weekday(), local.hour
        )
        return profile, slot

    def test_a_passive_breaker_leaves_only_the_plug_carved(self) -> None:
        profile, slot = self._fit(_study(lamp_schedulable=False))

        self.assertEqual(set(profile.consumers), {PLUG})
        self.assertAlmostEqual(profile.non_deferrable[slot].value, 2.4)

    def test_a_schedulable_lamp_carves_only_its_share(self) -> None:
        profile, slot = self._fit(_study(lamp_schedulable=True))

        # The plug and lamp each leave the baseline once.
        self.assertAlmostEqual(profile.non_deferrable[slot].value, 2.0)
        self.assertAlmostEqual(profile.consumers[LAMP][slot].value, 0.4)
        self.assertAlmostEqual(profile.consumers[PLUG][slot].value, 0.6)

    def test_kitchen_running_and_idle_hours_keep_passive_load_in_baseline(self) -> None:
        share = "sensor.helman_share_energy_dishwasher"
        kitchen = {"devices": {"consumers": [{
            "id": "kitchen", "consumption": {"energy_entity_id": "sensor.kitchen"},
            "children": [
                {"id": "dishwasher", "schedulable": True,
                 "controls": {"switch": {"entity_id": "switch.dishwasher"}}},
                {"id": "fridge", "schedulable": False,
                 "controls": {"switch": {"entity_id": "switch.fridge"}}},
            ],
        }]}}
        self.assertEqual(
            [row["energy_entity_id"] for row in devices.read_carved_meters(kitchen)],
            [share],
        )
        rows = [
            {"start": _at(10).timestamp(), "change": 1.3},
            {"start": _at(11).timestamp(), "change": 0.3},
        ]
        child_rows = [
            {"start": _at(10).timestamp(), "change": 1.0},
            {"start": _at(11).timestamp(), "change": 0.0},
        ]
        profile = profiles.fit_house_profile(
            rows,
            [profiles.ConsumerHistoryData(
                entity_id=share, label="dishwasher",
                values_by_ts=profiles.rows_to_dict(child_rows), query_succeeded=True,
            )],
            today_local=_at(10).date(),
        )
        for hour, expected_carve in ((10, 1.0), (11, 0.0)):
            local = profiles.dt_util.as_local(_at(hour))
            slot = profiles.HourOfWeekWinsorizedMeanProfile.slot_index(
                local.weekday(), local.hour
            )
            self.assertAlmostEqual(profile.non_deferrable[slot].value, 0.3)
            self.assertAlmostEqual(profile.consumers[share][slot].value, expected_carve)


class ForecastActualsOwnEnergyTests(unittest.IsolatedAsyncioTestCase):
    async def test_carved_actuals_read_each_leaf(self) -> None:
        slots = {
            STUDY: {_at(10): 1.0, _at(10, 15): 0.5},
            PLUG: {_at(10): 0.6, _at(10, 15): 0.5},
            LAMP: {_at(10): 0.4, _at(10, 15): 0.0},
        }

        class _SlotHistory:
            async def async_query_slot_energy_changes(
                self, entity_id, reference_time, *, interval_minutes
            ):
                return slots[entity_id]

        slots[HOUSE] = {_at(10): 2.0, _at(10, 15): 2.0}
        config = {
            **_study(lamp_schedulable=True),
            "energy_nodes": {"house": {"forecast": {"total_energy_entity_id": HOUSE}}},
        }
        builder = forecast_builder.ConsumptionForecastBuilder(FakeHass(), config, _SlotHistory())
        band = forecast_builder.ForecastBand
        profile = forecast_builder.HouseConsumptionProfile(
            schema_version=1, history_days=28, non_deferrable=[band(1.0, 0.5, 1.5)] * 168, consumers={}
        )

        with patch.object(
            forecast_builder, "get_today_completed_local_slots", return_value=[_at(10), _at(10, 15)]
        ):
            payload = await builder.build(reference_time=_at(11), profile=profile, forecast_days=1)

        by_entity: dict[str, dict] = {}
        for entry, slot in zip(payload["actualHistory"], (_at(10), _at(10, 15))):
            for consumer in entry["deferrableConsumers"]:
                by_entity.setdefault(consumer["entityId"], {})[slot] = consumer["value"]
        self.assertEqual(by_entity[LAMP], slots[LAMP])
        self.assertEqual(by_entity[PLUG], slots[PLUG])


class TopologyFingerprintTests(unittest.TestCase):
    """A hierarchy change retrains both the house fit and the appliance estimates."""

    @staticmethod
    def _house_fingerprint(config: dict) -> str:
        """The house forecast's fingerprint for ``config`` on the default 56/14-day window."""
        house = {"energy_nodes": {"house": {"forecast": {"total_energy_entity_id": HOUSE}}}}
        return forecast_builder.read_house_forecast_request({**config, **house}).config_fingerprint

    @staticmethod
    def _appliance_fingerprint(config: dict) -> str:
        return appliance_energy.ApplianceEnergyTrainingRequest(
            shared_meters={
                meter: appliance_energy.SharedMeter(
                    members=tuple(
                        appliance_energy.SharedMeterMember.for_signal(*member)
                        for member in shared["members"]
                    ),
                    metered_children=tuple(shared["metered_children"]),
                )
                for meter, shared in devices.read_shared_meters(config).items()
            }
        ).fingerprint

    def test_adding_a_sub_meter_changes_both_fingerprints(self) -> None:
        flat = _study(lamp_schedulable=True)
        del flat["devices"]["consumers"][0]["children"][0]
        nested = _study(lamp_schedulable=True)

        self.assertNotEqual(self._house_fingerprint(flat), self._house_fingerprint(nested))
        self.assertNotEqual(
            self._appliance_fingerprint(flat), self._appliance_fingerprint(nested)
        )

    def test_parent_carve_becomes_stale_but_metered_leaf_keeps_fingerprint(self) -> None:
        config = _study(lamp_schedulable=True)
        current = self._house_fingerprint(config)
        # Stored while the study breaker itself was carved, beside its plug.
        old_parent = "51a0da4fc3208b9e41e161d61ab0260c6388545924191062bb4aa7ae5245a167"
        self.assertNotEqual(current, old_parent)

        metered = {"devices": {"consumers": [
            {"id": "plug", "schedulable": True,
             "consumption": {"energy_entity_id": PLUG}}
        ]}}
        # Stored for the plug carved on its own, before the hierarchy existed.
        historical = "beaefe5bbba2bc5264890ba4d29c5b3aa0ed15b040b80e263cd51fb5965b4af7"
        self.assertEqual(self._house_fingerprint(metered), historical)


if __name__ == "__main__":
    unittest.main()
