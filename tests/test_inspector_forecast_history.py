from __future__ import annotations

import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

from _fakes import DummyStore as _DummyStore, inspector_recorder, solar_inspector
from _fakes import (
    FakeInspectorLiveSources,
    _bias_service_config,
    flow_directions,
    frozen_now,
)

from custom_components.helman.solar_bias_correction.trainer import compute_fingerprint
from custom_components.helman.solar_bias_correction import models
from custom_components.helman.solar_inspector import service as service_mod

NOW = "2026-05-11T10:07:00+02:00"
TODAY = "2026-05-11"
PAST_DAY = "2026-05-10"

PRAGUE = ZoneInfo("Europe/Prague")


def _archived_points(
    day_slots: dict[str, dict], *, on_date: str
) -> tuple[list, list, list, list]:
    """A ``{"HH:MM": {...}}`` map as the 4-tuple the recorder reader returns.

    The store is gone; its series are entities now, so a test that used to
    seed ``BatteryForecastHistoryStore`` seeds this shape instead and patches
    ``load_battery_forecast_points_for_day`` with it. SoC comes back as
    ``{"slot", "pct"}`` and the three Wh series as ``{"timestamp", "wh"}`` — the
    same shapes the whole-day loader emits.
    """
    soc: list[dict] = []
    battery_net: list[dict] = []
    grid_import: list[dict] = []
    grid_export: list[dict] = []
    for slot in sorted(day_slots):
        values = day_slots[slot]
        timestamp = f"{on_date}T{slot}:00+02:00"
        if "socPct" in values:
            soc.append({"slot": slot, "pct": values["socPct"]})
        for key, bucket in (
            ("batteryNetWh", battery_net),
            ("gridImportWh", grid_import),
            ("gridExportWh", grid_export),
        ):
            if key in values:
                bucket.append({"timestamp": timestamp, "wh": values[key]})
    return soc, battery_net, grid_import, grid_export


def _snapshot(*entries: dict) -> dict:
    return {"status": "available", "series": list(entries)}


def _entry(
    timestamp: str,
    *,
    soc: float,
    imported: float = 0.0,
    exported: float = 0.0,
    charged: float | None = None,
    discharged: float | None = None,
) -> dict:
    entry = {
        "timestamp": timestamp,
        "socPct": soc,
        "importedFromGridKwh": imported,
        "exportedToGridKwh": exported,
    }
    # Left out entirely when unset, so a slot can stand in for a snapshot that
    # carries no battery charge/discharge fields at all.
    if charged is not None:
        entry["chargedKwh"] = charged
    if discharged is not None:
        entry["dischargedKwh"] = discharged
    return entry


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


class _InspectorHarness(unittest.IsolatedAsyncioTestCase):
    """A bias service wired to a fixed battery snapshot, plus the inspector call
    with the clock and every recorder read pinned. The battery-forecast
    series' recorder history is fed through ``load_battery_forecast_points_for_day``."""

    def _service(
        self,
        snapshot,
        *,
        house_forecast=None,
        composition=None,
        scheduled=(),
        device_consumers=None,
    ):
        hass = SimpleNamespace(
            config=SimpleNamespace(time_zone="Europe/Prague"),
            bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
        )
        service = solar_inspector(
            hass,
            _DummyStore(),
            _make_cfg(),
            live_sources=FakeInspectorLiveSources(
                battery_forecast=lambda: snapshot,
                house_forecast_snapshot=house_forecast,
                house_forecast_composition=composition,
                house_device_consumers=device_consumers,
            ),
            config=_bias_service_config(
                _make_cfg(),
                soc="sensor.battery_soc",
                house="sensor.house_energy",
                grid_import="sensor.grid_import",
                grid_export="sensor.grid_export",
                battery_charge="sensor.battery_charge",
                battery_discharge="sensor.battery_discharge",
                scheduled=scheduled,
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
        return service

    async def _inspect(
        self,
        service,
        target_date,
        *,
        house_forecast_points=None,
        actuals_by_slot=None,
        house_actual=None,
        battery_soc_actual=None,
        grid_actual=None,
        battery_actual=None,
        archived_points=None,
        now: str | None = None,
    ):
        effective_now = now or NOW

        def _kwh(points, *, sign=1.0):
            # Signed Wh points as one side of a meter pair: the side whose sign
            # matches keeps the energy, the other side records nothing.
            return {
                datetime.fromisoformat(point["timestamp"]): sign * point["wh"] / 1000.0
                for point in points or []
                if sign * point["wh"] > 0
            }

        # Every measured series comes out of the one meter batch; slot keys of
        # the solar actuals are local ``HH:MM`` on the day under test. The
        # probe keeps an elapsed day with no stated purge horizon on raw states.
        meters = {
            "sensor.__probe__": {datetime.fromisoformat(effective_now): 1.0},
            "sensor.solar_total": {
                datetime.fromisoformat(f"{target_date}T{slot}:00+02:00"): wh / 1000.0
                for slot, wh in (actuals_by_slot or {}).items()
            },
            "sensor.house_energy": _kwh(house_actual),
            "sensor.grid_export": _kwh(grid_actual),
            "sensor.grid_import": _kwh(grid_actual, sign=-1.0),
            "sensor.battery_charge": _kwh(battery_actual),
            "sensor.battery_discharge": _kwh(battery_actual, sign=-1.0),
        }
        numeric = {
            "sensor.battery_soc": {
                datetime.fromisoformat(f"{target_date}T{point['slot']}:00+02:00"): point["pct"]
                for point in battery_soc_actual or []
            }
        }
        with frozen_now(datetime.fromisoformat(effective_now)), inspector_recorder(
            meters=meters, numeric=numeric
        ), patch.object(
            service_mod,
            "load_battery_forecast_points_for_day",
            AsyncMock(return_value=archived_points or ([], [], [], [])),
        ), patch.object(
            service_mod,
            "load_house_forecast_points_for_day",
            AsyncMock(return_value=house_forecast_points or []),
        ):
            return await service.async_get_inspector_day(target_date)

    async def test_past_day_serves_the_whole_recorded_day(self):
        archived = _archived_points(
            {
                "00:00": {"socPct": 40.0, "gridImportWh": 100.0, "gridExportWh": 0.0},
                "23:45": {"socPct": 80.0, "gridImportWh": 30.0, "gridExportWh": 250.0},
            },
            on_date=PAST_DAY,
        )
        payload = await self._inspect(
            self._service(_snapshot()), PAST_DAY, archived_points=archived
        )

        soc = payload["series"]["batterySocForecast"]
        self.assertEqual([p["slot"] for p in soc], ["00:00", "23:45"])
        self.assertEqual(
            flow_directions(payload, "gridImportForecast", "gridExportForecast"),
            [("00:00", 100.0, 0.0), ("23:45", 30.0, 250.0)],
        )

    async def test_today_joins_the_recorder_to_the_live_snapshot_without_overlap(self):
        # Now is 10:07, so the current slot is 10:00 and the snapshot starts at 10:15.
        archived = _archived_points(
            {
                "09:45": {"socPct": 45.0, "gridImportWh": 50.0, "gridExportWh": 10.0},
                "10:00": {"socPct": 48.0, "gridImportWh": 25.0, "gridExportWh": 0.0},
                # A stale future slot left by an earlier build must not win over
                # the live snapshot; the cutoff at 10:15 drops it.
                "10:15": {"socPct": 1.0, "gridImportWh": 1.0, "gridExportWh": 1.0},
            },
            on_date=TODAY,
        )
        snapshot = _snapshot(
            _entry(f"{TODAY}T10:15:00+02:00", soc=52.0, exported=0.1),
            _entry(f"{TODAY}T18:00:00+02:00", soc=90.0, exported=0.3),
        )
        payload = await self._inspect(
            self._service(snapshot), TODAY, archived_points=archived
        )

        soc = payload["series"]["batterySocForecast"]
        self.assertEqual([p["slot"] for p in soc], ["09:45", "10:00", "10:15", "18:00"])
        # The live snapshot owns 10:15, not the stale recorded value.
        self.assertEqual(soc[2]["pct"], 52.0)

        self.assertEqual(
            flow_directions(payload, "gridImportForecast", "gridExportForecast"),
            [
                ("09:45", 50.0, 10.0),
                ("10:00", 25.0, 0.0),
                ("10:15", 0.0, 100.0),
                ("18:00", 0.0, 300.0),
            ],
        )

    async def test_without_recorded_history_today_still_starts_at_the_live_snapshot(self):
        snapshot = _snapshot(_entry(f"{TODAY}T10:15:00+02:00", soc=52.0))
        payload = await self._inspect(self._service(snapshot), TODAY)

        soc = payload["series"]["batterySocForecast"]
        self.assertEqual([p["slot"] for p in soc], ["10:15"])

    async def test_today_house_forecast_joins_recorder_to_the_live_slot_and_snapshot(self):
        """Three sources, one series, no slot served by two of them.

        The recorder covers the slots that have elapsed; the slot in progress is
        summed from the live composition, so its total and the parts drawn under
        it are one vintage; the snapshot covers the slots after it. Past its own
        boundary the recorder is useless anyway: it holds its last value flat all
        the way to midnight.
        """
        recorder_points = [
            {"timestamp": f"{TODAY}T09:45:00+02:00", "wh": 100.0},
            # The archive's stale sample of the slot in progress, taken before the
            # schedule the composition describes: the composition supersedes it.
            {"timestamp": f"{TODAY}T10:00:00+02:00", "wh": 999.0},
            {"timestamp": f"{TODAY}T10:15:00+02:00", "wh": 999.0},
            {"timestamp": f"{TODAY}T10:30:00+02:00", "wh": 999.0},
        ]
        house_forecast = {
            "status": "available",
            "series": [
                {"timestamp": f"{TODAY}T10:15:00+02:00", "nonDeferrable": {"value": 0.4}},
                {"timestamp": f"{TODAY}T10:30:00+02:00", "nonDeferrable": {"value": 0.5}},
            ],
        }
        composition = {
            "original_house_forecast": {
                "status": "available",
                "currentSlot": {
                    "timestamp": f"{TODAY}T10:00:00+02:00",
                    "nonDeferrable": {"value": 0.25},
                },
                "series": [],
            },
            # Half the slot has run, so the planner has 0.05 kWh of pool left to
            # place in it out of the 0.15 kWh the whole slot was scheduled for.
            "demand_points": (
                _demand("pool", f"{TODAY}T10:00:00+02:00", 0.05, 0.15),
            ),
        }
        service = self._service(
            _snapshot(),
            house_forecast=house_forecast,
            composition=composition,
            scheduled=SCHEDULED_CONSUMERS,
        )
        payload = await self._inspect(
            service, TODAY, house_forecast_points=recorder_points
        )

        house = payload["series"]["houseForecast"]
        slots = [p["slot"] for p in house]
        # No hole at 10:00: every slot from 09:45 to 10:30 is present exactly once.
        self.assertEqual(slots, ["09:45", "10:00", "10:15", "10:30"])
        # 09:45 from the recorder; 10:00 summed from its own composition, base plus
        # the *whole* slot's scheduled demand; 10:15 and 10:30 from the snapshot
        # (kWh → Wh), never the recorder's held-flat 999.
        self.assertEqual([p["valueWh"] for p in house], [100.0, 400.0, 400.0, 500.0])

    async def test_no_actual_series_reaches_into_the_slot_in_progress(self):
        """A part-slot measurement is not comparable to a whole-slot forecast.

        The 10:00 slot is still running at 10:07, so every actual series stops at
        09:45 — the rule the wider buckets already applied, applied at the native
        width too. The day's totals are an accumulation rather than a comparison,
        so they keep counting what the meters have recorded in it.
        """
        service = self._service(_snapshot())

        def _wh(wh_by_slot):
            return [
                {"timestamp": f"{TODAY}T{slot}:00+02:00", "wh": wh}
                for slot, wh in wh_by_slot.items()
            ]

        payload = await self._inspect(
            service,
            TODAY,
            actuals_by_slot={"09:45": 100.0, "10:00": 40.0},
            house_actual=_wh({"09:45": 200.0, "10:00": 80.0}),
            grid_actual=_wh({"09:45": -300.0, "10:00": -90.0}),
            battery_actual=_wh({"09:45": 400.0, "10:00": -110.0}),
            battery_soc_actual=[
                {"slot": "09:45", "pct": 55.0},
                {"slot": "10:00", "pct": 57.0},
            ],
        )

        series = payload["series"]
        for key in (
            "actual",
            "houseActual",
            "gridImportActual",
            "gridExportActual",
            "batteryChargeActual",
            "batteryDischargeActual",
        ):
            self.assertEqual(
                [p["slot"] for p in series[key]], ["09:45"], key
            )
        self.assertEqual([p["slot"] for p in series["batterySocActual"]], ["09:45"])

        totals = payload["totals"]
        # Solar stops one slot earlier than the other meters and always has: its
        # day window ends at the current *completed* slot, so the running slot
        # never enters its actuals at all rather than being dropped on the way
        # to the chart.
        self.assertEqual(totals["actualWh"], 100.0)
        self.assertEqual(totals["houseActualWh"], 280.0)
        self.assertEqual(totals["gridImportActualWh"], 390.0)
        self.assertEqual(totals["gridExportActualWh"], 0.0)
        self.assertEqual(totals["batteryChargeActualWh"], 400.0)
        self.assertEqual(totals["batteryDischargeActualWh"], 110.0)

    async def test_house_forecast_ignores_the_deferrable_consumers_band(self):
        """nonDeferrable already carries the scheduled appliance demand.

        The snapshot is the adjusted house forecast the battery simulation ran
        against. Adding its deferrableConsumers band on top would count those
        appliances twice and push the demand stack above production.
        """
        service = self._service(
            _snapshot(),
            house_forecast={
                "status": "available",
                "series": [
                    {
                        "timestamp": f"{TODAY}T10:15:00+02:00",
                        "nonDeferrable": {"value": 0.4},
                        "deferrableConsumers": [
                            {"entityId": "sensor.boiler", "value": 0.75},
                        ],
                    },
                ],
            },
        )
        payload = await self._inspect(service, TODAY, house_forecast_points=[])

        house = payload["series"]["houseForecast"]
        self.assertEqual([p["valueWh"] for p in house], [400.0])


def _demand(
    appliance_id: str,
    slot_id: str,
    energy_kwh: float,
    scheduled_energy_kwh: float | None = None,
):
    """One ApplianceDemandPoint, as the projection plan carries them.

    The two figures differ only in the slot containing now, where ``energy_kwh``
    is the part of the slot still to come and ``scheduled_energy_kwh`` the whole
    of it; everywhere else they are the same number.
    """
    return SimpleNamespace(
        appliance_id=appliance_id,
        slot_id=slot_id,
        energy_kwh=energy_kwh,
        scheduled_energy_kwh=(
            energy_kwh if scheduled_energy_kwh is None else scheduled_energy_kwh
        ),
    )


# The house before any appliance was scheduled into it, and what the planner then
# added: 0.3 kWh of pool and 0.1 kWh of EV at 10:15, nothing at 10:30. The adjusted
# forecast below is their sum, exactly as build_adjusted_house_forecast makes it.
ORIGINAL_HOUSE_FORECAST = {
    "status": "available",
    "series": [
        {"timestamp": f"{TODAY}T10:15:00+02:00", "nonDeferrable": {"value": 0.4}},
        {"timestamp": f"{TODAY}T10:30:00+02:00", "nonDeferrable": {"value": 0.5}},
    ],
}
ADJUSTED_HOUSE_FORECAST = {
    "status": "available",
    "series": [
        {"timestamp": f"{TODAY}T10:15:00+02:00", "nonDeferrable": {"value": 0.8}},
        {"timestamp": f"{TODAY}T10:30:00+02:00", "nonDeferrable": {"value": 0.5}},
    ],
}
DEMAND_POINTS = (
    _demand("pool", f"{TODAY}T10:15:00+02:00", 0.3),
    _demand("ev", f"{TODAY}T10:15:00+02:00", 0.1),
)
# Every schedulable controllable, keyed by the id the demand points use. The EV
# has no meter and is still scheduled.
SCHEDULED_CONSUMERS = [
    {"id": "pool", "label": "Pool pump", "energy_entity_id": "sensor.pool_energy"},
    {"id": "ev", "label": "EV charger", "energy_entity_id": None},
]


# The same day with a composition for the slot in progress: 0.25 kWh of base and
# a pool pump scheduled across the whole of it, of which only part is still to
# come. `remaining_kwh` is what the clock has left of that 0.15 kWh.
def _composition_with_current_slot(remaining_kwh: float) -> dict:
    return {
        "original_house_forecast": {
            "status": "available",
            "currentSlot": {
                "timestamp": f"{TODAY}T10:00:00+02:00",
                "nonDeferrable": {"value": 0.25},
            },
            "series": ORIGINAL_HOUSE_FORECAST["series"],
        },
        "demand_points": (
            _demand("pool", f"{TODAY}T10:00:00+02:00", remaining_kwh, 0.15),
            *DEMAND_POINTS,
        ),
    }


class TestInspectorForecastComposition(_InspectorHarness):
    """The forecast half of the house breakdown: base load plus each scheduled appliance.

    Reuses the archived-forecast harness above for the service and the pinned
    slot helpers; only the two composition providers are new.
    """

    def _service(self, snapshot=None, *, composition=..., **kwargs):
        if composition is ...:
            composition = {
                "original_house_forecast": ORIGINAL_HOUSE_FORECAST,
                "demand_points": DEMAND_POINTS,
            }
        kwargs.setdefault("house_forecast", ADJUSTED_HOUSE_FORECAST)
        kwargs.setdefault("scheduled", SCHEDULED_CONSUMERS)
        return super()._service(
            snapshot or _snapshot(),
            composition=composition if callable(composition) else lambda: composition,
            **kwargs,
        )

    async def test_a_future_slot_is_itemised_per_scheduled_appliance(self):
        payload = await self._inspect(self._service(), TODAY)

        breakdown = payload["series"]["houseForecastBreakdown"]
        self.assertEqual([p["slot"] for p in breakdown], ["10:15", "10:30"])
        # The scheduled appliance is named by the consumer sharing its
        # controllable id, so it is the same row the measured breakdown draws.
        self.assertEqual(
            [(a["entityId"], a["label"], a["wh"], a["deferrable"])
             for a in breakdown[0]["appliances"]],
            [
                ("sensor.pool_energy", "Pool pump", 300.0, True),
                # No meter configured for the EV, so it is named after the
                # controllable and carries no entity id: there is no sensor for
                # the card to open, and its bare id is not one.
                (None, "EV charger", 100.0, True),
            ],
        )
        # A forecast row is keyed by the controllable the demand was scheduled
        # for, so the card can look its schedule up either side of now.
        self.assertEqual(
            [a["controllableIds"] for a in breakdown[0]["appliances"]],
            [["pool"], ["ev"]],
        )
        # The base is the house before the appliances were added, and the slot
        # with nothing scheduled is all base.
        self.assertEqual([p["unmeasuredWh"] for p in breakdown], [400.0, 500.0])
        self.assertEqual(breakdown[1]["appliances"], [])

    async def test_the_slot_in_progress_is_itemised_from_the_currentSlot_entry(self):
        """The one slot the planner schedules into that is not in the series.

        `currentSlot` rides alongside the series and takes scheduled demand like
        any other entry, so reading only the series left the slot the user is
        most likely looking at as the only one with no composition at all.
        """
        original = {
            "status": "available",
            "currentSlot": {
                "timestamp": f"{TODAY}T10:00:00+02:00",
                "nonDeferrable": {"value": 0.6},
            },
            "series": ORIGINAL_HOUSE_FORECAST["series"],
        }
        composition = {
            "original_house_forecast": original,
            "demand_points": (
                _demand("pool", f"{TODAY}T10:00:00+02:00", 0.2),
                *DEMAND_POINTS,
            ),
        }
        payload = await self._inspect(self._service(composition=composition), TODAY)
        points = payload["series"]["houseForecastBreakdown"]

        self.assertEqual([p["slot"] for p in points], ["10:00", "10:15", "10:30"])
        self.assertEqual(points[0]["unmeasuredWh"], 600.0)
        self.assertEqual(
            [(a["label"], a["wh"]) for a in points[0]["appliances"]], [("Pool pump", 200.0)]
        )

    async def test_an_unknown_controllable_is_named_but_never_given_an_entity(self):
        """A demand point for something the roster does not know at all.

        Its id is the only name there is, so it labels the row — but it is not an
        entity id, and passing it off as one would offer the card a more-info
        dialog for an entity that does not exist.
        """
        composition = {
            "original_house_forecast": ORIGINAL_HOUSE_FORECAST,
            "demand_points": (_demand("ghost", f"{TODAY}T10:15:00+02:00", 0.2),),
        }
        payload = await self._inspect(self._service(composition=composition), TODAY)

        appliances = payload["series"]["houseForecastBreakdown"][0]["appliances"]
        self.assertEqual(
            [(a["entityId"], a["label"], a["deferrable"]) for a in appliances],
            [(None, "ghost", False)],
        )

    async def _appliances(self, metered: dict) -> list[dict]:
        """The 10:15 forecast row's appliances, with ``metered`` in the device tree."""
        payload = await self._inspect(
            self._service(device_consumers=[metered]), TODAY
        )
        return payload["series"]["houseForecastBreakdown"][0]["appliances"]

    async def test_a_forecast_row_adopts_its_measured_twins_sensors(self):
        """The same appliance opens the same sensor either side of now.

        Switch and power sensors are known only to the device tree, which the
        measured half has already read on any day that has one; the forecast row
        takes them from that roster rather than reading it a second time.
        """
        pool, ev = await self._appliances(
            {
                "energy_entity_id": "sensor.pool_energy",
                "switch_entity_id": "switch.pool",
                "power_entity_id": "sensor.pool_power",
            }
        )

        self.assertEqual(
            (pool["switchEntityId"], pool["powerEntityId"]),
            ("switch.pool", "sensor.pool_power"),
        )
        # The meterless one has no tree entry to adopt anything from.
        self.assertEqual((ev["switchEntityId"], ev["powerEntityId"]), (None, None))

    async def test_a_forecast_row_on_a_shared_meter_adopts_no_sensors(self):
        """A shared meter's switch and power belong to the circuit, not one device.

        Borrowing them would show every device on the meter the whole circuit's
        power, and offer a toggle that cuts all of them at once.
        """
        pool, _ev = await self._appliances(
            {
                "energy_entity_id": "sensor.pool_energy",
                "switch_entity_id": "switch.pool",
                "power_entity_id": "sensor.pool_power",
                "ids": ["pool", "pool_heater"],
            }
        )

        self.assertEqual((pool["switchEntityId"], pool["powerEntityId"]), (None, None))

    async def test_the_parts_sum_to_the_house_forecast_they_decompose(self):
        payload = await self._inspect(self._service(), TODAY)

        forecast_by_slot = {
            p["slot"]: p["valueWh"] for p in payload["series"]["houseForecast"]
        }
        for point in payload["series"]["houseForecastBreakdown"]:
            self.assertAlmostEqual(
                point["unmeasuredWh"] + sum(a["wh"] for a in point["appliances"]),
                forecast_by_slot[point["slot"]],
                places=4,
            )

    async def test_the_slot_in_progress_sums_to_its_own_composition(self):
        """One slot, one vintage: its total is the sum of the parts drawn under it.

        The archive's sample of the running slot is ignored — it predates the
        schedule the composition describes, and drawing the two together is what
        made the deferrable share melt across the slot.
        """
        payload = await self._inspect(
            self._service(composition=_composition_with_current_slot(0.05)),
            TODAY,
            house_forecast_points=[
                {"timestamp": f"{TODAY}T10:00:00+02:00", "wh": 999.0}
            ],
        )

        forecast_by_slot = {
            p["slot"]: p["valueWh"]
            for p in payload["series"]["houseForecast"]
        }
        breakdown = {p["slot"]: p for p in payload["series"]["houseForecastBreakdown"]}
        # 0.25 kWh of base plus the 0.15 kWh the whole slot was scheduled for.
        self.assertEqual(forecast_by_slot["10:00"], 400.0)
        self.assertEqual(
            breakdown["10:00"]["unmeasuredWh"]
            + sum(a["wh"] for a in breakdown["10:00"]["appliances"]),
            forecast_by_slot["10:00"],
        )

    async def test_a_pipeline_with_nothing_for_the_running_slot_keeps_the_archive(self):
        """A composition that does not reach the slot in progress leaves no hole.

        The live pipeline can lag the clock by a slot, or be cold outright. The
        archive is a worse source for that slot — it is what this change moved
        away from — but it is a better one than nothing at all.
        """
        payload = await self._inspect(
            self._service(),
            TODAY,
            house_forecast_points=[
                {"timestamp": f"{TODAY}T09:45:00+02:00", "wh": 100.0},
                {"timestamp": f"{TODAY}T10:00:00+02:00", "wh": 200.0},
            ],
        )

        house = {
            p["slot"]: p["valueWh"]
            for p in payload["series"]["houseForecast"]
        }
        self.assertEqual(house["10:00"], 200.0)
        self.assertEqual(sorted(house), ["09:45", "10:00", "10:15", "10:30"])

    async def test_the_slot_in_progress_holds_still_as_it_ages(self):
        """Later in the same slot there is less left to plan — and nothing moves.

        All the clock changes is ``energy_kwh``, the part of the slot still to
        come; both the total and the parts read the whole-slot figure, so the
        user sitting in the slot sees the same numbers throughout it.
        """
        early, late = [
            await self._inspect(
                self._service(composition=_composition_with_current_slot(remaining)),
                TODAY,
            )
            for remaining in (0.14, 0.01)
        ]

        for key in ("houseForecast", "houseForecastBreakdown"):
            self.assertEqual(early["series"][key], late["series"][key])

    async def test_elapsed_and_other_day_demand_is_left_out(self):
        """Slot ids are local ISO timestamps; only this day's future ones count.

        A slot the clock has passed is not part of the forecast series at all, and
        tomorrow's 10:15 would otherwise collide with today's on the "HH:MM" key.
        """
        composition = {
            "original_house_forecast": ORIGINAL_HOUSE_FORECAST,
            "demand_points": (
                _demand("pool", f"{TODAY}T09:00:00+02:00", 0.9),
                _demand("pool", "2026-05-12T10:15:00+02:00", 0.9),
                *DEMAND_POINTS,
            ),
        }
        payload = await self._inspect(self._service(composition=composition), TODAY)

        breakdown = payload["series"]["houseForecastBreakdown"]
        self.assertEqual([p["slot"] for p in breakdown], ["10:15", "10:30"])
        self.assertEqual([a["wh"] for a in breakdown[0]["appliances"]], [300.0, 100.0])

    async def test_a_cold_pipeline_yields_no_composition(self):
        payload = await self._inspect(self._service(composition=None), TODAY)

        self.assertEqual(payload["series"]["houseForecastBreakdown"], [])
        # The plain forecast figure is untouched — the card just has nothing to
        # itemise.
        self.assertEqual(
            [p["valueWh"] for p in payload["series"]["houseForecast"]], [800.0, 500.0]
        )

    async def test_a_past_only_day_never_reads_the_pipeline(self):
        """Opening an old day must not touch the forecast pipeline at all.

        The provider is cache-only, but reading it from outside the need_future
        branch would still be a step towards a rebuild being triggered by a day
        the user is only looking back at.
        """
        reads: list[str] = []

        def _composition():
            reads.append("read")

        service = self._service(composition=_composition)
        payload = await self._inspect(service, PAST_DAY)

        self.assertEqual(reads, [])
        self.assertEqual(payload["series"]["houseForecastBreakdown"], [])

    async def test_the_deferrable_consumers_band_is_not_the_itemisation(self):
        """The base model's own probabilistic band is a different quantity.

        It is the forecast of what those appliances might draw, not what the
        planner scheduled; the itemisation follows the demand points even when the
        two disagree.
        """
        original = {
            "status": "available",
            "series": [
                {
                    "timestamp": f"{TODAY}T10:15:00+02:00",
                    "nonDeferrable": {"value": 0.4},
                    "deferrableConsumers": [
                        {"entityId": "sensor.pool_energy", "value": 0.75},
                    ],
                },
            ],
        }
        payload = await self._inspect(
            self._service(
                composition={
                    "original_house_forecast": original,
                    "demand_points": DEMAND_POINTS,
                }
            ),
            TODAY,
        )

        breakdown = payload["series"]["houseForecastBreakdown"]
        self.assertEqual([p["unmeasuredWh"] for p in breakdown], [400.0])
        self.assertEqual([a["wh"] for a in breakdown[0]["appliances"]], [300.0, 100.0])

    async def test_tomorrow_after_dst_fallback_provides_battery_and_grid_forecasts(self):
        """When tomorrow is selected after DST fall-back, battery and grid forecasts are available."""
        fall_back_now = "2026-10-25T14:07:00+02:00"
        tomorrow_date = "2026-10-26"

        snapshot = _snapshot(
            _entry(
                f"{tomorrow_date}T00:00:00+01:00",
                soc=50.0,
                imported=0.2,
                exported=0.1,
                charged=0.3,
                discharged=0.1,
            ),
            _entry(
                f"{tomorrow_date}T12:00:00+01:00",
                soc=75.0,
                imported=0.0,
                exported=0.5,
                charged=0.8,
                discharged=0.0,
            ),
        )
        service = self._service(
            snapshot,
            house_forecast={
                "status": "available",
                "series": [
                    {"timestamp": f"{tomorrow_date}T00:00:00+01:00", "nonDeferrable": {"value": 0.35}},
                    {"timestamp": f"{tomorrow_date}T12:00:00+01:00", "nonDeferrable": {"value": 0.45}},
                ],
            },
        )

        payload = await self._inspect(service, tomorrow_date, now=fall_back_now)

        soc = payload["series"]["batterySocForecast"]
        self.assertGreater(len(soc), 0)
        self.assertEqual([p["slot"] for p in soc], ["00:00", "12:00"])
        self.assertEqual(soc[0]["pct"], 50.0)

        self.assertEqual(
            flow_directions(payload, "batteryChargeForecast", "batteryDischargeForecast"),
            [("00:00", 300.0, 100.0), ("12:00", 800.0, 0.0)],
        )
        self.assertEqual(
            flow_directions(payload, "gridImportForecast", "gridExportForecast"),
            [("00:00", 200.0, 100.0), ("12:00", 0.0, 500.0)],
        )
        # A day with no past has no measured flows.
        for key in (
            "gridImportActual",
            "gridExportActual",
            "batteryChargeActual",
            "batteryDischargeActual",
        ):
            self.assertEqual(payload["series"][key], [], key)

        house = payload["series"]["houseForecast"]
        self.assertGreater(len(house), 0)
        self.assertEqual([p["slot"] for p in house], ["00:00", "12:00"])
        self.assertAlmostEqual(house[0]["valueWh"], 350.0)


if __name__ == "__main__":
    unittest.main()
