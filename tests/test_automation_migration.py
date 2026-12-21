"""The load-time version gate and step loop of the stored config document.

The oldest document Helman loads is ``MINIMUM_CONFIG_DOCUMENT_VERSION``; an
older one is refused (the repair issue is covered in ``test_storage.py``).
"""

from __future__ import annotations

import unittest
from copy import deepcopy

from custom_components.helman.automation.migration import (
    MIGRATIONS,
    is_supported,
    migrate_config_document,
    needs_migration,
)
from custom_components.helman.const import (
    CONFIG_DOCUMENT_VERSION,
    MINIMUM_CONFIG_DOCUMENT_VERSION,
)

CURRENT = {
    "config_version": CONFIG_DOCUMENT_VERSION,
    "devices": {"consumers": [{"id": "oven"}]},
}


class VersionGateTests(unittest.TestCase):
    def test_the_current_version_passes_through_unchanged(self) -> None:
        document = deepcopy(CURRENT)

        self.assertTrue(is_supported(document))
        self.assertFalse(needs_migration(document))
        self.assertEqual(migrate_config_document(document), CURRENT)
        self.assertEqual(document, CURRENT)

    def test_an_older_version_is_refused(self) -> None:
        for document in (
            {"config_version": MINIMUM_CONFIG_DOCUMENT_VERSION - 1},
            {"config_version": True},
            {},
        ):
            with self.subTest(document=document):
                self.assertFalse(is_supported(document))

    def test_every_supported_version_has_a_step_to_the_next(self) -> None:
        # Bumping the version without adding its step would leave the loop
        # without a way from the previous version to the current one.
        self.assertEqual(
            set(MIGRATIONS),
            set(range(MINIMUM_CONFIG_DOCUMENT_VERSION, CONFIG_DOCUMENT_VERSION)),
        )


class DropDeviceLabelsTests(unittest.TestCase):
    def test_v32_drops_the_two_label_settings_and_keeps_the_rest(self) -> None:
        kept = {
            "consumers": [{"id": "oven"}],
            "name_cleaner_regex": " Power$",
            "energy_dashboard_sync": True,
        }
        document = {
            "config_version": 32,
            "energy_nodes": {"house": {"entities": {"power": "sensor.house"}}},
            "devices": {
                **kept,
                "power_sensor_label": "Power",
                "power_switch_label": "Switch",
            },
        }

        self.assertEqual(
            migrate_config_document(document),
            {
                "config_version": CONFIG_DOCUMENT_VERSION,
                "energy_nodes": {"house": {"entities": {"power": "sensor.house"}}},
                "devices": kept,
            },
        )


class MoveHouseModesTests(unittest.TestCase):
    def _migrated(self, house_consumption: dict, **document: dict) -> dict:
        return migrate_config_document(
            {
                "config_version": 33,
                "data_and_learning": {"house_consumption": house_consumption},
                **document,
            }
        )

    def test_v33_modes_move_to_the_house_with_their_colours_and_own_forecast(self) -> None:
        house = {"entities": {"power": "sensor.house"}}
        migrated = self._migrated(
            {
                "min_history_days": 10,
                "modes": [
                    {"id": "vacation", "name": "Away"},
                    {"id": "guests", "name": "Guests"},
                ],
            },
            energy_nodes={"house": house},
        )

        self.assertEqual(
            migrated["energy_nodes"]["house"],
            {
                **house,
                "modes": [
                    {"id": "vacation", "name": "Away", "color": "#f97316", "own_forecast": True},
                    {"id": "guests", "name": "Guests", "color": "#3b82f6", "own_forecast": True},
                ],
            },
        )
        self.assertEqual(
            migrated["data_and_learning"], {"house_consumption": {"min_history_days": 10}}
        )

    def test_an_absent_list_stays_absent_and_an_empty_one_empty(self) -> None:
        self.assertNotIn("energy_nodes", self._migrated({}))
        self.assertEqual(
            self._migrated({"modes": []})["energy_nodes"], {"house": {"modes": []}}
        )


if __name__ == "__main__":
    unittest.main()
