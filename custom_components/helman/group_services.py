"""HA services that let automations act on a helman device group.

``helman.get_group_entities`` lists a group's entities; ``helman.group_action``
turns them on, off or toggles them, and by default checks that each one reached
the target state, retrying the ones that did not. A group's entities are its direct members'
running signals (:func:`.controllables.config.group_member_entities`); a member
without one is logged and reported, never silently dropped.

The config is read fresh on every call, so an edit in the config editor applies
at once. The ``grouping`` and ``group`` fields offer the configured ids in a
dropdown that still takes typed text; :func:`async_update_group_service_schemas`
refreshes it when the config is saved.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from typing import Any

import voluptuous as vol
from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import (
    Event,
    HomeAssistant,
    ServiceCall,
    SupportsResponse,
    callback,
)
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.helpers.service import async_set_service_schema
from homeassistant.util.yaml import load_yaml_dict

from .const import DOMAIN
from .controllables.config import (
    group_exists,
    group_member_entities,
    is_switch_on,
    read_groupings,
)
from .scheduling.actuation import ScheduleActuator
from .vendors import resolve_vendor_config
from .ws_common import loaded_coordinator

_LOGGER = logging.getLogger(__name__)

SERVICE_GET_GROUP_ENTITIES = "get_group_entities"
SERVICE_GROUP_ACTION = "group_action"
GROUP_ACTIONS = ("turn_on", "turn_off", "toggle")
# How long one round waits for its members to report the target state. The
# slowest confirmation measured on a Zigbee2MQTT group took 3.5 s.
CONFIRM_TIMEOUT_S = 5
# How long, from the start of a call, members that are unavailable are waited
# for. A Zigbee device rejoining after its router lost power took about 90 s.
UNAVAILABLE_WAIT_S = 120
_NOT_AVAILABLE = (None, STATE_UNAVAILABLE, STATE_UNKNOWN)

_GROUP_FIELDS = {
    vol.Required("grouping"): vol.All(cv.string, vol.Length(min=1)),
    vol.Required("group"): vol.All(cv.string, vol.Length(min=1)),
}
GET_GROUP_ENTITIES_SCHEMA = vol.Schema(_GROUP_FIELDS)
GROUP_ACTION_SCHEMA = vol.Schema(
    {
        **_GROUP_FIELDS,
        vol.Required("action"): vol.In(GROUP_ACTIONS),
        vol.Optional("delay_ms", default=500): vol.All(
            vol.Coerce(int), vol.Range(min=0)
        ),
        vol.Optional("continue_on_error", default=True): cv.boolean,
        vol.Optional("verify", default=True): cv.boolean,
        vol.Optional("retries", default=2): vol.All(
            vol.Coerce(int), vol.Range(min=0, max=10)
        ),
    }
)


def active_config(hass: HomeAssistant) -> dict[str, Any]:
    """The loaded entry's runtime config, or a resolved stored config before load."""
    coordinator = loaded_coordinator(hass)
    if coordinator is not None:
        return coordinator.config
    return resolve_vendor_config(hass, hass.data[DOMAIN]["storage"].config)[0]


def _resolve_group(
    hass: HomeAssistant, data: Mapping[str, Any]
) -> tuple[list[str], list[str]]:
    """The group's ``(entity ids, skipped device ids)``; unknown group raises."""
    config = active_config(hass)
    grouping_id, group_id = data["grouping"], data["group"]
    if not group_exists(config, grouping_id, group_id):
        raise ServiceValidationError(
            f"Unknown helman group '{group_id}' in grouping '{grouping_id}'"
        )
    entity_ids, skipped = group_member_entities(config, grouping_id, group_id)
    for device_id in skipped:
        _LOGGER.warning(
            "Device '%s' is in helman group %s/%s but has no switch, charge, "
            "climate or cover control; it is skipped",
            device_id,
            grouping_id,
            group_id,
        )
    return entity_ids, skipped


def _explicit_action(action: str, before_state: str | None) -> str:
    """``action`` as ``turn_on`` or ``turn_off``: a toggle aims for the opposite of ``before_state``."""
    if action == "toggle":
        return "turn_on" if before_state == "off" else "turn_off"
    return action


def _target_matches(
    domain: str, action: str, before_state: str | None, state: str | None
) -> bool:
    """Whether a member showing ``state`` has reached ``action``'s target.

    ``turn_on`` means a switch control's on state (:func:`is_switch_on`), or
    for a climate any state but ``off``; ``turn_off`` means ``off``;
    ``toggle`` means the opposite of ``before_state``, the member's state
    just before the call.
    """
    action = _explicit_action(action, before_state)
    if action == "turn_off":
        return state == "off"
    if domain == "climate":
        return state not in (*_NOT_AVAILABLE, "off")
    return is_switch_on(state)


async def _wait_until(
    changed: asyncio.Event, done: Callable[[], bool], deadline: float
) -> None:
    """Return once ``done()`` holds or the loop clock reaches ``deadline``.

    ``done`` is checked again on every state change that sets ``changed``.
    """
    loop = asyncio.get_running_loop()
    while True:
        changed.clear()
        remaining = deadline - loop.time()
        if done() or remaining <= 0:
            return
        try:
            async with asyncio.timeout(remaining):
                await changed.wait()
        except TimeoutError:
            return


async def _send_and_verify(
    hass: HomeAssistant,
    send: Callable[[dict[str, str]], Awaitable[list[str]]],
    entity_ids: list[str],
    action: str,
    retries: int,
) -> dict[str, list[str]]:
    """Send ``action`` in rounds until each member is confirmed, failed or unavailable.

    Each round sends to the pending members that are available, then waits up to
    ``CONFIRM_TIMEOUT_S`` for all of them together; the next round sends only
    to the misses, until a member has had ``retries + 1`` attempts. A retry of
    a toggle sends the explicit ``turn_on``/``turn_off`` it aims for, so a
    late report cannot make it flip the member back. ``send`` takes each
    member's service and returns the members whose call raised: a failed
    attempt, not waited for. A member with no state at all fails at once. A
    member that is unavailable is not sent; it is waited for until
    ``UNAVAILABLE_WAIT_S`` after the call started, then joins the next round
    with its full attempt budget. Cancelling the call stops everything.
    """
    loop = asyncio.get_running_loop()
    unavailable_deadline = loop.time() + UNAVAILABLE_WAIT_S

    def state(entity_id: str) -> str | None:
        current = hass.states.get(entity_id)
        return None if current is None else current.state

    before = {entity_id: state(entity_id) for entity_id in entity_ids}

    def matches(entity_id: str) -> bool:
        domain = entity_id.split(".", 1)[0]
        return _target_matches(domain, action, before[entity_id], state(entity_id))

    def available(entity_id: str) -> bool:
        return state(entity_id) not in _NOT_AVAILABLE

    # A missing entity cannot come back within the call; a toggle has no
    # target for a member with no state before the call.
    failed = {
        entity_id
        for entity_id in entity_ids
        if before[entity_id] is None
        or (action == "toggle" and before[entity_id] in _NOT_AVAILABLE)
    }
    pending = [entity_id for entity_id in entity_ids if entity_id not in failed]
    confirmed: set[str] = set()
    unavailable: set[str] = set()
    attempts = dict.fromkeys(pending, 0)
    changed = asyncio.Event()

    @callback
    def _on_state_changed(_event: Event) -> None:
        changed.set()

    unsubscribe = async_track_state_change_event(hass, pending, _on_state_changed)
    try:
        while pending:
            ready = [entity_id for entity_id in pending if available(entity_id)]
            if not ready:
                await _wait_until(
                    changed, lambda: any(map(available, pending)), unavailable_deadline
                )
                if not any(map(available, pending)):
                    unavailable.update(pending)
                    break
                continue
            raised = await send(
                {
                    entity_id: action
                    if attempts[entity_id] == 0
                    else _explicit_action(action, before[entity_id])
                    for entity_id in ready
                }
            )
            sent = [entity_id for entity_id in ready if entity_id not in raised]
            await _wait_until(
                changed,
                lambda: all(map(matches, sent)),
                loop.time() + CONFIRM_TIMEOUT_S,
            )
            for entity_id in ready:
                attempts[entity_id] += 1
                if entity_id not in raised and matches(entity_id):
                    confirmed.add(entity_id)
                elif attempts[entity_id] > retries:
                    failed.add(entity_id)
                else:
                    continue
                pending.remove(entity_id)
    finally:
        unsubscribe()
    return {
        name: [entity_id for entity_id in entity_ids if entity_id in members]
        for name, members in (
            ("confirmed", confirmed),
            ("failed", failed),
            ("unavailable", unavailable),
        )
    }


def group_field_selectors(
    config: Mapping[str, Any] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """``(grouping selector, group selector)`` listing the configured ids.

    A field cannot narrow its options by another field, so the group dropdown
    lists every grouping's groups, labelled ``Grouping / Group``. A group id
    used in two groupings is listed once. Typed values stay allowed, so a
    template or a not-yet-saved id still goes through.
    """
    grouping_options: list[dict[str, str]] = []
    group_options: dict[str, dict[str, str]] = {}
    groupings = read_groupings(config)
    for grouping in groupings if isinstance(groupings, list) else []:
        if not isinstance(grouping, Mapping) or not isinstance(grouping.get("id"), str):
            continue
        grouping_label = grouping.get("name") or grouping["id"]
        grouping_options.append({"value": grouping["id"], "label": grouping_label})
        groups = grouping.get("groups")
        for group in groups if isinstance(groups, list) else []:
            if not isinstance(group, Mapping) or not isinstance(group.get("id"), str):
                continue
            group_options.setdefault(
                group["id"],
                {
                    "value": group["id"],
                    "label": f"{grouping_label} / {group.get('name') or group['id']}",
                },
            )

    def select(options: list[dict[str, str]]) -> dict[str, Any]:
        return {"select": {"options": options, "custom_value": True, "mode": "dropdown"}}

    return select(grouping_options), select(list(group_options.values()))


@callback
def async_update_group_service_schemas(hass: HomeAssistant) -> None:
    """Point both services' ``grouping``/``group`` pickers at the current config."""
    domain_data = hass.data[DOMAIN]
    grouping_selector, group_selector = group_field_selectors(
        domain_data["storage"].config
    )
    for service, description in domain_data["group_service_descriptions"].items():
        fields = description["fields"]
        async_set_service_schema(
            hass,
            DOMAIN,
            service,
            {
                **description,
                "fields": {
                    **fields,
                    "grouping": {**fields["grouping"], "selector": grouping_selector},
                    "group": {**fields["group"], "selector": group_selector},
                },
            },
        )


async def async_register_group_services(hass: HomeAssistant) -> None:
    """Register ``helman.get_group_entities`` and ``helman.group_action``."""
    # The command comes from the user's own automation, so the schedule
    # execution gate must not block it.
    actuator = ScheduleActuator(hass, is_execution_enabled=lambda: True)

    async def get_group_entities(call: ServiceCall) -> dict[str, Any]:
        entity_ids, skipped = _resolve_group(hass, call.data)
        return {"entity_ids": entity_ids, "skipped": skipped}

    async def group_action(call: ServiceCall) -> dict[str, list[str]]:
        entity_ids, _skipped = _resolve_group(hass, call.data)
        action = call.data["action"]
        delay_seconds = call.data["delay_ms"] / 1000
        members: list[str] = []
        for entity_id in entity_ids:
            if entity_id.startswith("cover."):
                _LOGGER.info(
                    "helman.group_action: skipping cover entity %s; covers do not take power actions",
                    entity_id,
                )
                continue
            members.append(entity_id)

        async def send(services: dict[str, str]) -> list[str]:
            """Call each entity's service, ``delay_ms`` apart; the ones that raised."""
            raised: list[str] = []
            for index, (entity_id, service) in enumerate(services.items()):
                if index and delay_seconds:
                    await asyncio.sleep(delay_seconds)
                domain = entity_id.split(".", 1)[0]
                try:
                    await actuator.async_call(
                        domain, service, {"entity_id": entity_id}, context=call.context
                    )
                except Exception:
                    _LOGGER.exception(
                        "helman.group_action: %s.%s failed for %s",
                        domain,
                        service,
                        entity_id,
                    )
                    raised.append(entity_id)
            return raised

        if call.data["verify"]:
            result = await _send_and_verify(
                hass, send, members, action, call.data["retries"]
            )
        else:
            # Unchecked, as before verification: a call that did not raise counts.
            raised = await send(dict.fromkeys(members, action))
            result = {
                "confirmed": [e for e in members if e not in raised],
                "failed": raised,
                "unavailable": [],
            }
        failed, unavailable = result["failed"], result["unavailable"]
        if failed or unavailable:
            summary = (
                f"helman.group_action {action} on {call.data['grouping']}/"
                f"{call.data['group']} did not reach the target state; "
                f"failed: {', '.join(failed) or '-'}; "
                f"unavailable: {', '.join(unavailable) or '-'}"
            )
            _LOGGER.warning(summary)
            if not call.data["continue_on_error"]:
                raise HomeAssistantError(summary)
        return result

    hass.services.async_register(
        DOMAIN,
        SERVICE_GET_GROUP_ENTITIES,
        get_group_entities,
        schema=GET_GROUP_ENTITIES_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_GROUP_ACTION,
        group_action,
        schema=GROUP_ACTION_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL,
    )
    # services.yaml stays the source of every field; only the two pickers'
    # options are swapped in from the config.
    hass.data[DOMAIN]["group_service_descriptions"] = await hass.async_add_executor_job(
        load_yaml_dict, str(Path(__file__).parent / "services.yaml")
    )
    async_update_group_service_schemas(hass)
