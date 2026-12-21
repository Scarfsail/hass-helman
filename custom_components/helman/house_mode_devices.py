"""Switching devices off and on as the house mode changes (#881).

A device's ``off_in_modes`` lists the modes it is off in, and a mode's
``also_off_from`` adds the devices of other modes; it is on in every other
one. A changed mode gives every assigned device the new mode's state, Off
commands first. Each device stays *pending* until its state confirms the
command, across restarts and reloads; a confirmed one is never corrected.

Everything is keyed by the control entity, which several devices may share.
"""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from collections.abc import Callable, Coroutine, Iterable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.event import async_track_state_change_event

from .config_read import read_mapping
from .const import HOUSE_MODE_SWITCH_DELAY_MS_DEFAULT
from .consumption_forecast_builder import read_house_modes
from .controllables.config import (
    device_off_in_modes,
    iter_devices,
    mode_control_entity,
    peek_controllable_id,
)
from .house_modes import expand_off_modes
from .verified_send import (
    DEFAULT_RETRIES,
    NO_STATE,
    TURN_OFF,
    TURN_ON,
    async_send_and_verify,
    in_target,
    read_state,
    ungated_sender,
)

if TYPE_CHECKING:
    from .storage import HouseModeDevicesStore

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class _Control:
    """One control entity a house mode may switch, and the devices it controls."""

    device_ids: tuple[str, ...]
    #: Every mode it is off in, through another one included. Empty: Helman
    #: leaves the devices alone.
    off_in: frozenset[str]
    depth: int
    position: int


@dataclass
class _Pending:
    """A control that has not confirmed the state the current mode gives it."""

    target: str
    #: An earlier command may still be under way, so showing the target state
    #: is not enough (see :func:`async_send_and_verify`).
    settle: bool = False
    #: All attempts were used up.
    failed: bool = False
    #: It reports no usable state.
    away: bool = False
    #: It came back from that during the current attempts.
    returned: bool = False


def _read_controls(config: Mapping[str, Any]) -> dict[str, _Control]:
    """Every control a house mode could switch by entity id, assigned or not."""
    modes = read_house_modes(config)
    controls: dict[str, _Control] = {}
    depths: dict[int, int] = {}
    for position, (device, parent) in enumerate(iter_devices(config)):
        depth = depths[id(device)] = 0 if parent is None else depths[id(parent)] + 1
        entity_id, device_id = mode_control_entity(device), peek_controllable_id(device)
        if entity_id is None or device_id is None:
            continue
        known = controls.get(entity_id)
        controls[entity_id] = (
            _Control(
                (device_id,),
                frozenset(expand_off_modes(device_off_in_modes(device), modes)),
                depth,
                position,
            )
            if known is None
            else _Control(
                (*known.device_ids, device_id), known.off_in, known.depth, known.position
            )
        )
    return controls


def _read_delay_seconds(config: Mapping[str, Any]) -> float:
    house = read_mapping(read_mapping(config.get("energy_nodes")).get("house"))
    delay_ms = house.get("mode_switch_delay_ms")
    return (HOUSE_MODE_SWITCH_DELAY_MS_DEFAULT if delay_ms is None else delay_ms) / 1000


class HouseModeDevices:
    """Gives the assigned devices the state the current house mode asks for.

    A change of mode computes every target at once and replaces the run under
    way: :meth:`_apply` never awaits. A run is a queue of controls: one pump task
    starts them apart by the configured delay, and each is then sent, confirmed
    and retried in a task of its own. A device that comes back, or *Try again*,
    puts its control into the same queue.
    """

    def __init__(
        self,
        hass: HomeAssistant,
        store: HouseModeDevicesStore,
        *,
        read_config: Callable[[], Mapping[str, Any]],
        read_mode: Callable[[], str],
        on_changed: Callable[[], None],
    ) -> None:
        self._hass = hass
        self._store = store
        self._read_config = read_config
        self._read_mode = read_mode
        #: Called when ``enabled`` or ``progress`` may have changed.
        self._on_changed = on_changed
        self._send = ungated_sender(hass)
        self.enabled = True

        self._controls: dict[str, _Control] = {}
        self._delay = 0.0
        # What is stored: the mode last applied (None: apply the next in full),
        # the controls it keeps off, the ones not confirmed yet, and those sent
        # a command that was never confirmed.
        self._recorded = False
        self._mode: str | None = None
        self._off: set[str] = set()
        self._pending: dict[str, _Pending] = {}
        self._unconfirmed: set[str] = set()

        self._started = False
        self._unloaded = False
        self._stopped = False
        self._switch_lock = asyncio.Lock()
        self._requested_enabled: bool | None = None
        self._replaced: set[str] = set()
        self._unsubscribe: Callable[[], None] | None = None
        self._queue: set[str] = set()
        self._pump: asyncio.Task[None] | None = None
        self._last_start = float("-inf")
        #: The controls being sent or confirmed, with the event of a state change.
        self._active: dict[str, asyncio.Event] = {}
        self._tasks: set[asyncio.Task[None]] = set()
        #: How many devices the current run has per target.
        self._run_totals: Counter[str] = Counter()
        self._dirty = False
        self._saver: asyncio.Task[Exception | None] | None = None

    async def async_load(self) -> None:
        config = self._read_config()
        self._controls = _read_controls(config)
        self._delay = _read_delay_seconds(config)
        stored = await self._store.async_load()
        if stored is None:
            return
        self._recorded = True
        self.enabled = stored["enabled"]
        self._mode = stored["mode"]
        # A device that was deleted, became schedulable or has another control
        # is forgotten here. Record a replacement control without treating it
        # as newly assigned on this startup.
        recorded = stored["off"] | {
            e: item["device_ids"] for e, item in stored["pending"].items()
        }
        previous = {device_id: e for e, ids in recorded.items() for device_id in ids}
        self._replaced = {
            entity_id
            for entity_id, control in self._controls.items()
            if all(
                previous.get(device_id, entity_id) != entity_id for device_id in control.device_ids
            )
        }
        self._off = {
            entity_id
            for entity_id, device_ids in stored["off"].items()
            if self._is_kept(entity_id, device_ids)
        }
        self._pending = {
            entity_id: _Pending(item["target"])
            for entity_id, item in stored["pending"].items()
            if self._is_kept(entity_id, item["device_ids"])
        }
        self._unconfirmed = self._pending.keys() & stored["unconfirmed"]

    def _is_kept(self, entity_id: str, device_ids: Iterable[str]) -> bool:
        control = self._controls.get(entity_id)
        return control is not None and not set(device_ids).isdisjoint(control.device_ids)

    async def async_start(self) -> None:
        """Catch up with the mode and the config, once Home Assistant has started."""
        if self._unloaded:
            return
        # Before any state is read, so that no report is missed.
        self._unsubscribe = async_track_state_change_event(
            self._hass,
            [
                entity_id
                for entity_id, control in self._controls.items()
                if control.off_in or entity_id in self._off or entity_id in self._pending
            ],
            self._on_state_changed,
        )
        self._started = True
        if not self._recorded:
            self._recorded = True
            self._mode = self._read_mode()
            self._off = self._kept_off(self._mode)
            self._save()
        elif self._running:
            self._apply()
        elif not self.enabled:
            self._save()

    @property
    def _running(self) -> bool:
        return (
            self._started and self.enabled and not self._stopped and self._requested_enabled is None
        )

    @callback
    def async_stop_for_reload(self) -> bool:
        """Stop dispatch immediately, before storing config or unloading platforms."""
        if self._stopped:
            return False
        self._stopped = True
        self._cancel()
        return True

    @callback
    def async_resume(self) -> None:
        """A save or unload failed and the current config still applies."""
        self._stopped = False
        if self._running:
            self._apply()

    async def async_unload(self) -> None:
        """Stop, leaving in the store what is still to be done."""
        self._unloaded = True
        self._started = False
        if self._unsubscribe is not None:
            self._unsubscribe()
            self._unsubscribe = None
        cancelled = self._cancel()
        if cancelled:
            await asyncio.gather(*cancelled, return_exceptions=True)
        await self._async_saved()

    @callback
    def async_mode_changed(self) -> None:
        """The current mode is another one. Ignored until :meth:`async_start` ran."""
        if self._running:
            self._apply()

    async def async_set_enabled(self, enabled: bool) -> None:
        """Pause, or resume by applying the current mode to all assigned devices."""
        async with self._switch_lock:
            if enabled == self.enabled:
                return
            self._requested_enabled = enabled
            self._cancel()
            self._save()
            try:
                if (error := await self._async_saved()) is not None:
                    raise HomeAssistantError(str(error)) from error
                self.enabled = enabled
                if enabled:
                    self._recorded = True
                    self._mode = None
                    self._replaced.clear()
            finally:
                self._requested_enabled = None
                if self._running:
                    self._apply()
                else:
                    self._on_changed()

    @callback
    def async_retry(self) -> None:
        """Try the devices that did not switch again."""
        if self._running:
            self._save()
            self._enqueue(entity_id for entity_id in self._pending if not self._is_busy(entity_id))
            self._on_changed()

    @property
    def progress(self) -> dict[str, Any]:
        """The run under way, and the devices that did not switch.

        ``waiting`` devices report no state, ``failed`` ones used up their
        attempts. ``totals`` is how many devices the mode turns off and on.
        """
        pending = self._pending if self.enabled else {}

        def count(entity_ids: Iterable[str]) -> Counter[str]:
            counts: Counter[str] = Counter()
            for entity_id in entity_ids:
                counts[pending[entity_id].target] += len(self._controls[entity_id].device_ids)
            return counts

        def devices(entity_ids: Iterable[str]) -> list[dict[str, str]]:
            return [
                {"device_id": device_id, "target": pending[entity_id].target}
                for entity_id in sorted(entity_ids, key=self._order)
                for device_id in self._controls[entity_id].device_ids
            ]

        left = count(entity_id for entity_id in pending if self._is_busy(entity_id))
        target = next((target for target in (TURN_OFF, TURN_ON) if left[target]), None)
        idle = [entity_id for entity_id in pending if not self._is_busy(entity_id)]
        totals = Counter(
            {
                TURN_OFF: sum(len(self._controls[e].device_ids) for e in self._off),
                TURN_ON: sum(
                    len(control.device_ids)
                    for entity_id, control in self._controls.items()
                    if entity_id not in self._off and (control.off_in or entity_id in pending)
                ),
            }
        )
        return {
            "progress": None
            if target is None
            else {
                "target": target,
                "done": self._run_totals[target] - left[target],
                "total": self._run_totals[target],
            },
            "waiting": devices(e for e in idle if not pending[e].failed),
            "failed": devices(e for e in idle if pending[e].failed),
            "totals": dict(totals),
        }

    # --- targets -------------------------------------------------------------

    def _kept_off(self, mode: str) -> set[str]:
        return {e for e, control in self._controls.items() if mode in control.off_in}

    @callback
    def _apply(self) -> None:
        """Compare the mode with what is recorded, and start over with what that asks for.

        Another mode decides every assigned device; the same one only those the
        config now newly keeps off. Both continue with the pending ones and turn
        on what the mode no longer keeps off, assigned or not.
        """
        mode = self._read_mode()
        off = self._kept_off(mode)
        targets = self._pending.keys() | (self._off - off)
        if mode != self._mode:
            targets |= {e for e, control in self._controls.items() if control.off_in}
        else:
            targets |= off - self._off
        targets -= self._replaced
        self._replaced.clear()
        self._cancel()
        self._mode = mode
        self._off = off
        self._pending = {
            entity_id: _Pending(
                TURN_OFF if entity_id in off else TURN_ON,
                settle=entity_id in self._unconfirmed,
            )
            for entity_id in targets
        }
        self._save()
        self._enqueue(targets)
        self._on_changed()

    def _order(self, entity_id: str) -> tuple[int, int, int]:
        """Off before On; children before their parents for Off, after them for On."""
        control = self._controls[entity_id]
        if self._pending[entity_id].target == TURN_OFF:
            return (0, -control.depth, control.position)
        return (1, control.depth, control.position)

    # --- the run -------------------------------------------------------------

    def _is_busy(self, entity_id: str) -> bool:
        return entity_id in self._queue or entity_id in self._active

    @callback
    def _enqueue(self, entity_ids: Iterable[str]) -> None:
        entity_ids = list(entity_ids)
        if not self._queue and not self._active:
            self._run_totals.clear()
        for entity_id in entity_ids:
            self._run_totals[self._pending[entity_id].target] += len(
                self._controls[entity_id].device_ids
            )
        self._queue.update(entity_ids)
        if self._queue and (self._pump is None or self._pump.done()):
            self._pump = self._create_task(self._async_pump(), "helman house mode devices")

    def _create_task(self, coro: Coroutine[Any, Any, None], name: str) -> asyncio.Task[None]:
        # Not eager: a command that changes the mode itself must find its own
        # task already known to ``_cancel``.
        return self._hass.async_create_background_task(coro, name, eager_start=False)

    @callback
    def _cancel(self) -> list[asyncio.Task[None]]:
        """Stop the run. What was sent stays in ``_unconfirmed``."""
        tasks = [*self._tasks]
        if self._pump is not None:
            tasks.append(self._pump)
            self._pump = None
        for task in tasks:
            task.cancel()
        self._queue.clear()
        prepared = self._active.keys() - self._unconfirmed
        self._active.clear()
        if prepared:
            # Drop markers for commands prepared but not yet dispatched.
            self._save()
        return tasks

    async def _async_pump(self) -> None:
        # The store has to know what is pending before the first command.
        if await self._async_saved() is not None:
            self._fail_queue()
            return
        while self._queue:
            await asyncio.sleep(
                max(0.0, self._last_start + self._delay - self._hass.loop.time())
            )
            if not self._queue:
                return
            entity_id = min(self._queue, key=self._order)
            self._queue.discard(entity_id)
            if await self._async_start_device(entity_id):
                self._last_start = self._hass.loop.time()
            else:
                self._on_changed()

    def _fail_queue(self) -> None:
        for entity_id in self._queue:
            self._pending[entity_id].failed = True
        self._queue.clear()
        self._on_changed()

    async def _async_start_device(self, entity_id: str) -> bool:
        """Send a control its command, unless its state now says otherwise."""
        pending = self._pending[entity_id]
        state = read_state(self._hass, entity_id)
        pending.failed = pending.returned = False
        pending.away = state is None or state in NO_STATE
        if pending.away:
            return False
        if not pending.settle and in_target(entity_id, pending.target, state):
            self._retire(entity_id)
            return False
        # Persist the marker before dispatch, even if HA stops without unload.
        self._active[entity_id] = changed = asyncio.Event()
        self._save()
        error = await self._async_saved()
        if self._active.get(entity_id) is not changed:
            return False
        if error is not None:
            del self._active[entity_id]
            pending.failed = True
            self._fail_queue()
            return False
        task = self._create_task(
            self._async_switch(entity_id, pending, changed), f"helman switch {entity_id}"
        )
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return True

    async def _async_switch(
        self, entity_id: str, pending: _Pending, changed: asyncio.Event
    ) -> None:
        sent = False

        def before_attempt(attempt: int) -> bool:
            nonlocal sent
            if self._active.get(entity_id) is not changed:
                return False
            state = read_state(self._hass, entity_id)
            pending.away = state is None or state in NO_STATE
            if pending.away:
                return False
            if (attempt or not pending.settle) and in_target(entity_id, pending.target, state):
                self._retire(entity_id)
                self._on_changed()
                return False
            sent = True
            self._unconfirmed.add(entity_id)
            return True

        confirmed = await async_send_and_verify(
            self._hass,
            self._send,
            entity_id,
            pending.target,
            changed=changed,
            retries=DEFAULT_RETRIES,
            settle=pending.settle,
            before_attempt=before_attempt,
        )
        if self._active.get(entity_id) is not changed:
            # The command itself changed the mode: a new run has taken over.
            return
        del self._active[entity_id]
        if confirmed:
            self._retire(entity_id)
        else:
            if not pending.away:
                _LOGGER.warning(
                    "House mode '%s': %s did not confirm %s", self._mode, entity_id, pending.target
                )
            # Keep the forced send if the device vanished before its first attempt.
            if sent:
                pending.settle = False
                self._unconfirmed.discard(entity_id)
            self._save()
            if pending.returned and not pending.away:
                self._enqueue([entity_id])
            else:
                pending.failed = not pending.away
        self._on_changed()

    @callback
    def _retire(self, entity_id: str) -> None:
        self._queue.discard(entity_id)
        self._active.pop(entity_id, None)
        del self._pending[entity_id]
        self._unconfirmed.discard(entity_id)
        self._save()

    @callback
    def _on_state_changed(self, event: Event) -> None:
        entity_id = event.data["entity_id"]
        pending = self._pending.get(entity_id)
        if pending is None or not self._running:
            return
        active = self._active.get(entity_id)
        if active is not None:
            active.set()
        new_state = event.data["new_state"]
        state = None if new_state is None else new_state.state
        if state is None or state in NO_STATE:
            pending.away, pending.failed = True, False
        else:
            came_back, pending.away = pending.away, False
            if not pending.settle and in_target(entity_id, pending.target, state):
                self._retire(entity_id)
                self._on_changed()
                return
            if active is not None:
                pending.returned |= came_back
            elif came_back and entity_id not in self._queue:
                self._enqueue([entity_id])
            else:
                return
        if active is None:
            self._on_changed()

    # --- the store -----------------------------------------------------------

    @callback
    def _save(self) -> None:
        """Write the current document, in a task no cancelled run takes along."""
        self._dirty = True
        if self._saver is None or self._saver.done():
            self._saver = self._hass.async_create_task(self._async_save())

    async def _async_save(self) -> Exception | None:
        while self._dirty:
            self._dirty = False
            try:
                await self._store.async_save(self._document())
            except Exception as err:
                _LOGGER.exception("Could not store the house mode's devices")
                if not self._dirty:
                    return err
        return None

    async def _async_saved(self) -> Exception | None:
        while self._saver is not None and not self._saver.done():
            await asyncio.shield(self._saver)
        return self._saver.result() if self._saver is not None else None

    def _document(self) -> dict[str, Any]:
        def device_ids(entity_id: str) -> list[str]:
            return list(self._controls[entity_id].device_ids)

        return {
            "enabled": self.enabled if self._requested_enabled is None else self._requested_enabled,
            "mode": None if self._requested_enabled else self._mode,
            "off": {entity_id: device_ids(entity_id) for entity_id in sorted(self._off)},
            "pending": {
                entity_id: {
                    "target": self._pending[entity_id].target,
                    "device_ids": device_ids(entity_id),
                }
                for entity_id in sorted(self._pending)
            },
            "unconfirmed": sorted(self._unconfirmed | self._active.keys()),
        }
