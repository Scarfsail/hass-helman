"""The card's house tree is built from ``devices``, and nothing else.

``fixtures/tree_from_devices_config.json`` is the live installation's devices
in the current config shape. ``fixtures/energy_path_house_tree.json`` is the
house tree the former Home Assistant Energy path built for the same devices,
captured from the builder as it was then (commit c625ef0). The tree built from
``devices`` must show the same rows, except for the differences that are the
point of the device list — each asserted by name below:

* a configured device name (and icon) replaces the cleaned sensor name,
* a switch configured in ``controls`` appears,
* an energy-only row is shown instead of dropped,
* a meterless child is a row of its own under its parent, reading its share of
  the parent's own power, with a remainder beside it.
"""

from __future__ import annotations

import asyncio
import json
import unittest
from pathlib import Path
from types import SimpleNamespace

from homeassistant.helpers import entity_registry as er

from _fakes import FakeHass, FakeState

ROOT = Path(__file__).resolve().parents[1]

from custom_components.helman import tree_builder  # noqa: E402
from custom_components.helman.appliances.config import (  # noqa: E402
    build_appliances_runtime_registry,
)
from custom_components.helman.controllables.config import (  # noqa: E402
    entity_friendly_name,
    resolve_device_name,
)
from custom_components.helman.entity_inspection import inspect_target  # noqa: E402
from custom_components.helman.house_device_consumers import (  # noqa: E402
    extract_house_device_consumers,
)

FIXTURES = ROOT / "tests" / "fixtures"
LIVE_CONFIG = (FIXTURES / "tree_from_devices_config.json").read_text()
ENERGY_PATH_TREE = json.loads((FIXTURES / "energy_path_house_tree.json").read_text())

#: A row with no power sensor of its own: the Energy path dropped it, the
#: device list keeps it.
ENERGY_ONLY_METER = "sensor.jistic_bojler_energy"

NIGHT_GROUP = {"rezimy": "elektrina_vypnout_na_noc"}


def _friendly_name(entity_id: str) -> str:
    object_id = entity_id.partition(".")[2]
    return object_id.replace("_power", "").replace("_", " ").capitalize() + " Výkon"


class _States:
    """Every power sensor exists, named the way the live ones are."""

    def __init__(self, missing: frozenset[str] = frozenset()) -> None:
        self._missing = missing

    def get(self, entity_id):
        if entity_id in self._missing or not entity_id.endswith("_power"):
            return None
        return SimpleNamespace(
            state="120",
            attributes={
                "friendly_name": _friendly_name(entity_id),
                "unit_of_measurement": "W",
            },
        )


def _live_config() -> dict:
    """A fresh copy of the live devices, for tests that change it."""
    return json.loads(LIVE_CONFIG)


def _hass(states: _States | None = None) -> FakeHass:
    """A ``FakeHass`` reading ``states``, its entity registry empty."""
    hass = FakeHass()
    hass.states = states or _States()
    return hass


def _build(config: dict, states: _States | None = None) -> dict:
    hass = _hass(states)
    return asyncio.run(tree_builder.HelmanTreeBuilder(hass, config).build()).tree


def _house(tree: dict) -> dict:
    return next(node for node in tree["consumers"] if node["id"] == "house")


_COMPARED = (
    "id",
    "displayName",
    "powerSensorId",
    "switchEntityId",
    "icon",
    "groups",
    "groupBadgeTexts",
    "deferrable",
    "controllableIds",
    "isUnmeasured",
    "isEstimated",
)


def _blank_remainder_names(nodes: dict[str, dict]) -> None:
    for node in nodes.values():
        if node["isUnmeasured"]:
            node["displayName"] = ""
        _blank_remainder_names(node["children"])


def _slim(nodes: list[dict]) -> dict[str, dict]:
    """``id -> node``, compared fields only; order is the card's business (it sorts by power)."""
    return {
        node["id"]: {
            # The Energy-path fixture predates ``isEstimated``: nothing was.
            **{key: node.get(key, False) for key in _COMPARED},
            "children": _slim(node["children"]),
        }
        for node in nodes
    }


AC_BREAKER = "sensor.jistic_klimatizace_energy"
AC_ROOMS = ("obyvak", "bartik", "adelka", "loznice")


class TreeFromDevicesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tree = _build(_live_config())
        self.house = _house(self.tree)

    def test_meterless_children_carry_their_own_configured_kind(self) -> None:
        breaker = next(node for node in self.house["children"] if node["id"] == AC_BREAKER)
        self.assertNotIn("applianceKind", breaker)
        for child in breaker["children"]:
            if child["controllableIds"]:
                self.assertEqual(child["applianceKind"], "climate")
            else:
                self.assertNotIn("applianceKind", child)

    def test_it_matches_the_energy_path_apart_from_the_intended_differences(self) -> None:
        expected = _slim(ENERGY_PATH_TREE)

        pool = expected["sensor.jistic_bazen_filtrace_energy"]
        # The configured device name replaces the cleaned sensor name.
        self.assertEqual(pool["displayName"], "Jistic bazen filtrace")
        pool["displayName"] = "Bazén filtrace"
        # The configured icon replaces the power sensor's (none).
        self.assertIsNone(pool["icon"])
        pool["icon"] = "mdi:pool"
        # The switch configured in ``controls`` appears; inference found none.
        self.assertIsNone(pool["switchEntityId"])
        pool["switchEntityId"] = "switch.jistic_bazen_filtrace"
        # The energy-only row is shown instead of dropped.
        self.assertNotIn(ENERGY_ONLY_METER, expected)
        expected[ENERGY_ONLY_METER] = {
            "id": ENERGY_ONLY_METER,
            "displayName": "jistic_bojler_energy",
            "powerSensorId": None,
            "switchEntityId": None,
            "icon": None,
            "groups": {},
            "groupBadgeTexts": [],
            "deferrable": False,
            "controllableIds": [],
            "isUnmeasured": False,
            "isEstimated": False,
            "children": {},
        }
        # The four air conditioners behind the AC breaker are rows of their own,
        # each carrying its own schedule id, which the breaker no longer does;
        # a remainder shows the breaker's standby.
        breaker = expected[AC_BREAKER]
        self.assertEqual(breaker["children"], {})
        # The passive breaker no longer inherits its children's schedulability.
        breaker["deferrable"] = False
        breaker["controllableIds"] = []
        breaker["children"] = {
            **{
                f"sensor.helman_share_energy_klima_{room}": {
                    "id": f"sensor.helman_share_energy_klima_{room}",
                    "displayName": f"klima-{room}",
                    "powerSensorId": f"sensor.helman_share_power_klima_{room}",
                    "switchEntityId": f"climate.{room}",
                    "icon": None,
                    "groups": {},
                    "groupBadgeTexts": [],
                    "deferrable": True,
                    "controllableIds": [f"klima-{room}"],
                    "isUnmeasured": False,
                    "isEstimated": True,
                    "children": {},
                }
                for room in AC_ROOMS
            },
            "sensor_jistic_klimatizace_energy_unmeasured": {
                "id": "sensor_jistic_klimatizace_energy_unmeasured",
                "displayName": "",
                "powerSensorId": "sensor.helman_unmeasured_power_jistic_klimatizace_energy",
                "switchEntityId": None,
                "icon": None,
                "groups": {},
                "groupBadgeTexts": [],
                "deferrable": False,
                "controllableIds": [],
                "isUnmeasured": True,
                "isEstimated": False,
                "children": {},
            },
        }
        # A meterless child's group comes from its running signal's HA device.
        obyvak = breaker["children"]["sensor.helman_share_energy_klima_obyvak"]
        obyvak["groups"] = NIGHT_GROUP
        obyvak["groupBadgeTexts"] = ["⏻😴"]
        # A remainder carries no name of its own: the card names every one.
        _blank_remainder_names(expected)

        self.assertEqual(_slim(self.house["children"]), expected)

    def test_every_device_row_is_keyed_by_its_energy_entity(self) -> None:
        def walk(nodes):
            for node in nodes:
                yield node
                yield from walk(node["children"])

        for node in walk(self.house["children"]):
            with self.subTest(node=node["id"]):
                if node["isUnmeasured"]:
                    self.assertIsNone(node["energyEntityId"])
                else:
                    self.assertEqual(node["energyEntityId"], node["id"])

    def test_the_inspector_lists_the_same_top_level_meters(self) -> None:
        consumers = extract_house_device_consumers(self.tree)

        self.assertEqual(
            sorted(c["energy_entity_id"] for c in consumers),
            sorted(
                [
                    node_id
                    for node_id, node in _slim(ENERGY_PATH_TREE).items()
                    if not node["isUnmeasured"]
                ]
                + [ENERGY_ONLY_METER]
                # The AC breaker is carved, so its meterless children are rows
                # of their own, read from their share-energy sensors.
                + [f"sensor.helman_share_energy_klima_{room}" for room in AC_ROOMS]
            ),
        )


class SharedMeterRowsTests(unittest.TestCase):
    """The AC breaker's four air conditioners are rows of their own."""

    def setUp(self) -> None:
        config = _live_config()
        breaker = next(d for d in config["devices"]["consumers"] if d.get("id") == "jistic_klimatizace_energy")
        breaker["controls"] = {"switch": {"entity_id": "switch.jistic_klimatizace"}}
        self.breaker = next(
            node for node in _house(_build(config))["children"] if node["id"] == AC_BREAKER
        )

    def test_the_parent_keeps_its_switch_and_measured_power_but_not_the_children_ids(self) -> None:
        self.assertEqual(self.breaker["switchEntityId"], "switch.jistic_klimatizace")
        self.assertEqual(self.breaker["powerSensorId"], "sensor.jistic_klimatizace_power")
        self.assertFalse(self.breaker["isEstimated"])
        self.assertEqual(self.breaker["controllableIds"], [])

    def test_each_child_reads_its_share_with_its_climate_control_and_its_own_badge(self) -> None:
        children = [c for c in self.breaker["children"] if c["isEstimated"]]

        self.assertEqual(
            [
                (c["id"], c["powerSensorId"], c["switchEntityId"], c["controllableIds"])
                for c in children
            ],
            [
                (
                    f"sensor.helman_share_energy_klima_{room}",
                    f"sensor.helman_share_power_klima_{room}",
                    f"climate.{room}",
                    [f"klima-{room}"],
                )
                for room in AC_ROOMS
            ],
        )
        self.assertTrue(all(c["deferrable"] for c in children))

    def test_each_child_names_its_climate_entity_and_the_parent_none(self) -> None:
        children = [c for c in self.breaker["children"] if c["isEstimated"]]

        self.assertEqual(
            [c["climateEntityId"] for c in children],
            [f"climate.{room}" for room in AC_ROOMS],
        )
        # A switch is not a climate entity; a remainder has no controls at all.
        self.assertIsNone(self.breaker["climateEntityId"])
        (remainder,) = [c for c in self.breaker["children"] if c["isUnmeasured"]]
        self.assertIsNone(remainder["climateEntityId"])

    def test_an_unmeasured_remainder_sits_beside_them(self) -> None:
        (remainder,) = [c for c in self.breaker["children"] if c["isUnmeasured"]]

        self.assertEqual(
            remainder["powerSensorId"],
            "sensor.helman_unmeasured_power_jistic_klimatizace_energy",
        )
        # The card names it; the tree leaves the name empty.
        self.assertEqual(remainder["displayName"], "")


class PowerlessParentTests(unittest.TestCase):
    def test_a_parent_without_power_gets_no_remainder_but_its_children_do(self) -> None:
        # An energy-only Energy parent: nothing to subtract its children from.
        config = {
            **_live_config(),
            "devices": {"consumers": [
                {
                    "id": "garage",
                    "consumption": {"energy_entity_id": "sensor.garage_energy"},
                    "children": [
                        {
                            "id": "workshop",
                            "consumption": {
                                "energy_entity_id": "sensor.workshop_energy",
                                "power_entity_id": "sensor.workshop_power",
                            },
                            "children": [
                                {
                                    "id": "saw",
                                    "consumption": {
                                        "energy_entity_id": "sensor.saw_energy",
                                        "power_entity_id": "sensor.saw_power",
                                    },
                                }
                            ],
                        }
                    ],
                }
            ]},
        }

        (garage,) = [
            node
            for node in _house(_build(config))["children"]
            if not node["isUnmeasured"]
        ]

        self.assertEqual(
            [child["id"] for child in garage["children"]], ["sensor.workshop_energy"]
        )
        (workshop,) = garage["children"]
        self.assertEqual(
            [child["isUnmeasured"] for child in workshop["children"]], [False, True]
        )


class DeviceGroupsTests(unittest.TestCase):
    """A device's own ``groups`` and their short names reach its row and the card."""

    GROUPINGS = [
        {
            "id": "breakers",
            "name": "Jističe",
            "groups": [{"id": "backed", "name": "Zálohované", "short_name": "🔋"}],
        },
        {
            "id": "rooms",
            "name": "Místnosti",
            "groups": [{"id": "kitchen", "name": "Kuchyně", "short_name": "K"}],
        },
    ]

    def _config(self, groupings):
        devices = {
            "consumers": [
                {
                    "id": "oven",
                    # Written against the grouping order on purpose.
                    "groups": {"rooms": "kitchen", "breakers": "backed"},
                    "consumption": {
                        "energy_entity_id": "sensor.oven_energy",
                        "power_entity_id": "sensor.oven_power",
                    },
                },
                {"id": "fridge", "consumption": {"energy_entity_id": "sensor.fridge_energy"}},
            ]
        }
        if groupings is not None:
            devices["groupings"] = groupings
        return {
            "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
            "devices": devices,
        }

    def test_badges_follow_the_grouping_order(self) -> None:
        tree = _build(self._config(self.GROUPINGS))
        oven, fridge = [n for n in _house(tree)["children"] if not n["isUnmeasured"]]

        self.assertEqual(oven["groups"], {"rooms": "kitchen", "breakers": "backed"})
        self.assertEqual(oven["groupBadgeTexts"], ["🔋", "K"])
        self.assertEqual((fridge["groups"], fridge["groupBadgeTexts"]), ({}, []))
        self.assertEqual(tree["uiConfig"]["device_groupings"], self.GROUPINGS)
        self.assertNotIn("device_label_text", tree["uiConfig"])

    def test_without_groupings_the_card_gets_an_empty_list(self) -> None:
        tree = _build(self._config(None))

        self.assertEqual(tree["uiConfig"]["device_groupings"], [])


class DevicePhaseTests(unittest.TestCase):
    """A device's own ``phase`` reaches its row, metered or meterless; no other row has one."""

    CONFIG = {
        "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
        "devices": {
            "consumers": [
                {
                    "id": "breaker",
                    "phase": "3ph",
                    "consumption": {
                        "energy_entity_id": "sensor.breaker_energy",
                        "power_entity_id": "sensor.breaker_power",
                    },
                    "children": [
                        {
                            "kind": "climate",
                            "id": "ac",
                            "phase": "L2",
                            "controls": {"climate": {"entity_id": "climate.ac"}},
                        },
                        {
                            "id": "oven",
                            "consumption": {
                                "energy_entity_id": "sensor.oven_energy",
                                "power_entity_id": "sensor.oven_power",
                            },
                        },
                    ],
                },
                {"id": "fridge", "phase": "L9", "consumption": {"energy_entity_id": "sensor.fridge_energy"}},
            ]
        },
    }

    def test_each_row_carries_its_own_phase(self) -> None:
        house = _house(_build(self.CONFIG))
        rows = {}

        def walk(nodes):
            for node in nodes:
                rows[node["id"]] = node["phase"]
                walk(node["children"])

        walk(house["children"])

        self.assertIsNone(house["phase"])
        self.assertEqual(rows["sensor.breaker_energy"], "3ph")
        self.assertEqual(rows["sensor.helman_share_energy_ac"], "L2")
        # Not inherited here: the house detail decides what a child is on.
        self.assertIsNone(rows["sensor.oven_energy"])
        self.assertIsNone(rows["sensor_breaker_energy_unmeasured"])
        # An unknown value is unassigned; validation reports it.
        self.assertIsNone(rows["sensor.fridge_energy"])


def _device(device_id: str, children: tuple[dict, ...] = (), **keys) -> dict:
    return {
        "id": device_id,
        "consumption": {
            "energy_entity_id": f"sensor.{device_id}_energy",
            "power_entity_id": f"sensor.{device_id}_power",
        },
        "children": list(children),
        **keys,
    }


class DistributionBoxTests(unittest.TestCase):
    """The boxes reach the card with their line resolved, and a top-level device says where its breaker is."""

    KEYS = ("distributionBoxId", "isBreaker", "roomCircuit")

    def _tree(self, consumers: list[dict], boxes: list | None = None) -> dict:
        return _build({
            "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
            "devices": {"consumers": consumers, "distribution_boxes": boxes},
        })

    def _rows(self, tree: dict) -> dict[str, tuple]:
        rows = {}

        def walk(nodes):
            for node in nodes:
                rows[node["id"]] = tuple(node[key] for key in self.KEYS)
                walk(node["children"])

        walk(_house(tree)["children"])
        return rows

    def test_a_box_is_backed_up_by_the_line_above_it(self) -> None:
        tree = self._tree([], [
            {"id": "shed", "fed_by": "garage"},
            {"id": "garage", "name": "Garage box", "area": "garage", "fed_by": "utility"},
            {"id": "utility", "area": "utility_room", "fed_by": "backup_line"},
            {"id": "cellar", "name": " ", "fed_by": "grid_line"},
            {"id": "attic"},
            {"id": "loop", "fed_by": "loop"},
            # What the validator reports is left out.
            {"id": "grid_line"}, {"id": "attic", "fed_by": "grid_line"}, "box", {"name": "No id"},
        ])

        self.assertEqual(
            tree["uiConfig"]["distribution_boxes"],
            [
                {"id": box_id, "name": name, "areaId": area, "fedBy": fed_by, "backedUp": backed_up}
                for box_id, name, area, fed_by, backed_up in (
                    ("shed", None, None, "garage", True),
                    ("garage", "Garage box", "garage", "utility", True),
                    ("utility", None, "utility_room", "backup_line", True),
                    ("cellar", None, None, "grid_line", False),
                    ("attic", None, None, None, None),
                    ("loop", None, None, "loop", None),
                )
            ],
        )

    def test_only_a_top_level_device_has_a_box_and_a_breaker(self) -> None:
        settings = {"distribution_box": "utility", "breaker": True, "room_circuit": ["sockets", "lights"]}
        rows = self._rows(self._tree(
            [
                _device("sockets", (_device("tv", **settings),), **settings),
                _device("charger", distribution_box="utility", breaker=False, room_circuit=["lights"]),
                _device("broken", distribution_box="gone", breaker="yes", room_circuit="lights"),
                _device("pump", breaker=True, room_circuit=["heating"]),
            ],
            [{"id": "utility"}],
        ))

        unset = (None, False, [])
        self.assertEqual(rows, {
            "sensor.sockets_energy": ("utility", True, ["lights", "sockets"]),
            "sensor.tv_energy": unset,
            "sensor_sockets_energy_unmeasured": unset,
            "sensor.charger_energy": ("utility", False, []),
            "sensor.broken_energy": unset,
            "sensor.pump_energy": (None, True, []),
            "house_unmeasured": unset,
        })

    def test_a_config_without_boxes_has_only_the_empty_fields(self) -> None:
        """The rest of that tree is what ``TreeFromDevicesTests`` compares with the Energy path."""
        tree = _build(_live_config())

        self.assertEqual(tree["uiConfig"]["distribution_boxes"], [])
        self.assertEqual({repr(row) for row in self._rows(tree).values()}, {repr((None, False, []))})


class NameResolutionTests(unittest.TestCase):
    """Every surface names an unnamed device alike, cleaned by ``devices.name_cleaner_regex``."""

    CONFIG = {
        "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
        "devices": {
            "name_cleaner_regex": " Výkon$",
            "consumers": [
                {
                    "kind": "generic",
                    "id": "washer",
                    "schedulable": True,
                    "controls": {"switch": {"entity_id": "switch.washer"}},
                    "consumption": {
                        "energy_entity_id": "sensor.washer_energy",
                        "power_entity_id": "sensor.washer_power",
                        "projection": {"strategy": "fixed", "hourly_energy_kwh": 1.0},
                    },
                }
            ],
        },
    }

    def test_the_card_the_runtimes_and_the_editor_agree(self) -> None:
        hass = _hass()

        (row,) = [
            node
            for node in _house(_build(self.CONFIG))["children"]
            if not node["isUnmeasured"]
        ]
        registry = build_appliances_runtime_registry(
            self.CONFIG, friendly_name=lambda entity_id: entity_friendly_name(hass, entity_id)
        )
        placeholder = inspect_target(
            hass, self.CONFIG, ("devices", "consumers", 0, "name")
        ).placeholder

        self.assertEqual(
            [row["displayName"], registry.appliances[0].name, placeholder],
            ["Washer", "Washer", "Washer"],
        )


class LegacyEntityNameTests(unittest.TestCase):
    """HA 2026 prefixes a legacy entity's friendly name with its device's name.

    A device without a name is named after its entity's own name (the user's
    rename, else its original name) when the entity is a legacy one on a device; a ``has_entity_name`` entity keeps its
    friendly name, whose device prefix is the meaningful part.
    """

    CASES = (
        # (case, friendly name, registry entry or None, cleaner, expected name)
        (
            "legacy entity on a device",
            "Půda obývák Markýza",
            {"device_id": "board", "original_name": "Markýza"},
            None,
            "Markýza",
        ),
        (
            "legacy entity whose own name contains its device's",
            "Jistič pračka Výkon",
            {"device_id": "breaker", "original_name": "Jistič pračka Výkon"},
            "Výkon$",
            "Jistič pračka",
        ),
        (
            "legacy entity renamed by the user",
            "Půda obývák Markýza venku",
            {"device_id": "board", "name": "Markýza venku", "original_name": "Markýza"},
            None,
            "Markýza venku",
        ),
        (
            "has_entity_name entity",
            "Jistič pračka Výkon",
            {"has_entity_name": True, "device_id": "breaker", "original_name": "Výkon"},
            "Výkon$",
            "Jistič pračka",
        ),
        (
            "legacy entity without a device",
            "Markýza venku",
            {"original_name": "Markýza"},
            None,
            "Markýza venku",
        ),
        (
            "legacy entity with an empty own name",
            "Půda obývák",
            {"device_id": "board"},
            None,
            "Půda obývák",
        ),
        ("entity not in the registry", "Půda obývák Markýza", None, None, "Půda obývák Markýza"),
    )

    def test_a_device_is_named_after_its_entitys_display_name(self) -> None:
        entity_id = "cover.markyza"
        device = {"id": "markyza", "consumption": {"power_entity_id": entity_id}}
        for case, friendly_name, entry, cleaner, expected in self.CASES:
            with self.subTest(case):
                hass = FakeHass(
                    {entity_id: FakeState("open", attributes={"friendly_name": friendly_name})}
                )
                if entry is not None:
                    er.async_get(hass).add(entity_id, **entry)

                name = resolve_device_name(
                    device,
                    friendly_name=lambda entity_id: entity_friendly_name(hass, entity_id),
                    cleaner_regex=cleaner,
                )

                self.assertEqual(name, expected)


class MissingEntityTests(unittest.TestCase):
    """A selected entity that is missing keeps its row and is reported, never replaced."""

    def test_the_row_stays_with_its_configured_sensor(self) -> None:
        missing = "sensor.jistic_klimatizace_power"
        config = _live_config()

        house = _house(_build(config, _States(missing=frozenset({missing}))))

        breaker = next(
            node
            for node in house["children"]
            if node["id"] == "sensor.jistic_klimatizace_energy"
        )
        # Not swapped for another power sensor on the breaker's HA device.
        self.assertEqual(breaker["powerSensorId"], missing)
        self.assertEqual(breaker["displayName"], "jistic_klimatizace_energy")

        index = next(
            i
            for i, device in enumerate(config["devices"]["consumers"])
            if device.get("id") == "jistic_klimatizace_energy"
        )
        inspection = inspect_target(
            _hass(_States(missing=frozenset({missing}))),
            config,
            ("devices", "consumers", index, "consumption", "power_entity_id"),
        )
        self.assertEqual(inspection.entity_id, missing)
        self.assertEqual(inspection.status, "unavailable")
        self.assertEqual([fact.token for fact in inspection.facts], ["entity_missing"])


class CoverAndFanTreeTests(unittest.TestCase):
    def test_metered_cover_has_cover_entity_id_and_no_switch_entity_id(self) -> None:
        config = {
            "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
            "devices": {
                "consumers": [
                    {
                        "id": "gate",
                        "controls": {"cover": {"entity_id": "cover.gate"}},
                        "consumption": {
                            "energy_entity_id": "sensor.gate_energy",
                            "power_entity_id": "sensor.gate_power",
                        },
                    }
                ]
            },
        }
        tree = _build(config)
        house = _house(tree)
        gate_node = next(n for n in house["children"] if n["id"] == "sensor.gate_energy")
        self.assertEqual(gate_node["coverEntityId"], "cover.gate")
        self.assertIsNone(gate_node["switchEntityId"])

    def test_meterless_cover_child_has_cover_entity_id_and_no_switch_entity_id(self) -> None:
        config = {
            "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
            "devices": {
                "consumers": [
                    {
                        "id": "parent_circuit",
                        "consumption": {
                            "energy_entity_id": "sensor.circuit_energy",
                            "power_entity_id": "sensor.circuit_power",
                        },
                        "children": [
                            {
                                "id": "awning",
                                "controls": {"cover": {"entity_id": "cover.awning"}},
                            }
                        ],
                    }
                ]
            },
        }
        tree = _build(config)
        house = _house(tree)
        parent_node = next(n for n in house["children"] if n["id"] == "sensor.circuit_energy")
        awning_node = next(n for n in parent_node["children"] if n["id"] == "sensor.helman_share_energy_awning")
        self.assertEqual(awning_node["coverEntityId"], "cover.awning")
        self.assertIsNone(awning_node["switchEntityId"])

    def test_fan_device_has_switch_entity_id_and_no_cover_entity_id(self) -> None:
        config = {
            "energy_nodes": {"house": {"entities": {"power": "sensor.house_power"}}},
            "devices": {
                "consumers": [
                    {
                        "id": "ventilation",
                        "controls": {"switch": {"entity_id": "fan.ventilation"}},
                        "consumption": {
                            "energy_entity_id": "sensor.fan_energy",
                            "power_entity_id": "sensor.fan_power",
                        },
                    }
                ]
            },
        }
        tree = _build(config)
        house = _house(tree)
        fan_node = next(n for n in house["children"] if n["id"] == "sensor.fan_energy")
        self.assertEqual(fan_node["switchEntityId"], "fan.ventilation")
        self.assertIsNone(fan_node["coverEntityId"])


if __name__ == "__main__":
    unittest.main()
