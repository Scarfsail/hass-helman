"""One power command, sent to an entity until its state confirms it.

The shared part of ``helman.group_action`` (:mod:`.group_services`) and the house
modes' device switching (:mod:`.house_mode_devices`). Which entities to send to,
and what to do with a missing or unavailable one, is each caller's decision.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN

from .controllables.config import is_switch_on
from .scheduling.actuation import ScheduleActuator

if TYPE_CHECKING:
    from homeassistant.core import Context, HomeAssistant

_LOGGER = logging.getLogger(__name__)

# How long one attempt, an entity's send and its report of the target state,
# may take. The slowest confirmation measured on a Zigbee2MQTT group took 3.5 s.
CONFIRM_TIMEOUT_S = 5
#: How many more times a command that was not confirmed is sent.
DEFAULT_RETRIES = 2
# States that say nothing about whether the entity is on.
NO_STATE = (STATE_UNAVAILABLE, STATE_UNKNOWN)

TURN_ON = "turn_on"
TURN_OFF = "turn_off"


def ungated_sender(hass: HomeAssistant) -> Callable[..., Awaitable[None]]:
    """``send(entity_id, service, context=None)`` that ignores the schedule execution flag.

    For commands that come from the user's own automation or house mode, not
    from a schedule.
    """
    actuator = ScheduleActuator(hass, is_execution_enabled=lambda: True)

    async def send(entity_id: str, service: str, context: Context | None = None) -> None:
        await actuator.async_call(
            entity_id.split(".", 1)[0], service, {"entity_id": entity_id}, context=context
        )

    return send


def read_state(hass: HomeAssistant, entity_id: str) -> str | None:
    current = hass.states.get(entity_id)
    return None if current is None else current.state


def in_target(entity_id: str, target: str, state: str | None) -> bool:
    """Whether an entity showing ``state`` is where ``target`` sends it.

    ``turn_on`` means a switch control's on state (:func:`is_switch_on`), or
    for a climate any state but ``off``; ``turn_off`` means ``off``.
    """
    if target == TURN_OFF:
        return state == "off"
    if entity_id.startswith("climate."):
        return state not in (None, *NO_STATE, "off")
    return is_switch_on(state)


async def async_attempt(
    send: Callable[[str, str], Awaitable[None]], entity_id: str, service: str
) -> bool:
    """Whether ``send(entity_id, service)`` returned; one that raised is logged."""
    try:
        await send(entity_id, service)
    except Exception:
        _LOGGER.exception("%s failed for %s", service, entity_id)
        return False
    return True


async def async_send_and_verify(
    hass: HomeAssistant,
    send: Callable[[str, str], Awaitable[None]],
    entity_id: str,
    target: str,
    *,
    changed: asyncio.Event,
    retries: int,
    first: str | None = None,
    settle: bool = False,
    before_attempt: Callable[[int], bool] | None = None,
) -> bool:
    """Send ``target`` to one entity until it is confirmed; whether it was.

    ``changed`` is set by the caller's listener on every state change of the
    entity. An attempt is the send plus the wait for the target state, inside
    one ``CONFIRM_TIMEOUT_S`` window from that send; a call that hangs is
    cancelled when the window ends. A window that ends without the target
    state, or a call that raised, is a miss and is retried at once, until there
    were ``retries + 1`` attempts. ``first`` is the service of the first attempt
    when it is not ``target`` itself (a toggle): a late report must not make a
    retry flip the entity back.

    With ``settle`` an earlier command may still be under way, so the entity is
    confirmed only by showing the target state when the window ends, even if
    the call raised. A caller can stop before any send by returning False
    from ``before_attempt`` (the first attempt is numbered zero).
    """
    for attempt in range(retries + 1):
        if before_attempt is not None and not before_attempt(attempt):
            return False
        try:
            async with asyncio.timeout(CONFIRM_TIMEOUT_S):
                returned = await async_attempt(
                    send, entity_id, first if first and attempt == 0 else target
                )
                if not returned and not settle:
                    continue
                while settle or not in_target(entity_id, target, read_state(hass, entity_id)):
                    changed.clear()
                    await changed.wait()
        except TimeoutError:
            if not (settle and in_target(entity_id, target, read_state(hass, entity_id))):
                continue
        return True
    return False
