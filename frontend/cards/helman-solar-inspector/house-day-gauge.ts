import { css, html, nothing } from "lit";
import type { LocalizeFunction } from "../localize/localize";
import { formatKwh } from "../shared/format";
import type { SolarInspectorDayPill } from "./day-pill-model";
import { formatHouseForecastErrorPct, houseForecastError } from "./solar-inspector-model";

/**
 * The house-focused day's one bar: the measured day solid, with a tick where the
 * forecast had put it -- so an under-prediction is a fill running past its tick
 * and an over-prediction one stopping short.
 */
export const houseDayGaugeStyles = css`
  .day-aggregate-gauge {
    box-sizing: border-box;
    position: relative;
    display: flex;
    align-items: center;
    overflow: hidden;
    min-width: 0;
    min-height: 14px;
    margin: auto 4px 0;
    padding: 0 4px;
    border-radius: 4px;
    font-size: 0.64rem;
    font-weight: 700;
    line-height: 1.2;
    white-space: nowrap;
    background: color-mix(in srgb, var(--helman-house) 8%, transparent);
    color: color-mix(in srgb, var(--helman-house) 30%, var(--primary-text-color));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--helman-house) 14%, var(--divider-color));
  }

  .day-aggregate-gauge.unavailable {
    opacity: 0.4;
  }

  .day-aggregate-gauge-fill {
    position: absolute;
    inset: 0 auto 0 0;
    z-index: 0;
    border-radius: inherit;
    background: color-mix(in srgb, var(--helman-house) 34%, transparent);
  }

  .day-aggregate-gauge-value {
    position: relative;
    z-index: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-variant-numeric: tabular-nums;
  }

  .house-forecast-tick {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    z-index: 1;
    background: var(--helman-house);
    transform: translateX(-50%);
  }
`;

/**
 * A past day's house energy: the actual as the fill, the prediction as a
 * tick, both against `maxWh`. Any day without an actual -- today and later
 * among them, which the model gives no house figures -- reads unavailable.
 */
export function renderHouseDayGauge(pill: SolarInspectorDayPill, maxWh: number, localize: LocalizeFunction) {
  const actualWh = pill.house?.actualWh ?? null;
  if (actualWh === null) {
    return html`<div class="day-aggregate-gauge house unavailable" aria-hidden="true"></div>`;
  }
  const forecastWh = pill.house?.forecastWh ?? null;
  const scalePct = (wh: number) => maxWh > 0 ? Math.min(Math.max(wh / maxWh, 0) * 100, 100) : 0;
  const widthPct = scalePct(actualWh);
  const error = houseForecastError(forecastWh, actualWh);
  const kwh = (wh: number) => `${formatKwh(wh / 1000, { precision: "gauge" })} kWh`;
  const title = [
    forecastWh === null
      ? null
      : `${localize("bias_correction.inspector.house_pill_predicted")} ${kwh(forecastWh)}`,
    `${localize("bias_correction.inspector.house_pill_actual")} ${kwh(actualWh)}`,
    error === null
      ? null
      : `${localize("bias_correction.inspector.house_pill_error")} ${formatHouseForecastErrorPct(error)}`,
  ].filter((part) => part !== null).join(" · ");
  return html`
    <div class="day-aggregate-gauge house" role="img" aria-label=${title} title=${title}>
      ${widthPct > 0 ? html`<span
        class="day-aggregate-gauge-fill"
        style=${`width:${widthPct}%;`}
        aria-hidden="true"
      ></span>` : nothing}
      ${forecastWh === null ? nothing : html`<span
        class="house-forecast-tick"
        style=${`left:${scalePct(forecastWh)}%;`}
        aria-hidden="true"
      ></span>`}
      <span class="day-aggregate-gauge-value">${formatKwh(actualWh / 1000, { precision: "gauge" })}</span>
    </div>
  `;
}
