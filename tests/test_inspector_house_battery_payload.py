from __future__ import annotations

import unittest
from contextlib import ExitStack
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from _fakes import DummyStore as _DummyStore, inspector_recorder, solar_inspector
from _fakes import FakeInspectorLiveSources, _bias_service_config, frozen_now
from homeassistant.components import recorder

from custom_components.helman import recorder_slot_energy, recorder_statistics_span
from custom_components.helman.solar_bias_correction.trainer import compute_fingerprint
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_inspector import service as service_mod

TARGET_DATE = "2026-05-10"

HOUSE_FC_POINTS = [
    {"timestamp": f"{TARGET_DATE}T00:00:00+02:00", "wh": 200.0}
]
HOUSE_ACTUAL_POINTS = [
    {"timestamp": f"{TARGET_DATE}T00:00:00+02:00", "wh": 180.0}
]
BATTERY_SNAPSHOT = {
    "status": "available",
    "series": [
        {"timestamp": f"{TARGET_DATE}T18:00:00+02:00", "socPct": 65.0},
    ],
}


async def _battery_forecast_provider():
    return BATTERY_SNAPSHOT


@pytest.fixture(autouse=True)
def _fixed_now(freeze_now):
    freeze_now(datetime.fromisoformat("2026-05-11T10:00:00+02:00"))


def _make_cfg():
    return models.BiasConfig(
        enabled=True,
        min_history_days=2,
        training_time="03:00",
        clamp_min=0.3,
        clamp_max=2.0,
        aggregation_method="ratio_of_sums",
        daily_energy_entity_ids=["sensor.solar_today", "sensor.solar_tomorrow"],
        total_energy_entity_id="sensor.solar_total",
    )


def _slot_energy_kwh_by_entity(
    consumer_slot_by_entity: dict[str, dict[str, float]] | None,
) -> dict[str, dict[datetime, float]]:
    """The batched meter read's shape, from per-consumer ``{"HH:MM": Wh}`` maps.

    The inspector reads every cumulative meter for the day in one recorder query
    and hands the result to the shaping steps, so a test stubs that one read.
    """
    return {
        entity_id: {
            datetime.fromisoformat(f"{TARGET_DATE}T{slot}:00+02:00"): wh / 1000.0
            for slot, wh in by_slot.items()
        }
        for entity_id, by_slot in (consumer_slot_by_entity or {}).items()
    }


async def _inspector_payload(
    _history=None,
    _consumer_slot_by_entity=None,
    _numeric_read_fails=False,
    _meter_batch_fails=False,
    _soc_readings=None,
    _target_date=TARGET_DATE,
    **service_kwargs,
):
    """The inspector day for ``_target_date``; ``_soc_readings`` replaces the SoC
    sensor's readings with its own ``{instant: pct}``."""
    hass = SimpleNamespace(
        config=SimpleNamespace(time_zone="Europe/Prague"),
        bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
        data={},
    )
    bounds = service_kwargs.pop("battery_soc_bounds_entity_id_provider", lambda: None)()
    device_consumers = (
        service_kwargs.pop("house_device_consumers", None)
        or service_kwargs.pop("house_device_consumers_provider", None)
    )
    soc_bounds = (
        service_kwargs.pop("battery_soc_bounds", None)
        or service_kwargs.pop("battery_soc_bounds_provider", None)
    )
    live_sources = FakeInspectorLiveSources(
        battery_forecast=_battery_forecast_provider,
        house_device_consumers=device_consumers,
        battery_soc_bounds=soc_bounds,
    )
    service = solar_inspector(
        hass,
        _DummyStore(),
        _make_cfg(),
        live_sources=live_sources,
        **service_kwargs,
        config=_bias_service_config(
            _make_cfg(),
            house="sensor.house_energy",
            soc="sensor.battery_soc",
            soc_bounds=bounds,
        ),
        profile=models.SolarBiasProfile(factors={}, omitted_slots=[]),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-05-01T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=5,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=0,
            last_outcome="profile_trained",
        ),
    )

    # The battery SoC sensor and the two SoC-bound sensors come out of one
    # batched numeric read, so a test seeds that one read by entity id.
    numeric_history = {"sensor.battery_soc": {"00:00": 88.0}, **(_history or {})}
    meters = {
        "sensor.house_energy": {"00:00": HOUSE_ACTUAL_POINTS[0]["wh"]},
        **(_consumer_slot_by_entity or {}),
    }

    with inspector_recorder(
        meters=_slot_energy_kwh_by_entity(meters),
        numeric={
            entity_id: {
                datetime.fromisoformat(f"{TARGET_DATE}T{slot}:00+02:00"): value
                for slot, value in by_slot.items()
            }
            for entity_id, by_slot in numeric_history.items()
        }
        | ({"sensor.battery_soc": _soc_readings} if _soc_readings else {}),
    ), patch.object(
        recorder,
        "get_instance",
        lambda hass: SimpleNamespace(keep_days=10, auto_purge=True),
    ), patch.object(
        recorder_statistics_span,
        "query_oldest_statistics_date",
        AsyncMock(return_value=date(2026, 5, 1)),
    ), patch.object(
        service_mod,
        "load_house_forecast_points_for_day",
        AsyncMock(return_value=HOUSE_FC_POINTS),
    ), ExitStack() as failures:
        # What a recorder that raises looks like to each read.
        busy = AsyncMock(side_effect=RuntimeError("recorder is busy"))
        if _numeric_read_fails:
            failures.enter_context(patch.object(service_mod, "read_states", busy))
        if _meter_batch_fails:
            failures.enter_context(
                patch.object(
                    recorder_slot_energy,
                    "query_cumulative_slot_energy_changes_for_entities",
                    busy,
                )
            )
        return await service.async_get_inspector_day(_target_date)


class TestInspectorHouseBatteryPayload(unittest.IsolatedAsyncioTestCase):

    async def test_inspector_payload_includes_house_and_battery_fields(self):
        payload = await _inspector_payload()

        # series
        self.assertEqual(payload["series"]["houseForecast"][0]["valueWh"], 200.0)
        self.assertEqual(payload["series"]["houseActual"][0]["valueWh"], 180.0)
        self.assertEqual(payload["series"]["batterySocActual"][0]["slot"], "00:00")
        self.assertAlmostEqual(payload["series"]["batterySocActual"][0]["pct"], 88.0)

        # totals
        self.assertEqual(payload["totals"]["houseForecastWh"], 200.0)
        self.assertEqual(payload["totals"]["houseActualWh"], 180.0)

    async def test_house_actual_breakdown_splits_base_and_appliances(self):
        payload = await _inspector_payload(
            house_device_consumers_provider=lambda: [
                {
                    "energy_entity_id": "sensor.dishwasher",
                    "label": "Dishwasher",
                    "deferrable": True,
                    "ids": ["dishwasher"],
                },
                # A roster entry that declares no controllable keys off nothing.
                {"energy_entity_id": "sensor.ev", "label": "EV charger", "deferrable": True},
            ],
            _consumer_slot_by_entity={
                "sensor.dishwasher": {"00:00": 50.0},
                "sensor.ev": {"00:00": 30.0},
            },
        )

        breakdown = payload["series"]["houseActualBreakdown"]
        self.assertEqual(len(breakdown), 1)
        slot = breakdown[0]
        self.assertEqual(slot["slot"], "00:00")
        # House actual is 180 Wh; the two appliances take 80, so base is 100.
        self.assertEqual(slot["unmeasuredWh"], 100.0)
        self.assertEqual(
            slot["appliances"],
            [
                {
                    "entityId": "sensor.dishwasher",
                    "label": "Dishwasher",
                    "wh": 50.0,
                    "switchEntityId": None,
                    "powerEntityId": None,
                    "deferrable": True,
                    "controllableIds": ["dishwasher"],
                },
                {
                    "entityId": "sensor.ev",
                    "label": "EV charger",
                    "wh": 30.0,
                    "switchEntityId": None,
                    "powerEntityId": None,
                    "deferrable": True,
                    "controllableIds": [],
                },
            ],
        )
        # Base plus appliances reconciles with the plain house actual figure.
        total = slot["unmeasuredWh"] + sum(a["wh"] for a in slot["appliances"])
        self.assertEqual(total, payload["series"]["houseActual"][0]["valueWh"])

    async def test_house_actual_breakdown_subtracts_schedulable_child_from_parent(self):
        payload = await _inspector_payload(
            house_device_consumers_provider=lambda: [
                {
                    "energy_entity_id": "sensor.circuit",
                    "label": "Circuit",
                    "metered_children": ["sensor.dishwasher"],
                },
                {
                    "energy_entity_id": "sensor.dishwasher",
                    "label": "Dishwasher",
                    "deferrable": True,
                },
            ],
            _consumer_slot_by_entity={
                "sensor.circuit": {"00:00": 130.0},
                "sensor.dishwasher": {"00:00": 100.0},
            },
        )

        slot = payload["series"]["houseActualBreakdown"][0]
        self.assertEqual(
            {item["entityId"]: item["wh"] for item in slot["appliances"]},
            {"sensor.circuit": 30.0, "sensor.dishwasher": 100.0},
        )
        self.assertEqual(slot["unmeasuredWh"], 50.0)
        self.assertEqual(
            slot["unmeasuredWh"] + sum(item["wh"] for item in slot["appliances"]),
            payload["series"]["houseActual"][0]["valueWh"],
        )

    async def test_house_actual_breakdown_uses_tree_names_controls_and_attribution(self):
        # The tree descriptor is the only source of names, controls and grouping.
        async def _devices():
            return [
                {
                    "energy_entity_id": "sensor.ev",
                    "label": "EV (tree)",
                    "deferrable": True,
                    "switch_entity_id": "switch.ev",
                    "power_entity_id": "sensor.ev_power",
                },
                {
                    "energy_entity_id": "sensor.fridge",
                    "label": "Fridge",
                    "switch_entity_id": "switch.fridge",
                    "power_entity_id": "sensor.fridge_power",
                },
            ]

        payload = await _inspector_payload(
            house_device_consumers_provider=_devices,
            _consumer_slot_by_entity={
                "sensor.ev": {"00:00": 30.0},
                "sensor.fridge": {"00:00": 20.0},
            },
        )

        slot = payload["series"]["houseActualBreakdown"][0]
        # The EV retains all metadata from the tree.
        self.assertEqual(
            slot["appliances"],
            [
                {
                    "entityId": "sensor.ev",
                    "label": "EV (tree)",
                    "wh": 30.0,
                    "switchEntityId": "switch.ev",
                    "powerEntityId": "sensor.ev_power",
                    "deferrable": True,
                    "controllableIds": [],
                },
                {
                    "entityId": "sensor.fridge",
                    "label": "Fridge",
                    "wh": 20.0,
                    "switchEntityId": "switch.fridge",
                    "powerEntityId": "sensor.fridge_power",
                    "deferrable": False,
                    "controllableIds": [],
                },
            ],
        )
        # House 180 − (30 + 20) = 130 unmeasured remainder.
        self.assertEqual(slot["unmeasuredWh"], 130.0)

    async def test_house_actual_breakdown_marks_deferrable_consumers(self):
        # Own-load attribution comes from the shared tree, even with a control id.
        async def _devices():
            return [
                {"energy_entity_id": "sensor.dishwasher", "label": "Dishwasher", "deferrable": True},
                {"energy_entity_id": "sensor.ev", "label": "EV (tree)", "deferrable": True},
                {"energy_entity_id": "sensor.fridge", "label": "Fridge", "ids": ["mixed"]},
            ]

        payload = await _inspector_payload(
            house_device_consumers_provider=_devices,
            _consumer_slot_by_entity={
                "sensor.dishwasher": {"00:00": 50.0},
                "sensor.ev": {"00:00": 30.0},
                "sensor.fridge": {"00:00": 20.0},
            },
        )

        slot = payload["series"]["houseActualBreakdown"][0]
        self.assertEqual(
            {a["entityId"]: a["deferrable"] for a in slot["appliances"]},
            {
                "sensor.dishwasher": True,
                "sensor.ev": True,
                "sensor.fridge": False,
            },
        )

    async def test_house_actual_breakdown_clamps_negative_base(self):
        # Appliances momentarily over-report past the house total: base floors at 0.
        payload = await _inspector_payload(
            house_device_consumers_provider=lambda: [
                {"energy_entity_id": "sensor.ev", "label": "EV charger", "deferrable": True},
            ],
            _consumer_slot_by_entity={"sensor.ev": {"00:00": 250.0}},
        )

        slot = payload["series"]["houseActualBreakdown"][0]
        self.assertEqual(slot["unmeasuredWh"], 0.0)
        self.assertEqual(slot["appliances"][0]["wh"], 250.0)

    async def test_the_remainder_label_is_the_frontends_not_the_payloads(self):
        payload = await _inspector_payload()

        self.assertNotIn("houseUnmeasuredLabel", payload)

    async def test_house_actual_breakdown_absent_without_consumers(self):
        payload = await _inspector_payload()

        self.assertEqual(payload["series"]["houseActualBreakdown"], [])

    async def test_battery_soc_bounds_fall_back_to_live_values_per_slot(self):
        payload = await _inspector_payload(
            battery_soc_bounds_provider=lambda: (10.0, 95.0)
        )

        bounds = payload["batterySocBounds"]
        self.assertEqual(len(bounds), 96)
        self.assertEqual(bounds[0], {"slot": "00:00", "minPct": 10.0, "maxPct": 95.0})
        self.assertEqual(bounds[-1], {"slot": "23:45", "minPct": 10.0, "maxPct": 95.0})

    async def test_battery_soc_bounds_prefer_recorded_history_per_slot(self):
        # The bound sensors were first recorded at 00:15, when the floor was
        # raised to 30%: the slot before that has no reading and falls back to
        # the bounds set right now, and the recorded value holds from it on.
        payload = await _inspector_payload(
            battery_soc_bounds_provider=lambda: (10.0, 100.0),
            battery_soc_bounds_entity_id_provider=lambda: (
                "sensor.min_soc",
                "sensor.max_soc",
            ),
            _history={
                "sensor.min_soc": {"00:15": 30.0},
                "sensor.max_soc": {"00:15": 80.0},
            },
        )

        bounds = {b["slot"]: b for b in payload["batterySocBounds"]}
        self.assertEqual(bounds["00:00"], {"slot": "00:00", "minPct": 10.0, "maxPct": 100.0})
        self.assertEqual(bounds["00:15"], {"slot": "00:15", "minPct": 30.0, "maxPct": 80.0})
        self.assertEqual(bounds["12:00"], {"slot": "12:00", "minPct": 30.0, "maxPct": 80.0})

    async def test_inspector_payload_omits_unconfigured_battery_soc_bounds(self):
        payload = await _inspector_payload()

        self.assertEqual(payload["batterySocBounds"], [])

    async def test_inspector_payload_survives_failing_bounds_provider(self):
        def _boom():
            raise RuntimeError("battery bounds entity is unavailable")

        payload = await _inspector_payload(battery_soc_bounds_provider=_boom)

        self.assertEqual(payload["batterySocBounds"], [])

    async def test_a_failed_meter_batch_still_draws_the_solar_curve(self):
        # The solar actuals used to be their own recorder read, so a meter read
        # that failed cost the house/grid/battery series and left the solar
        # curve drawn. Reading them off the batch must not quietly tie the two
        # together: the purge heuristic only trusts a read that answered, so a
        # batch failure that took solar with it would blank the whole day.
        with patch.object(
            service_mod,
            "load_actuals_for_day",
            AsyncMock(return_value={"09:00": 250.0}),
        ) as fallback:
            payload = await _inspector_payload(_meter_batch_fails=True)

        fallback.assert_awaited_once()
        actual = payload["series"]["actual"]
        self.assertEqual(len(actual), 1)
        self.assertEqual(actual[0]["valueWh"], 250.0)
        self.assertEqual(actual[0]["slot"], "09:00")
        # The series the batch owed are the ones that went missing.
        self.assertEqual(payload["series"]["houseActualBreakdown"], [])

    async def test_the_soc_history_reads_one_repeated_hour_on_the_fall_back_night(self):
        # 00:00-01:45 UTC on 25 Oct 2026 is 02:00-02:45 in Prague twice: the
        # first pass reads 50-53 %, the second 60-63 %. Each wall-clock slot
        # takes the first pass; 03:00 comes after both.
        night = datetime(2026, 10, 25, 0, 0, tzinfo=timezone.utc)
        readings = {
            night + timedelta(minutes=15 * index): float(pct)
            for index, pct in enumerate([50, 51, 52, 53, 60, 61, 62, 63])
        }
        with frozen_now(datetime.fromisoformat("2026-10-25T10:00:00+01:00")):
            payload = await _inspector_payload(
                _soc_readings=readings, _target_date="2026-10-25"
            )

        soc = {point["slot"]: point["pct"] for point in payload["series"]["batterySocActual"]}
        self.assertEqual(
            [soc[slot] for slot in ("02:00", "02:15", "02:30", "02:45", "03:00")],
            [50.0, 51.0, 52.0, 53.0, 63.0],
        )

    async def test_the_soc_history_skips_the_missing_hour_on_the_spring_forward_night(self):
        # 01:00-01:45 UTC on 29 Mar 2026 is 03:00-03:45 CEST in Prague; the
        # 02:xx wall-clock slots do not exist and must not take those readings.
        morning = datetime(2026, 3, 29, 1, 0, tzinfo=timezone.utc)
        readings = {
            morning + timedelta(minutes=15 * index): float(pct)
            for index, pct in enumerate([50, 51, 52, 53])
        }
        with frozen_now(datetime.fromisoformat("2026-03-29T10:00:00+02:00")):
            payload = await _inspector_payload(
                _soc_readings=readings, _target_date="2026-03-29"
            )

        soc = {point["slot"]: point["pct"] for point in payload["series"]["batterySocActual"]}
        self.assertEqual(
            [soc[slot] for slot in ("03:00", "03:15", "03:30", "03:45")],
            [50.0, 51.0, 52.0, 53.0],
        )
        self.assertFalse({"02:00", "02:15", "02:30", "02:45"} & soc.keys())

    async def test_a_failed_numeric_read_falls_back_and_manufactures_no_zeros(self):
        # SoC and both bounds share one recorder read now, so a read that fails
        # costs all three at once. Each still degrades the way it always did:
        # the bounds fall back to the window set right now — never to zero — and
        # the SoC series is absent rather than a flat line at nought.
        payload = await _inspector_payload(
            battery_soc_bounds_provider=lambda: (10.0, 95.0),
            battery_soc_bounds_entity_id_provider=lambda: (
                "sensor.min_soc",
                "sensor.max_soc",
            ),
            _numeric_read_fails=True,
        )

        bounds = payload["batterySocBounds"]
        self.assertEqual(len(bounds), 96)
        self.assertEqual(bounds[0], {"slot": "00:00", "minPct": 10.0, "maxPct": 95.0})
        self.assertEqual(payload["series"]["batterySocActual"], [])
