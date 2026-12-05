from typing import Any
import importlib
import sys
import types
import pathlib


from custom_components.helman.solar_bias_correction.models import (
    BiasConfig,
    read_bias_config,
)


def test_defaults_empty_config():
    import custom_components.helman.const as const

    config: dict[str, Any] = {}
    bias = read_bias_config(config)
    assert isinstance(bias, BiasConfig)
    assert bias.enabled == const.SOLAR_BIAS_DEFAULT_ENABLED
    assert bias.min_history_days == const.SOLAR_BIAS_DEFAULT_MIN_HISTORY_DAYS
    assert (
        bias.max_training_window_days
        == const.SOLAR_BIAS_DEFAULT_MAX_TRAINING_WINDOW_DAYS
    )
    assert bias.training_time == const.SOLAR_BIAS_DEFAULT_TRAINING_TIME
    assert bias.clamp_min == const.SOLAR_BIAS_DEFAULT_CLAMP_MIN
    assert bias.clamp_max == const.SOLAR_BIAS_DEFAULT_CLAMP_MAX
    assert bias.min_valid_slot_days == const.SOLAR_BIAS_DEFAULT_MIN_VALID_SLOT_DAYS
    assert bias.aggregation_method == const.SOLAR_BIAS_DEFAULT_AGGREGATION_METHOD
    assert bias.daily_energy_entity_ids == []
    assert bias.total_energy_entity_id is None


def test_read_nested_config():
    config = {
        "energy_nodes": {
            "solar": {
                "forecast": {
                    "daily_energy_entity_ids": ["sensor.daily1", "sensor.daily2"],
                    "total_energy_entity_id": "sensor.total",
                }
            }
        },
        "data_and_learning": {
            "training_time": "04:00",
            "solar_bias": {
                "enabled": False,
                "clamp_min": 0.5,
                "clamp_max": 1.5,
                "min_history_days": 5,
                "max_training_window_days": 45,
                "min_valid_slot_days": 7,
            },
        },
    }

    bias = read_bias_config(config)
    assert bias.enabled is False
    assert bias.min_history_days == 5
    assert bias.max_training_window_days == 45
    assert bias.training_time == "04:00"
    assert bias.clamp_min == 0.5
    assert bias.clamp_max == 1.5
    assert bias.min_valid_slot_days == 7
    assert bias.daily_energy_entity_ids == ["sensor.daily1", "sensor.daily2"]
    assert bias.total_energy_entity_id == "sensor.total"


def test_reads_total_energy_entity_from_the_solar_bias_training_config():
    config = {
        "energy_nodes": {
            "solar": {
                "forecast": {
                    "total_energy_entity_id": "sensor.forecast_total",
                    "daily_energy_entity_ids": ["sensor.daily1"],
                }
            }
        },
        "data_and_learning": {
            "solar_bias": {"total_energy_entity_id": "sensor.bias_total"},
        },
    }

    bias = read_bias_config(config)

    assert bias.total_energy_entity_id == "sensor.bias_total"


def test_training_time_is_read_from_the_training_block():
    bias = read_bias_config({"data_and_learning": {"training_time": "05:15"}})

    assert bias.training_time == "05:15"


def test_a_training_time_under_solar_bias_means_nothing():
    # Every document is migrated on load, so ``training.solar_bias`` never
    # carries a schedule; the key is not read there.
    config = {
        "data_and_learning": {
            "training_time": "05:15",
            "solar_bias": {"training_time": "04:00"},
        },
    }

    bias = read_bias_config(config)

    assert bias.training_time == "05:15"


def test_max_training_window_days_is_read_from_the_training_section():
    # The legacy `training_window_days` alias was retired in v14, and load
    # refuses any document older than v32, so read_bias_config never sees it.
    config = {"data_and_learning": {"solar_bias": {"max_training_window_days": 30}}}

    bias = read_bias_config(config)

    assert bias.max_training_window_days == 30


def test_a_non_mapping_training_section_falls_back_to_the_defaults():
    import custom_components.helman.const as const

    # `training:` typed bare in the whole-document YAML scope validates clean
    # (`_validate_training_config` returns early on None), and read_bias_config
    # runs unguarded from `HelmanCoordinator.async_setup` -- so a null or
    # scalar section must not take the whole integration down with it.
    for raw_training in (None, "nonsense", []):
        bias = read_bias_config({"data_and_learning": raw_training})

        assert bias.min_history_days == const.SOLAR_BIAS_DEFAULT_MIN_HISTORY_DAYS
        assert (
            bias.max_training_window_days
            == const.SOLAR_BIAS_DEFAULT_MAX_TRAINING_WINDOW_DAYS
        )
        assert bias.min_valid_slot_days == const.SOLAR_BIAS_DEFAULT_MIN_VALID_SLOT_DAYS


def test_a_non_mapping_solar_bias_subsection_falls_back_to_the_defaults():
    import custom_components.helman.const as const

    bias = read_bias_config({"data_and_learning": {"solar_bias": None}})

    assert bias.min_history_days == const.SOLAR_BIAS_DEFAULT_MIN_HISTORY_DAYS


def test_slot_invalidation_fields_default_when_absent():
    config = {"data_and_learning": {"solar_bias": {}}}

    bias = read_bias_config(config)

    assert bias.slot_invalidation_max_battery_soc_percent is None
    assert bias.slot_invalidation_curtailment_max_export_w == 50.0
    assert bias.slot_invalidation_curtailment_max_actual_forecast_ratio == 0.8


def test_slot_invalidation_fields_are_parsed_when_present():
    config = {
        "data_and_learning": {
            "solar_bias": {
                "slot_invalidation": {
                    "max_battery_soc_percent": 87,
                    "curtailment_max_export_w": 120,
                    "curtailment_max_actual_forecast_ratio": 0.6,
                }
            }
        }
    }

    bias = read_bias_config(config)

    assert bias.slot_invalidation_max_battery_soc_percent == 87.0
    assert bias.slot_invalidation_curtailment_max_export_w == 120.0
    assert bias.slot_invalidation_curtailment_max_actual_forecast_ratio == 0.6


def test_trainer_sample_has_slot_forecast_wh_field():
    from custom_components.helman.solar_bias_correction.models import TrainerSample

    sample = TrainerSample(
        date="2026-04-15",
        forecast_wh=60000.0,
        slot_forecast_wh={"12:00": 9000.0, "13:00": 9100.0},
    )
    assert sample.slot_forecast_wh == {"12:00": 9000.0, "13:00": 9100.0}
    assert sample.forecast_wh == 60000.0


def test_solar_actuals_window_has_invalidated_slots_by_date_field():
    from custom_components.helman.solar_bias_correction.models import SolarActualsWindow

    window = SolarActualsWindow(
        slot_actuals_by_date={"2026-04-15": {"12:00": 1000.0}},
        invalidated_slots_by_date={"2026-04-15": {"12:00", "13:00"}},
    )

    assert window.invalidated_slots_by_date == {"2026-04-15": {"12:00", "13:00"}}


def test_solar_actuals_window_invalidated_slots_by_date_defaults_empty():
    from custom_components.helman.solar_bias_correction.models import SolarActualsWindow

    window = SolarActualsWindow(slot_actuals_by_date={})

    assert window.invalidated_slots_by_date == {}


def test_solar_bias_metadata_has_invalidation_fields_by_default():
    from custom_components.helman.solar_bias_correction.models import SolarBiasMetadata

    metadata = SolarBiasMetadata(
        trained_at="2026-04-15T03:00:00+00:00",
        training_config_fingerprint="abc123",
        usable_days=5,
        dropped_days=[],
        factor_min=0.9,
        factor_max=1.1,
        factor_median=1.0,
        omitted_slot_count=0,
        last_outcome="success",
    )

    assert metadata.invalidated_slots_by_date == {}
    assert metadata.invalidated_slot_count == 0


def test_inspector_day_to_payload_includes_invalidated_series():
    from custom_components.helman.solar_bias_correction.models import (
        SolarBiasInspectorAvailability,
        SolarBiasInspectorDay,
        SolarBiasInspectorPoint,
        SolarBiasInspectorSeries,
        SolarBiasInspectorTotals,
        inspector_day_to_payload,
    )

    day = SolarBiasInspectorDay(
        date="2026-04-15",
        timezone="UTC",
        status="ready",
        effective_variant="corrected",
        trained_at="2026-04-15T03:00:00+00:00",
        min_date="2026-04-01",
        max_date="2026-04-30",
        series=SolarBiasInspectorSeries(
            raw=[],
            corrected=[],
            actual=[],
            invalidated=[
                SolarBiasInspectorPoint(
                    slot="12:00",
                    value_wh=1200.0,
                )
            ],
            factors=[],
        ),
        totals=SolarBiasInspectorTotals(
            raw_wh=10000.0,
            corrected_wh=9000.0,
            actual_wh=9500.0,
        ),
        availability=SolarBiasInspectorAvailability(
            has_profile=True,
        ),
        is_today=False,
        is_future=False,
    )

    payload = inspector_day_to_payload(day)

    assert payload["series"]["invalidated"] == [
        {
            "slot": "12:00",
            "valueWh": 1200.0,
        }
    ]
    assert payload["availability"] == {"hasProfile": True}


def test_appliance_component_defaults_carry_no_controllable():
    from custom_components.helman.solar_bias_correction.models import (
        SolarBiasApplianceComponent,
    )

    appliance = SolarBiasApplianceComponent(
        entity_id="sensor.fridge_energy",
        label="Fridge",
        value_wh=120.0,
    )

    assert appliance.controllable_ids == []


def test_house_breakdown_payload_carries_the_controllable_ids():
    from custom_components.helman.solar_bias_correction.models import (
        SolarBiasApplianceComponent,
        SolarBiasHouseBreakdownPoint,
        SolarBiasInspectorAvailability,
        SolarBiasInspectorDay,
        SolarBiasInspectorSeries,
        SolarBiasInspectorTotals,
        inspector_day_to_payload,
    )

    point = SolarBiasHouseBreakdownPoint(
        slot="12:00",
        unmeasured_wh=50.0,
        appliances=[
            SolarBiasApplianceComponent(
                entity_id="sensor.dishwasher_energy",
                label="Dishwasher",
                value_wh=900.0,
                deferrable=True,
                controllable_ids=["dishwasher"],
            ),
            # A consumer the roster names no controllable for stays schedule-less.
            SolarBiasApplianceComponent(
                entity_id="sensor.fridge_energy",
                label="Fridge",
                value_wh=120.0,
            ),
        ],
    )
    day = SolarBiasInspectorDay(
        date="2026-04-15",
        timezone="UTC",
        status="ready",
        effective_variant="corrected",
        trained_at=None,
        min_date="2026-04-01",
        max_date="2026-04-30",
        series=SolarBiasInspectorSeries(
            raw=[],
            corrected=[],
            actual=[],
            factors=[],
            house_actual_breakdown=[point],
        ),
        totals=SolarBiasInspectorTotals(raw_wh=None, corrected_wh=None, actual_wh=None),
        availability=SolarBiasInspectorAvailability(has_profile=True),
        is_today=False,
        is_future=False,
    )

    payload = inspector_day_to_payload(day)["series"]["houseActualBreakdown"][0]

    assert [a["controllableIds"] for a in payload["appliances"]] == [["dishwasher"], []]


def test_read_bias_config_passes_explicit_aggregation_method():
    config = {"data_and_learning": {"solar_bias": {"aggregation_method": "trimmed_mean"}}}

    bias = read_bias_config(config)

    assert bias.aggregation_method == "trimmed_mean"


def test_live_day_ratio_fields_default_when_absent():
    import custom_components.helman.const as const

    bias = read_bias_config({"data_and_learning": {"solar_bias": {}}})

    assert bias.live_day_ratio_enabled is const.SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_ENABLED
    assert bias.live_day_ratio_full_confidence_share == 0.5
    assert bias.live_day_ratio_min_ratio == 0.3
    assert bias.live_day_ratio_max_ratio == 2.0


def test_live_day_ratio_fields_are_parsed_when_present():
    bias = read_bias_config(
        {
            "data_and_learning": {
                "solar_bias": {
                    "live_day_ratio": {
                        "enabled": False,
                        "full_confidence_share": 0.3,
                        "min_ratio": 0.2,
                        "max_ratio": 3,
                    }
                }
            }
        }
    )

    assert bias.live_day_ratio_enabled is False
    assert bias.live_day_ratio_full_confidence_share == 0.3
    assert bias.live_day_ratio_min_ratio == 0.2
    assert bias.live_day_ratio_max_ratio == 3.0


def test_live_day_ratio_settings_do_not_change_the_training_fingerprint():
    from custom_components.helman.solar_bias_correction.trainer import (
        compute_fingerprint,
    )

    default = read_bias_config({})
    overridden = read_bias_config(
        {
            "data_and_learning": {
                "solar_bias": {
                    "live_day_ratio": {
                        "enabled": False,
                        "full_confidence_share": 0.3,
                        "min_ratio": 0.2,
                        "max_ratio": 3,
                    }
                }
            }
        }
    )

    assert compute_fingerprint(overridden) == compute_fingerprint(default)
