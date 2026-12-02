import { html, type TemplateResult } from "lit";
import "../../shared/correction-layers";
import type { CorrectionLayerTotals } from "../../shared/correction-layers";
import { chipFill } from "../../shared/ledger-row";
import type { HomeAssistant } from "../../../types/ha";
import { GRID_EXPORT_COLOR, GRID_IMPORT_COLOR, NEUTRAL_COLOR } from "../../color-utils";
import { CHART_COLORS } from "../chart-colors";
import type { InspectorPayload, SeriesKey } from "../inspector-day-model";
import {
  FAMILIES,
  formatPct,
  formatSignedWh,
  formatWh,
  negateWh,
  seriesLabel,
  type FamilyKey,
  type Translate,
} from "../inspector-format";
import { currencyFromPriceUnit, sumMoney, UNPRICED_MONEY, type MoneyPoint, type MoneyTotals } from "../money-model";
import { expandSlotsToNative } from "../slot-aggregation.js";
import { formatHouseForecastErrorPct, houseForecastError } from "../solar-inspector-model.js";

/**
 * The rows every metrics panel is built from, and the ledger they sit in.
 *
 * The panels are render helpers rather than elements: they draw into the
 * inspector's own shadow root and are styled by its stylesheet
 * (`../inspector-styles.ts`), so a selector that finds a row finds it in any
 * panel. What each needs from the card comes in as a `PanelContext`.
 */

/** What a panel reads off the card it is drawn into. */
export interface PanelContext {
  hass?: HomeAssistant;
  t: Translate;
  /** Whether the config allows this series at all. */
  isSeriesEnabled(series: SeriesKey): boolean;
  /** Whether the series is drawn: allowed, and not hidden by the legend. */
  isSeriesVisible(series: SeriesKey): boolean;
  toggleSeries(series: SeriesKey): void;
  /** Hide or show a merged row's series together, driven off its shown state. */
  toggleSeriesGroup(series: SeriesKey[], visible: boolean): void;
  /**
   * Whether the forecast corrections are open: their layer rows, and with them
   * the dashed line before each correction on the chart, the impact strip and
   * the slot diagnostics.
   */
  correctionsShown: boolean;
  toggleCorrections(): void;
  /** The card's `hide_corrections`: no forecast corrections anywhere. */
  hideCorrections: boolean;
}

/** A row, or "" where its metric is absent and the row is not drawn. */
export type LedgerRow = TemplateResult | "";

export type LedgerGroupKey = "solar" | "grid" | "home";

/** Each group's swatch, the colour of the quantity it is named after. */
const LEDGER_GROUP_COLORS: Record<LedgerGroupKey, string> = {
  solar: CHART_COLORS.corrected,
  grid: CHART_COLORS.grid,
  home: CHART_COLORS.house,
};

/**
 * The metrics as a ledger: Solar, Grid and Home side by side, each a short
 * table with the actual and the forecast in two equal-width columns, so a
 * chip's width means nothing and the figures line up down a column. The
 * column titles share the group's heading row, and are hidden over a group
 * none of whose rows fills the columns. A group with no rows is left out; on
 * a narrow card the groups stack.
 *
 * `forecast: false` drops the forecast column, for the span views, whose
 * figures are all measured.
 *
 * `corrections` leads the Solar group with the forecast corrections: its head
 * then titles their correction and forecast columns, and a sub-head the
 * actual and forecast of the rows after them, so the forecast column reads
 * from the raw forecast down to the production's.
 */
export function renderLedger(
  ctx: PanelContext,
  groups: Record<LedgerGroupKey, LedgerRow[]>,
  options: { forecast: boolean; corrections?: LedgerRow } = { forecast: true },
) {
  const forecastColumn = html`<span class="ledger-column">${ctx.t("bias_correction.inspector.column_forecast")}</span>`;
  const columns = html`
    <span class="ledger-column">${ctx.t("bias_correction.inspector.column_actual")}</span>
    ${options.forecast ? forecastColumn : ""}
  `;
  const shown = (Object.keys(groups) as LedgerGroupKey[])
    .map((key) => ({
      key,
      lead: key === "solar" ? options.corrections ?? "" : "",
      rows: groups[key].filter((row) => row !== ""),
    }))
    .filter((group) => group.lead !== "" || group.rows.length > 0);
  return html`
    <div class="ledger ${options.forecast ? "" : "actual-only"}">
      ${shown.map(({ key, lead, rows }) => html`
        <div class="ledger-group" data-group=${key}>
          <div class="ledger-head ${lead ? "lead" : ""}">
            <span class="ledger-name"><span class="ledger-swatch" style=${`background: ${LEDGER_GROUP_COLORS[key]}`}></span>${ctx.t(`bias_correction.inspector.ledger.${key}`)}</span>
            ${lead
              ? html`<span class="ledger-column correction">${ctx.t("node_detail.shared.correction_layers.correction")}</span>${forecastColumn}`
              : columns}
          </div>
          ${lead}
          ${lead && rows.length ? html`<div class="ledger-head sub"><span></span>${columns}</div>` : ""}
          ${rows}
        </div>
      `)}
    </div>
  `;
}

type MergedPart = { value: string; present: boolean; title: string; incomplete: string | null };

/**
 * A family's row label in the ledger, where the group already names what it
 * is about: Solar › Production, Grid › Energy. The rest keep their own.
 */
const LEDGER_LABELS: Partial<Record<FamilyKey, string>> = {
  solar: "ledger.production",
  grid: "ledger.energy",
};

/**
 * One family's forecast/actual pair as a single ledger row.
 *
 * `incomplete` names what the series behind a value is short by, or null when
 * it is whole -- the day totals pass one, a selection does not.
 */
export function renderFamilyRow(
  ctx: PanelContext,
  key: FamilyKey,
  forecast: number | null,
  actual: number | null,
  incomplete: (series: SeriesKey) => string | null = () => null,
): LedgerRow {
  const family = FAMILIES[key];
  const part = (value: number | null, series: SeriesKey): MergedPart => {
    const signed = family.sign < 0 ? negateWh(value) : value;
    return mergedPart(
      signed,
      family.unit === "pct" ? formatPct(ctx.t, signed) : formatWh(ctx.t, signed),
      seriesLabel(ctx.t, series),
      incomplete(series),
    );
  };
  return renderMergedMetric(
    ctx,
    ctx.t(`bias_correction.inspector.${LEDGER_LABELS[key] ?? family.label}`),
    family.color,
    part(forecast, family.forecast),
    part(actual, family.actual),
    family.forecast,
    family.actual,
  );
}

/**
 * One value inside a row, tagged with whether it is present so the caller can
 * leave its cell empty. `title` names the underlying series for the hover
 * tooltip the row label does not spell out. `incomplete` is the day-total
 * counterpart of the chart's partial-bucket marks: the sentence naming what
 * the series behind this value is short by, or null when it is whole. The sum
 * is real either way, so the chip keeps it and says how much of the day stands
 * behind it rather than presenting it as the day's finished figure.
 */
function mergedPart(value: number | null, formatted: string, title: string, incomplete: string | null): MergedPart {
  return {
    value: formatted,
    present: value !== null && Number.isFinite(value),
    title,
    incomplete,
  };
}

/**
 * A value chip: the actual flat, the forecast hatched, each in its own column.
 * An absent value keeps its column as an empty cell, so the chips of the next
 * row still line up under it.
 */
function valueCell(
  color: string,
  part: { value: string; present: boolean; title: string; incomplete?: string | null },
  isForecast: boolean,
): TemplateResult {
  if (!part.present) return html`<span class="ledger-empty"></span>`;
  return html`
    <span
      class="metric-value metric-chip"
      style=${`background: ${chipFill(color, isForecast)};`}
      title=${part.incomplete ? `${part.title} — ${part.incomplete}` : part.title}
    >${part.value}${part.incomplete ? html`<sup class="incomplete-mark">*</sup>` : ""}</span>
  `;
}

/** A row's label, after a rail in the metric's colour. */
function rowLabel(label: string, color: string | undefined): TemplateResult {
  return html`<span class="metric-label" style=${color ? `--rail: ${color}` : ""}>${label}</span>`;
}

/**
 * A forecast/actual pair drawn as one row: the actual in the flat chip, the
 * forecast in the hatched one, so the two read as one quantity seen twice.
 * The row toggles both series at once. A pair with neither value is not drawn.
 */
function renderMergedMetric(
  ctx: PanelContext,
  label: string,
  color: string,
  forecast: MergedPart,
  actual: MergedPart,
  forecastSeries: SeriesKey,
  actualSeries: SeriesKey,
): LedgerRow {
  // Half a pair can be dropped from the config on its own, and then its chip
  // would report a number for a band that is never drawn; with both dropped
  // the row would be a legend toggle that cannot be un-dimmed.
  const forecastShown = ctx.isSeriesEnabled(forecastSeries) && forecast.present;
  const actualShown = ctx.isSeriesEnabled(actualSeries) && actual.present;
  if (!forecastShown && !actualShown) return "";
  const toggled = [forecastSeries, actualSeries].filter((key) => ctx.isSeriesEnabled(key));
  const visible = ctx.isSeriesVisible(forecastSeries) || ctx.isSeriesVisible(actualSeries);
  return html`
    <button
      class="metric-card legend-toggle merged ${visible ? "" : "hidden-series"}"
      type="button"
      aria-pressed=${visible ? "true" : "false"}
      title=${ctx.t(
        visible
          ? "bias_correction.inspector.legend_hide_series"
          : "bias_correction.inspector.legend_show_series",
      )}
      @click=${() => ctx.toggleSeriesGroup(toggled, visible)}
    >
      ${rowLabel(label, color)}
      ${valueCell(color, { ...actual, present: actualShown }, false)}
      ${valueCell(color, { ...forecast, present: forecastShown }, true)}
    </button>
  `;
}

/**
 * A money row: the merged metric's shape without its legend toggle, since
 * money is derived from the series rather than being one, and there is
 * nothing on the chart for a click to hide. A row neither vintage priced is
 * not drawn.
 */
function renderMoneyMetric(
  label: string,
  color: string,
  actual: { value: string; present: boolean; title: string },
  forecast: { value: string; present: boolean; title: string },
): LedgerRow {
  if (!actual.present && !forecast.present) return "";
  return html`
    <div class="metric-card merged">
      ${rowLabel(label, color)}
      ${valueCell(color, actual, false)}
      ${valueCell(color, forecast, true)}
    </div>
  `;
}

/**
 * The three money rows, over the whole day or a selection.
 *
 * The day reads the payload's own totals, which count the slot in progress
 * exactly as every energy total does. A selection sums the drawn series
 * instead, so it excludes that slot exactly as the energy figures beside it
 * in the selection panel do. Two rules, but each row follows the same one as
 * the energy it sits next to — which is the whole point.
 *
 * An unpriced direction shows nothing rather than a zero: a day past the
 * recorder's reach has real exported kWh at an unknown rate, and "earned 0"
 * would be a claim the data does not support. Per *direction* and per row,
 * not per vintage -- a day whose import rail is filled from the configured
 * windows and whose export rail predates the sell-price entity prices one
 * side and not the other, and the gain row is the one that has to admit it.
 * The net row then admits it too: with a direction unknown there is no
 * honest balance, only the priced side wearing the other's name.
 */
export function renderMoneyMetrics(
  ctx: PanelContext,
  payload: InspectorPayload,
  selection: { slots: string[]; slotMinutes: number } | null,
): LedgerRow[] {
  const currency = currencyFromPriceUnit(payload.priceUnit);
  // The selection is on the inspector's current slot width; money is on the
  // rails' own 15-minute grid. A 60-minute selection therefore has to claim
  // all four quarters it spans, or its sums would count only the first.
  const railSlots = selection === null ? null : expandSlotsToNative(selection.slots, selection.slotMinutes);
  // Presence is asked of the *selection*, not the day. Reading it day-wide
  // would print "0.00" against an hour tonight simply because this morning
  // had actuals -- claiming a future hour has already cost nothing, which is
  // the one thing every other row in this panel is careful not to do. It
  // needs no flag of its own: an amount is null exactly where it is unknown,
  // and a selection nothing priced sums to three nulls.
  const summed = (
    points: readonly MoneyPoint[],
    dayTotals: MoneyTotals | null,
  ): MoneyTotals =>
    railSlots === null
      ? dayTotals ?? UNPRICED_MONEY
      : sumMoney(points, railSlots);
  const actual = summed(payload.series.moneyActual, payload.totals.moneyActual);
  const forecast = summed(
    payload.series.moneyForecast,
    payload.totals.moneyForecast,
  );
  const part = (totals: MoneyTotals, key: keyof MoneyTotals, title: string) => {
    const amount = totals[key];
    const present = amount !== null && Number.isFinite(amount);
    return {
      value: present ? `${amount.toFixed(2)} ${currency}`.trim() : "—",
      present,
      title,
    };
  };
  const row = (labelKey: string, color: string, key: keyof MoneyTotals) =>
    renderMoneyMetric(
      ctx.t(`bias_correction.inspector.${labelKey}`),
      color,
      part(actual, key, ctx.t("bias_correction.inspector.column_actual")),
      part(forecast, key, ctx.t("bias_correction.inspector.column_forecast")),
    );
  return [
    row("import_cost", GRID_IMPORT_COLOR, "cost"),
    row("export_gain", GRID_EXPORT_COLOR, "gain"),
    row("net_cost", NEUTRAL_COLOR, "net"),
  ];
}

/**
 * The house forecast's miss, actual minus predicted, in energy and as a share
 * of the actual. Takes consumption magnitudes (the payload's house series are
 * negative). Absent where either side is missing, so it never claims a miss
 * it cannot measure.
 */
export function renderHouseForecastErrorMetric(
  ctx: PanelContext,
  forecastWh: number | null,
  actualWh: number | null,
  incomplete: string | null = null,
): LedgerRow {
  // Read off both series, so the allowlist has to let both through.
  if (!ctx.isSeriesEnabled("houseForecast") || !ctx.isSeriesEnabled("houseActual")) return "";
  const error = houseForecastError(forecastWh, actualWh);
  if (error === null) return "";
  return renderMetric(
    ctx.t("bias_correction.inspector.house_forecast_error"),
    `${formatSignedWh(ctx.t, error.errorWh)} (${formatHouseForecastErrorPct(error)})`,
    CHART_COLORS.house,
    { incomplete },
  );
}

/**
 * The forecast corrections that lead the Solar group: the raw forecast, and
 * opened Slots, Snow and Live, over the day, a selection or a span.
 *
 * Opening them is the switch for the correction lines, so the day view draws
 * the lines, the impact strip and the slot diagnostics while they are open;
 * the span views' chart has no lines, so there it only opens them.
 * `incomplete` marks a sum some slots or columns are left out of.
 */
export function renderCorrectionsStrip(
  ctx: PanelContext,
  layers: CorrectionLayerTotals,
  options: { stored: boolean; incomplete?: string | null },
): LedgerRow {
  if (ctx.hideCorrections) return "";
  return html`<helman-correction-layers
    data-corrections
    .layers=${layers}
    .stored=${options.stored}
    .incomplete=${options.incomplete ?? null}
    .open=${ctx.correctionsShown}
    .localize=${ctx.t}
    @corrections-toggle=${() => ctx.toggleCorrections()}
  ></helman-correction-layers>`;
}

/**
 * A row with one value rather than a forecast/actual pair. `actual` puts it in
 * the actual column as a flat chip, for the span views' measured figures; by
 * default it spans both columns as plain text, for a figure that is neither,
 * such as a factor or a price. A null value is an absent metric: no row.
 */
export function renderMetric(
  label: string,
  value: string | null,
  color?: string,
  options: { actual?: boolean; incomplete?: string | null } = {},
): LedgerRow {
  if (value === null) return "";
  const incomplete = options.incomplete ?? null;
  const cell = options.actual && color
    ? valueCell(color, { value, present: true, title: label, incomplete }, false)
    : html`<span class="metric-value wide" title=${incomplete ?? ""}>${value}${incomplete ? html`<sup class="incomplete-mark">*</sup>` : ""}</span>`;
  return html`
    <div class="metric-card">
      ${rowLabel(label, color)}
      ${cell}
    </div>
  `;
}
