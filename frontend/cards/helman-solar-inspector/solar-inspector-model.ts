export type InspectorPoint = {
  slot: string;
  valueWh: number;
  /** Why an invalidated point was kept out of training, when the backend knows: a snow episode (#798). */
  reason?: "snow";
};
export type ApplianceComponent = {
  /**
   * The device's energy stat, or null for a scheduled appliance with no meter
   * configured — it has demand to report but no sensor to open.
   */
  entityId: string | null;
  label: string;
  wh: number;
  /** The device's controlling switch, where the power card knows one. */
  switchEntityId: string | null;
  /**
   * The device's live power (W) sensor, where the power card knows one — the
   * entity a box opens on click. Falls back to {@link entityId} (the energy
   * stat) only where the tree resolved no power sensor.
   */
  powerEntityId: string | null;
  /**
   * A shiftable appliance — a configured deferrable controllable. A property of
   * the device, not of the slot: it stays true in slots nothing scheduled it.
   */
  deferrable: boolean;
  /**
   * The controllables this appliance is — the ids the schedule keys their
   * assignments by, which {@link entityId} (a meter) is not. A forecast row is
   * one scheduled appliance and names exactly one; a measured row is one meter
   * and names every controllable behind it.
   */
  controllableIds: string[];
};
export type HouseBreakdownPoint = {
  slot: string;
  unmeasuredWh: number;
  appliances: ApplianceComponent[];
};
export type FactorPoint = { slot: string; factor: number };
export type ImpactPoint = {
  slot: string;
  rawWh: number | null;
  correctedWh: number | null;
  impactWh: number | null;
  factor: number | null;
};
export type ContributionRow = {
  date: string;
  forecastWh: number | null;
  actualWh: number | null;
  ratio: number | null;
  status: string;
  reason: string | null;
};
export type InterpolationAnchors = {
  left: string | null;
  right: string | null;
};
export type TrainingSlotExplainability = {
  factor: number | null;
  rawRatio: number | null;
  clamped: boolean;
  forecastSumWh: number;
  actualSumWh: number;
  rows: ContributionRow[];
  interpolated?: boolean;
  interpolationAnchors?: InterpolationAnchors | null;
};
export type TrainingExplainability = {
  trainedAt: string;
  aggregationMethod: string;
  slots: Record<string, TrainingSlotExplainability>;
};

export function resolveSelectedImpactSlot(
  impacts: ImpactPoint[],
  selectedSlot: string | null,
): string | null {
  if (
    selectedSlot &&
    impacts.some((point) => point.slot === selectedSlot)
  ) {
    return selectedSlot;
  }
  return null;
}

export function findTrainingSlot(
  explainability: TrainingExplainability | null,
  slot: string | null,
): TrainingSlotExplainability | null {
  if (!explainability || !slot) return null;
  return explainability.slots[slot] ?? null;
}

export function resolveSelectedTrainingDate(
  rows: ContributionRow[],
  preferredDate: string | null,
  selectedTrainingDate: string | null,
): string | null {
  if (
    preferredDate &&
    rows.some((row) => row.date === preferredDate)
  ) {
    return preferredDate;
  }
  if (
    selectedTrainingDate &&
    rows.some((row) => row.date === selectedTrainingDate)
  ) {
    return selectedTrainingDate;
  }
  return null;
}

export type BatterySocPoint = { slot: string; pct: number };


export type HouseForecastError = { errorWh: number; errorPct: number };

/**
 * How far the house forecast missed: actual minus predicted, so a positive
 * error is an under-prediction, and that as a share of the actual.
 *
 * Both inputs are consumption magnitudes (positive Wh); the day payload carries
 * house series negated, so callers flip them before asking. Null when either
 * side is unknown or nothing was consumed, where a percentage means nothing.
 */
export function houseForecastError(
  forecastWh: number | null,
  actualWh: number | null,
): HouseForecastError | null {
  if (forecastWh === null || actualWh === null || actualWh === 0) return null;
  const errorWh = actualWh - forecastWh;
  return { errorWh, errorPct: (errorWh / actualWh) * 100 };
}

/** The error's share of the actual, signed so an under-prediction reads "+"; `short` is a whole number without its unit. */
export function formatHouseForecastErrorPct({ errorPct }: HouseForecastError, short = false): string {
  const pct = short ? Math.round(errorPct) : errorPct;
  return `${pct > 0 ? "+" : ""}${short ? pct : `${pct.toFixed(1)} %`}`;
}
