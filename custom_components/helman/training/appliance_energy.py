from __future__ import annotations

import hashlib
import logging
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, tzinfo
from typing import TYPE_CHECKING, Any

from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from .. import shared_meter_fit as recorder
from ..const import DEFAULT_HISTORY_LOOKBACK_DAYS
from ..controllables.config import (
    device_energy_entity,
    device_power_entity,
    is_active_state,
    is_estimated,
    iter_devices,
    peek_controllable_id,
    read_shared_meters,
    running_active_states,
    running_signal,
    share_energy_entity_id,
    shared_member_ids,
)
from ..recorder_slot_energy import _states_within
from ..shared_meter_split import usable_members
from ..shared_meter_steps import (
    MIN_EVIDENCE,
    idle_power_w,
    known_spans,
    learn_from_steps,
    own_power_pieces,
    read_member,
)
from ..storage import TrainingArtifactsStore
from .device_stats import local_midnights, metered_record, power_pieces

if TYPE_CHECKING:
    from ..appliances.climate_appliance import ClimateApplianceRuntime
    from ..appliances.generic_appliance import GenericApplianceRuntime

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class SharedMeterMember:
    """One device behind a shared meter, as the split needs to see it.

    Whatever its projection strategy, and whether or not it is schedulable: a
    ``fixed`` or passive member learns nothing, but it still runs, so it still
    takes its share of the meter while it does.
    """

    controllable_id: str
    entity_id: str
    active_states: tuple[str, ...]

    @classmethod
    def for_signal(
        cls, controllable_id: str, entity_id: str, activity: str
    ) -> SharedMeterMember:
        """A member from its running signal: a ``switch`` or a ``climate``."""
        return cls(controllable_id, entity_id, running_active_states(activity))


@dataclass(frozen=True)
class SharedMeter:
    """A meter owner's meterless children, and the sub-meters beside them."""

    members: tuple[SharedMeterMember, ...]
    #: The owner's children with a meter of their own. The members split what
    #: is left of the meter once these are subtracted — its own energy.
    metered_children: tuple[str, ...] = ()
    #: The power sensor of each of them, ``None`` for one without.
    metered_children_power: tuple[str | None, ...] = ()
    power_entity_id: str | None = None
    switch_entity_id: str | None = None
    #: Whether nothing else draws from the meter — see ``read_shared_meters``.
    complete: bool = False

    @classmethod
    def from_config(cls, shared: Mapping[str, Any]) -> SharedMeter:
        """One entry of ``read_shared_meters``."""
        return cls(
            members=tuple(
                SharedMeterMember.for_signal(*member) for member in shared["members"]
            ),
            metered_children=tuple(shared["metered_children"]),
            metered_children_power=tuple(shared["metered_children_power"]),
            power_entity_id=shared["power_entity_id"],
            switch_entity_id=shared["switch_entity_id"],
            complete=shared["complete"],
        )

    @property
    def own_power_entities(self) -> tuple[str, ...]:
        """The sensors own power is read from: the owner's, then what to subtract.

        Empty when one of them is missing, since own power is then unknown.
        """
        entities = (self.power_entity_id, *self.metered_children_power)
        return () if None in entities else entities


@dataclass(frozen=True)
class DeviceSubject:
    """One consumer device the job learns a usage record for.

    Every device with its own meter, and every meterless child its parent's
    meter is split among, schedulable or not: each is routed by what it is,
    never by which appliance list it happens to be on.
    """

    #: The card's ``deviceKey``: its energy entity, which its record is read
    #: from -- see ``device_energy_entity``.
    device_key: str
    controllable_id: str | None = None
    power_entity_id: str | None = None
    power_value_type: str = "default"
    #: ``(entity id, "switch" | "climate")`` — see ``running_signal``.
    running_signal: tuple[str, str] | None = None
    lookback_days: int = DEFAULT_HISTORY_LOOKBACK_DAYS
    #: Whether its forecast uses the learned figure, which then goes into
    #: ``data`` under its controllable id.
    history_average: bool = False


@dataclass(frozen=True)
class ApplianceEnergyTrainingRequest:
    """The devices this run learns from, read once per run.

    Every consumer device, not only the ``history_average`` appliances: each
    gets a usage record, and ``history_average`` only decides whether its
    forecast uses the learned figure. Deliberately *not* narrowed to appliances
    an enabled optimizer references either: the estimate feeds the demand
    projection too, which runs for anything with a scheduled action.
    """

    subjects: Sequence[DeviceSubject] = field(default_factory=tuple)
    #: Meter entity id -> the devices drawing from it without a meter of their
    #: own, ``fixed`` and passive ones included: they still count toward the
    #: split.
    shared_meters: Mapping[str, SharedMeter] = field(default_factory=dict)

    @property
    def fingerprint(self) -> str:
        """Identity of the question these records answer.

        Covers what changes the answer: which devices, which entities each one
        reads, how far back, and whether it is on ``history_average``. Not
        ``hourly_energy_kwh`` — that is only the fallback used when an estimate
        is missing, so changing it must not invalidate a perfectly good one.

        Who shares a meter changes the answer too: adding a fourth air
        conditioner to a breaker shrinks the other three's share, even though
        none of their own entities moved. So does a sub-meter added behind it,
        which takes its reading out of what the members split, the sensors and
        the switch the steps are read from, and whether the circuit is complete,
        which decides what may be learned at all.
        """
        # The version retrains once what an older one learned another way.
        parts = ["v3"]
        parts.extend(
            "|".join((
                subject.device_key,
                subject.controllable_id or "",
                subject.power_entity_id or "",
                subject.power_value_type,
                *(subject.running_signal or ("", "")),
                str(subject.lookback_days),
                "history_average" if subject.history_average else "",
            ))
            for subject in sorted(self.subjects, key=lambda item: item.device_key)
        )
        parts.extend(
            "shared|"
            + energy_entity_id
            + "|"
            + ",".join(
                f"{member.controllable_id}={member.entity_id}"
                for member in sorted(
                    shared.members,
                    key=lambda item: (item.controllable_id, item.entity_id),
                )
            )
            + (
                "|minus|" + ",".join(sorted(shared.metered_children))
                if shared.metered_children
                else ""
            )
            + f"|power|{shared.power_entity_id}"
            + f"|{sorted(shared.metered_children_power, key=str)}"
            + f"|switch|{shared.switch_entity_id}|complete|{shared.complete}"
            for energy_entity_id, shared in sorted(self.shared_meters.items())
        )
        return hashlib.sha256("\n".join(parts).encode()).hexdigest()


def read_appliance_energy_training_request(
    config: Mapping[str, Any],
    appliances: Iterable[GenericApplianceRuntime | ClimateApplianceRuntime],
) -> ApplianceEnergyTrainingRequest:
    """Every consumer device the nightly job learns a record for.

    One subject per device with its own meter, and per meterless child its
    parent's meter is split among, schedulable or not; the inverter is no
    consumer. Every subject reads its ``device_energy_entity`` and
    ``device_power_entity`` and is keyed by the former, the card's
    ``deviceKey``. Whether it is ``history_average`` -- and so its
    lookback -- comes from its appliance runtime in ``appliances``, the
    reader the forecast uses; a device that is not one learns over the
    default window.

    Shared meters come from the device tree too, for the power the live split
    shares by: a meter owner's meterless children split its own power, and
    each runs by its own switch or climate entity — a ``fixed`` or passive
    child included, since it still runs and so still divides the meter.
    """
    shared = read_shared_meters(config)
    learners = {
        appliance.id: appliance
        for appliance in appliances
        if appliance.projection.uses_history_average
    }
    shared_ids = shared_member_ids(config)
    subjects: dict[str, DeviceSubject] = {}
    for device, parent in iter_devices(config):
        controllable_id = peek_controllable_id(device)
        if is_estimated(device, parent) and controllable_id not in shared_ids:
            continue
        key = device_energy_entity(device, parent)
        if key is None or key in subjects:
            continue
        learner = learners.get(controllable_id)
        subjects[key] = DeviceSubject(
            device_key=key,
            controllable_id=controllable_id,
            power_entity_id=device_power_entity(device, parent),
            # What the tree builder gives every device's node.
            power_value_type="default",
            running_signal=running_signal(device),
            lookback_days=(
                learner.projection.history_lookback_days
                if learner is not None
                else DEFAULT_HISTORY_LOOKBACK_DAYS
            ),
            history_average=learner is not None,
        )
    return ApplianceEnergyTrainingRequest(
        subjects=tuple(subjects.values()),
        shared_meters={
            energy_entity_id: SharedMeter.from_config(meter_shared)
            for energy_entity_id, meter_shared in shared.items()
        },
    )


class ApplianceEnergyTrainingJob:
    """Learns every consumer device's usage record, and the estimates from it.

    One pass over every device: each entity -- meter, power sensor, running
    signal -- is read once, over the longest window any device needs it for,
    and sliced per device. Each device's record goes under ``devices`` by its
    ``deviceKey`` (see :mod:`.device_stats`); a ``history_average`` device's
    ``on_kwh_per_hour`` is also its forecast estimate, stored in ``data`` by
    controllable id.

    It used to run inline on job #4's quarter-hour cadence *and* inside the
    appliance projection rebuild, which sits on the ``get_forecast`` websocket
    path — so a card refresh could block on a 30-day recorder scan. A 30-day
    average does not move between 10:00 and 10:15, so it belongs here, next to
    the house consumption fit, for exactly the reasons #24 moved that one.

    A meter with devices drawing from it (a parent's meterless children) is
    learned once for all of them, to know each member's power -- see
    :func:`_learn_shared_meter`. The live share sensors split by it, stored by
    meter under ``shared_meters``. Every device's record, a meterless child's
    included, is read from its own energy entity: for a meterless child that
    is its share-energy sensor.

    Never raises for a resolve failure: it records the outcome itself, and the
    failure record is what keeps the previous estimates alive.
    """

    def __init__(
        self,
        hass: HomeAssistant,
        store: TrainingArtifactsStore,
        *,
        read_request: Callable[[], ApplianceEnergyTrainingRequest],
        on_trained: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._hass = hass
        self._store = store
        self._read_request = read_request
        self._on_trained = on_trained

    async def async_train(self) -> str:
        """Resolve and store every record. Returns the ``last_outcome``."""
        # Inside the guard: building the request reads live config and can
        # raise, and a failure there is as much a failed run as a failed read.
        try:
            request = self._read_request()
            if not request.subjects:
                # Recorded rather than skipped silently: the stored fingerprint
                # is what tells startup that "no devices" is the current
                # answer and not a resolve that never ran.
                outcome = "not_configured"
                await self._store.async_record_appliance_energy(
                    data={},
                    fingerprint=request.fingerprint,
                    trained_at=dt_util.now().isoformat(),
                    last_outcome=outcome,
                    failed_appliances={},
                    shared_meters={},
                    devices={},
                )
            else:
                outcome = await self._async_resolve_and_store(request)
        except Exception as err:  # noqa: BLE001 - recorded, not propagated
            _LOGGER.exception("Appliance energy estimate training failed")
            outcome = "training_failed"
            await self._store.async_record_appliance_energy_failure(
                last_outcome=outcome,
                error_reason=str(err) or err.__class__.__name__,
                attempted_at=dt_util.now().isoformat(),
            )

        if self._on_trained is not None:
            await self._on_trained()
        return outcome

    async def _async_resolve_and_store(
        self,
        request: ApplianceEnergyTrainingRequest,
    ) -> str:
        reference_time = dt_util.now()
        local_tz = dt_util.as_local(reference_time).tzinfo
        previous = self._store.appliance_energy or {}
        previous_meters = previous.get("shared_meters") or {}
        previous_devices = previous.get("devices") or {}

        window_end = dt_util.as_utc(reference_time)

        def window_start(lookback_days: int) -> datetime:
            return recorder.lookback_window(reference_time, lookback_days)[0]

        # A shared meter's window is the longest lookback among its members
        # that learn, else the default. Sharers of one meter are expected to
        # agree on it and nothing enforces that; a member with a shorter one is
        # simply learned over the longer window, since the meter is learned once.
        meter_starts = {
            meter: window_start(
                max(
                    (
                        subject.lookback_days
                        for subject in request.subjects
                        if subject.history_average
                        and subject.controllable_id
                        in {member.controllable_id for member in shared.members}
                    ),
                    default=DEFAULT_HISTORY_LOOKBACK_DAYS,
                )
            )
            for meter, shared in request.shared_meters.items()
        }
        starts = {
            subject.device_key: window_start(subject.lookback_days)
            for subject in request.subjects
        }
        histories = _Histories(window_end)
        await histories.async_read(self._hass, _reads(request, starts, meter_starts))

        #: Appliance id (else device key) -> why it learned nothing.
        failed_appliances: dict[str, str] = {}
        #: Meter -> what it taught about its members, as the store keeps it.
        shared_meters: dict[str, dict[str, Any]] = {}
        for meter, shared in request.shared_meters.items():
            try:
                # Seconds of CPU for a fortnight of power readings, so not on
                # the event loop.
                shared_meters[meter] = await self._hass.async_add_executor_job(
                    _learn_shared_meter,
                    meter,
                    shared,
                    histories,
                    meter_starts[meter],
                    window_end,
                    previous_meters.get(meter),
                )
            except Exception as err:
                # One read serves the whole meter, so its failure is each
                # member's -- recorded under its deviceKey, its id, so the run
                # is not reported healthy while it keeps an old result -- but
                # still only this meter's.
                _LOGGER.exception("Error learning shared meter %r", meter)
                reason = _failure_reason(err)
                failed_appliances.update(
                    (member.controllable_id, reason) for member in shared.members
                )
                # The section is replaced whole, so without this one transient
                # failure would drop what this meter's live split goes by.
                _carry_over(shared_meters, previous_meters, (meter,))

        #: Device key -> its usage record.
        devices: dict[str, dict[str, Any]] = {}
        estimates: dict[str, float] = {}
        learned = False
        for subject in request.subjects:
            start = starts[subject.device_key]
            try:
                record = _metered_record(subject, histories, start, window_end, local_tz)
            except Exception as err:
                # One device's bad entity must not cost every other device its
                # record, so this is swallowed per device. It keeps its
                # previous record, and a learner is dropped from ``data``,
                # which puts it on its fixed figure.
                _LOGGER.exception(
                    "Error learning the energy use of device %r", subject.device_key
                )
                failed_appliances[_failure_key(subject)] = _failure_reason(err)
                _carry_over_record(devices, previous_devices, subject)
                continue

            if record is not None:
                devices[subject.device_key] = record
                learned = True
            else:
                # History that answered nothing is no evidence the previous
                # record became wrong -- but the run is not healthy either.
                _carry_over_record(devices, previous_devices, subject)
                if not subject.history_average:
                    failed_appliances[subject.device_key] = "no usable history"
            if subject.history_average:
                estimate = (record or {}).get("on_kwh_per_hour")
                # ``None`` means the history did not answer -- no active
                # intervals, or a meter that never moved. Leaving the id out is
                # what makes the reader use its configured hourly energy.
                if estimate is not None and estimate > 0:
                    estimates[subject.controllable_id] = estimate
                elif estimate is None:
                    failed_appliances[subject.controllable_id] = "no usable history"
                else:
                    # Rounds to nothing: storing it would be storing a wrong
                    # number, which adoption drops without a word.
                    failed_appliances[subject.controllable_id] = (
                        f"non-positive estimate: {estimate}"
                    )

        if failed_appliances:
            _LOGGER.warning(
                "Device energy unresolved for %s; appliances among them fall back "
                "to their configured hourly energy",
                ", ".join(sorted(failed_appliances)),
            )

        # A learned power is a trained result too: it drives the live split.
        trained = learned or any(
            member["kw"] is not None
            for shared in shared_meters.values()
            for member in shared["members"].values()
        )
        outcome = "estimates_trained" if trained else "no_history"
        await self._store.async_record_appliance_energy(
            data=estimates,
            fingerprint=request.fingerprint,
            trained_at=dt_util.now().isoformat(),
            last_outcome=outcome,
            failed_appliances=failed_appliances,
            shared_meters=shared_meters,
            devices=devices,
        )
        return outcome


def _learn_shared_meter(
    meter: str,
    shared: SharedMeter,
    histories: _Histories,
    window_start: datetime,
    window_end: datetime,
    previous: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """What one meter's history says about its members, as the store keeps it.

    A member's power comes from its on/off steps. While they are too few to
    settle it, it keeps what earlier ones taught (a light unused all winter);
    enough of them that do not agree drop that. On a complete circuit the
    meter's energy is the backup, and the idle power is learned too.
    """

    def switch_spans(value: str) -> list[tuple[datetime, datetime]]:
        return known_spans(
            histories.states(shared.switch_entity_id, window_start),
            lambda state: is_active_state(state.state, (value,)),
            window_start,
            window_end,
        )

    signals = {
        member.controllable_id: (
            histories.states(member.entity_id, window_start),
            member.active_states,
        )
        for member in shared.members
    }
    members = {
        key: read_member(states, active_states, window_start, window_end)
        for key, (states, active_states) in signals.items()
    }
    parent, *metered_children = [
        power_pieces(
            histories.states(entity_id, window_start),
            "default",
            window_start,
            window_end,
            unit=histories.unit(entity_id),
        )
        for entity_id in shared.own_power_entities
    ] or [[]]
    own = own_power_pieces(parent, metered_children)
    switch_on = switch_spans("on") if shared.switch_entity_id is not None else None
    steps = learn_from_steps(own, members, switch_on)

    idle_kw = (previous or {}).get("idle_kw") or 0.0
    energy_kw: dict[str, float | None] = {}
    if shared.complete:
        idle_w = idle_power_w(own, list(members.values()), switch_on)
        if idle_w is not None:
            idle_kw = round(idle_w / 1000, 4)
        energy_kw = recorder.fit_members_from_energy(
            signals,
            histories.states(meter, window_start),
            window_start,
            window_end,
            histories.unit(meter),
            metered_children=[
                (histories.states(child, window_start), histories.unit(child))
                for child in shared.metered_children
            ],
            switched_off=(
                switch_spans("off") if shared.switch_entity_id is not None else ()
            ),
        )

    kept = usable_members(
        previous,
        {member.controllable_id: member.entity_id for member in shared.members},
        complete=shared.complete,
    )

    def learned(member: SharedMeterMember) -> dict[str, Any]:
        key = member.controllable_id
        step = steps[key]
        before = kept.get(key) or {}
        kw, source = step.kw, "steps"
        if kw is None:
            if before.get("source") == "steps" and step.evidence < MIN_EVIDENCE:
                return before
            kw, source = energy_kw.get(key), "energy"
            if kw is None and before.get("source") == "energy":
                return before
        return {
            "entity_id": member.entity_id,
            "kw": kw,
            "source": source if kw is not None else None,
            "changes": step.changes,
            "dimmable": members[key].dimmable,
            "together_with": list(step.together_with),
        }

    return {
        "idle_kw": idle_kw,
        "members": {member.controllable_id: learned(member) for member in shared.members},
    }


@dataclass(frozen=True)
class _Read:
    """How one entity is read: from when, and what beside its state."""

    start: datetime
    with_unit: bool = False
    with_brightness: bool = False


class _Histories:
    """Each entity's one read, sliced per device window.

    A read that failed is kept as its error and raised again by every slice of
    it, so it costs exactly the devices and meters that read that entity.
    """

    def __init__(self, window_end: datetime) -> None:
        self._window_end = window_end
        #: Entity id -> (states, their UTC instants, unit, read start), or the
        #: error the read raised.
        self._reads: dict[str, tuple[list[Any], list[datetime], Any, datetime] | Exception] = {}

    async def async_read(
        self, hass: HomeAssistant, reads: Mapping[str, _Read]
    ) -> None:
        """Read each entity once, from its earliest start, one after another.

        Sequential on purpose: the batch runs on the recorder executor under a
        single flight, so this slows only the nightly run, never a card.
        """
        for entity_id, read in reads.items():
            try:
                states, unit = await recorder.read_entity_history(
                    hass,
                    entity_id,
                    read.start,
                    self._window_end,
                    with_unit=read.with_unit,
                    with_brightness=read.with_brightness,
                )
            except Exception as err:  # noqa: BLE001 - raised again per slice
                self._reads[entity_id] = err
                continue
            states = [
                state
                for state in states
                if getattr(state, "last_updated", None) is not None
            ]
            instants = [dt_util.as_utc(state.last_updated) for state in states]
            self._reads[entity_id] = (states, instants, unit, read.start)

    def states(self, entity_id: str, start: datetime) -> list[Any]:
        """The rows a read of ``entity_id`` from ``start`` alone would return."""
        states, instants, _unit, read_start = self._read(entity_id)
        return _states_within(
            states, instants, start, self._window_end, query_start=read_start
        )

    def unit(self, entity_id: str) -> Any:
        return self._read(entity_id)[2]

    def _read(self, entity_id: str) -> tuple[list[Any], list[datetime], Any, datetime]:
        read = self._reads[entity_id]
        if isinstance(read, Exception):
            raise read
        return read


def _reads(
    request: ApplianceEnergyTrainingRequest,
    starts: Mapping[str, datetime],
    meter_starts: Mapping[str, datetime],
) -> dict[str, _Read]:
    """Entity id -> how to read it, once, from the earliest start any use needs.

    Over every subject's meter, power sensor and running signal, and every
    shared meter's own entities, its metered children included: a meter a
    parent subtracts is often a device of its own too, and is still read once.
    """
    reads: dict[str, _Read] = {}

    def need(
        entity_id: str | None,
        start: datetime,
        *,
        with_unit: bool = False,
        with_brightness: bool = False,
    ) -> None:
        if entity_id is None:
            return
        read = reads.get(entity_id, _Read(start))
        reads[entity_id] = _Read(
            min(read.start, start),
            read.with_unit or with_unit,
            read.with_brightness or with_brightness,
        )

    for subject in request.subjects:
        start = starts[subject.device_key]
        need(subject.device_key, start, with_unit=True)
        need(subject.power_entity_id, start, with_unit=True)
        if subject.running_signal is not None:
            need(subject.running_signal[0], start)
    for meter, shared in request.shared_meters.items():
        start = meter_starts[meter]
        for entity_id in (meter, *shared.metered_children, *shared.own_power_entities):
            need(entity_id, start, with_unit=True)
        need(shared.switch_entity_id, start)
        for member in shared.members:
            need(
                member.entity_id,
                start,
                with_brightness=member.entity_id.startswith("light."),
            )
    return reads


def _metered_record(
    subject: DeviceSubject,
    histories: _Histories,
    window_start: datetime,
    window_end: datetime,
    local_tz: tzinfo,
) -> dict[str, Any] | None:
    """A device's record from its energy entity: its total energy, children included.

    Its daily energy is the meter's change at local midnights, and its
    ``on_kwh_per_hour`` that energy over the hours its running signal was active.
    """
    meter_states = histories.states(subject.device_key, window_start)
    unit = histories.unit(subject.device_key)
    observations = recorder._parse_energy_observations(meter_states, default_unit=unit)
    midnights = local_midnights(window_start, window_end, local_tz)
    daily = recorder.own_energy_observations(
        recorder._observation_pairs(observations), [], midnights
    )
    on_kwh_per_hour = None
    running = None
    observed = None
    runs_start = window_start
    if subject.running_signal is not None:
        entity_id, activity = subject.running_signal
        active_states = running_active_states(activity)
        signal_states = histories.states(entity_id, window_start)
        on_kwh_per_hour = recorder.estimate_hourly_energy_kwh(
            signal_states, active_states, meter_states, window_start, window_end, unit
        )
        running = recorder.build_active_state_intervals(
            states=signal_states,
            window_start=window_start,
            window_end=window_end,
            active_states=active_states,
        )
        observed = _observed(signal_states, window_start, window_end)
        # Runs are gated by the signal, so before its first row nothing says
        # whether the device ran: the run figures start where it does.
        runs_start = _covered_start(signal_states, window_start)
    return metered_record(
        window_start=runs_start,
        window_end=window_end,
        daily_kwh=list(daily.values()),
        days=[
            (start, end)
            for start, end in zip(midnights, midnights[1:])
            if start in daily
        ],
        power_states=(
            histories.states(subject.power_entity_id, runs_start)
            if subject.power_entity_id is not None
            else None
        ),
        power_value_type=subject.power_value_type,
        power_unit=(
            histories.unit(subject.power_entity_id)
            if subject.power_entity_id is not None
            else None
        ),
        running=running,
        observed=observed,
        on_kwh_per_hour=on_kwh_per_hour,
    )


def _observed(
    signal_states: Sequence[Any], window_start: datetime, window_end: datetime
) -> list[tuple[datetime, datetime]]:
    """Where a running signal reported every state but ``unavailable``/``unknown``:
    the time it was observed at all, on or off."""
    return recorder.build_active_state_intervals(
        states=signal_states,
        window_start=window_start,
        window_end=window_end,
        active_states=tuple(
            {str(state.state).strip().lower() for state in signal_states}
            - {"unavailable", "unknown", ""}
        ),
    )


def _covered_start(states: Sequence[Any], window_start: datetime) -> datetime:
    """Where an entity's history begins within the window.

    The recorder purges state history (after 10 days by default), so a 30-day
    window can begin long before the first row it still holds.
    """
    if not states:
        return window_start
    return max(window_start, dt_util.as_utc(states[0].last_updated))


def _carry_over(
    target: dict[str, Any], previous: Mapping[str, Any], keys: Iterable[str]
) -> None:
    """Keep each key's previous entry, where it had one.

    The section is replaced whole, so a device or meter whose read failed
    would otherwise lose what it learned before. One rule for the shared meters
    and the records alike: a read that could not run does not make them wrong.
    """
    target.update((key, previous[key]) for key in keys if key in previous)


def _carry_over_record(
    target: dict[str, Any], previous: Mapping[str, Any], subject: DeviceSubject
) -> None:
    """:func:`_carry_over` for one device's record.

    A meterless child's record was keyed by its id before it read its
    share-energy sensor; that one is carried over under the new key until the
    sensor's own history answers.
    """
    key = subject.device_key
    if (
        key not in previous
        and subject.controllable_id is not None
        and key == share_energy_entity_id(subject.controllable_id)
    ):
        key = subject.controllable_id
    if key in previous:
        target[subject.device_key] = previous[key]


def _failure_key(subject: DeviceSubject) -> str:
    """An appliance's failure is listed by its id, as its fallback is; any
    other device's by its deviceKey."""
    if subject.history_average and subject.controllable_id is not None:
        return subject.controllable_id
    return subject.device_key


def _failure_reason(err: Exception) -> str:
    return str(err) or err.__class__.__name__


def health_for(section: Mapping[str, Any] | None) -> str:
    """This job's stored outcome as ``ok | degraded | failed | idle``.

    ``not_configured`` is ``idle``: it is a freshly written, valid empty
    result, not a failure. A run that resolved some devices but not others is
    ``degraded`` -- the appliances among them are on their fixed fallback.
    """
    outcome = section.get("last_outcome") if section is not None else None
    if outcome == "estimates_trained":
        return "degraded" if section.get("failed_appliances") else "ok"
    if outcome == "no_history":
        return "degraded"
    if outcome == "training_failed":
        return "failed"
    return "idle"
