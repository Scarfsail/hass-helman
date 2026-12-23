from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from ..battery_state import read_battery_entity_config
from ..config_read import read_mapping, read_entity_id, read_float
from ..config_path import get as config_value
from ..forecast_builder import read_solar_forecast_entities
from ..grid_price_forecast_builder import read_grid_entities
from ..power_polarity import is_power_inverted
from ..const import (
    SOLAR_BIAS_DEFAULT_ENABLED,
    SOLAR_BIAS_DEFAULT_MIN_HISTORY_DAYS,
    SOLAR_BIAS_DEFAULT_MAX_TRAINING_WINDOW_DAYS,
    SOLAR_BIAS_DEFAULT_TRAINING_TIME,
    SOLAR_BIAS_DEFAULT_CLAMP_MIN,
    SOLAR_BIAS_DEFAULT_CLAMP_MAX,
    SOLAR_BIAS_DEFAULT_MIN_VALID_SLOT_DAYS,
    SOLAR_BIAS_DEFAULT_AGGREGATION_METHOD,
    SOLAR_BIAS_DEFAULT_MAX_INTERPOLATED_CONSECUTIVE_SLOTS,
    SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_EXPORT_W,
    SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_ACTUAL_FORECAST_RATIO,
    SOLAR_BIAS_DEFAULT_DATA_GLITCH_BACKFILL_MAX_MINUTES,
    SOLAR_BIAS_DEFAULT_DATA_GLITCH_MIN_NEIGHBOUR_FORECAST_WH,
    SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_ENABLED,
    SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_FULL_CONFIDENCE_SHARE,
    SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MIN_RATIO,
    SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MAX_RATIO,
)


@dataclass
class BiasConfig:
    enabled: bool
    min_history_days: int
    training_time: str
    clamp_min: float
    clamp_max: float
    daily_energy_entity_ids: list[str]
    total_energy_entity_id: str | None
    min_valid_slot_days: int = SOLAR_BIAS_DEFAULT_MIN_VALID_SLOT_DAYS
    aggregation_method: str = SOLAR_BIAS_DEFAULT_AGGREGATION_METHOD
    max_interpolated_consecutive_slots: int = (
        SOLAR_BIAS_DEFAULT_MAX_INTERPOLATED_CONSECUTIVE_SLOTS
    )
    slot_invalidation_max_battery_soc_percent: float | None = None
    slot_invalidation_curtailment_max_export_w: float = (
        SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_EXPORT_W
    )
    slot_invalidation_curtailment_max_actual_forecast_ratio: float = (
        SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_ACTUAL_FORECAST_RATIO
    )
    slot_invalidation_data_glitch_max_slot_wh: float | None = None
    slot_invalidation_data_glitch_min_neighbour_forecast_wh: float = (
        SOLAR_BIAS_DEFAULT_DATA_GLITCH_MIN_NEIGHBOUR_FORECAST_WH
    )
    slot_invalidation_data_glitch_backfill_max_minutes: int = (
        SOLAR_BIAS_DEFAULT_DATA_GLITCH_BACKFILL_MAX_MINUTES
    )
    # Effective invalidation inputs belong to the training snapshot. Inactive
    # rules carry None so changes to unused sensors do not stale the profile.
    battery_soc_entity_id: str | None = None
    grid_power_entity_id: str | None = None
    grid_power_inverted: bool | None = None
    solar_max_power_w: float | None = None
    max_training_window_days: int = SOLAR_BIAS_DEFAULT_MAX_TRAINING_WINDOW_DAYS
    # Applied to today's corrected forecast only, never to training: the
    # trainer keeps these out of the fingerprint.
    live_day_ratio_enabled: bool = SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_ENABLED
    live_day_ratio_full_confidence_share: float = (
        SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_FULL_CONFIDENCE_SHARE
    )
    live_day_ratio_min_ratio: float = SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MIN_RATIO
    live_day_ratio_max_ratio: float = SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MAX_RATIO


@dataclass
class TrainerSample:
    date: str
    forecast_wh: float
    slot_forecast_wh: dict[str, float]
    #: The forecast for this day was recovered from hourly statistics rather
    #: than from the forecast sensor's own 15-minute states, so the four slots
    #: of an hour each carry a quarter of that hour's forecast energy and not a
    #: measurement of their own. The trainer reads it to know that the day's
    #: ratio can only be computed per hour; see ``forecast_slot_history``.
    hourly_grain: bool = False


@dataclass
class SolarActualsWindow:
    """The training window's measured production, day by day.

    ``slot_actuals_by_date`` is keyed ``HH:MM`` on the 15-minute grid for every
    day raw states still cover. Past that horizon a day is served from hourly
    long-term statistics instead (#173), and then it carries one entry per hour
    keyed ``HH:00`` holding the whole hour's energy. Which days those are is
    carried here rather than inferred from the keys: a day whose production
    happened to land on the hour is indistinguishable from an hourly one by
    shape alone, and reading a fifteen-minute measurement as an hourly one
    quadruples it.
    """

    slot_actuals_by_date: dict[str, dict[str, float]]
    invalidated_slots_by_date: dict[str, set[str]] = field(default_factory=dict)
    #: Dates whose actuals are hour-keyed. Never a subset of anything the
    #: trainer can re-derive: it has to be told.
    hourly_grain_dates: set[str] = field(default_factory=set)


@dataclass
class SolarBiasProfile:
    factors: dict[str, float]
    omitted_slots: list[str]


@dataclass
class SolarBiasMetadata:
    trained_at: str
    training_config_fingerprint: str
    usable_days: int
    dropped_days: list[dict[str, str]]
    factor_min: float | None
    factor_max: float | None
    factor_median: float | None
    omitted_slot_count: int
    last_outcome: str
    invalidated_slots_by_date: dict[str, list[str]] = field(default_factory=dict)
    invalidated_slot_count: int = 0
    error_reason: str | None = None
    interpolated_slot_count: int = 0
    #: When training was last attempted, success or failure. ``trained_at``
    #: stays pinned to the served profile when a failure preserves it; this
    #: does not. ``None`` on a document written before it existed -- *not
    #: recorded*, never *never attempted*.
    last_attempt_at: str | None = None


@dataclass
class TrainingOutcome:
    profile: SolarBiasProfile
    metadata: SolarBiasMetadata
    explainability: SolarBiasTrainingExplainability | None = None


@dataclass
class SolarBiasExplainability:
    fallback_reason: str | None
    trained_at: str | None
    usable_days: int
    dropped_days: int
    omitted_slot_count: int
    factor_min: float | None
    factor_max: float | None
    factor_median: float | None
    error: str | None = None


@dataclass
class LiveDayRatio:
    """How today has produced so far against its profile-corrected forecast.

    ``ratio`` is the measured actual / corrected over the matched elapsed
    slots, ``applied_ratio`` the same clamped to the configured bounds,
    ``elapsed_share`` the matched elapsed share of today's corrected energy,
    ``weight`` the trust that share earns and ``factor`` the multiplier the
    rest of today was scaled by (``applied_ratio ** weight``).
    """

    ratio: float
    applied_ratio: float
    weight: float
    factor: float
    elapsed_share: float


@dataclass
class SolarBiasAdjustmentResult:
    status: str
    effective_variant: str | None
    adjusted_points: list[dict[str, Any]]
    explainability: SolarBiasExplainability | None
    #: ``adjusted_points`` carry the snow cover (#796), so consumers plan on
    #: them even without a profile.
    snow_cover_applied: bool = False
    #: ``adjusted_points`` without the snow cut (profile and live day ratio
    #: kept), while snow covers the current slot or a later one; else
    #: ``None`` (#798).
    snow_free_points: list[dict[str, Any]] | None = None
    #: The forecast after each correction layer (#805): raw × the slot profile
    #: (a copy of raw without one), then that after the snow cover (the same
    #: list without snow). ``adjusted_points`` adds the live day ratio on top.
    profile_points: list[dict[str, Any]] = field(default_factory=list)
    snow_aware_points: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class SolarBiasInspectorPoint:
    slot: str
    value_wh: float
    #: Why an invalidated point was kept out of training, when the inspector
    #: knows: ``"snow"`` for a slot inside a snow episode (#798).
    reason: str | None = None


@dataclass
class SolarBiasFactorPoint:
    slot: str
    factor: float


@dataclass
class SolarBiasPricePoint:
    """What a kilowatt-hour cost, or earned, in one slot of the inspected day.

    A rate rather than a quantity, so it is neither summed nor rebucketed the
    way the energy series are: two slots of the same price aggregate to that
    price, not to twice it.
    """

    slot: str  # "HH:MM"
    value: float


@dataclass
class SolarBiasMoneyPoint:
    """What the grid charged, and what it paid, in one slot of the day.

    A quantity rather than a rate, unlike the price point above: two slots of
    money aggregate to their sum. Cost and gain are kept apart because each
    direction is billed at its own rail, and no rate applied to the netted grid
    series reproduces the pair.

    Either side is ``None`` where that direction's rail had no rate for the
    slot: the energy is real and its price is simply unknown, which is not the
    same claim as zero. See :func:`_money_points`.
    """

    slot: str  # "HH:MM"
    cost: float | None
    gain: float | None


@dataclass
class SolarBiasMoneyTotals:
    """Cost, gain and their difference over a whole vintage of the day.

    ``net`` is carried rather than left to the reader so the payload shape is
    the one the card already sums a selection into -- the day's totals and a
    selection's totals are then the same thing, and cannot drift apart.

    Each side is independently ``None`` where the vintage could price no slot of
    that direction, and ``net`` follows both: subtracting an unknown gain from a
    known cost would restate the import bill as what the grid came to. The card
    renders a ``None`` as an em dash.
    """

    cost: float | None
    gain: float | None
    #: What the grid came to on balance: positive means it took money off you.
    net: float | None


@dataclass
class SolarBiasImpactPoint:
    slot: str
    raw_wh: float | None
    corrected_wh: float | None
    impact_wh: float | None
    factor: float | None


@dataclass
class BatterySocPoint:
    slot: str  # "HH:MM"
    pct: float


@dataclass
class SolarBiasApplianceComponent:
    """One consumer's contribution to a slot's house demand.

    ``switch_entity_id`` is the device's controlling switch where the power card
    knows one, so the inspector can offer the very same control; None otherwise.

    ``entity_id`` is the device's energy stat (the series the breakdown is summed
    from); ``power_entity_id`` is the live power sensor the power card reads, where
    the tree knows one, so clicking a box opens the same W sensor the card does.
    It is None for a scheduled appliance with no meter configured, which has
    demand to report but no sensor to open.

    ``deferrable`` says the consumer is a shiftable appliance — it came from the
    configured deferrable controllables rather than from the device tree alone. It
    is a property of the device, not of the slot: an appliance nothing scheduled
    still counts as deferrable in the slot it happened to run in.

    ``controllable_ids`` are the controllables the row belongs to — the keys the
    schedule stores assignments under — so the inspector can resolve what is
    scheduled for the row right now. A forecast row is one scheduled appliance
    and names exactly one; a measured row is one meter and names every
    controllable behind it, several when the meter is shared. Empty for a
    consumer the roster names no controllable for.
    """

    entity_id: str | None
    label: str
    value_wh: float
    switch_entity_id: str | None = None
    power_entity_id: str | None = None
    deferrable: bool = False
    controllable_ids: list[str] = field(default_factory=list)


@dataclass
class SolarBiasHouseBreakdownPoint:
    """A slot's house demand split into each itemised consumer and the remainder.

    On the measured side ``unmeasured_wh`` is what no individual meter accounted
    for — the analogue of the power card's "unmeasured" node, NOT the forecast's
    non-deferrable base load. On the forecast side it IS that base load: the
    house forecast before any scheduled appliance was added to it. Either way it
    is "the part this slot's itemised appliances do not explain", which is why
    one shape and one renderer serve both.

    The parts reconcile with the matching house series: ``unmeasured_wh`` plus the
    sum of ``appliances`` equals that slot's houseActual/houseForecast value.
    """

    slot: str  # "HH:MM"
    unmeasured_wh: float
    appliances: list[SolarBiasApplianceComponent]


@dataclass
class BatterySocBoundsPoint:
    """The SoC window the battery was held within over one slot.

    The bounds are entities the inverter and its automations move during the
    day, so they are a series, not a constant: a slot's floor is whatever the
    floor was while that slot elapsed.
    """

    slot: str  # "HH:MM"
    min_pct: float | None
    max_pct: float | None


@dataclass
class SolarBiasContributionRow:
    date: str
    forecast_wh: float | None
    actual_wh: float | None
    ratio: float | None
    status: str
    reason: str | None = None


@dataclass
class SolarBiasSlotExplainability:
    factor: float | None
    raw_ratio: float | None
    clamped: bool
    forecast_sum_wh: float
    actual_sum_wh: float
    rows: list[SolarBiasContributionRow]
    interpolated: bool = False
    interpolation_anchors: tuple[str | None, str | None] | None = None


@dataclass
class SolarBiasTrainingExplainability:
    trained_at: str
    aggregation_method: str
    slots: dict[str, SolarBiasSlotExplainability]


@dataclass
class SolarBiasInspectorSeries:
    raw: list[SolarBiasInspectorPoint]
    corrected: list[SolarBiasInspectorPoint]
    actual: list[SolarBiasInspectorPoint]
    factors: list[SolarBiasFactorPoint]
    invalidated: list[SolarBiasInspectorPoint] = field(default_factory=list)
    #: The forecast after the slot profile, and after snow too (#805); with
    #: ``raw`` and ``corrected`` (the final forecast) the four correction
    #: layers. Elapsed slots carry what was recorded then.
    profiled: list[SolarBiasInspectorPoint] = field(default_factory=list)
    snow_aware: list[SolarBiasInspectorPoint] = field(default_factory=list)
    impact: list[SolarBiasImpactPoint] = field(default_factory=list)
    house_forecast: list[SolarBiasInspectorPoint] = field(default_factory=list)
    house_actual: list[SolarBiasInspectorPoint] = field(default_factory=list)
    house_actual_breakdown: list[SolarBiasHouseBreakdownPoint] = field(
        default_factory=list
    )
    house_forecast_breakdown: list[SolarBiasHouseBreakdownPoint] = field(
        default_factory=list
    )
    battery_soc_forecast: list[BatterySocPoint] = field(default_factory=list)
    battery_soc_actual: list[BatterySocPoint] = field(default_factory=list)
    #: Each grid and battery direction on its own, as a positive amount: one
    #: slot can hold both, and their difference would hide the smaller one.
    grid_import_forecast: list[SolarBiasInspectorPoint] = field(default_factory=list)
    grid_export_forecast: list[SolarBiasInspectorPoint] = field(default_factory=list)
    grid_import_actual: list[SolarBiasInspectorPoint] = field(default_factory=list)
    grid_export_actual: list[SolarBiasInspectorPoint] = field(default_factory=list)
    battery_charge_forecast: list[SolarBiasInspectorPoint] = field(
        default_factory=list
    )
    battery_discharge_forecast: list[SolarBiasInspectorPoint] = field(
        default_factory=list
    )
    battery_charge_actual: list[SolarBiasInspectorPoint] = field(default_factory=list)
    battery_discharge_actual: list[SolarBiasInspectorPoint] = field(
        default_factory=list
    )
    #: What the grid charged and paid per slot. Both rails span the whole day —
    #: recorder history behind the clock, the live price feed ahead of it — so
    #: unlike the forecast/actual pairs above there is no second series to hold
    #: the other half of the day.
    import_price: list[SolarBiasPricePoint] = field(default_factory=list)
    export_price: list[SolarBiasPricePoint] = field(default_factory=list)
    #: What each slot cost and earned, priced from the two grid directions and
    #: the rails above. Drawn series, so the actual one stops at the slot in
    #: progress exactly as every other actual does; the totals below still count
    #: it.
    money_actual: list[SolarBiasMoneyPoint] = field(default_factory=list)
    money_forecast: list[SolarBiasMoneyPoint] = field(default_factory=list)


@dataclass
class SolarBiasInspectorTotals:
    raw_wh: float | None
    corrected_wh: float | None
    actual_wh: float | None
    #: The day's sum after each correction layer (#805), raw included, over
    #: the slots every layer was recorded for and the slots ahead.
    profiled_wh: float | None = None
    snow_aware_wh: float | None = None
    final_wh: float | None = None
    house_forecast_wh: float | None = None
    house_actual_wh: float | None = None
    grid_import_forecast_wh: float | None = None
    grid_export_forecast_wh: float | None = None
    grid_import_actual_wh: float | None = None
    grid_export_actual_wh: float | None = None
    battery_charge_forecast_wh: float | None = None
    battery_discharge_forecast_wh: float | None = None
    battery_charge_actual_wh: float | None = None
    battery_discharge_actual_wh: float | None = None
    #: None where the day priced nothing for that vintage -- a day past the
    #: recorder's reach has real kWh at an unknown rate, and "cost 0" would be a
    #: claim the data does not support.
    money_actual: SolarBiasMoneyTotals | None = None
    money_forecast: SolarBiasMoneyTotals | None = None


@dataclass
class SolarBiasInspectorAvailability:
    has_profile: bool


@dataclass
class SolarBiasInspectorDay:
    date: str
    timezone: str
    status: str
    effective_variant: str | None
    trained_at: str | None
    min_date: str
    max_date: str
    series: SolarBiasInspectorSeries
    totals: SolarBiasInspectorTotals
    availability: SolarBiasInspectorAvailability
    is_today: bool
    is_future: bool
    battery_soc_bounds: list[BatterySocBoundsPoint] = field(default_factory=list)
    #: How wide one point of every measured series is, in minutes: 15 on a day
    #: still held in raw recorder states, 60 on one read back from hourly
    #: long-term statistics after the recorder purged those states.
    #:
    #: One number for the whole day rather than a map per series, because the
    #: source is chosen per day: the purge cuts through exactly one day, and
    #: letting it read part-raw would put two bar widths in one chart and two
    #: conventions in one total. The chart clamps its width toggle to this, which
    #: is the only reason the payload has to say it at all.
    data_granularity_minutes: int = 15
    #: Currency-per-energy unit both price rails are quoted in, e.g. "CZK/kWh".
    #: One field rather than two: import and export are the two sides of the
    #: same meter and share a y-scale in the strip, so a payload that quoted
    #: them differently would be undrawable anyway.
    price_unit: str | None = None
    #: Every elapsed slot had all three correction layers recorded, so the
    #: layer series and the corrected band are what was planned then rather
    #: than a recomputation with today's profile (#805).
    layers_stored: bool = True
    #: The elapsed slots ("HH:MM") some correction layer was not recorded for,
    #: which the layer totals leave out.
    unrecorded_layer_slots: list[str] = field(default_factory=list)


def navigation_range_payload(min_date: str, max_date: str) -> dict[str, str]:
    """The two dates the inspector's navigation may move between, inclusive.

    Both the day payload and the span payload carry this, because both views
    navigate and neither may be told a different story about where history ends.
    The day payload adds four more keys on top; they answer questions only a
    single day has -- whether *this* day is today, whether it is in the future --
    and a span has no equivalent to state.
    """
    return {"minDate": min_date, "maxDate": max_date}


def inspector_day_to_payload(day: SolarBiasInspectorDay) -> dict[str, Any]:
    return {
        "date": day.date,
        "timezone": day.timezone,
        "dataGranularityMinutes": day.data_granularity_minutes,
        "status": day.status,
        "effectiveVariant": day.effective_variant,
        "trainedAt": day.trained_at,
        "range": {
            **navigation_range_payload(day.min_date, day.max_date),
            "canGoPrevious": day.date > day.min_date,
            "canGoNext": day.date < day.max_date,
            "isToday": day.is_today,
            "isFuture": day.is_future,
        },
        "series": {
            "raw": [_inspector_point_payload(point) for point in day.series.raw],
            "profiled": [
                _inspector_point_payload(point) for point in day.series.profiled
            ],
            "snowAware": [
                _inspector_point_payload(point) for point in day.series.snow_aware
            ],
            "corrected": [
                _inspector_point_payload(point) for point in day.series.corrected
            ],
            "actual": [_inspector_point_payload(point) for point in day.series.actual],
            "invalidated": [
                _inspector_point_payload(point) for point in day.series.invalidated
            ],
            "factors": [
                {"slot": point.slot, "factor": point.factor}
                for point in day.series.factors
            ],
            "impact": [_impact_point_payload(point) for point in day.series.impact],
            "houseForecast": [_inspector_point_payload(p) for p in day.series.house_forecast],
            "houseActual": [_inspector_point_payload(p) for p in day.series.house_actual],
            "houseActualBreakdown": [
                _house_breakdown_payload(p) for p in day.series.house_actual_breakdown
            ],
            "houseForecastBreakdown": [
                _house_breakdown_payload(p) for p in day.series.house_forecast_breakdown
            ],
            "batterySocForecast": [
                {"slot": p.slot, "pct": p.pct} for p in day.series.battery_soc_forecast
            ],
            "batterySocActual": [
                {"slot": p.slot, "pct": p.pct} for p in day.series.battery_soc_actual
            ],
            "gridImportForecast": [
                _inspector_point_payload(p) for p in day.series.grid_import_forecast
            ],
            "gridExportForecast": [
                _inspector_point_payload(p) for p in day.series.grid_export_forecast
            ],
            "gridImportActual": [
                _inspector_point_payload(p) for p in day.series.grid_import_actual
            ],
            "gridExportActual": [
                _inspector_point_payload(p) for p in day.series.grid_export_actual
            ],
            "batteryChargeForecast": [
                _inspector_point_payload(p) for p in day.series.battery_charge_forecast
            ],
            "batteryDischargeForecast": [
                _inspector_point_payload(p) for p in day.series.battery_discharge_forecast
            ],
            "batteryChargeActual": [
                _inspector_point_payload(p) for p in day.series.battery_charge_actual
            ],
            "batteryDischargeActual": [
                _inspector_point_payload(p) for p in day.series.battery_discharge_actual
            ],
            "importPrice": [
                {"slot": point.slot, "value": point.value}
                for point in day.series.import_price
            ],
            "exportPrice": [
                {"slot": point.slot, "value": point.value}
                for point in day.series.export_price
            ],
            "moneyActual": [_money_point_payload(p) for p in day.series.money_actual],
            "moneyForecast": [
                _money_point_payload(p) for p in day.series.money_forecast
            ],
        },
        "totals": {
            "rawWh": day.totals.raw_wh,
            "correctedWh": day.totals.corrected_wh,
            "profiledWh": day.totals.profiled_wh,
            "snowAwareWh": day.totals.snow_aware_wh,
            "finalWh": day.totals.final_wh,
            "actualWh": day.totals.actual_wh,
            "houseForecastWh": day.totals.house_forecast_wh,
            "houseActualWh": day.totals.house_actual_wh,
            "gridImportForecastWh": day.totals.grid_import_forecast_wh,
            "gridExportForecastWh": day.totals.grid_export_forecast_wh,
            "gridImportActualWh": day.totals.grid_import_actual_wh,
            "gridExportActualWh": day.totals.grid_export_actual_wh,
            "batteryChargeForecastWh": day.totals.battery_charge_forecast_wh,
            "batteryDischargeForecastWh": day.totals.battery_discharge_forecast_wh,
            "batteryChargeActualWh": day.totals.battery_charge_actual_wh,
            "batteryDischargeActualWh": day.totals.battery_discharge_actual_wh,
            "moneyActual": _money_totals_payload(day.totals.money_actual),
            "moneyForecast": _money_totals_payload(day.totals.money_forecast),
        },
        "availability": {
            "hasProfile": day.availability.has_profile,
        },
        "priceUnit": day.price_unit,
        "layersStored": day.layers_stored,
        "unrecordedLayerSlots": day.unrecorded_layer_slots,
        "batterySocBounds": [
            {"slot": p.slot, "minPct": p.min_pct, "maxPct": p.max_pct}
            for p in day.battery_soc_bounds
        ],
    }


def _inspector_point_payload(point: SolarBiasInspectorPoint) -> dict[str, Any]:
    payload: dict[str, Any] = {"slot": point.slot, "valueWh": point.value_wh}
    if point.reason is not None:
        payload["reason"] = point.reason
    return payload


def _money_point_payload(point: SolarBiasMoneyPoint) -> dict[str, Any]:
    return {"slot": point.slot, "cost": point.cost, "gain": point.gain}


def _money_totals_payload(
    totals: SolarBiasMoneyTotals | None,
) -> dict[str, Any] | None:
    if totals is None:
        return None
    return {"cost": totals.cost, "gain": totals.gain, "net": totals.net}


def _house_breakdown_payload(point: SolarBiasHouseBreakdownPoint) -> dict[str, Any]:
    return {
        "slot": point.slot,
        "unmeasuredWh": point.unmeasured_wh,
        "appliances": [
            {
                "entityId": c.entity_id,
                "label": c.label,
                "wh": c.value_wh,
                "switchEntityId": c.switch_entity_id,
                "powerEntityId": c.power_entity_id,
                "deferrable": c.deferrable,
                "controllableIds": c.controllable_ids,
            }
            for c in point.appliances
        ],
    }


def _impact_point_payload(point: SolarBiasImpactPoint) -> dict[str, Any]:
    return {
        "slot": point.slot,
        "rawWh": point.raw_wh,
        "correctedWh": point.corrected_wh,
        "impactWh": point.impact_wh,
        "factor": point.factor,
    }


def training_explainability_to_payload(
    explainability: SolarBiasTrainingExplainability | None,
) -> dict[str, Any] | None:
    if explainability is None:
        return None
    return {
        "trainedAt": explainability.trained_at,
        "aggregationMethod": explainability.aggregation_method,
        "slots": {
            slot: {
                "factor": details.factor,
                "rawRatio": details.raw_ratio,
                "clamped": details.clamped,
                "forecastSumWh": details.forecast_sum_wh,
                "actualSumWh": details.actual_sum_wh,
                "interpolated": details.interpolated,
                "interpolationAnchors": (
                    {
                        "left": details.interpolation_anchors[0],
                        "right": details.interpolation_anchors[1],
                    }
                    if details.interpolation_anchors is not None
                    else None
                ),
                "rows": [
                    {
                        "date": row.date,
                        "forecastWh": row.forecast_wh,
                        "actualWh": row.actual_wh,
                        "ratio": row.ratio,
                        "status": row.status,
                        "reason": row.reason,
                    }
                    for row in details.rows
                ],
            }
            for slot, details in sorted(explainability.slots.items())
        },
    }


def _read_number(raw_value: Any, default: float | None) -> float | None:
    if isinstance(raw_value, (int, float)) and not isinstance(raw_value, bool):
        return float(raw_value)
    return default


def read_bias_config(config: dict[str, Any]) -> BiasConfig:
    forecast = read_mapping(config_value(config, "energy_nodes.solar.forecast"))
    # Every solar bias setting lives under ``data_and_learning.solar_bias`` (the
    # v19 relocation, renamed in v32). Load refuses any document older than v32,
    # so no legacy path or alias handling is needed at this layer.
    training = read_mapping(config.get("data_and_learning"))
    bias = read_mapping(training.get("solar_bias"))

    enabled = bias.get("enabled", SOLAR_BIAS_DEFAULT_ENABLED)
    min_history_days = int(
        _read_number(bias.get("min_history_days"), SOLAR_BIAS_DEFAULT_MIN_HISTORY_DAYS)
    )
    max_training_window_days = int(
        _read_number(
            bias.get("max_training_window_days"),
            SOLAR_BIAS_DEFAULT_MAX_TRAINING_WINDOW_DAYS,
        )
    )
    # Section-level since v18 — the schedule drives the whole nightly
    # training batch.
    training_time = training.get("training_time", SOLAR_BIAS_DEFAULT_TRAINING_TIME)
    clamp_min = _read_number(bias.get("clamp_min"), SOLAR_BIAS_DEFAULT_CLAMP_MIN)
    clamp_max = _read_number(bias.get("clamp_max"), SOLAR_BIAS_DEFAULT_CLAMP_MAX)
    min_valid_slot_days = int(
        _read_number(
            bias.get("min_valid_slot_days"), SOLAR_BIAS_DEFAULT_MIN_VALID_SLOT_DAYS
        )
    )
    aggregation_method = bias.get(
        "aggregation_method", SOLAR_BIAS_DEFAULT_AGGREGATION_METHOD
    )
    max_interpolated_consecutive_slots = max(
        0,
        int(
            _read_number(
                bias.get("max_interpolated_consecutive_slots"),
                SOLAR_BIAS_DEFAULT_MAX_INTERPOLATED_CONSECUTIVE_SLOTS,
            )
        ),
    )
    slot_invalidation = read_mapping(bias.get("slot_invalidation"))
    live_day_ratio = read_mapping(bias.get("live_day_ratio"))
    daily_energy_entity_ids = read_solar_forecast_entities(config)
    # The documented fallback uses the solar forecast's meter when bias has none.
    total_energy_entity_id = read_entity_id(
        bias.get("total_energy_entity_id") or forecast.get("total_energy_entity_id")
    )
    slot_invalidation_max_battery_soc_percent = _read_number(
        slot_invalidation.get("max_battery_soc_percent"), None
    )

    curtailment_max_export_w = _read_number(
        slot_invalidation.get("curtailment_max_export_w"),
        SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_EXPORT_W,
    )
    curtailment_max_actual_forecast_ratio = _read_number(
        slot_invalidation.get("curtailment_max_actual_forecast_ratio"),
        SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_ACTUAL_FORECAST_RATIO,
    )

    slot_invalidation_data_glitch_max_slot_wh = _read_number(
        slot_invalidation.get("data_glitch_max_slot_wh"), None
    )
    slot_invalidation_data_glitch_min_neighbour_forecast_wh = _read_number(
        slot_invalidation.get("data_glitch_min_neighbour_forecast_wh"),
        SOLAR_BIAS_DEFAULT_DATA_GLITCH_MIN_NEIGHBOUR_FORECAST_WH,
    )
    slot_invalidation_data_glitch_backfill_max_minutes = int(
        _read_number(
            slot_invalidation.get("data_glitch_backfill_max_minutes"),
            SOLAR_BIAS_DEFAULT_DATA_GLITCH_BACKFILL_MAX_MINUTES,
        )
    )

    battery_soc_entity_id = None
    grid_power_entity_id = None
    grid_power_inverted = None
    energy_nodes = read_mapping(config.get("energy_nodes"))
    if slot_invalidation_max_battery_soc_percent is not None:
        battery = read_battery_entity_config(config)
        battery_soc_entity_id = (
            battery.capacity_entity_id if battery is not None else None
        )
        grid = read_mapping(energy_nodes.get("grid"))
        grid_power_entity_id = read_grid_entities(config).get("power")
        grid_power_inverted = is_power_inverted(grid, "grid")

    solar_max_power_w = None
    if slot_invalidation_data_glitch_max_slot_wh is None:
        power = read_float(config_value(config, "energy_nodes.solar.max_power"))
        if power is not None and power > 0:
            solar_max_power_w = power

    return BiasConfig(
        battery_soc_entity_id=battery_soc_entity_id,
        grid_power_entity_id=grid_power_entity_id,
        grid_power_inverted=grid_power_inverted,
        solar_max_power_w=solar_max_power_w,
        enabled=enabled,
        min_history_days=min_history_days,
        training_time=training_time,
        clamp_min=clamp_min,
        clamp_max=clamp_max,
        min_valid_slot_days=min_valid_slot_days,
        aggregation_method=aggregation_method,
        max_interpolated_consecutive_slots=max_interpolated_consecutive_slots,
        daily_energy_entity_ids=daily_energy_entity_ids,
        total_energy_entity_id=total_energy_entity_id,
        slot_invalidation_max_battery_soc_percent=(
            slot_invalidation_max_battery_soc_percent
        ),
        slot_invalidation_curtailment_max_export_w=curtailment_max_export_w,
        slot_invalidation_curtailment_max_actual_forecast_ratio=(
            curtailment_max_actual_forecast_ratio
        ),
        slot_invalidation_data_glitch_max_slot_wh=(
            slot_invalidation_data_glitch_max_slot_wh
        ),
        slot_invalidation_data_glitch_min_neighbour_forecast_wh=(
            slot_invalidation_data_glitch_min_neighbour_forecast_wh
        ),
        slot_invalidation_data_glitch_backfill_max_minutes=(
            slot_invalidation_data_glitch_backfill_max_minutes
        ),
        max_training_window_days=max_training_window_days,
        live_day_ratio_enabled=live_day_ratio.get(
            "enabled", SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_ENABLED
        ),
        live_day_ratio_full_confidence_share=_read_number(
            live_day_ratio.get("full_confidence_share"),
            SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_FULL_CONFIDENCE_SHARE,
        ),
        live_day_ratio_min_ratio=_read_number(
            live_day_ratio.get("min_ratio"),
            SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MIN_RATIO,
        ),
        live_day_ratio_max_ratio=_read_number(
            live_day_ratio.get("max_ratio"),
            SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MAX_RATIO,
        ),
    )
