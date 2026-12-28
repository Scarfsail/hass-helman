from __future__ import annotations

from datetime import datetime
import unittest

from _fakes import (
    _valid_config, _inverter_controllable, _generic_appliance,
    _climate_appliance, _ac_breaker, _study_breaker, DummyStore, ev_solar_config,
)


from custom_components.helman.config_validation import validate_config_document
from custom_components.helman.controllables.config import running_signal
from custom_components.helman.const import CONFIG_DOCUMENT_VERSION
from custom_components.helman.storage import HelmanStorage

HOUSE_MODE_SWITCH_TIMES = (
    "mode_switch_delay_ms",
    "mode_switch_off_pause_s",
    "mode_switch_on_pause_s",
)


class ConfigValidationTests(unittest.TestCase):
    def test_off_in_modes_needs_known_modes_and_a_control_to_switch(self) -> None:
        def device(id: str, modes, entity_id: str | None = None, control="switch", **extra):
            return {
                "id": id,
                "consumption": {"energy_entity_id": f"sensor.{id}"},
                "controls": {control: {"entity_id": entity_id}} if entity_id else {},
                "off_in_modes": modes,
                **extra,
            }

        tv = device("tv", ["night"], "media_player.tv")
        twin = device("twin", ["night"], "media_player.tv")
        for devices, code in (
            ([tv], None),
            ([device("ac", ["night", "away"], "climate.ac", "climate", kind="climate")], None),
            ([device("ev", ["away"], "switch.ev", "charge", kind="ev_charger")], None),
            ([device("gate", [], "cover.gate", "cover")], None),
            ([tv, twin], None),
            ([device("tv", ["guests"], "switch.tv")], "unknown_house_mode"),
            ([device("tv", ["normal"], "switch.tv")], "unknown_house_mode"),
            ([device("tv", "night", "switch.tv")], "invalid_type"),
            ([device("tv", [1], "switch.tv")], "invalid_type"),
            ([device("tv", ["night"])], "off_in_modes_without_control"),
            ([device("gate", ["night"], "cover.gate", "cover")], "off_in_modes_without_control"),
            *(
                ([device("ac", ["night"], entity_id, "climate")], "off_in_modes_without_control")
                for entity_id in ("cover.gate", "sensor.ac")
            ),
            ([tv, twin | {"off_in_modes": ["away"]}], "off_in_modes_conflict"),
            ([tv, twin | {"off_in_modes": None}], "off_in_modes_conflict"),
            # Vacation takes from Away, so naming both says the same.
            (
                [tv | {"off_in_modes": ["away"]}, twin | {"off_in_modes": ["away", "vacation"]}],
                None,
            ),
            ([tv | {"off_in_modes": ["vacation"]}, twin | {"off_in_modes": ["away"]}], "off_in_modes_conflict"),
        ):
            with self.subTest(devices=devices):
                report = validate_config_document(
                    {
                        "energy_nodes": {
                            "house": {
                                "modes": [
                                    {"id": "night", "name": "Night"},
                                    {"id": "away", "name": "Away"},
                                    {
                                        "id": "vacation",
                                        "name": "Vacation",
                                        "also_off_from": ["away"],
                                    },
                                ]
                            }
                        },
                        "devices": {"consumers": devices},
                    }
                )
                self.assertEqual(
                    [issue.code for issue in report.errors], [] if code is None else [code]
                )

    def test_bad_delay_does_not_hide_an_unknown_mode(self) -> None:
        for key in HOUSE_MODE_SWITCH_TIMES:
            with self.subTest(key=key):
                report = validate_config_document({
                    "energy_nodes": {"house": {key: -1}},
                    "devices": {"consumers": [{
                        "id": "tv",
                        "consumption": {"energy_entity_id": "sensor.tv"},
                        "controls": {"switch": {"entity_id": "switch.tv"}},
                        "off_in_modes": ["missing"],
                    }]},
                })
                self.assertEqual(
                    {issue.code for issue in report.errors}, {"invalid_range", "unknown_house_mode"}
                )

    def test_a_schedulable_device_takes_no_off_in_modes(self) -> None:
        config = _valid_config()
        config["devices"]["consumers"] = [_generic_appliance() | {"off_in_modes": ["vacation"]}]

        self.assertEqual(
            [issue.code for issue in validate_config_document(config).errors],
            ["off_in_modes_schedulable"],
        )

    def test_the_times_of_switching_devices_are_whole_numbers_from_zero(self) -> None:
        for key in HOUSE_MODE_SWITCH_TIMES:
            for value, valid in ((0, True), (500, True), (-1, False), (0.5, False), ("500", False)):
                with self.subTest(key=key, value=value):
                    report = validate_config_document({"energy_nodes": {"house": {key: value}}})
                    self.assertEqual(report.valid, valid)

    def test_bounded_unknown_keys_warn_without_blocking(self) -> None:
        config = _valid_config()
        config["data_and_learning"].update({"old_training": 1})
        config["data_and_learning"]["house_consumption"] = {"old_house": 1}
        config["data_and_learning"]["solar_bias"] = {}
        config["data_and_learning"]["solar_bias"].update({"clamp_mx": 2, "old_bias": 1})
        config["data_and_learning"]["solar_bias"]["slot_invalidation"] = {"old_slot": 1}
        config["energy_nodes"]["battery"]["forecast"] = {"old_forecast": 1}

        report = validate_config_document(config)

        self.assertTrue(report.valid)
        self.assertEqual(
            {(issue.path, issue.code) for issue in report.warnings},
            {
                ("data_and_learning.old_training", "unknown_key"),
                ("data_and_learning.house_consumption.old_house", "unknown_key"),
                ("data_and_learning.solar_bias.clamp_mx", "unknown_key"),
                ("data_and_learning.solar_bias.old_bias", "unknown_key"),
                ("data_and_learning.solar_bias.slot_invalidation.old_slot", "unknown_key"),
                ("energy_nodes.battery.forecast.old_forecast", "unknown_key"),
            },
        )

    def test_optional_reader_keys_are_not_unknown(self) -> None:
        config = _valid_config()
        config["data_and_learning"]["solar_bias"] = {}
        config["data_and_learning"]["solar_bias"]["total_energy_entity_id"] = "sensor.solar_total"
        config["data_and_learning"]["solar_bias"]["slot_invalidation"] = {
            "data_glitch_max_slot_wh": 10,
        }
        config["energy_nodes"]["battery"]["forecast"] = {
            "max_charge_power_w": 2000,
            "max_discharge_power_w": 2000,
        }

        report = validate_config_document(config)

        self.assertEqual([issue for issue in report.warnings if issue.code == "unknown_key"], [])

    def test_valid_document_passes(self) -> None:
        report = validate_config_document(_valid_config())

        self.assertTrue(report.valid)
        self.assertEqual(report.errors, [])
        self.assertEqual(report.warnings, [])

    def test_a_valid_config_with_keys_changed_reports_exactly_these_errors(
        self,
    ) -> None:
        # (changes as dotted path -> value, expected (path, code) errors,
        #  a fragment of the first error's message or None)
        cases = (
            (
                {"energy_nodes.inverter.controls.mode": {
                    "entity_id": "sensor.bad_domain",
                    "options": {"normal": "Normal"},
                }},
                [
                    ("energy_nodes.inverter.controls.mode", "invalid_inverter_control"),
                    ("energy_nodes.inverter.controls.mode.entity_id", "invalid_domain"),
                ],
                None,
            ),
            (
                {"energy_nodes.inverter.controls.mode.options.stop_export": 42},
                [("energy_nodes.inverter.controls.mode.options.stop_export", "invalid_type")],
                None,
            ),
            ({"energy_nodes.inverter": []}, [("energy_nodes.inverter", "invalid_type")], None),
            (
                {"energy_nodes.inverter.off_in_modes": ["vacation"]},
                [("energy_nodes.inverter.off_in_modes", "off_in_modes_not_allowed")],
                None,
            ),
            (
                {"energy_nodes.inverter.groups": {"rooms": "garage"}},
                [("energy_nodes.inverter.groups", "groups_not_allowed")],
                None,
            ),
            (
                {"energy_nodes.inverter.phase": "L1"},
                [("energy_nodes.inverter.phase", "phase_not_allowed")],
                None,
            ),
            (
                {
                    "energy_nodes.inverter.extra_areas": ["garage"],
                    "energy_nodes.inverter.rest_area": "garage",
                },
                [
                    ("energy_nodes.inverter.extra_areas", "extra_areas_not_allowed"),
                    ("energy_nodes.inverter.rest_area", "rest_area_not_allowed"),
                ],
                None,
            ),
            (
                {
                    "energy_nodes.inverter.distribution_box": "utility",
                    "energy_nodes.inverter.breaker": True,
                    "energy_nodes.inverter.room_circuit": ["lights"],
                },
                [
                    ("energy_nodes.inverter.distribution_box", "distribution_box_not_allowed"),
                    ("energy_nodes.inverter.breaker", "breaker_not_allowed"),
                    ("energy_nodes.inverter.room_circuit", "room_circuit_not_allowed"),
                ],
                None,
            ),
            *(
                (
                    {"devices.distribution_boxes": boxes},
                    [(f"devices.distribution_boxes{path}", code) for path, code in expected],
                    None,
                )
                for boxes, expected in (
                    ({"id": "utility"}, [("", "invalid_type")]),
                    (["utility"], [("[0]", "invalid_type")]),
                    ([{"name": "Utility"}, {"id": " "}], [("[0].id", "required"), ("[1].id", "required")]),
                    (
                        [{"id": "backup_line"}, {"id": "grid_line"}],
                        [
                            ("[0].id", "reserved_distribution_box_id"),
                            ("[1].id", "reserved_distribution_box_id"),
                        ],
                    ),
                    (
                        [{"id": "utility"}, {"id": "utility"}],
                        [("[1].id", "duplicate_distribution_box_id")],
                    ),
                    (
                        [{"id": "utility", "name": 1, "area": ["garage"], "fed_by": 2}],
                        [
                            ("[0].name", "invalid_type"),
                            ("[0].fed_by", "invalid_type"),
                            ("[0].area", "invalid_type"),
                        ],
                    ),
                    (
                        [{"id": "utility", "fed_by": "cellar"}],
                        [("[0].fed_by", "unknown_distribution_box")],
                    ),
                    (
                        [{"id": "utility", "fed_by": "utility"}],
                        [("[0].fed_by", "distribution_box_loop")],
                    ),
                    # The box fed by the loop is not part of it.
                    (
                        [
                            {"id": "utility", "fed_by": "garage"},
                            {"id": "garage", "fed_by": "utility"},
                            {"id": "shed", "fed_by": "garage"},
                        ],
                        [
                            ("[0].fed_by", "distribution_box_loop"),
                            ("[1].fed_by", "distribution_box_loop"),
                        ],
                    ),
                )
            ),
            *(
                (
                    {f"devices.consumers.0.{key}": value for key, value in keys.items()},
                    [(f"devices.consumers[0].{key}", code) for key, code in expected],
                    None,
                )
                for keys, expected in (
                    (
                        {"distribution_box": "cellar", "breaker": "yes"},
                        [("distribution_box", "unknown_distribution_box"), ("breaker", "invalid_type")],
                    ),
                    (
                        {"distribution_box": ["cellar"]},
                        [("distribution_box", "unknown_distribution_box")],
                    ),
                    ({"room_circuit": ["lights"]}, [("room_circuit", "room_circuit_without_breaker")]),
                    (
                        {"breaker": False, "room_circuit": ["lights"]},
                        [("room_circuit", "room_circuit_without_breaker")],
                    ),
                    *(
                        (
                            {"breaker": True, "room_circuit": circuits},
                            [("room_circuit", "invalid_room_circuit")],
                        )
                        for circuits in ("lights", ["heating"], [["lights"]], ["lights", "lights"])
                    ),
                )
            ),
            (
                {
                    "devices.consumers.0.extra_areas": ["garage", 1],
                    "devices.consumers.0.rest_area": ["garage"],
                },
                [
                    ("devices.consumers[0].extra_areas", "invalid_type"),
                    ("devices.consumers[0].rest_area", "invalid_type"),
                ],
                None,
            ),
            (
                {"devices.consumers.0.id": "inverter"},
                [("devices.consumers[0].id", "reserved_controllable_id")],
                None,
            ),
            # Retired top-level keys are refused with the new key named.
            *(
                ({retired_key: value}, [(retired_key, "retired_config_key")], "devices")
                for retired_key, value in (
                    ("appliances", []),
                    ("scheduler", {}),
                    ("controllables", []),
                )
            ),
            (
                {
                    "energy_nodes.grid.entities.today_import": "not-an-entity-id",
                    "energy_nodes.grid.entities.today_export": 42,
                },
                [
                    ("energy_nodes.grid.entities.today_import", "invalid_entity_id"),
                    ("energy_nodes.grid.entities.today_export", "invalid_entity_id"),
                ],
                None,
            ),
            (
                {"energy_nodes.grid.forecast.import_price_windows": [
                    {"start": "00:00", "end": "05:00", "price": 2.5},
                    {"start": "06:00", "end": "00:00", "price": 3.5},
                ]},
                [("energy_nodes.grid.forecast", "invalid_import_price_config")],
                "leave a gap",
            ),
            # min_history_days and training_window_days moved to
            # data_and_learning.house_consumption; save refuses the old home.
            *(
                (
                    {f"energy_nodes.house.forecast.{key}": 30},
                    [(f"energy_nodes.house.forecast.{key}", "retired_config_key")],
                    None,
                )
                for key in ("min_history_days", "training_window_days")
            ),
            (
                {"data_and_learning.house_consumption.min_history_days": 0},
                [("data_and_learning.house_consumption.min_history_days", "invalid_positive_int")],
                None,
            ),
            (
                {"data_and_learning.house_consumption.training_window_days": 0},
                [
                    ("data_and_learning.house_consumption.training_window_days", "invalid_positive_int"),
                    ("data_and_learning.house_consumption.min_history_days", "invalid_relation"),
                ],
                None,
            ),
            # The window caps what the trainer fetches, so a minimum above it
            # can never be met: the house trainer would report
            # insufficient_history on every run for as long as the config stood.
            (
                {
                    "data_and_learning.house_consumption.training_window_days": 8,
                    "data_and_learning.house_consumption.min_history_days": 30,
                },
                [("data_and_learning.house_consumption.min_history_days", "invalid_relation")],
                None,
            ),
            *(
                (
                    {"energy_nodes.house.modes": modes},
                    [(f"energy_nodes.house.modes{path}", code)],
                    None,
                )
                for modes, path, code in (
                    ({"id": "guests"}, "", "invalid_type"),
                    (["guests"], "[0]", "invalid_type"),
                    ([{"id": " ", "name": "Guests"}], "[0].id", "required"),
                    ([{"id": "guests", "name": ""}], "[0].name", "required"),
                    ([{"id": "normal", "name": "Usual"}], "[0].id", "duplicate_house_mode_id"),
                    (
                        [{"id": "guests", "name": "Guests"}, {"id": "guests", "name": "Other"}],
                        "[1].id",
                        "duplicate_house_mode_id",
                    ),
                    (
                        [{"id": "guests", "name": "Guests"}, {"id": "other", "name": "Guests"}],
                        "[1].name",
                        "duplicate_house_mode_name",
                    ),
                    *(
                        (
                            [{"id": "guests", "name": "Guests", key: value}],
                            f"[0].{key}",
                            code,
                        )
                        for key, value, code in (
                            ("icon", "hass:home", "invalid_format"),
                            ("color", "red", "invalid_format"),
                            ("color", "#12345", "invalid_format"),
                            ("own_forecast", "yes", "invalid_type"),
                            ("also_off_from", "night", "invalid_type"),
                            ("also_off_from", [1], "invalid_type"),
                            ("also_off_from", ["normal"], "unknown_house_mode"),
                            ("also_off_from", ["guests"], "unknown_house_mode"),
                            ("also_off_from", ["Guests "], "unknown_house_mode"),
                        )
                    ),
                )
            ),
            (
                {
                    "energy_nodes.house.modes": [
                        {"id": "night", "name": "Night", "also_off_from": ["vacation"]},
                        {"id": "away", "name": "Away", "also_off_from": ["night"]},
                        {"id": "vacation", "name": "Vacation", "also_off_from": ["away"]},
                        {"id": "guests", "name": "Guests", "also_off_from": ["night"]},
                    ]
                },
                [
                    (f"energy_nodes.house.modes[{index}].also_off_from", "house_mode_loop")
                    for index in range(3)
                ],
                "in a circle",
            ),
            (
                {"data_and_learning.house_consumption.modes": []},
                [("data_and_learning.house_consumption.modes", "retired_config_key")],
                "energy_nodes.house.modes",
            ),
            ({"training_time": "03:00"}, [("training_time", "relocated_config_key")], None),
            (
                {"data_and_learning.training_time": "3am"},
                [("data_and_learning.training_time", "invalid_format")],
                None,
            ),
            (
                {"data_and_learning.training_time": "25:00"},
                [("data_and_learning.training_time", "invalid_value")],
                None,
            ),
            (
                {"visualization": {}},
                [("visualization", "relocated_config_key")],
                "data_and_learning.recent_power_history",
            ),
            ({"devices": "nonsense"}, [("devices", "invalid_type")], None),
            ({"devices.consumers": {"id": "washer"}}, [("devices.consumers", "invalid_type")], None),
            ({"devices.name_cleaner_regex": "("}, [("devices.name_cleaner_regex", "invalid_regex")], None),
            ({"devices.name_cleaner_regex": "  "}, [("devices.name_cleaner_regex", "invalid_type")], None),
            ({"devices.colour": "blue"}, [("devices.colour", "unknown_key")], None),
        )
        for changes, expected, message in cases:
            with self.subTest(changes=changes):
                config = _valid_config()
                for path, value in changes.items():
                    _set_path(config, path, value)

                report = validate_config_document(config)

                self.assertFalse(report.valid)
                self.assertEqual(_paths_and_codes(report), expected)
                if message is not None:
                    self.assertIn(message, report.errors[0].message)

    def test_a_valid_config_with_keys_changed_still_passes(self) -> None:
        cases = (
            {"devices.consumers.0.icon": "hass:car-electric"},
            # Reachable, if only just: every day the window returns has to count.
            {
                "data_and_learning.house_consumption.training_window_days": 8,
                "data_and_learning.house_consumption.min_history_days": 8,
            },
            {"data_and_learning.training_time": "03:00"},
            # An id that is no area any more is ignored at runtime.
            {
                "devices.consumers.0.extra_areas": ["no_longer_an_area"],
                "devices.consumers.0.rest_area": "no_longer_an_area",
            },
            # Boxes in any order, one with an area that is gone and one with a blank area and no line.
            {
                "devices.distribution_boxes": [
                    {"id": "garage", "name": "Garage box", "fed_by": "utility"},
                    {"id": "utility", "area": "no_longer_an_area", "fed_by": "backup_line"},
                    {"id": "shed", "area": ""},
                ],
                "devices.consumers.0.distribution_box": "garage",
                "devices.consumers.0.breaker": True,
                "devices.consumers.0.room_circuit": ["sockets", "lights"],
            },
            {"energy_nodes.house.modes": []},
            {
                "energy_nodes.house.modes": [
                    {
                        "id": "vacation",
                        "name": "Vacation",
                        "icon": "mdi:beach",
                        "color": "#F97316",
                        "own_forecast": True,
                    },
                    {"id": "guests", "name": "Guests"},
                ]
            },
            # A mode may take from a later one, or from none.
            {
                "energy_nodes.house.modes": [
                    {"id": "away", "name": "Away", "also_off_from": ["night"]},
                    {"id": "night", "name": "Night", "also_off_from": None},
                    {"id": "guests", "name": "Guests", "also_off_from": []},
                ]
            },
        )
        for changes in cases:
            with self.subTest(changes=changes):
                config = _valid_config()
                for path, value in changes.items():
                    _set_path(config, path, value)

                report = validate_config_document(config)

                self.assertTrue(report.valid, report.errors)
                self.assertEqual(report.errors, [])

    def test_solax_profile_document_without_entity_slots_passes(self) -> None:
        # The stored shape under the SolaX inverter profile: the profile owns
        # every energy entity slot, so none is written, and the `profile` key
        # on the inverter is a config key like any other.
        config = _valid_config()
        config["energy_nodes"]["inverter"]["profile"] = {
            "id": "solax_inverter",
            "entry_id": "solax-entry",
        }
        for node in config["energy_nodes"].values():
            node.pop("entities", None)
        del config["energy_nodes"]["house"]["forecast"]["total_energy_entity_id"]
        config.get("data_and_learning", {}).get("solar_bias", {}).pop(
            "total_energy_entity_id", None
        )
        config["energy_nodes"]["grid"]["max_allowed_export_power"] = 9900

        report = validate_config_document(config)

        self.assertEqual(report.errors, [])
        self.assertEqual(report.warnings, [])

    def _export_cap_errors(self, *, vendor: bool, **grid) -> list[tuple[str, str]]:
        config = _valid_config()
        if vendor:
            config["energy_nodes"]["inverter"]["profile"] = {
                "id": "solax_inverter",
                "entry_id": "solax-entry",
            }
        config["energy_nodes"]["grid"].update(grid)
        return [
            (issue.path, issue.code)
            for issue in validate_config_document(config).errors
            if issue.path == "energy_nodes.grid.max_allowed_export_power"
        ]

    def test_export_cap_is_required_with_the_solax_profile(self) -> None:
        self.assertEqual(
            self._export_cap_errors(vendor=True),
            [("energy_nodes.grid.max_allowed_export_power", "required")],
        )

    def test_export_cap_must_not_be_negative(self) -> None:
        self.assertEqual(
            self._export_cap_errors(vendor=True, max_allowed_export_power=-1),
            [("energy_nodes.grid.max_allowed_export_power", "invalid_non_negative_number")],
        )

    def test_export_cap_of_zero_is_a_no_export_contract(self) -> None:
        self.assertEqual(
            self._export_cap_errors(vendor=True, max_allowed_export_power=0), []
        )

    def test_export_cap_is_optional_without_a_profile(self) -> None:
        self.assertEqual(self._export_cap_errors(vendor=False), [])

    def test_unknown_controllable_kind_is_warning_only(self) -> None:
        config = _valid_config()
        config["devices"]["consumers"] = [{"kind": "heat_pump"}]

        report = validate_config_document(config)

        self.assertTrue(report.valid)
        self.assertEqual(report.errors, [])
        self.assertEqual(len(report.warnings), 1)
        self.assertEqual(report.warnings[0].code, "unsupported_kind")

    def test_reserved_inverter_id_is_rejected_for_other_kinds(self) -> None:
        config = _valid_config()
        appliance = _generic_appliance()
        appliance["id"] = "inverter"
        config["devices"]["consumers"].append(appliance)

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(issue.code == "reserved_controllable_id" for issue in report.errors)
        )

    def test_duplicate_ids_across_kinds_are_rejected(self) -> None:
        config = _valid_config()
        climate = _climate_appliance()
        generic = _generic_appliance()
        generic["id"] = climate["id"]
        config["devices"]["consumers"].extend([climate, generic])

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.code == "duplicate_controllable_id"
                for issue in report.errors
            )
        )

    def test_appliance_runtime_optimizer_passes_for_configured_generic_appliance(self) -> None:
        config = _valid_config()
        config["devices"]["consumers"].append(_generic_appliance())
        config["automation"] = {
            "enabled": True,
            "appliance_optimizers": [
                {
                    "id": "run-dishwasher-on-surplus",
                    "kind": "appliance_runtime",
                    "target": {"controllables": [{"controllable_id": "dishwasher"}]},
                    "conditions": [{"min_soc_pct": 80}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertTrue(report.valid)
        self.assertEqual(report.errors, [])

    def test_schedulable_devices_need_no_name_override(self) -> None:
        for device in [_generic_appliance(), _climate_appliance()]:
            with self.subTest(kind=device["kind"]):
                del device["name"]
                config = _valid_config()
                config["devices"]["consumers"].append(device)
                report = validate_config_document(config)
                self.assertTrue(report.valid, report.errors)

    def test_appliance_runtime_optimizer_rejects_unknown_appliance_id(self) -> None:
        config = _valid_config()
        config["automation"] = {
            "enabled": True,
            "appliance_optimizers": [
                {
                    "id": "run-unknown-on-surplus",
                    "kind": "appliance_runtime",
                    "params": {"window": {"start": "08:00", "end": "18:00"}},
                    "target": {"controllables": [{"controllable_id": "missing-appliance"}]},
                    "conditions": [{}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "automation.appliance_optimizers[0].target.controllables[0].controllable_id"
                for issue in report.errors
            )
        )

    def test_appliance_runtime_optimizer_rejects_climate_mode_for_generic_appliance(
        self,
    ) -> None:
        config = _valid_config()
        config["devices"]["consumers"].append(_generic_appliance())
        config["automation"] = {
            "enabled": True,
            "appliance_optimizers": [
                {
                    "id": "run-dishwasher-on-surplus",
                    "kind": "appliance_runtime",
                    "params": {"window": {"start": "08:00", "end": "18:00"}},
                    "target": {
                        "controllables": [
                            {"controllable_id": "dishwasher", "climate_mode": "heat"}
                        ]
                    },
                    "conditions": [{}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path
                == "automation.appliance_optimizers[0].target.controllables[0].climate_mode"
                for issue in report.errors
            )
        )

    def test_charge_hold_targets_the_inverter_without_saying_so(self) -> None:
        """An existing config omits ``target`` entirely and must keep working.

        The three inverter kinds gained ``controllable_id`` with the reserved
        id as its default, so a document written before the field existed keeps
        meaning exactly what it meant.
        """
        config = _valid_config()
        config["automation"] = {
            "enabled": True,
            "system_optimizers": [
                {
                    "id": "hold",
                    "kind": "charge_hold",
                    "params": {
                        "window": {"start": "06:00", "end": "14:00"},
                        "battery_first": {"target_soc": 100, "margin_pct": 20},
                    },
                    "conditions": [{"run_when": ["surplus"]}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertTrue(report.valid, msg=report.to_dict())

    def test_charge_hold_min_soc_must_be_a_soc(self) -> None:
        for min_soc in (-1, 101):
            with self.subTest(min_soc=min_soc):
                config = _valid_config()
                config["automation"] = {
                    "enabled": True,
                    "system_optimizers": [
                        {
                            "id": "hold",
                            "kind": "charge_hold",
                            "params": {
                                "window": {"start": "06:00", "end": "14:00"},
                                "battery_first": {
                                    "target_soc": 100,
                                    "min_soc": min_soc,
                                    "margin_pct": 20,
                                },
                            },
                            "conditions": [{"run_when": ["surplus"]}],
                        }
                    ],
                }

                report = validate_config_document(config)

                self.assertFalse(report.valid)
                self.assertIn(
                    "automation.system_optimizers[0].params.battery_first.min_soc",
                    [issue.path for issue in report.errors],
                )

    def test_an_optimizer_aimed_at_a_kind_it_cannot_drive_is_rejected(self) -> None:
        """A ``charge_hold`` on a boiler used to be accepted and do nothing.

        The pairing is incoherent — the inverter's actions and an appliance's
        are different vocabularies — and nothing said so, because the kind
        implied its own target.
        """
        config = _valid_config()
        config["devices"]["consumers"].append(_generic_appliance())
        config["automation"] = {
            "enabled": True,
            "system_optimizers": [
                {
                    "id": "hold",
                    "kind": "charge_hold",
                    "target": {"controllable_id": "dishwasher"},
                    "params": {
                        "window": {"start": "06:00", "end": "14:00"},
                        "battery_first": {"target_soc": 100, "margin_pct": 20},
                    },
                    "conditions": [{"run_when": ["surplus"]}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        incompatible = [
            issue for issue in report.errors if issue.code == "incompatible_target"
        ]
        self.assertEqual(len(incompatible), 1)
        self.assertEqual(
            incompatible[0].path, "automation.system_optimizers[0].target.controllable_id"
        )
        # The kind that cannot be driven is named, not just the id.
        self.assertIn("'generic'", incompatible[0].message)
        self.assertIn("inverter", incompatible[0].message)

    def test_an_appliance_runtime_aimed_at_an_ev_charger_is_rejected(self) -> None:
        """``ev_charger`` declares no optimizer kind, so nothing may target it.

        This used to fail only when the optimizer was *built* — the registry
        authors an action for generic and climate appliances and rejects
        everything else — which meant the config editor accepted it happily.
        Making chargers automatable is a feature; this only moves the existing
        refusal to where the user typed the id.
        """
        config = _valid_config()
        config["automation"] = {
            "enabled": True,
            "appliance_optimizers": [
                {
                    "id": "charge-the-car",
                    "kind": "appliance_runtime",
                    "target": {"controllables": [{"controllable_id": "garage-ev"}]},
                    "params": {"window": {"start": "08:00", "end": "18:00"}},
                    "conditions": [{}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        incompatible = [
            issue for issue in report.errors if issue.code == "incompatible_target"
        ]
        self.assertEqual(len(incompatible), 1)
        self.assertIn("'ev_charger'", incompatible[0].message)
        # And says what it *can* drive, so the fix is in the message.
        self.assertIn("climate, generic", incompatible[0].message)

    def test_an_optimizer_naming_no_configured_controllable_is_rejected_once(
        self,
    ) -> None:
        config = _valid_config()
        config["automation"] = {
            "enabled": True,
            "appliance_optimizers": [
                {
                    "id": "ghost",
                    "kind": "appliance_runtime",
                    "target": {"controllables": [{"controllable_id": "nobody"}]},
                    "params": {"window": {"start": "08:00", "end": "18:00"}},
                    "conditions": [{}],
                }
            ],
        }

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        # One finding: the builder would say the same thing in the appliance
        # registry's words, and two errors for one typo is noise.
        self.assertEqual(len(report.errors), 1)
        self.assertEqual(report.errors[0].code, "unknown_controllable")

    # --- battery_hold_while_ev_charging -----------------------------------

    def _ev_hold_config(self, *charger_ids: str) -> dict:
        """The valid config's Custom charger, given its own power sensor, and one hold."""
        config = _valid_config()
        charger = config["devices"]["consumers"][0]
        charger["consumption"]["power_entity_id"] = "sensor.ev_power"
        self.assertNotIn("profile", charger)
        config["automation"] = {
            "enabled": True,
            "system_optimizers": [
                {
                    "id": "ev-hold",
                    "kind": "battery_hold_while_ev_charging",
                    "params": {
                        "ev_chargers": [
                            {"controllable_id": charger_id} for charger_id in charger_ids
                        ]
                    },
                    "conditions": [{"when_solar_below_w": 500}],
                }
            ],
        }
        return config

    def test_ev_hold_accepts_a_custom_charger_with_its_own_power_sensor(self) -> None:
        report = validate_config_document(self._ev_hold_config("garage-ev"))

        self.assertTrue(report.valid, report.errors)

    def test_ev_hold_rejects_chargers_it_cannot_follow(self) -> None:
        path = "automation.system_optimizers[0].params.ev_chargers"
        cases = {
            "unknown": (("nope",), "unknown_controllable", f"{path}[0].controllable_id"),
            "not a charger": (("inverter",), "not_an_ev_charger", f"{path}[0].controllable_id"),
            "duplicate": (
                ("garage-ev", "garage-ev"),
                "duplicate_controllable",
                f"{path}[1].controllable_id",
            ),
        }
        for name, (charger_ids, code, error_path) in cases.items():
            with self.subTest(name):
                report = validate_config_document(self._ev_hold_config(*charger_ids))
                self.assertEqual(
                    [(issue.code, issue.path) for issue in report.errors],
                    [(code, error_path)],
                )

    def test_ev_hold_requires_the_chargers_own_power_sensor(self) -> None:
        config = self._ev_hold_config("garage-ev")
        del config["devices"]["consumers"][0]["consumption"]["power_entity_id"]

        report = validate_config_document(config)

        self.assertEqual(
            [(issue.code, issue.path) for issue in report.errors],
            [
                (
                    "ev_charger_power_sensor_required",
                    "automation.system_optimizers[0].params.ev_chargers[0].controllable_id",
                )
            ],
        )
        self.assertIn("power sensor", report.errors[0].message)

    def test_ev_hold_solar_threshold_requires_a_live_solar_power_sensor(self) -> None:
        with_sensor = self._ev_hold_config("garage-ev")
        self.assertEqual(
            with_sensor["energy_nodes"]["solar"]["entities"]["power"], "sensor.solar_power"
        )
        self.assertTrue(validate_config_document(with_sensor).valid)

        config = self._ev_hold_config("garage-ev")
        del config["energy_nodes"]["solar"]["entities"]["power"]

        report = validate_config_document(config)

        self.assertIn(
            (
                "solar_power_entity_required",
                "automation.system_optimizers[0].conditions[0].when_solar_below_w",
            ),
            [(issue.code, issue.path) for issue in report.errors],
        )

        # Without a threshold there is nothing for the sensor to feed.
        config["automation"]["system_optimizers"][0]["conditions"] = [{}]
        self.assertNotIn(
            "solar_power_entity_required",
            [issue.code for issue in validate_config_document(config).errors],
        )

    # --- ev_solar_charging --------------------------------------------------

    def test_ev_solar_accepts_a_charger_without_a_profile(self) -> None:
        # With one: test_vendors.test_a_profiled_charger_can_charge_from_solar.
        self.assertEqual(validate_config_document(ev_solar_config()).errors, [])

    def test_ev_solar_rejects_what_it_cannot_run_on(self) -> None:
        def charger(config: dict) -> dict:
            return config["devices"]["consumers"][0]

        def optimizers(config: dict) -> list:
            return config["automation"]["appliance_optimizers"]

        path = "automation.appliance_optimizers[0]"
        cases = {
            "unknown vehicle": (
                lambda config: optimizers(config)[0]["target"].update(vehicle_id="nope"),
                "unknown_vehicle",
                f"{path}.target.vehicle_id",
            ),
            "no surplus mode": (
                lambda config: charger(config)["controls"]["use_mode"]["values"].pop("ECO"),
                "surplus_mode_required",
                f"{path}.target.controllable_id",
            ),
            "no charger power sensor": (
                lambda config: charger(config)["consumption"].pop("power_entity_id"),
                "ev_charger_power_sensor_required",
                f"{path}.target.controllable_id",
            ),
            "no solar power sensor": (
                lambda config: config["energy_nodes"]["solar"]["entities"].pop("power"),
                "solar_power_entity_required",
                path,
            ),
            "no house power sensor": (
                lambda config: config["energy_nodes"]["house"]["entities"].pop("power"),
                "house_power_entity_required",
                path,
            ),
            "no battery": (
                lambda config: config["energy_nodes"]["battery"]["entities"].pop("capacity"),
                "battery_required",
                path,
            ),
            "a second one": (
                lambda config: optimizers(config).append({**optimizers(config)[0], "id": "two"}),
                "duplicate_ev_solar_charging",
                "automation.appliance_optimizers[1]",
            ),
        }
        for name, (change, code, error_path) in cases.items():
            with self.subTest(name):
                config = ev_solar_config()
                change(config)
                report = validate_config_document(config)
                self.assertIn(
                    (code, error_path),
                    [(issue.code, issue.path) for issue in report.errors],
                )

    def test_a_disabled_second_ev_solar_optimizer_is_fine(self) -> None:
        config = ev_solar_config()
        optimizers = config["automation"]["appliance_optimizers"]
        optimizers.append({**optimizers[0], "id": "two", "enabled": False})

        self.assertTrue(validate_config_document(config).valid)

    def test_ev_charger_power_lookup_takes_only_a_measured_power_sensor(self) -> None:
        from custom_components.helman.controllables.config import (
            ev_charger_power_entity_ids,
        )

        config = {
            "devices": {
                "consumers": [
                    {
                        "id": "garage-ev",
                        "kind": "ev_charger",
                        "consumption": {"power_entity_id": "sensor.ev_power"},
                    },
                    {"id": "no-power-ev", "kind": "ev_charger", "consumption": {}},
                    {
                        "id": "sub-board",
                        "consumption": {"energy_entity_id": "sensor.board_energy"},
                        "children": [
                            # No meter of its own: its power is an estimate.
                            {
                                "id": "shared-ev",
                                "kind": "ev_charger",
                                "consumption": {"power_entity_id": "sensor.shared_power"},
                            },
                        ],
                    },
                    {
                        "id": "boiler",
                        "consumption": {"power_entity_id": "sensor.boiler_power"},
                    },
                ]
            }
        }

        self.assertEqual(
            ev_charger_power_entity_ids(config), {"garage-ev": "sensor.ev_power"}
        )

    # --- requires_appliance ---------------------------------------------

    @staticmethod
    def _pool_optimizer(optimizer_id, *appliance_ids, requires=None, enabled=True):
        group = {} if requires is None else {"requires_appliance": requires}
        return {
            "id": optimizer_id,
            "kind": "appliance_runtime",
            "enabled": enabled,
            "target": {
                "controllables": [
                    {"controllable_id": appliance_id} for appliance_id in appliance_ids
                ]
            },
            "params": {"window": {"start": "08:00", "end": "18:00"}},
            "conditions": [group],
        }

    def _pool_config(self, *optimizers) -> dict:
        """Three pool appliances, plus whichever optimizers the case needs.

        The default pair is the correct arrangement — filtration planned first,
        the heat pump depending on it — so a case that wants a fault states only
        the fault.
        """
        config = _valid_config()
        for appliance_id in ("heatpump", "filtration", "sweeper"):
            appliance = _generic_appliance()
            appliance["id"] = appliance_id
            appliance["name"] = appliance_id.title()
            appliance["consumption"]["energy_entity_id"] = f"sensor.{appliance_id}_energy"
            appliance["controls"]["switch"]["entity_id"] = f"switch.{appliance_id}"
            config["devices"]["consumers"].append(appliance)

        config["automation"] = {
            "enabled": True,
            "appliance_optimizers": list(optimizers)
            or [
                self._pool_optimizer("filter", "filtration"),
                self._pool_optimizer("heat", "heatpump", requires="filtration"),
            ],
        }
        return config

    def _findings(self, config, code):
        report = validate_config_document(config)
        return [
            issue for issue in [*report.errors, *report.warnings] if issue.code == code
        ], report

    def test_requires_appliance_and_group_arrangements_that_pass_silently(
        self,
    ) -> None:
        opt = self._pool_optimizer
        cases = {
            # The default pair: filtration planned first, the heat pump after.
            "provider planned earlier": (),
            # The mask reads the plan, not the optimizer: hand-scheduling is valid.
            "provider with no optimizer at all": (
                opt("heat", "heatpump", requires="filtration"),
            ),
            "provider planned by an earlier group's second member": (
                opt("group", "sweeper", "filtration"),
                opt("heat", "heatpump", requires="filtration"),
            ),
            "group of several members": (
                opt("group", "heatpump", "filtration", "sweeper"),
            ),
        }
        for name, optimizers in cases.items():
            with self.subTest(name):
                report = validate_config_document(self._pool_config(*optimizers))

                self.assertTrue(report.valid, msg=report.to_dict())
                self.assertEqual(report.warnings, [])

    def test_requires_appliance_and_group_faults_are_found_once(self) -> None:
        opt = self._pool_optimizer
        conditions = "automation.appliance_optimizers[{}].conditions[0].requires_appliance"
        controllables = "automation.appliance_optimizers[0].target.controllables"
        # name: (optimizers, finding code, still valid, finding path or None)
        cases = {
            # A warning, not an error: an invisible lane does not prove the
            # dependent is dead, and the config still saves.
            "provider planned later": (
                (
                    opt("heat", "heatpump", requires="filtration"),
                    opt("filter", "filtration"),
                ),
                "required_appliance_planned_later",
                True,
                conditions.format(0),
            ),
            # The path addresses the *document*, whose index 1 is the heat
            # pump. Index 0 is the disabled filtration optimizer the warning is
            # about; pointing the editor there would highlight the wrong card.
            "provider's only optimizer disabled": (
                (
                    opt("filter", "filtration", enabled=False),
                    opt("heat", "heatpump", requires="filtration"),
                ),
                "required_appliance_optimizer_disabled",
                True,
                conditions.format(1),
            ),
            "unconfigured provider": (
                (
                    opt("filter", "filtration"),
                    opt("heat", "heatpump", requires="nobody"),
                ),
                "unknown_required_appliance",
                False,
                None,
            ),
            "the inverter is not an appliance": (
                (opt("heat", "heatpump", requires="inverter"),),
                "unknown_required_appliance",
                False,
                None,
            ),
            "depends on itself": (
                (opt("heat", "heatpump", requires="heatpump"),),
                "self_referential_required_appliance",
                False,
                None,
            ),
            # Every member's lane is stripped every run, not just the first's.
            "group depends on its own member": (
                (opt("group", "heatpump", "sweeper", requires="sweeper"),),
                "self_referential_required_appliance",
                False,
                None,
            ),
            "provider planned by a later group's second member": (
                (
                    opt("heat", "heatpump", requires="filtration"),
                    opt("group", "sweeper", "filtration"),
                ),
                "required_appliance_planned_later",
                True,
                None,
            ),
            "provider in a disabled group's second member": (
                (
                    opt("group", "sweeper", "filtration", enabled=False),
                    opt("heat", "heatpump", requires="filtration"),
                ),
                "required_appliance_optimizer_disabled",
                True,
                None,
            ),
            "empty group": ((opt("group"),), "required", False, controllables),
            "member duplicated, at its second occurrence": (
                (opt("group", "heatpump", "filtration", "heatpump"),),
                "duplicate_controllable",
                False,
                f"{controllables}[2].controllable_id",
            ),
            "unknown member, at its own index": (
                (opt("group", "heatpump", "nobody"),),
                "unknown_controllable",
                False,
                f"{controllables}[1].controllable_id",
            ),
        }
        for name, (optimizers, code, valid, path) in cases.items():
            with self.subTest(name):
                findings, report = self._findings(self._pool_config(*optimizers), code)

                self.assertEqual(report.valid, valid)
                self.assertEqual(len(findings), 1)
                if path is not None:
                    self.assertEqual(findings[0].path, path)

    # --- appliance groups -------------------------------------------------

    def test_climate_mode_is_checked_per_member_by_its_kind(self) -> None:
        config = self._pool_config()
        config["devices"]["consumers"].append(_climate_appliance())
        config["automation"]["appliance_optimizers"] = [
            {
                "id": "group",
                "kind": "appliance_runtime",
                "target": {
                    "controllables": [
                        {"controllable_id": "heatpump"},
                        # A generic member may not carry a mode...
                        {"controllable_id": "filtration", "climate_mode": "heat"},
                        # ...and a climate member must.
                        {"controllable_id": "living-room-hvac"},
                    ]
                },
                "params": {"window": {"start": "08:00", "end": "18:00"}},
                "conditions": [{}],
            }
        ]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertEqual(
            sorted(issue.path for issue in report.errors),
            [
                "automation.appliance_optimizers[0].target.controllables[1].climate_mode",
                "automation.appliance_optimizers[0].target.controllables[2].climate_mode",
            ],
        )

    def test_the_inverter_takes_no_id_kind_or_name(self) -> None:
        """Its location implies them: ``energy_nodes.inverter`` is the inverter."""
        config = _valid_config()
        config["energy_nodes"]["inverter"].update(
            id="inverter", kind="inverter", name="Inverter"
        )

        report = validate_config_document(config)

        self.assertEqual(
            [(i.section, i.path, i.code) for i in report.errors],
            [
                ("energy_nodes", f"energy_nodes.inverter.{key}", "retired_config_key")
                for key in ("id", "kind", "name")
            ],
        )
        self.assertIn("implies", report.errors[0].message)

    def test_the_inverters_issues_count_towards_energy_nodes(self) -> None:
        config = _valid_config()
        config["energy_nodes"]["inverter"]["controls"]["mode"]["entity_id"] = (
            "sensor.bad_domain"
        )

        report = validate_config_document(config)

        self.assertEqual(
            {(i.section, i.path) for i in report.errors},
            {("energy_nodes", "energy_nodes.inverter.controls.mode.entity_id")},
        )

    def test_valid_generic_appliance_passes(self) -> None:
        config = _valid_config()
        config["devices"]["consumers"] = [_generic_appliance(strategy="history_average")]

        report = validate_config_document(config)

        self.assertTrue(report.valid)
        self.assertEqual(report.errors, [])

    def test_valid_climate_appliance_passes(self) -> None:
        config = _valid_config()
        config["devices"]["consumers"] = [_climate_appliance(strategy="history_average")]

        report = validate_config_document(config)

        self.assertTrue(report.valid)
        self.assertEqual(report.errors, [])

    def test_a_top_level_device_requires_a_meter(self) -> None:
        config = _valid_config()
        appliance = _generic_appliance(strategy="history_average")
        del appliance["consumption"]["energy_entity_id"]
        config["devices"]["consumers"] = [appliance]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertIn(
            ("devices.consumers[0].consumption.energy_entity_id", "required"),
            {(issue.path, issue.code) for issue in report.errors},
        )

    def test_the_inverter_may_not_declare_consumption(self) -> None:
        config = _valid_config()
        inverter = _inverter_controllable()
        inverter["consumption"] = {"energy_entity_id": "sensor.inverter_energy"}
        config["energy_nodes"]["inverter"] = inverter

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "energy_nodes.inverter.consumption"
                and issue.code == "consumption_not_allowed"
                for issue in report.errors
            )
        )

    def test_four_climate_children_may_share_their_parents_meter(self) -> None:
        # Four air conditioners behind one breaker meter: the house baseline
        # subtracts the meter once and history_average splits it among them.
        config = _valid_config()
        config["devices"]["consumers"] = [_ac_breaker()]

        report = validate_config_document(config)

        self.assertTrue(report.valid, report.errors)
        self.assertEqual(report.errors, [])

    def test_a_meter_named_by_two_devices_is_rejected(self) -> None:
        # The old shared form is migrated, not accepted.
        config = _valid_config()
        first = _generic_appliance(strategy="history_average")
        second = _climate_appliance(strategy="history_average")
        second["consumption"]["energy_entity_id"] = first["consumption"][
            "energy_entity_id"
        ]
        config["devices"]["consumers"] = [first, second]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertEqual(
            [issue.path for issue in report.errors if issue.code == "duplicate_meter"],
            ["devices.consumers[1].consumption.energy_entity_id"],
        )

    def test_a_device_id_that_is_a_meter_is_rejected(self) -> None:
        # Records are keyed by meter, or by id without one: the two must not
        # collide.
        config = _valid_config()
        first = _generic_appliance()
        second = _climate_appliance()
        second["id"] = first["consumption"]["energy_entity_id"]
        config["devices"]["consumers"] = [first, second]

        report = validate_config_document(config)

        self.assertIn(
            ("devices.consumers[0].consumption.energy_entity_id", "meter_is_device_id"),
            [(issue.path, issue.code) for issue in report.errors],
        )

    def test_the_meter_must_be_a_sensor(self) -> None:
        config = _valid_config()
        appliance = _generic_appliance()
        appliance["consumption"]["energy_entity_id"] = "switch.not_a_meter"
        config["devices"]["consumers"] = [appliance]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "devices.consumers[0].consumption.energy_entity_id"
                for issue in report.errors
            )
        )

    def test_a_top_level_projection_is_reported_by_its_new_path(self) -> None:
        # Migration runs on load; a hand-edited save is told where the key went
        # rather than having it silently ignored.
        config = _valid_config()
        appliance = _generic_appliance()
        appliance["projection"] = {"strategy": "fixed", "hourly_energy_kwh": 1.2}
        config["devices"]["consumers"] = [appliance]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "devices.consumers[0].projection"
                and issue.code == "retired_config_key"
                and "consumption.projection" in issue.message
                for issue in report.errors
            )
        )

    def test_consumption_deferrable_is_rejected_as_unknown(self) -> None:
        config = _valid_config()
        appliance = _generic_appliance(strategy="history_average")
        appliance["consumption"]["deferrable"] = False
        config["devices"]["consumers"] = [appliance]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertIn(
            ("devices.consumers[0].consumption.deferrable", "unknown_key"),
            {(issue.path, issue.code) for issue in report.errors},
        )

    def test_the_retired_deferrable_consumers_key_is_reported(self) -> None:
        config = _valid_config()
        config["energy_nodes"]["house"]["forecast"]["deferrable_consumers"] = [
            {"energy_entity_id": "sensor.washer_energy", "label": "Washer"}
        ]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "energy_nodes.house.forecast.deferrable_consumers"
                and issue.code == "retired_config_key"
                for issue in report.errors
            )
        )
        # The guidance names the rule that replaced it, not the rejected key.
        message = next(
            issue.message
            for issue in report.errors
            if issue.path == "energy_nodes.house.forecast.deferrable_consumers"
        )
        self.assertIn("schedulable", message)
        self.assertNotIn("consumption.deferrable", message)

    def test_the_window_relation_is_not_judged_when_one_side_is_absent(self) -> None:
        # A blank field takes the const.py default, and pairing a typed value
        # against a default the user never sees would be a confusing error.
        config = _valid_config()
        config["data_and_learning"]["house_consumption"]["min_history_days"] = 30
        config["data_and_learning"]["house_consumption"].pop("training_window_days", None)

        report = validate_config_document(config)

        self.assertFalse(
            any(issue.code == "invalid_relation" for issue in report.errors)
        )

    def test_climate_requires_climate_domain(self) -> None:
        config = _valid_config()
        appliance = _climate_appliance()
        appliance["controls"]["climate"]["entity_id"] = "switch.not_a_climate"
        config["devices"]["consumers"] = [appliance]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "devices.consumers[0].controls.climate.entity_id"
                and "controls.climate.entity_id" in issue.message
                for issue in report.errors
            )
        )

    def test_blank_appliance_icon_is_error(self) -> None:
        config = _valid_config()
        appliance = _generic_appliance()
        appliance["icon"] = "   "
        config["devices"]["consumers"] = [appliance]

        report = validate_config_document(config)

        self.assertFalse(report.valid)
        self.assertTrue(
            any(
                issue.path == "devices.consumers[0].icon"
                and ".icon must be a non-empty string" in issue.message
                for issue in report.errors
            )
        )

    def test_invalid_groupings_are_reported(self) -> None:
        config = _valid_config()
        config["devices"]["groupings"] = [
            {"id": "rooms", "name": "Rooms", "groups": [
                {"id": "a", "name": "A", "short_name": "A"},
                {"id": "a", "name": "", "short_name": 1},
            ]},
            {"id": "rooms", "name": "Again", "groups": []},
            {"id": "", "groups": "x"},
            "oops",
        ]
        config["devices"]["consumers"][0]["groups"] = {"rooms": "a"}

        report = validate_config_document(config)

        self.assertEqual(
            _paths_and_codes(report),
            [
                ("devices.groupings[0].groups[1].name", "required"),
                ("devices.groupings[0].groups[1].short_name", "required"),
                ("devices.groupings[0].groups[1].id", "duplicate_group_id"),
                ("devices.groupings[1].id", "duplicate_grouping_id"),
                ("devices.groupings[2].groups", "invalid_type"),
                ("devices.groupings[2].name", "required"),
                ("devices.groupings[2].id", "required"),
                ("devices.groupings[3]", "invalid_type"),
            ],
        )

    def test_groupings_must_be_a_list(self) -> None:
        config = _valid_config()
        config["devices"]["groupings"] = {"rooms": {}}
        del config["devices"]["consumers"][0]["groups"]

        report = validate_config_document(config)

        self.assertEqual(
            _paths_and_codes(report), [("devices.groupings", "invalid_type")]
        )

    def test_a_device_names_only_known_groupings_and_groups(self) -> None:
        breaker = _ac_breaker()
        breaker["groups"] = {"rooms": "cellar", "floors": "garage"}
        breaker["children"][0]["groups"] = {"rooms": "garage"}
        breaker["children"][1]["groups"] = ["garage"]
        config = _valid_config()
        config["devices"]["consumers"].append(breaker)

        report = validate_config_document(config)

        self.assertEqual(
            _paths_and_codes(report),
            [
                ("devices.consumers[1].groups.rooms", "unknown_group"),
                ("devices.consumers[1].groups.floors", "unknown_grouping"),
                ("devices.consumers[1].children[1].groups", "invalid_type"),
            ],
        )

    def test_an_unsupported_kind_still_names_only_known_groups(self) -> None:
        config = _valid_config()
        config["devices"]["consumers"].append(
            {"kind": "heat_pump", "groups": {"floors": "garage"}}
        )

        report = validate_config_document(config)

        self.assertEqual(
            _paths_and_codes(report),
            [("devices.consumers[1].groups.floors", "unknown_grouping")],
        )

    def test_a_consumer_may_name_its_phase_or_none(self) -> None:
        breaker = _ac_breaker()
        breaker["phase"] = "3ph"
        breaker["children"][0]["phase"] = "L2"
        config = _valid_config()
        config["devices"]["consumers"][0]["phase"] = "L1"
        config["devices"]["consumers"].append(breaker)

        report = validate_config_document(config)

        # The other children name none: unassigned is always allowed.
        self.assertEqual(_paths_and_codes(report), [])

    def test_a_phase_must_be_one_of_the_known_wirings(self) -> None:
        breaker = _ac_breaker()
        breaker["phase"] = "L4"
        breaker["children"][1]["phase"] = 1
        config = _valid_config()
        config["devices"]["consumers"][0]["phase"] = "l1"
        config["devices"]["consumers"].append(breaker)

        report = validate_config_document(config)

        self.assertEqual(
            _paths_and_codes(report),
            [
                ("devices.consumers[0].phase", "invalid_phase"),
                ("devices.consumers[1].phase", "invalid_phase"),
                ("devices.consumers[1].children[1].phase", "invalid_phase"),
            ],
        )

    def test_a_device_under_another_takes_no_breaker_settings(self) -> None:
        breaker = _ac_breaker()
        breaker["children"][0] |= {
            "distribution_box": "utility", "breaker": False, "room_circuit": [],
        }
        config = _valid_config()
        config["devices"]["distribution_boxes"] = [{"id": "utility"}]
        config["devices"]["consumers"].append(breaker)

        self.assertEqual(
            _paths_and_codes(validate_config_document(config)),
            [
                (f"devices.consumers[1].children[0].{key}", f"{key}_not_allowed")
                for key in ("distribution_box", "breaker", "room_circuit")
            ],
        )

    def test_a_stored_vendor_key_is_refused_by_name(self) -> None:
        """``vendor`` was renamed to ``profile`` in v29; save refuses it."""
        config = _valid_config()
        vendor = {"profile": "solax_inverter", "entry_id": "solax-entry"}
        config["energy_nodes"]["inverter"]["vendor"] = vendor
        config["devices"]["consumers"][0]["vendor"] = vendor

        report = validate_config_document(config)

        self.assertEqual(
            sorted(
                issue.path
                for issue in report.errors
                if issue.code == "relocated_config_key"
            ),
            ["devices.consumers[0].vendor", "energy_nodes.inverter.vendor"],
        )

    def test_relocated_history_keys_are_refused_with_their_new_path(self) -> None:
        for old_path, new_path in (
            ("history_buckets", "data_and_learning.recent_power_history.samples"),
            (
                "history_bucket_duration",
                "data_and_learning.recent_power_history.sampling_interval_seconds",
            ),
            (
                "visualization.history_buckets",
                "data_and_learning.recent_power_history.samples",
            ),
            (
                "visualization.history_bucket_duration",
                "data_and_learning.recent_power_history.sampling_interval_seconds",
            ),
        ):
            with self.subTest(old_path=old_path):
                config = _valid_config()
                *parents, key = old_path.split(".")
                container = config
                for part in parents:
                    container = container.setdefault(part, {})
                container[key] = 60

                report = validate_config_document(config)

                issue = next(i for i in report.errors if i.path == old_path)
                self.assertEqual(issue.code, "relocated_config_key")
                self.assertIn(new_path, issue.message)

    def test_display_flags_are_retired_to_the_lovelace_card(self) -> None:
        for path in (
            "show_empty_groups",
            "show_others_group",
            "visualization.show_empty_groups",
            "visualization.show_others_group",
        ):
            with self.subTest(path=path):
                config = _valid_config()
                *parents, key = path.split(".")
                container = config
                for part in parents:
                    container = container.setdefault(part, {})
                container[key] = True

                report = validate_config_document(config)

                issue = next(i for i in report.errors if i.path == path)
                self.assertEqual(issue.code, "retired_config_key")
                self.assertIn("Lovelace card", issue.message)

    def test_training_is_refused_with_its_new_name(self) -> None:
        config = _valid_config()
        config["training"] = config.pop("data_and_learning")

        report = validate_config_document(config)

        self.assertEqual(
            [(issue.path, issue.code) for issue in report.errors],
            [("training", "relocated_config_key")],
        )
        self.assertIn("data_and_learning", report.errors[0].message)

    def test_recent_power_history_takes_positive_integers(self) -> None:
        for key in ("sampling_interval_seconds", "samples"):
            for bogus in (0, -1, 1.5, True, "5"):
                with self.subTest(key=key, value=bogus):
                    config = _valid_config()
                    config["data_and_learning"]["recent_power_history"] = {key: bogus}

                    report = validate_config_document(config)

                    self.assertIn(
                        f"data_and_learning.recent_power_history.{key}",
                        [issue.path for issue in report.errors],
                    )

    def test_recent_power_history_warns_about_unknown_keys(self) -> None:
        config = _valid_config()
        config["data_and_learning"]["recent_power_history"] = {"buckets": 60}

        report = validate_config_document(config)

        self.assertTrue(report.valid)
        self.assertIn(
            ("data_and_learning.recent_power_history.buckets", "unknown_key"),
            [(issue.path, issue.code) for issue in report.warnings],
        )

    def test_relocated_device_settings_are_refused_by_name(self) -> None:
        for old_path, new_path in (
            ("power_sensor_name_cleaner_regex", "devices.name_cleaner_regex"),
            (
                "visualization.power_sensor_name_cleaner_regex",
                "devices.name_cleaner_regex",
            ),
            ("device_label_text", "devices.groupings"),
            ("visualization.device_label_text", "devices.groupings"),
        ):
            with self.subTest(old_path=old_path):
                config = _valid_config()
                *parents, key = old_path.split(".")
                container = config
                for part in parents:
                    container = container.setdefault(part, {})
                container[key] = "x"

                report = validate_config_document(config)

                issues = [
                    issue
                    for issue in report.errors
                    if issue.code == "relocated_config_key"
                ]
                # A key under a renamed or retired top-level key is refused
                # twice: once for that key, once for its own new home.
                renamed = (
                    parents[:1]
                    if parents[:1] in (["power_devices"], ["visualization"])
                    else []
                )
                self.assertEqual([issue.path for issue in issues], [*renamed, old_path])
                self.assertIn(new_path, issues[-1].message)

    def test_power_devices_is_refused_with_its_new_name(self) -> None:
        config = _valid_config()
        config["power_devices"] = config.pop("energy_nodes")

        report = validate_config_document(config)

        self.assertEqual(
            [
                (issue.section, issue.path, issue.code, issue.message)
                for issue in report.errors
            ],
            [
                (
                    "energy_nodes",
                    "power_devices",
                    "relocated_config_key",
                    "'power_devices' was renamed to 'energy_nodes'",
                )
            ],
        )

    def test_the_unmeasured_power_title_is_retired(self) -> None:
        config = _valid_config()
        config["energy_nodes"]["house"]["unmeasured_power_title"] = "Unmeasured"

        report = validate_config_document(config)

        self.assertEqual(
            [
                (issue.path, issue.code, issue.message)
                for issue in report.errors
            ],
            [
                (
                    "energy_nodes.house.unmeasured_power_title",
                    "retired_config_key",
                    "the Unmeasured rows use a fixed label; remove this key",
                )
            ],
        )

    def test_the_card_texts_are_retired(self) -> None:
        paths = [
            "sources_title",
            "consumers_title",
            "groups_title",
            "others_group_label",
        ] + [
            f"energy_nodes.{node}.{key}"
            for node in ("house", "solar", "battery", "grid")
            for key in ("source_name", "consumption_name")
        ]
        for path in paths:
            with self.subTest(path=path):
                config = _valid_config()
                *parents, key = path.split(".")
                container = config
                for part in parents:
                    container = container[part]
                container[key] = "x"

                report = validate_config_document(config)

                self.assertEqual(
                    [
                        (issue.path, issue.code, issue.message)
                        for issue in report.errors
                    ],
                    [
                        (
                            path,
                            "retired_config_key",
                            "the card localizes this text; remove this key",
                        )
                    ],
                )

    def test_devices_as_a_list_is_refused_with_the_new_shape(self) -> None:
        config = _valid_config()
        config["devices"] = config["devices"]["consumers"]

        report = validate_config_document(config)

        self.assertEqual(
            [(issue.path, issue.code, issue.message) for issue in report.errors],
            [
                (
                    "devices",
                    "relocated_config_key",
                    "devices is now an object; put the devices under "
                    "devices.consumers and the inverter under energy_nodes.inverter",
                )
            ],
        )

    def test_a_leftover_items_list_is_refused_by_name(self) -> None:
        config = _valid_config()
        config["devices"]["items"] = []

        report = validate_config_document(config)

        self.assertEqual(
            [(issue.path, issue.code, issue.message) for issue in report.errors],
            [
                (
                    "devices.items",
                    "relocated_config_key",
                    "devices.items split into devices.consumers and "
                    "energy_nodes.inverter",
                )
            ],
        )


def _paths_and_codes(report) -> list[tuple[str, str]]:
    return [(issue.path, issue.code) for issue in report.errors]


def _set_path(config: dict, path: str, value) -> None:
    """Set a dotted ``path`` (list items by index) in ``config``, creating dicts."""
    *parents, key = path.split(".")
    container = config
    for part in parents:
        container = (
            container[int(part)]
            if isinstance(container, list)
            else container.setdefault(part, {})
        )
    container[int(key) if isinstance(container, list) else key] = value


class DeviceTreeValidationTests(unittest.TestCase):
    """The rules that relate devices to one another in the ``devices`` tree."""

    def _codes(self, *devices, automation=None):
        config = _valid_config()
        config["devices"]["consumers"] = list(devices)
        if automation is not None:
            config["automation"] = automation
        report = validate_config_document(config)
        return {(issue.path, issue.code) for issue in report.errors}, report

    def test_a_device_without_a_kind_is_a_passive_generic(self) -> None:
        errors, report = self._codes(
            {"id": "fridge", "consumption": {"energy_entity_id": "sensor.fridge_energy"}}
        )

        self.assertEqual(errors, set())
        self.assertEqual(report.warnings, [])

    def test_a_passive_device_needs_no_controls_or_projection(self) -> None:
        errors, _ = self._codes(
            {
                "id": "boiler",
                "kind": "generic",
                "schedulable": False,
                "consumption": {"energy_entity_id": "sensor.boiler_energy"},
            }
        )

        self.assertEqual(errors, set())

    def test_schedulable_requires_the_kinds_controls(self) -> None:
        appliance = _generic_appliance()
        del appliance["controls"]

        errors, _ = self._codes(appliance)

        self.assertIn(("devices.consumers[0].controls", "invalid_appliance"), errors)

    def test_an_invalid_generic_appliance_is_reported_at_the_field(self) -> None:
        appliance = _generic_appliance()
        del appliance["consumption"]["projection"]["hourly_energy_kwh"]

        errors, _ = self._codes(appliance)

        self.assertIn(
            (
                "devices.consumers[0].consumption.projection.hourly_energy_kwh",
                "invalid_appliance",
            ),
            errors,
        )

    def test_an_invalid_climate_appliance_is_reported_at_the_field(self) -> None:
        appliance = _climate_appliance()
        del appliance["controls"]["climate"]

        errors, _ = self._codes(appliance)

        self.assertIn(
            ("devices.consumers[0].controls.climate", "invalid_appliance"), errors
        )

    def test_an_invalid_ev_charger_is_reported_at_the_field(self) -> None:
        charger = _valid_config()["devices"]["consumers"][0]
        charger["controls"]["use_mode"]["values"] = {}

        errors, _ = self._codes(charger)

        self.assertIn(
            ("devices.consumers[0].controls.use_mode.values", "invalid_appliance"),
            errors,
        )

    def test_a_blank_use_mode_id_is_reported_at_the_values(self) -> None:
        charger = _valid_config()["devices"]["consumers"][0]
        values = charger["controls"]["use_mode"]["values"]
        values[" "] = next(iter(values.values()))

        errors, _ = self._codes(charger)

        self.assertIn(
            ("devices.consumers[0].controls.use_mode.values", "invalid_appliance"),
            errors,
        )

    def test_ids_are_unique_across_the_whole_tree(self) -> None:
        breaker = _ac_breaker()
        breaker["children"][0]["id"] = "garage-ev"

        errors, _ = self._codes(_valid_config()["devices"]["consumers"][0], breaker)

        self.assertIn(
            ("devices.consumers[1].children[0].id", "duplicate_controllable_id"), errors
        )

    def test_the_inverter_is_refused_among_the_consumers(self) -> None:
        inverter = {"kind": "inverter", "id": "fv", **_inverter_controllable()}
        breaker = _ac_breaker()
        breaker["children"].append(inverter)

        errors, _ = self._codes(inverter, breaker)

        self.assertIn(("devices.consumers[0]", "inverter_not_a_consumer"), errors)
        self.assertIn(("devices.consumers[1].children[4]", "inverter_not_a_consumer"), errors)

    def test_a_stored_system_list_is_refused_by_name(self) -> None:
        config = _valid_config()
        config["devices"]["system"] = [{"kind": "inverter", **_inverter_controllable()}]

        report = validate_config_document(config)

        self.assertEqual(
            [(issue.path, issue.code, issue.message) for issue in report.errors],
            [
                (
                    "devices.system",
                    "relocated_config_key",
                    "the inverter moved from devices.system to energy_nodes.inverter",
                )
            ],
        )

    def test_a_child_may_not_repeat_another_devices_meter(self) -> None:
        breaker = _ac_breaker()
        breaker["children"][0]["consumption"]["energy_entity_id"] = (
            "sensor.jistic_klimatizace_energy"
        )

        errors, _ = self._codes(breaker)

        self.assertIn(
            ("devices.consumers[0].children[0].consumption.energy_entity_id", "duplicate_meter"),
            errors,
        )

    def test_a_device_under_a_meterless_parent_is_rejected(self) -> None:
        breaker = _ac_breaker()
        breaker["children"][0]["schedulable"] = False
        breaker["children"][0]["children"] = [
            {"id": "lamp", "consumption": {"energy_entity_id": "sensor.lamp_energy"}}
        ]
        for child in breaker["children"][1:]:
            child["schedulable"] = False

        errors, _ = self._codes(breaker)

        self.assertIn(
            ("devices.consumers[0].children[0].children", "children_without_meter"), errors
        )

    def test_a_schedulable_device_with_children_is_rejected(self) -> None:
        breaker = _ac_breaker()
        breaker["schedulable"] = True
        breaker["kind"] = "generic"
        breaker["name"] = "Breaker"
        breaker["controls"] = {"switch": {"entity_id": "switch.breaker"}}
        breaker["consumption"]["projection"] = {
            "strategy": "fixed",
            "hourly_energy_kwh": 1.0,
        }

        errors, _ = self._codes(breaker)

        self.assertIn(("devices.consumers[0].children", "schedulable_with_children"), errors)

    def test_the_inverter_cannot_have_children_or_a_schedulable_flag(self) -> None:
        config = _valid_config()
        inverter = _inverter_controllable()
        inverter["children"] = [
            {
                "id": "x",
                "kind": "generic",
                "name": "X",
                "schedulable": True,
                "controls": {"switch": {"entity_id": "switch.x"}},
                "consumption": {
                    "projection": {"strategy": "fixed", "hourly_energy_kwh": 1.0}
                },
            }
        ]
        inverter["schedulable"] = True
        config["energy_nodes"]["inverter"] = inverter

        report = validate_config_document(config)

        self.assertLessEqual(
            {
                ("energy_nodes.inverter.children", "children_not_allowed"),
                ("energy_nodes.inverter.schedulable", "schedulable_not_allowed"),
            },
            {(issue.path, issue.code) for issue in report.errors},
        )

    def test_meterless_ids_that_name_one_share_sensor_are_rejected(self) -> None:
        # A preserved future kind is skipped by the rest of validation, but
        # still gets a share sensor at runtime.
        for first_child in ({"id": "ac-room"}, {"id": "ac-room", "kind": "future_kind"}):
            with self.subTest(first_child=first_child):
                breaker = _ac_breaker()
                breaker["children"][0].update(first_child)
                breaker["children"][1]["id"] = "ac_room"

                errors, _ = self._codes(breaker)

                self.assertIn(
                    ("devices.consumers[0].children[1].id", "share_sensor_collision"), errors
                )

    def test_a_meterless_child_needs_a_running_signal(self) -> None:
        breaker = _ac_breaker()
        breaker["children"].append({"id": "mystery", "schedulable": True})
        for child in breaker["children"]:
            child["schedulable"] = False

        errors, _ = self._codes(breaker)

        self.assertIn(
            ("devices.consumers[0].children[4].controls", "running_signal_required"), errors
        )

    def test_an_unsupported_meterless_child_can_lack_a_running_signal(self) -> None:
        breaker = _ac_breaker()
        breaker["children"].append({"kind": "future_kind", "id": "silent", "schedulable": True})

        errors, report = self._codes(breaker)

        self.assertEqual(errors, set())
        self.assertTrue(report.valid)
        self.assertIn("unsupported_kind", [warning.code for warning in report.warnings])

    def test_a_switch_or_cover_control_is_its_running_signal(self) -> None:
        for child, signal in (
            ({"id": "hall", "controls": {"switch": {"entity_id": "light.hall"}}}, ("light.hall", "switch")),
            ({"id": "fan", "controls": {"switch": {"entity_id": "fan.ventilation"}}}, ("fan.ventilation", "switch")),
            ({"id": "awning", "controls": {"cover": {"entity_id": "cover.awning"}}}, ("cover.awning", "cover")),
        ):
            with self.subTest(child=child["id"]):
                breaker = _ac_breaker()
                breaker["children"].append(child)
                for sibling in breaker["children"]:
                    sibling["schedulable"] = False

                errors, _ = self._codes(breaker)

                self.assertNotIn(
                    ("devices.consumers[0].children[4].controls", "running_signal_required"),
                    errors,
                )
                self.assertEqual(running_signal(breaker["children"][4]), signal)

    def test_an_ev_chargers_charge_switch_is_its_running_signal(self) -> None:
        # The editor offers an EV charger as a meterless child and asks for its
        # charge switch; that switch is what tells when it draws from the meter.
        breaker = _ac_breaker()
        breaker["children"].append(
            {
                "id": "garage-ev",
                "kind": "ev_charger",
                "controls": {"charge": {"entity_id": "switch.ev_charge"}},
            }
        )
        for child in breaker["children"]:
            child["schedulable"] = False

        errors, _ = self._codes(breaker)

        self.assertNotIn(
            ("devices.consumers[0].children[4].controls", "running_signal_required"), errors
        )
        self.assertEqual(
            running_signal(breaker["children"][4]), ("switch.ev_charge", "switch")
        )
        # Only an EV charger's charge control counts; on another kind it is not
        # a control the device's reader knows.
        generic = {"id": "x", "controls": {"charge": {"entity_id": "switch.x"}}}
        self.assertIsNone(running_signal(generic))

    def test_a_devices_bad_controls_are_rejected_at_the_field(self) -> None:
        cases = (
            (
                {
                    "id": "gate",
                    "schedulable": True,
                    "controls": {"cover": {"entity_id": "cover.gate"}},
                },
                ("devices.consumers[0].schedulable", "cover_not_schedulable"),
            ),
            (
                {
                    "id": "conflict",
                    "schedulable": False,
                    "controls": {
                        "switch": {"entity_id": "switch.light"},
                        "cover": {"entity_id": "cover.gate"},
                    },
                },
                ("devices.consumers[0].controls", "conflicting_controls"),
            ),
            (
                {
                    "id": "bad_switch",
                    "schedulable": False,
                    "controls": {"switch": {"entity_id": "cover.gate"}},
                },
                ("devices.consumers[0].controls.switch.entity_id", "invalid_domain"),
            ),
            (
                {
                    "id": "bad_cover",
                    "schedulable": False,
                    "controls": {"cover": {"entity_id": "switch.gate"}},
                },
                ("devices.consumers[0].controls.cover.entity_id", "invalid_domain"),
            ),
            *(
                (
                    {
                        "id": f"bad_{key}",
                        "schedulable": False,
                        "controls": {key: {"entity_id": f"{key}."}},
                    },
                    (f"devices.consumers[0].controls.{key}.entity_id", "invalid_entity_id"),
                )
                for key in ("cover", "switch")
            ),
        )
        for device, expected in cases:
            with self.subTest(device=device["id"], expected=expected):
                errors, _ = self._codes(device)

                self.assertIn(expected, errors)

    def test_passive_generic_cover_device_is_valid(self) -> None:
        device = {
            "id": "valid_cover",
            "schedulable": False,
            "controls": {"cover": {"entity_id": "cover.gate"}},
            "consumption": {"energy_entity_id": "sensor.gate_energy"},
        }
        errors, warnings = self._codes(device)
        self.assertEqual(errors, set())

    def test_mixed_schedulable_and_passive_meterless_siblings_are_valid(
        self,
    ) -> None:
        breaker = _ac_breaker()
        breaker["children"][0]["schedulable"] = False

        errors, _ = self._codes(breaker)

        self.assertEqual(errors, set())

    def test_mixed_meterless_siblings_save_and_reload(self) -> None:
        import asyncio

        config = _valid_config()
        config["config_version"] = CONFIG_DOCUMENT_VERSION
        breaker = _ac_breaker()
        breaker["children"][0]["schedulable"] = False
        config["devices"]["consumers"] = [breaker]
        self.assertTrue(validate_config_document(config).valid)

        from unittest.mock import patch

        from custom_components.helman import storage as storage_module
        from custom_components.helman.const import STORAGE_KEY

        store = DummyStore()
        # The config store is shared, so the second storage reloads what the
        # first one saved; every other store starts empty.
        with patch.object(
            storage_module.storage,
            "Store",
            lambda hass, version, key: store if key == STORAGE_KEY else DummyStore(),
        ):
            storage = HelmanStorage(object())
            asyncio.run(storage.async_save(config))

            reloaded = HelmanStorage(object())
            asyncio.run(reloaded.async_load())
        children = reloaded.config["devices"]["consumers"][0]["children"]
        self.assertFalse(children[0]["schedulable"])
        self.assertTrue(all(child["schedulable"] for child in children[1:]))
        self.assertTrue(validate_config_document(reloaded.config).valid)

    def test_a_parent_of_meterless_children_needs_a_power_sensor(self) -> None:
        breaker = _ac_breaker()
        del breaker["consumption"]["power_entity_id"]

        errors, _ = self._codes(breaker)

        self.assertIn(
            ("devices.consumers[0].consumption.power_entity_id", "power_entity_required"), errors
        )

    def test_the_childrens_tolerance_is_a_non_negative_number(self) -> None:
        path = "devices.consumers[0].consumption.children_tolerance_percent"
        for value, valid in ((0, True), (12.5, True), (-1, False), ("10", False), (True, False), (None, False)):
            with self.subTest(value=value):
                breaker = _ac_breaker()
                breaker["consumption"]["children_tolerance_percent"] = value

                errors, _ = self._codes(breaker)

                self.assertEqual(
                    (path, "invalid_non_negative_number") in errors, not valid
                )

    def test_an_energy_only_metered_sibling_of_a_meterless_child_is_rejected(
        self,
    ) -> None:
        errors, _ = self._codes(_study_breaker(plug_power=False))

        self.assertEqual(
            errors,
            {
                (
                    "devices.consumers[0].children[0].consumption.power_entity_id",
                    "power_entity_required",
                )
            },
        )

    def test_nested_meters_without_meterless_children_need_no_power(self) -> None:
        breaker = _study_breaker(plug_power=False)
        del breaker["children"][1]
        del breaker["consumption"]["power_entity_id"]

        errors, _ = self._codes(breaker)

        self.assertEqual(errors, set())

    def test_an_optimizer_target_on_a_passive_device_is_rejected(self) -> None:
        # Unsetting `schedulable` on a targeted device is refused rather than
        # silently dropping the target: a passive device with controls still
        # gets no runtime and cannot be targeted.
        appliance = _generic_appliance()
        appliance["schedulable"] = False

        errors, _ = self._codes(
            appliance,
            automation={
                "enabled": True,
                "appliance_optimizers": [
                    {
                        "id": "run-dishwasher",
                        "kind": "appliance_runtime",
                        "target": {
                            "controllables": [{"controllable_id": "dishwasher"}]
                        },
                        "conditions": [{"min_soc_pct": 80}],
                    }
                ],
            },
        )

        self.assertEqual(
            errors,
            {
                (
                    "automation.appliance_optimizers[0].target.controllables[0]"
                    ".controllable_id",
                    "target_not_schedulable",
                )
            },
        )

    def test_a_schedulable_child_may_be_targeted(self) -> None:
        errors, _ = self._codes(
            _ac_breaker(),
            automation={
                "enabled": True,
                "appliance_optimizers": [
                    {
                        "id": "heat",
                        "kind": "appliance_runtime",
                        "target": {
                            "controllables": [
                                {"controllable_id": "ac-0", "climate_mode": "heat"}
                            ]
                        },
                        "conditions": [{"min_soc_pct": 80}],
                    }
                ],
            },
        )

        self.assertEqual(errors, set())


if __name__ == "__main__":
    unittest.main()


def test_legacy_numeric_validation_codes_are_stable():
    for path, code, place in (
        (
            "data_and_learning.house_consumption.min_history_days",
            "invalid_positive_int",
            lambda config, value: config.setdefault("data_and_learning", {}).setdefault(
                "house_consumption", {}
            ).__setitem__("min_history_days", value),
        ),
        (
            "energy_nodes.battery.forecast.charge_efficiency",
            "invalid_probability",
            lambda config, value: config.setdefault("energy_nodes", {}).setdefault(
                "battery", {}
            ).setdefault("forecast", {}).__setitem__("charge_efficiency", value),
        ),
    ):
        for value in (True, "1", -1, 0):
            config = _valid_config()
            place(config, value)
            report = validate_config_document(config)
            assert [error.code for error in report.errors if error.path == path] == [code]
