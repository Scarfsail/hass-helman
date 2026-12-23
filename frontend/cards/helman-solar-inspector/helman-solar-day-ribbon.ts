import { LitElement, css, html, nothing, svg, type PropertyValues } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { guard } from "lit/directives/guard.js";
import { repeat } from "lit/directives/repeat.js";
import { helmanColorVars } from "../color-vars";
import type { ForecastPayload } from "../helman-api";
import type { LocalizeFunction } from "../localize/localize";
import { dayAggregateGaugeStyles } from "../shared/day-aggregate-gauge";
import { formatKwh } from "../shared/format";
import { memoOne } from "../shared/memo-one";
import { startNowClock } from "../shared/now-clock";
import { EMPTY_NORMALIZED_SCHEDULE } from "../shared/schedule/model/schedule-normalizer";
import { getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import type { NormalizedScheduleModel } from "../shared/schedule/schedule-types";
import { SOC_COLUMN_OPACITY, SOC_DIRECTION_COLOR } from "../shared/soc-columns";
import { daysBetween } from "../shared/time/day-key";
import { hatchId, renderHatch } from "./chart-hatch";
import type { DayHistory } from "./day-history-blocks";
import {
  buildDayPillForecast,
  buildDayPillKeys,
  buildSolarInspectorDayPills,
  houseMaxWhForDays,
  DAY_SOURCES,
  EMPTY_DAY_PILL_MODEL,
  MAX_CALENDAR_DAYS,
  type DaySource,
  type SocBounds,
  type SolarInspectorDayPill,
} from "./day-pill-model";
import {
  centreScroll,
  daysInView,
  daysToRender,
  dragFrame,
  hourlyAreaPath,
  keepScroll,
  placeSocFigures,
  previewScaleWh,
  revealScroll,
  ribbonGeometry,
  ribbonReach,
  ribbonSpotAt,
  ribbonX,
  shownSoc,
  stackSources,
  type DaySpan,
  type FramePart,
  type RibbonGeometry,
  type RibbonSpot,
  type ShownSoc,
} from "./day-ribbon-geometry";
import type { DayPillSelectDetail } from "./helman-solar-day-pills";
import { houseDayGaugeStyles, renderHouseDayGauge } from "./house-day-gauge";
import { MINUTES_PER_DAY, isSeriesEnabled, type DayWindow, type SeriesKey } from "./inspector-day-model";
import { FAMILIES } from "./inspector-format";
import { MIN_WINDOW_MINUTES, PAN_THRESHOLD_PX } from "./pan-window";
import { formatHouseForecastErrorPct, houseForecastError } from "./solar-inspector-model";

/**
 * The reader moved the window's frame: `move` as it goes, then `drop` where it
 * was let go, or `cancel` when the drag was called off.
 */
export interface RibbonFrameDetail {
  phase: "move" | "drop" | "cancel";
  part: FramePart;
  /** The day whose midnight `window` is measured from. */
  date: string;
  window: DayWindow;
}

/** The days in view, once scrolling has paused on them. */
export type RibbonViewDetail = DaySpan;

/** The time pressed on the ribbon. */
export type RibbonSpotDetail = RibbonSpot;

/** An action that is to bring the window into view: with its day, or no more than the frame. A new object each time. */
export interface RibbonReveal {
  frameOnly: boolean;
}

/** How long scrolling has to pause before the days in view count as looked at. */
const SETTLE_MS = 150;
/** The heights of a day's parts, from the top: its name and total, the power preview, a gap, the battery. */
const HEAD_PX = 22;
const LANE_PX = 36;
const GAP_PX = 1;
const SOC_PX = 25;
const BOTTOM_PX = 2;
/** The line over the head of the narrowest days. */
const WEEKDAY_PX = 14;
/** The height of a full battery; the rest of its part is the figures' room. */
const FULL_SOC_PX = 16;
/** From these widths on a day has room for its name and the percent sign, for the total's unit and the house error's decimal, and for its weekday on the line of its number. */
const NAMED_DAY_PX = 100;
const UNIT_DAY_PX = 125;
const ONE_LINE_DAY_PX = 70;
/** An hour narrower than this leaves no gap to the next one's SoC bar. */
const GAPPED_HOUR_PX = 4;
/** A held frame this close to an end scrolls the ribbon, the faster the closer. */
const EDGE_SCROLL_PX = 32;
const EDGE_SCROLL_PX_PER_MS = 0.9;
/** The sun stands in front; what the battery and the grid added is told from it, and muted. */
const SOURCE_FILL_OPACITY: Record<DaySource, number> = { solar: 0.6, battery: 0.32, grid: 0.34 };

/** A press on the ribbon: on the frame, or with a mouse beside it. */
interface RibbonPress {
  pointerId: number;
  startX: number;
  lastX: number;
  startScroll: number;
  /** It has travelled: a drag, not a tap. */
  moved: boolean;
  /** What of the frame is held and where it was, or null for a pull on the ribbon. */
  frame: { part: FramePart; date: string; grabbed: DayWindow } | null;
}

/**
 * The closed day view's days, as one scrolling timeline with the chart's window
 * drawn on it as a frame.
 *
 * Scrolling only browses: it changes no day and no window. The ribbon reports
 * the days it settled on (`ribbon-view`), a spot pressed (`ribbon-spot`), a day
 * chosen without one (`day-pill-select`) and the frame being dragged
 * (`ribbon-frame`), and draws what it is handed. It
 * takes no `hass`, so an entity that changes every second costs it nothing.
 */
@customElement("helman-solar-day-ribbon")
export class HelmanSolarDayRibbon extends LitElement {
  @property({ attribute: false }) localize: LocalizeFunction = (key) => key;
  @property({ attribute: false }) locale = "en";
  @property({ attribute: false }) timeZone = "UTC";
  /** The first and the last day navigation reaches. */
  @property({ attribute: false }) minDate = "";
  @property({ attribute: false }) maxDate = "";
  @property({ attribute: false }) currentDate = "";
  @property({ attribute: false }) selectedDate = "";
  /** The window the chart draws, from the selected day's midnight; null while it is not known. */
  @property({ attribute: false }) window: DayWindow | null = null;
  @property({ attribute: false }) history: DayHistory = { days: [], answered: new Set() };
  @property({ attribute: false }) normalizedSchedule: NormalizedScheduleModel = EMPTY_NORMALIZED_SCHEDULE;
  @property({ attribute: false }) forecast: ForecastPayload | null = null;
  /** The series the chart is limited to; the preview then shows no others either. */
  @property({ attribute: false }) chartSeries?: readonly SeriesKey[];
  /** One house gauge a day in place of the preview and the battery; the ribbon then ends today. */
  @property({ attribute: false }) houseFocus = false;
  /** How wide a day is on a phone, as the card's option has it. */
  @property({ attribute: false }) phoneDayWidth?: number;
  /** The last action that is to bring the window into view. */
  @property({ attribute: false }) reveal: RibbonReveal = { frameOnly: false };

  @state() private _viewportPx = 0;
  /** The days in the page, and the days in view. */
  @state() private _rendered: DaySpan | null = null;
  @state() private _inView: DaySpan | null = null;
  @state() private _more = { before: false, after: false };
  /** The end the frame is out of view at. */
  @state() private _frameSide: "before" | "after" | null = null;
  @state() private _nowMs = Date.now();
  /** The frame as it is dragged; the chart may not be able to follow it. */
  @state() private _dragged: DayWindow | null = null;
  @state() private _pulling = false;

  @query(".scroller") private _scroller?: HTMLElement;

  private _geometry: RibbonGeometry | null = null;
  /** The geometry the scroller was last placed for. */
  private _placedFor: RibbonGeometry | null = null;
  /** Where the content is scrolled, as last measured or about to be set. */
  private _scrollX = 0;
  private _press: RibbonPress | null = null;
  private _suppressClick = false;
  private _scrollFrame = 0;
  private _edgeFrame = 0;
  private _settleTimer = 0;
  private _resize?: ResizeObserver;
  private _stopNowClock?: () => void;
  private _model = EMPTY_DAY_PILL_MODEL;
  private _previewScaleWh = 0;
  private _houseMaxWh = 0;
  /** The grips are wider for a finger. */
  private readonly _gripPx = matchMedia("(pointer: coarse)").matches ? 34 : 22;

  private readonly _geometryOf = memoOne(ribbonGeometry);
  private readonly _forecastOf = memoOne(buildDayPillForecast);
  private readonly _modelOf = memoOne((
    first: string, last: string, history: DayHistory, forecast: ReturnType<typeof buildDayPillForecast>,
    today: string, hour: number, locale: string, timeZone: string,
  ) => buildSolarInspectorDayPills({
    dayKeys: buildDayPillKeys(first, last, MAX_CALENDAR_DAYS),
    ...forecast,
    historyDays: history.days,
    currentDayKey: today,
    currentHour: hour,
    locale,
    timeZone,
    todayLabel: this.localize("scheduling.day.today"),
    tomorrowLabel: this.localize("scheduling.day.tomorrow"),
    yesterdayLabel: this.localize("scheduling.day.yesterday"),
  }));

  static styles = [helmanColorVars, dayAggregateGaugeStyles, houseDayGaugeStyles, css`
    :host {
      display: block;
      position: relative;
      isolation: isolate;
      min-width: 0;
      color: var(--primary-text-color);
      --frame-color: var(--primary-color, #2563eb);
    }

    button {
      font: inherit;
      color: inherit;
      cursor: pointer;
    }

    /* Only sideways: the page keeps the vertical wheel and the vertical swipe. */
    .scroller {
      overflow-x: auto;
      overflow-y: hidden;
      overflow-anchor: none;
      overscroll-behavior-x: contain;
      scrollbar-width: none;
      border-block: 1px solid var(--divider-color);
      border-radius: 8px;
      user-select: none;
      -webkit-user-select: none;
      --fade-before: 0px;
      --fade-after: 0px;
      mask-image: linear-gradient(
        to right,
        transparent,
        black var(--fade-before),
        black calc(100% - var(--fade-after)),
        transparent
      );
    }

    .scroller::-webkit-scrollbar {
      display: none;
    }

    .scroller.more-before {
      --fade-before: 16px;
    }

    .scroller.more-after {
      --fade-after: 16px;
    }

    .track {
      position: relative;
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

    .day:hover {
      background: color-mix(in srgb, var(--primary-text-color) 5%, transparent);
    }

    .day.selected {
      background: color-mix(in srgb, var(--frame-color) 20%, transparent);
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

    .day-aggregate-gauge {
      width: auto;
      min-height: 14px;
      margin: auto 4px 0;
      padding: 0 4px;
      font-size: 0.64rem;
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

    .frame.held,
    .pulling {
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

    .side {
      position: absolute;
      inset-block: 0;
      display: flex;
      align-items: center;
      gap: 2px;
      pointer-events: none;
    }

    .side.before {
      left: 4px;
    }

    .side.after {
      right: 4px;
      flex-direction: row-reverse;
    }

    .side button {
      pointer-events: auto;
    }

    /* Out of the way until a mouse or the keyboard is on the ribbon, and beside
       the labels: over the previews they would cover the frame's grips. */
    .arrow {
      display: flex;
      align-self: flex-start;
      width: ${HEAD_PX}px;
      height: ${HEAD_PX}px;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: none;
      border-radius: 50%;
      background: color-mix(in srgb, var(--card-background-color) 75%, transparent);
      color: var(--secondary-text-color);
      opacity: 0;
      transition: opacity 120ms ease;
    }

    .arrow ha-icon {
      --mdc-icon-size: 18px;
      display: flex;
    }

    @media (hover: hover) {
      :host(:hover) .arrow {
        opacity: 1;
      }
    }

    :host(:not(:hover)) .arrow {
      pointer-events: none;
    }

    .scroller:has(:focus-visible) ~ .side .arrow,
    .side:has(:focus-visible) .arrow {
      opacity: 1;
    }

    /* A finger scrolls the ribbon itself. */
    @media (hover: none) {
      .arrow {
        display: none;
      }
    }

    .show-window {
      padding: 4px 10px;
      border: 1px solid var(--frame-color);
      border-radius: 14px;
      background: var(--card-background-color);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
      font-size: 0.75rem;
      white-space: nowrap;
    }

    @media (prefers-reduced-motion: reduce) {
      .arrow {
        transition: none;
      }
    }
  `];

  connectedCallback() {
    super.connectedCallback();
    // Its own clock: the card's stands while no part of today is on the chart,
    // and today's cell is on the ribbon whatever day is open.
    this._stopNowClock = startNowClock(() => { this._nowMs = Date.now(); });
    // Put back into the page, the scroller starts from its left end again.
    this._geometry = this._placedFor = null;
    this._observeWidth();
    this.requestUpdate();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._stopNowClock?.();
    this._resize?.disconnect();
    cancelAnimationFrame(this._scrollFrame);
    this._scrollFrame = 0;
    window.clearTimeout(this._settleTimer);
    this._endPress();
  }

  protected firstUpdated() {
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

  protected willUpdate(): void {
    if (this._viewportPx === 0 || this.minDate === "") return;
    const previous = this._geometry;
    const geometry = this._geometry = this._geometryOf(
      this.minDate, this.maxDate, this.currentDate, this._viewportPx, this._gripPx, this.houseFocus,
      this.phoneDayWidth,
    );
    if (previous === null) this._scrollX = this._openingScroll(geometry);
    // From where it was last scrolled: a wider box has already cut the scroller's own position short.
    else if (previous !== geometry) {
      const scrollX = keepScroll(previous, this._scrollX, geometry);
      // What is held travels from where it stands now, not from where the content stood.
      if (this._press !== null) this._press.startScroll += scrollX - this._scrollX;
      this._scrollX = scrollX;
    }
    this._measureView();

    if (this._rendered === null) {
      this._model = EMPTY_DAY_PILL_MODEL;
      return;
    }
    const forecast = this._forecastOf(this.normalizedSchedule, this.forecast, this.locale, this.timeZone);
    this._model = this._modelOf(
      this._rendered.first, this._rendered.last, this.history, forecast, this.currentDate, this._currentHour(), this.locale, this.timeZone,
    );
    // Previews and bars compare the days on screen, not the ones waiting beside them.
    const inView = new Set(this._inView === null ? [] : buildDayPillKeys(this._inView.first, this._inView.last));
    this._houseMaxWh = houseMaxWhForDays(this._model.pills, inView);
    this._previewScaleWh = previewScaleWh(this._model.pills.filter((pill) => inView.has(pill.dayKey)));
  }

  /**
   * The hour the clock is in, counted from today's midnight: at the turn of the
   * day this clock and the card's own may be a tick apart.
   */
  private _currentHour(): number {
    const now = getScheduleLocalTimeParts(this._nowMs, this.timeZone)!;
    return daysBetween(this.currentDate, now.dayKey) * 24 + now.hour;
  }

  protected updated(changed: PropertyValues<this>): void {
    const scroller = this._scroller;
    if (this._geometry === null || !scroller) return;
    // Only a ribbon measured anew is put anywhere: no other update may scroll it.
    if (this._geometry !== this._placedFor) {
      this._placedFor = this._geometry;
      scroller.scrollLeft = this._scrollX;
      this._settleSoon();
    }
    if (changed.has("reveal") && changed.get("reveal") !== undefined) this._revealWindow(this.reveal.frameOnly);
  }

  /** With today selected the ribbon opens on it; with another day, around that one. */
  private _openingScroll(geometry: RibbonGeometry): number {
    const target = this._target(geometry);
    const visible = target.left >= geometry.openingX && target.right <= geometry.openingX + geometry.viewport;
    return visible ? geometry.openingX : centreScroll(geometry, target.left, target.right);
  }

  /** What an action brings into view: the selected day and all of its window. */
  private _target(geometry: RibbonGeometry): { left: number; right: number } {
    const day = this.selectedDate || this.currentDate;
    const start = Math.min(0, this.window?.startMinutes ?? 0);
    const end = Math.max(MINUTES_PER_DAY, this.window?.endMinutes ?? 0);
    return { left: ribbonX(geometry, day, start), right: ribbonX(geometry, day, end) };
  }

  /** The frame's edges, where it is dragged or where the chart's window is. */
  private _frameX(geometry: RibbonGeometry): { left: number; right: number } | null {
    const window = this._dragged ?? this.window;
    if (window === null) return null;
    const day = (this._dragged === null ? null : this._press?.frame?.date) ?? (this.selectedDate || this.currentDate);
    return { left: ribbonX(geometry, day, window.startMinutes), right: ribbonX(geometry, day, window.endMinutes) };
  }

  /** Work out what the scroll position shows; each part is written only when it moved. */
  private _measureView(): void {
    const geometry = this._geometry!;
    const same = (a: DaySpan | null, b: DaySpan | null) => a?.first === b?.first && a?.last === b?.last;
    const rendered = daysToRender(geometry, this._scrollX);
    if (!same(rendered, this._rendered)) this._rendered = rendered;
    const inView = daysInView(geometry, this._scrollX);
    if (!same(inView, this._inView)) this._inView = inView;
    const before = this._scrollX > 1;
    const after = this._scrollX + geometry.viewport < geometry.width - 1;
    if (before !== this._more.before || after !== this._more.after) this._more = { before, after };
    const frame = this._frameX(geometry);
    this._frameSide = frame === null ? null
      : frame.right <= this._scrollX ? "before"
      : frame.left >= this._scrollX + geometry.viewport ? "after"
      : null;
  }

  private readonly _handleScroll = (): void => {
    this._settleSoon();
    if (this._scrollFrame !== 0) return;
    this._scrollFrame = requestAnimationFrame(() => {
      this._scrollFrame = 0;
      this._syncScroll();
    });
  };

  private _syncScroll(): void {
    if (this._geometry === null || !this._scroller) return;
    this._scrollX = this._scroller.scrollLeft;
    this._measureView();
  }

  /** Report the days in view once nothing has scrolled for a moment. */
  private _settleSoon(): void {
    window.clearTimeout(this._settleTimer);
    this._settleTimer = window.setTimeout(() => {
      this._settleTimer = 0;
      this._syncScroll();
      if (this._inView === null) return;
      this.dispatchEvent(new CustomEvent<RibbonViewDetail>("ribbon-view", { detail: this._inView }));
    }, SETTLE_MS);
  }

  private _scrollTo(left: number): void {
    const instant = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this._scroller?.scrollTo({ left, behavior: instant ? "instant" : "smooth" });
  }

  /**
   * Bring the selected day and the window back, unless they are on screen. After
   * a change of the window only the frame, and no further than it takes: the
   * reader is looking at that spot.
   */
  private _revealWindow(frameOnly = false): void {
    const geometry = this._geometry;
    if (geometry === null) return;
    this._syncScroll();
    const { left, right } = (frameOnly ? this._frameX(geometry) : null) ?? this._target(geometry);
    const scrollX = revealScroll(geometry, this._scrollX, left, right);
    const toToday = !frameOnly && scrollX !== this._scrollX && (this.selectedDate || this.currentDate) === this.currentDate;
    // Also when nothing is out of view: a jump still running would take it there.
    this._scrollTo(toToday ? this._openingScroll(geometry) : scrollX);
  }

  private _page(direction: -1 | 1): void {
    const geometry = this._geometry!;
    this._scrollTo(this._scrollX + direction * Math.max(geometry.dayWidth, geometry.viewport - geometry.dayWidth));
  }

  render() {
    const geometry = this._geometry;
    const dayWidth = geometry?.dayWidth ?? 0;
    const top = HEAD_PX + (dayWidth < ONE_LINE_DAY_PX ? WEEKDAY_PX : 0);
    const hours = LANE_PX + (this._socShown() ? GAP_PX + SOC_PX : 0);
    // The house's bar stands where the SoC bars do, but has no hours.
    const height = top + (this.houseFocus ? LANE_PX + GAP_PX + SOC_PX : hours) + BOTTOM_PX;
    return html`
      <div
        class="scroller ${dayWidth < NAMED_DAY_PX ? "slim" : ""} ${this._pulling ? "pulling" : ""} ${this._more.before ? "more-before" : ""} ${this._more.after ? "more-after" : ""}"
        style="--grip: ${this._gripPx}px; --hours-top: ${top}px; --hours: ${hours}px"
        role="group"
        aria-label=${this._t("day_pills")}
        @scroll=${this._handleScroll}
        @pointerdown=${this._handlePointerDown}
        @click=${this._handleClick}
      >
        <div class="track" style="width: ${geometry?.width ?? 0}px; height: ${height}px">
          ${geometry === null ? nothing : html`
            <svg class="hatches" aria-hidden="true"><defs>${DAY_SOURCES.map((source) => renderHatch(FAMILIES[source].color))}</defs></svg>
            ${guard(
              [geometry, this._model, this.history, this._previewScaleWh, this._houseMaxWh, this.selectedDate, this.chartSeries, this.houseFocus, this.localize],
              () => repeat(this._model.pills, (pill) => pill.dayKey, (pill) => this._renderDay(geometry, pill)),
            )}
            ${this._renderFrame(geometry)}
            ${this._renderNow(geometry)}
          `}
        </div>
      </div>
      ${(["before", "after"] as const).map((side) => html`
        <div class="side ${side}">
          ${!this._more[side] ? nothing : html`<button
            class="arrow"
            type="button"
            aria-label=${this._t(side === "before" ? "ribbon.earlier" : "ribbon.later")}
            @click=${() => this._page(side === "before" ? -1 : 1)}
          ><ha-icon icon=${side === "before" ? "mdi:chevron-left" : "mdi:chevron-right"}></ha-icon></button>`}
          ${this._frameSide !== side ? nothing : html`<button
            class="show-window"
            type="button"
            title=${this._t("show_selected_day")}
            @click=${() => this._revealWindow()}
          >${side === "before" ? "←" : "→"} ${this._dayLabel(this.selectedDate)}</button>`}
        </div>
      `)}
    `;
  }

  /** A day's name: "Today", "Fri 18". */
  private _dayLabel(date: string): string {
    const near: Record<number, string> = { [-1]: "yesterday", 0: "today", 1: "tomorrow" };
    const key = near[daysBetween(this.currentDate, date)];
    return key === undefined ? this._weekdayAndNumber(date).join(" ") : this.localize(`scheduling.day.${key}`);
  }

  private _weekdayAndNumber(date: string): [string, string] {
    const part = (options: Intl.DateTimeFormatOptions) =>
      new Date(`${date}T00:00:00Z`).toLocaleDateString(this.locale, { timeZone: "UTC", ...options });
    return [part({ weekday: "short" }), part({ day: "numeric" })];
  }

  /** What a cell this wide has room for of a day's name, with what goes on the line above it. */
  private _cellLabel(date: string, dayWidth: number): { above: string | null; label: string } {
    if (dayWidth >= NAMED_DAY_PX) return { above: null, label: this._dayLabel(date) };
    const [weekday, number] = this._weekdayAndNumber(date);
    const today = date === this.currentDate ? this._dayLabel(date) : null;
    return dayWidth < ONE_LINE_DAY_PX
      ? { above: today ?? weekday, label: number }
      : { above: null, label: today ?? `${weekday} ${number}` };
  }

  private _renderDay(geometry: RibbonGeometry, pill: SolarInspectorDayPill) {
    // Only what has elapsed waits for a read; the days ahead are the forecast's.
    const waiting = pill.dayKey <= this.currentDate && !this.history.answered.has(pill.dayKey);
    const selected = pill.dayKey === (this.selectedDate || this.currentDate);
    const { above, label } = this._cellLabel(pill.dayKey, geometry.dayWidth);
    const soc = shownSoc(pill.soc, (measured) => this._socSeries(measured));
    return html`
      <button
        class="day ${selected ? "selected" : ""} ${pill.dayKey === geometry.maxDate ? "last" : ""}"
        style="left: ${ribbonX(geometry, pill.dayKey)}px; width: ${geometry.dayWidth}px"
        type="button"
        data-day=${pill.dayKey}
        data-waiting=${waiting ? "" : nothing}
        title=${this._dayTitle(pill, waiting)}
        aria-pressed=${selected ? "true" : "false"}
      >
        ${above === null ? nothing : html`<span class="weekday">${above}</span>`}
        <span class="head">
          <span class="label">${label}</span>
          ${waiting ? html`<span class="total ghost"></span>` : this._renderTotal(geometry, pill)}
        </span>
        <span class="lane">
          ${this.houseFocus ? nothing : waiting ? html`<span class="ghost"></span>` : this._renderPreview(geometry, pill)}
        </span>
        ${!this.houseFocus && !this._socShown() ? nothing
          : waiting ? html`<span class="soc ghost"></span>`
          : this.houseFocus ? renderHouseDayGauge(pill, this._houseMaxWh, this.localize)
          : html`<span class="soc">${soc === null ? nothing : this._renderSoc(geometry, soc)}</span>`}
      </button>
    `;
  }

  /** Whether the card shows the battery's SoC, as measured or as forecast. */
  private _socSeries(measured: boolean): boolean {
    return isSeriesEnabled(this.chartSeries, measured ? "batterySocActual" : "batterySocForecast");
  }

  private _socShown(): boolean {
    return !this.houseFocus && (this._socSeries(true) || this._socSeries(false));
  }

  /** The day in full, with its figures; today's measured ones beside the expected. */
  private _dayTitle(pill: SolarInspectorDayPill, waiting: boolean): string {
    const date = new Date(`${pill.dayKey}T00:00:00Z`).toLocaleDateString(this.locale, { timeZone: "UTC", dateStyle: "full" });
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
      (bounds === null || !this._socSeries(measured) ? null
        : `${[...new Set([Math.round(bounds.minPct), Math.round(bounds.maxPct)])].join("–")}%`);
    return [
      date,
      ...line("solar_label", kwh(pill.measuredSolarWh), kwh(pill.aggregate?.solarWh)),
      ...line("battery_label", range(true, pill.soc.measured), range(false, pill.soc.forecast)),
    ].join("\n");
  }

  /** The day's solar energy, or how far the house forecast was off. */
  private _renderTotal(geometry: RibbonGeometry, pill: SolarInspectorDayPill) {
    if (this.houseFocus) {
      const error = houseForecastError(pill.house?.forecastWh ?? null, pill.house?.actualWh ?? null);
      return html`<span class="total error">${error === null ? "—" : formatHouseForecastErrorPct(error, geometry.dayWidth < UNIT_DAY_PX)}</span>`;
    }
    const solarWh = pill.aggregate?.solarWh ?? null;
    return html`<span class="total">${solarWh === null
      ? "—"
      : html`<b>${formatKwh(solarWh / 1000, { precision: "axis" })}</b>${geometry.dayWidth < UNIT_DAY_PX ? nothing : " kWh"}`}</span>`;
  }

  /** Where the day's power came from, by the hour. */
  private _renderPreview(geometry: RibbonGeometry, pill: SolarInspectorDayPill) {
    const width = geometry.dayWidth;
    const bands = stackSources(pill.sourceHours, (source, measured) =>
      isSeriesEnabled(this.chartSeries, FAMILIES[source][measured ? "actual" : "forecast"]));
    const share = (hours: readonly number[]) => hours.map((wh) => wh / this._previewScaleWh);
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
  private _renderSoc(geometry: RibbonGeometry, soc: ShownSoc) {
    const width = geometry.dayWidth;
    const slim = width < NAMED_DAY_PX;
    const pitch = width / 24;
    const barWidth = pitch - (pitch < GAPPED_HOUR_PX ? 0 : 0.7);
    const topOf = (pct: number) => SOC_PX - Math.max(1, (FULL_SOC_PX * pct) / 100);
    const fontPx = slim ? 9 : 10;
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
      ${placeSocFigures(soc, width, { fontPx, unit: !slim }).map(({ kind, text, x, pct }) => svg`<text
        class=${kind} x=${x} y=${topOf(pct) - 2} font-size=${fontPx}
      >${text}</text>`)}
    </svg>`;
  }

  /** The window over the hours. It lies on nothing else, so it hides no label and no total. */
  private _renderFrame(geometry: RibbonGeometry) {
    const frame = this._frameX(geometry);
    if (frame === null) return nothing;
    const held = this._press?.frame ?? null;
    return html`
      <div
        class="frame ${held === null ? "" : "held"}"
        data-part="middle"
        style="width: ${frame.right - frame.left}px; transform: translateX(${frame.left}px)"
      >
        <div class="grip start" data-part="start"></div>
        <div class="grip end" data-part="end"></div>
        ${held === null || held.part === "middle" ? nothing
          : html`<span class="length">${this._lengthLabel(this._dragged ?? held.grabbed)}</span>`}
      </div>
    `;
  }

  private _lengthLabel({ startMinutes, endMinutes }: DayWindow): string {
    const minutes = Math.round(endMinutes - startMinutes);
    const key = minutes >= MINUTES_PER_DAY ? "ribbon.longest" : minutes <= MIN_WINDOW_MINUTES ? "ribbon.shortest" : "window.hours";
    return this._t(key, { count: minutes / 60 });
  }

  private _renderNow(geometry: RibbonGeometry) {
    const now = getScheduleLocalTimeParts(this._nowMs, this.timeZone);
    if (now === null || now.dayKey < geometry.minDate || now.dayKey > geometry.maxDate) return nothing;
    const x = ribbonX(geometry, now.dayKey, now.hour * 60 + now.minute);
    return html`<div class="now" style="transform: translateX(${x}px)"></div>`;
  }

  private _select(date: string): void {
    this.dispatchEvent(new CustomEvent<DayPillSelectDetail>("day-pill-select", { detail: { date } }));
  }

  /**
   * A press on the frame, or with a mouse anywhere else. A finger beside the
   * frame is left to the browser, which scrolls by itself.
   */
  private readonly _handlePointerDown = (event: PointerEvent): void => {
    this._suppressClick = false;
    if (this._press !== null || !event.isPrimary || event.button !== 0 || !this._scroller) return;
    const part = (event.target as Element).closest<HTMLElement>("[data-part]")?.dataset.part as FramePart | undefined;
    if (part === undefined ? event.pointerType !== "mouse" : this.window === null) return;
    this._press = {
      pointerId: event.pointerId,
      startX: event.clientX,
      lastX: event.clientX,
      startScroll: this._scroller.scrollLeft,
      moved: false,
      frame: part === undefined ? null : { part, date: this.selectedDate || this.currentDate, grabbed: this.window! },
    };
    window.addEventListener("pointermove", this._handlePointerMove);
    window.addEventListener("pointerup", this._handlePointerUp);
    window.addEventListener("pointercancel", this._handlePointerUp);
    window.addEventListener("keydown", this._handleKeydown, true);
    this.requestUpdate();
  };

  private readonly _handlePointerMove = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId || !this._scroller) return;
    // A mouse moving with no button down was released where this never heard of it.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      this._handlePointerUp(event);
      return;
    }
    press.lastX = event.clientX;
    // An hour can be narrower than the threshold: with a mouse, a drag of the frame by one is already a drag.
    const threshold = press.frame !== null && event.pointerType === "mouse"
      ? Math.min(PAN_THRESHOLD_PX, this._geometry!.dayWidth / 24 - 0.5)
      : PAN_THRESHOLD_PX;
    if (!press.moved && Math.abs(event.clientX - press.startX) <= threshold) return;
    press.moved = true;
    if (press.frame === null) {
      this._pulling = true;
      this._scroller.scrollLeft = press.startScroll - (event.clientX - press.startX);
      return;
    }
    this._moveFrame();
    if (this._edgeFrame === 0) this._edgeFrame = requestAnimationFrame((at) => this._scrollAtEdge(at, at));
  };

  /** Put the held frame where the pointer is on the ribbon; false where a limit stopped it short. */
  private _moveFrame(): boolean {
    const press = this._press!;
    const { part, date, grabbed } = press.frame!;
    const travelled = press.lastX - press.startX + this._scroller!.scrollLeft - press.startScroll;
    const hours = Math.round((travelled * 24) / this._geometry!.dayWidth);
    const window = dragFrame(grabbed, part, hours, ribbonReach(this._geometry!, date));
    const last = this._dragged ?? grabbed;
    if (window.startMinutes !== last.startMinutes || window.endMinutes !== last.endMinutes) {
      this._dragged = window;
      this._sendFrame("move", window);
    }
    const taken = part === "end" ? window.endMinutes - grabbed.endMinutes : window.startMinutes - grabbed.startMinutes;
    return taken === hours * 60;
  }

  /** While the held frame is near an end, the ribbon runs on under it, until a limit stops the frame. */
  private _scrollAtEdge(at: number, previous: number): void {
    this._edgeFrame = 0;
    const press = this._press;
    const scroller = this._scroller;
    if (press === null || !scroller) return;
    const box = scroller.getBoundingClientRect();
    const near = (distance: number) => Math.min(1, Math.max(0, 1 - distance / EDGE_SCROLL_PX));
    // Only towards the end the drag heads for: a frame is often grabbed right beside one.
    const pull = press.lastX > press.startX ? near(box.right - press.lastX) : -near(press.lastX - box.left);
    if (pull === 0) return;
    const before = scroller.scrollLeft;
    scroller.scrollLeft = before + pull * EDGE_SCROLL_PX_PER_MS * (at - previous);
    if (!this._moveFrame()) {
      scroller.scrollLeft = before;
      return;
    }
    this._edgeFrame = requestAnimationFrame((next) => this._scrollAtEdge(next, at));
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
    }
    if (press.moved && press.frame !== null) {
      press.lastX = event.clientX;
      this._moveFrame();
    }
    if (this._dragged !== null) this._sendFrame("drop", this._dragged);
    this._endPress();
  };

  private readonly _handleKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || !this._press?.frame) return;
    event.stopPropagation();
    this._cancelDrag();
  };

  private _cancelDrag(): void {
    this._suppressClick = true;
    if (this._dragged !== null) this._sendFrame("cancel", this._press!.frame!.grabbed);
    this._endPress();
  }

  private _sendFrame(phase: RibbonFrameDetail["phase"], window: DayWindow): void {
    const { part, date } = this._press!.frame!;
    this.dispatchEvent(new CustomEvent<RibbonFrameDetail>("ribbon-frame", { detail: { phase, part, date, window } }));
  }

  private _endPress(): void {
    cancelAnimationFrame(this._edgeFrame);
    this._edgeFrame = 0;
    this._press = null;
    this._dragged = null;
    this._pulling = false;
    window.removeEventListener("pointermove", this._handlePointerMove);
    window.removeEventListener("pointerup", this._handlePointerUp);
    window.removeEventListener("pointercancel", this._handlePointerUp);
    window.removeEventListener("keydown", this._handleKeydown, true);
    this.requestUpdate();
  }

  /**
   * A press that was no pull and no drag goes to the spot under it, whatever
   * lies there: a cell, the frame or a grip. The keyboard's click has no
   * position and the house's cells have no hours, so those choose only the day.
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
    const [geometry, scroller] = [this._geometry, this._scroller];
    if (geometry === null || !scroller) return;
    const spot = ribbonSpotAt(geometry, event.clientX - scroller.getBoundingClientRect().left + scroller.scrollLeft);
    if (spot === null) return;
    if (this.houseFocus) this._select(spot.date);
    else this.dispatchEvent(new CustomEvent<RibbonSpotDetail>("ribbon-spot", { detail: spot }));
  };

  private _t(key: string, values?: Record<string, string | number>): string {
    return this.localize(`bias_correction.inspector.${key}`, values);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "helman-solar-day-ribbon": HelmanSolarDayRibbon;
  }
}
