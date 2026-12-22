import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { HouseModeDTO, HouseModePeriodDTO, HouseModesPayload } from "../helman-api";
import { fillTemplate, getLocalizeFunction } from "../localize/localize";
import { boldTemplate } from "../node-detail/detail-section";
import { fireEvent } from "../shared/fire-event";
import { houseModeColor, houseModeDateTime, houseModeIcon, houseModeName } from "../shared/house-modes";
import { resolveLocale } from "../shared/resolve-locale";
import { getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import { daysBetween } from "../shared/time/day-key";
import type { ChartLayout } from "./inspector-day-model";

const ICON_PX = 16;
const GAP_PX = 4;
const PADDING_PX = 6;
/** The width of one character, estimated as the area label of the day line chart does. */
const CHAR_PX = 7;

/**
 * The lane above the inspector's energy chart: the periods of the house modes
 * with their own consumption forecast, on the chart's time axis, each with its
 * mode and end. Nothing at all when none touches the hours on screen.
 *
 * It draws `forecastPeriods`, the quarter hours the forecast is made for, not
 * the exact periods. A press on one fires `house-mode-open`.
 */
@customElement("helman-solar-house-mode-lane")
export class HelmanSolarHouseModeLane extends LitElement {
    static styles = css`
        :host { display: block; }
        .lane { position: relative; height: 24px; }
        /* Sized by its period alone, so nothing in it may widen it. */
        button { position: absolute; top: 0; box-sizing: border-box; display: flex; align-items: center; gap: ${GAP_PX}px;
            height: 21px; margin: 0; border: 0; border-bottom: 2px solid var(--mode-color); border-radius: 2px 2px 0 0; overflow: hidden;
            background: color-mix(in srgb, var(--mode-color) 25%, transparent); color: var(--primary-text-color);
            font: inherit; font-size: 12px; line-height: 1; white-space: nowrap; cursor: pointer; }
        button:hover { background: color-mix(in srgb, var(--mode-color) 35%, transparent); }
        button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: -2px; }
        ha-icon { flex: none; display: flex; --mdc-icon-size: ${ICON_PX}px; color: var(--mode-color); }
    `;

    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public houseModes!: HouseModesPayload;
    /** The day the layout's minutes count from, `YYYY-MM-DD`. */
    @property() public date = "";
    @property() public timeZone = "UTC";
    @property({ attribute: false }) public layout!: ChartLayout;

    render() {
        const bars = this.houseModes.forecastPeriods.map((period) => this._renderBar(period)).filter((bar) => bar !== nothing);
        return bars.length ? html`<div class="lane">${bars}</div>` : nothing;
    }

    private _renderBar(period: HouseModePeriodDTO) {
        const { dayStartMinutes, dayEndMinutes, width, xForMinutes } = this.layout;
        const from = Math.max(this._minutes(period.start), dayStartMinutes);
        const to = Math.min(period.end === null ? Infinity : this._minutes(period.end), dayEndMinutes);
        if (from >= to) return nothing;
        const left = xForMinutes(from);
        const barWidth = xForMinutes(to) - left;

        const { modes } = this.houseModes;
        const localize = getLocalizeFunction(this.hass);
        const mode = houseModeName(modes, period.mode, localize);
        const template = period.end === null ? localize("house_mode.running_open") : fillTemplate(localize("house_mode.running"), {
            time: houseModeDateTime(Date.parse(period.end), Date.now(), resolveLocale(this.hass), this.timeZone),
        });
        const text = fillTemplate(template, { mode });
        const showsIcon = barWidth >= ICON_PX;
        const showsText = barWidth >= 2 * PADDING_PX + ICON_PX + GAP_PX + text.length * CHAR_PX;
        const padding = Math.max(0, Math.min(PADDING_PX, (barWidth - ICON_PX) / 2));
        const percent = (px: number) => `${(px / width) * 100}%`;
        return html`
            <button type="button" title=${text} aria-label=${text}
                style="left: ${percent(left)}; width: ${percent(barWidth)}; padding: 0 ${padding}px; --mode-color: ${houseModeColor(modes, period.mode)}"
                @click=${() => fireEvent(this, "house-mode-open", undefined)}>
                ${showsIcon ? html`<ha-icon .icon=${houseModeIcon(this._mode(period))}></ha-icon>` : nothing}
                ${showsText ? html`<span>${boldTemplate(template, { mode })}</span>` : nothing}
            </button>
        `;
    }

    private _mode(period: HouseModePeriodDTO): HouseModeDTO {
        return this.houseModes.modes.find((mode) => mode.id === period.mode)!;
    }

    /** An instant in minutes of the drawn day by the clock: below 0 the day before, past 1440 the day after. */
    private _minutes(iso: string): number {
        const { dayKey, hour, minute } = getScheduleLocalTimeParts(iso, this.timeZone)!;
        return daysBetween(this.date, dayKey) * 1440 + hour * 60 + minute;
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-solar-house-mode-lane": HelmanSolarHouseModeLane;
    }
}
