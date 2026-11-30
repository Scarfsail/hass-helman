"""The one-off snow cover bootstrap, on the first update with snow cover active (#796).

Two steps, then ``bootstrap_done`` keeps it from running again:

* **(a) A live episode.** The weather entity's recorded states (about ten
  days) give the latest run of ``snowy``/``snowy-rainy``. With no episode
  closed after it, a live episode opens at its start with every string
  covered, and the observation takes over from there.
* **(b) Past episodes.** Over the training window, the days production
  collapsed (see :func:`.model.collapse_days`) are logged as closed episodes,
  from the same forecast history and actuals the trainer reads, so the
  episodes already in the window never reach the bias profile. String
  divergence is deliberately not used: without temperature it flags summer
  clipping days.
"""

from __future__ import annotations

from datetime import datetime, timedelta

from homeassistant.core import HomeAssistant

from ..recorder_states import read_states
from ..solar_bias_correction.actuals import load_actuals_window
from ..solar_bias_correction.forecast_history import load_trainer_samples
from ..solar_bias_correction.models import BiasConfig
from .model import (
    SnowCoverConfig,
    SnowCoverState,
    SnowEpisode,
    collapse_days,
    episodes_from_days,
    latest_snowy_run_start,
    open_episode,
)

#: How far back the weather entity's states are read; the recorder keeps
#: about this much raw history by default.
WEATHER_HISTORY = timedelta(days=10)


async def async_bootstrap(
    hass: HomeAssistant,
    state: SnowCoverState,
    cfg: SnowCoverConfig,
    bias_cfg: BiasConfig,
    now: datetime,
) -> None:
    entity_id = cfg.weather_entity_id
    history = await read_states(hass, [entity_id], now - WEATHER_HISTORY, now)
    start = latest_snowy_run_start(
        (row.last_changed, row.state) for row in history.get(entity_id, [])
    )
    if (
        start is not None
        and state.episode is None
        and not any(episode.end and episode.end > start for episode in state.log)
    ):
        open_episode(state, start, "bootstrap")
        state.cover = {key: 1.0 for key in state.shares}

    samples = await load_trainer_samples(hass, bias_cfg, now)
    actuals = await load_actuals_window(
        hass, bias_cfg, days=bias_cfg.max_training_window_days
    )
    days = collapse_days(
        {sample.date: sample.slot_forecast_wh for sample in samples},
        actuals.slot_actuals_by_date,
        actuals.hourly_grain_dates | {sample.date for sample in samples if sample.hourly_grain},
    )
    known = [*state.log, *([state.episode] if state.episode else [])]
    for episode in episodes_from_days(days):
        for other in known:
            if _overlaps(episode, other, now):
                # Keep the part before the known episode; nothing left if it starts inside.
                episode.end = other.start if episode.start < other.start else episode.start
        if episode.end > episode.start:
            state.log.append(episode)
    state.log.sort(key=lambda episode: episode.start)


def _overlaps(episode: SnowEpisode, other: SnowEpisode, now: datetime) -> bool:
    return episode.start < (other.end or now) and other.start < (episode.end or now)
