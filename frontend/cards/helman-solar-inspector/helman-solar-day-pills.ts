import { css, html, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { memoOne } from "../shared/memo-one";
import { addDays, daysBetween } from "../shared/time/day-key";
import { calendarWindow, weekColumn, type SolarInspectorDayPill } from "./day-pill-model";
import { calendarWeeks, type DayLineGeometry, type DaySpan } from "./day-ribbon-geometry";
import { HEAD_PX, ONE_LINE_DAY_PX, dayLineHeights, shortWeekday } from "./helman-solar-day-line";
import { SolarDaysElement } from "./solar-days-element";

/**
 * What an action brings into view: a month from its 1st, or a day, which stays
 * where it is if it is there already. A new object each time.
 */
export interface CalendarReveal {
    date: string;
    month: boolean;
}

/** The weeks the day view's calendar shows at once. */
const WEEKS_SHOWN = 5;
/** This close to an end of the days in the page, others are taken in. */
const BUFFER_WEEKS = 2;

/**
 * The inspector's calendar: the ribbon's days, one line per week.
 *
 * In the day view it scrolls through about three months held in the page, and
 * asks for others as an end of them comes near (`calendar-buffer`). A press and
 * a drag do what they do on the ribbon and never scroll it. In the month view it
 * is that one month, and its days are the chart's columns.
 */
@customElement("helman-solar-day-pills")
export class HelmanSolarDayPills extends SolarDaysElement {
    static styles = css`
        :host {
            display: block;
            min-width: 0;
            color: var(--primary-text-color);
        }

        .scroller {
            user-select: none;
            -webkit-user-select: none;
        }

        .continuous {
            overflow-y: auto;
            overflow-x: hidden;
            overflow-anchor: none;
            overscroll-behavior-y: contain;
            touch-action: pan-y;
            scrollbar-width: thin;
            border-bottom: 1px solid var(--divider-color);
        }

        .weekdays {
            display: grid;
            grid-template-columns: repeat(7, 1fr);
            color: var(--secondary-text-color);
            font-size: 0.625rem;
            line-height: 18px;
            text-align: center;
            white-space: nowrap;
        }

        .return-row { height: 30px; display: flex; align-items: center; }
        .return-selected { font: inherit; font-size: 0.75rem; color: inherit; background: var(--card-background-color); border: 1px solid var(--divider-color); border-radius: 6px; cursor: pointer; }
    `;

    /** The day of the week the columns start on, Sunday as 0. */
    @property({ attribute: false }) firstWeekday = 1;
    /** The first and the last day drawn; in the day view whole weeks. */
    @property({ attribute: false }) startDate = "";
    @property({ attribute: false }) endDate = "";
    /**
     * The days a press can take, which are fewer than the days drawn: a week and
     * a month keep their shape past both ends of what the card can open. Empty
     * means no limit on that side.
     */
    @property({ attribute: false }) reachableFrom = "";
    @property({ attribute: false }) reachableTo = "";
    /** The first day that is ever read. Empty while it is not known. */
    @property({ attribute: false }) measuredFrom = "";
    /** The day view's calendar, which scrolls. */
    @property({ attribute: false }) continuous = false;
    @property({ attribute: false }) browsedMonth = "";
    @property({ attribute: false }) reveal: CalendarReveal | null = null;
    /** The days are the aggregate chart's columns: a press picks one. */
    @property({ attribute: false }) selectsSlot = false;
    /** The day the card says is hovered, from the calendar's pointer or the chart's. */
    @property({ attribute: false }) hoveredDate: string | null = null;
    /** The columns picked in the aggregate chart. */
    @property({ attribute: false }) selectedBuckets: readonly string[] = [];

    /** The side the selected day is out of view at. */
    @state() private _selectedSide: "above" | "below" | null = null;

    private _weeks: ReadonlyArray<{ geometry: DayLineGeometry; days: readonly SolarInspectorDayPill[] }> = [];
    private _measureFrame = 0;
    /** What the scroller was last placed for, or null while it has not been. */
    private _placed: { start: string; weekPx: number; reveal: CalendarReveal | null } | null = null;
    /** Where it was scrolled before the days in the page changed. */
    private _scrollTop = 0;

    private readonly _weeksOf = memoOne((pills: readonly SolarInspectorDayPill[], firstWeekday: number, dayWidth: number) =>
        (pills.length === 0 || dayWidth === 0 ? [] : calendarWeeks(pills[0].dayKey, pills[pills.length - 1].dayKey, firstWeekday, dayWidth))
            .map((geometry) => ({
                geometry,
                days: pills.filter(({ dayKey }) => dayKey >= geometry.minDate && dayKey <= geometry.maxDate),
            })));

    connectedCallback(): void {
        super.connectedCallback();
        // Put back into the page, the scroller starts from its top again, and the
        // card has forgotten which days are in view.
        this._placed = null;
        this._settleSoon();
    }

    disconnectedCallback(): void {
        super.disconnectedCallback();
        cancelAnimationFrame(this._measureFrame);
        this._measureFrame = 0;
    }

    protected willUpdate(changed: PropertyValues<this>): void {
        // Whatever moves the weeks. Read now: a shorter calendar would cut the position short.
        if (changed.has("startDate") || changed.has("houseFocus") || changed.has("chartSeries")) {
            this._scrollTop = this._scroller?.scrollTop ?? 0;
        }
        this._buildDays({ first: this.startDate, last: this.endDate });
        this._weeks = this._weeksOf(this._pills, this.firstWeekday, this._dayWidth);
    }

    protected updated(changed: PropertyValues<this>): void {
        // The card has forgotten the days in view here too, and they may be the same ones.
        if (changed.has("continuous")) this._settleSoon();
        if (!this.continuous) this._placed = null;
        else if (this._weeks.length > 0) this._place(this._scroller!);
        this._queueMeasure();
    }

    private get _dayWidth(): number {
        return this._viewportPx / 7;
    }

    private get _weekPx(): number {
        return dayLineHeights({ dayWidth: this._dayWidth, week: true, chartSeries: this.chartSeries, houseFocus: this.houseFocus }).height;
    }

    /** Only other days in the page and an action may move the scroller; the first so that what is on screen stays. */
    private _place(scroller: HTMLElement): void {
        const [placed, start, weekPx, reveal] = [this._placed, this.startDate, this._weekPx, this.reveal];
        const anew = placed !== null && (placed.start !== start || placed.weekPx !== weekPx);
        if (anew) scroller.scrollTop = (this._scrollTop / placed.weekPx + daysBetween(start, placed.start) / 7) * weekPx;
        if (reveal !== null && reveal !== placed?.reveal) this._bringIntoView(scroller, reveal, placed === null, anew);
        this._placed = { start, weekPx, reveal };
    }

    private _bringIntoView(scroller: HTMLElement, { date, month }: CalendarReveal, opening: boolean, anew: boolean): void {
        const weekPx = this._weekPx;
        const weekOf = (day: string) => Math.max(0, Math.floor(daysBetween(this.startDate, day) / 7));
        const [first, week] = [weekOf(`${date.slice(0, 7)}-01`), weekOf(date)];
        const inView = week * weekPx >= scroller.scrollTop - 1 && (week + 1) * weekPx <= scroller.scrollTop + scroller.clientHeight + 1;
        if (!month && !opening && inView) return;
        // A month's sixth week has no room under its first.
        const top = month ? first : Math.max(first, week - WEEKS_SHOWN + 1);
        const instant = opening || anew || matchMedia("(prefers-reduced-motion: reduce)").matches;
        scroller.scrollTo({ top: top * weekPx, behavior: instant ? "instant" : "smooth" });
    }

    private readonly _handleScroll = (): void => {
        this._settleSoon();
        this._queueMeasure();
    };

    private _queueMeasure(): void {
        if (this._measureFrame !== 0 || !this.isConnected) return;
        this._measureFrame = requestAnimationFrame(() => {
            this._measureFrame = 0;
            this._measureView();
        });
    }

    /** Work out what the scroll position shows; each part is written only when it moved. */
    private _measureView(): void {
        if (this._weeks.length === 0) return;
        const view = this.continuous ? this._weeksInView() : { first: this.startDate, last: this.endDate };
        if (view.first !== this._inView?.first || view.last !== this._inView.last) {
            this._inView = view;
            this._settleSoon();
        }
        if (!this.continuous) return;
        this._selectedSide = this._selected < view.first ? "above" : this._selected > view.last ? "below" : null;

        const days = new Map<string, number>();
        for (const { dayKey } of this._pills) {
            if (dayKey < view.first || dayKey > view.last) continue;
            const month = `${dayKey.slice(0, 7)}-01`;
            days.set(month, (days.get(month) ?? 0) + 1);
        }
        const most = Math.max(...days.values());
        const month = days.get(this.browsedMonth) === most ? this.browsedMonth
            : [...days.keys()].find((key) => days.get(key) === most)!;
        if (month !== this.browsedMonth) this._emitCalendar("calendar-month", month);

        const { scrollTop, scrollHeight, clientHeight } = this._scroller!;
        const near = BUFFER_WEEKS * this._weekPx;
        // Not under a held frame: its line has to stay in the page.
        if (this._holding || (scrollTop >= near && scrollHeight - scrollTop - clientHeight >= near)) return;
        const window = calendarWindow(month, this.reachableFrom, this.reachableTo, this.firstWeekday);
        if (window.start !== this.startDate || window.end !== this.endDate) this._emitCalendar("calendar-buffer", month);
    }

    /** The weeks in view by more than a head's height: less of one shows no more than its name or its battery's end. */
    private _weeksInView(): DaySpan {
        const { scrollTop, clientHeight } = this._scroller!;
        const last = Math.ceil((scrollTop + clientHeight - HEAD_PX) / this._weekPx) * 7 - 1;
        return {
            first: addDays(this.startDate, Math.floor((scrollTop + HEAD_PX) / this._weekPx) * 7),
            last: addDays(this.startDate, Math.min(last, daysBetween(this.startDate, this.endDate))),
        };
    }

    protected _settledView(): DaySpan | null {
        this._measureView();
        return this._inView;
    }

    private _emitCalendar(type: string, month: string): void {
        this.dispatchEvent(new CustomEvent(type, { detail: { month } }));
    }

    render() {
        const { reachableFrom, reachableTo, measuredFrom, selectsSlot, selectedBuckets, hoveredDate } = this;
        // The month view's last days close the month; the day view's calendar has an edge of its own.
        const footFrom = this.continuous ? "" : addDays(this.endDate, -6);
        const week = { reachableFrom, reachableTo, measuredFrom, selectsSlot, selectedBuckets, hoveredDate, footFrom };
        return html`
            ${this._weeks.length === 0 || this._dayWidth >= ONE_LINE_DAY_PX ? nothing : this._renderWeekdays()}
            <div
                class="scroller ${this.continuous ? "continuous" : ""}"
                style=${this.continuous ? `height: ${WEEKS_SHOWN * this._weekPx}px` : ""}
                role="group"
                aria-label=${this._t("day_pills")}
                @scroll=${this._handleScroll}
            >
                ${repeat(this._weeks, ({ geometry }) => geometry.minDate, ({ geometry, days }) => this._renderLine(geometry, days, week))}
            </div>
            ${!this.continuous ? nothing : html`<div class="return-row">
                ${this._selectedSide === null ? nothing : html`<button type="button" class="return-selected"
                    @click=${() => this._emitCalendar("calendar-return", this._selected)}>
                    ${this._selectedSide === "above" ? "↑" : "↓"}
                    ${this._t("show_selected_day")}
                    ${new Date(`${this._selected}T00:00:00Z`).toLocaleDateString(this.locale, { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" })}
                    (${this._t(`selected_${this._selectedSide}`)})
                </button>`}
            </div>`}
        `;
    }

    /** The weekdays over the columns, for days too narrow to name their own. */
    private _renderWeekdays() {
        const start = addDays(this.startDate, -weekColumn(this.startDate, this.firstWeekday));
        return html`<div class="weekdays" aria-hidden="true" style="width: ${this._viewportPx}px">
            ${[0, 1, 2, 3, 4, 5, 6].map((column) => html`<span>${shortWeekday(addDays(start, column), this.locale)}</span>`)}
        </div>`;
    }

    private _t(key: string): string {
        return this.localize(`bias_correction.inspector.${key}`);
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-solar-day-pills": HelmanSolarDayPills;
    }
}
