from __future__ import annotations

import unittest

from _fakes import _valid_config

from custom_components.helman.config_defaults import CONFIG_FIELD_DEFAULTS
from custom_components.helman.config_validation import validate_config_document
from custom_components.helman.snow_cover.model import (
    SnowCoverConfig,
    read_snow_cover_config,
)


class SolarBiasConfigValidationTests(unittest.TestCase):
    def test_valid_full_config_passes(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "min_history_days": 10,
            "max_training_window_days": 90,
            "enabled": True,
            "clamp_min": 0.1,
            "clamp_max": 5.0,
        }

        report = validate_config_document(config)
        self.assertTrue(report.valid)

    def test_enabled_must_be_bool(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "enabled": "yes",
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.enabled"
                for issue in report.errors
            )
        )

    def test_a_minimum_above_the_max_training_window_is_refused(self) -> None:
        # The solar floor is judged against *usable* days, which can only ever
        # be fewer than the window fetched -- so a minimum above the window is
        # unreachable and would omit every slot on every run.
        config = _valid_config()
        config["data_and_learning"] = {
            "solar_bias": {"min_history_days": 120, "max_training_window_days": 90}
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.min_history_days"
                and issue.code == "invalid_relation"
                for issue in report.errors
            )
        )

    def test_min_history_days_invalid_when_zero(self) -> None:
        config = _valid_config()
        config["data_and_learning"] = {"solar_bias": {"min_history_days": 0}}

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.min_history_days"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_min_history_days_invalid_when_too_large(self) -> None:
        config = _valid_config()
        config["data_and_learning"] = {"solar_bias": {"min_history_days": 366}}

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.min_history_days"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_max_training_window_days_invalid_when_zero(self) -> None:
        config = _valid_config()
        config["data_and_learning"] = {"solar_bias": {"max_training_window_days": 0}}

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.max_training_window_days"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_max_training_window_days_invalid_when_too_large(self) -> None:
        config = _valid_config()
        config["data_and_learning"] = {"solar_bias": {"max_training_window_days": 366}}

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.max_training_window_days"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_min_valid_slot_days_invalid_when_zero(self) -> None:
        config = _valid_config()
        config["data_and_learning"] = {"solar_bias": {"min_valid_slot_days": 0}}

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.min_valid_slot_days"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_min_valid_slot_days_valid_when_positive(self) -> None:
        config = _valid_config()
        config["data_and_learning"] = {"solar_bias": {"min_valid_slot_days": 5}}

        report = validate_config_document(config)
        self.assertTrue(report.valid)

    def test_the_relocated_bias_correction_block_is_refused(self) -> None:
        """Load migrates (see ``_migrate_v18_to_v19``); save refuses.

        The whole block moved into ``training.solar_bias``, so any
        ``bias_correction`` key -- the day-count keys that left it in v14
        included -- is refused as one relocated block.
        """
        for block in ({"enabled": True}, {"min_history_days": 10}, {}):
            with self.subTest(block=block):
                config = _valid_config()
                config["energy_nodes"]["solar"]["forecast"]["bias_correction"] = block

                report = validate_config_document(config)
                self.assertFalse(report.valid)
                self.assertEqual(
                    [
                        (issue.path, issue.code)
                        for issue in report.errors
                        if "bias_correction" in issue.path
                    ],
                    [
                        (
                            "energy_nodes.solar.forecast.bias_correction",
                            "relocated_config_key",
                        )
                    ],
                )
                self.assertTrue(
                    any(
                        "data_and_learning.solar_bias" in issue.message
                        for issue in report.errors
                    )
                )

    def test_clamp_min_valid_when_zero(self) -> None:
        # Zero is what the reader applies when the key is absent, and the
        # editor now offers it as the field's hint, so a document that states
        # it has to save.
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "clamp_min": 0.0,
        }

        report = validate_config_document(config)
        self.assertTrue(report.valid)

    def test_clamp_min_invalid_when_negative(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "clamp_min": -0.1,
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.clamp_min"
                for issue in report.errors
            )
        )

    def test_clamp_max_invalid_when_too_large(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "clamp_max": 11.0,
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.clamp_max"
                for issue in report.errors
            )
        )

    def test_clamp_min_must_be_less_than_clamp_max(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "clamp_min": 1.0,
            "clamp_max": 1.0,
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path.startswith("data_and_learning.solar_bias")
                for issue in report.errors
            )
        )

    def test_live_day_ratio_overrides_pass_without_unknown_key_warnings(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "live_day_ratio": {
                "enabled": False,
                "full_confidence_share": 0.05,
                "min_ratio": 1,
                "max_ratio": 5,
            },
        }

        report = validate_config_document(config)
        self.assertTrue(report.valid)
        self.assertFalse(
            any("live_day_ratio" in issue.path for issue in report.warnings)
        )

    def test_live_day_ratio_values_out_of_range_are_refused(self) -> None:
        for key, value in (
            ("enabled", "yes"),
            ("full_confidence_share", 0.04),
            ("full_confidence_share", 1.1),
            ("min_ratio", 0.04),
            ("min_ratio", 1.1),
            ("max_ratio", 0.9),
            ("max_ratio", 5.1),
        ):
            with self.subTest(key=key, value=value):
                config = _valid_config()
                config.setdefault("data_and_learning", {})["solar_bias"] = {
                    "live_day_ratio": {key: value},
                }

                report = validate_config_document(config)
                self.assertFalse(report.valid)
                self.assertTrue(
                    any(
                        issue.path
                        == f"data_and_learning.solar_bias.live_day_ratio.{key}"
                        for issue in report.errors
                    )
                )

    def test_unknown_live_day_ratio_key_warns(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "live_day_ratio": {"ramp": 0.5},
        }

        report = validate_config_document(config)
        self.assertTrue(
            any(
                issue.path.startswith("data_and_learning.solar_bias.live_day_ratio")
                for issue in report.warnings
            )
        )

    def test_snow_cover_fields_pass_and_read_back(self) -> None:
        config = _valid_config()
        config["energy_nodes"].setdefault("solar", {}).setdefault("forecast", {})[
            "weather_entity_id"
        ] = "weather.forecast_home"
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "snow_cover": {
                "enabled": True,
                "snow_temperature_c": 0.5,
                "full_cover_snowfall_mm": 2,
                "melt_per_degree_hour": 0.01,
                "clearing_per_sun_hour": 0.3,
            },
        }

        report = validate_config_document(config)
        self.assertTrue(report.valid, report.errors)
        self.assertFalse(any("snow_cover" in issue.path for issue in report.warnings))
        self.assertEqual(
            read_snow_cover_config(config),
            SnowCoverConfig(
                weather_entity_id="weather.forecast_home",
                snow_temperature_c=0.5,
                full_cover_snowfall_mm=2.0,
                melt_per_degree_hour=0.01,
                clearing_per_sun_hour=0.3,
            ),
        )

    def test_snow_cover_defaults_apply_once_a_weather_entity_is_set(self) -> None:
        config = {"energy_nodes": {"solar": {"forecast": {"weather_entity_id": "weather.home"}}}}

        cfg = read_snow_cover_config(config)

        self.assertEqual(
            (
                cfg.snow_temperature_c,
                cfg.full_cover_snowfall_mm,
                cfg.melt_per_degree_hour,
                cfg.clearing_per_sun_hour,
            ),
            (1.0, 1.0, 0.004, 0.25),
        )
        for key in ("enabled", "snow_temperature_c", "full_cover_snowfall_mm",
                    "melt_per_degree_hour", "clearing_per_sun_hour"):
            default = CONFIG_FIELD_DEFAULTS[f"data_and_learning.solar_bias.snow_cover.{key}"]
            self.assertEqual(default, True if key == "enabled" else getattr(cfg, key))

    def test_snow_cover_stays_off_without_a_weather_entity_or_when_switched_off(self) -> None:
        self.assertIsNone(read_snow_cover_config({}))
        self.assertIsNone(
            read_snow_cover_config(
                {"data_and_learning": {"solar_bias": {"snow_cover": {"enabled": True}}}}
            )
        )
        self.assertIsNone(
            read_snow_cover_config(
                {
                    "energy_nodes": {"solar": {"forecast": {"weather_entity_id": "weather.home"}}},
                    "data_and_learning": {"solar_bias": {"snow_cover": {"enabled": False}}},
                }
            )
        )

    def test_snow_cover_values_out_of_range_are_refused(self) -> None:
        for key, value in (
            ("enabled", "yes"),
            ("snow_temperature_c", 6),
            ("full_cover_snowfall_mm", 0),
            ("melt_per_degree_hour", -0.1),
            ("clearing_per_sun_hour", 6),
        ):
            with self.subTest(key=key, value=value):
                config = _valid_config()
                config.setdefault("data_and_learning", {})["solar_bias"] = {
                    "snow_cover": {key: value},
                }

                report = validate_config_document(config)
                self.assertFalse(report.valid)
                self.assertTrue(
                    any(
                        issue.path == f"data_and_learning.solar_bias.snow_cover.{key}"
                        for issue in report.errors
                    )
                )

    def test_the_weather_entity_must_be_a_weather_entity(self) -> None:
        config = _valid_config()
        config["energy_nodes"].setdefault("solar", {}).setdefault("forecast", {})[
            "weather_entity_id"
        ] = "sensor.outdoor_temperature"

        report = validate_config_document(config)
        self.assertTrue(
            any(
                issue.path == "energy_nodes.solar.forecast.weather_entity_id"
                for issue in report.errors
            )
        )

    def test_absence_of_correction_settings_is_valid(self) -> None:
        config = _valid_config()
        config.get("data_and_learning", {}).pop("solar_bias", None)

        report = validate_config_document(config)
        self.assertTrue(report.valid)

    def test_valid_slot_invalidation_config_passes(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 87,
            }
        }

        report = validate_config_document(config)

        self.assertTrue(report.valid)

    def test_slot_invalidation_accepts_a_document_still_carrying_the_retired_key(
        self,
    ) -> None:
        """Curtailment stopped reading `export_enabled_entity_id` (issue #71).
        A stored document that still carries it must load, not error — the load
        migration is what removes it."""
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 87,
                "export_enabled_entity_id": "switch.export_enabled",
            }
        }

        report = validate_config_document(config)

        self.assertTrue(report.valid)

    def test_slot_invalidation_requires_grid_power_entity(self) -> None:
        config = _valid_config()
        config["energy_nodes"]["grid"]["entities"]["power"] = "   "
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 87,
            }
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "data_and_learning.solar_bias.slot_invalidation.max_battery_soc_percent"
                and issue.code == "missing_prerequisite"
                for issue in report.errors
            )
        )

    def test_slot_invalidation_rejects_ratio_above_one(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 87,
                "curtailment_max_actual_forecast_ratio": 1.5,
            }
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "data_and_learning.solar_bias.slot_invalidation.curtailment_max_actual_forecast_ratio"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_slot_invalidation_rejects_negative_export_deadband(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 87,
                "curtailment_max_export_w": -5,
            }
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "data_and_learning.solar_bias.slot_invalidation.curtailment_max_export_w"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_slot_invalidation_rejects_bool_soc_type(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": True,
            }
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "data_and_learning.solar_bias.slot_invalidation.max_battery_soc_percent"
                and issue.code == "invalid_type"
                for issue in report.errors
            )
        )

    def test_slot_invalidation_rejects_soc_out_of_range(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 0,
            }
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "data_and_learning.solar_bias.slot_invalidation.max_battery_soc_percent"
                and issue.code == "invalid_range"
                for issue in report.errors
            )
        )

    def test_slot_invalidation_requires_battery_capacity_entity(self) -> None:
        config = _valid_config()
        config["energy_nodes"]["battery"]["entities"]["capacity"] = "   "
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "slot_invalidation": {
                "max_battery_soc_percent": 87,
            }
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "data_and_learning.solar_bias.slot_invalidation"
                and issue.code == "missing_prerequisite"
                for issue in report.errors
            )
        )


    def test_aggregation_method_invalid_type_rejected(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "aggregation_method": 42,
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.aggregation_method"
                and issue.code == "invalid_type"
                for issue in report.errors
            )
        )

    def test_aggregation_method_unknown_value_rejected(self) -> None:
        config = _valid_config()
        config.setdefault("data_and_learning", {})["solar_bias"] = {
            "aggregation_method": "mean_of_ratios",
        }

        report = validate_config_document(config)
        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "data_and_learning.solar_bias.aggregation_method"
                and issue.code == "invalid_choice"
                for issue in report.errors
            )
        )

    def test_aggregation_method_valid_values_accepted(self) -> None:
        for method in ("ratio_of_sums", "trimmed_mean"):
            with self.subTest(method=method):
                config = _valid_config()
                config.setdefault("data_and_learning", {})["solar_bias"] = {
                    "aggregation_method": method,
                }

                report = validate_config_document(config)
                self.assertTrue(report.valid)


if __name__ == "__main__":
    unittest.main()


def test_bias_numeric_validation_codes_are_stable():
    cases = [
        ("clamp_min", True, "invalid_type"),
        ("clamp_min", -1, "invalid_range"),
        ("clamp_max", "2", "invalid_type"),
        ("clamp_max", 11, "invalid_range"),
        ("max_interpolated_consecutive_slots", True, "invalid_value"),
        ("max_interpolated_consecutive_slots", 25, "invalid_value"),
        ("min_history_days", False, "invalid_range"),
        ("slot_invalidation.max_battery_soc_percent", "90", "invalid_type"),
        ("slot_invalidation.max_battery_soc_percent", 101, "invalid_range"),
        ("slot_invalidation.curtailment_max_export_w", -1, "invalid_range"),
    ]
    for key, value, code in cases:
        config = _valid_config()
        bias = config.setdefault("data_and_learning", {}).setdefault("solar_bias", {})
        if "." in key:
            parent, leaf = key.split(".")
            bias[parent] = {leaf: value}
        else:
            bias[key] = value
        report = validate_config_document(config)
        assert any(
            e.path == "data_and_learning.solar_bias." + key and e.code == code
            for e in report.errors
        ), (key, report.errors)


def test_bias_total_energy_entity_id_is_validated():
    config = _valid_config()
    config.setdefault("data_and_learning", {})["solar_bias"] = {
        "total_energy_entity_id": "invalid"
    }
    report = validate_config_document(config)
    assert any(e.path == "data_and_learning.solar_bias.total_energy_entity_id" and e.code == "invalid_entity_id" for e in report.errors)
