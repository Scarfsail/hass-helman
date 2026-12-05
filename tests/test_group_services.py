"""``helman.get_group_entities`` and ``helman.group_action`` (issue #375).

A group's entities are its direct members' running signals, in tree order; a
member without one is reported, never dropped. ``group_action`` goes through an
always-open :class:`ScheduleActuator`, so disabled schedule execution does not
block it, and one failing entity does not stop the rest.
"""

from __future__ import annotations

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import voluptuous as vol
from _fakes import FakeHass, FakeServices, loaded_config_entries
from homeassistant.core import SupportsResponse
from homeassistant.exceptions import (
    HomeAssistantError,
    ServiceValidationError,
)

from custom_components.helman import group_services
from custom_components.helman.const import DOMAIN
from custom_components.helman.controllables.config import (
    group_exists,
    group_member_entities,
)


def _switch(entity_id: str) -> dict:
    return {"switch": {"entity_id": entity_id}}


CONFIG = {
    "devices": {
        "groupings": [
            {
                "id": "power",
                "groups": [
                    {"id": "night", "name": "Night"},
                    {"id": "away", "name": "Away"},
                    {"id": "empty", "name": "Empty"},
                ],
            },
            {"id": "room", "groups": [{"id": "night", "name": "Other grouping"}]},
        ],
        "consumers": [
            {
                "id": "boiler",
                "groups": {"power": "night"},
                "controls": _switch("switch.boiler"),
                "children": [
                    # Inherits (no own entry): not a direct member.
                    {"id": "boiler_pump", "controls": _switch("switch.pump")},
                    # Own entry: a member, after its parent in tree order.
                    {
                        "id": "boiler_light",
                        "groups": {"power": "night"},
                        "controls": {"switch": {"entity_id": "light.boiler"}},
                    },
                ],
            },
            {
                "id": "no_control",
                "groups": {"power": "night"},
                "meter": {"entity_id": "sensor.x_power"},
            },
            {
                "kind": "climate",
                "id": "ac",
                "groups": {"power": "night"},
                "controls": {"climate": {"entity_id": "climate.ac"}},
            },
            # Shares boiler's switch: de-duplicated.
            {
                "id": "boiler_twin",
                "groups": {"power": "night"},
                "controls": _switch("switch.boiler"),
            },
            {
                "id": "tv",
                "groups": {"power": "away", "room": "night"},
                "controls": _switch("switch.tv"),
            },
        ],
    }
}
NIGHT = ["switch.boiler", "light.boiler", "climate.ac"]


def _registered(hass: FakeHass, failing: set[str] = frozenset()) -> tuple[GroupServices, dict]:
    """Helman's group services registered on ``hass``, and the schemas they were given."""
    services = hass.services = GroupServices(hass, failing)
    schemas: dict[str, dict] = {}

    def set_schema(hass, domain, service, schema) -> None:
        assert domain == DOMAIN
        schemas[service] = schema

    with patch.object(group_services, "async_set_service_schema", set_schema):
        asyncio.run(group_services.async_register_group_services(hass))
    return services, schemas


def _group_entities(hass: FakeHass, grouping: str, group: str) -> dict:
    """What ``helman.get_group_entities`` answers on ``hass``."""
    services, _schemas = _registered(hass)
    handler, schema, _ = services.registered["get_group_entities"]
    call = SimpleNamespace(data=schema({"grouping": grouping, "group": group}), context=None)
    return asyncio.run(handler(call))


class GroupResolverTests(unittest.TestCase):
    def test_profile_charger_uses_resolved_charging_switch(self) -> None:
        config = {
            "devices": {
                "groupings": [{"id": "power", "groups": [{"id": "night"}]}],
                "consumers": [{"id": "wallbox", "kind": "ev_charger",
                    "profile": {"id": "solax_ev_charger", "device_id": "charger"},
                    "groups": {"power": "night"}}],
            }
        }
        hass = FakeHass()
        hass.data[DOMAIN] = {"storage": SimpleNamespace(config=config)}
        # The bound charger is not in the device registry: the profile resolves nothing.
        with patch(
            "homeassistant.helpers.device_registry.async_get",
            return_value=SimpleNamespace(async_get=lambda device_id: None),
        ), patch(
            "homeassistant.helpers.entity_registry.async_get",
            return_value=SimpleNamespace(async_get_entity_id=lambda *args: None),
        ):
            self.assertEqual(
                _group_entities(hass, "power", "night"),
                {"entity_ids": ["switch.helman_ev_charging_wallbox"], "skipped": []},
            )

    def test_loaded_entry_uses_its_runtime_snapshot(self) -> None:
        hass = FakeHass()
        hass.data[DOMAIN] = {"storage": SimpleNamespace(config={})}
        hass.config_entries = loaded_config_entries(SimpleNamespace(config=CONFIG))
        self.assertEqual(
            _group_entities(hass, "power", "night"),
            {"entity_ids": NIGHT, "skipped": ["no_control"]},
        )

    def test_direct_members_in_tree_order_deduplicated(self) -> None:
        entity_ids, skipped = group_member_entities(CONFIG, "power", "night")
        self.assertEqual(entity_ids, NIGHT)
        self.assertEqual(skipped, ["no_control"])

    def test_inheriting_child_is_excluded(self) -> None:
        entity_ids, _ = group_member_entities(CONFIG, "power", "night")
        self.assertNotIn("switch.pump", entity_ids)

    def test_group_id_is_scoped_to_its_grouping(self) -> None:
        self.assertEqual(
            group_member_entities(CONFIG, "room", "night"), (["switch.tv"], [])
        )

    def test_group_exists(self) -> None:
        self.assertTrue(group_exists(CONFIG, "power", "empty"))
        self.assertEqual(group_member_entities(CONFIG, "power", "empty"), ([], []))
        self.assertFalse(group_exists(CONFIG, "power", "missing"))
        self.assertFalse(group_exists(CONFIG, "missing", "night"))
        self.assertFalse(group_exists({}, "power", "night"))


CALLER_CONTEXT = object()


class GroupServices(FakeServices):
    """Registers Helman's services, records each call's context and fails the
    calls on the ``failing`` entities, after recording them."""

    def __init__(self, hass: FakeHass, failing: set[str] = frozenset()) -> None:
        super().__init__(hass)
        self.registered: dict[str, tuple] = {}
        self.contexts: list[object] = []
        self._failing = failing

    def async_register(
        self, domain, service, handler, schema=None, supports_response=None
    ) -> None:
        assert domain == DOMAIN
        self.registered[service] = (handler, schema, supports_response)

    async def async_call(self, domain, service, data, *, blocking, context=None) -> None:
        self.contexts.append(context)
        await super().async_call(domain, service, data, blocking=blocking, context=context)
        if data["entity_id"] in self._failing:
            raise HomeAssistantError("boom")


class GroupServicesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.register_services()

    def register_services(self, failing: set[str] = frozenset()) -> None:
        # Schedule execution disabled: the services must not care.
        self.storage = SimpleNamespace(config=CONFIG, execution_enabled=False)
        self.hass = FakeHass()
        self.hass.data[DOMAIN] = {"storage": self.storage}
        self.services, self.schemas = _registered(self.hass, failing)

    def _call(self, service: str, **data):
        handler, schema, _ = self.services.registered[service]
        call = SimpleNamespace(data=schema(data), context=CALLER_CONTEXT)
        return asyncio.run(handler(call))

    def test_registration(self) -> None:
        self.assertIs(
            self.services.registered["get_group_entities"][2], SupportsResponse.ONLY
        )
        self.assertIsNone(self.services.registered["group_action"][2])

    def test_pickers_list_configured_ids_and_accept_typed_text(self) -> None:
        for service in ("get_group_entities", "group_action"):
            fields = self.schemas[service]["fields"]
            self.assertEqual(
                fields["grouping"]["selector"]["select"],
                {
                    "options": [
                        {"value": "power", "label": "power"},
                        {"value": "room", "label": "room"},
                    ],
                    "custom_value": True,
                    "mode": "dropdown",
                },
            )
            self.assertEqual(
                fields["group"]["selector"]["select"]["options"],
                [
                    {"value": "night", "label": "power / Night"},
                    {"value": "away", "label": "power / Away"},
                    {"value": "empty", "label": "power / Empty"},
                ],
            )
            # Everything else still comes from services.yaml.
            self.assertTrue(fields["grouping"]["required"])
        self.assertEqual(
            self.schemas["group_action"]["fields"]["delay_ms"]["default"], 500
        )

    def test_schema_update_follows_the_saved_config(self) -> None:
        self.storage.config = {
            "devices": {
                "groupings": [
                    {
                        "id": "rezimy",
                        "name": "Režimy",
                        "groups": [{"id": "vypnout_pryc", "name": "Vypnout pryč"}],
                    }
                ]
            }
        }
        with patch.object(
            group_services,
            "async_set_service_schema",
            lambda hass, domain, service, schema: self.schemas.update({service: schema}),
        ):
            group_services.async_update_group_service_schemas(self.hass)
        fields = self.schemas["group_action"]["fields"]
        self.assertEqual(
            fields["grouping"]["selector"]["select"]["options"],
            [{"value": "rezimy", "label": "Režimy"}],
        )
        self.assertEqual(
            fields["group"]["selector"]["select"]["options"],
            [{"value": "vypnout_pryc", "label": "Režimy / Vypnout pryč"}],
        )

    def test_get_group_entities_response(self) -> None:
        self.assertEqual(
            self._call("get_group_entities", grouping="power", group="night"),
            {"entity_ids": NIGHT, "skipped": ["no_control"]},
        )

    def test_unknown_group_raises_validation_error(self) -> None:
        for service, extra in [
            ("get_group_entities", {}),
            ("group_action", {"action": "turn_on"}),
        ]:
            with self.assertRaises(ServiceValidationError):
                self._call(service, grouping="power", group="missing", **extra)
            with self.assertRaises(ServiceValidationError):
                self._call(service, grouping="missing", group="night", **extra)
        self.assertEqual(self.services.calls, [])

    def test_schema_rejects_bad_input(self) -> None:
        for data in [
            {"grouping": "", "group": "night", "action": "turn_on"},
            {"grouping": "power", "group": "night", "action": "open"},
            {"grouping": "power", "group": "night", "action": "toggle", "delay_ms": -1},
        ]:
            with self.assertRaises(vol.Invalid):
                self._call("group_action", **data)

    def test_group_action_calls_each_entity_with_delay_between(self) -> None:
        sleeps: list[float] = []

        async def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)

        with patch.object(group_services.asyncio, "sleep", fake_sleep):
            self._call(
                "group_action",
                grouping="power",
                group="night",
                action="toggle",
                delay_ms=500,
            )
        self.assertEqual(
            self.services.calls,
            [
                ("switch", "toggle", {"entity_id": "switch.boiler"}, True),
                ("light", "toggle", {"entity_id": "light.boiler"}, True),
                ("climate", "toggle", {"entity_id": "climate.ac"}, True),
            ],
        )
        self.assertEqual(sleeps, [0.5, 0.5])
        # Member calls keep the caller's context, so logbook attribution holds.
        self.assertEqual(self.services.contexts, [CALLER_CONTEXT] * 3)

    def test_group_action_defaults_to_500_ms_between_entities(self) -> None:
        sleeps: list[float] = []

        async def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)

        with patch.object(group_services.asyncio, "sleep", fake_sleep):
            self._call("group_action", grouping="power", group="night", action="turn_off")
        self.assertEqual(sleeps, [0.5, 0.5])

    def test_group_action_with_zero_delay_does_not_sleep(self) -> None:
        async def fail_sleep(seconds: float) -> None:
            raise AssertionError("slept")

        with patch.object(group_services.asyncio, "sleep", fail_sleep):
            self._call(
                "group_action",
                grouping="power",
                group="night",
                action="turn_off",
                delay_ms=0,
            )
        self.assertEqual(
            [call[1] for call in self.services.calls], ["turn_off"] * 3
        )

    def test_failing_entity_is_logged_and_the_action_succeeds_by_default(self) -> None:
        self.register_services(failing={"light.boiler"})
        with patch.object(group_services.asyncio, "sleep", AsyncMock()):
            self._call("group_action", grouping="power", group="night", action="turn_on")
        self.assertEqual(
            [call[2]["entity_id"] for call in self.services.calls], NIGHT
        )

    def test_failing_entity_does_not_stop_the_rest(self) -> None:
        self.register_services(failing={"light.boiler"})
        with (
            patch.object(group_services.asyncio, "sleep", AsyncMock()),
            self.assertRaises(HomeAssistantError) as raised,
        ):
            self._call(
                "group_action",
                grouping="power",
                group="night",
                action="turn_on",
                continue_on_error=False,
            )
        self.assertNotIsInstance(raised.exception, ServiceValidationError)
        self.assertIn("light.boiler", str(raised.exception))
        self.assertEqual(
            [call[2]["entity_id"] for call in self.services.calls], NIGHT
        )

    def test_group_entities_includes_cover_but_group_action_skips_cover(self) -> None:
        self.storage.config = {
            "devices": {
                "groupings": [{"id": "power", "groups": [{"id": "away"}]}],
                "consumers": [
                    {
                        "id": "gate",
                        "groups": {"power": "away"},
                        "controls": {"cover": {"entity_id": "cover.gate"}},
                    },
                    {
                        "id": "light",
                        "groups": {"power": "away"},
                        "controls": {"switch": {"entity_id": "light.porch"}},
                    },
                ],
            }
        }
        res = self._call("get_group_entities", grouping="power", group="away")
        self.assertEqual(res, {"entity_ids": ["cover.gate", "light.porch"], "skipped": []})

        with patch.object(group_services.asyncio, "sleep", AsyncMock()):
            self._call("group_action", grouping="power", group="away", action="turn_off")
        self.assertEqual(
            [call[:2] for call in self.services.calls],
            [("light", "turn_off")],
        )
        self.assertEqual(
            [call[2]["entity_id"] for call in self.services.calls],
            ["light.porch"],
        )


if __name__ == "__main__":
    unittest.main()
