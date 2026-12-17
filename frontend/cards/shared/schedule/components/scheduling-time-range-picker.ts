import { LitElement, css, html, unsafeCSS, type PropertyValues } from "lit-element";
import { customElement, property } from "lit/decorators.js";
import { nothing } from "lit-html";
import type { LocalizeFunction } from "../../../localize/localize";
import { formatSeconds } from "../../format";
import { pad2 } from "../../time/slot-time";
import { NARROW_VIEWPORT_PX } from "../../viewport";
import {
    groupEntityScheduleBoundariesByHour,
    type EntityScheduleHour,
    type EntityScheduleRange,
} from "../model/entity-day-schedule-model";
import { formatScheduleDayLabel } from "../model/schedule-time";

const HOUR_MS = 60 * 60 * 1000;

export type TimeRangeEnd = "from" | "to";

/** A named time for the open end; `time` is said after the label where the label alone does not tell it. */
export interface TimeRangeShortcut {
    key: string;
    label: string;
    time: string | null;
    atMs: number;
}

export interface TimeRangeEndToggleDetail {
    end: TimeRangeEnd;
}

/** Sent on every tap, also one on the time already set. */
export interface TimeRangeSelectDetail {
    end: TimeRangeEnd;
    atMs: number;
    source: "hour" | "minute" | "shortcut";
}

/**
 * When a block runs, as one sentence, and the picker for the end being edited.
 *
 * It only displays and reports: which end is open, what may be chosen and what
 * a choice does to the block are the editor's to say.
 */
@customElement("scheduling-time-range-picker")
export class SchedulingTimeRangePicker extends LitElement {
    static styles = css`
        :host {
            display: flex;
            flex-direction: column;
            gap: 16px;
        }

        button {
            color: var(--primary-text-color);
            font: inherit;
            cursor: pointer;
        }

        button:disabled {
            cursor: default;
            opacity: 0.35;
        }

        button:focus-visible {
            outline: 2px solid var(--primary-color);
            outline-offset: 2px;
        }

        .sentence {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 10px 14px;
            color: var(--secondary-text-color);
            font-size: 1.05rem;
        }

        .end {
            display: flex;
            align-items: center;
            gap: 14px;
            padding: 0;
            border: none;
            border-radius: 10px;
            background: none;
        }

        .end-label {
            color: var(--secondary-text-color);
        }

        .end-time {
            display: flex;
            align-items: center;
            gap: 4px;
            padding: 8px 8px 8px 14px;
            border: 1px solid var(--divider-color);
            border-radius: 10px;
            background: var(--card-background-color);
            font-size: 1.25rem;
            font-weight: 700;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
        }

        .end-time ha-icon {
            --mdc-icon-size: 20px;
            color: var(--secondary-text-color);
        }

        /* The end being edited stands out, its name as well as its time. */
        .end[aria-expanded="true"] .end-label {
            color: var(--primary-color);
            font-weight: 700;
        }

        .end[aria-expanded="true"] .end-time {
            border-color: var(--primary-color);
            background: color-mix(in srgb, var(--primary-color) 35%, var(--card-background-color));
            box-shadow: 0 0 0 1px var(--primary-color);
        }

        .minute[aria-pressed="true"],
        .shortcut[aria-pressed="true"] {
            border-color: var(--primary-color);
            background: color-mix(in srgb, var(--primary-color) 20%, var(--card-background-color));
        }

        .days {
            display: grid;
            /* As wide as twelve hours, so the lines between the days end with them. */
            grid-template-columns: auto minmax(0, 596px);
            gap: 8px 0;
            align-self: flex-start;
            padding: 8px 0;
            border: solid var(--divider-color);
            border-width: 1px 0;
        }

        /* A thin line between the days, across the label and the hours. */
        .day-label:not(:first-child),
        .day-label:not(:first-child) + .hours {
            padding-top: 8px;
            border-top: 1px solid var(--divider-color);
        }

        .day-label {
            box-sizing: border-box;
            padding-inline-end: 16px;
            line-height: 40px;
            color: var(--secondary-text-color);
            font-size: 0.85rem;
        }

        .hours {
            display: grid;
            grid-template-columns: repeat(12, minmax(0, 46px));
            gap: 4px;
        }

        .hour {
            min-height: 40px;
            padding: 0;
            border: 1px solid transparent;
            border-radius: 8px;
            background: none;
            font-variant-numeric: tabular-nums;
        }

        .hour.inside {
            background: color-mix(in srgb, var(--primary-color) 20%, transparent);
            font-weight: 600;
        }

        .hour.other-end {
            border-color: var(--primary-color);
            font-weight: 600;
        }

        .hour[aria-pressed="true"] {
            background: var(--primary-color);
            color: var(--text-primary-color, #fff);
            font-weight: 700;
            opacity: 1;
        }

        .choices {
            display: flex;
            flex-wrap: wrap;
            gap: 10px 24px;
        }

        .minutes,
        .shortcuts {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        }

        .minute,
        .shortcut {
            min-height: 34px;
            border: 1px solid transparent;
            background: none;
            font-size: 0.9rem;
            font-weight: 600;
            font-variant-numeric: tabular-nums;
        }

        .minute {
            padding: 4px 10px;
            border-radius: 8px;
        }

        .shortcut {
            padding: 4px 14px;
            border-color: var(--divider-color);
            border-radius: 999px;
            background: var(--card-background-color);
        }

        .shortcut-time {
            color: var(--secondary-text-color);
            font-weight: 400;
        }

        /* A phone stacks each end's name over its time, in two equal boxes. */
        @media (max-width: ${unsafeCSS(NARROW_VIEWPORT_PX - 1)}px) {
            .end {
                flex: 1 1 0;
                flex-direction: column;
                align-items: flex-start;
                gap: 2px;
                padding: 8px 12px;
                border: 1px solid var(--divider-color);
                background: var(--card-background-color);
            }

            .end[aria-expanded="true"] {
                border-color: var(--primary-color);
                background: color-mix(in srgb, var(--primary-color) 35%, var(--card-background-color));
                box-shadow: 0 0 0 1px var(--primary-color);
            }

            .end-label {
                font-size: 0.85rem;
            }

            .end-label::first-letter {
                text-transform: uppercase;
            }

            .end .end-time,
            .end[aria-expanded="true"] .end-time {
                padding: 0;
                border: none;
                background: none;
                box-shadow: none;
                font-size: 1.1rem;
                text-align: start;
                white-space: normal;
            }

            .end-time ha-icon {
                display: none;
            }

            .duration {
                flex-basis: 100%;
                font-size: 0.9rem;
            }

            .days {
                grid-template-columns: minmax(0, 1fr);
                align-self: stretch;
                gap: 6px;
            }

            .day-label {
                line-height: 1.6;
            }

            .day-label:not(:first-child) + .hours {
                padding-top: 0;
                border-top: none;
            }

            .hours {
                grid-template-columns: repeat(6, minmax(0, 1fr));
            }

            .hour {
                min-height: 44px;
            }
        }
    `;

    @property({ attribute: false }) public range!: EntityScheduleRange;
    /** The end being edited, or null with the picker closed; the inputs below are about it. */
    @property({ attribute: false }) public openEnd: TimeRangeEnd | null = null;
    /** Every boundary the grid shows, sorted. */
    @property({ attribute: false }) public boundaries: readonly number[] = [];
    /** The boundaries the open end may be set to, sorted; the others are disabled. */
    @property({ attribute: false }) public allowed: readonly number[] = [];
    @property({ attribute: false }) public shortcuts: readonly TimeRangeShortcut[] = [];
    @property({ attribute: false }) public currentDayKey: string | null = null;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    @property({ type: String }) public locale = "cs";
    @property({ type: String }) public timeZone = "UTC";
    @property({ attribute: false }) public formatBoundary!: (atMs: number) => string;

    private _endToFocus: TimeRangeEnd | null = null;

    protected willUpdate(changed: PropertyValues<this>): void {
        const previousEnd = changed.get("openEnd");
        if (previousEnd && previousEnd !== this.openEnd
            && this.shadowRoot?.activeElement?.matches("button.hour, button.minute, button.shortcut")) {
            this._endToFocus = this.openEnd ?? previousEnd;
        }
    }

    protected updated(): void {
        const end = this._endToFocus;
        this._endToFocus = null;
        if (end !== null) {
            this.renderRoot.querySelector<HTMLButtonElement>(`button.end[data-end="${end}"]`)
                ?.focus({ preventScroll: true });
        }
    }

    render() {
        return html`
            <div class="sentence">
                ${this._renderEnd("from", this.range.startMs, this.localize("scheduling.entity_editor.from"))}
                ${this._renderEnd("to", this.range.endMs, this.localize("scheduling.entity_editor.until"))}
                <span class="duration">${formatSeconds((this.range.endMs - this.range.startMs) / 1000, this.locale)}</span>
            </div>
            ${this.openEnd === null ? nothing : this._renderPicker(this.openEnd)}
        `;
    }

    private _renderEnd(end: TimeRangeEnd, atMs: number, label: string) {
        return html`
            <button
                class="end"
                type="button"
                data-end=${end}
                aria-expanded=${this.openEnd === end ? "true" : "false"}
                @click=${() => this._toggleEnd(end)}
            >
                <span class="end-label">${label}</span>
                <span class="end-time">${this.formatBoundary(atMs)}<ha-icon icon="mdi:menu-down"></ha-icon></span>
            </button>
        `;
    }

    private _renderPicker(end: TimeRangeEnd) {
        const days = groupEntityScheduleBoundariesByHour(this.boundaries, this.timeZone);
        const allowed = new Set(this.allowed);
        const atMs = end === "from" ? this.range.startMs : this.range.endMs;
        const otherMs = end === "from" ? this.range.endMs : this.range.startMs;
        return html`
            <div class="days">
                ${days.map((day) => html`
                    <span class="day-label">${formatScheduleDayLabel({
                        dayKey: day.dayKey,
                        currentDayKey: this.currentDayKey,
                        locale: this.locale,
                        todayLabel: this.localize("scheduling.day.today"),
                        tomorrowLabel: this.localize("scheduling.day.tomorrow"),
                    })}</span>
                    <div class="hours">${day.hours.map((hour) => this._renderHour(end, hour, allowed, atMs, otherMs))}</div>
                `)}
            </div>
            <div class="choices">
                <div class="minutes">${this._renderMinutes(end, days.flatMap((day) => day.hours), allowed, atMs)}</div>
                <div class="shortcuts">
                    ${this.shortcuts.map((shortcut) => html`
                        <button
                            class="shortcut"
                            type="button"
                            data-pick=${shortcut.key}
                            aria-pressed=${shortcut.atMs === atMs ? "true" : "false"}
                            @click=${() => this._select(end, shortcut.atMs, "shortcut")}
                        >${shortcut.label}${shortcut.time === null ? nothing : html` <span class="shortcut-time">${shortcut.time}</span>`}</button>
                    `)}
                </div>
            </div>
        `;
    }

    private _renderHour(
        end: TimeRangeEnd,
        hour: EntityScheduleHour,
        allowed: ReadonlySet<number>,
        atMs: number,
        otherMs: number,
    ) {
        // An hour stands for its first quarter that can be chosen.
        const target = hour.boundaries.find((boundary) => allowed.has(boundary.atMs))?.atMs;
        const classes = [
            "hour",
            ...(hour.startMs < this.range.endMs && hour.startMs + HOUR_MS > this.range.startMs ? ["inside"] : []),
            ...(holds(hour, otherMs) ? ["other-end"] : []),
        ];
        return html`
            <button
                class=${classes.join(" ")}
                type="button"
                data-hour=${hour.startMs}
                aria-label=${this.formatBoundary(target ?? hour.boundaries[0].atMs)}
                aria-pressed=${holds(hour, atMs) ? "true" : "false"}
                ?disabled=${target === undefined}
                @click=${() => {
                    if (target !== undefined) this._select(end, target, "hour");
                }}
            >${pad2(hour.hour)}</button>
        `;
    }

    /** The minutes the schedule's slots fall on, for the hour the edited end is in. */
    private _renderMinutes(
        end: TimeRangeEnd,
        hours: readonly EntityScheduleHour[],
        allowed: ReadonlySet<number>,
        atMs: number,
    ) {
        const minutes = [...new Set(hours.flatMap((hour) => hour.boundaries.map((boundary) => boundary.minute)))]
            .sort((left, right) => left - right);
        const current = hours.find((hour) => holds(hour, atMs));
        return minutes.map((minute) => {
            const minuteMs = current?.boundaries.find((boundary) => boundary.minute === minute)?.atMs;
            // A start that has passed can still be displayed as pressed.
            const labelMs = minuteMs ?? (end === "from" && current?.startMs === atMs - minute * 60_000 ? atMs : undefined);
            return html`
                <button
                    class="minute"
                    type="button"
                    data-minute=${minute}
                    aria-label=${labelMs === undefined ? nothing : this.formatBoundary(labelMs)}
                    aria-pressed=${labelMs === atMs ? "true" : "false"}
                    ?disabled=${minuteMs === undefined || !allowed.has(minuteMs)}
                    @click=${() => {
                        if (minuteMs !== undefined) this._select(end, minuteMs, "minute");
                    }}
                >:${pad2(minute)}</button>
            `;
        });
    }

    private _toggleEnd(end: TimeRangeEnd): void {
        this.dispatchEvent(new CustomEvent<TimeRangeEndToggleDetail>("time-range-end-toggle", {
            bubbles: true,
            composed: true,
            detail: { end },
        }));
    }

    private _select(end: TimeRangeEnd, atMs: number, source: TimeRangeSelectDetail["source"]): void {
        this.dispatchEvent(new CustomEvent<TimeRangeSelectDetail>("time-range-select", {
            bubbles: true,
            composed: true,
            detail: { end, atMs, source },
        }));
    }
}

/** Whether a time falls in an hour. */
function holds(hour: EntityScheduleHour, atMs: number): boolean {
    return atMs >= hour.startMs && atMs < hour.startMs + HOUR_MS;
}
