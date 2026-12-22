import { LitElement, css, html, nothing, svg } from "lit";
import { customElement, property, query } from "lit/decorators.js";
import { guard } from "lit/directives/guard.js";
import { repeat } from "lit/directives/repeat.js";
import { helmanColorVars } from "../color-vars";
import type { LocalizeFunction } from "../localize/localize";
import { formatKwh } from "../shared/format";
import { SOC_COLUMN_OPACITY, SOC_DIRECTION_COLOR } from "../shared/soc-columns";
import { daysBetween } from "../shared/time/day-key";
import { hatchId, renderHatch } from "./chart-hatch";
import { DAY_SOURCES, type DaySource, type SocBounds, type SolarInspectorDayPill } from "./day-pill-model";
import {
  dragFrame,
  framePiece,
  frameReach,
  hourlyAreaPath,
  placeSocFigures,
  ribbonSpotAt,
  ribbonX,
  shownSoc,
  stackSources,
  type DayLineGeometry,
  type FramePart,
  type FramePiece,
  type RibbonSpot,
  type ShownSoc,
} from "./day-ribbon-geometry";
import { houseDayGaugeStyles, renderHouseDayGauge } from "./house-day-gauge";
import { MINUTES_PER_DAY, isSeriesEnabled, type DayWindow, type SeriesKey } from "./inspector-day-model";
import { FAMILIES } from "./inspector-format";
import { MIN_WINDOW_MINUTES, PAN_THRESHOLD_PX } from "./pan-window";
import { formatHouseForecastErrorPct, houseForecastError } from "./solar-inspector-model";

/** The window on the days: minutes from `date`'s midnight, and the part of its frame that is held, if any. */
export interface DayFrame {
  date: string;
  window: DayWindow;
  part?: FramePart;
}

/**
 * The reader moved the window's frame: `move` as it goes, then `drop` where it
 * was let go, or `cancel` when the drag was called off.
 */
export interface RibbonFrameDetail extends DayFrame {
  phase: "move" | "drop" | "cancel";
  part: FramePart;
}

/** The time pressed on the days. */
export type RibbonSpotDetail = RibbonSpot;

/** The day chosen without a time of it; the inspector loads it. */
export interface DayPillSelectDetail {
  date: string;
}

/** The day double-clicked where the days are the chart's columns: the reader is asking to open it. */
export interface DayPillOpenDetail {
  date: string;
}

/**
 * The day under the pointer, or null as it leaves, where the days are the
 * chart's columns: the card holds the one answer both highlight from.
 */
export interface DayPillHoverDetail {
  date: string | null;
}

/** The heights of a day's parts, from the top: its name and total, the power preview, a gap, the battery. */
export const HEAD_PX = 22;
const LANE_PX = 36;
const GAP_PX = 1;
const SOC_PX = 25;
const BOTTOM_PX = 2;
/** The line over the head of the narrowest days. */
const WEEKDAY_PX = 14;
/** The height of a full battery; the rest of its part is the figures' room. */
const FULL_SOC_PX = 16;
/**
 * From these widths on a day has room for its name and the percent sign, for the
 * total's unit and the house error's decimal, for its weekday on the line of its
 * number, and for the total's decimal and the lowest SoC.
 */
const NAMED_DAY_PX = 100;
const UNIT_DAY_PX = 125;
export const ONE_LINE_DAY_PX = 70;
const DECIMAL_DAY_PX = 45;
/** An hour narrower than this leaves no gap to the next one's SoC bar. */
const GAPPED_HOUR_PX = 4;
/** The sun stands in front; what the battery and the grid added is told from it, and muted. */
const SOURCE_FILL_OPACITY: Record<DaySource, number> = { solar: 0.6, battery: 0.32, grid: 0.34 };

/** Whether the card shows the battery's SoC, as measured or as forecast. */
function socSeries(chartSeries: readonly SeriesKey[] | undefined, measured: boolean): boolean {
  return isSeriesEnabled(chartSeries, measured ? "batterySocActual" : "batterySocForecast");
}

/** How a line stands: where its hours begin, how high they are, and the whole of it. */
export function dayLineHeights({ dayWidth, week, chartSeries, houseFocus }: {
  dayWidth: number;
  week: boolean;
  chartSeries: readonly SeriesKey[] | undefined;
  houseFocus: boolean;
}): { top: number; hours: number; height: number } {
  const top = HEAD_PX + (!week && dayWidth < ONE_LINE_DAY_PX ? WEEKDAY_PX : 0);
  const soc = !houseFocus && (socSeries(chartSeries, true) || socSeries(chartSeries, false));
  const hours = LANE_PX + (soc ? GAP_PX + SOC_PX : 0);
  // The house's bar stands where the SoC bars do, but has no hours.
  return { top, hours, height: top + (houseFocus ? LANE_PX + GAP_PX + SOC_PX : hours) + BOTTOM_PX };
}

function datePart(date: string, locale: string, options: Intl.DateTimeFormatOptions): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(locale, { timeZone: "UTC", ...options });
}

export function shortWeekday(date: string, locale: string): string {
  return datePart(date, locale, { weekday: "short" });
}

/** "Yesterday", "Today" or "Tomorrow"; null for any other day. */
function nearName(date: string, currentDate: string, localize: LocalizeFunction): string | null {
  const near: Record<number, string> = { [-1]: "yesterday", 0: "today", 1: "tomorrow" };
  const key = near[daysBetween(currentDate, date)];
  return key === undefined ? null : localize(`scheduling.day.${key}`);
}

/** A day's name: "Today", "Fri 18". */
export function dayName(date: string, currentDate: string, locale: string, localize: LocalizeFunction): string {
  return nearName(date, currentDate, localize)
    ?? `${shortWeekday(date, locale)} ${datePart(date, locale, { day: "numeric" })}`;
}

/** A press on the frame. */
interface FramePress {
  pointerId: number;
  startX: number;
  lastX: number;
  /** It has travelled: a drag, not a tap. */
  moved: boolean;
  part: FramePart;
  date: string;
  /** Where the frame was, and the time that was taken hold of. */
  grabbed: DayWindow;
  grabbedAt: number;
  /** Where the frame was last sent to, or null while it has not been. */
  sent: DayWindow | null;
}

/**
 * A line of days: each with its hours, its battery and its figures, and over
 * them the chart's window as a frame and the now line. The day ribbon is one
 * such line, and the calendar one per week.
 *
 * It reports a spot pressed (`ribbon-spot`), a day chosen without one
 * (`day-pill-select`) and the frame being dragged (`ribbon-frame`), and draws
 * what it is handed, the dragged frame included: it may lie on two lines.
 */
@customElement("helman-solar-day-line")
export class HelmanSolarDayLine extends LitElement {
  @property({ attribute: false }) localize: LocalizeFunction = (key) => key;
  @property({ attribute: false }) locale = "en";
  @property({ attribute: false }) currentDate = "";
  @property({ attribute: false }) geometry: DayLineGeometry | null = null;
  /** The days in the page, of the ones the geometry spans. */
  @property({ attribute: false }) days: readonly SolarInspectorDayPill[] = [];
  /** The days whose read has an answer; an elapsed one without is drawn as a placeholder. */
  @property({ attribute: false }) answered: ReadonlySet<string> = new Set();
  /** What the full height of a preview and the full width of a house bar stand for. */
  @property({ attribute: false }) previewScaleWh = 0;
  @property({ attribute: false }) houseMaxWh = 0;
  /** The series the chart is limited to; the preview then shows no others either. */
  @property({ attribute: false }) chartSeries?: readonly SeriesKey[];
  /** One house gauge a day in place of the preview and the battery. */
  @property({ attribute: false }) houseFocus = false;
  @property({ attribute: false }) selectedDate = "";
  @property({ attribute: false }) frame: DayFrame | null = null;
  /** The grips are wider for a finger. */
  @property({ attribute: false }) gripPx = 0;
  /** The minutes from the first day's midnight to now, or null where now is on no day of this line. */
  @property({ attribute: false }) nowMinutes: number | null = null;
  /** A week of the calendar: ruled at its top, the month on its 1st, and narrow days under the calendar's weekdays. */
  @property({ attribute: false }) week = false;
  /** The days a week can open; the others are drawn and take no press. Empty is no limit on that side. */
  @property({ attribute: false }) reachableFrom = "";
  @property({ attribute: false }) reachableTo = "";
  /** A day before this one is never read, so it has no data rather than none yet. */
  @property({ attribute: false }) measuredFrom = "";
  /** The days are the chart's columns: a press picks one, and the picked and the hovered are marked. */
  @property({ attribute: false }) selectsSlot = false;
  @property({ attribute: false }) selectedBuckets: readonly string[] = [];
  @property({ attribute: false }) hoveredDate: string | null = null;
  /** From this day on a week has none below it, and closes with a rule. */
  @property({ attribute: false }) footFrom = "";

  @query(".track") private _track?: HTMLElement;

  private _press: FramePress | null = null;
  private _suppressClick = false;

  static styles = [helmanColorVars, houseDayGaugeStyles, css`
    :host {
      display: block;
      --frame-color: var(--primary-color, #2563eb);
    }

    button {
      font: inherit;
      color: inherit;
      cursor: pointer;
    }

    .track {
      position: relative;
      height: 100%;
    }

    .day {
      position: absolute;
      inset-block: 0;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      padding: 0 0 ${BOTTOM_PX}px;
      border: none;
      border-inline-start: 1px solid var(--divider-color);
      background: none;
      text-align: start;
    }

    .day.last {
      border-inline-end: 1px solid var(--divider-color);
    }

    .day:hover:where(:not(:disabled)) {
      background: color-mix(in srgb, var(--primary-text-color) 5%, transparent);
    }

    .day.selected {
      background: color-mix(in srgb, var(--frame-color) 20%, transparent);
    }

    /* A week's rules lie on its days, so they add nothing to its height. */
    .week .day::before,
    .week .day.foot::after {
      content: "";
      position: absolute;
      inset: 0 -1px auto;
      height: 1px;
      background: var(--divider-color);
    }

    .week .day.foot::after {
      inset-block: auto -1px;
    }

    /* A month that ends inside its last week: on the line of the days above. */
    .day.cut-short {
      box-shadow: 1px 0 var(--divider-color);
    }

    .week .day.month-start::before {
      height: 2px;
      background: var(--frame-color);
    }

    /* Dimmed, not dropped: the calendar keeps its shape. */
    .day:disabled {
      cursor: not-allowed;
    }

    .day:disabled > * {
      opacity: 0.4;
    }

    /* The chart's own colours for a picked column and for the one under the pointer, which is drawn the same whichever of the two it is over. */
    .day.bucket-selected {
      background: color-mix(in srgb, var(--helman-grid-import) 18%, transparent);
      outline: 1px solid var(--helman-grid-import);
      outline-offset: -1px;
    }

    .selects-slot .day:hover:not(:disabled),
    .day.hovered {
      background: color-mix(in srgb, var(--helman-selection) 14%, transparent);
      outline: 1px solid var(--helman-selection);
      outline-offset: -1px;
    }

    .day:focus-visible {
      outline: 2px solid var(--frame-color);
      outline-offset: -2px;
    }

    .weekday {
      height: ${WEEKDAY_PX}px;
      overflow: hidden;
      color: var(--secondary-text-color);
      font-size: 0.625rem;
      line-height: ${WEEKDAY_PX + 2}px;
      text-align: center;
      white-space: nowrap;
    }

    .head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 4px;
      height: ${HEAD_PX}px;
      padding-inline: 6px;
      line-height: ${HEAD_PX}px;
      white-space: nowrap;
    }

    .slim .head {
      gap: 2px;
      padding-inline: 3px;
    }

    .label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 0.75rem;
    }

    .slim .label {
      font-size: 0.6875rem;
    }

    /* On one line across a week, also beside days that have no total. */
    .week .label::before {
      content: "\\200b";
      font-size: 0.875rem;
    }

    .week.slim .label::before {
      font-size: 0.75rem;
    }

    /* Nothing else names today there. */
    .week.numbered .today .label {
      font-weight: 700;
    }

    /* The figure a day is compared by. */
    .total {
      flex: 0 0 auto;
      color: color-mix(in srgb, var(--helman-solar) 55%, var(--primary-text-color));
      font-size: 0.64rem;
      font-variant-numeric: tabular-nums;
    }

    .total b {
      font-size: 0.875rem;
      font-weight: 700;
    }

    .slim .total b {
      font-size: 0.75rem;
    }

    .total.error {
      color: var(--secondary-text-color);
      font-size: 0.7rem;
    }

    .lane {
      display: block;
      height: ${LANE_PX}px;
    }

    .soc {
      display: block;
      height: ${SOC_PX}px;
      margin-top: ${GAP_PX}px;
    }

    .lane svg,
    .soc svg {
      display: block;
      overflow: visible;
    }

    .lane .tick {
      stroke: var(--secondary-text-color);
      stroke-opacity: 0.7;
    }

    /* In the card's own background, so a figure reads over a bar and over the frame. */
    .soc text {
      paint-order: stroke;
      stroke: var(--card-background-color);
      stroke-width: 2.5px;
      stroke-linejoin: round;
      fill: color-mix(in srgb, var(--primary-text-color) 78%, var(--card-background-color));
      font-variant-numeric: tabular-nums;
      text-anchor: middle;
    }

    .soc text.highest {
      fill: var(--primary-text-color);
      font-weight: 700;
    }

    .ghost {
      display: block;
      border-radius: 4px;
      background: color-mix(in srgb, var(--primary-text-color) 9%, transparent);
    }

    .total.ghost {
      align-self: center;
      width: 26px;
      height: 11px;
    }

    .slim .total.ghost {
      width: 18px;
    }

    .lane .ghost {
      height: 24px;
      margin: 0 25%;
      transform: translateY(${LANE_PX - 24}px);
    }

    .soc.ghost {
      height: 14px;
      margin: auto 4px 0;
    }

    .hatches {
      position: absolute;
      width: 0;
      height: 0;
    }

    /* Over the hours: the power preview and the SoC bars. */
    .frame,
    .now {
      position: absolute;
      left: 0;
      top: var(--hours-top);
      height: var(--hours);
    }

    /* Its border stands around the hours. Its drags are the card's: a finger on
       it scrolls neither the ribbon nor the page. */
    .frame {
      box-sizing: border-box;
      height: calc(var(--hours) + 4px);
      margin-top: -2px;
      border: 2px solid var(--frame-color);
      border-radius: 5px;
      /* Faint, so the muted sources still read through it. */
      background: color-mix(in srgb, var(--frame-color) 12%, transparent);
      cursor: grab;
      touch-action: none;
    }

    .frame.held {
      cursor: grabbing;
    }

    .grip {
      position: absolute;
      inset-block: -2px;
      width: var(--grip);
      cursor: ew-resize;
      touch-action: none;
    }

    .grip.start {
      right: calc(100% + 1px);
    }

    .grip.end {
      left: calc(100% + 1px);
    }

    .grip::before {
      content: "";
      position: absolute;
      top: 50%;
      width: 8px;
      height: 26px;
      border-radius: 4px;
      background: var(--frame-color);
      box-shadow: 0 0 0 1px var(--card-background-color);
      transform: translateY(-50%);
    }

    .grip.start::before {
      right: -1px;
    }

    .grip.end::before {
      left: -1px;
    }

    .length {
      position: absolute;
      bottom: calc(100% + 3px);
      left: 50%;
      padding: 1px 7px;
      border-radius: 9px;
      background: var(--frame-color);
      color: var(--text-primary-color, #fff);
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 16px;
      white-space: nowrap;
      pointer-events: none;
      transform: translateX(-50%);
    }

    .now {
      width: 2px;
      margin-inline-start: -1px;
      background: var(--primary-text-color);
      pointer-events: none;
    }

    /* Its other end lies on another line. */
    .frame.cut-start {
      border-left: none;
      border-top-left-radius: 0;
      border-bottom-left-radius: 0;
    }

    .frame.cut-end {
      border-right: none;
      border-top-right-radius: 0;
      border-bottom-right-radius: 0;
    }

    /* Where the line ends there is no room beside the frame. The upper half still moves it. */
    .grip.inside {
      top: 50%;
      width: min(var(--grip), 100% + 4px);
    }

    .grip.inside::before {
      height: min(26px, 100% - 4px);
    }

    .grip.start.inside,
    .length.from-start {
      left: -2px;
      right: auto;
    }

    .grip.end.inside,
    .length.from-end {
      left: auto;
      right: -2px;
    }

    .grip.start.inside::before {
      left: 0;
      right: auto;
    }

    .grip.end.inside::before {
      left: auto;
      right: 0;
    }

    .length.from-start,
    .length.from-end {
      transform: none;
    }
  `];

  disconnectedCallback() {
    super.disconnectedCallback();
    this._endPress();
  }

  /** The frame is held on this line; `dragging` once it has moved. */
  get holding(): boolean {
    return this._press !== null;
  }

  get dragging(): boolean {
    return this._press?.moved ?? false;
  }

  render() {
    const { geometry } = this;
    if (geometry === null) return nothing;
    const { dayWidth } = geometry;
    const { top, hours } = dayLineHeights({ dayWidth, week: this.week, chartSeries: this.chartSeries, houseFocus: this.houseFocus });
    const piece = this.frame === null ? null : framePiece(geometry, this.frame.date, this.frame.window, this.gripPx);
    return html`
      <div
        class="track ${dayWidth < NAMED_DAY_PX ? "slim" : ""} ${this.week ? "week" : ""} ${dayWidth < ONE_LINE_DAY_PX ? "numbered" : ""} ${this.selectsSlot ? "selects-slot" : ""}"
        style="--grip: ${this.gripPx}px; --hours-top: ${top}px; --hours: ${hours}px"
        @pointerdown=${this._handlePointerDown}
        @click=${this._handleClick}
      >
        <svg class="hatches" aria-hidden="true"><defs>${DAY_SOURCES.map((source) => renderHatch(FAMILIES[source].color))}</defs></svg>
        ${repeat(this.days, (pill) => pill.dayKey, (pill) => this._renderDay(geometry, pill))}
        ${piece === null ? nothing : this._renderFrame(piece, this.frame!)}
        ${this.nowMinutes === null ? nothing
          : html`<div class="now" style="transform: translateX(${ribbonX(geometry, geometry.minDate, this.nowMinutes)}px)"></div>`}
      </div>
    `;
  }

  /** Out of reach: the day keeps its place and takes no press. */
  private _isDead(date: string): boolean {
    return (this.reachableFrom !== "" && date < this.reachableFrom) || (this.reachableTo !== "" && date > this.reachableTo);
  }

  /** A day; what is drawn in it is guarded from the selection, the pointer and the frame. */
  private _renderDay(geometry: DayLineGeometry, pill: SolarInspectorDayPill) {
    const { dayKey } = pill;
    const dead = this._isDead(dayKey);
    // Only what has elapsed waits for a read; the days ahead are the forecast's.
    const waiting = !dead && dayKey >= this.measuredFrom && dayKey <= this.currentDate && !this.answered.has(dayKey);
    const selected = dayKey === this.selectedDate;
    const cutShort = this.week && ribbonX(geometry, geometry.maxDate, MINUTES_PER_DAY) < geometry.width - 1;
    const drawnFrom = [
      pill, waiting, dead, geometry.dayWidth, this.currentDate, this.previewScaleWh, this.houseMaxWh,
      this.chartSeries, this.houseFocus, this.locale, this.localize,
    ];
    return html`
      <button
        class="day ${selected ? "selected" : ""} ${dayKey === geometry.maxDate ? cutShort ? "cut-short" : "last" : ""} ${dayKey === this.currentDate ? "today" : ""} ${dayKey.endsWith("-01") ? "month-start" : ""} ${this.footFrom !== "" && dayKey >= this.footFrom ? "foot" : ""} ${this.selectedBuckets.includes(dayKey) ? "bucket-selected" : ""} ${dayKey === this.hoveredDate ? "hovered" : ""}"
        style="left: ${ribbonX(geometry, dayKey)}px; width: ${geometry.dayWidth}px"
        type="button"
        data-day=${dayKey}
        data-waiting=${waiting ? "" : nothing}
        title=${guard(drawnFrom, () => this._dayTitle(pill, waiting))}
        aria-pressed=${selected ? "true" : "false"}
        ?disabled=${dead}
        @dblclick=${this.selectsSlot ? this._handleDoubleClick : nothing}
        @mouseenter=${this.selectsSlot ? () => this._hover(dayKey) : nothing}
        @mouseleave=${this.selectsSlot ? () => this._hover(null) : nothing}
      >
        ${guard(drawnFrom, () => this._renderPictures(geometry.dayWidth, pill, waiting, dead && this._isEmpty(pill)))}
      </button>
    `;
  }

  private _isEmpty({ house, sourceHours }: SolarInspectorDayPill): boolean {
    return this.houseFocus
      ? house === null
      : DAY_SOURCES.every((source) => sourceHours[source].measuredWh === null && sourceHours[source].forecastWh === null);
  }

  private _renderPictures(dayWidth: number, pill: SolarInspectorDayPill, waiting: boolean, blank: boolean) {
    const { above, label } = this._cellLabel(pill.dayKey, dayWidth);
    // Out of reach with nothing to show: no dash, since nothing was asked.
    if (blank) return html`<span class="head"><span class="label">${label}</span></span>`;
    const soc = shownSoc(pill.soc, (measured) => socSeries(this.chartSeries, measured));
    return html`
      ${above === null ? nothing : html`<span class="weekday">${above}</span>`}
      <span class="head">
        <span class="label">${label}</span>
        ${waiting ? html`<span class="total ghost"></span>` : this._renderTotal(dayWidth, pill)}
      </span>
      <span class="lane">
        ${this.houseFocus ? nothing : waiting ? html`<span class="ghost"></span>` : this._renderPreview(dayWidth, pill)}
      </span>
      ${!this.houseFocus && !this._socShown() ? nothing
        : waiting ? html`<span class="soc ghost"></span>`
        : this.houseFocus ? renderHouseDayGauge(pill, this.houseMaxWh, this.localize)
        : html`<span class="soc">${soc === null ? nothing : this._renderSoc(dayWidth, soc)}</span>`}
    `;
  }

  private _socShown(): boolean {
    return socSeries(this.chartSeries, true) || socSeries(this.chartSeries, false);
  }

  /** What a cell this wide has room for of a day's name, with what goes on the line above it. */
  private _cellLabel(date: string, dayWidth: number): { above: string | null; label: string } {
    const number = datePart(date, this.locale, { day: "numeric" });
    const weekday = shortWeekday(date, this.locale);
    if (dayWidth < ONE_LINE_DAY_PX) {
      return this.week
        ? { above: null, label: number }
        : { above: date === this.currentDate ? nearName(date, this.currentDate, this.localize)! : weekday, label: number };
    }
    const named = dayWidth >= NAMED_DAY_PX || date === this.currentDate ? nearName(date, this.currentDate, this.localize) : null;
    if (named !== null) return { above: null, label: named };
    if (!this.week || !date.endsWith("-01")) return { above: null, label: `${weekday} ${number}` };
    const month = datePart(date, this.locale, { month: "short" });
    // The narrower ones have no room for both, and the days above and below name the weekday.
    return { above: null, label: dayWidth >= NAMED_DAY_PX ? `${weekday} ${number} ${month}` : `${number} ${month}` };
  }

  /** The day in full, with its figures; today's measured ones beside the expected. */
  private _dayTitle(pill: SolarInspectorDayPill, waiting: boolean): string {
    const date = datePart(pill.dayKey, this.locale, { dateStyle: "full" });
    if (waiting || this.houseFocus) return date;
    const line = (name: string, measured: string | null, expected: string | null) => {
      const word = (key: string) => (pill.dayState === "mixed" ? ` ${this.localize(`scheduling.forecast.${key}`)}` : "");
      const parts = [
        measured === null ? null : measured + word("measured"),
        expected === null ? null : expected + word("expected"),
      ].filter((part) => part !== null);
      return parts.length === 0 ? [] : [`${this.localize(`scheduling.forecast.${name}`)}: ${parts.join(" · ")}`];
    };
    const kwh = (wh: number | null | undefined) => (wh == null ? null : `${formatKwh(wh / 1000, { precision: "axis" })} kWh`);
    const range = (measured: boolean, bounds: SocBounds | null) =>
      (bounds === null || !socSeries(this.chartSeries, measured) ? null
        : `${[...new Set([Math.round(bounds.minPct), Math.round(bounds.maxPct)])].join("–")}%`);
    return [
      date,
      ...line("solar_label", kwh(pill.measuredSolarWh), kwh(pill.solarWh)),
      ...line("battery_label", range(true, pill.soc.measured), range(false, pill.soc.forecast)),
    ].join("\n");
  }

  /** The day's solar energy, or how far the house forecast was off. */
  private _renderTotal(dayWidth: number, pill: SolarInspectorDayPill) {
    if (this.houseFocus) {
      const error = houseForecastError(pill.house?.forecastWh ?? null, pill.house?.actualWh ?? null);
      return html`<span class="total error">${error === null ? "—" : formatHouseForecastErrorPct(error, dayWidth < UNIT_DAY_PX)}</span>`;
    }
    const { solarWh } = pill;
    if (solarWh === null) return html`<span class="total">—</span>`;
    const kwh = solarWh / 1000;
    return html`<span class="total"><b>${dayWidth < DECIMAL_DAY_PX ? Math.round(kwh) : formatKwh(kwh, { precision: "axis" })}</b>${dayWidth < UNIT_DAY_PX ? nothing : " kWh"}</span>`;
  }

  /** Where the day's power came from, by the hour. */
  private _renderPreview(width: number, pill: SolarInspectorDayPill) {
    const bands = stackSources(pill.sourceHours, (source, measured) =>
      isSeriesEnabled(this.chartSeries, FAMILIES[source][measured ? "actual" : "forecast"]));
    const share = (hours: readonly number[]) => hours.map((wh) => wh / this.previewScaleWh);
    return html`<svg width=${width} height=${LANE_PX} viewBox="0 0 ${width} ${LANE_PX}" aria-hidden="true">
      ${bands.map(({ source, measured, bottoms, tops }) => svg`<path
        class="${source} ${measured ? "measured" : "forecast"}"
        d=${hourlyAreaPath(share(bottoms), share(tops), width, LANE_PX)}
        fill=${measured ? FAMILIES[source].color : `url(#${hatchId(FAMILIES[source].color)})`}
        fill-opacity=${measured ? SOURCE_FILL_OPACITY[source] : SOURCE_FILL_OPACITY[source] / SOURCE_FILL_OPACITY.solar}
      ></path>`)}
      <path class="tick" d=${[6, 12, 18].map((hour) => `M${(hour * width) / 24} ${LANE_PX}v-4`).join("")}></path>
    </svg>`;
  }

  /** The battery's level by the hour, coloured by what it did, with the day's highest and lowest over it. */
  private _renderSoc(width: number, soc: ShownSoc) {
    const slim = width < NAMED_DAY_PX;
    const pitch = width / 24;
    const barWidth = pitch - (pitch < GAPPED_HOUR_PX ? 0 : 0.7);
    const topOf = (pct: number) => SOC_PX - Math.max(1, (FULL_SOC_PX * pct) / 100);
    const fontPx = slim ? 9 : 10;
    const figures = placeSocFigures(soc, width, { fontPx, unit: !slim })
      .filter(({ kind }) => width >= DECIMAL_DAY_PX || kind === "highest");
    return html`<svg width=${width} height=${SOC_PX} viewBox="0 0 ${width} ${SOC_PX}" aria-hidden="true">
      ${soc.hours.map((hour, at) => {
        if (hour === null) return nothing;
        const top = topOf(hour.pct);
        const kind = hour.forecast ? "forecast" : "measured";
        return svg`
          <rect class="bar ${hour.direction} ${kind}" data-hour=${at} x=${at * pitch} y=${top} width=${barWidth} height=${SOC_PX - top}
            style="fill: ${SOC_DIRECTION_COLOR[hour.direction]}" fill-opacity=${SOC_COLUMN_OPACITY[kind]}></rect>
          <rect x=${at * pitch} y=${top} width=${barWidth} height="1" style="fill: ${SOC_DIRECTION_COLOR[hour.direction]}"></rect>`;
      })}
      ${figures.map(({ kind, text, x, pct }) => svg`<text
        class=${kind} x=${x} y=${topOf(pct) - 2} font-size=${fontPx}
      >${text}</text>`)}
    </svg>`;
  }

  /** The window over the hours. It lies on nothing else, so it hides no label and no total. */
  private _renderFrame(piece: FramePiece, { part, window }: DayFrame) {
    const held = this._press?.part ?? part ?? null;
    const [fromStart, fromEnd] = [piece.start !== "beside", piece.end !== "beside"];
    return html`
      <div
        class="frame ${held === null ? "" : "held"} ${piece.start === null ? "cut-start" : ""} ${piece.end === null ? "cut-end" : ""}"
        data-part="middle"
        style="width: ${piece.right - piece.left}px; transform: translateX(${piece.left}px)"
      >
        ${piece.start === null ? nothing : html`<div class="grip start ${piece.start}" data-part="start"></div>`}
        ${piece.end === null ? nothing : html`<div class="grip end ${piece.end}" data-part="end"></div>`}
        ${held === null || held === "middle" || piece[held] === null ? nothing
          : html`<span class="length ${fromStart ? "from-start" : fromEnd ? "from-end" : ""}">${this._lengthLabel(window)}</span>`}
      </div>
    `;
  }

  private _lengthLabel({ startMinutes, endMinutes }: DayWindow): string {
    const minutes = Math.round(endMinutes - startMinutes);
    const key = minutes >= MINUTES_PER_DAY ? "ribbon.longest" : minutes <= MIN_WINDOW_MINUTES ? "ribbon.shortest" : "window.hours";
    return this._t(key, { count: minutes / 60 });
  }

  private _send<T>(name: string, detail: T): void {
    this.dispatchEvent(new CustomEvent<T>(name, { bubbles: true, composed: true, detail }));
  }

  private _select(date: string): void {
    this._send<DayPillSelectDetail>("day-pill-select", { date });
  }

  private _hover(date: string | null): void {
    this._send<DayPillHoverDetail>("day-pill-hover", { date });
  }

  /** A reader holding shift or ctrl is addressing the chart's selection, not this day. */
  private readonly _handleDoubleClick = (event: MouseEvent): void => {
    if (event.shiftKey || event.ctrlKey || event.metaKey) return;
    this._send<DayPillOpenDetail>("day-pill-open", { date: (event.currentTarget as HTMLElement).dataset.day! });
  };

  /** Where a point of the page stands on the line. */
  private _xOf(clientX: number): number {
    return clientX - this._track!.getBoundingClientRect().left;
  }

  /** The time under a point of the page, in minutes from `date`'s midnight. */
  private _minutesAt(clientX: number, date: string): number {
    return ((this._xOf(clientX) - ribbonX(this.geometry!, date)) / this.geometry!.dayWidth) * MINUTES_PER_DAY;
  }

  /** A press on the frame. One beside it is the browser's, or the ribbon's. */
  private readonly _handlePointerDown = (event: PointerEvent): void => {
    this._suppressClick = false;
    if (this._press !== null || !event.isPrimary || event.button !== 0 || this.frame === null) return;
    const part = (event.target as Element).closest<HTMLElement>("[data-part]")?.dataset.part as FramePart | undefined;
    if (part === undefined) return;
    const { date, window: grabbed } = this.frame;
    this._press = {
      pointerId: event.pointerId,
      startX: event.clientX,
      lastX: event.clientX,
      moved: false,
      part, date, grabbed,
      grabbedAt: this._minutesAt(event.clientX, date),
      sent: null,
    };
    window.addEventListener("pointermove", this._handlePointerMove);
    window.addEventListener("pointerup", this._handlePointerUp);
    window.addEventListener("pointercancel", this._handlePointerUp);
    window.addEventListener("keydown", this._handleKeydown, true);
    this.requestUpdate();
  };

  private readonly _handlePointerMove = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId) return;
    // A mouse moving with no button down was released where this never heard of it.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      this._handlePointerUp(event);
      return;
    }
    press.lastX = event.clientX;
    // An hour can be narrower than the threshold: with a mouse, a drag by one is already a drag.
    const threshold = event.pointerType === "mouse"
      ? Math.min(PAN_THRESHOLD_PX, this.geometry!.dayWidth / 24 - 0.5)
      : PAN_THRESHOLD_PX;
    if (!press.moved && Math.abs(event.clientX - press.startX) <= threshold) return;
    press.moved = true;
    this.moveFrame();
  };

  /**
   * Put the held frame where the pointer is on the line, also after the line has
   * moved under it; false where a limit stopped it short. It stays on the days
   * of this line that can be reached.
   */
  moveFrame(): boolean {
    const press = this._press!;
    const { part, date, grabbed } = press;
    const { minDate, maxDate } = this.geometry!;
    const hours = Math.round((this._minutesAt(press.lastX, date) - press.grabbedAt) / 60);
    const window = dragFrame(grabbed, part, hours, frameReach({
      first: this.reachableFrom > minDate ? this.reachableFrom : minDate,
      last: this.reachableTo !== "" && this.reachableTo < maxDate ? this.reachableTo : maxDate,
    }, date, grabbed));
    const last = press.sent ?? grabbed;
    if (window.startMinutes !== last.startMinutes || window.endMinutes !== last.endMinutes) {
      press.sent = window;
      this._sendFrame("move", window);
    }
    const taken = part === "end" ? window.endMinutes - grabbed.endMinutes : window.startMinutes - grabbed.startMinutes;
    return taken === hours * 60;
  }

  private readonly _handlePointerUp = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId) return;
    if (event.type === "pointercancel") {
      this._cancelDrag();
      return;
    }
    if (press.moved) {
      // The click this release makes is not a press on a spot.
      this._suppressClick = true;
      setTimeout(() => { this._suppressClick = false; });
      press.lastX = event.clientX;
      this.moveFrame();
    }
    if (press.sent !== null) this._sendFrame("drop", press.sent);
    this._endPress();
  };

  private readonly _handleKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    this._cancelDrag();
  };

  private _cancelDrag(): void {
    const { sent, grabbed } = this._press!;
    this._suppressClick = true;
    if (sent !== null) this._sendFrame("cancel", grabbed);
    this._endPress();
  }

  private _sendFrame(phase: RibbonFrameDetail["phase"], window: DayWindow): void {
    const { part, date } = this._press!;
    this._send<RibbonFrameDetail>("ribbon-frame", { phase, part, date, window });
  }

  private _endPress(): void {
    this._press = null;
    window.removeEventListener("pointermove", this._handlePointerMove);
    window.removeEventListener("pointerup", this._handlePointerUp);
    window.removeEventListener("pointercancel", this._handlePointerUp);
    window.removeEventListener("keydown", this._handleKeydown, true);
    this.requestUpdate();
  }

  /**
   * A press that was no drag goes to the spot under it, whatever lies there: a
   * cell, the frame or a grip. The keyboard's click has no position, the house's
   * cells have no hours and the chart's columns are whole days, so those choose
   * only the day.
   */
  private readonly _handleClick = (event: MouseEvent): void => {
    if (event.detail === 0) {
      const day = (event.target as Element).closest<HTMLElement>(".day")?.dataset.day;
      if (day !== undefined) this._select(day);
      return;
    }
    if (this._suppressClick) {
      this._suppressClick = false;
      return;
    }
    const spot = ribbonSpotAt(this.geometry!, this._xOf(event.clientX));
    if (spot === null || this._isDead(spot.date)) return;
    if (this.houseFocus || this.selectsSlot) this._select(spot.date);
    else this._send<RibbonSpotDetail>("ribbon-spot", spot);
  };

  private _t(key: string, values?: Record<string, string | number>): string {
    return this.localize(`bias_correction.inspector.${key}`, values);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "helman-solar-day-line": HelmanSolarDayLine;
  }
}
