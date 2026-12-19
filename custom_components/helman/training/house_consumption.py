from __future__ import annotations

import functools
import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from ..consumption_forecast_profiles import (
    ConsumerHistoryData,
    fit_house_modes,
    profile_to_dict,
    rows_to_dict,
)
from ..const import HOUSE_MODE_NORMAL
from ..house_modes import HouseModeTimeline, last_whole_hour, merge_spans
from ..recorder_statistics_span import query_spliced_hourly_energy
from ..storage import TrainingArtifactsStore

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class HouseTrainingRequest:
    """The live config the fit answers, read once per run."""

    total_energy_entity_id: str | None
    training_window_days: int
    min_history_days: int
    consumers_config: list[dict[str, Any]]
    config_fingerprint: str


@dataclass(frozen=True)
class _Attempt:
    """What one run read, fixed as it starts."""

    local_now: datetime
    timeline: HouseModeTimeline
    #: The end of the last hour read, as a UTC instant.
    cutoff: datetime


class HouseConsumptionTrainingJob:
    """Fits the house consumption hour-of-week profile from recorder history.

    The only place the multi-day recorder read lives. It used to sit inside
    ``ConsumptionForecastBuilder.build()`` and therefore ran four times an hour,
    scanning the training window for the house meter and again for every
    deferrable consumer — on the recorder's own executor thread, with everything
    else queued behind it. That data is daily-stable, so it belongs here.

    Never raises for a training failure: it records the outcome itself, because
    the failure record is what keeps the previous profile alive and puts the
    banner on the card.
    """

    def __init__(
        self,
        hass: HomeAssistant,
        store: TrainingArtifactsStore,
        *,
        read_request: Callable[[], HouseTrainingRequest],
        on_trained: Callable[[], Awaitable[None]],
        read_modes: Callable[[], HouseModeTimeline] = HouseModeTimeline,
    ) -> None:
        self._hass = hass
        self._store = store
        self._read_request = read_request
        self._on_trained = on_trained
        self._read_modes = read_modes
        #: The latest run, whether it succeeded or not.
        self._last_attempt: _Attempt | None = None

    def forget_last_attempt(self) -> None:
        """A superseded coordinator replaced the result of this attempt."""
        self._last_attempt = None

    def has_attempted(self, cutoff: datetime) -> bool:
        """Has a run read the current periods up to ``cutoff`` or later?

        A failed run counts, so that asking for a refit never repeats it.
        """
        attempt = self._last_attempt
        return (
            attempt is not None
            and attempt.cutoff >= cutoff
            and attempt.timeline.history(attempt.cutoff)
            == self._read_modes().history(attempt.cutoff)
        )

    async def async_train(self) -> str:
        """Fit and store the profile. Returns the ``last_outcome`` recorded."""
        local_now = dt_util.now()
        attempt = self._last_attempt = _Attempt(
            local_now, self._read_modes(), last_whole_hour(local_now)
        )
        # Inside the guard: building the request reads live config and can
        # raise, and a failure there is as much a failed run as a failed fit.
        try:
            request = self._read_request()
        except Exception as err:  # noqa: BLE001 - recorded, not propagated
            outcome = await self._async_record_training_failed(err)
        else:
            outcome = await self._async_train(request, attempt)

        await self._on_trained()
        return outcome

    async def _async_train(self, request: HouseTrainingRequest, attempt: _Attempt) -> str:
        if request.total_energy_entity_id is None:
            outcome = "not_configured"
            await self._store.async_record_house_consumption_failure(
                last_outcome=outcome,
                error_reason=None,
                attempted_at=dt_util.now().isoformat(),
            )
            return outcome
        # An entity that no longer exists would otherwise come back from the
        # recorder as an empty window and be reported as "not enough history",
        # which sends the user looking in the wrong place.
        if self._hass.states.get(request.total_energy_entity_id) is None:
            outcome = "entity_missing"
            _LOGGER.warning(
                "House consumption training skipped: %s does not exist",
                request.total_energy_entity_id,
            )
            await self._store.async_record_house_consumption_failure(
                last_outcome=outcome,
                error_reason=request.total_energy_entity_id,
                attempted_at=dt_util.now().isoformat(),
            )
            return outcome
        try:
            return await self._async_fit_and_store(request, attempt)
        except Exception as err:  # noqa: BLE001 - recorded, not propagated
            return await self._async_record_training_failed(err)

    async def _async_record_training_failed(self, err: Exception) -> str:
        _LOGGER.exception("House consumption profile training failed")
        outcome = "training_failed"
        await self._store.async_record_house_consumption_failure(
            last_outcome=outcome,
            error_reason=str(err) or err.__class__.__name__,
            attempted_at=dt_util.now().isoformat(),
        )
        return outcome

    async def _async_fit_and_store(
        self, request: HouseTrainingRequest, attempt: _Attempt
    ) -> str:
        timeline = attempt.timeline
        window_start = dt_util.as_utc(
            attempt.local_now.replace(hour=0, minute=0, second=0, microsecond=0)
            - timedelta(days=request.training_window_days)
        )
        spans_by_mode = {
            mode: timeline.training_spans(
                mode,
                window_start=window_start,
                cutoff=attempt.cutoff,
                min_history_days=request.min_history_days,
            )
            for mode in (
                HOUSE_MODE_NORMAL,
                *dict.fromkeys(period.mode for period in timeline.periods),
            )
        }
        # One read for the house meter and every carved device together. They share a
        # window and a grid, and the tail of that window is a single statistics
        # query for the whole set -- so asking per entity would multiply the
        # expensive half of the read by the number of consumers to get the same
        # rows back.
        entity_ids = list(
            dict.fromkeys(
                (
                    request.total_energy_entity_id,
                    *(consumer["energy_entity_id"] for consumer in request.consumers_config),
                )
            )
        )
        window_rows = await self._async_query_hourly_history(
            entity_ids, window_start, attempt.cutoff
        )
        # The older hours the modes need, read one stretch after another; the
        # gaps between them are never read.
        older_rows: dict[str, list[dict]] = {entity_id: [] for entity_id in entity_ids}
        for span in merge_spans(
            span for spans in spans_by_mode.values() for span in spans.older
        ):
            rows_by_entity = await self._async_query_hourly_history(
                entity_ids, span.start, span.end
            )
            for entity_id, rows in rows_by_entity.items():
                older_rows[entity_id].extend(rows)
        consumer_histories = [
            ConsumerHistoryData(
                entity_id=consumer["energy_entity_id"],
                label=consumer["label"],
                values_by_ts=rows_to_dict(
                    [
                        *older_rows[consumer["energy_entity_id"]],
                        *window_rows[consumer["energy_entity_id"]],
                    ]
                ),
                # The read either happened for all of them or for none: a
                # failure raises out of ``async_train``, which records
                # ``training_failed`` and keeps the previous profile.
                query_succeeded=True,
            )
            for consumer in request.consumers_config
        ]
        profile = await self._hass.async_add_executor_job(
            functools.partial(
                fit_house_modes,
                window_rows[request.total_energy_entity_id],
                older_rows[request.total_energy_entity_id],
                consumer_histories,
                timeline=timeline,
                spans_by_mode=spans_by_mode,
                shortened_by_modes=timeline.shortens_normal(
                    window_start=window_start, cutoff=attempt.cutoff
                ),
                today_local=attempt.local_now.date(),
            )
        )
        # Stored either way: ``assemble`` derives the insufficient_history
        # status from the profile's own history_days, so storing the short
        # profile is what lets the card say how short it is rather than just
        # "unavailable".
        outcome = (
            "insufficient_history"
            if profile.history_days < request.min_history_days or profile.lost_to_modes
            else "profile_trained"
        )
        await self._store.async_record_house_consumption(
            data={
                **profile_to_dict(profile),
                # What the fit answers, in the data so a failed run keeps it:
                # see ``is_out_of_date``.
                "trained_until": attempt.cutoff.isoformat(),
                "periods": timeline.history(attempt.cutoff),
            },
            fingerprint=request.config_fingerprint,
            trained_at=dt_util.now().isoformat(),
            last_outcome=outcome,
        )
        return outcome

    async def _async_query_hourly_history(
        self,
        entity_ids: Sequence[str],
        start: datetime,
        end: datetime,
    ) -> dict[str, list[dict]]:
        """Every entity's hourly energy over one stretch of whole hours, as raw rows.

        The window is spliced -- raw states for the recent part, hourly
        long-term statistics for whatever the recorder has already purged --
        because a configured ``training_window_days`` is a statement about how
        much history to fit on, not about how much of it survived
        ``purge_keep_days``. The row shape is unchanged: ``fit_house_profile``
        cannot tell which table an hour came from, and must not have to.
        """
        energy_by_entity = await query_spliced_hourly_energy(
            self._hass,
            entity_ids,
            local_start=dt_util.as_local(start),
            local_end=dt_util.as_local(end),
        )
        return {
            entity_id: [
                {
                    "start": hour_start.timestamp(),
                    "change": change,
                }
                for hour_start, change in sorted(values_by_hour.items())
            ]
            for entity_id, values_by_hour in energy_by_entity.items()
        }


def is_out_of_date(data: dict[str, Any], timeline: HouseModeTimeline) -> bool:
    """Was this fit made from other periods than the current ones, up to its own end?

    Time passing never makes it so, nor does an open or a future period. A fit
    stored before house modes knew no periods.
    """
    trained_until = data.get("trained_until")
    if trained_until is None:
        return bool(timeline.history(dt_util.utcnow()))
    return timeline.history(datetime.fromisoformat(trained_until)) != data["periods"]


def health_for(section: dict[str, Any] | None) -> str:
    """This job's stored outcome as ``ok | degraded | failed | idle``.

    ``not_configured`` is ``idle``, not ``failed``, although it is written
    through the failure path: a house without a meter is a configuration
    choice, not a broken run.
    """
    outcome = section.get("last_outcome") if section is not None else None
    if outcome == "profile_trained":
        return "ok"
    if outcome == "insufficient_history":
        return "degraded"
    if outcome in ("entity_missing", "training_failed"):
        return "failed"
    return "idle"
