"""Switching devices off and on as the house mode changes (#881).

A device's ``off_in_modes`` lists the modes it is off in, and a mode's
``also_off_from`` adds the devices of other modes; it is on in every other
one. A changed mode gives every assigned device the new mode's state, but a
device waits for those above and behind it in the device tree: a parent turns
off after its children, and a child is switched after its parent turned on.
Each device stays *pending* until its state confirms the command, across
restarts and reloads; a confirmed one is never corrected.

Everything is keyed by the control entity, which several devices may share.
"""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from collections.abc import Callable, Coroutine, Iterable, Mapping
from contextlib import suppress
from dataclasses import dataclass, replace
from math import inf
from typing import TYPE_CHECKING, Any

from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.event import async_track_state_change_event

from .config_read import read_mapping
from .const import (
    HOUSE_MODE_SWITCH_DELAY_MS_DEFAULT,
    HOUSE_MODE_SWITCH_OFF_PAUSE_S_DEFAULT,
    HOUSE_MODE_SWITCH_ON_PAUSE_S_DEFAULT,
)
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
    #: The controls of the devices above it, at any distance. This, ``depth``
    #: and ``position`` are those of its first device.
    ancestors: frozenset[str]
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
    #: Its one round of attempts is over or it was unavailable: nothing waits
    #: for it any more, though it may still be sent its command.
    released: bool = False
    #: The loop time of the first command for this target, until a round of
    #: attempts ends without confirmation.
    sent_at: float | None = None


@dataclass(frozen=True)
class _Confirmation:
    """A command that was really sent and that the control's state confirmed."""

    target: str
    sent_at: float
    at: float


def _is_missing(state: str | None) -> bool:
    return state is None or state in NO_STATE


def _read_controls(config: Mapping[str, Any]) -> dict[str, _Control]:
    """Every control a house mode could switch by entity id, assigned or not."""
    modes = read_house_modes(config)
    controls: dict[str, _Control] = {}
    depths: dict[int, int] = {}
    #: By device: the controls above its children, its own included.
    above_children: dict[int, frozenset[str]] = {}
    for position, (device, parent) in enumerate(iter_devices(config)):
        depth = depths[id(device)] = 0 if parent is None else depths[id(parent)] + 1
        ancestors = above_children[id(device)] = (
            frozenset() if parent is None else above_children[id(parent)]
        )
        entity_id, device_id = mode_control_entity(device), peek_controllable_id(device)
        if entity_id is None or device_id is None:
            continue
        above_children[id(device)] = ancestors | {entity_id}
        known = controls.get(entity_id)
        controls[entity_id] = (
            _Control(
                (device_id,),
                frozenset(expand_off_modes(device_off_in_modes(device), modes)),
                ancestors,
                depth,
                position,
            )
            if known is None
            else replace(known, device_ids=(*known.device_ids, device_id))
        )
    return controls


def _read_house_number(config: Mapping[str, Any], key: str, default: int) -> int:
    house = read_mapping(read_mapping(config.get("energy_nodes")).get("house"))
    value = house.get(key)
    return default if value is None else value


class HouseModeDevices:
    """Gives the assigned devices the state the current house mode asks for.

    A change of mode computes every target at once and replaces the run under
    way: :meth:`_apply` never awaits. A run is a queue of controls: one pump task
    starts those that may start (:meth:`_may_start_at`) apart by the configured
    delay, and each is then sent, confirmed and retried in a task of its own. A
    device that comes back, or *Try again*, puts its control into the same queue.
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
        self._delay = self._off_pause = self._on_pause = 0.0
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
        #: Something changed that may let a queued control start.
        self._wake = asyncio.Event()
        #: The last confirmed command of each control, and the loop time at which
        #: it came back from no usable state, until it goes away again.
        self._confirmed: dict[str, _Confirmation] = {}
        self._returned_at: dict[str, float] = {}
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
        self._delay = (
            _read_house_number(config, "mode_switch_delay_ms", HOUSE_MODE_SWITCH_DELAY_MS_DEFAULT)
            / 1000
        )
        self._off_pause = _read_house_number(
            config, "mode_switch_off_pause_s", HOUSE_MODE_SWITCH_OFF_PAUSE_S_DEFAULT
        )
        self._on_pause = _read_house_number(
            config, "mode_switch_on_pause_s", HOUSE_MODE_SWITCH_ON_PAUSE_S_DEFAULT
        )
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
            idle = [entity_id for entity_id in self._pending if not self._is_busy(entity_id)]
            for entity_id in idle:
                self._pending[entity_id].released = False
            self._enqueue(idle)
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
        on what the mode no longer keeps off, assigned or not. A pause under way
        goes on, unless its control is now to do the opposite.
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
        self._confirmed = {
            entity_id: confirmed
            for entity_id, confirmed in self._confirmed.items()
            if (confirmed.target == TURN_OFF) == (entity_id in off)
        }
        previous, self._pending = self._pending, {}
        for entity_id in targets:
            pending = self._pending[entity_id] = _Pending(
                TURN_OFF if entity_id in off else TURN_ON,
                settle=entity_id in self._unconfirmed,
            )
            before = previous.get(entity_id)
            if before is not None and before.target == pending.target:
                pending.sent_at = before.sent_at
        self._save()
        self._enqueue(targets)
        self._on_changed()

    def _order(self, entity_id: str) -> tuple[bool, int, int, int]:
        """The preference among controls that may start: Off before On.

        Children come before their parents for Off, after them for On. Released
        ones come last, so that one that keeps returning cannot hold up the rest.
        """
        control, pending = self._controls[entity_id], self._pending[entity_id]
        if pending.target == TURN_OFF:
            return (pending.released, 0, -control.depth, control.position)
        return (pending.released, 1, control.depth, control.position)

    def _may_start_at(self, entity_id: str) -> float:
        """The loop time from which a queued control may be sent its command.

        Infinite while another one it waits for is not done. It waits for what
        is above it to turn on and, to turn off, for what is behind it to do so.
        """
        at = self._powered_at(entity_id)
        if self._pending[entity_id].target == TURN_OFF:
            for other, control in self._controls.items():
                if entity_id in control.ancestors:
                    at = max(at, self._holds_until(other, TURN_OFF, self._off_pause))
        return at

    def _powered_at(self, entity_id: str) -> float:
        """The loop time from which everything above a control is on and it had time to start.

        One that came back after an ancestor was sent On has started already.
        """
        at = -inf
        returned_at = self._returned_at.get(entity_id, -inf)
        for ancestor in self._controls[entity_id].ancestors:
            confirmed = self._confirmed.get(ancestor)
            started = confirmed is not None and returned_at > confirmed.sent_at
            at = max(at, self._holds_until(ancestor, TURN_ON, 0 if started else self._on_pause))
        return at

    def _holds_until(self, entity_id: str, target: str, pause: float) -> float:
        """The loop time until which a control turning to ``target`` holds others back."""
        pending = self._pending.get(entity_id)
        if (
            pending is not None
            and pending.target == target
            and not pending.released
            and self._is_busy(entity_id)
        ):
            return inf
        confirmed = self._confirmed.get(entity_id)
        if confirmed is None or confirmed.target != target:
            return -inf
        return confirmed.at + pause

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
        self._wake.set()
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
            self._wake.clear()
            self._drop_unavailable()
            if not self._queue:
                return
            now = self._hass.loop.time()
            start_at = {entity_id: self._may_start_at(entity_id) for entity_id in self._queue}
            ready = sorted((e for e, at in start_at.items() if at <= now), key=self._order)
            # One that needs no command needs no spacing, and others may wait for it.
            there = next((entity_id for entity_id in ready if self._is_there(entity_id)), None)
            if there is not None:
                self._retire(there)
                self._on_changed()
                continue
            until = self._last_start + self._delay if ready else min(start_at.values())
            if until > now:
                with suppress(TimeoutError):
                    async with asyncio.timeout_at(None if until == inf else until):
                        await self._wake.wait()
                continue
            entity_id = ready[0]
            self._queue.discard(entity_id)
            if await self._async_start_device(entity_id):
                self._last_start = self._hass.loop.time()
            else:
                self._on_changed()

    def _drop_unavailable(self) -> None:
        """Take what reports no usable state out of the queue, until it returns."""
        gone = [entity_id for entity_id in self._queue if self._is_away(entity_id)]
        if gone:
            self._queue.difference_update(gone)
            for entity_id in gone:
                self._pending[entity_id].failed = False
            self._on_changed()

    def _is_away(self, entity_id: str) -> bool:
        """Whether a pending control has no usable state now. Nothing waits for one that has none."""
        pending = self._pending[entity_id]
        pending.away = _is_missing(read_state(self._hass, entity_id))
        pending.released |= pending.away
        return pending.away

    def _is_there(self, entity_id: str) -> bool:
        """Whether a queued control shows its target state and no earlier command may change it."""
        pending = self._pending[entity_id]
        return not pending.settle and in_target(
            entity_id, pending.target, read_state(self._hass, entity_id)
        )

    def _fail_queue(self) -> None:
        for entity_id in self._queue:
            self._pending[entity_id].failed = True
        self._queue.clear()
        self._on_changed()

    async def _async_start_device(self, entity_id: str) -> bool:
        """Send a control its command; whether that is under way."""
        pending = self._pending[entity_id]
        pending.failed = pending.returned = False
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
            if self._is_away(entity_id):
                return False
            if (attempt or not pending.settle) and in_target(
                entity_id, pending.target, read_state(self._hass, entity_id)
            ):
                self._retire(entity_id)
                self._on_changed()
                return False
            sent = True
            if pending.sent_at is None:
                pending.sent_at = self._hass.loop.time()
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
                pending.sent_at = None
                self._unconfirmed.discard(entity_id)
            self._save()
            pending.released = True
            self._wake.set()
            if pending.returned and not pending.away:
                self._enqueue([entity_id])
            else:
                pending.failed = not pending.away
        self._on_changed()

    @callback
    def _retire(self, entity_id: str) -> None:
        self._queue.discard(entity_id)
        self._active.pop(entity_id, None)
        pending = self._pending.pop(entity_id)
        # Only a command that was sent needs a pause after it, and a released
        # control's Off holds nothing back any more.
        if entity_id in self._unconfirmed and not (
            pending.released and pending.target == TURN_OFF
        ):
            self._confirmed[entity_id] = _Confirmation(
                pending.target, pending.sent_at, self._hass.loop.time()
            )
        self._unconfirmed.discard(entity_id)
        self._wake.set()
        self._save()

    @callback
    def _on_state_changed(self, event: Event) -> None:
        entity_id = event.data["entity_id"]
        old, state = (
            None if item is None else item.state
            for item in (event.data["old_state"], event.data["new_state"])
        )
        active = self._active.get(entity_id)
        now = self._hass.loop.time()
        # Read before a return is noted, which may end the pause.
        powered = self._powered_at(entity_id) <= now
        if _is_missing(state):
            self._returned_at.pop(entity_id, None)
        elif _is_missing(old):
            self._returned_at[entity_id] = now
        pending = self._pending.get(entity_id)
        if pending is None or not self._running:
            return
        self._wake.set()
        if active is not None:
            active.set()
        if _is_missing(state):
            pending.away, pending.failed, pending.released = True, False, True
        else:
            came_back, pending.away = pending.away, False
            # What waits for power is queued instead: its first report can be the old state.
            waits = active is None and (came_back or entity_id in self._queue)
            if (
                not pending.settle
                and (powered or not waits)
                and in_target(entity_id, pending.target, state)
            ):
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
