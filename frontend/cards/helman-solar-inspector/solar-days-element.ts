import { LitElement, html, type PropertyValues } from "lit";
import { property, query, state } from "lit/decorators.js";
import type { ForecastPayload } from "../helman-api";
import type { LocalizeFunction } from "../localize/localize";
import { memoOne } from "../shared/memo-one";
import { startNowClock } from "../shared/now-clock";
import { EMPTY_NORMALIZED_SCHEDULE } from "../shared/schedule/model/schedule-normalizer";
import { getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import type { NormalizedScheduleModel } from "../shared/schedule/schedule-types";
import { daysBetween } from "../shared/time/day-key";
import type { DayHistory } from "./day-history-blocks";
import {
  buildDayPillForecast,
  buildDayPillKeys,
  buildSolarInspectorDayPills,
  houseMaxWh,
  type SolarInspectorDayPill,
} from "./day-pill-model";
import { framePiece, previewScaleWh, type DayLineGeometry, type DaySpan } from "./day-ribbon-geometry";
import { dayLineHeights, type DayFrame, type RibbonFrameDetail } from "./helman-solar-day-line";
import { MINUTES_PER_DAY, type DayWindow, type SeriesKey } from "./inspector-day-model";

/** The days in view, once scrolling has paused on them. */
export type RibbonViewDetail = DaySpan;

/** What only the calendar's lines have. */
export interface WeekOptions {
  reachableFrom: string;
  reachableTo: string;
  measuredFrom: string;
  selectsSlot: boolean;
  selectedBuckets: readonly string[];
  hoveredDate: string | null;
  footFrom: string;
}

const NO_BUCKETS: readonly string[] = [];
/** How long scrolling has to pause before the days in view count as looked at. */
const SETTLE_MS = 150;

/**
 * What the day ribbon and the calendar share: the days they draw and the scales
 * those are compared on, the window's frame while it is dragged, and the report
 * of the days they settled on (`ribbon-view`). How the days stand is their own.
 *
 * It takes no `hass`, so an entity that changes every second costs it nothing.
 */
export abstract class SolarDaysElement extends LitElement {
  @property({ attribute: false }) localize: LocalizeFunction = (key) => key;
  @property({ attribute: false }) locale = "en";
  @property({ attribute: false }) timeZone = "UTC";
  @property({ attribute: false }) currentDate = "";
  @property({ attribute: false }) selectedDate = "";
  /** The window the chart draws, from the selected day's midnight; null while it is not known. */
  @property({ attribute: false }) window: DayWindow | null = null;
  @property({ attribute: false }) history: DayHistory = { days: [], answered: new Set() };
  @property({ attribute: false }) normalizedSchedule: NormalizedScheduleModel = EMPTY_NORMALIZED_SCHEDULE;
  @property({ attribute: false }) forecast: ForecastPayload | null = null;
  /** The series the chart is limited to; the preview then shows no others either. */
  @property({ attribute: false }) chartSeries?: readonly SeriesKey[];
  /** One house gauge a day in place of the preview and the battery. */
  @property({ attribute: false }) houseFocus = false;

  @state() protected _viewportPx = 0;
  /** The days in view. */
  @state() protected _inView: DaySpan | null = null;
  @state() private _nowMs = Date.now();
  /** The frame as it is dragged; the chart may not be able to follow it. */
  @state() private _held: RibbonFrameDetail | null = null;

  @query(".scroller") protected _scroller?: HTMLElement;

  protected _pills: readonly SolarInspectorDayPill[] = [];
  private _previewScaleWh = 0;
  private _houseMaxWh = 0;
  private _settleTimer = 0;
  private _resize?: ResizeObserver;
  private _stopNowClock?: () => void;
  /** The grips are wider for a finger. */
  protected readonly _gripPx = matchMedia("(pointer: coarse)").matches ? 34 : 22;

  private readonly _forecastOf = memoOne(buildDayPillForecast);
  private readonly _pillsOf = memoOne((
    first: string, last: string, history: DayHistory, forecast: ReturnType<typeof buildDayPillForecast>,
    today: string, hour: number, timeZone: string,
  ) => buildSolarInspectorDayPills({
    dayKeys: buildDayPillKeys(first, last),
    ...forecast,
    historyDays: history.days,
    currentDayKey: today,
    currentHour: hour,
    timeZone,
  }));
  private readonly _windowOn = memoOne((date: string, window: DayWindow): DayFrame => ({ date, window }));

  /** The days in view, or null while there are none to report. */
  protected abstract _settledView(): DaySpan | null;

  connectedCallback() {
    super.connectedCallback();
    // Its own clock: the card's stands while no part of today is on the chart,
    // and today is among these days whatever day is open.
    this._stopNowClock = startNowClock(() => { this._nowMs = Date.now(); });
    this._observeWidth();
    this.requestUpdate();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._stopNowClock?.();
    this._resize?.disconnect();
    window.clearTimeout(this._settleTimer);
    this._held = null;
  }

  protected firstUpdated(_changed: PropertyValues<this>) {
    this._observeWidth();
  }

  private _observeWidth() {
    if (!this._scroller) return;
    this._resize?.disconnect();
    this._resize = new ResizeObserver(this._measureWidth);
    this._resize.observe(this._scroller);
    this._measureWidth();
  }

  private readonly _measureWidth = (): void => {
    this._viewportPx = Math.round(this._scroller?.clientWidth ?? 0);
  };

  /** The day the window belongs to. */
  protected get _selected(): string {
    return this.selectedDate || this.currentDate;
  }

  protected get _holding(): boolean {
    return this._held !== null;
  }

  /** The window's frame, where it is held or where the chart has it. */
  protected get _frame(): DayFrame | null {
    return this._held ?? (this.window === null ? null : this._windowOn(this._selected, this.window));
  }

  /** Build the days from `first` to `last`. Previews and bars compare the days on screen, not the ones waiting beside them. */
  protected _buildDays({ first, last }: DaySpan): void {
    const forecast = this._forecastOf(this.normalizedSchedule, this.forecast, this.locale, this.timeZone);
    this._pills = this._pillsOf(first, last, this.history, forecast, this.currentDate, this._currentHour(), this.timeZone);
    const view = this._inView;
    const inView = view === null ? [] : this._pills.filter(({ dayKey }) => dayKey >= view.first && dayKey <= view.last);
    this._houseMaxWh = houseMaxWh(inView);
    this._previewScaleWh = previewScaleWh(inView);
  }

  /**
   * The hour the clock is in, counted from today's midnight: at the turn of the
   * day this clock and the card's own may be a tick apart.
   */
  private _currentHour(): number {
    const now = getScheduleLocalTimeParts(this._nowMs, this.timeZone)!;
    return daysBetween(this.currentDate, now.dayKey) * 24 + now.hour;
  }

  /** The minutes from the first of these days to now, or null where now is on none of them. */
  private _nowOn({ minDate, maxDate }: DayLineGeometry): number | null {
    const now = getScheduleLocalTimeParts(this._nowMs, this.timeZone);
    if (now === null || now.dayKey < minDate || now.dayKey > maxDate) return null;
    return daysBetween(minDate, now.dayKey) * MINUTES_PER_DAY + now.hour * 60 + now.minute;
  }

  /** A line of days. It is handed the selection, the frame and the now line only where they lie on it. */
  protected _renderLine(geometry: DayLineGeometry, days: readonly SolarInspectorDayPill[], week: WeekOptions | null = null) {
    const columns = week?.selectsSlot ?? false;
    const on = (date: string) => date >= geometry.minDate && date <= geometry.maxDate;
    const frame = this._frame;
    const { height } = dayLineHeights({ dayWidth: geometry.dayWidth, week: week !== null, chartSeries: this.chartSeries, houseFocus: this.houseFocus });
    // Its size from here: the scroller is placed before the line has rendered.
    return html`<helman-solar-day-line
      style="width: ${geometry.width}px; height: ${height}px"
      .localize=${this.localize}
      .locale=${this.locale}
      .currentDate=${this.currentDate}
      .geometry=${geometry}
      .days=${days}
      .answered=${this.history.answered}
      .previewScaleWh=${this._previewScaleWh}
      .houseMaxWh=${this._houseMaxWh}
      .chartSeries=${this.chartSeries}
      .houseFocus=${this.houseFocus}
      .selectedDate=${!columns && on(this._selected) ? this._selected : ""}
      .frame=${frame !== null && framePiece(geometry, frame.date, frame.window, this._gripPx) !== null ? frame : null}
      .gripPx=${this._gripPx}
      .nowMinutes=${columns ? null : this._nowOn(geometry)}
      .week=${week !== null}
      .reachableFrom=${week?.reachableFrom ?? ""}
      .reachableTo=${week?.reachableTo ?? ""}
      .measuredFrom=${week?.measuredFrom ?? ""}
      .selectsSlot=${columns}
      .selectedBuckets=${week?.selectedBuckets ?? NO_BUCKETS}
      .hoveredDate=${week !== null && week.hoveredDate !== null && on(week.hoveredDate) ? week.hoveredDate : null}
      .footFrom=${week?.footFrom ?? ""}
      @ribbon-frame=${this._handleHeldFrame}
    ></helman-solar-day-line>`;
  }

  private readonly _handleHeldFrame = ({ detail }: CustomEvent<RibbonFrameDetail>): void => {
    this._held = detail.phase === "move" ? detail : null;
  };

  /** Report the days in view once nothing has scrolled for a moment. */
  protected _settleSoon(): void {
    window.clearTimeout(this._settleTimer);
    this._settleTimer = window.setTimeout(() => {
      const view = this._settledView();
      if (view === null) return;
      this.dispatchEvent(new CustomEvent<RibbonViewDetail>("ribbon-view", { detail: view }));
    }, SETTLE_MS);
  }
}
