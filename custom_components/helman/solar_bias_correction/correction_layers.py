"""The solar forecast's correction layers, and today's running sum of them (#805).

Helman corrects the forecast in three steps, each scaling the one before it:
the learned slot **profile**, the **snow** cover, then the **live** day ratio.
The canonical snapshot keeps the forecast after each step, and a current-slot
sensor per layer records it, so a past slot shows what was planned then rather
than a recomputation with today's profile.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, Literal

from homeassistant.util import dt as dt_util

from ..slot_grid import SLOT, floor_to_slot

CorrectionLayer = Literal["raw", "profiled", "snow_aware", "final"]

#: The snapshot series each layer is read from, in correction order.
LAYER_SNAPSHOT_KEYS: dict[CorrectionLayer, str] = {
    "raw": "rawPoints",
    "profiled": "profilePoints",
    "snow_aware": "snowAwarePoints",
    "final": "correctedPoints",
}


def fill_unrecorded_layers(
    previous: float, recorded: dict[str, float]
) -> dict[CorrectionLayer, float]:
    """The profiled, snow-aware and final values, each missing one carrying the layer before it.

    ``previous`` stands in for the step before the profile. A layer nothing was
    recorded for reads as no change, rather than as a gap.
    """
    filled: dict[CorrectionLayer, float] = {}
    for layer in ("profiled", "snow_aware", "final"):
        previous = recorded.get(layer, previous)
        filled[layer] = previous
    return filled


def layer_points(snapshot: dict[str, Any], layer: CorrectionLayer) -> list[dict[str, Any]]:
    """The snapshot's series for ``layer``, or the raw one where it has none.

    A layer the snapshot does not carry changed nothing: no profile applied, no
    snow, or no bias correction at all. Its value is then honestly the raw one,
    and a gap would read as missing data instead.
    """
    points = snapshot.get(LAYER_SNAPSHOT_KEYS[layer])
    if not points:
        points = snapshot.get("rawPoints") or snapshot.get("points")
    return points if isinstance(points, list) else []


class TodayCorrectionLayers:
    """Today's elapsed slots per layer, as the current-slot sensors published them.

    Each slot is added once, keyed by its start: the first publication inside a
    slot is the one the recorder archive keeps too, so the sum agrees with what
    the inspector reads back. The record resets at local midnight. After a
    restart it is seeded once from the recorder, through the same reader the
    inspector uses.
    """

    def __init__(self) -> None:
        self._date: date | None = None
        self._slots: dict[datetime, dict[CorrectionLayer, float]] = {}

    def _for_day(self, day: date) -> dict[datetime, dict[CorrectionLayer, float]]:
        if self._date != day:
            self._date = day
            self._slots = {}
        return self._slots

    def record(
        self, slot_start: datetime, values: dict[CorrectionLayer, float]
    ) -> None:
        """The current slot's published values, kept only if the slot has none yet."""
        self._for_day(slot_start.date()).setdefault(slot_start, values)

    def seed(
        self,
        day: date,
        current_slot: datetime,
        archived: dict[str, list[dict[str, Any]]],
    ) -> None:
        """Fill today's slots up to ``current_slot`` from the recorder archive.

        The archive wins over a value recorded live: it holds each slot's first
        publication, which a restarted instance may not have seen -- the slot in
        progress too, when Home Assistant restarted inside it. That slot must
        come from a row of its own (``hold_until``), never the slot before it
        held forward. A slot with a raw value counts; a layer missing from it
        carries the one before it, as the inspector reads it, so a restart on
        the day the layer sensors arrive still covers the morning.
        """
        if self._date not in (None, day):
            # Midnight passed while the archive was read: that day is over.
            return
        slots = self._for_day(day)
        by_slot: dict[datetime, dict[CorrectionLayer, float]] = {}
        for layer in LAYER_SNAPSHOT_KEYS:
            for point in archived.get(layer, []):
                slot_start = datetime.fromisoformat(point["timestamp"])
                if slot_start <= current_slot:
                    by_slot.setdefault(slot_start, {})[layer] = float(point["value"])
        for slot_start, values in by_slot.items():
            if "raw" in values:
                slots[slot_start] = {
                    "raw": values["raw"],
                    **fill_unrecorded_layers(values["raw"], values),
                }

    def totals(
        self, snapshot: dict[str, Any], now: datetime
    ) -> dict[CorrectionLayer, float]:
        """Today's sum per layer: the slots recorded so far, plus the snapshot's rest.

        The rest starts at the next slot, as the inspector's splice does; the
        slot in progress counts from the record once its sensors published it.
        """
        local_now = dt_util.as_local(now)
        next_slot = floor_to_slot(local_now) + SLOT
        totals: dict[CorrectionLayer, float] = dict.fromkeys(LAYER_SNAPSHOT_KEYS, 0.0)
        for values in self._for_day(local_now.date()).values():
            for layer, value in values.items():
                totals[layer] += value
        day_end = dt_util.start_of_local_day(local_now) + timedelta(days=1)
        for layer in LAYER_SNAPSHOT_KEYS:
            for point in layer_points(snapshot, layer):
                try:
                    slot_start = datetime.fromisoformat(point["timestamp"])
                    value = float(point["value"])
                except (KeyError, TypeError, ValueError):
                    continue
                if next_slot <= slot_start < day_end:
                    totals[layer] += value
        return totals


def correction_layers_payload(totals: dict[CorrectionLayer, float]) -> dict[str, float]:
    return {
        "rawWh": round(totals["raw"], 2),
        "profiledWh": round(totals["profiled"], 2),
        "snowAwareWh": round(totals["snow_aware"], 2),
        "finalWh": round(totals["final"], 2),
    }
