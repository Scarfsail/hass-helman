from __future__ import annotations

import asyncio
import dataclasses
from datetime import date, datetime, time, timezone
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest
from homeassistant.util import dt as dt_util
from _fakes import DummyStore as _DummyStore
from _fakes import (
    FakeInspectorLiveSources,
    _bias_service_config,
    frozen_now,
    solar_inspector,
    stored_bias_payload,
)

from custom_components.helman import recorder_slot_energy as recorder_series_mod
from custom_components.helman import recorder_statistics_span as span_mod
from custom_components.helman import span_history
from custom_components.helman.solar_bias_correction import actuals, models
from custom_components.helman.solar_bias_correction import service as bias_service_mod
from custom_components.helman.solar_bias_correction import (
    statistics_day as statistics_day_mod,
)
from custom_components.helman.solar_bias_correction import trainer as trainer_mod
from custom_components.helman.solar_inspector import service as service_mod


def test_inspector_day_serializes_frontend_contract():
    payload = models.inspector_day_to_payload(
        models.SolarBiasInspectorDay(
            date="2026-04-25",
            timezone="Europe/Prague",
            status="applied",
            effective_variant="adjusted",
            trained_at="2026-04-25T03:00:04+02:00",
            min_date="2026-04-18",
            max_date="2026-04-27",
            series=models.SolarBiasInspectorSeries(
                raw=[
                    models.SolarBiasInspectorPoint(
                        slot="08:00",
                        value_wh=420.0,
                    )
                ],
                corrected=[
                    models.SolarBiasInspectorPoint(
                        slot="08:00",
                        value_wh=510.0,
                    )
                ],
                actual=[
                    models.SolarBiasInspectorPoint(
                        slot="08:00",
                        value_wh=480.0,
                    )
                ],
                factors=[models.SolarBiasFactorPoint(slot="08:00", factor=1.21)],
                profiled=[models.SolarBiasInspectorPoint(slot="08:00", value_wh=508.0)],
                snow_aware=[
                    models.SolarBiasInspectorPoint(slot="08:00", value_wh=254.0)
                ],
            ),
            totals=models.SolarBiasInspectorTotals(
                raw_wh=420.0,
                corrected_wh=510.0,
                actual_wh=480.0,
                profiled_wh=508.0,
                snow_aware_wh=254.0,
                final_wh=510.0,
            ),
            availability=models.SolarBiasInspectorAvailability(
                has_profile=True,
            ),
            is_today=True,
            is_future=False,
            layers_stored=False,
        )
    )

    # The whole payload's shape is the golden snapshot in test_inspector_golden.py;
    # this checks each model field lands under its camelCase key.
    # Every key is present and nothing else leaks onto the wire.
    assert set(payload) == {
        "availability", "batterySocBounds", "dataGranularityMinutes", "date",
        "effectiveVariant", "layersStored", "priceUnit", "range", "series",
        "status", "timezone", "totals", "trainedAt", "unrecordedLayerSlots",
    }
    assert set(payload["series"]) == {
        "actual", "batteryChargeActual", "batteryChargeForecast",
        "batteryDischargeActual", "batteryDischargeForecast", "batterySocActual",
        "batterySocForecast", "corrected", "exportPrice", "factors",
        "gridExportActual", "gridExportForecast", "gridImportActual",
        "gridImportForecast", "houseActual", "houseActualBreakdown",
        "houseForecast", "houseForecastBreakdown", "impact", "importPrice",
        "invalidated", "moneyActual", "moneyForecast", "profiled", "raw",
        "snowAware",
    }
    assert set(payload["totals"]) == {
        "actualWh", "batteryChargeActualWh", "batteryChargeForecastWh",
        "batteryDischargeActualWh", "batteryDischargeForecastWh", "correctedWh",
        "finalWh", "gridExportActualWh", "gridExportForecastWh",
        "gridImportActualWh", "gridImportForecastWh", "houseActualWh",
        "houseForecastWh", "moneyActual", "moneyForecast", "profiledWh",
        "rawWh", "snowAwareWh",
    }
    assert payload["date"] == "2026-04-25"
    assert payload["timezone"] == "Europe/Prague"
    assert payload["dataGranularityMinutes"] == 15
    assert payload["status"] == "applied"
    assert payload["effectiveVariant"] == "adjusted"
    assert payload["trainedAt"] == "2026-04-25T03:00:04+02:00"
    assert payload["range"] == {
        "minDate": "2026-04-18",
        "maxDate": "2026-04-27",
        "canGoPrevious": True,
        "canGoNext": True,
        "isToday": True,
        "isFuture": False,
    }
    series = payload["series"]
    assert series["raw"] == [{"slot": "08:00", "valueWh": 420.0}]
    assert series["profiled"] == [{"slot": "08:00", "valueWh": 508.0}]
    assert series["snowAware"] == [{"slot": "08:00", "valueWh": 254.0}]
    assert series["corrected"] == [{"slot": "08:00", "valueWh": 510.0}]
    assert series["actual"] == [{"slot": "08:00", "valueWh": 480.0}]
    assert series["factors"] == [{"slot": "08:00", "factor": 1.21}]
    # A series the model was not given is an empty list, never missing.
    assert series["invalidated"] == series["impact"] == series["houseForecast"] == []
    totals = payload["totals"]
    assert (
        totals["rawWh"],
        totals["correctedWh"],
        totals["profiledWh"],
        totals["snowAwareWh"],
        totals["finalWh"],
        totals["actualWh"],
    ) == (420.0, 510.0, 508.0, 254.0, 510.0, 480.0)
    # A total the model was not given is None, never missing.
    assert totals["houseForecastWh"] is None
    assert payload["availability"] == {"hasProfile": True}
    assert payload["priceUnit"] is None
    assert payload["layersStored"] is False
    assert payload["unrecordedLayerSlots"] == []
    assert payload["batterySocBounds"] == []


def test_inspector_day_serializes_battery_soc_bounds():
    payload = models.inspector_day_to_payload(
        models.SolarBiasInspectorDay(
            date="2026-04-25",
            timezone="Europe/Prague",
            status="applied",
            effective_variant="adjusted",
            trained_at=None,
            min_date="2026-04-18",
            max_date="2026-04-27",
            series=models.SolarBiasInspectorSeries(
                raw=[], corrected=[], actual=[], factors=[]
            ),
            totals=models.SolarBiasInspectorTotals(
                raw_wh=None, corrected_wh=None, actual_wh=None
            ),
            availability=models.SolarBiasInspectorAvailability(
                has_profile=True,
            ),
            is_today=True,
            is_future=False,
            battery_soc_bounds=[
                models.BatterySocBoundsPoint(slot="00:00", min_pct=15.0, max_pct=90.0),
                models.BatterySocBoundsPoint(slot="00:15", min_pct=20.0, max_pct=None),
            ],
        )
    )

    assert payload["batterySocBounds"] == [
        {"slot": "00:00", "minPct": 15.0, "maxPct": 90.0},
        {"slot": "00:15", "minPct": 20.0, "maxPct": None},
    ]


def test_inspector_day_serializes_impact_without_training_explainability():
    payload = models.inspector_day_to_payload(
        models.SolarBiasInspectorDay(
            date="2026-04-25",
            timezone="Europe/Prague",
            status="applied",
            effective_variant="adjusted",
            trained_at="2026-04-25T03:00:04+02:00",
            min_date="2026-04-18",
            max_date="2026-04-27",
            series=models.SolarBiasInspectorSeries(
                raw=[],
                corrected=[],
                actual=[],
                factors=[models.SolarBiasFactorPoint(slot="12:00", factor=1.34)],
                impact=[
                    models.SolarBiasImpactPoint(
                        slot="12:00",
                        raw_wh=840.0,
                        corrected_wh=1120.0,
                        impact_wh=280.0,
                        factor=1.34,
                    )
                ],
            ),
            totals=models.SolarBiasInspectorTotals(
                raw_wh=None,
                corrected_wh=None,
                actual_wh=None,
            ),
            availability=models.SolarBiasInspectorAvailability(
                has_profile=True,
            ),
            is_today=True,
            is_future=False,
        )
    )

    assert payload["series"]["impact"] == [
        {
            "slot": "12:00",
            "rawWh": 840.0,
            "correctedWh": 1120.0,
            "impactWh": 280.0,
            "factor": 1.34,
        }
    ]
    # The explainability is served by its own command, once per trained model;
    # the day only says which model it was drawn with.
    assert "trainingExplainability" not in payload
    assert payload["trainedAt"] == "2026-04-25T03:00:04+02:00"
    assert payload["availability"] == {"hasProfile": True}


def test_training_explainability_serializes_slot_rows():
    payload = models.training_explainability_to_payload(
        models.SolarBiasTrainingExplainability(
            trained_at="2026-04-25T03:00:04+02:00",
            aggregation_method="ratio_of_sums",
            slots={
                "12:00": models.SolarBiasSlotExplainability(
                    factor=1.34,
                    raw_ratio=1.34,
                    clamped=False,
                    forecast_sum_wh=1500.0,
                    actual_sum_wh=2010.0,
                    rows=[
                        models.SolarBiasContributionRow(
                            date="2026-04-21",
                            forecast_wh=520.0,
                            actual_wh=610.0,
                            ratio=1.1730769231,
                            status="included",
                            reason=None,
                        )
                    ],
                )
            },
        )
    )

    assert payload == {
        "trainedAt": "2026-04-25T03:00:04+02:00",
        "aggregationMethod": "ratio_of_sums",
        "slots": {
            "12:00": {
                "factor": 1.34,
                "rawRatio": 1.34,
                "clamped": False,
                "forecastSumWh": 1500.0,
                "actualSumWh": 2010.0,
                "interpolated": False,
                "interpolationAnchors": None,
                "rows": [
                    {
                        "date": "2026-04-21",
                        "forecastWh": 520.0,
                        "actualWh": 610.0,
                        "ratio": 1.1730769231,
                        "status": "included",
                        "reason": None,
                    }
                ],
            }
        },
    }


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


SOLAR_METER = "sensor.solar_total"


#: The solar actuals the next inspector day draws; see ``_seed_solar_actuals``.
_SEEDED_ACTUALS: list = []


@pytest.fixture(autouse=True)
def _seeded_slot_energy(monkeypatch):
    """The batched meter read answers from ``_seed_solar_actuals`` once seeded."""
    _SEEDED_ACTUALS.clear()
    real_query = recorder_series_mod.query_cumulative_slot_energy_changes_for_entities

    async def _query(hass, entity_ids, *, local_start, local_end, interval_minutes):
        if not _SEEDED_ACTUALS:
            return await real_query(
                hass,
                entity_ids,
                local_start=local_start,
                local_end=local_end,
                interval_minutes=interval_minutes,
            )
        return await _SEEDED_ACTUALS[-1](
            entity_ids, local_start.date(), local_start.tzinfo
        )

    monkeypatch.setattr(
        recorder_series_mod, "query_cumulative_slot_energy_changes_for_entities", _query
    )


def _seed_solar_actuals(service, fake_actuals):
    """Make the inspector day draw ``fake_actuals``'s slots as solar actuals.

    The day's actuals are the batched cumulative-meter read's solar column cut
    off at the current completed slot, not a read of their own, so a test seeds
    that column. ``fake_actuals`` keeps its ``{"HH:MM": wh}`` shape; the batch
    carries kWh keyed by the slot's local start.
    """

    async def _load(entity_ids, target_date, local_tz):
        by_slot = await fake_actuals()
        return recorder_series_mod.SlotEnergyBatch(
            by_entity={
                SOLAR_METER: {
                    datetime.combine(
                        target_date, time.fromisoformat(slot), tzinfo=local_tz
                    ): wh / 1000.0
                    for slot, wh in by_slot.items()
                }
            },
            liveness_instants=[],
        )

    _SEEDED_ACTUALS.append(_load)


def test_load_actuals_for_day_uses_existing_slot_actual_reader(monkeypatch):
    captured = {}

    async def fake_query(
        hass, entity_id, *, local_start, local_end, interval_minutes, liveness_instants
    ):
        captured["args"] = (entity_id, local_start.date(), interval_minutes)
        return {
            local_start.replace(hour=8): 0.12,
            local_start.replace(hour=8, minute=15): 0.08,
        }

    monkeypatch.setattr(actuals, "query_cumulative_slot_energy_changes", fake_query)
    monkeypatch.setattr(dt_util, "DEFAULT_TIME_ZONE", ZoneInfo("Europe/Prague"))
    result = asyncio.run(
        actuals.load_actuals_for_day(
            SimpleNamespace(),
            _make_cfg(),
            date.fromisoformat("2026-04-24"),
            local_now=datetime.fromisoformat("2026-04-25T10:00:00+02:00"),
        )
    )

    assert captured["args"] == ("sensor.solar_total", date.fromisoformat("2026-04-24"), 15)
    assert result == {"08:00": 120.0, "08:15": 80.0}


compute_fingerprint = trainer_mod.compute_fingerprint


def _recorded_points_of(points: list[dict]):
    """Stand in for reading the forecast sensor's own recorded history.

    Today's elapsed slots come from that history now, so a test about today has
    to have been publishing before those slots elapsed -- which in production is
    the ordinary case, the sensor writing on each slot boundary.
    """
    by_date: dict[str, list[dict]] = {}
    for point in points:
        day = datetime.fromisoformat(point["timestamp"]).date().isoformat()
        by_date.setdefault(day, []).append(dict(point))

    async def _load(hass, target_date, timezone):
        return {
            "raw": sorted(
                by_date.get(str(target_date), []), key=lambda item: item["timestamp"]
            )
        }

    return _load


@pytest.fixture(autouse=True)
def _recorded_forecast_layers(monkeypatch):
    """Each service's forecast sensor archive is the one ``_make_service`` gave its hass."""

    async def _load(hass, target_date, timezone):
        return await hass.recorded_forecast_layers(hass, target_date, timezone)

    monkeypatch.setattr(service_mod, "load_archived_forecast_layers", _load)


def _make_service(
    canonical_provider=None,
    recorded=None,
    *,
    cfg=None,
    profile=None,
    metadata=None,
    explainability=None,
    stale=False,
    snow_spans=None,
    config=None,
):
    """An inspector over a bias service whose store holds what a training run left.

    ``stale`` stores it under another configuration's fingerprint.
    """
    cfg = _make_cfg() if cfg is None else cfg
    store = _DummyStore()
    if metadata is not None:
        if stale:
            metadata = dataclasses.replace(metadata, training_config_fingerprint="stale")
        store.profile = stored_bias_payload(
            profile=profile, metadata=metadata, explainability=explainability
        )

    async def _executor_job(func, *args):
        return func(*args)

    hass = SimpleNamespace(
        config=SimpleNamespace(time_zone="Europe/Prague"),
        bus=SimpleNamespace(async_fire=lambda *args, **kwargs: None),
        # The fit runs on the executor; run it inline so a test sees its result.
        async_add_executor_job=_executor_job,
        recorded_forecast_layers=_recorded_points_of(recorded or []),
    )
    return solar_inspector(
        hass,
        store,
        cfg,
        snow_spans=snow_spans,
        live_sources=FakeInspectorLiveSources(
            canonical_solar_forecast=canonical_provider,
        ),
        config=_bias_service_config(cfg) if config is None else config,
    )


def _canonical_provider(raw_points, corrected_points=None):
    async def provider(*, reference_time):
        # No snow and no live day ratio: the profile is the only correction.
        return {
            "rawPoints": raw_points,
            "profilePoints": corrected_points or [],
            "correctedPoints": corrected_points or [],
        }

    return provider


def test_inspector_day_applies_current_profile_and_totals(freeze_now):
    raw_15min = [
        {"timestamp": "2026-04-25T08:00:00+02:00", "value": 25.0},
        {"timestamp": "2026-04-25T08:15:00+02:00", "value": 25.0},
        {"timestamp": "2026-04-25T08:30:00+02:00", "value": 25.0},
        {"timestamp": "2026-04-25T08:45:00+02:00", "value": 25.0},
        {"timestamp": "2026-04-25T09:00:00+02:00", "value": 50.0},
        {"timestamp": "2026-04-25T09:15:00+02:00", "value": 50.0},
        {"timestamp": "2026-04-25T09:30:00+02:00", "value": 50.0},
        {"timestamp": "2026-04-25T09:45:00+02:00", "value": 50.0},
    ]
    corrected_15min = [
        {"timestamp": "2026-04-25T08:00:00+02:00", "value": 31.25},
        {"timestamp": "2026-04-25T08:15:00+02:00", "value": 31.25},
        {"timestamp": "2026-04-25T08:30:00+02:00", "value": 31.25},
        {"timestamp": "2026-04-25T08:45:00+02:00", "value": 31.25},
        {"timestamp": "2026-04-25T09:00:00+02:00", "value": 43.75},
        {"timestamp": "2026-04-25T09:15:00+02:00", "value": 43.75},
        {"timestamp": "2026-04-25T09:30:00+02:00", "value": 43.75},
        {"timestamp": "2026-04-25T09:45:00+02:00", "value": 43.75},
    ]
    service = _make_service(
        _canonical_provider(raw_15min, corrected_15min), raw_15min,
        profile=models.SolarBiasProfile(
            factors={"08:00": 1.5, "09:00": 0.5},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.5,
            factor_max=1.5,
            factor_median=1.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        ),
    )

    async def fake_actuals(*args, **kwargs):
        return {"08:00": 90.0}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["status"] == "applied"
    assert payload["effectiveVariant"] == "adjusted"
    assert payload["availability"] == {
        "hasProfile": True,
    }
    assert payload["series"]["raw"] == [
        {"slot": "08:00", "valueWh": 25.0},
        {"slot": "08:15", "valueWh": 25.0},
        {"slot": "08:30", "valueWh": 25.0},
        {"slot": "08:45", "valueWh": 25.0},
        {"slot": "09:00", "valueWh": 50.0},
        {"slot": "09:15", "valueWh": 50.0},
        {"slot": "09:30", "valueWh": 50.0},
        {"slot": "09:45", "valueWh": 50.0},
    ]
    # Every slot here has elapsed, so the whole curve comes from the archive.
    # No layer was recorded, so it is corrected by applying the current
    # profile; the snapshot's own correctedPoints cover only the slots the
    # clock has not reached, of which this day has none.
    assert payload["series"]["corrected"] == [
        {"slot": "08:00", "valueWh": 37.5},
        {"slot": "08:15", "valueWh": 25.0},
        {"slot": "08:30", "valueWh": 25.0},
        {"slot": "08:45", "valueWh": 25.0},
        {"slot": "09:00", "valueWh": 25.0},
        {"slot": "09:15", "valueWh": 50.0},
        {"slot": "09:30", "valueWh": 50.0},
        {"slot": "09:45", "valueWh": 50.0},
    ]
    assert payload["series"]["actual"] == [
        {"slot": "08:00", "valueWh": 90.0}
    ]
    assert payload["series"]["factors"] == [
        {"slot": "08:00", "factor": 1.5},
        {"slot": "09:00", "factor": 0.5},
    ]
    totals = payload["totals"]
    assert (totals["rawWh"], totals["correctedWh"], totals["actualWh"]) == (300.0, 287.5, 90.0)
    # No slot had its layers recorded, so there is nothing to sum them over.
    assert totals["profiledWh"] is None
    assert totals["snowAwareWh"] is None
    assert totals["finalWh"] is None
    assert payload["range"]["minDate"] == "2026-04-13"
    assert payload["range"]["isToday"] is True
    assert payload["layersStored"] is False


def _profiled_service(provider):
    service = _make_service(
        provider,
        profile=models.SolarBiasProfile(
            factors={"08:00": 2.0, "08:15": 2.0}, omitted_slots=[]
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=2.0,
            factor_max=2.0,
            factor_median=2.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        ),
    )
    return service


def _inspect(service, archived_layers, day):
    async def fake_layers(hass, target_date, timezone):
        return archived_layers

    async def fake_actuals(*args, **kwargs):
        # Something measured, so an elapsed day reads raw states rather than
        # being taken for one the recorder purged.
        return {"08:00": 50.0}

    _seed_solar_actuals(service, fake_actuals)
    with frozen_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00")), patch.object(
        service_mod, "load_archived_forecast_layers", fake_layers
    ):
        return asyncio.run(service.async_get_inspector_day(day))


def _slots(day, values):
    return [
        {"timestamp": f"{day}T{slot}:00+02:00", "value": value}
        for slot, value in values.items()
    ]


def test_inspector_past_day_draws_the_recorded_layers():
    # What was planned then, not today's profile: the recorded final forecast is
    # the corrected band, and each layer reads its own sensor's history.
    day = "2026-04-24"
    service = _profiled_service(_canonical_provider([]))
    payload = _inspect(
        service,
        {
            "raw": _slots(day, {"08:00": 100.0, "08:15": 100.0}),
            "profiled": _slots(day, {"08:00": 150.0, "08:15": 150.0}),
            "snow_aware": _slots(day, {"08:00": 75.0, "08:15": 150.0}),
            "final": _slots(day, {"08:00": 60.0, "08:15": 120.0}),
        },
        day,
    )

    def values(key):
        return [p["valueWh"] for p in payload["series"][key]]

    assert values("raw") == [100.0, 100.0]
    assert values("profiled") == [150.0, 150.0]
    assert values("snowAware") == [75.0, 150.0]
    assert values("corrected") == [60.0, 120.0]
    assert payload["layersStored"] is True
    assert payload["unrecordedLayerSlots"] == []
    totals = payload["totals"]
    assert (totals["rawWh"], totals["profiledWh"], totals["snowAwareWh"], totals["finalWh"]) == (
        200.0,
        300.0,
        225.0,
        180.0,
    )
    assert totals["correctedWh"] == 180.0
    # The impact strip still explains the profile in force now (x2).
    assert [entry["factor"] for entry in payload["series"]["impact"]] == [2.0, 2.0]


def test_inspector_past_day_recomputes_a_slot_without_recorded_layers():
    # Only the 08:00 slot was recorded (the layers predate the release for the
    # rest): the gap falls back to raw x the profile in force now, and the day
    # says it is not wholly stored.
    day = "2026-04-24"
    service = _profiled_service(_canonical_provider([]))
    payload = _inspect(
        service,
        {
            "raw": _slots(day, {"08:00": 100.0, "08:15": 100.0}),
            "profiled": _slots(day, {"08:00": 150.0}),
            "snow_aware": _slots(day, {"08:00": 150.0}),
            "final": _slots(day, {"08:00": 140.0}),
        },
        day,
    )

    assert [p["valueWh"] for p in payload["series"]["profiled"]] == [150.0, 200.0]
    assert [p["valueWh"] for p in payload["series"]["corrected"]] == [140.0, 200.0]
    assert payload["layersStored"] is False
    assert payload["unrecordedLayerSlots"] == ["08:15"]


def test_inspector_today_totals_the_layers_over_the_recorded_slots():
    # Upgraded mid-morning: 08:00 has no layers recorded, 08:15 has all three,
    # and the slot ahead comes from the snapshot. The layer totals leave 08:00
    # out of every layer rather than recompute it with today's profile; the
    # solar forecast still counts it.
    day = "2026-04-25"

    async def provider(*, reference_time):
        return {
            "rawPoints": _slots(day, {"12:00": 100.0}),
            "profilePoints": _slots(day, {"12:00": 200.0}),
            "snowAwarePoints": _slots(day, {"12:00": 50.0}),
            "correctedPoints": _slots(day, {"12:00": 40.0}),
        }

    payload = _inspect(
        _profiled_service(provider),
        {
            "raw": _slots(day, {"08:00": 100.0, "08:15": 100.0}),
            "profiled": _slots(day, {"08:15": 150.0}),
            "snow_aware": _slots(day, {"08:15": 150.0}),
            "final": _slots(day, {"08:15": 140.0}),
        },
        day,
    )

    totals = payload["totals"]
    assert payload["layersStored"] is False
    # Named for the selection panel, which sums its slots the same way.
    assert payload["unrecordedLayerSlots"] == ["08:00"]
    assert [totals[key] for key in ("rawWh", "profiledWh", "snowAwareWh", "finalWh")] == [
        200.0,
        350.0,
        200.0,
        180.0,
    ]
    assert totals["correctedWh"] == 200.0 + 140.0 + 40.0


def test_inspector_today_takes_the_layers_ahead_from_the_snapshot():
    async def provider(*, reference_time):
        return {
            "rawPoints": _slots("2026-04-25", {"12:00": 100.0}),
            "profilePoints": _slots("2026-04-25", {"12:00": 200.0}),
            "snowAwarePoints": _slots("2026-04-25", {"12:00": 50.0}),
            "correctedPoints": _slots("2026-04-25", {"12:00": 40.0}),
        }

    service = _profiled_service(provider)
    payload = _inspect(service, {}, "2026-04-25")

    assert payload["series"]["profiled"] == [{"slot": "12:00", "valueWh": 200.0}]
    assert payload["series"]["snowAware"] == [{"slot": "12:00", "valueWh": 50.0}]
    assert payload["series"]["corrected"] == [{"slot": "12:00", "valueWh": 40.0}]
    assert payload["totals"]["finalWh"] == 40.0
    # No elapsed slot, so nothing is recomputed.
    assert payload["layersStored"] is True


def test_inspector_day_today_preserves_15min_granularity(freeze_now):
    """Today/future inspector must surface raw/corrected/impact at 15-min, matching factors."""
    raw_15min = [
        {"timestamp": "2026-04-25T16:00:00+02:00", "value": 600.0},
        {"timestamp": "2026-04-25T16:15:00+02:00", "value": 600.0},
        {"timestamp": "2026-04-25T16:30:00+02:00", "value": 600.0},
        {"timestamp": "2026-04-25T16:45:00+02:00", "value": 600.0},
    ]
    corrected_15min = [
        {"timestamp": "2026-04-25T16:00:00+02:00", "value": 600.0},
        {"timestamp": "2026-04-25T16:15:00+02:00", "value": 600.0 * 0.8},
        {"timestamp": "2026-04-25T16:30:00+02:00", "value": 600.0 * 0.9},
        {"timestamp": "2026-04-25T16:45:00+02:00", "value": 600.0 * 1.0},
    ]
    service = _make_service(
        _canonical_provider(raw_15min, corrected_15min),
        profile=models.SolarBiasProfile(
            factors={"16:15": 0.8, "16:30": 0.9, "16:45": 1.0},
            omitted_slots=["16:00"],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.8,
            factor_max=1.0,
            factor_median=0.9,
            omitted_slot_count=1,
            last_outcome="profile_trained",
            error_reason=None,
        ),
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["series"]["raw"] == [
        {"slot": "16:00", "valueWh": 600.0},
        {"slot": "16:15", "valueWh": 600.0},
        {"slot": "16:30", "valueWh": 600.0},
        {"slot": "16:45", "valueWh": 600.0},
    ]
    assert payload["series"]["corrected"] == [
        {"slot": "16:00", "valueWh": 600.0},
        {"slot": "16:15", "valueWh": 480.0},
        {"slot": "16:30", "valueWh": 540.0},
        {"slot": "16:45", "valueWh": 600.0},
    ]

    impact = payload["series"]["impact"]
    assert [entry["slot"] for entry in impact] == ["16:00", "16:15", "16:30", "16:45"]
    assert impact[0]["factor"] == pytest.approx(1.0)
    assert impact[1]["factor"] == pytest.approx(0.8)
    assert impact[2]["factor"] == pytest.approx(0.9)
    assert impact[3]["factor"] == pytest.approx(1.0)


def test_inspector_day_impact_factor_is_none_when_raw_is_zero(freeze_now):
    raw_15min = [
        {"timestamp": "2026-04-25T22:00:00+02:00", "value": 0.0},
        {"timestamp": "2026-04-25T22:15:00+02:00", "value": 0.0},
        {"timestamp": "2026-04-25T22:30:00+02:00", "value": 0.0},
        {"timestamp": "2026-04-25T22:45:00+02:00", "value": 0.0},
    ]
    corrected_15min = list(raw_15min)
    service = _make_service(
        _canonical_provider(raw_15min, corrected_15min),
        profile=models.SolarBiasProfile(factors={}, omitted_slots=[]),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        ),
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    impact = payload["series"]["impact"]
    assert len(impact) == 4
    for entry in impact:
        assert entry["rawWh"] == 0.0
        assert entry["factor"] is None


def test_inspector_day_uses_trained_usable_days_for_previous_range(freeze_now, monkeypatch):
    cfg = dataclasses.replace(_make_cfg(), max_training_window_days=20)
    service = _make_service(
        cfg=cfg,
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(cfg),
            usable_days=15,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        ),
    )

    async def fake_forecast_points(*args, **kwargs):
        return []

    async def fake_actuals(*args, **kwargs):
        return {}

    monkeypatch.setattr(service_mod, "load_archived_forecast_layers", fake_forecast_points)
    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["range"]["minDate"] == "2026-04-10"
    assert payload["range"]["canGoPrevious"] is True


def test_inspector_day_splices_today_at_the_current_slot(freeze_now):
    """Elapsed slots from the archive, the rest from the live snapshot.

    The source republishes the whole day and revises slots after they run, so
    the snapshot's 09:00 value is what it believes at 10:07, not what it said
    at 09:00. Drawing that beside the 09:00 actual compares a measurement with
    a forecast issued after it -- and the same bar would change height once the
    day became yesterday and the archive took over.
    """
    archived = [
        {"timestamp": "2026-04-25T09:00:00+02:00", "value": 100.0},
        {"timestamp": "2026-04-25T10:00:00+02:00", "value": 200.0},
    ]
    revised_snapshot = [
        # The same two slots, re-read after the fact, plus the day's remainder.
        {"timestamp": "2026-04-25T09:00:00+02:00", "value": 146.0},
        {"timestamp": "2026-04-25T10:00:00+02:00", "value": 250.0},
        {"timestamp": "2026-04-25T10:15:00+02:00", "value": 300.0},
        {"timestamp": "2026-04-25T11:00:00+02:00", "value": 400.0},
    ]
    service = _make_service(
        _canonical_provider(revised_snapshot), archived
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:07:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    # 09:00 and 10:00 have started, so they keep their archived values; 10:15
    # onward has not, so it comes from the snapshot. No slot is repeated and
    # none is lost across the seam.
    assert payload["series"]["raw"] == [
        {"slot": "09:00", "valueWh": 100.0},
        {"slot": "10:00", "valueWh": 200.0},
        {"slot": "10:15", "valueWh": 300.0},
        {"slot": "11:00", "valueWh": 400.0},
    ]


def test_inspector_day_leaves_a_hole_where_today_was_never_archived(freeze_now):
    """Helman started at 10:00, so nothing earlier today was ever recorded.

    The snapshot still has those slots, but only as the provider re-reads them
    now. Drawing them would put a forecast issued after the fact beside the
    actual it is supposed to be judged against, and nothing on the chart would
    say which bars are honest. The gap is self-healing: it only ever covers the
    part of today that elapsed before Helman came up.
    """
    service = _make_service(
        _canonical_provider(
            [
                {"timestamp": "2026-04-25T08:00:00+02:00", "value": 146.0},
                {"timestamp": "2026-04-25T10:15:00+02:00", "value": 300.0},
            ]
        ),
        [],
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:07:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["series"]["raw"] == [
        {"slot": "10:15", "valueWh": 300.0}
    ]


def test_inspector_day_without_profile_keeps_corrected_equal_to_raw(freeze_now):
    points = [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0}]
    service = _make_service(_canonical_provider(points), points)

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["effectiveVariant"] == "raw"
    assert payload["availability"]["hasProfile"] is False
    assert payload["series"]["corrected"] == payload["series"]["raw"]
    assert payload["series"]["factors"] == []


def test_inspector_day_without_profile_draws_the_snow_cut_the_plan_uses(freeze_now):
    points = [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0}]
    snow_cut = [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 10.0}]
    service = _make_service(_canonical_provider(points, snow_cut), points)

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T07:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["effectiveVariant"] == "raw"
    assert payload["series"]["raw"] == [{"slot": "08:00", "valueWh": 100.0}]
    assert payload["series"]["corrected"] == [{"slot": "08:00", "valueWh": 10.0}]


def test_inspector_day_stale_profile_shows_factors_but_uses_raw_variant(freeze_now):
    service = _make_service(
        _canonical_provider(
            [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0}]
        ),
        profile=models.SolarBiasProfile(
            factors={"08:00": 2.0},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=2.0,
            factor_max=2.0,
            factor_median=2.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        ),
        stale=True,
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["status"] == "config_changed_pending_retrain"
    assert payload["effectiveVariant"] == "raw"
    assert payload["availability"]["hasProfile"] is True
    assert payload["series"]["factors"] == [{"slot": "08:00", "factor": 2.0}]
    assert payload["series"]["corrected"] == payload["series"]["raw"]


def test_inspector_day_training_failed_preserved_profile_remains_adjusted(freeze_now):
    points = [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0}]
    service = _make_service(
        _canonical_provider(
            points,
            [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 200.0}],
        ),
        points,
        profile=models.SolarBiasProfile(
            factors={"08:00": 2.0},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=2.0,
            factor_max=2.0,
            factor_median=2.0,
            omitted_slot_count=0,
            last_outcome="training_failed",
            error_reason="boom",
        ),
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["status"] == "training_failed"
    assert payload["effectiveVariant"] == "adjusted"
    assert payload["availability"]["hasProfile"] is True
    assert payload["series"]["factors"] == [{"slot": "08:00", "factor": 2.0}]
    assert payload["series"]["corrected"] == [
        {"slot": "08:00", "valueWh": 200.0}
    ]


def test_inspector_day_routes_invalidated_actual_points_out_of_actual_series(freeze_now, monkeypatch):
    service = _make_service(
        profile=models.SolarBiasProfile(
            factors={"08:15": 1.5, "09:15": 0.5},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.5,
            factor_max=1.5,
            factor_median=1.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            invalidated_slots_by_date={"2026-04-24": ["08:00", "08:15"]},
            invalidated_slot_count=2,
            error_reason=None,
        ),
    )

    async def fake_forecast_points(*args, **kwargs):
        return {
            "raw": [
                {"timestamp": "2026-04-24T08:00:00+02:00", "value": 100.0},
                {"timestamp": "2026-04-24T09:00:00+02:00", "value": 200.0},
            ]
        }

    async def fake_actuals(*args, **kwargs):
        return {"08:00": 40.0, "08:15": 50.0, "09:00": 60.0}

    monkeypatch.setattr(service_mod, "load_archived_forecast_layers", fake_forecast_points)
    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-24"))

    assert payload["series"]["actual"] == [
        {"slot": "09:00", "valueWh": 60.0}
    ]
    assert payload["series"]["invalidated"] == [
        {"slot": "08:00", "valueWh": 40.0},
        {"slot": "08:15", "valueWh": 50.0},
    ]
    assert (
        payload["series"]["actual"] + payload["series"]["invalidated"]
        == [
            {"slot": "09:00", "valueWh": 60.0},
            {"slot": "08:00", "valueWh": 40.0},
            {"slot": "08:15", "valueWh": 50.0},
        ]
    )


def test_inspector_day_labels_invalidated_points_inside_a_snow_episode(freeze_now):
    service = _make_service(
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            invalidated_slots_by_date={"2026-04-24": ["08:00", "08:15"]},
            invalidated_slot_count=2,
            error_reason=None,
        ),
        snow_spans=lambda now: [
            (
                datetime.fromisoformat("2026-04-24T07:00:00+02:00"),
                datetime.fromisoformat("2026-04-24T08:15:00+02:00"),
            )
        ],
    )
    # Snow lay from 07:00 to 08:15: only 08:00 is a snow slot (#798).

    async def fake_actuals(*args, **kwargs):
        return {"08:00": 40.0, "08:15": 50.0, "09:00": 60.0}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-24"))

    assert payload["series"]["invalidated"] == [
        {"slot": "08:00", "valueWh": 40.0, "reason": "snow"},
        {"slot": "08:15", "valueWh": 50.0},
    ]


def test_inspector_day_labels_the_whole_snow_hour_on_an_hour_grain_day(freeze_now, monkeypatch):
    service = _make_service(
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            invalidated_slots_by_date={"2026-04-24": ["08:00", "08:15", "08:30", "08:45"]},
            invalidated_slot_count=4,
            error_reason=None,
        ),
        snow_spans=lambda now: [
            (
                datetime.fromisoformat("2026-04-24T08:30:00+02:00"),
                datetime.fromisoformat("2026-04-24T09:00:00+02:00"),
            )
        ],
    )
    # Training widened the episode from 08:30 to the whole 08:00 hour.
    # The recorder keeps a day of raw state, so the day before is read from
    # statistics.
    monkeypatch.setattr(
        "homeassistant.components.recorder.get_instance",
        lambda hass: SimpleNamespace(keep_days=1, auto_purge=True),
    )

    async def fake_statistics_day(*args, **kwargs):
        return statistics_day_mod.StatisticsDay(
            solar_actuals_by_slot={"08:00": 40.0, "09:00": 60.0}
        )

    monkeypatch.setattr(service_mod, "load_statistics_day", fake_statistics_day)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-24"))

    assert payload["series"]["invalidated"] == [
        {"slot": "08:00", "valueWh": 40.0, "reason": "snow"},
    ]


def test_inspector_day_keeps_before_first_forecast_slot_actual_in_actual_series(freeze_now, monkeypatch):
    service = _make_service(
        profile=models.SolarBiasProfile(
            factors={"08:00": 1.5, "09:00": 0.5},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.5,
            factor_max=1.5,
            factor_median=1.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            invalidated_slots_by_date={"2026-04-24": ["08:00"]},
            invalidated_slot_count=1,
            error_reason=None,
        ),
    )

    async def fake_forecast_points(*args, **kwargs):
        return {
            "raw": [
                {"timestamp": "2026-04-24T08:00:00+02:00", "value": 100.0},
                {"timestamp": "2026-04-24T09:00:00+02:00", "value": 200.0},
            ]
        }

    async def fake_actuals(*args, **kwargs):
        return {"07:45": 30.0, "08:00": 40.0}

    monkeypatch.setattr(service_mod, "load_archived_forecast_layers", fake_forecast_points)
    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-24"))

    assert payload["series"]["actual"] == [
        {"slot": "07:45", "valueWh": 30.0}
    ]
    assert payload["series"]["invalidated"] == [
        {"slot": "08:00", "valueWh": 40.0}
    ]


def test_inspector_day_without_date_invalidations_keeps_invalidated_series_empty(freeze_now, monkeypatch):
    service = _make_service(
        profile=models.SolarBiasProfile(
            factors={"08:00": 1.5, "09:00": 0.5},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.5,
            factor_max=1.5,
            factor_median=1.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            invalidated_slots_by_date={"2026-04-24": ["08:00"]},
            invalidated_slot_count=1,
            error_reason=None,
        ),
    )

    async def fake_forecast_points(*args, **kwargs):
        return {
            "raw": [
                {"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0},
                {"timestamp": "2026-04-25T09:00:00+02:00", "value": 200.0},
            ]
        }

    async def fake_actuals(*args, **kwargs):
        return {"08:00": 40.0, "08:15": 50.0, "09:00": 60.0}

    monkeypatch.setattr(service_mod, "load_archived_forecast_layers", fake_forecast_points)
    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["series"]["actual"] == [
        {"slot": "08:00", "valueWh": 40.0},
        {"slot": "08:15", "valueWh": 50.0},
        {"slot": "09:00", "valueWh": 60.0},
    ]
    assert payload["series"]["invalidated"] == []


def test_inspector_day_does_not_show_invalidated_series_for_today_or_future(freeze_now, monkeypatch):
    service = _make_service(
        profile=models.SolarBiasProfile(
            factors={"08:00": 1.5, "09:00": 0.5},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.5,
            factor_max=1.5,
            factor_median=1.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            invalidated_slots_by_date={
                "2026-04-25": ["08:00"],
                "2026-04-26": ["08:00"],
            },
            invalidated_slot_count=2,
            error_reason=None,
        ),
    )

    async def fake_forecast_points(*args, **kwargs):
        target_date = args[1]
        return {
            "raw": [
                {"timestamp": f"{target_date.isoformat()}T08:00:00+02:00", "value": 100.0},
                {"timestamp": f"{target_date.isoformat()}T09:00:00+02:00", "value": 200.0},
            ]
        }

    async def fake_actuals(*args, **kwargs):
        return {"08:00": 40.0, "08:15": 50.0, "09:00": 60.0}

    monkeypatch.setattr(service_mod, "load_archived_forecast_layers", fake_forecast_points)
    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))

    today_payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))
    future_payload = asyncio.run(service.async_get_inspector_day("2026-04-26"))

    assert today_payload["series"]["invalidated"] == []
    assert today_payload["series"]["actual"] == [
        {"slot": "08:00", "valueWh": 40.0},
        {"slot": "08:15", "valueWh": 50.0},
        {"slot": "09:00", "valueWh": 60.0},
    ]
    assert future_payload["series"]["actual"] == []
    assert future_payload["series"]["invalidated"] == []


def test_inspector_day_returns_impact_and_leaves_explainability_to_its_own_read(freeze_now):
    points = [
        {"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0},
        {"timestamp": "2026-04-25T09:00:00+02:00", "value": 200.0},
    ]
    service = _make_service(
        _canonical_provider(
            points,
            [
                {"timestamp": "2026-04-25T08:00:00+02:00", "value": 150.0},
                {"timestamp": "2026-04-25T09:00:00+02:00", "value": 100.0},
            ],
        ),
        points,
        profile=models.SolarBiasProfile(
            factors={"08:00": 1.5, "09:00": 0.5},
            omitted_slots=[],
        ),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=0.5,
            factor_max=1.5,
            factor_median=1.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        ),
        explainability=models.SolarBiasTrainingExplainability(
            trained_at="2026-04-25T03:00:00+02:00",
            aggregation_method="ratio_of_sums",
            slots={
                "08:00": models.SolarBiasSlotExplainability(
                    factor=1.5,
                    raw_ratio=1.5,
                    clamped=False,
                    forecast_sum_wh=100.0,
                    actual_sum_wh=150.0,
                    rows=[],
                )
            },
        ),
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["series"]["impact"] == [
        {
            "slot": "08:00",
            "rawWh": 100.0,
            "correctedWh": 150.0,
            "impactWh": 50.0,
            "factor": 1.5,
        },
        {
            "slot": "09:00",
            "rawWh": 200.0,
            "correctedWh": 100.0,
            "impactWh": -100.0,
            "factor": 0.5,
        },
    ]
    assert "trainingExplainability" not in payload
    assert payload["trainedAt"] == "2026-04-25T03:00:00+02:00"
    assert service.training_explainability_payload()["slots"]["08:00"]["factor"] == 1.5


def test_service_saves_training_explainability_after_training(freeze_now, monkeypatch):
    cfg = _make_cfg()
    cfg.min_history_days = 1
    store = _DummyStore()

    async def _executor_job(func, *args):
        return func(*args)

    hass = SimpleNamespace(
        config=SimpleNamespace(time_zone="Europe/Prague"),
        bus=SimpleNamespace(async_fire=lambda *args, **kwargs: None),
        async_add_executor_job=_executor_job,
    )
    bias_service = bias_service_mod.SolarBiasCorrectionService(hass, store, cfg)
    service = solar_inspector(
        hass,
        store,
        cfg,
        live_sources=FakeInspectorLiveSources(),
        bias_service=bias_service,
        config=_bias_service_config(cfg),
    )
    sample = models.TrainerSample(
        date="2026-04-24",
        forecast_wh=1000.0,
        slot_forecast_wh={"12:00": 1000.0},
    )

    async def fake_samples(*args, **kwargs):
        return [sample]

    async def fake_actuals_window(*args, **kwargs):
        return models.SolarActualsWindow(
            slot_actuals_by_date={"2026-04-24": {"12:00": 1200.0}}
        )

    monkeypatch.setattr(bias_service_mod, "load_trainer_samples", fake_samples)
    monkeypatch.setattr(bias_service_mod, "load_actuals_window", fake_actuals_window)
    freeze_now(datetime.fromisoformat("2026-04-25T03:00:00+02:00"))
    asyncio.run(bias_service.async_train())

    saved = store.saved
    assert saved["trainingExplainability"]["aggregationMethod"] == "ratio_of_sums"
    assert saved["trainingExplainability"]["slots"]["12:00"]["rows"][0]["status"] == "included"
    explainability = service.training_explainability_payload()
    assert explainability["slots"]["12:00"]["rows"][0]["status"] == "included"


def _meter_steps(rows, local_start, local_end):
    """``{utc_hour: kWh}``: each windowed hour's step from the reading before it."""
    hours = sorted(hour for hour, row in rows.items() if row.get("state") is not None)
    return {
        hour: rows[hour]["state"] - rows[previous]["state"]
        for previous, hour in zip(hours, hours[1:])
        if local_start <= hour < local_end
    }


def _fake_statistics_reader(reads, by_entity):
    """Stand in for the one statistics read the span aggregates make.

    Records every call so the test can assert what the span cost: the point of
    the endpoint is a single hourly-statistics read for the whole window, at any
    width, rather than a read per meter or per day.
    """

    async def query_hourly_statistics(
        hass, statistic_ids, *, local_start, local_end, tail_start=None
    ):
        ids = [entity_id for entity_id in statistic_ids if entity_id]
        reads.append((ids, local_start, local_end, tail_start))
        rows = {entity_id: by_entity.get(entity_id, {}) for entity_id in ids}
        # The rows above are meter readings; each hour's energy is the step
        # from the reading before it.
        return span_mod.SpanStatistics(
            rows={
                entity_id: {
                    utc_hour: row
                    for utc_hour, row in entity_rows.items()
                    if local_start <= utc_hour < local_end
                }
                for entity_id, entity_rows in rows.items()
            },
            energy_kwh={
                entity_id: _meter_steps(entity_rows, local_start, local_end)
                for entity_id, entity_rows in rows.items()
            },
        )

    return query_hourly_statistics


def _stat_rows(rows):
    """``{utc_hour: StatisticsRow}``, from ``(local ISO hour, fields)`` pairs."""
    return {
        datetime.fromisoformat(raw).astimezone(timezone.utc): fields
        for raw, fields in rows
    }


def test_day_aggregates_fold_hourly_statistics_into_local_days_in_one_read(freeze_now, monkeypatch):
    config = _bias_service_config(
        _make_cfg(), grid_import="sensor.grid_import", grid_export="sensor.grid_export"
    )
    config["energy_nodes"]["battery"]["entities"].update(
        capacity="sensor.battery_soc",
        remaining_energy="sensor.remaining",
        min_soc="sensor.min_soc",
        max_soc="sensor.max_soc",
    )
    service = _make_service(config=config)

    reads: list[tuple] = []
    fake_reader = _fake_statistics_reader(
        reads,
        {
            # Meter readings, not deltas: the hour's energy is the step between
            # two of them, which is what survives a compiler-invented reset.
            # Each series opens on the padded hour before the window.
            "sensor.solar_total": _stat_rows(
                [
                    ("2026-04-22T23:00:00+02:00", {"state": 99.0}),
                    ("2026-04-23T08:00:00+02:00", {"state": 100.5}),
                    ("2026-04-23T09:00:00+02:00", {"state": 103.0}),
                    ("2026-04-24T10:00:00+02:00", {"state": 106.0}),
                ]
            ),
            "sensor.grid_import": _stat_rows(
                [
                    ("2026-04-23T19:00:00+02:00", {"state": 48.75}),
                    ("2026-04-23T20:00:00+02:00", {"state": 50.0}),
                ]
            ),
            "sensor.grid_export": _stat_rows(
                [
                    ("2026-04-24T11:00:00+02:00", {"state": 7.25}),
                    ("2026-04-24T12:00:00+02:00", {"state": 8.0}),
                ]
            ),
            "sensor.battery_soc": _stat_rows(
                [
                    ("2026-04-23T06:00:00+02:00", {"min": 41.0, "max": 60.0}),
                    ("2026-04-23T14:00:00+02:00", {"min": 55.0, "max": 88.0}),
                    ("2026-04-24T05:00:00+02:00", {"min": 30.0, "max": 30.0}),
                ]
            ),
        },
    )
    monkeypatch.setattr(span_history, "query_hourly_statistics", fake_reader)

    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    payload = asyncio.run(
        service.async_get_span_aggregates("2026-04-23", "2026-04-24")
    )

    # One read for every meter and every day of the span.
    assert len(reads) == 1
    entity_ids, local_start, local_end, tail_start = reads[0]
    # The span stops well before today, so nothing is asked of the short-term
    # table: every hour in it is long since compiled.
    assert tail_start is None
    assert {
        "sensor.solar_total",
        "sensor.grid_import",
        "sensor.grid_export",
        "sensor.battery_soc",
    } <= set(entity_ids)
    assert local_start.date() == date.fromisoformat("2026-04-23")
    assert local_end.date() == date.fromisoformat("2026-04-25")

    # The day pills' four fields are unchanged, whatever else the span now
    # carries alongside them.
    assert [
        {
            key: day[key]
            for key in (
                "date",
                "solarWh",
                "gridImportKwh",
                "gridExportKwh",
                "batteryMinSocPct",
                "batteryMaxSocPct",
            )
        }
        for day in payload["days"]
    ] == [
        {
            "date": "2026-04-23",
            "solarWh": 4000.0,
            "gridImportKwh": 1.25,
            "gridExportKwh": None,
            "batteryMinSocPct": 41.0,
            "batteryMaxSocPct": 88.0,
        },
        {
            "date": "2026-04-24",
            "solarWh": 3000.0,
            "gridImportKwh": None,
            "gridExportKwh": 0.75,
            "batteryMinSocPct": 30.0,
            "batteryMaxSocPct": 30.0,
        },
    ]


def test_day_aggregates_stop_at_today_and_cap_the_span(freeze_now, monkeypatch):
    service = _make_service()
    reads: list[tuple] = []
    monkeypatch.setattr(span_history, "query_hourly_statistics", _fake_statistics_reader(reads, {}))

    freeze_now(datetime.fromisoformat("2026-04-25T10:00:00+02:00"))
    # A span reaching into the future is cut at today, and one reaching far
    # back keeps only the most recent buckets the cap allows.
    payload = asyncio.run(
        service.async_get_span_aggregates("2020-01-01", "2026-05-30")
    )
    future_only = asyncio.run(
        service.async_get_span_aggregates("2026-04-26", "2026-04-30")
    )

    days = [day["date"] for day in payload["days"]]
    assert len(days) == 366
    assert days[-1] == "2026-04-25"
    assert future_only["days"] == []


def test_inspector_day_sums_the_repeated_dst_fallback_slots(freeze_now):
    # 02:00 and 02:15 happen twice on the night the clocks go back.
    raw = [
        {"timestamp": "2026-10-25T01:45:00+02:00", "value": 90.0},
        {"timestamp": "2026-10-25T02:00:00+02:00", "value": 100.0},
        {"timestamp": "2026-10-25T02:15:00+02:00", "value": 120.0},
        {"timestamp": "2026-10-25T02:00:00+01:00", "value": 150.0},
        {"timestamp": "2026-10-25T02:15:00+01:00", "value": 220.0},
    ]
    service = _make_service(_canonical_provider(raw), raw)

    async def fake_actuals(*args, **kwargs):
        return {"01:45": 50.0}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-10-25T10:00:00+01:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-10-25"))

    assert payload["series"]["raw"] == [
        {"slot": "01:45", "valueWh": 90.0},
        {"slot": "02:00", "valueWh": 250.0},
        {"slot": "02:15", "valueWh": 340.0},
    ]


def test_the_fall_back_days_forecast_impact_comes_out_in_instant_order(freeze_now):
    # 02:00-02:45 happens twice on the night the clocks go back; the impact
    # lists the snapshot's points one by one, the first pass before the second.
    raw = [
        {"timestamp": f"2026-10-25T02:{minute:02d}:00{offset}", "value": float(10 * index + minute)}
        for index, offset in enumerate(("+02:00", "+01:00"))
        for minute in (0, 15, 30, 45)
    ]
    service = _make_service(_canonical_provider(raw, raw))
    freeze_now(datetime.fromisoformat("2026-10-24T22:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-10-25"))

    assert [(point["slot"], point["rawWh"]) for point in payload["series"]["impact"]] == [
        (point["timestamp"][11:16], point["value"]) for point in raw
    ]


def test_inspector_adjusted_curve_uses_bias_service_rule(freeze_now):
    """The inspector's 'adjusted' curve uses the bias service's rule (a failed

    run after a good profile still shows the adjusted curve).
    """
    points = [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 100.0}]
    profile = models.SolarBiasProfile(
        factors={"08:00": 2.0},
        omitted_slots=[],
    )

    def failed_run(usable_days):
        return models.SolarBiasMetadata(
            trained_at="2026-04-25T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=usable_days,
            dropped_days=[],
            factor_min=2.0,
            factor_max=2.0,
            factor_median=2.0,
            omitted_slot_count=0,
            last_outcome="training_failed",
            error_reason="boom",
        )

    service = _make_service(
        _canonical_provider(
            points,
            [{"timestamp": "2026-04-25T08:00:00+02:00", "value": 200.0}],
        ),
        points,
        profile=profile,
        metadata=failed_run(12),
    )

    async def fake_actuals(*args, **kwargs):
        return {}

    _seed_solar_actuals(service, fake_actuals)
    freeze_now(datetime.fromisoformat("2026-04-25T07:00:00+02:00"))
    payload = asyncio.run(service.async_get_inspector_day("2026-04-25"))

    assert payload["status"] == "training_failed"
    assert payload["effectiveVariant"] == "adjusted"
    assert payload["availability"]["hasProfile"] is True
    assert payload["series"]["raw"] == [{"slot": "08:00", "valueWh": 100.0}]
    assert payload["series"]["corrected"] == [{"slot": "08:00", "valueWh": 200.0}]

    # Without a usable profile (and no snow) the forecast service publishes
    # no correctedPoints.
    service = _make_service(
        _canonical_provider(points),
        points,
        profile=profile,
        metadata=failed_run(1),  # min_history_days is 2 in _make_cfg()
    )
    _seed_solar_actuals(service, fake_actuals)
    payload_after_bad_fit = asyncio.run(service.async_get_inspector_day("2026-04-25"))
    assert payload_after_bad_fit["status"] == "training_failed"
    assert payload_after_bad_fit["effectiveVariant"] == "raw"
    assert payload_after_bad_fit["availability"]["hasProfile"] is False
    assert payload_after_bad_fit["series"]["corrected"] == payload_after_bad_fit["series"]["raw"]
    assert payload_after_bad_fit["series"]["corrected"] == [{"slot": "08:00", "valueWh": 100.0}]


