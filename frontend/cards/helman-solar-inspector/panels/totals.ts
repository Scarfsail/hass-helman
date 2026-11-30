import { html } from "lit";
import type { DayCoverage, InspectorPayload, SeriesKey } from "../inspector-day-model";
import { formatIncompleteNote } from "../inspector-format";
import {
  renderCorrectionsTile,
  renderFamilyRow,
  renderHouseForecastErrorMetric,
  renderMoneyMetrics,
  type PanelContext,
} from "./metrics";

/**
 * The day's totals.
 *
 * Read off `payload.totals`, never summed from the series: the backend counts
 * the slot in progress in them, deliberately, and a sum of the drawn series
 * would not. The forecast corrections follow the solar tile, whose forecast is
 * their last layer.
 */
export function renderTotals(
  ctx: PanelContext,
  payload: InspectorPayload,
  options: {
    coverage: DayCoverage;
    /** Whether the day is over, so its house forecast can be judged. */
    past: boolean;
    houseFocus: boolean;
    hideMoneyStrip: boolean;
  },
) {
  const t = ctx.t;
  const totals = payload.totals;
  // The sentence naming what a series' day total is short by, or null for a
  // series with no hole.
  const incomplete = (series: SeriesKey): string | null => {
    const coverage = options.coverage.series.get(series);
    return coverage
      ? formatIncompleteNote(t, "bias_correction.inspector.partial_total", coverage.missing, coverage.expected)
      : null;
  };
  return html`
    <div class="metrics-section">
      <strong>${t("bias_correction.inspector.daily_totals")}</strong>
      <div class="metric-grid">
        ${renderFamilyRow(ctx, "solar", totals.correctedWh, totals.actualWh, incomplete)}
        ${renderCorrectionsTile(ctx, totals, {
          stored: payload.layersStored,
          toggle: true,
          incomplete: incomplete("corrected"),
        })}
        ${renderFamilyRow(ctx, "house", totals.houseForecastWh, totals.houseActualWh, incomplete)}
        ${options.houseFocus && options.past
          ? renderHouseForecastErrorMetric(
            ctx,
            totals.houseForecastWh,
            totals.houseActualWh,
            [incomplete("houseForecast"), incomplete("houseActual")]
              .filter((note) => note !== null).join(" · ") || null,
          )
          : ""}
        ${renderFamilyRow(ctx, "grid", totals.gridForecastWh, totals.gridActualWh, incomplete)}
        ${renderFamilyRow(ctx, "battery", totals.batteryForecastWh, totals.batteryActualWh, incomplete)}
        ${options.hideMoneyStrip ? "" : renderMoneyMetrics(ctx, payload, null)}
      </div>
    </div>
  `;
}
