from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

from _fakes import FakeHass, FakeRecorder

from custom_components.helman import (
    appliance_runtime_history,
    recorder_slot_energy,
    shared_meter_fit,
    slot_grid,
    today_slot_readers,
)

TZ = ZoneInfo("Europe/Prague")
UTC = timezone.utc


class ForecastRecorderSlotTests(unittest.TestCase):
    def test_get_local_current_slot_start_floors_to_interval(self) -> None:
        self.assertEqual(
            slot_grid.get_local_current_slot_start(
                datetime(2026, 3, 20, 21, 7, tzinfo=TZ),
                interval_minutes=15,
            ).isoformat(),
            "2026-03-20T21:00:00+01:00",
        )
        self.assertEqual(
            slot_grid.get_local_current_slot_start(
                datetime(2026, 3, 20, 21, 29, tzinfo=TZ),
                interval_minutes=15,
            ).isoformat(),
            "2026-03-20T21:15:00+01:00",
        )
        self.assertEqual(
            slot_grid.get_local_current_slot_start(
                datetime(2026, 3, 20, 21, 59, tzinfo=TZ),
                interval_minutes=60,
            ).isoformat(),
            "2026-03-20T21:00:00+01:00",
        )

    def test_get_today_completed_local_slots_excludes_current_slot(self) -> None:
        slots = today_slot_readers.get_today_completed_local_slots(
            datetime(2026, 3, 20, 21, 7, tzinfo=TZ),
            interval_minutes=15,
        )

        self.assertEqual(len(slots), 84)
        self.assertEqual(slots[0].isoformat(), "2026-03-20T00:00:00+01:00")
        self.assertEqual(slots[-1].isoformat(), "2026-03-20T20:45:00+01:00")

    def test_get_today_completed_local_slot_boundaries_include_current_slot(self) -> None:
        boundaries = today_slot_readers.get_today_completed_local_slot_boundaries(
            datetime(2026, 3, 20, 21, 7, tzinfo=TZ),
            interval_minutes=15,
        )

        self.assertEqual(len(boundaries), 85)
        self.assertEqual(boundaries[-1].isoformat(), "2026-03-20T21:00:00+01:00")

    def test_slot_starts_skip_the_spring_forward_gap(self) -> None:
        slots = slot_grid.slot_starts(
            datetime(2026, 3, 29, 0, 0, tzinfo=TZ),
            datetime(2026, 3, 30, 0, 0, tzinfo=TZ),
            interval_minutes=15,
        )

        self.assertEqual(len(slots), 92)
        self.assertEqual(slots[7].isoformat(), "2026-03-29T01:45:00+01:00")
        self.assertEqual(slots[8].isoformat(), "2026-03-29T03:00:00+02:00")

    def test_energy_changes_never_go_negative_and_skip_an_untrusted_end(self) -> None:
        boundaries = [
            datetime(2026, 3, 20, 10, 0, tzinfo=UTC),
            datetime(2026, 3, 20, 10, 15, tzinfo=UTC),
            datetime(2026, 3, 20, 10, 30, tzinfo=UTC),
            datetime(2026, 3, 20, 10, 45, tzinfo=UTC),
        ]
        states = [
            SimpleNamespace(state=value, attributes={}, last_updated=boundary)
            for value, boundary in (("1.0", boundaries[0]), ("1.25", boundaries[1]), ("1.2", boundaries[2]))
        ]

        changes = recorder_slot_energy.energy_changes_at_boundaries(
            states,
            default_unit="kWh",
            utc_boundaries=boundaries,
            # 10:45 carries the 10:30 reading past the limit, so it is not trusted.
            staleness_limit=timedelta(minutes=10),
        )

        # Only 10:00-10:15 rises between two trusted readings: the dip and the
        # stale carry after it give nothing, never a negative interval.
        self.assertEqual(changes, {boundaries[0]: 0.25})

    def test_build_active_state_intervals_matches_heat_and_cool(self) -> None:
        states = [
            SimpleNamespace(
                state="heat",
                last_updated=datetime(2026, 3, 20, 9, 50, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="off",
                last_updated=datetime(2026, 3, 20, 10, 30, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="cool",
                last_updated=datetime(2026, 3, 20, 10, 45, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="off",
                last_updated=datetime(2026, 3, 20, 11, 10, tzinfo=UTC),
            ),
        ]

        intervals = appliance_runtime_history.build_active_state_intervals(
            states=states,
            window_start=datetime(2026, 3, 20, 10, 0, tzinfo=UTC),
            window_end=datetime(2026, 3, 20, 11, 0, tzinfo=UTC),
            active_states=("heat", "cool"),
        )

        self.assertEqual(
            intervals,
            [
                (
                    datetime(2026, 3, 20, 10, 0, tzinfo=UTC),
                    datetime(2026, 3, 20, 10, 30, tzinfo=UTC),
                ),
                (
                    datetime(2026, 3, 20, 10, 45, tzinfo=UTC),
                    datetime(2026, 3, 20, 11, 0, tzinfo=UTC),
                ),
            ],
        )

    def test_estimate_average_hourly_energy_for_active_intervals(self) -> None:
        entity_states = [
            SimpleNamespace(
                state="heat",
                last_updated=datetime(2026, 3, 20, 10, 0, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="off",
                last_updated=datetime(2026, 3, 20, 10, 30, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="cool",
                last_updated=datetime(2026, 3, 20, 10, 45, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="off",
                last_updated=datetime(2026, 3, 20, 11, 0, tzinfo=UTC),
            ),
        ]
        energy_states = [
            SimpleNamespace(
                state="0.0",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 20, 10, 0, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="0.5",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 20, 10, 30, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="0.75",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 20, 10, 45, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="1.25",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 20, 11, 0, tzinfo=UTC),
            ),
        ]

        self.assertEqual(
            shared_meter_fit.estimate_hourly_energy_kwh(
                entity_states,
                ("heat", "cool"),
                energy_states,
                datetime(2026, 3, 20, 10, 0, tzinfo=UTC),
                datetime(2026, 3, 20, 11, 0, tzinfo=UTC),
                "kWh",
            ),
            1.3333,
        )

    @staticmethod
    def _shared_meter(
        switches: dict[str, tuple[tuple[str, int], ...]],
        readings: tuple[tuple[float, int], ...],
        **options,
    ):
        """The energy fit over hourly switch changes and meter readings."""

        def _at(hour: int) -> datetime:
            return datetime(2026, 3, 20, hour, 0, tzinfo=UTC)

        energy_states = [
            SimpleNamespace(
                state=str(value),
                attributes={"unit_of_measurement": "kWh"},
                last_updated=_at(hour),
            )
            for value, hour in readings
        ]
        return shared_meter_fit.fit_members_from_energy(
            {
                key: (
                    [
                        SimpleNamespace(state=state, last_updated=_at(hour))
                        for state, hour in changes
                    ],
                    ("on",),
                )
                for key, changes in switches.items()
            },
            energy_states,
            _at(readings[0][1]),
            _at(readings[-1][1]),
            "kWh",
            **options,
        )

    def test_members_of_a_meter_are_fitted_from_its_energy(self) -> None:
        for name, switches, readings, expected in (
            (
                # Two only ever seen together at 2 kW: nothing tells them
                # apart. The third never ran.
                "identical",
                {
                    "a": (("on", 10), ("off", 12)),
                    "b": (("on", 10), ("off", 12)),
                    "c": (("off", 10),),
                },
                ((0.0, 10), (2.0, 11), (4.0, 12)),
                {"a": 1.0, "b": 1.0, "c": None},
            ),
            (
                # A alone draws 2 kW, B alone 1 kW, and together 3 kW.
                "unequal",
                {
                    "a": (("on", 10), ("off", 11), ("on", 12), ("off", 13)),
                    "b": (("off", 10), ("on", 11), ("off", 13)),
                },
                ((0.0, 10), (2.0, 11), (3.0, 12), (6.0, 13)),
                {"a": 2.0, "b": 1.0},
            ),
        ):
            with self.subTest(name):
                self.assertEqual(self._shared_meter(switches, readings), expected)

    def test_the_time_the_parent_is_switched_off_teaches_nothing(self) -> None:
        # The breaker idles at 0.5 kW and is off from 13:00 to 17:00, the last
        # hour of it with the heater's switch on. With that time the idle
        # power would read as 0.2 kW and the heater as 1.05 kW.
        weights = self._shared_meter(
            {"a": (("off", 10), ("on", 11), ("off", 12), ("on", 16), ("off", 17))},
            ((0.0, 10), (0.5, 11), (2.5, 12), (3.0, 13), (3.0, 17)),
            switched_off=[
                (
                    datetime(2026, 3, 20, 13, tzinfo=UTC),
                    datetime(2026, 3, 20, 17, tzinfo=UTC),
                )
            ],
        )

        self.assertEqual(weights, {"a": 1.5})


class CumulativeSlotEnergyWindowEndTests(unittest.IsolatedAsyncioTestCase):
    """A reading exactly on the window's end closes the last slot, as it does every inner one.

    The recorder returns rows before its end bound only, so the read has to ask
    for a little more than the window to see the reading that closes it.
    """

    async def test_an_hourly_meter_on_the_hour_reads_its_last_hour(self) -> None:
        start = datetime(2026, 3, 20, 6, 0, tzinfo=TZ)
        # 10, 11, 12, 13 kWh at 06:00, 07:00, 08:00 and 09:00 exactly.
        states = [
            SimpleNamespace(
                state=str(10.0 + hour),
                attributes={"unit_of_measurement": "kWh"},
                last_updated=(start + timedelta(hours=hour)).astimezone(UTC),
            )
            for hour in range(4)
        ]
        recorder = FakeRecorder({"sensor.house_energy": states})
        hass = FakeHass()

        with patch.multiple(
            recorder_slot_energy,
            state_changes_during_period=recorder.state_changes_during_period,
            get_instance=lambda hass: recorder,
        ):
            changes = await recorder_slot_energy.query_cumulative_slot_energy_changes(
                hass,
                "sensor.house_energy",
                local_start=start,
                local_end=start + timedelta(hours=3),
                interval_minutes=60,
            )

        self.assertEqual(
            changes,
            {(start + timedelta(hours=hour)).astimezone(UTC): 1.0 for hour in range(3)},
        )


class CumulativeSlotEnergyAttributeJoinTests(unittest.IsolatedAsyncioTestCase):
    """The attributes join on the cumulative-energy query is conditional.

    The unit is sampled once from the live state and every row falls back to
    it, so the join buys nothing when that sample lands. When it does not, the
    join is the only source of a unit and has to stay: without it every row
    normalizes to None and the history comes back empty.
    """

    LOCAL_START = datetime(2026, 3, 20, 10, 0, tzinfo=TZ)
    LOCAL_END = datetime(2026, 3, 20, 10, 15, tzinfo=TZ)

    async def _query(self, *, live_state, states) -> tuple[dict, bool]:
        recorded_no_attributes: list[bool] = []

        def _fake_state_changes_during_period(*args):
            recorded_no_attributes.append(args[4])
            return {"sensor.house_energy": states}

        hass = SimpleNamespace(
            states=SimpleNamespace(get=lambda entity_id: live_state)
        )
        recorder = SimpleNamespace(
            async_add_executor_job=lambda job: _run_now(job)
        )
        with (
            patch.object(
                recorder_slot_energy,
                "state_changes_during_period",
                _fake_state_changes_during_period,
            ),
            patch.object(
                recorder_slot_energy,
                "get_instance",
                lambda hass: recorder,
            ),
        ):
            changes = await recorder_slot_energy.query_cumulative_slot_energy_changes(
                hass,
                "sensor.house_energy",
                local_start=self.LOCAL_START,
                local_end=self.LOCAL_END,
                interval_minutes=15,
            )
        return changes, recorded_no_attributes[0]

    async def test_live_unit_drops_the_join_and_parses_the_same(self) -> None:
        # What the recorder hands back with no_attributes=True: no unit on any
        # row, only the live state's sample to normalize with.
        states = [
            SimpleNamespace(
                state="1.0",
                attributes={},
                last_updated=datetime(2026, 3, 20, 9, 0, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="1.5",
                attributes={},
                last_updated=datetime(2026, 3, 20, 9, 15, tzinfo=UTC),
            ),
        ]

        changes, no_attributes = await self._query(
            live_state=SimpleNamespace(
                attributes={"unit_of_measurement": "kWh"},
            ),
            states=states,
        )

        self.assertTrue(no_attributes)
        self.assertEqual(
            changes,
            {datetime(2026, 3, 20, 9, 0, tzinfo=UTC): 0.5},
        )

    async def test_missing_live_state_keeps_the_join(self) -> None:
        states = [
            SimpleNamespace(
                state="1.0",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 20, 9, 0, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="1.5",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 20, 9, 15, tzinfo=UTC),
            ),
        ]

        changes, no_attributes = await self._query(live_state=None, states=states)

        self.assertFalse(no_attributes)
        self.assertEqual(
            changes,
            {datetime(2026, 3, 20, 9, 0, tzinfo=UTC): 0.5},
        )


class ActiveEnergyEstimateAttributeJoinTests(unittest.IsolatedAsyncioTestCase):
    """A meter's history read joins attributes conditionally.

    Same trade as the cumulative-energy query: the unit comes from the live
    state when it is there, and only then is the join redundant. Without it
    the join has to stay, or every row normalizes to None and the estimate is
    lost.
    """

    ENTITY_ID = "climate.living_room"
    ENERGY_ENTITY_ID = "sensor.living_room_energy"
    REFERENCE_TIME = datetime(2026, 3, 20, 12, 0, tzinfo=TZ)

    ENTITY_STATES = [
        SimpleNamespace(
            state="heat",
            last_updated=datetime(2026, 3, 19, 20, 0, tzinfo=UTC),
        ),
        SimpleNamespace(
            state="off",
            last_updated=datetime(2026, 3, 19, 21, 0, tzinfo=UTC),
        ),
    ]

    async def _estimate(
        self, *, live_energy_state, energy_states
    ) -> tuple[float | None, bool]:
        recorded_no_attributes: dict[str, bool] = {}

        def _fake_state_changes_during_period(*args):
            entity_id = args[3]
            recorded_no_attributes[entity_id] = args[4]
            if entity_id == self.ENTITY_ID:
                return {entity_id: self.ENTITY_STATES}
            return {entity_id: energy_states}

        hass = SimpleNamespace(
            states=SimpleNamespace(get=lambda entity_id: live_energy_state)
        )
        recorder = SimpleNamespace(async_add_executor_job=_run_now)
        window = shared_meter_fit.lookback_window(self.REFERENCE_TIME, 1)
        with (
            patch.object(
                shared_meter_fit,
                "state_changes_during_period",
                _fake_state_changes_during_period,
            ),
            patch.object(
                shared_meter_fit,
                "get_instance",
                lambda hass: recorder,
            ),
        ):
            entity_states, _unit = await shared_meter_fit.read_entity_history(
                hass, self.ENTITY_ID, *window
            )
            meter_states, unit = await shared_meter_fit.read_entity_history(
                hass, self.ENERGY_ENTITY_ID, *window, with_unit=True
            )
        estimate = shared_meter_fit.estimate_hourly_energy_kwh(
            entity_states, ("heat", "cool"), meter_states, *window, unit
        )
        # An activity entity is read for its state alone, always.
        self.assertTrue(recorded_no_attributes[self.ENTITY_ID])
        return estimate, recorded_no_attributes[self.ENERGY_ENTITY_ID]

    async def test_live_unit_drops_the_join_and_estimates_the_same(self) -> None:
        # What the recorder hands back with no_attributes=True: no unit on any
        # row, only the live state's sample to normalize with.
        energy_states = [
            SimpleNamespace(
                state="1.0",
                attributes={},
                last_updated=datetime(2026, 3, 19, 20, 0, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="1.5",
                attributes={},
                last_updated=datetime(2026, 3, 19, 21, 0, tzinfo=UTC),
            ),
        ]

        estimate, no_attributes = await self._estimate(
            live_energy_state=SimpleNamespace(
                attributes={"unit_of_measurement": "kWh"},
            ),
            energy_states=energy_states,
        )

        self.assertTrue(no_attributes)
        self.assertEqual(estimate, 0.5)

    async def test_missing_live_state_keeps_the_join(self) -> None:
        energy_states = [
            SimpleNamespace(
                state="1.0",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 19, 20, 0, tzinfo=UTC),
            ),
            SimpleNamespace(
                state="1.5",
                attributes={"unit_of_measurement": "kWh"},
                last_updated=datetime(2026, 3, 19, 21, 0, tzinfo=UTC),
            ),
        ]

        estimate, no_attributes = await self._estimate(
            live_energy_state=None,
            energy_states=energy_states,
        )

        self.assertFalse(no_attributes)
        self.assertEqual(estimate, 0.5)


async def _run_now(job):
    return job()


if __name__ == "__main__":
    unittest.main()
