import { html } from "lit";
import { resolveLocale } from "../../shared/resolve-locale";
import type { DayCoverage, InspectorPayload, SeriesKey } from "../inspector-day-model";
import { formatIncompleteNote } from "../inspector-format";
import {
  renderCorrectionsStrip,
  renderFamilyRow,
  renderHouseForecastErrorMetric,
  renderLedger,
  renderMoneyMetrics,
  type PanelContext,
} from "./metrics";

/**
 * The day's totals.
 *
 * Read off `payload.totals`, never summed from the series: the backend counts
 * the slot in progress in them, deliberately, and a sum of the drawn series
 * would not. The heading names the day, because the window above can cover two.
 * The forecast corrections lead the solar group, above the production whose
 * forecast is their last layer.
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
  const notes = (...all: (string | null)[]) => all.filter((note) => note !== null).join(" · ") || null;
  // The layers are summed over the slots they were recorded for: with some
  // left out they are this day's figures so far, marked; with none recorded
  // the layer rows say so. A day with no forecast at all has nothing to miss.
  const layersRecorded = totals.finalWh !== null;
  const day = new Date(`${payload.date}T00:00:00Z`).toLocaleDateString(resolveLocale(ctx.hass), {
    timeZone: "UTC", weekday: "short", day: "numeric", month: "short",
  });
  return html`
    <div class="metrics-section">
      <strong>${t("bias_correction.inspector.daily_totals")} · ${day}</strong>
      ${renderLedger(ctx, {
        solar: [
          renderFamilyRow(ctx, "solar", totals.correctedWh, totals.actualWh, incomplete),
        ],
        grid: [
          renderFamilyRow(ctx, "gridImport", totals.gridImportForecastWh, totals.gridImportActualWh, incomplete),
          renderFamilyRow(ctx, "gridExport", totals.gridExportForecastWh, totals.gridExportActualWh, incomplete),
          ...(options.hideMoneyStrip ? [] : renderMoneyMetrics(ctx, payload, null)),
        ],
        home: [
          renderFamilyRow(ctx, "house", totals.houseForecastWh, totals.houseActualWh, incomplete),
          options.houseFocus && options.past
            ? renderHouseForecastErrorMetric(
              ctx,
              totals.houseForecastWh,
              totals.houseActualWh,
              notes(incomplete("houseForecast"), incomplete("houseActual")),
            )
            : "",
          renderFamilyRow(ctx, "batteryCharge", totals.batteryChargeForecastWh, totals.batteryChargeActualWh, incomplete),
          renderFamilyRow(ctx, "batteryDischarge", totals.batteryDischargeForecastWh, totals.batteryDischargeActualWh, incomplete),
        ],
      }, {
        forecast: true,
        corrections: renderCorrectionsStrip(ctx, totals, {
          stored: layersRecorded || totals.rawWh === null,
          incomplete: notes(
            incomplete("corrected"),
            layersRecorded && !payload.layersStored ? t("node_detail.shared.correction_layers.partial_day") : null,
          ),
        }),
      })}
    </div>
  `;
}
