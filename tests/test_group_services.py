"""``helman.get_group_entities`` and ``helman.group_action`` (issue #375).

A group's entities are its direct members' running signals, in tree order; a
member without one is reported, never dropped. ``group_action`` goes through an
always-open :class:`ScheduleActuator`, so disabled schedule execution does not
block it, and one failing entity does not stop the rest. It then checks each
member reached the target state, retrying the misses (issue #829). Each member
is sent and checked on its own, so a silent or hanging one delays only itself,
and one that is unavailable is reported, not waited for (issue #839).
"""

from __future__ import annotations

import asyncio
import math
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import voluptuous as vol
from _fakes import (
    FakeHass,
    FakeServices,
    FakeState,
    FakeStateTracker,
    loaded_config_entries,
)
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
LOGGER = "custom_components.helman.group_services"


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
    """Registers Helman's services and plays the group's devices.

    Each call is recorded with its context; the device then reports its new
    state soon after, as a Zigbee2MQTT device does. A call on a ``failing``
    entity raises after it is recorded. The first ``drops[entity]`` calls of an
    entity are lost, and its first ``hangs[entity]`` calls return only once
    ``release`` is set. ``reports[entity]`` is the state its device reports
    instead of the one asked for; ``on_call[entity]()`` runs when the entity
    is called.
    """

    def __init__(self, hass: FakeHass, failing: set[str] = frozenset()) -> None:
        super().__init__(hass)
        self.registered: dict[str, tuple] = {}
        self.contexts: list[object] = []
        self._failing = failing
        self.tracker = FakeStateTracker(hass)
        self.drops: dict[str, float] = {}
        self.hangs: dict[str, float] = {}
        self.release = asyncio.Event()
        self.reports: dict[str, str] = {}
        self.on_call: dict[str, object] = {}

    def async_register(
        self, domain, service, handler, schema=None, supports_response=None
    ) -> None:
        assert domain == DOMAIN
        self.registered[service] = (handler, schema, supports_response)

    async def async_call(self, domain, service, data, *, blocking, context=None) -> None:
        entity_id = data["entity_id"]
        self.calls.append((domain, service, data, blocking))
        self.contexts.append(context)
        if entity_id in self.on_call:
            self.on_call[entity_id]()
        if entity_id in self._failing:
            raise HomeAssistantError("boom")
        if self.hangs.get(entity_id, 0) > 0:
            self.hangs[entity_id] -= 1
            await self.release.wait()
        if self.drops.get(entity_id, 0) > 0:
            self.drops[entity_id] -= 1
            return
        current = self._hass.states.get(entity_id)
        if service == "toggle":
            off = current is not None and current.state == "off"
            service = "turn_on" if off else "turn_off"
        reported = self.reports.get(entity_id) or (
            "off" if service == "turn_off" else "heat" if domain == "climate" else "on"
        )
        asyncio.get_running_loop().call_soon(self.tracker.change, entity_id, reported)


class GroupServicesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.register_services()

    def register_services(
        self, failing: set[str] = frozenset(), states: dict[str, str] | None = None
    ) -> None:
        """Fresh services over the night group, its members ``off`` unless ``states`` says otherwise.

        A member whose state is ``None`` has no state object at all.
        """
        # Schedule execution disabled: the services must not care.
        self.storage = SimpleNamespace(config=CONFIG, execution_enabled=False)
        states = {entity_id: "off" for entity_id in NIGHT} | (states or {})
        self.hass = FakeHass(
            {
                entity_id: FakeState(state)
                for entity_id, state in states.items()
                if state is not None
            }
        )
        self.hass.data[DOMAIN] = {"storage": self.storage}
        self.services, self.schemas = _registered(self.hass, failing)
        self.tracker = self.services.tracker
        patcher = patch.object(group_services, "CONFIRM_TIMEOUT_S", 0.05)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _call(self, service: str, **data):
        return asyncio.run(self._handle(service, **data))

    async def _handle(self, service: str, **data):
        handler, schema, _ = self.services.registered[service]
        call = SimpleNamespace(data=schema(data), context=CALLER_CONTEXT)
        with self.tracker.patched(group_services):
            return await handler(call)

    async def _guarded(self, **data) -> dict:
        """``group_action`` on the night group, failing the test if it takes a second."""
        async with asyncio.timeout(1):
            return await self._handle("group_action", grouping="power", group="night", **data)

    def _act(self, **data) -> dict:
        """``group_action`` on the night group, its response."""
        return self._call("group_action", grouping="power", group="night", **data)

    def _called(self) -> list[str]:
        return [call[2]["entity_id"] for call in self.services.calls]

    def test_registration(self) -> None:
        self.assertIs(
            self.services.registered["get_group_entities"][2], SupportsResponse.ONLY
        )
        self.assertIs(
            self.services.registered["group_action"][2], SupportsResponse.OPTIONAL
        )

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
            {"grouping": "power", "group": "night", "action": "toggle", "retries": -1},
            {"grouping": "power", "group": "night", "action": "toggle", "retries": 11},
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
        # Each start is counted from the start of the call.
        self.assertEqual(sleeps, [0.5, 1.0])
        # Member calls keep the caller's context, so logbook attribution holds.
        self.assertEqual(self.services.contexts, [CALLER_CONTEXT] * 3)

    def test_group_action_defaults_to_500_ms_between_entities(self) -> None:
        sleeps: list[float] = []

        async def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)

        with patch.object(group_services.asyncio, "sleep", fake_sleep):
            self._call("group_action", grouping="power", group="night", action="turn_off")
        self.assertEqual(sleeps, [0.5, 1.0])

    def test_starts_do_not_wait_for_an_earlier_call_to_return(self) -> None:
        for verify in (True, False):
            with self.subTest(verify=verify):
                self.register_services()
                self.services.hangs["switch.boiler"] = 1
                self.services.on_call["climate.ac"] = self.services.release.set
                sleeps: list[float] = []
                started: list[list[str]] = []

                async def fake_sleep(seconds: float, sleeps=sleeps, started=started) -> None:
                    sleeps.append(seconds)
                    started.append(self._called())

                with patch.object(group_services.asyncio, "sleep", fake_sleep):
                    asyncio.run(self._guarded(action="turn_on", verify=verify))
                self.assertEqual(sleeps, [0.5, 1.0])
                # switch.boiler's call still hangs when the next start comes.
                self.assertEqual(started[0], ["switch.boiler"])
                self.assertEqual(self._called()[:3], NIGHT)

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

    def test_failing_entity_is_retried_logged_and_the_action_succeeds_by_default(self) -> None:
        self.register_services(failing={"light.boiler"})
        with (
            patch.object(group_services.asyncio, "sleep", AsyncMock()),
            self.assertLogs(LOGGER, "WARNING"),
        ):
            result = self._act(action="turn_on")
        # A raise is retried at once, before the next member starts.
        self.assertEqual(
            self._called(), ["switch.boiler"] + ["light.boiler"] * 3 + ["climate.ac"]
        )
        self.assertEqual(
            result,
            {
                "confirmed": ["switch.boiler", "climate.ac"],
                "failed": ["light.boiler"],
                "unavailable": [],
            },
        )

    def test_failing_entity_does_not_stop_the_rest(self) -> None:
        self.register_services(failing={"light.boiler"}, states={"climate.ac": "unavailable"})
        with (
            patch.object(group_services.asyncio, "sleep", AsyncMock()),
            self.assertRaises(HomeAssistantError) as raised,
        ):
            self._act(action="turn_on", continue_on_error=False)
        self.assertNotIsInstance(raised.exception, ServiceValidationError)
        self.assertIn("failed: light.boiler", str(raised.exception))
        self.assertIn("unavailable: climate.ac", str(raised.exception))
        self.assertEqual(
            self._called(), ["switch.boiler"] + ["light.boiler"] * 3
        )

    def test_every_member_confirms_without_a_retry(self) -> None:
        result = self._act(action="turn_on", delay_ms=0)
        self.assertEqual(result, {"confirmed": NIGHT, "failed": [], "unavailable": []})
        self.assertEqual(self._called(), NIGHT)
        # One subscription over the members, removed at the end.
        self.assertEqual(self.tracker.tracked, [NIGHT])
        self.assertEqual(self.tracker.removed, [NIGHT])

    def test_silent_member_is_retried_then_failed_without_delaying_the_others(self) -> None:
        for retries in (0, 1, 2):
            with self.subTest(retries=retries):
                self.register_services()
                self.services.drops["light.boiler"] = math.inf
                states_at_light_calls: list[dict] = []
                self.services.on_call["light.boiler"] = lambda seen=states_at_light_calls: seen.append(
                    {e: self.hass.states.get(e).state for e in ("switch.boiler", "climate.ac")}
                )
                with self.assertLogs(LOGGER, "WARNING") as logs:
                    result = self._act(action="turn_on", delay_ms=0, retries=retries)
                self.assertEqual(result["failed"], ["light.boiler"])
                self.assertEqual(result["confirmed"], ["switch.boiler", "climate.ac"])
                # Retries go to the miss only.
                self.assertEqual(self._called(), NIGHT + ["light.boiler"] * retries)
                self.assertIn("failed: light.boiler", logs.output[-1])
                # Every retry comes after the others were confirmed.
                for states in states_at_light_calls[1:]:
                    self.assertEqual(states, {"switch.boiler": "on", "climate.ac": "heat"})

    def test_silent_member_retries_on_its_own_clock_not_after_the_others(self) -> None:
        # The first member is silent; the others start 200 ms apart, long after its
        # 50 ms windows. A retry round shared by all members would come after them.
        self.services.drops["switch.boiler"] = math.inf
        with self.assertLogs(LOGGER, "WARNING"):
            result = self._act(action="turn_on", delay_ms=200, retries=1)
        self.assertEqual(result["failed"], ["switch.boiler"])
        self.assertEqual(
            self._called(), ["switch.boiler", "switch.boiler", "light.boiler", "climate.ac"]
        )

    def test_member_confirmed_on_the_second_attempt(self) -> None:
        self.services.drops["light.boiler"] = 1
        result = self._act(action="turn_on", delay_ms=0)
        self.assertEqual(result["confirmed"], NIGHT)
        self.assertEqual(self._called(), NIGHT + ["light.boiler"])

    def test_toggle_retry_sends_the_explicit_target(self) -> None:
        self.services.drops["light.boiler"] = 1
        result = self._act(action="toggle", delay_ms=0)
        self.assertEqual(result["confirmed"], NIGHT)
        # A retried toggle would flip the light back if the first one landed late.
        self.assertEqual(
            [call[:2] for call in self.services.calls],
            [("switch", "toggle"), ("light", "toggle"), ("climate", "toggle"), ("light", "turn_on")],
        )

    def test_member_with_no_state_fails_at_once(self) -> None:
        self.register_services(states={"light.boiler": None})
        result = self._act(action="turn_on", delay_ms=0)
        self.assertEqual(result["failed"], ["light.boiler"])
        self.assertEqual(self._called(), ["switch.boiler", "climate.ac"])

    def test_member_already_in_target_whose_call_raises_is_failed(self) -> None:
        self.register_services(failing={"light.boiler"}, states={"light.boiler": "on"})
        result = self._act(action="turn_on", delay_ms=0)
        self.assertEqual(result["failed"], ["light.boiler"])
        self.assertEqual(self._called().count("light.boiler"), 3)

    def test_unavailable_member_is_reported_and_neither_sent_nor_waited_for(self) -> None:
        self.register_services(states={"light.boiler": "unavailable"})
        # It rejoins while the rest are being switched: too late for this call.
        self.services.on_call["climate.ac"] = lambda: self.tracker.change(
            "light.boiler", "off"
        )
        # A wait for it would outlast the guard.
        with (
            patch.object(group_services, "CONFIRM_TIMEOUT_S", 60),
            self.assertLogs(LOGGER, "WARNING") as logs,
        ):
            result = asyncio.run(self._guarded(action="turn_on", delay_ms=0))
        self.assertEqual(
            result,
            {"confirmed": ["switch.boiler", "climate.ac"], "failed": [], "unavailable": ["light.boiler"]},
        )
        self.assertEqual(self._called(), ["switch.boiler", "climate.ac"])
        self.assertIn("unavailable: light.boiler", logs.output[-1])

    def test_unknown_member_is_sent_and_confirmed(self) -> None:
        self.register_services(states={"light.boiler": "unknown", "climate.ac": "unknown"})
        result = self._act(action="turn_on", delay_ms=0)
        self.assertEqual(result, {"confirmed": NIGHT, "failed": [], "unavailable": []})
        self.assertEqual(self._called(), NIGHT)

    def test_hanging_call_is_a_miss_and_retried_while_the_others_confirm(self) -> None:
        self.services.hangs["light.boiler"] = 1
        states_at_retry: list[dict] = []
        self.services.on_call["light.boiler"] = lambda: states_at_retry.append(
            {e: self.hass.states.get(e).state for e in NIGHT}
        )
        result = asyncio.run(self._guarded(action="turn_on", delay_ms=0))
        self.assertEqual(result["confirmed"], NIGHT)
        self.assertEqual(self._called(), NIGHT + ["light.boiler"])
        # The others were confirmed while the light's first call hung.
        self.assertEqual(
            states_at_retry[-1],
            {"switch.boiler": "on", "light.boiler": "off", "climate.ac": "heat"},
        )

    def test_target_state_per_domain_and_action(self) -> None:
        cases = [
            # (action, states before, reported states, failed members)
            ("turn_on", {}, {}, []),  # climate reports heat: that is on
            ("turn_on", {}, {"climate.ac": "cool"}, []),
            # Any on state of a switch control, such as a media player's idle.
            ("turn_on", {}, {"light.boiler": "idle"}, []),
            ("turn_on", {}, {"light.boiler": "off", "climate.ac": "off"}, ["light.boiler", "climate.ac"]),
            ("turn_off", {"switch.boiler": "on", "light.boiler": "on", "climate.ac": "heat"}, {}, []),
            ("turn_off", {"climate.ac": "heat"}, {"climate.ac": "cool"}, ["climate.ac"]),
            # Toggle aims for the opposite of each member's own state.
            ("toggle", {"switch.boiler": "on", "climate.ac": "heat"}, {}, []),
            ("toggle", {"switch.boiler": "on"}, {"switch.boiler": "on", "light.boiler": "off"}, ["switch.boiler", "light.boiler"]),
        ]
        for action, before, reported, failed in cases:
            with self.subTest(action=action, before=before, reported=reported):
                self.register_services(states=before)
                self.services.reports = reported
                result = self._act(action=action, delay_ms=0, retries=0)
                self.assertEqual(result["failed"], failed)
                self.assertEqual(
                    result["confirmed"], [e for e in NIGHT if e not in failed]
                )

    def test_toggle_on_a_member_unavailable_at_the_start_fails_without_a_guess(self) -> None:
        self.register_services(states={"light.boiler": "unavailable"})
        self.services.on_call["switch.boiler"] = lambda: self.tracker.change(
            "light.boiler", "on"
        )
        result = self._act(action="toggle", delay_ms=0)
        self.assertEqual(result["failed"], ["light.boiler"])
        self.assertNotIn("light.boiler", self._called())

    def test_without_verify_each_member_is_called_once_unchecked(self) -> None:
        self.register_services(failing={"climate.ac"})
        self.services.drops["light.boiler"] = math.inf
        result = self._act(action="turn_on", delay_ms=0, verify=False)
        self.assertEqual(self._called(), NIGHT)
        self.assertEqual(result["failed"], ["climate.ac"])
        self.assertEqual(self.tracker.tracked, [])

    def test_cancelling_the_call_stops_waits_and_retries(self) -> None:
        self.services.drops["light.boiler"] = math.inf

        async def scenario() -> None:
            task = asyncio.create_task(
                self._handle(
                    "group_action", grouping="power", group="night", action="turn_on", delay_ms=0
                )
            )
            # Cancelled as the last member is sent: during the light's first window.
            self.services.on_call["climate.ac"] = task.cancel
            with self.assertRaises(asyncio.CancelledError):
                await task

        asyncio.run(scenario())
        self.assertEqual(self.tracker.removed, self.tracker.tracked)
        self.assertEqual(self._called(), NIGHT)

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
        self.hass.states.set("light.porch", FakeState("on"))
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
