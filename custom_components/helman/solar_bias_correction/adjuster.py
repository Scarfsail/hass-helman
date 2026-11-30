from __future__ import annotations

from collections.abc import Iterator, Mapping
from datetime import date, datetime
from typing import Any

from homeassistant.util.dt import as_local

from typing import TYPE_CHECKING

from ..slot_grid import floor_to_slot
from .models import LiveDayRatio

if TYPE_CHECKING:
    from .models import BiasConfig, SolarBiasProfile


def _parse_timestamp(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        # datetime.fromisoformat handles offsets like +00:00
        return datetime.fromisoformat(raw)
    except Exception:
        return None


def _local_slot_key(ts: datetime) -> str:
    # Convert to local timezone-aware datetime
    local = as_local(ts)
    # floor to 15-minute boundary
    minute = (local.minute // 15) * 15
    return f"{local.hour:02d}:{minute:02d}"


def adjust(raw_points: list[dict[str, Any]], profile: SolarBiasProfile) -> list[dict[str, Any]]:
    """Return a new list of adjusted points using the provided profile.

    - Preserves timestamp strings unchanged.
    - Uses as_local() to compute the local slot.
    - Missing factor defaults to 1.0.
    - Adjusted value is clamped to non-negative values.
    - Does not mutate input list or its dicts.
    - If timestamp is unparseable or value missing, returns a copied point unchanged.
    """
    if not raw_points:
        return []

    adjusted: list[dict[str, Any]] = []
    for point in raw_points:
        # copy to avoid mutating original
        p = dict(point)

        ts_raw = p.get("timestamp")
        value = p.get("value")

        ts = _parse_timestamp(ts_raw)
        if ts is None or value is None:
            adjusted.append(p)
            continue

        try:
            slot = _local_slot_key(ts)
        except Exception:
            # If as_local or slot computation fails, preserve as-is
            adjusted.append(p)
            continue

        factor = profile.factors.get(slot, 1.0)

        try:
            raw_val = float(value)
        except Exception:
            adjusted.append(p)
            continue

        adjusted_value = max(0.0, raw_val * float(factor))

        p["value"] = adjusted_value
        adjusted.append(p)

    return adjusted


def _today_values(
    points: list[dict[str, Any]], today: date
) -> Iterator[tuple[datetime, float]]:
    for point in points:
        ts = _parse_timestamp(point.get("timestamp"))
        value = point.get("value")
        if ts is None or value is None or as_local(ts).date() != today:
            continue
        yield ts, float(value)


def _matched_elapsed_slots(
    points: list[dict[str, Any]],
    actual_history: list[dict[str, Any]],
    current_slot: datetime,
) -> Iterator[tuple[datetime, float, float]]:
    """Today's elapsed slots ``actual_history`` holds an entry for.

    Yields ``(timestamp, forecast, actual)``. A slot the meter reader left out
    is no evidence, not zero production, while an explicit ``0.0`` is a
    measured zero.
    """
    today = current_slot.date()
    actual_by_ts = {
        ts: value for ts, value in _today_values(actual_history, today)
    }
    for ts, value in _today_values(points, today):
        if ts < current_slot and ts in actual_by_ts:
            yield ts, value, actual_by_ts[ts]


def live_day_ratio(
    adjusted_points: list[dict[str, Any]],
    actual_history: list[dict[str, Any]],
    now: datetime,
    cfg: BiasConfig,
) -> LiveDayRatio | None:
    """How today has produced so far against its profile-corrected forecast.

    Only the matched elapsed slots count, on both sides (see
    :func:`_matched_elapsed_slots`). The elapsed share is taken over those
    matched slots too, so missing evidence lowers the trust instead of only
    being skipped. ``None`` when today carries no corrected energy or nothing
    matched has elapsed yet.
    """
    current_slot = floor_to_slot(now)
    day_corrected = sum(
        value for _, value in _today_values(adjusted_points, current_slot.date())
    )
    corrected_elapsed = 0.0
    actual_elapsed = 0.0
    for _, corrected, actual in _matched_elapsed_slots(
        adjusted_points, actual_history, current_slot
    ):
        corrected_elapsed += corrected
        actual_elapsed += actual

    if day_corrected <= 0 or corrected_elapsed <= 0:
        return None

    ratio = actual_elapsed / corrected_elapsed
    applied_ratio = _clamp_ratio(ratio, cfg)
    elapsed_share = corrected_elapsed / day_corrected
    weight = min(1.0, elapsed_share / cfg.live_day_ratio_full_confidence_share)
    return LiveDayRatio(
        ratio=ratio,
        applied_ratio=applied_ratio,
        weight=weight,
        factor=applied_ratio**weight,
        elapsed_share=elapsed_share,
    )


def _clamp_ratio(ratio: float, cfg: BiasConfig) -> float:
    return min(max(ratio, cfg.live_day_ratio_min_ratio), cfg.live_day_ratio_max_ratio)


def apply_live_day_ratio(
    adjusted_points: list[dict[str, Any]],
    live: LiveDayRatio,
    now: datetime,
) -> list[dict[str, Any]]:
    """Scale today's current and later slots by ``live.factor``.

    Same contract as :func:`adjust`: new dicts, non-negative values. Elapsed
    slots keep their profile-only value and other days are untouched.
    """
    current_slot = floor_to_slot(now)
    today = current_slot.date()
    scaled: list[dict[str, Any]] = []
    for point in adjusted_points:
        p = dict(point)
        ts = _parse_timestamp(p.get("timestamp"))
        value = p.get("value")
        if (
            ts is not None
            and value is not None
            and ts >= current_slot
            and as_local(ts).date() == today
        ):
            p["value"] = max(0.0, float(value) * live.factor)
        scaled.append(p)
    return scaled


def apply_snow_cover(
    points: list[dict[str, Any]],
    cover_by_slot: Mapping[datetime, float],
    now: datetime,
) -> list[dict[str, Any]]:
    """Scale the slots from the one holding ``now`` on by ``1 − cover``.

    Same contract as :func:`adjust`: new dicts, non-negative values. A slot
    without a cover, and every slot before the current one, keeps its value.
    ``cover_by_slot`` is keyed by slot start, as the snow cover service
    publishes it; aware datetimes compare by instant, whatever their zone.
    """
    current_slot = floor_to_slot(now)
    scaled: list[dict[str, Any]] = []
    for point in points:
        p = dict(point)
        ts = _parse_timestamp(p.get("timestamp"))
        value = p.get("value")
        if ts is not None and value is not None and ts >= current_slot:
            cover = cover_by_slot.get(floor_to_slot(ts))
            if cover:
                p["value"] = max(0.0, float(value) * (1.0 - cover))
        scaled.append(p)
    return scaled
