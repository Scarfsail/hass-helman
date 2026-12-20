from __future__ import annotations

import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

from _fakes import (
    DISHWASHER_ENERGY, DISHWASHER_KWH, KITCHEN_OWN_KW,
    KITCHEN_REMAINDER_KWH, FakeHass, FakeRecorder, kitchen_config,
)
from homeassistant.util import dt as dt_util

from custom_components.helman import (
    consumption_forecast_builder,
    consumption_forecast_profiles,
    today_slot_readers,
)
from custom_components.helman.controllables.config import read_carved_meters
from custom_components.helman.house_modes import HouseMode, HouseModeTimeline, HousePeriod

REFERENCE_TIME = datetime.fromisoformat("2026-03-20T21:07:00+01:00")
TZ = ZoneInfo("Europe/Prague")
UTC = timezone.utc


def _make_hass() -> FakeHass:
    hass = FakeHass()
    hass.states = SimpleNamespace(
        get=lambda entity_id: SimpleNamespace(attributes={"unit_of_measurement": "kWh"})
    )
    return hass



class _RecordingSlotHistory:
    """Stands in for the coordinator-owned reader and records what it was asked.

    The builder no longer queries the recorder itself, so what these tests can
    still pin is the shape of the request: which entities, at which reference
    time, and that a build with nothing to serve makes none at all. ``readings``
    is what each entity's read answers (an exception raises); an entity
    missing from it answers nothing.
    """

    def __init__(self, readings: dict | None = None) -> None:
        self.queries: list[tuple[str, datetime]] = []
        self.readings = {} if readings is None else readings

    async def async_query_slot_energy_changes(
        self, entity_id, reference_time, *, interval_minutes
    ):
        self.queries.append((entity_id, reference_time))
        answer = self.readings.get(entity_id, {})
        if isinstance(answer, Exception):
            raise answer
        return answer


def _house_config(*consumers: tuple[str, str]) -> dict:
    """A house forecast on ``sensor.house_total`` carving out each ``(label, meter)``."""
    return {
        "energy_nodes": {
            "house": {"forecast": {"total_energy_entity_id": "sensor.house_total"}}
        },
        "devices": {
            "consumers": [
                {
                    "kind": "generic",
                    "schedulable": True,
                    "id": label.lower(),
                    "name": label,
                    "controls": {"switch": {"entity_id": f"switch.{label.lower()}"}},
                    "consumption": {
                        "energy_entity_id": meter,
                        "projection": {"strategy": "fixed", "hourly_energy_kwh": 0.5},
                    },
                }
                for label, meter in consumers
            ]
        },
    }


def _flat_profile(*, consumers: bool = True):
    """A fitted profile whose 168 bands are all the same, so the assertions
    are about slot arithmetic and scaling, never about the fit."""
    band = consumption_forecast_builder.ForecastBand
    return consumption_forecast_builder.HouseConsumptionProfile(
        schema_version=1,
        history_days=28,
        non_deferrable=[band(4.0, 2.0, 6.0)] * 168,
        consumers=(
            {"sensor.washer_energy": [band(2.0, 1.0, 3.0)] * 168}
            if consumers
            else {}
        ),
    )


async def _actual_history(config: dict, readings: dict, slots: list[datetime]) -> list:
    """The actual history a build reports when today's completed slots are ``slots``."""
    builder = consumption_forecast_builder.ConsumptionForecastBuilder(
        FakeHass(), config, _RecordingSlotHistory(readings)
    )
    with patch.object(
        consumption_forecast_builder, "get_today_completed_local_slots", return_value=slots
    ):
        payload = await builder.build(
            reference_time=REFERENCE_TIME, profile=_flat_profile(), forecast_days=1
        )
    return payload["actualHistory"]


class ConsumptionForecastBuilderTests(unittest.IsolatedAsyncioTestCase):
    def _make_builder(self, *, min_history_days: int = 14, training_window_days: int = 56):
        recorder_module = today_slot_readers
        consumption_module = consumption_forecast_builder
        hass = FakeHass()
        config = {
            "energy_nodes": {
                "house": {
                    "forecast": {
                        "total_energy_entity_id": "sensor.house_total",
                    }
                }
            },
            # Since the v14 relocation these two live at an absolute path, not
            # as siblings of the entity they govern.
            "data_and_learning": {
                "house_consumption": {
                    "min_history_days": min_history_days,
                    "training_window_days": training_window_days,
                }
            },
            # The deferrable split is read off the controllables now: the
            # washer is one because it is a controllable that names its meter,
            # not because a second list said so.
            "devices": {"consumers": [
                {
                    "kind": "generic",
                    "schedulable": True,
                    "id": "washer",
                    "name": "Washer",
                    "controls": {"switch": {"entity_id": "switch.washer"}},
                    "consumption": {
                        "energy_entity_id": "sensor.washer_energy",
                        "projection": {"strategy": "fixed", "hourly_energy_kwh": 0.5},
                    },
                }
            ]},
        }
        self.config = config
        self.slot_history = _RecordingSlotHistory()
        return (
            consumption_module,
            recorder_module,
            consumption_module.ConsumptionForecastBuilder(
                hass, config, self.slot_history
            ),
        )

    async def test_actual_total_does_not_replace_known_decomposition(self):
        slot = datetime(2026, 3, 20, 20, 0, tzinfo=TZ)
        history = await _actual_history(
            _house_config(("Washer", "sensor.washer_energy")),
            {
                "sensor.house_total": {dt_util.as_utc(slot): 0.8},
                "sensor.washer_energy": {dt_util.as_utc(slot): 0.3},
            },
            [slot],
        )
        self.assertEqual(history[0]["total"], {"value": 0.8})
        self.assertEqual(history[0]["nonDeferrable"], {"value": 0.5})
        self.assertEqual(history[0]["deferrableConsumers"][0]["value"], 0.3)

    async def test_kitchen_actuals_carve_only_the_running_dishwasher(self) -> None:
        config = kitchen_config()
        config["energy_nodes"]["house"]["forecast"] = {
            "total_energy_entity_id": "sensor.house_total"
        }
        dishwasher = config["devices"]["consumers"][0]["children"][0]
        dishwasher["schedulable"] = True
        slots = [datetime(2026, 3, 20, hour, 0, tzinfo=TZ) for hour in (10, 11)]
        hour_keys = [dt_util.as_utc(slot) for slot in slots]
        readings = {
            "sensor.house_total": {key: KITCHEN_OWN_KW for key in hour_keys},
            DISHWASHER_ENERGY: {hour_keys[0]: DISHWASHER_KWH},
        }
        # The carved meters the build splits out: the dishwasher alone.
        self.assertEqual(
            [meter["energy_entity_id"] for meter in read_carved_meters(config)],
            [DISHWASHER_ENERGY],
        )

        actual = await _actual_history(config, readings, slots)

        self.assertEqual([entry["nonDeferrable"]["value"] for entry in actual],
                         [KITCHEN_REMAINDER_KWH, KITCHEN_OWN_KW])
        self.assertEqual([entry["deferrableConsumers"][0]["value"] for entry in actual],
                         [DISHWASHER_KWH, 0.0])
        self.assertEqual([entry["deferrableConsumers"][0]["entityId"] for entry in actual],
                         [DISHWASHER_ENERGY, DISHWASHER_ENERGY])

    def _assemble_payload(
        self,
        *,
        reference_time: datetime,
        forecast_days: int,
        consumers: bool = True,
    ) -> dict:
        consumption_module, recorder_module, builder = self._make_builder()

        return builder.assemble(
            _flat_profile(consumers=consumers),
            local_now=dt_util.as_local(reference_time),
            consumers_config=[
                {"energy_entity_id": "sensor.washer_energy", "label": "Washer"}
            ],
            actual_history=[],
            forecast_days=forecast_days,
            training_window_days=56,
            min_history_days=14,
            config_fingerprint="fingerprint",
        )

    def _assemble_across_a_vacation(
        self, *, learned_hours: int, own_forecast: bool = True
    ) -> list[dict]:
        """The current slot and the day after it, a vacation running 23:15 to 05:00."""
        _module, _recorder_module, builder = self._make_builder()
        band = consumption_forecast_builder.ForecastBand
        vacation = replace(
            _flat_profile(),
            non_deferrable=[band(0.4, 0.4, 0.4)] * 168,
            consumers={"sensor.washer_energy": [band(0.0, 0.0, 0.0)] * 168},
            learned_hours=learned_hours,
        )
        payload = builder.assemble(
            replace(_flat_profile(), learned_hours=600, modes={"vacation": vacation}),
            local_now=dt_util.as_local(REFERENCE_TIME),
            consumers_config=[
                {"energy_entity_id": "sensor.washer_energy", "label": "Washer"}
            ],
            actual_history=[],
            forecast_days=1,
            training_window_days=56,
            min_history_days=14,
            config_fingerprint="fingerprint",
            timeline=HouseModeTimeline(
                (
                    HousePeriod(
                        "p1",
                        "vacation",
                        datetime(2026, 3, 20, 23, 20, tzinfo=TZ).astimezone(UTC),
                        datetime(2026, 3, 21, 5, 0, tzinfo=TZ).astimezone(UTC),
                    ),
                )
            ).own_forecast(
                {"vacation": HouseMode("vacation", "Away", None, None, own_forecast)}
            ),
        )
        return [payload["currentSlot"], *payload["series"]]

    def test_the_profile_changes_at_the_period_boundaries(self) -> None:
        slots = self._assemble_across_a_vacation(learned_hours=12)

        away = [slot for slot in slots if slot["nonDeferrable"]["value"] == 0.1]
        self.assertEqual(away[0]["timestamp"], "2026-03-20T23:15:00+01:00")
        self.assertEqual(away[-1]["timestamp"], "2026-03-21T04:45:00+01:00")
        self.assertEqual(len(away), 23)
        # The consumer bands come from the same profile.
        self.assertEqual({slot["deferrableConsumers"][0]["value"] for slot in away}, {0.0})
        home = [slot for slot in slots if slot not in away]
        self.assertEqual({slot["nonDeferrable"]["value"] for slot in home}, {1.0})
        self.assertEqual({slot["deferrableConsumers"][0]["value"] for slot in home}, {0.5})

    def test_forecast_rounds_both_boundaries_in_elapsed_time(self):
        for start, expected in [
            ("2026-07-20T10:35", "2026-07-20T10:30"),
            ("2026-07-20T10:37:30", "2026-07-20T10:45"),
            ("2026-07-20T10:40", "2026-07-20T10:45"),
            ("2026-03-29T01:55", "2026-03-29T03:00"),
        ]:
            with self.subTest(start=start):
                instant = datetime.fromisoformat(start).replace(tzinfo=TZ).astimezone(UTC)
                rounded = datetime.fromisoformat(expected).replace(tzinfo=TZ).astimezone(UTC)
                timeline = HouseModeTimeline((
                    HousePeriod("a", "guests", instant - timedelta(hours=2), instant),
                    HousePeriod("b", "vacation", instant, None),
                ))
                first, second = timeline.forecast().periods
                self.assertEqual(first.end, rounded)
                self.assertEqual(second.start, rounded)
                self.assertIsNone(second.end)
        start = datetime(2026, 7, 20, 10, 33, tzinfo=UTC)
        short = HousePeriod("c", "guests", start, start + timedelta(minutes=3))
        self.assertFalse(HouseModeTimeline((short,)).forecast().periods)

    def test_a_mode_under_twelve_hours_or_without_its_own_forecast_uses_normal(self) -> None:
        for case in ({"learned_hours": 11}, {"learned_hours": 12, "own_forecast": False}):
            with self.subTest(case=case):
                slots = self._assemble_across_a_vacation(**case)

                self.assertEqual({slot["nonDeferrable"]["value"] for slot in slots}, {1.0})

    async def test_build_reports_insufficient_history_below_the_minimum(self) -> None:
        """A profile fitted from three days against a 14-day minimum: no model,
        no series."""
        consumption_module, recorder_module, builder = self._make_builder()
        profile = consumption_module.HouseConsumptionProfile(
            schema_version=1,
            history_days=3,
            non_deferrable=[consumption_module.ForecastBand(1.0, 1.0, 1.0)] * 168,
            consumers={},
        )

        payload = await builder.build(
            reference_time=REFERENCE_TIME,
            profile=profile,
            forecast_days=1,
        )

        self.assertEqual(payload["status"], "insufficient_history")
        self.assertEqual(payload["historyDaysAvailable"], 3)
        self.assertEqual(payload["requiredHistoryDays"], 14)
        self.assertIsNone(payload["model"])
        self.assertEqual(payload["series"], [])
        self.assertNotIn("currentSlot", payload)

    async def test_build_reads_the_minimum_from_training_house_consumption(self) -> None:
        """A non-default value proves the field is read from its new home --
        the v14 relocation moved it out from under energy_nodes.house.forecast."""
        consumption_module, recorder_module, builder = self._make_builder(
            min_history_days=21, training_window_days=90
        )
        profile = consumption_module.HouseConsumptionProfile(
            schema_version=1,
            history_days=10,
            non_deferrable=[consumption_module.ForecastBand(1.0, 1.0, 1.0)] * 168,
            consumers={},
        )

        payload = await builder.build(
            reference_time=REFERENCE_TIME,
            profile=profile,
            forecast_days=1,
        )

        self.assertEqual(payload["status"], "insufficient_history")
        self.assertEqual(payload["requiredHistoryDays"], 21)
        self.assertEqual(payload["trainingWindowDays"], 90)

    async def test_build_without_a_profile_is_unavailable_and_queries_nothing(
        self,
    ) -> None:
        """The whole point of the nightly batch: a build with no profile must
        not reach for the recorder at all, let alone for a training window."""
        consumption_module, recorder_module, builder = self._make_builder()

        payload = await builder.build(
            reference_time=REFERENCE_TIME,
            profile=None,
            forecast_days=1,
        )

        self.assertEqual(payload["status"], "unavailable")
        self.assertEqual(payload["series"], [])
        self.assertEqual(self.slot_history.queries, [])

    async def test_every_payload_matches_the_snapshot_filter_for_its_config(
        self,
    ) -> None:
        """The coordinator's read path trusts this: a snapshot the refresh
        stores always passes ``_has_matching_forecast_snapshot`` for the config
        it was built from, so the getter carries no fingerprint check."""
        from _fakes import FakeStorage, make_forecast_service
        from custom_components.helman.forecast import service as forecast_service_module

        consumption_module, recorder_module, builder = self._make_builder()
        unconfigured = consumption_module.ConsumptionForecastBuilder(
            FakeHass(), {}, self.slot_history
        )
        cases = (
            (builder, self.config, _flat_profile()),
            (builder, self.config, None),
            (unconfigured, {}, None),
        )

        for case_builder, config, profile in cases:
            payload = await case_builder.build(
                reference_time=REFERENCE_TIME, profile=profile
            )
            # Loading a stored snapshot keeps it only when it matches the config;
            # the kept one is the house forecast the next rebuild runs from.
            service = make_forecast_service(
                storage=FakeStorage(config=config, forecast_snapshot=payload)
            )
            rebuilt_from: list[dict] = []

            def rebuild(**kwargs):
                rebuilt_from.append(kwargs["original_house_forecast"])
                return SimpleNamespace(
                    adjusted_house_forecast=kwargs["original_house_forecast"],
                    projection_plan=None,
                    battery_forecast={"status": "not_configured"},
                )

            with patch.object(forecast_service_module, "build_forecast_rebuild", rebuild):
                await service.battery_forecast()

            with self.subTest(status=payload["status"]):
                self.assertEqual(rebuilt_from, [payload])

    async def test_build_issues_no_multi_day_recorder_query(self) -> None:
        """Job #4's acceptance criterion: only today-scoped queries remain."""
        consumption_module, recorder_module, builder = self._make_builder()

        payload = await builder.build(
            reference_time=REFERENCE_TIME,
            profile=_flat_profile(),
            forecast_days=1,
        )

        self.assertEqual(payload["status"], "available")
        # Both queries are the today-scoped slot query, one per entity.
        self.assertEqual(
            [entity_id for entity_id, _ in self.slot_history.queries],
            ["sensor.house_total", "sensor.washer_energy"],
        )

    async def test_build_carries_the_training_metadata_into_the_payload(self) -> None:
        consumption_module, recorder_module, builder = self._make_builder()

        payload = await builder.build(
            reference_time=REFERENCE_TIME,
            profile=_flat_profile(),
            trained_at="2026-03-20T03:00:00+01:00",
            last_outcome="profile_trained",
            forecast_days=1,
        )

        self.assertEqual(payload["trainedAt"], "2026-03-20T03:00:00+01:00")
        self.assertEqual(payload["lastOutcome"], "profile_trained")

    async def test_actual_history_keeps_slot_with_missing_consumer_value(self) -> None:
        slot = datetime(2026, 3, 20, 10, 0, tzinfo=TZ)
        timestamp_key = dt_util.as_utc(slot)

        actual = await _actual_history(
            _house_config(("Washer", "sensor.washer"), ("Pool", "sensor.pool")),
            {"sensor.house_total": {timestamp_key: 2.5}, "sensor.washer": {timestamp_key: 0.75}},
            [slot],
        )

        self.assertEqual(
            actual,
            [{
                "timestamp": slot.isoformat(),
                "total": {"value": 2.5},
                "nonDeferrable": {"value": 1.75},
                "deferrableConsumers": [
                    {"entityId": "sensor.washer", "label": "Washer", "value": 0.75},
                    {"entityId": "sensor.pool", "label": "Pool", "value": 0.0},
                ],
            }],
        )

    async def test_actual_history_keeps_every_house_slot_after_consumer_query_failure(
        self,
    ) -> None:
        slots = [datetime(2026, 3, 20, hour, 0, tzinfo=TZ) for hour in (10, 11)]
        house_by_slot = {
            dt_util.as_utc(slot): value for slot, value in zip(slots, (1.25, 2.5))
        }

        with self.assertLogs(consumption_forecast_builder.__name__, level="WARNING") as logs:
            actual = await _actual_history(
                _house_config(("Pool", "sensor.pool")),
                {
                    "sensor.house_total": house_by_slot,
                    "sensor.pool": RuntimeError("meter offline"),
                },
                slots,
            )

        self.assertEqual(len(actual), 2)
        self.assertEqual([entry["total"]["value"] for entry in actual], [1.25, 2.5])
        self.assertEqual(
            [entry["timestamp"] for entry in actual],
            [slot.isoformat() for slot in slots],
        )
        self.assertEqual(
            [entry["nonDeferrable"]["value"] for entry in actual], [1.25, 2.5]
        )
        self.assertEqual(
            [entry["deferrableConsumers"] for entry in actual],
            [[{"entityId": "sensor.pool", "label": "Pool", "value": 0.0}]] * 2,
        )
        self.assertIn("Failed to query slot history", logs.output[0])

    async def test_actual_history_retains_total_without_materially_negative_residual(self) -> None:
        slot = datetime(2026, 3, 20, 10, 0, tzinfo=TZ)
        timestamp_key = dt_util.as_utc(slot)

        actual = await _actual_history(
            _house_config(("Washer", "sensor.washer")),
            {"sensor.house_total": {timestamp_key: 1.0}, "sensor.washer": {timestamp_key: 1.1}},
            [slot],
        )

        self.assertEqual(actual, [{"timestamp": slot.isoformat(), "total": {"value": 1.0}}])

    async def test_actual_history_skips_slot_without_house_value(self) -> None:
        missing_slot = datetime(2026, 3, 20, 10, 0, tzinfo=TZ)
        present_slot = datetime(2026, 3, 20, 10, 15, tzinfo=TZ)

        actual = await _actual_history(
            _house_config(("Pool", "sensor.pool")),
            {"sensor.house_total": {dt_util.as_utc(present_slot): 1.0}},
            [missing_slot, present_slot],
        )

        self.assertEqual(len(actual), 1)
        self.assertEqual(actual[0]["timestamp"], present_slot.isoformat())
        self.assertEqual(actual[0]["nonDeferrable"]["value"], 1.0)

    def test_assemble_one_day_series_is_canonical_quarter_hour(self) -> None:
        payload = self._assemble_payload(
            reference_time=REFERENCE_TIME,
            forecast_days=1,
        )

        self.assertEqual(payload["currentSlot"]["timestamp"], "2026-03-20T21:00:00+01:00")
        self.assertEqual(len(payload["series"]), 96)
        self.assertEqual(payload["series"][0]["timestamp"], "2026-03-20T21:15:00+01:00")

    def test_assemble_seven_day_series_length_matches_requested_horizon(self) -> None:
        payload = self._assemble_payload(
            reference_time=REFERENCE_TIME,
            forecast_days=7,
        )

        self.assertEqual(len(payload["series"]), 672)

    def test_quarter_hour_values_sum_back_to_hourly_band(self) -> None:
        payload = self._assemble_payload(
            reference_time=REFERENCE_TIME,
            forecast_days=1,
        )

        first_hour_entries = [payload["currentSlot"], *payload["series"][:3]]
        self.assertAlmostEqual(
            sum(entry["nonDeferrable"]["value"] for entry in first_hour_entries),
            4.0,
        )
        self.assertAlmostEqual(
            sum(entry["nonDeferrable"]["lower"] for entry in first_hour_entries),
            2.0,
        )
        self.assertAlmostEqual(
            sum(entry["nonDeferrable"]["upper"] for entry in first_hour_entries),
            6.0,
        )
        self.assertAlmostEqual(
            sum(
                entry["deferrableConsumers"][0]["value"]
                for entry in first_hour_entries
            ),
            2.0,
        )
        self.assertAlmostEqual(
            sum(
                entry["deferrableConsumers"][0]["lower"]
                for entry in first_hour_entries
            ),
            1.0,
        )
        self.assertAlmostEqual(
            sum(
                entry["deferrableConsumers"][0]["upper"]
                for entry in first_hour_entries
            ),
            3.0,
        )

    def test_current_slot_alignment_follows_quarter_hour_boundaries(self) -> None:
        payload = self._assemble_payload(
            reference_time=datetime.fromisoformat("2026-03-20T21:16:00+01:00"),
            forecast_days=1,
        )

        self.assertEqual(payload["currentSlot"]["timestamp"], "2026-03-20T21:15:00+01:00")

    def test_assemble_forecasts_zero_for_a_series_the_profile_lacks(self) -> None:
        """A consumer the profile never saw must not blank the whole payload."""
        payload = self._assemble_payload(
            reference_time=REFERENCE_TIME,
            forecast_days=1,
            consumers=False,
        )

        consumer = payload["currentSlot"]["deferrableConsumers"][0]
        self.assertEqual(consumer["entityId"], "sensor.washer_energy")
        self.assertEqual(consumer["label"], "Washer")
        self.assertEqual(
            (consumer["value"], consumer["lower"], consumer["upper"]),
            (0.0, 0.0, 0.0),
        )
        self.assertEqual(payload["status"], "available")

    def _assert_pure(self, func_object, what: str) -> None:
        """Both halves of the offloaded work must be safe in a worker thread:
        synchronous and never touching ``self._hass``."""
        import ast
        import inspect
        import textwrap

        func = ast.parse(textwrap.dedent(inspect.getsource(func_object))).body[0]
        self.assertNotIsInstance(
            func, ast.AsyncFunctionDef, f"{what} must be synchronous"
        )
        for node in ast.walk(func):
            self.assertNotIsInstance(node, ast.Await, f"{what} must not await")
            if (
                isinstance(node, ast.Attribute)
                and isinstance(node.value, ast.Name)
                and node.value.id == "self"
            ):
                self.assertNotEqual(
                    node.attr,
                    "_hass",
                    f"{what} must not touch self._hass (runs off-loop)",
                )

    def test_assemble_is_pure_no_hass_no_await(self) -> None:
        self._assert_pure(
            consumption_forecast_builder.ConsumptionForecastBuilder.assemble,
            "assembly",
        )

    def test_fit_house_profile_is_pure_no_hass_no_await(self) -> None:
        self._assert_pure(consumption_forecast_profiles.fit_house_profile, "the fit")


class ConsumptionForecastBuilderCacheTests(unittest.IsolatedAsyncioTestCase):
    """The slot-history cache lives on the reader the coordinator owns.

    The builder is constructed fresh on every refresh, so a cache held by the
    builder could never produce a hit. These tests wire it the way the
    coordinator does — one reader, a new builder per refresh — and fail if
    today's completed slots go back to being re-read in full.
    """

    ENTITY_ID = "sensor.a"

    def _make_modules(self):
        return consumption_forecast_builder, today_slot_readers

    @staticmethod
    def _states() -> list[SimpleNamespace]:
        """A counter climbing 0.1 kWh every quarter hour from local midnight."""
        midnight = datetime(2026, 5, 10, 0, 0, tzinfo=TZ)
        return [
            SimpleNamespace(
                state=str(round(index * 0.1, 4)),
                attributes={"unit_of_measurement": "kWh"},
                last_updated=dt_util.as_utc(
                    midnight + timedelta(minutes=15 * index)
                ),
            )
            for index in range(96)
        ]

    async def _refresh(
        self,
        consumption_module,
        recorder_module,
        reader,
        *,
        reference_time: datetime,
        windows: list[tuple[datetime, datetime]],
    ) -> dict:
        """One production-shaped refresh: a brand new builder, the same reader."""
        recorder = FakeRecorder({self.ENTITY_ID: self._states()})
        # The house meter is the one entity read, so every window is its own.
        config = {
            "energy_nodes": {
                "house": {"forecast": {"total_energy_entity_id": self.ENTITY_ID}}
            }
        }
        builder = consumption_module.ConsumptionForecastBuilder(
            _make_hass(), config, reader
        )
        with (
            patch.object(
                recorder_module,
                "state_changes_during_period",
                recorder.state_changes_during_period,
            ),
            patch.object(recorder_module, "get_instance", lambda hass: recorder),
        ):
            payload = await builder.build(
                reference_time=reference_time,
                profile=_flat_profile(consumers=False),
                forecast_days=1,
            )
        windows.extend(recorder.windows)
        return {entry["timestamp"]: entry["total"] for entry in payload["actualHistory"]}

    async def test_a_later_refresh_reads_only_the_unsettled_tail(self) -> None:
        consumption_module, recorder_module = self._make_modules()
        reader = recorder_module.TodaySlotEnergyReader(_make_hass())
        windows: list[tuple[datetime, datetime]] = []

        await self._refresh(
            consumption_module,
            recorder_module,
            reader,
            reference_time=datetime(2026, 5, 10, 23, 30, tzinfo=TZ),
            windows=windows,
        )
        values = await self._refresh(
            consumption_module,
            recorder_module,
            reader,
            reference_time=datetime(2026, 5, 10, 23, 50, tzinfo=TZ),
            windows=windows,
        )

        # The first refresh of the day has to read the day -- widened back by
        # the 15-minute grid's 30-minute staleness limit (decision 4), so a
        # carry spanning the window start can still be judged on its true age
        # -- and the second reads only what could still change: the slots
        # inside the rebound window.
        self.assertEqual(
            windows[0],
            (
                dt_util.as_utc(datetime(2026, 5, 9, 23, 30, tzinfo=TZ)),
                dt_util.as_utc(datetime(2026, 5, 10, 23, 30, tzinfo=TZ))
                + timedelta(microseconds=1),
            ),
        )
        self.assertEqual(
            windows[1],
            (
                dt_util.as_utc(datetime(2026, 5, 10, 22, 45, tzinfo=TZ)),
                dt_util.as_utc(datetime(2026, 5, 10, 23, 45, tzinfo=TZ))
                + timedelta(microseconds=1),
            ),
        )
        # And the answer is still the whole day, not just the tail.
        self.assertEqual(len(values), 95)

    async def test_the_cached_refresh_matches_a_cold_one(self) -> None:
        consumption_module, recorder_module = self._make_modules()
        reader = recorder_module.TodaySlotEnergyReader(_make_hass())
        windows: list[tuple[datetime, datetime]] = []

        for hour in range(1, 24):
            await self._refresh(
                consumption_module,
                recorder_module,
                reader,
                reference_time=datetime(2026, 5, 10, hour, 50, tzinfo=TZ),
                windows=windows,
            )
        warm = await self._refresh(
            consumption_module,
            recorder_module,
            reader,
            reference_time=datetime(2026, 5, 10, 23, 50, tzinfo=TZ),
            windows=windows,
        )
        cold = await self._refresh(
            consumption_module,
            recorder_module,
            recorder_module.TodaySlotEnergyReader(_make_hass()),
            reference_time=datetime(2026, 5, 10, 23, 50, tzinfo=TZ),
            windows=windows,
        )

        self.assertEqual(warm, cold)


if __name__ == "__main__":
    unittest.main()
