import { LatestRequest } from "../shared/data/latest-request";
import { callHelman } from "../shared/data/helman-commands";
import { formatClock, pad2 } from "../shared/time/slot-time";
import { LitElement, css, html, unsafeCSS, type PropertyValues } from "lit";
import { property, query, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { SocBar } from "./chart-soc";
import { CHART_COLORS } from "./chart-colors";
import {
  HoverTooltipController,
  hoverTooltipStyles,
  type TooltipCell,
  type TooltipContent,
  type TooltipRow,
} from "../shared/hover-tooltip";
import { getLocalizeFunction, type LocalizeFunction } from "../localize/localize";
import { dispatchWatchedEntities } from "../shared/hass-change";
import { addDays, daysBetween, todayKey } from "../shared/time/day-key";
import "./helman-solar-schedule-band-strip";
import "../shared/schedule/dialogs/scheduling-day-editor-host";
import type {
  OpenScheduleEditorDetail,
  SchedulingDayEditorHost,
} from "../shared/schedule/dialogs/scheduling-day-editor-host";
import "./helman-solar-day-pills";
import type {
  DayPillHoverDetail,
  DayPillOpenDetail,
  DayPillSelectDetail,
} from "./helman-solar-day-pills";
import "./helman-solar-day-ribbon";
import type { RibbonFrameDetail, RibbonReveal, RibbonSpotDetail, RibbonViewDetail } from "./helman-solar-day-ribbon";
import { DayHistoryBlocks } from "./day-history-blocks";
import type { DaySpan } from "./day-ribbon-geometry";
import "./helman-solar-span-pills";
import type {
  SpanPillHoverDetail,
  SpanPillOpenDetail,
  SpanPillSelectDetail,
} from "./helman-solar-span-pills";
import "../shared/forecast-health-banner";
import { buildForecastHealthItems } from "../shared/forecast-health-banner";
import {
  fetchDayAggregates,
  getEffectiveSolarForecastPoints,
  type ForecastPayload,
  type HouseModesPayload,
  type TreePayload,
} from "../helman-api";
import {
  buildHistoryDaysFromAggregates,
  resolveFirstWeekdayIndex,
  type SolarInspectorHistoryDay,
} from "./day-pill-model";
import "./helman-solar-day-chart";
import { chartGridTicks, type DayChartTooltipDetail } from "./helman-solar-day-chart";
import "./helman-solar-house-mode-lane";
import "./helman-solar-price-strip";
import { priceScale, type PriceScale } from "./helman-solar-price-strip";
import "./helman-solar-money-strip";
import { buildMoneyCells, moneyScale, type MoneyCell, type MoneyScale } from "./helman-solar-money-strip";
import "./helman-solar-aggregate-chart";
import type {
  AggregateBucketOpenDetail,
  AggregateBucketSelectDetail,
  AggregateBucketHoverDetail,
  SpanAggregatePayload,
  SpanAggregateRow,
} from "./helman-solar-aggregate-chart";
import { currencyFromPriceUnit } from "./money-model";
import "../helman/tree-item-list";
import "../node-detail/node-detail-dialog";
import type { NodeDetailDialog } from "../node-detail/node-detail-dialog";
import {
  NODE_DETAIL_REQUEST_EVENT,
  type NodeDetailParams,
  type NodeDetailRequestDetail,
  type NodeDetailSection,
  type NodeDetailTarget,
} from "../node-detail/node-detail-types";
import { TreeItem } from "../shared/data/tree-item";
import type { ShowControllableDetailDetail } from "../shared/schedule/components/scheduling-entity-day-band";
import { getSharedHelmanStore } from "../shared/data/store";
import { hydrateDeviceTree } from "../shared/data/tree-item-hydrator";
import { readEnergyReadings, resolveEnergyNodes } from "../node-detail/node-detail-readings";
import { buildNodeDetailContext, buildNodeDetailParams } from "../node-detail/node-detail-params-builder";
import { deviceForControllable } from "../node-detail/node-control-rollup";
import { HistoryEngine } from "../shared/data/history-engine";
import { findTrainingSlot, resolveSelectedTrainingDate, type TrainingExplainability } from "./solar-inspector-model.js";
import { minutesToSlot, snapSlotToGrid } from "./slot-aggregation.js";
import {
  EMPTY_SLOT_SELECTION,
  applySlotSelection,
  reconcileSlotSelection,
  type SlotPickDetail,
  type SlotSelectionMode,
  type SlotSelectionState,
} from "./slot-selection.js";
import { helmanColorVars } from "../color-vars";
import { schedulingSharedStyles } from "../shared/schedule/styles/scheduling-shared-styles";
import { DataChangedController } from "../shared/data/data-changed";
import { startNowClock } from "../shared/now-clock";
import { getSharedScheduleOwner, type SharedScheduleOwner } from "../shared/schedule/schedule-owner";
import type { NormalizedScheduleModel, ScheduleOwnerSnapshot } from "../shared/schedule/schedule-types";
import { EMPTY_NORMALIZED_SCHEDULE } from "../shared/schedule/model/schedule-normalizer";
import { getScheduleDayKey, getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import { resolveLocale } from "../shared/resolve-locale";
import type { ScheduleHoverTooltipContent } from "./helman-solar-schedule-band-strip";
import { EMPTY_SELECTED_MINUTES, seamMinutes, type ScheduleStripGeometry } from "./strip-geometry";
import { memoOne } from "../shared/memo-one";
import {
  EMPTY_DAY_COVERAGE,
  buildDayView,
  buildStacks,
  chartLayout,
  chartPeakW,
  dayCoverage,
  dayHasSeries,
  followWindow,
  isSeriesEnabled,
  isSeriesVisible,
  payloadGranularity,
  selectedMinutes,
  socBars,
  solarWindow,
  stripGeometry,
  sunWindow,
  MINUTES_PER_DAY,
  WHOLE_DAY,
  type ChartLayout,
  type ChartStacks,
  type DayCoverage,
  type DayView,
  type DayWindow,
  type InspectorPayload,
  type SeriesKey,
} from "./inspector-day-model";
import {
  MIN_WINDOW_MINUTES,
  PAN_THRESHOLD_PX,
  clampWindow,
  holdSelectedDay,
  latestWindowEnd,
  majorityDayOffset,
  overhangSide,
  shiftWindow,
  snapWindow,
  windowAround,
  windowDayOffsets,
} from "./pan-window";
import {
  monthBounds,
  parseOrToday as navigationParseOrToday,
  pillWindow as navigationPillWindow,
  spanBounds,
  type InspectorViewMode,
  type NavigationRange,
} from "./inspector-navigation";
import "./helman-inspector-window-control";
import { SLOT_SIZE_OPTIONS, type InspectorWindowAction } from "./helman-inspector-window-control";
import { isNarrowViewport } from "../shared/viewport";
import { formatWh } from "./inspector-format";
import { chartFrameStyles, panelStyles } from "./inspector-styles";
import { ledgerRowStyles } from "../shared/ledger-row";
import type { PanelContext } from "./panels/metrics";
import { renderSelectedSlotDetails } from "./panels/selection";
import { renderTotals } from "./panels/totals";
import { formatSocRange, formatSpanMoney, renderSelectedBucket, renderSpanTotals, spanMoney } from "./panels/span";

/**
 * The slot width to open at when the card configures no explicit default: a
 * phone-width page opens at 60 minutes, anything wider (laptop) at 30. 15 is
 * never auto-chosen — it stays a deliberate pick.
 */
function defaultSlotMinutesForViewport(): number {
  return isNarrowViewport() ? 60 : 30;
}

/**
 * One array for every "no measured days" answer.
 *
 * `historyDays` crosses into `helman-solar-day-pills`, where the model memo is
 * keyed on its identity. A fresh `[]` per assignment would make that memo
 * structurally unable to hit and reproject the whole forecast horizon on every
 * render, so the empty case is a single frozen value instead. Read-only at both
 * consumers (`day-pill-model.ts` iterates it, the pills only read `.length`).
 */
const EMPTY_HISTORY_DAYS: readonly SolarInspectorHistoryDay[] = Object.freeze([]);

/**
 * The empty chart selection, for a pill row whose pills are not the columns.
 *
 * Same reason as `EMPTY_HISTORY_DAYS`: `selectedBuckets` is a property Lit
 * compares by identity, and a fresh `[]` per render would re-render both pill
 * rows on every pointer move over the day chart -- where the answer is always
 * "no buckets", the columns being slots there rather than days.
 */
const EMPTY_BUCKET_KEYS: readonly string[] = Object.freeze([]);

/** The empty SoC model, for a day whose columns have not been derived yet. */
const EMPTY_SOC_BARS: readonly SocBar[] = Object.freeze([]);

const EMPTY_SCHEDULE_SNAPSHOT: ScheduleOwnerSnapshot = {
  schedule: null,
  loading: false,
  refreshing: false,
  writing: false,
  togglingExecution: false,
  error: null,
  updatedAt: null,
  stale: false,
};

/**
 * Floor for the content shell on a cold mount, where there is no stale
 * payload to hold the box open: the day chart's fixed 260px (`.chart-wrap svg`
 * in `helman-solar-day-chart`) plus the strips and totals a day view typically
 * draws below it.
 */
const INSPECTOR_CONTENT_MIN_HEIGHT = 520;

/**
 * The neighbouring day drawn into the part of the window that reaches past
 * midnight, with its own scales -- the selected day's window shifted by a day,
 * and the axes the two days share.
 */
type NeighbourModel = {
  /** Its own bucket width: a day the recorder kept only hourly is never split finer. */
  slotMinutes: number;
  view: DayView;
  stacks: ChartStacks;
  layout: ChartLayout;
  stripGeometry: ScheduleStripGeometry;
  socBars: readonly SocBar[];
};

/** A primary press on the day view, and the drag it became once it travelled. */
type PanPress = {
  pointerId: number;
  touch: boolean;
  startX: number;
  startY: number;
  lastX: number;
  /**
   * Null until the press passes `PAN_THRESHOLD_PX`. The window's centre with
   * the pointer at `anchorX`, in the selected day's frame, and the plot's
   * rendered width; a drag past midnight that hands the selection to the next
   * day re-anchors it there, in that day's frame.
   */
  pan: { anchorCentre: number; anchorX: number; plotPx: number } | null;
};

/** How far navigation reaches: with the house in focus only to `today`, the last day with house figures to judge. */
function navigationRange(range: NavigationRange | null, today: string | null): NavigationRange | null {
  return range === null || today === null || range.maxDate <= today ? range : { ...range, maxDate: today };
}

/** The last day the solar forecast has a point for. */
function forecastEnd(forecast: ForecastPayload | null, timeZone: string): string | null {
  const points = getEffectiveSolarForecastPoints(forecast?.solar);
  return points.length === 0 ? null : getScheduleDayKey(points[points.length - 1].timestamp, timeZone);
}

/** One scale for two days' price rails: the further reach either way of zero. */
function sharedPriceScale(
  importColumns: DayView["importPriceColumns"],
  exportColumns: DayView["exportPriceColumns"],
  neighbourImport: DayView["importPriceColumns"],
  neighbourExport: DayView["exportPriceColumns"],
): PriceScale {
  const own = priceScale(importColumns, exportColumns);
  const neighbour = priceScale(neighbourImport, neighbourExport);
  return {
    maxPositive: Math.max(own.maxPositive, neighbour.maxPositive),
    maxNegative: Math.max(own.maxNegative, neighbour.maxNegative),
  };
}

/** One scale for two days' money, each read over the part of it on screen. */
function sharedMoneyScale(
  cells: readonly MoneyCell[],
  start: number,
  end: number,
  neighbourCells: readonly MoneyCell[],
  neighbourStart: number,
  neighbourEnd: number,
): MoneyScale {
  const own = moneyScale(cells, { start, end });
  const neighbour = moneyScale(neighbourCells, { start: neighbourStart, end: neighbourEnd });
  return { maxUp: Math.max(own.maxUp, neighbour.maxUp), maxDown: Math.max(own.maxDown, neighbour.maxDown) };
}

/**
 * The window following the clock, from the hour `hourMinutes` begins, held
 * inside the days navigation can reach: with no tomorrow to show, it stops at
 * today's 24:00.
 */
function reachableFollowWindow(
  hourMinutes: number,
  windowMinutes: number,
  today: string,
  range: NavigationRange | null,
): DayWindow {
  return clampWindow(followWindow(hourMinutes, windowMinutes), today, range);
}

export class HelmanSolarInspector extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  /** Solar power (W) at or above which a slot counts as carrying sun energy. */
  @property({ attribute: false }) daylightThresholdW = 100;
  /**
   * The window the day view opens at when it is not to follow the clock:
   * today's sun hours, or the whole of today. Read once, as the view opens.
   */
  @property({ attribute: false }) openingWindow?: "sun" | "day";
  /**
   * Slot width the chart opens at, in minutes; the window control overrides it.
   * When unset the width is chosen from the page width — a phone opens coarser
   * (60) than a laptop (30) — so this is only for pinning an explicit default.
   */
  @property({ attribute: false }) slotMinutesDefault?: number;
  /**
   * Whether the forecast corrections start shown: the dashed line before each
   * correction on the chart, the correction-impact strip below it, and with them
   * the fitted per-slot factor (the actual-over-forecast bias ratio) and the
   * training-contribution table in the slot detail. The forecast corrections and the
   * strip's own switch still hide them again at runtime, so this only seeds the
   * opening state.
   */
  @property({ attribute: false }) biasRatioDefault = false;
  /** Whether the forecast corrections are dropped entirely. */
  @property({ attribute: false }) hideCorrections = false;
  /**
   * Whether a column short of readings is drawn dimmed. Unlike the properties
   * above this is not an opening state the card can move away from — there is
   * no runtime control for it — so it stays true unless a config turns it off.
   *
   * It governs the dimming alone. The daily total of an incomplete series keeps
   * its marker and the slot panel keeps its note either way: those qualify a
   * number rather than colour the chart, and a total quietly reading low is
   * worth knowing however the columns are drawn.
   */
  @property({ attribute: false }) dimIncompleteSlots = true;
  /**
   * The day-chart series this card is allowed to draw, or undefined for all of
   * them. Unlike `biasRatioDefault` this is not an opening state: a series left
   * out is not drawn, gets no legend tile and no metric row, and there is no
   * runtime control that brings it back.
   */
  @property({ attribute: false }) chartSeries?: readonly SeriesKey[];
  /** Whether the scheduled-actions row is dropped entirely. */
  @property({ attribute: false }) hideScheduleStrip = false;
  /** Whether the import/export price rails are dropped entirely. */
  @property({ attribute: false }) hidePriceStrip = false;
  /** Whether the money rails and the money rows are dropped entirely. */
  @property({ attribute: false }) hideMoneyStrip = false;
  /** Whether the month and year views are dropped entirely. */
  @property({ attribute: false }) hideAggregateViews = false;
  /**
   * Whether the card judges the house forecast: house days (actual vs
   * predicted), ending with today, and the forecast-error tiles in the totals
   * and slot detail.
   */
  @property({ attribute: false }) houseFocus = false;
  /** The card's `phone_day_width`: how wide the ribbon's days are on a phone. */
  @property({ attribute: false }) phoneDayWidth?: number;

  @state() private _selectedDate = "";
  /**
   * The clock behind the "now" line on every chart. Coarse on purpose: it is
   * advanced by a timer owned by `connectedCallback`, and each move of it
   * redraws the whole stack -- which is why `_tickNow` only moves it when
   * something on screen is reading it.
   */
  @state() private _nowMs = Date.now();
  /** The one day editor this card opens, however it was asked for. */
  @query("scheduling-day-editor-host")
  private _editorHostElement?: SchedulingDayEditorHost;
  @state() private _editorHost: SchedulingDayEditorHost | null = null;
  /**
   * The node detail dialog open over the card (e.g. from the composition panel
   * or a lane icon in the schedule strip).
   */
  @state() private _nodeDetail: NodeDetailParams | null = null;
  /** Counts detail opens, so a slower earlier one never overrides a later one. */
  private _nodeDetailRequest = 0;
  /**
   * The day payloads at hand: the selected day and, once the window has reached
   * into them, its two neighbours -- never more. A drag that hands the
   * majority to a neighbour finds it here, so the day changes under it with no
   * load and no spinner.
   */
  @state() private _dayPayloads: ReadonlyMap<string, InspectorPayload> = new Map();
  /**
   * Which of them the day view draws: the selected day once it has loaded, and
   * until then the day it replaces -- kept up, dimmed, while the next one loads.
   */
  @state() private _payloadDate = "";
  /** Neighbour reads in flight by day, so a drag asks for each once. One no longer listed here wins nothing. */
  private readonly _neighbourRequests = new Map<string, symbol>();
  /** Neighbour reads that failed, not asked again until the reader moves the window or refreshes. */
  private readonly _neighbourFailures = new Set<string>();
  /**
   * The pinned window, relative to the selected day's midnight; it may reach
   * below 0 or past 1440. Null while the window is derived instead: following
   * the clock, or the selected day's sun hours -- see `_drawnWindow`.
   */
  @state() private _window: DayWindow | null = null;
  /**
   * The time last pressed on the ribbon, for as long as the window stands where
   * that press put it: a slot width that changes meanwhile, as the day loads,
   * snaps the window from there rather than a second time from its start.
   */
  private _spotMinutes: number | null = null;
  /** The last length set in numbers: a following window's, and a pinned one's. */
  @state() private _windowMinutes = MINUTES_PER_DAY / 2;
  /** Whether the window is the selected day's sun hours, whichever day that is. */
  @state() private _sunFit = false;
  /** Whether the window follows the clock. The day view then has today selected. */
  @state() private _follow = true;
  /**
   * Whether choosing today follows the clock again: true until the reader
   * places the window themselves, and again once they go back to now.
   */
  private _resumeFollow = true;
  /** The window on screen, and whether the selected day has sun hours to fit: derived with the day model. */
  private _shownWindow: DayWindow | null = null;
  private _sunAvailable = true;
  /**
   * The day a released drag left most of the window on, while it is still
   * loading: it is selected once it lands, unless the reader does something else first.
   */
  private _awaitedDay: string | null = null;
  /** A drag is moving the window: the cursor grips, and hover stands down. */
  @state() private _panning = false;
  private _press: PanPress | null = null;
  private _panFrame = 0;
  /** The click that ends a drag is not a slot press. */
  private _suppressClick = false;

  /** The day payload the day view draws: see `_payloadDate`. */
  private get _payload(): InspectorPayload | null {
    return this._dayPayloads.get(this._payloadDate) ?? null;
  }

  /** Replace the drawn day's payload in place -- the hook specs edit it through. */
  private set _payload(payload: InspectorPayload) {
    this._dayPayloads = new Map(this._dayPayloads).set(this._payloadDate, payload);
  }
  /** Each composition group's latest node supplies its expanded state on the next render. */
  private readonly _breakdownGroups = new Map<string, TreeItem>();
  /**
   * How far navigation may travel, as each view's own payload last stated it.
   *
   * The two now agree: the day view used to stop shallower, because its actuals
   * could only come from raw states and the recorder purges those, but a day
   * past the purge horizon is drawn back from the same long-term statistics the
   * aggregate views read — coarser, never absent. Still one field per view
   * rather than one shared field, because each is assigned by its own load and a
   * shared one would go stale in whichever direction loaded last: arriving from
   * a month onto an already-loaded day skips the day's fetch entirely.
   *
   * Kept apart from the payload so the days stay put while the next day
   * loads — the payload is cleared for the duration, and a header that emptied
   * on every click would reflow the whole card under the pointer.
   *
   * Only the bounds. The day payload's `canGoPrevious`/`isToday` and friends
   * describe one particular day and are read from that payload where they are
   * needed.
   */
  @state() private _payloadRange: NavigationRange | null = null;
  @state() private _spanRange: NavigationRange | null = null;
  private readonly _navigationRangeOf = memoOne(navigationRange);

  /** The days the day view may reach: the one range its window, calendar and ribbon are held to. */
  private get _dayRange(): NavigationRange | null {
    return this._navigationRangeOf(this._payloadRange, this.houseFocus ? this._todayIso() : null);
  }

  /** The measured days behind the ribbon, read as the reader comes to them. */
  private readonly _dayHistory = new DayHistoryBlocks(
    (start, end) => fetchDayAggregates(this.hass!, {
      start_date: start,
      end_date: end,
      // The house's cells draw no preview, and only they draw a house forecast.
      ...(this.houseFocus ? { house_forecast: true } : { source_hourly: true }),
    }),
    () => this.requestUpdate(),
  );
  private _dayHistoryConnection: unknown = null;
  /** The connection listened to for coming back; it stays the same object when it does. */
  private _reconnects: HomeAssistant["connection"] | undefined;
  /** The days the reader last settled on while scrolling the ribbon. */
  private _ribbonView: DaySpan | null = null;
  /** The last action that is to bring the window into the ribbon's view. */
  @state() private _ribbonReveal: RibbonReveal = { frameOnly: false };
  /** The frame being dragged on the ribbon, and the window it set off from. */
  private _frameDrag: {
    detail: RibbonFrameDetail;
    from: { date: string; follow: boolean; resumeFollow: boolean; sunFit: boolean; minutes: number; window: DayWindow | null };
  } | null = null;
  private readonly _forecastEndOf = memoOne(forecastEnd);
  /** Whole-day measurements for the past days the calendar is showing. */
  @state() private _historyDays: readonly SolarInspectorHistoryDay[] = EMPTY_HISTORY_DAYS;
  /**
   * The `start..end` those measurements were decided for.
   *
   * Every decided window stamps it, including a forward one that has no
   * measurements — re-entering the same window is then a genuine no-op. Only
   * "no connection yet" leaves it null, because that has decided nothing and
   * the fetch must still happen when `hass` arrives.
   */
  private readonly _historyRequest = new LatestRequest<string>();
  /**
   * Today, and the window the calendar is showing, derived once per update
   * cycle in `willUpdate`. `render()` reads them; it never computes them, and
   * never assigns to state.
   */
  private _todayKey = "";
  private _pillWindowStart = "";
  private _pillWindowEnd = "";
  /**
   * The span request in flight, keyed by what it asks for.
   *
   * Same discipline as `_loadDayAggregates`: a response that no longer matches
   * the key wins nothing, so a fast click through three months cannot let the
   * first answer land last.
   */
  private readonly _spanRequest = new LatestRequest<string>();
  @state() private _loading = false;
  @state() private _error = "";
  /**
   * The forecast the days ahead are drawn from, and the health banner's
   * only view of how fresh it is. Read here, once the schedule has slots to
   * draw it against, rather than by the ribbon or the calendar -- so it is
   * current whichever view is on screen, the ones that draw no days included.
   */
  @state() private _forecast: ForecastPayload | null = null;
  /**
   * The one slot selection every surface shares: the charts highlight each selected
   * slot, and the schedule-actions strip both renders it and bulk-edits it.
   */
  @state() private _slotSelection: SlotSelectionState = EMPTY_SLOT_SELECTION;
  @state() private _selectedTrainingDate: string | null = null;
  /**
   * The trained model's explainability: the same for every day, so read once
   * per `trainedAt` rather than with each day -- see `_loadTrainingExplainability`.
   */
  @state() private _trainingExplainability: TrainingExplainability | null = null;
  /** The `trainedAt` `_trainingExplainability` belongs to, or is being read for. */
  private _explainabilityTrainedAt: string | null = null;
  @state() private _trainingTableCollapsed = true;
  /** Whether the forecast corrections are shown; see `biasRatioDefault`. */
  @state() private _correctionsShown = false;
  @state() private _slotMinutes = 30;
  /**
   * Which view is up: the day view, or one of the two aggregate ones. Its own
   * state rather than a wider `_slotMinutes`, which means minutes everywhere
   * and which a month has no fixed count of.
   */
  @state() private _viewMode: InspectorViewMode = "day";
  /**
   * Whether the picker is showing everything it has.
   *
   * One flag for all three views, because it means the same thing in each --
   * *show more of the picker* -- even though what "more" is differs. In the day
   * view the span rows are the extra, and the day row widens from a rolling
   * week to the whole selected month; in the aggregate views the span rows are
   * always up and the day row itself is the extra. Two flags would let those
   * disagree, and there is nothing for them to disagree about: the reader
   * either wants the whole picker or does not.
   */
  @state() private _navExpanded = false;
  @state() private _browsedMonth = "";
  @state() private _calendarAnchor = "";
  @state() private _calendarReveal = 0;
  private _calendarSelection = "";
  private _calendarWasOpen = false;
  /** The span the aggregate views draw, or null before the first load. */
  @state() private _span: SpanAggregatePayload | null = null;
  @state() private _spanLoading = false;
  @state() private _spanError = "";
  /**
   * The buckets picked in the aggregate views, as one selection.
   *
   * The same {@link SlotSelectionState} the day view keeps over its slots, over
   * bucket keys instead: `slot-selection.ts` only ever compares and orders
   * strings against an ordered universe, and a span's buckets are exactly that.
   * So a column at D or M selects with the modifiers a column at 15/30/60 does,
   * and there is one implementation of what a click means rather than two.
   */
  @state() private _bucketSelection: SlotSelectionState = EMPTY_SLOT_SELECTION;
  /**
   * The day under the pointer, wherever the pointer is.
   *
   * The card owns it rather than either element, because two elements are
   * drawing the same day: at D the chart's columns *are* the calendar's days,
   * and a highlight that each worked out for itself would be two answers to one
   * question -- pointing at a column could not light its pill, and the two
   * could disagree about which day is hot. So both report into this and both
   * are handed it back.
   *
   * A bucket key, whatever a bucket is in the view on screen: a day at D, a
   * month at M. The chart always wants it raw; each nav row is handed it only
   * where that row's pills are the same shape -- see `_correlatedRow`.
   */
  @state() private _hoveredBucketKey: string | null = null;
  @state() private _chartWidth = 720;
  @state() private _hiddenSeries: ReadonlySet<SeriesKey> = new Set();
  @state() private _hoveredMinutes: number | null = null;
  /**
   * The floating popup that follows the cursor over a chart or strip, and the
   * frame the hovered minute lands in with it. Shown only once the pointer sits
   * over a bar/band's own rendered area, not just its slot's x-range, so a hover
   * over empty space above a short column shows nothing.
   */
  private readonly _tooltip = new HoverTooltipController(this);
  /**
   * The card's one subscription to the shared schedule owner: the execution
   * switch in the scheduled-actions header reads the snapshot, the days ahead
   * the schedule normalized on the owner's clock, and a new schedule is what
   * re-reads the forecast. The band strip draws its day off the editor host.
   *
   * Not reactive: only the execution switch renders it, so an owner refresh
   * asks for an update only when what that switch shows moved -- see
   * `_applyScheduleSnapshot`.
   */
  private _scheduleSnapshot: ScheduleOwnerSnapshot = EMPTY_SCHEDULE_SNAPSHOT;
  @state() private _normalizedSchedule: NormalizedScheduleModel = EMPTY_NORMALIZED_SCHEDULE;
  /** The zone and locale `_normalizedSchedule` was built in: a change of either rebuilds it. */
  private _normalizedFor = "";
  /** Bumped per forecast load: only the latest one may write `_forecast`. */
  private _forecastRequest = 0;
  /** The day view the open popup describes: a new one hides it. */
  private _tooltipView: DayView | null = null;

  /** Whether the opening slot width has been seeded from config or page width. */
  private _slotMinutesInitialized = false;
  private _fallbackLocalize: LocalizeFunction = (key: string) => key;
  /**
   * The day view's derived model.
   *
   * Everything below the payload -- the re-bucketed view, the coverage marks,
   * the two stacks, the axis, the SoC columns, the strips' geometry and the
   * selection the strips band -- used to be built inside `render()`, so a
   * pointer report over the chart rebuilt the whole day at the rate a mouse
   * moves. It is built in `willUpdate` instead, each step a pure function of
   * `inspector-day-model.ts` remembered on exactly the arguments it reads: a
   * resize does not re-bucket the day, a legend toggle does not re-derive an
   * axis it cannot move, and a hover rebuilds nothing at all.
   *
   * Every argument is itself identity-stable -- see `../README.md`, "Card
   * rendering discipline".
   */
  private _view: DayView | null = null;
  private _stacks: ChartStacks | null = null;
  private _layout: ChartLayout | null = null;
  /** The x scale the three strips share, one object per layout. */
  private _stripGeometry: ScheduleStripGeometry | null = null;
  private _socBarsModel: readonly SocBar[] = EMPTY_SOC_BARS;
  private _selectedMinutesModel: readonly number[] = EMPTY_SELECTED_MINUTES;
  private readonly _viewOf = memoOne(buildDayView);
  private readonly _coverageOf = memoOne(dayCoverage);
  private readonly _stacksOf = memoOne(buildStacks);
  private readonly _layoutOf = memoOne(chartLayout);
  private readonly _followWindowOf = memoOne(reachableFollowWindow);
  private readonly _sunWindowOf = memoOne(sunWindow);
  private readonly _solarWindowOf = memoOne(solarWindow);
  private readonly _stripGeometryOf = memoOne(stripGeometry);
  private readonly _socBarsOf = memoOne(socBars);
  private readonly _selectedMinutesOf = memoOne(selectedMinutes);
  /**
   * The neighbouring day's model, while the window overhangs it, and the
   * scales the two days share. Its own memo set, so deriving the neighbour
   * never invalidates the selected day's -- a frame of a drag rebuilds the
   * layouts and nothing else.
   */
  private _neighbour: NeighbourModel | null = null;
  private _sharedPriceScale: PriceScale | null = null;
  private _sharedMoneyScale: MoneyScale | null = null;
  private readonly _neighbourViewOf = memoOne(buildDayView);
  private readonly _neighbourStacksOf = memoOne(buildStacks);
  private readonly _neighbourLayoutOf = memoOne(chartLayout);
  private readonly _neighbourStripGeometryOf = memoOne(stripGeometry);
  private readonly _neighbourSocBarsOf = memoOne(socBars);
  private readonly _peakOf = memoOne(chartPeakW);
  private readonly _neighbourPeakOf = memoOne(chartPeakW);
  private readonly _shiftedWindowOf = memoOne(shiftWindow);
  private readonly _priceScaleOf = memoOne(sharedPriceScale);
  private readonly _moneyCellsOf = memoOne(buildMoneyCells);
  private readonly _neighbourMoneyCellsOf = memoOne(buildMoneyCells);
  private readonly _moneyScaleOf = memoOne(sharedMoneyScale);
  /**
   * The day's coverage, as `dayCoverage` last returned it: the wider-bucket
   * starts the current view drew over a hole, per short series, with the
   * native width those counts were taken at, and the totals series short
   * anywhere in the day. The chart's scrim, the selected-slot panel's caveat
   * and the totals' marks read off this one computation rather than several
   * that could drift apart.
   */
  private _coverage: DayCoverage = EMPTY_DAY_COVERAGE;
  private readonly _dayRequest = new LatestRequest<string>();
  private _loadedConnection: unknown = null;
  /** The house modes and their periods, for the lane above the chart; see `_loadHouseModes`. */
  @state() private _houseModes: HouseModesPayload | null = null;
  /** The connection the house modes were last asked for on. */
  private _houseModesConnection: unknown = null;
  private _houseModesRequest = 0;
  private _stopNowClock?: () => void;
  /**
   * The day view's payload no longer matches the backend.
   *
   * Set when a change is announced while an aggregate view is up: the day is
   * not on screen, so re-reading it then would be a full day's series fetched
   * for nobody. Returning to the day view is what spends the request.
   */
  private _dayStale = false;
  private _chartResizeObserver: ResizeObserver | null = null;
  private _observedChartWrap: HTMLElement | null = null;
  private _scheduleOwner?: SharedScheduleOwner;
  private _unsubscribeScheduleOwner?: () => void;

  static styles = [helmanColorVars, schedulingSharedStyles, hoverTooltipStyles, chartFrameStyles, ledgerRowStyles, panelStyles, css`
    :host {
      display: block;
      width: 100%;
    }

    .body {
      display: grid;
      /* An auto track grows to its widest child, so one row that cannot get
         narrower — the day ribbon, on a phone — would widen the column and take
         every chart below it past the card's edge. Capping the track at the
         card's own width makes each row fit or scroll inside itself. */
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
      min-width: 0;
      width: 100%;
    }

    /* What the header is laid out by is the card's own width. Above the rows
       under it, some of which layer their own content, for the picker. */
    .nav-frame {
      container-type: inline-size;
      position: relative;
      z-index: 5;
    }

    /* A short card would cut the open picker off at its lower edge. */
    .body:has(helman-inspector-window-control[open]) {
      min-height: 520px;
    }

    .nav {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 12px 16px;
      align-items: start;
    }

    /* On a narrow card the control stands in the row above the days. On a wide
       one the days take the free width and it has a column of its own. */
    .nav > helman-inspector-window-control {
      order: -1;
    }

    @container (min-width: 600px) {
      .nav {
        grid-template-columns: minmax(0, 1fr) 164px;
      }

      .nav > helman-inspector-window-control {
        order: 0;
      }
    }

    .day-nav {
      display: flex;
      /* Stacked, because the picker can now show both rows at once: years and
         months over the days they hold, which is the order they are read in.
         Collapsed there is only ever one child and the direction is moot. */
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
      min-width: 0;
    }

    /* Beside the window control and part of it: icons with no frame of their own. */
    .icon-button {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 36px;
      height: 36px;
      padding: 0;
      border: none;
      background: none;
      color: var(--secondary-text-color);
      cursor: pointer;
    }

    .icon-button:hover {
      color: var(--primary-text-color);
    }

    .icon-button.active {
      color: var(--primary-color, #2563eb);
    }

    .icon-button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .icon-button ha-icon {
      --mdc-icon-size: 20px;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .note {
      padding: 12px;
      border-radius: 6px;
      border: 1px solid var(--divider-color);
      color: var(--secondary-text-color);
      background: var(--secondary-background-color);
      line-height: 1.35;
    }

    /* Holds the card's height across a navigation: the shell keeps rendering
       whatever content it had -- dimmed and inert -- instead of collapsing to
       the loading note, and only supplies its own height (INSPECTOR_CONTENT_
       MIN_HEIGHT, sized off the day chart's svg height) on a cold mount that
       has nothing stale to hold open. */
    .content-shell {
      position: relative;
    }

    /* Only when there is nothing at all to hold the box open -- see the
       "empty" comment above _renderBody -- not on every loading or errored
       render: a stale render that happens to be shorter than the floor is
       already anchoring the height on its own, and forcing it up as well
       would reintroduce the jump this shell exists to remove. */
    .content-shell.is-empty {
      min-height: ${unsafeCSS(INSPECTOR_CONTENT_MIN_HEIGHT)}px;
    }

    /* :not(.loading-overlay) rather than dimming the shell itself, so the
       overlay's own chip stays fully readable over the dimmed content. No
       transition on the dimming: the overlay above already fades in, and an
       animated opacity would make the dim state something a test -- or a
       reader -- can catch mid-way rather than simply on or off. */
    .content-shell.is-loading > *:not(.loading-overlay) {
      opacity: 0.45;
      pointer-events: none;
    }

    /* A scrim rather than an opaque panel: what is underneath is the previous
       day, and keeping it legible through the veil is the whole point of not
       blanking the card. color-mix against the card's own background keeps it
       correct in both light and dark themes without a second variable. */
    .loading-overlay {
      position: absolute;
      inset: 0;
      display: flex;
      /* Near the top of the chart rather than the middle of the shell: the
         shell is as tall as the whole day view, so a vertically centred chip
         lands somewhere around the price rail -- far from where the reader is
         looking and moving with whatever strips happen to be expanded. */
      align-items: flex-start;
      justify-content: center;
      padding-top: 20px;
      box-sizing: border-box;
      pointer-events: none;
      border-radius: 6px;
      background: color-mix(in srgb, var(--card-background-color, #fff) 55%, transparent);
      backdrop-filter: blur(2px);
      animation: helman-inspector-fade-in 160ms ease-out;
    }

    /* The message is a floating chip, sized to its text, rather than a box
       stretched over the whole shell -- a full-bleed panel reads as an error
       state, and hides the content it is supposed to be veiling. */
    .loading-chip {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 16px;
      border-radius: 999px;
      color: var(--primary-text-color);
      font-size: 0.9rem;
      background: var(--card-background-color);
      border: 1px solid var(--divider-color);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    }

    .loading-chip::before {
      content: "";
      width: 14px;
      height: 14px;
      border-radius: 50%;
      border: 2px solid var(--divider-color);
      border-top-color: var(--primary-color, #2563eb);
      animation: helman-inspector-spin 700ms linear infinite;
    }

    @keyframes helman-inspector-spin {
      to {
        transform: rotate(360deg);
      }
    }

    @keyframes helman-inspector-fade-in {
      from {
        opacity: 0;
      }
    }

    /* The spinner is decoration; the chip still says what is happening. */
    @media (prefers-reduced-motion: reduce) {
      .loading-chip::before,
      .loading-overlay {
        animation: none;
      }
    }

    /* The chart and the strips under it, as one surface a drag moves through
       time. Vertical page scrolling stays the browser's; only a sideways drag
       is the card's. The plots read the cursor through the custom property,
       so the grip shows over them as well as between them. */
    .pan-surface {
      --helman-plot-cursor: grab;
      touch-action: pan-y;
      user-select: none;
      -webkit-user-select: none;
    }

    .pan-surface.panning {
      --helman-plot-cursor: grabbing;
      cursor: grabbing;
    }

    /* The neighbouring day's instance lies over the selected day's own, in the
       same box: it draws only where the window ran past midnight. */
    .pan-stack {
      position: relative;
    }

    .pan-overlay {
      position: absolute;
      inset: 0;
      overflow: hidden;
    }

    .strip-section {
      display: grid;
      gap: 2px;
      width: 100%;
    }

    .strip-header-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 4px 12px;
      position: relative;
      overflow: hidden;
    }

    .schedule-header-hour {
      position: absolute;
      top: 50%;
      z-index: 0;
      color: var(--secondary-text-color);
      font-size: 11px;
      line-height: 1;
      pointer-events: none;
      transform: translate(-50%, -50%);
    }

    .schedule-header-title,
    .execution-toggle {
      position: relative;
      z-index: 1;
    }

    .execution-toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--secondary-text-color);
      font-size: 0.85em;
      white-space: nowrap;
      cursor: pointer;
    }
  `];

  constructor() {
    super();
    new DataChangedController(this, () => this.hass, {}, () => this._refreshActiveView(true));
  }

  connectedCallback() {
    super.connectedCallback();
    this.addEventListener(NODE_DETAIL_REQUEST_EVENT, this._handleNodeDetailRequest);
    // The wall clock owns a timer, because `hass` churn is not a clock. The card
    // above filters `hass` down to the entities this subtree actually reads, so
    // advancing "now" from the setter would freeze the now-marker on every chart
    // and stop the card ever rolling over to the next day (`_todayIso()` is read
    // at render time, and with no render there is no rollover). Coarse on
    // purpose, and the same resolution the schedule band uses, so the two lines
    // never disagree about where "now" is -- and stopped while the page is
    // hidden, which is `now-clock`'s half of the arrangement. `_tickNow` owns
    // the other half: which ticks are worth a render.
    this._stopNowClock = startNowClock(this._tickNow);
    // HA reinserts a card on a view switch with no fresh `hass` to resubscribe
    // on, and the days and the banner read the schedule behind this one.
    if (this.hass) this._syncScheduleOwner();
    this._listenForReconnects(this.hass?.connection);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._listenForReconnects(undefined);
    this._ribbonView = null;
    this.removeEventListener(NODE_DETAIL_REQUEST_EVENT, this._handleNodeDetailRequest);
    this._stopNowClock?.();
    this._stopNowClock = undefined;
    this._endPress();
    this._frameDrag = null;
    this._disconnectChartResizeObserver();
    this._unsubscribeScheduleOwner?.();
    this._unsubscribeScheduleOwner = undefined;
    this._scheduleOwner = undefined;
  }

  /**
   * The clock moved. Whether that is a change *this card* has to draw is a
   * second question, and it is asked here.
   *
   * `_nowMs` is reactive, so writing it re-renders the whole stack -- every
   * chart, both strips and the schedule band. Two things on screen read it: the
   * "now" line, which only today's day view draws, and the day rollover, which
   * moves the calendar's window, the navigation bounds and which day counts as today
   * wherever the card happens to be. Today counts as on screen when the window
   * shows it in the overhang beside the selected day, too. A past day and the
   * aggregate views mark no moment at all, so between two midnights the clock
   * reaches nothing there and the tick is dropped.
   */
  private _tickNow = (): void => {
    const today = this._todayIso();
    if (today !== this._todayKey || this._todayInDayView(today)) {
      this._nowMs = Date.now();
    }
  };

  /** Whether the day view shows `today`, selected or in the window's overhang. */
  private _todayInDayView(today: string): boolean {
    if (this._viewMode !== "day") return false;
    if (this._selectedDate === today) return true;
    return this._window !== null && addDays(this._selectedDate, overhangSide(this._window)) === today;
  }

  /**
   * The window the day view draws `payload` in: following the clock, else
   * where it is pinned, else the sun hours of that day -- null while there is no
   * day to read them from.
   */
  private _drawnWindow(payload: InspectorPayload | null): DayWindow | null {
    if (this._follow) return this._followingWindow(this._windowMinutes);
    if (this._window !== null || payload === null) return this._window;
    return this._sunWindowOf(...this._sunArguments(payload));
  }

  /** Where a window this long stands while it follows the clock. */
  private _followingWindow(windowMinutes: number): DayWindow {
    // Keyed on the hour, the window's own step, so the ticks in between hand
    // the layouts the same window and rebuild nothing.
    const hour = getScheduleLocalTimeParts(this._nowMs, this._haTimeZone() ?? "UTC")?.hour ?? 0;
    return this._followWindowOf(hour * 60, windowMinutes, this._todayKey, this._dayRange);
  }

  /** Sun hours are measured on the re-bucketed view, the one the chart draws. */
  private _sunArguments(payload: InspectorPayload): Parameters<typeof solarWindow> {
    return [
      this._viewOf(payload, this._slotMinutes), this.daylightThresholdW, this._hiddenSeries, this.chartSeries,
      this._correctionsShown,
    ];
  }

  /** Whether there are sun hours to fit: read off the selected day, and until it is here off the series shown. */
  private _hasSunHours(payload: InspectorPayload | null): boolean {
    if (payload !== null && payload.date === this._selectedDate) {
      return this._solarWindowOf(...this._sunArguments(payload)) !== null;
    }
    return this._correctionsShown || this._isSeriesVisible("corrected") || this._isSeriesVisible("actual");
  }

  /**
   * Derive the calendar's window once per cycle, before anything renders.
   *
   * The window is a render *input* — the pills are handed it — so it cannot be
   * computed in `updated()` without either showing a one-frame-stale grid or
   * spending a second update cycle to correct it. And it is a function of the
   * selection, the loaded range and the wall clock at once, so driving it from
   * the mutation sites would mean keeping six triggers in step with one derived
   * value. Here Lit folds anything written into the current cycle, so the only
   * extra update left is the one `_loadDayAggregates` asks for when data
   * actually lands.
   */
  protected willUpdate(_changed: PropertyValues<this>) {
    if (!this.hasUpdated && this.openingWindow !== undefined) {
      this._follow = this._resumeFollow = false;
      if (this.openingWindow === "sun") this._sunFit = true;
      else this._setLength(MINUTES_PER_DAY, WHOLE_DAY);
    }
    const previousToday = this._todayKey;
    this._todayKey = this._todayIso();
    // A view following the clock follows it into the new day. A pinned window
    // stays on the day it was left on.
    // Here rather than in the clock tick: whichever update first sees the new
    // day -- a hass update often beats the tick -- moves `_todayKey`, so this
    // is the one place the old day is still known.
    if (previousToday !== "" && previousToday !== this._todayKey && this._viewMode === "day"
      && this._follow && this._selectedDate === previousToday) {
      this._nowMs = Date.now();
      this._calendarSelection = this._todayKey;
      this._selectedDate = this._todayKey;
      void this._load();
      // The day that just ended was read before its last hour was measured, and
      // the window still shows that hour.
      void this._ensureNeighbourLoaded(previousToday, true);
    }
    if (previousToday !== "" && previousToday !== this._todayKey) this._dayHistory.refresh(previousToday);
    // Hidden while the reader is in one, the aggregate view would be one no
    // control names.
    if (_changed.has("hideAggregateViews") && this.hideAggregateViews && this._viewMode !== "day") {
      this._openDayView();
    }
    const open = this._viewMode === "day" && this._navExpanded;
    if (open && (!this._calendarWasOpen || this._calendarSelection !== this._selectedDate)) {
      this._slideDayCalendar(this._selectedDate || this._todayKey);
    }
    this._calendarWasOpen = open;
    this._calendarSelection = this._selectedDate;
    // Only for a calendar that is going to be drawn: what it costs is the
    // aggregates read behind it.
    if (this._calendarVisible()) {
      const pillWindow = navigationPillWindow({
        today: this._todayKey,
        selectedDate: this._selectedDate,
        mode: this._viewMode,
        calendarAnchor: this._calendarAnchor,
        focusBucket: this._focusBucket(),
        dayRange: this._dayRange,
        firstWeekday: resolveFirstWeekdayIndex(this.hass?.locale),
      });
      this._pillWindowStart = pillWindow.start;
      this._pillWindowEnd = pillWindow.end;
      void this._loadDayAggregates(pillWindow.start, pillWindow.end);
    }
    this._rebuildDayModelIfNeeded();
    if (this.hass?.connection !== this._dayHistoryConnection || (this.hasUpdated && _changed.has("houseFocus"))) {
      this._dayHistoryConnection = this.hass?.connection;
      this._listenForReconnects(this.hass?.connection);
      this._dayHistory.clear();
    }
    if (this._ribbonVisible()) this._loadRibbonDays();
    else this._ribbonView = null;
    if (this._view !== this._tooltipView) {
      this._tooltipView = this._view;
      if (this._tooltip.content !== null) this._tooltip.hide();
    }
    if (this._scheduleOwner && this._normalizedFor !== this._normalizationKey()) {
      this._renormalizeSchedule();
    }
  }

  /**
   * Which days the calendar may offer, and why the answer differs by view.
   *
   * In the day view a press opens the day, so the bound is what the day view
   * can draw: the recorder's floor and the forecast's horizon.
   *
   * At D a press picks a column, so the bound is which columns exist. That is
   * not the same question -- the backend clamps a span's end to today, so the
   * back half of the current month has no bucket at all, and a pill pressed
   * there would light amber while the panel it claims to select vanished.
   *
   * Empty on either side means no bound, which is what an unloaded span says.
   */
  private _pillReach(): { from: string; to: string } {
    if (this._viewMode === "day") {
      return { from: this._dayRange?.minDate ?? "", to: this._dayRange?.maxDate ?? "" };
    }
    const rows = this._span?.days ?? [];
    if (rows.length === 0) {
      return { from: "", to: "" };
    }
    return { from: rows[0].date, to: rows[rows.length - 1].date };
  }

  /**
   * Whether the calendar of days is on screen.
   *
   * Never at M: the chart there is drawing a whole year a month at a time, so
   * there is no one month a calendar would be about, and it would be offering
   * days at a granularity that has no day in it.
   */
  private _calendarVisible(): boolean {
    return this._navExpanded && this._viewMode !== "year";
  }

  /** The closed day view browses its days on the ribbon. */
  private _ribbonVisible(): boolean {
    return this._viewMode === "day" && !this._navExpanded;
  }

  /**
   * Ask for the measured days the ribbon is short of: today, whatever went
   * stale, the days the window reaches, and the ones the reader has settled on.
   * The view alone never starts a read of a day it shows a sliver of.
   */
  private _loadRibbonDays(): void {
    if (!this.hass) return;
    const today = this._todayKey;
    const floor = this._dayRange?.minDate ?? today;
    this._dayHistory.ensureDay(today);
    this._dayHistory.ensureRefreshed();
    const shown = this._shownWindow;
    const reached = shown === null ? [] : windowDayOffsets(shown).map((offset) => addDays(this._selectedDate || today, offset));
    for (const { first, last } of [
      ...(reached.length === 0 ? [] : [{ first: reached[0], last: reached[reached.length - 1] }]),
      ...(this._ribbonView === null ? [] : [this._ribbonView]),
    ]) {
      this._dayHistory.ensureSpan(first < floor ? floor : first, last > today ? today : last, floor);
    }
  }

  private _listenForReconnects(connection: HomeAssistant["connection"] | undefined): void {
    this._reconnects?.removeEventListener?.("ready", this._handleReconnected);
    this._reconnects = connection;
    connection?.addEventListener?.("ready", this._handleReconnected);
  }

  /** Back on the same connection: the reads it broke are made again, and today went on meanwhile. */
  private readonly _handleReconnected = (): void => {
    this._dayHistory.forgetFailures();
    this._dayHistory.refresh(this._todayIso());
    this.requestUpdate();
  };

  private _handleRibbonView = (event: CustomEvent<RibbonViewDetail>): void => {
    this._dayHistory.forgetFailuresEntering(event.detail, this._ribbonView);
    this._ribbonView = event.detail;
    this._loadRibbonDays();
  };

  protected updated(changed: Map<string, unknown>) {
    // The band strip is handed the host as a property, so the element has to
    // exist before it can be passed: it is picked up on the render after the
    // one that created it, which is one frame the strip renders no band.
    if (this._editorHost !== (this._editorHostElement ?? null)) {
      this._editorHost = this._editorHostElement ?? null;
    }
    // Seed the opening slot width once: an explicit config default wins,
    // otherwise it is chosen from the page width so a phone opens coarser than a
    // laptop. The window control touches `_slotMinutes` alone, so this never
    // overrides a manual pick.
    if (!this._slotMinutesInitialized || changed.has("slotMinutesDefault")) {
      const explicit = this._explicitSlotDefault();
      if (explicit !== null) {
        this._slotMinutes = explicit;
      } else if (!this._slotMinutesInitialized) {
        this._slotMinutes = defaultSlotMinutesForViewport();
      }
      this._slotMinutesInitialized = true;
    }
    // Seed the forecast corrections from config. This only fires when the config
    // value changes, so the forecast corrections and the impact strip's own
    // switch keep the last word at runtime.
    if (changed.has("biasRatioDefault")) {
      this._correctionsShown = this.biasRatioDefault;
    }
    if (changed.has("hass") && this.hass) {
      if (!this._selectedDate) {
        this._selectedDate = this._todayIso();
      }
      if (this._loadedConnection !== this.hass.connection) {
        this._loadedConnection = this.hass.connection;
        this._load();
      }

    }
    if (this.hass && this._houseModesConnection !== this.hass.connection) {
      void this._loadHouseModes();
    }
    // Held whatever the strip flags say: the days ahead and the forecast behind
    // the health banner read the schedule too, and they are on every card.
    if (changed.has("hass")) {
      this._syncScheduleOwner();
    }
    this._syncChartResizeObserver();
  }

  render() {
    return this._renderBody();
  }

  /**
   * The day payload the card may draw, or null.
   *
   * Stale is still drawable, and it stays drawable a beat past the request
   * itself: a failed load leaves `_selectedDate` already moved but nothing
   * new to show for it, and the error note reads as a lie next to a card
   * that has gone blank under it. So the payload is kept up, dimmed, for
   * the error too -- not only while the request that would replace it is
   * still in flight.
   *
   * Asked in `willUpdate` as well as in the render, because the whole day
   * model is derived from it and that derivation does not belong in a render.
   */
  private _drawablePayload(): InspectorPayload | null {
    const stale = this._viewLoading() || !!(this._viewMode === "day" ? this._error : this._spanError);
    return this._payload?.date === this._selectedDate || (stale && this._payload)
      ? this._payload
      : null;
  }

  private _renderBody() {
    const loading = this._viewLoading();
    const error = this._viewMode === "day" ? this._error : this._spanError;
    const stale = loading || !!error;
    const content = this._renderContent(this._drawablePayload());
    // The empty string is the sentinel both branches of `_renderContent` use
    // for "nothing to draw at all" -- a payload-less day, or a span with no
    // rows. Only that state gets the height floor: a *stale* render, however
    // short that particular day happens to be, is already holding the box
    // open on its own, and forcing it up to the floor as well would be
    // exactly the jump this shell exists to remove.
    const empty = content === "";
    return html`
      <div
        class="body"
        @click=${{ handleEvent: this._handleClickCapture, capture: true }}
        @helman-open-schedule-editor=${this._handleOpenScheduleEditor}
        @show-device-detail=${this._handleShowDeviceDetail}
        @show-controllable-detail=${this._handleShowControllableDetail}
      >
        <!-- One editor for the whole card. The band strip draws its day off
             this host and opens it on a lane press; a badge in the composition
             panel opens the same instance, so the two never disagree about
             which day is on screen.

             It holds a schedule subscription and loads appliances,
             controllable entities, history and projections of its own, so it
             is mounted only where something can actually reach it -- see
             _scheduleEditorReachable, which owns that question.

             It cannot be created on demand instead: openFor returns early
             until the owner has synced, so a host built at click time would
             swallow the first press. -->
        ${this._scheduleEditorReachable()
          ? html`
              <scheduling-day-editor-host
                .hass=${this.hass}
                .preload=${!this.hideScheduleStrip}
                .timeZone=${this._haTimeZone() ?? "UTC"}
              ></scheduling-day-editor-host>
            `
          : ""}
        ${this._nodeDetail
          ? html`
              <node-detail-dialog
                .hass=${this.hass}
                .localize=${this._localize}
                .open=${true}
                .params=${this._nodeDetail}
                @closed=${() => { this._nodeDetail = null; }}
              ></node-detail-dialog>
            `
          : ""}
        ${this._renderNavigation()}
        <!-- One per card, over the forecast this card reads for the days ahead:
             the warning is about the card's data as a whole, so it is drawn
             here and in every view rather than among the days. The house
             embed judges the house forecast alone, so it keeps that half. -->
        <helman-forecast-health-banner
          .items=${buildForecastHealthItems(this._forecast, this._localize).filter((item) =>
            !this.houseFocus || item.label === this._localize("forecast_health.source.house"))}
          .localize=${this._localize}
        ></helman-forecast-health-banner>
        ${error ? html`<div class="note">${error}</div>` : ""}
        <!-- The loading note used to be its own row above this one, so its
             appearance and disappearance was a second jump on top of the one
             this shell exists to remove. It now overlays whatever is already
             drawn instead of displacing it. aria-busy tracks loading rather
             than stale: an error is done, not in progress. -->
        <div
          class="content-shell ${stale ? "is-loading" : ""} ${empty ? "is-empty" : ""}"
          aria-busy=${loading ? "true" : "false"}
        >
          ${content}
          ${loading
            ? html`<div class="loading-overlay">
                <div class="loading-chip">${this._t("bias_correction.inspector.loading")}</div>
              </div>`
            : ""}
        </div>
      </div>
    `;
  }

  /**
   * A badge in the composition panel asked for the day editor.
   *
   * Routed to the same host the band strip opens, so pressing a lane and
   * pressing a badge land in one dialog. It opens on today rather than on the
   * browsed day, because today is what the badge is about: it reports the slot
   * running now. The browsed day is often one the schedule no longer holds —
   * the backend prunes what has gone — and the dialog would quietly land
   * somewhere else anyway.
   */
  private _handleOpenScheduleEditor = (event: CustomEvent<OpenScheduleEditorDetail>): void => {
    event.stopPropagation();
    this._editorHost?.openFor(event.detail.target, event.detail.single);
  };

  private _handleShowDeviceDetail = (event: CustomEvent<{ item: TreeItem }>): void => {
    event.stopPropagation();
    void this._openNodeDetail(event.detail.item);
  };

  /** A detail asked for another node: the open dialog swaps to it in place. */
  private _handleNodeDetailRequest = (event: Event): void => {
    event.stopPropagation();
    const { target, section } = (event as CustomEvent<NodeDetailRequestDetail>).detail;
    void this._openNodeDetail(target, { section, fromDialog: true });
  };

  private _handleShowControllableDetail = async (event: CustomEvent<ShowControllableDetailDetail>): Promise<void> => {
    event.stopPropagation();
    const { controllableId, entityId } = event.detail;
    if (this.hass) {
      try {
        const payload = await getSharedHelmanStore(this.hass).getDeviceTree();
        const { houseNode } = resolveEnergyNodes(hydrateDeviceTree(payload, this._localize));
        const target = deviceForControllable(houseNode, controllableId);
        if (target !== null) {
          if (this._nodeDetail !== null) {
            await this.shadowRoot?.querySelector<NodeDetailDialog>("node-detail-dialog")?.releaseHistory();
            this._nodeDetail = null;
            await this.updateComplete;
          }
          await this._openNodeDetail(target, { payload });
          return;
        }
      } catch {
        // Fall back to more-info below.
      }
    }
    this.dispatchEvent(new CustomEvent("hass-more-info", {
      bubbles: true,
      composed: true,
      detail: { entityId },
    }));
  };

  /**
   * Opens a node's detail as the power cards do: from the live house tree,
   * through the shared params builder, built once at open time. A device from
   * a past slot's breakdown is found in that tree as it is, else by its one
   * controllable, else by its energy meter -- the breakdown keys `deviceKey`
   * its own way -- and stays the breakdown's own item when it is not there, or
   * when the tree does not load. Only the latest request opens, and one from
   * inside the dialog only while the dialog is still open.
   */
  private async _openNodeDetail(
    target: NodeDetailTarget,
    options: { section?: NodeDetailSection; fromDialog?: boolean; payload?: TreePayload } = {},
  ): Promise<void> {
    if (!this.hass) return;
    const request = ++this._nodeDetailRequest;
    const payload = options.payload ?? await getSharedHelmanStore(this.hass).getDeviceTree().catch(() => null);
    if (request !== this._nodeDetailRequest || (options.fromDialog && this._nodeDetail === null)) return;
    if (!payload && typeof target === "string") return;
    const energyNodes = resolveEnergyNodes(payload ? hydrateDeviceTree(payload, this._localize) : []);
    const { houseNode } = energyNodes;
    let item = target;
    if (typeof target !== "string") {
      const items = HistoryEngine.walkTree(houseNode?.children ?? []);
      const ids = target.controllableIds ?? [];
      item = items.find((live) => live.id === target.id && live.isSource === target.isSource)
        ?? (ids.length === 1 ? items.find((live) => live.controllableIds?.length === 1 && live.controllableIds[0] === ids[0]) : undefined)
        ?? (target.energyEntityId ? items.find((live) => live.energyEntityId === target.energyEntityId) : undefined)
        ?? target;
    }
    const context = buildNodeDetailContext(readEnergyReadings(this.hass, energyNodes), {
      houseNode,
      gridPowerEntityId:
        energyNodes.gridProducerNode?.powerSensorId ??
        energyNodes.gridConsumerNode?.powerSensorId ??
        null,
      historyBuckets: payload?.uiConfig.history_buckets ?? 0,
      historyBucketDuration: payload?.uiConfig.history_bucket_duration ?? 0,
    });
    this._nodeDetail = buildNodeDetailParams(context, item, options.section ? { section: options.section } : undefined);
  }

  private _renderNavigation() {
    // Computed in `willUpdate`; nothing is derived or assigned here.
    const today = this._todayKey;
    // What the toggle reveals, per view. The calendar is the aggregate views'
    // extra and the span rows are the day view's, so a single flag drives both
    // conditions from opposite sides -- see `_navExpanded`.
    const showSpanRows = this._viewMode !== "day" || this._navExpanded;
    const ribbonEnd = this._dayRange?.maxDate
      ?? (this.houseFocus ? null : this._forecastEndOf(this._forecast, this._haTimeZone() ?? "UTC"));
    return html`
      <div class="nav-frame">
      <div class="nav">
        <div class="day-nav">
          <!-- Years over months, above the days they hold. The aggregate views
               always show them because a span is what those views browse; the
               day view shows them over its open calendar. -->
          ${!showSpanRows ? "" : html`<helman-solar-span-pills
            class="span-pills"
            .hass=${this.hass}
            .viewMode=${this._viewMode === "year" ? "year" : "month"}
            .selectedDate=${this._viewMode === "day" ? this._browsedMonth : this._selectedDate}
            .minDate=${this._viewMode === "day" ? this._dayRange?.minDate ?? "" : this._navFloor()}
            .todayKey=${this._viewMode === "day" ? this._dayRange?.maxDate ?? today : today}
            .hoveredKey=${this._shapedKey("month", this._hoveredBucketKey)}
            .selectedBuckets=${this._shapedKeys("month")}
            .selectsSlot=${this._correlatedRow() === "month"}
            @span-pill-select=${this._handleSpanPillSelect}
            @span-pill-open=${this._handleSpanPillOpen}
            @span-pill-hover=${this._handleSpanPillHover}
          ></helman-solar-span-pills>`}
          <!-- Detail browsing uses a bounded continuous calendar. Aggregate D
               keeps its existing single-month calendar and column selection. -->
          ${!this._ribbonVisible() ? "" : html`<helman-solar-day-ribbon
            .localize=${this._localize}
            .locale=${resolveLocale(this.hass)}
            .timeZone=${this._haTimeZone() ?? "UTC"}
            .minDate=${this._dayRange?.minDate ?? today}
            .maxDate=${ribbonEnd !== null && ribbonEnd > today ? ribbonEnd : today}
            .currentDate=${today}
            .selectedDate=${this._selectedDate}
            .window=${this._shownWindow}
            .history=${this._dayHistory.history}
            .normalizedSchedule=${this._normalizedSchedule}
            .forecast=${this._forecast}
            .chartSeries=${this.chartSeries}
            .houseFocus=${this.houseFocus}
            .phoneDayWidth=${this.phoneDayWidth}
            .reveal=${this._ribbonReveal}
            @day-pill-select=${this._handleDayPillSelect}
            @ribbon-spot=${this._handleRibbonSpot}
            @ribbon-view=${this._handleRibbonView}
            @ribbon-frame=${this._handleRibbonFrame}
          ></helman-solar-day-ribbon>`}
          ${!this._calendarVisible() ? "" : html`<helman-solar-day-pills
            class="day-pills"
            .hass=${this.hass}
            .continuous=${this._viewMode === "day"}
            .browsedMonth=${this._browsedMonth}
            .revealMonth=${this._calendarAnchor}
            .revealVersion=${this._calendarReveal}
            @calendar-month=${(event: CustomEvent<{ month: string }>) => { this._browsedMonth = event.detail.month; }}
            @calendar-buffer=${(event: CustomEvent<{ month: string }>) => { this._calendarAnchor = event.detail.month; }}
            @calendar-return=${() => this._slideDayCalendar(this._selectedDate)}
            .selectedDate=${this._viewMode === "day" ? this._selectedDate : ""}
            .currentDate=${today}
            .startDate=${this._pillWindowStart}
            .endDate=${this._pillWindowEnd}
            .reachableFrom=${this._pillReach().from}
            .reachableTo=${this._pillReach().to}
            .hoveredDate=${this._shapedKey("day", this._hoveredBucketKey)}
            .selectedBuckets=${this._shapedKeys("day")}
            .selectsSlot=${this._correlatedRow() === "day"}
            .historyDays=${this._historyDays}
            .normalizedSchedule=${this._normalizedSchedule}
            .forecast=${this._forecast}
            .houseFocus=${this.houseFocus}
            .timeZone=${this._haTimeZone() ?? "UTC"}
            @day-pill-select=${this._handleDayPillSelect}
            @day-pill-open=${this._handleDayPillOpen}
            @day-pill-hover=${this._handleDayPillHover}
          ></helman-solar-day-pills>`}
        </div>
        <helman-inspector-window-control
          .localize=${this._localize}
          .mode=${this._viewMode}
          .window=${this._shownWindow}
          .sunFit=${this._sunFit}
          .following=${this._viewMode === "day" && this._follow}
          .slotMinutes=${this._slotMinutes}
          .slotFloor=${this._slotMinutesFloor()}
          .latestEnd=${latestWindowEnd(this._selectedDate, this._dayRange)}
          .sunAvailable=${this._sunAvailable}
          .hideAggregateViews=${this.hideAggregateViews}
          @inspector-window-action=${this._handleWindowAction}
        >
          <!-- The one way through the days that are not on screen. Not in the
               year view, where it has nothing to open: the span rows are always
               up there and the day row never is, and a control that does
               nothing is worse than no control, because it invites the press. -->
          ${this._viewMode === "year" ? "" : html`<button
            class="icon-button nav-more ${this._navExpanded ? "active" : ""}"
            type="button"
            title=${this._t("bias_correction.inspector.more_days")}
            aria-expanded=${this._navExpanded ? "true" : "false"}
            @click=${() => { this._navExpanded = !this._navExpanded; }}
          ><ha-icon icon="mdi:calendar-blank-outline"></ha-icon></button>`}
          <button
            class="icon-button refresh"
            type="button"
            title=${this._t("bias_correction.inspector.refresh")}
            ?disabled=${this._loading || this._spanLoading}
            @click=${() => this._refreshActiveView(false)}
          ><ha-icon icon="mdi:refresh"></ha-icon></button>
        </helman-inspector-window-control>
      </div>
      </div>
    `;
  }

  private _renderContent(payload: InspectorPayload | null) {
    // The one branch, and it is the first thing here for a reason: `buildDayView`
    // below takes an `InspectorPayload`, and the span payload is not one. Every
    // day-shaped strip -- price, schedule actions, SoC, impact, the house
    // breakdown, the now marker -- lives past this line and never runs for an
    // aggregate view, which is what makes "the day view does not move" a
    // structural property rather than a promise.
    if (this._viewMode !== "day") {
      return this._renderAggregateContent();
    }
    // Everything below renders from the slot-collapsed view; only the daily
    // totals it carries through are slot-width independent. All three were
    // derived in `willUpdate` from this same payload; nothing is built or
    // assigned here.
    const view = this._view;
    if (!payload || !view) {
      return "";
    }
    const stacks = this._stacks;
    const layout = this._layout;
    const hasAnySeries = stacks !== null && layout !== null;
    const panel = this._panelContext();

    return html`
      ${payloadGranularity(payload) > 15
        ? html`<div class="note">${this._t("bias_correction.inspector.hourly_only")}</div>`
        : ""}
      ${!view.availability.hasProfile && !this.houseFocus
        ? html`<div class="note">${this._t("bias_correction.inspector.no_profile")}</div>`
        : ""}
      ${hasAnySeries && stacks && layout
        ? html`
            <!-- Solar, battery, price, then the schedule read against all
                 three -- the order the day editor stacks the same four things
                 in, so moving between the two is not a re-read. -->
            ${this._renderTooltip()}
            <div
              class="pan-surface ${this._panning ? "panning" : ""}"
              @pointerdown=${{ handleEvent: this._handlePanPointerDown, capture: true }}
              @click=${{ handleEvent: this._handlePanClickCapture, capture: true }}
            >
            ${this._houseModes && this._houseSeriesEnabled() ? html`<helman-solar-house-mode-lane
              .hass=${this.hass}
              .houseModes=${this._houseModes}
              .date=${view.date}
              .timeZone=${this._haTimeZone() ?? "UTC"}
              .layout=${layout}
              @house-mode-open=${() => void this._openNodeDetail("house", { section: "house_mode" })}
            ></helman-solar-house-mode-lane>` : ""}
            <div class="pan-stack">
            <helman-solar-day-chart
              .hass=${this.hass}
              .view=${view}
              .stacks=${stacks}
              .layout=${layout}
              .socBars=${this._socBarsModel}
              .slotMinutes=${this._slotMinutes}
              .hiddenSeries=${this._hiddenSeries}
              .chartSeries=${this.chartSeries}
              .selection=${this._slotSelection}
              .hoverMinutes=${this._hoveredMinutes}
              .coverage=${this._coverage}
              .dimIncompleteSlots=${this.dimIncompleteSlots}
              .correctionsShown=${this._correctionsShown}
              .trainingExplainability=${this._shownExplainability}
              .houseFocus=${this.houseFocus}
              .date=${this._selectedDate}
              .timeZone=${this._haTimeZone() ?? "UTC"}
              .nowMs=${this._nowMs}
              @slot-pick=${(event: CustomEvent<SlotPickDetail>) => this._handleStripSlotPick(event)}
              @slot-hover=${this._handleStripHover}
              @slot-tooltip=${this._handleChartTooltip}
            ></helman-solar-day-chart>
            ${this._renderChartOverlay(view)}
            </div>
            ${this.hidePriceStrip ? "" : this._renderPriceStrip(view)}
            ${this.hideMoneyStrip ? "" : this._renderMoneyStrip(view)}
            ${this.hideScheduleStrip ? "" : this._renderScheduleActionsStrip(view, layout)}
            </div>
            ${renderSelectedSlotDetails(panel, view, {
              slots: this._selectedSlotsIn(view),
              focusSlot: this._selectedSlot,
              slotMinutes: this._slotMinutes,
              coverage: this._coverage,
              native: payload.series,
              houseFocus: this.houseFocus,
              hidePriceStrip: this.hidePriceStrip,
              hideMoneyStrip: this.hideMoneyStrip,
              groups: this._breakdownGroups,
              trainingExplainability: this._shownExplainability,
              contribution: {
                collapsed: this._trainingTableCollapsed,
                selectedDate: this._selectedDate,
                selectedTrainingDate: this._selectedTrainingDate,
                toggleCollapsed: () => { this._trainingTableCollapsed = !this._trainingTableCollapsed; },
                selectTrainingDate: (date) => this._selectTrainingDate(date),
              },
            })}
            ${renderTotals(panel, view, {
              coverage: this._coverage,
              past: view.date < this._todayIso(),
              houseFocus: this.houseFocus,
              hideMoneyStrip: this.hideMoneyStrip,
            })}
          `
        : html`<div class="note">${this._t("bias_correction.inspector.no_data", { date: this._formatDay(view.date) })}</div>`}
    `;
  }

  /**
   * The neighbouring day's chart, over the selected day's own, while the
   * window reaches into it. Its optional rows follow the base instance's, so
   * the two stack row for row.
   */
  private _renderChartOverlay(view: DayView) {
    const neighbour = this._neighbour;
    if (neighbour === null) return "";
    return html`
      <helman-solar-day-chart
        class="pan-overlay"
        overlay
        .hass=${this.hass}
        .view=${neighbour.view}
        .stacks=${neighbour.stacks}
        .layout=${neighbour.layout}
        .socBars=${this._socBarsModel.length > 0 ? neighbour.socBars : EMPTY_SOC_BARS}
        .slotMinutes=${neighbour.slotMinutes}
        .hiddenSeries=${this._hiddenSeries}
        .chartSeries=${this.chartSeries}
        .correctionsShown=${this._correctionsShown}
        .impactRowDrawn=${view.series.impact.length > 0}
        .trainingExplainability=${neighbour.view.availability.hasProfile ? this._trainingExplainability : null}
        .houseFocus=${this.houseFocus}
        .date=${neighbour.view.date}
        .timeZone=${this._haTimeZone() ?? "UTC"}
        .nowMs=${this._nowMs}
      ></helman-solar-day-chart>
    `;
  }

  /** The floor the slot width may not go below on the day currently loaded. */
  private _slotMinutesFloor(): number {
    return this._viewMode === "day" ? payloadGranularity(this._payload) : 15;
  }

  /** The configured opening slot width, or null when the card leaves it to auto. */
  private _explicitSlotDefault(): number | null {
    const value = this.slotMinutesDefault;
    return value != null && SLOT_SIZE_OPTIONS.includes(value as 15 | 30 | 60) ? value : null;
  }

  /**
   * Switch the chart's slot width, keeping any selection on the new grid so the
   * highlight and detail panel stay put rather than clearing on every toggle.
   */
  private _setSlotMinutes(minutes: number) {
    if (this._slotMinutes === minutes) return;
    this._slotMinutes = minutes;
    // Snapped to the new grid, so a 15-minute start does not cut a 60-minute
    // column. A drag in progress is snapped as it is dropped.
    if (this._window !== null && !this._panning) {
      const { startMinutes, endMinutes } = this._window;
      this._pinWindow(snapWindow(
        this._spotMinutes === null ? this._window : windowAround(this._spotMinutes, endMinutes - startMinutes), minutes,
      ));
    }
    // Re-grid the whole selection onto the new width, dropping anything it has no
    // slot for. Distinct slots can snap onto one; reconcile dedupes them.
    this._applySelection(reconcileSlotSelection(
      this._orderedSlots(null),
      this._slotSelection,
      (slot) => snapSlotToGrid(slot, minutes),
    ));
  }

  /**
   * What each press of the window control does.
   *
   * The lengths and the sun hours are also the way back from the month and the
   * year view: there each opens the day view first and then does what it does
   * in it.
   */
  private _handleWindowAction = (event: CustomEvent<InspectorWindowAction>): void => {
    event.stopPropagation();
    const action = event.detail;
    // A change event stays inside the control, so `_handleClickCapture` misses it.
    this._awaitedDay = null;
    this._neighbourFailures.clear();
    switch (action.type) {
      case "span":
        this._openSpanView(action.mode);
        return;
      case "slot":
        this._setSlotMinutes(action.minutes);
        return;
      case "follow":
        if (action.on) this._backToNow();
        else this._stopFollowing(this._currentWindow());
        return;
      case "resize": {
        const { startMinutes, endMinutes } = this._currentWindow();
        const minutes = Math.min(MINUTES_PER_DAY, Math.max(MIN_WINDOW_MINUTES, endMinutes - startMinutes + action.minutes));
        // At the last reachable day's end there is nothing further to show or to give back: the start moves.
        this._setLength(minutes, endMinutes >= latestWindowEnd(this._selectedDate, this._dayRange)
          ? { startMinutes: endMinutes - minutes, endMinutes }
          : { startMinutes, endMinutes: startMinutes + minutes });
        this._revealInRibbon(true);
        return;
      }
      case "start": {
        const { startMinutes, endMinutes } = this._currentWindow();
        const minutes = Math.max(MIN_WINDOW_MINUTES, endMinutes - startMinutes);
        this._stopFollowing({ startMinutes: action.minutes, endMinutes: action.minutes + minutes });
        this._revealInRibbon(true);
        return;
      }
    }
    if (this._viewMode !== "day") this._openDayView();
    this._revealInRibbon(true);
    if (action.type === "sun") {
      this._follow = this._resumeFollow = false;
      this._sunFit = true;
      this._window = null;
    } else if (action.type === "half-day") {
      const { startMinutes, endMinutes } = this._currentWindow();
      const around = windowAround((startMinutes + endMinutes) / 2, MINUTES_PER_DAY / 2);
      this._setLength(MINUTES_PER_DAY / 2, snapWindow(around, this._slotMinutes));
    } else {
      if (!this._follow) this._resumeFollow = false;
      this._setLength(MINUTES_PER_DAY, WHOLE_DAY);
    }
  };

  /** The window on screen, or the best guess at it while the day its sun hours are read from is loading. */
  private _currentWindow(): DayWindow {
    return this._drawnWindow(this._payload) ?? WHOLE_DAY;
  }

  /** Set the length in numbers. A following window keeps its start; any other is pinned at `window`. */
  private _setLength(minutes: number, window: DayWindow): void {
    this._spotMinutes = null;
    this._windowMinutes = minutes;
    this._sunFit = false;
    if (!this._follow) this._pinWindow(window);
  }

  /** The reader placed the window themselves: it stays there, and today no longer takes it back to the clock. */
  private _stopFollowing(window: DayWindow): void {
    this._follow = this._resumeFollow = false;
    this._setLength(window.endMinutes - window.startMinutes, window);
  }

  private _backToNow(): void {
    this._resumeFollow = true;
    const today = this._todayIso();
    if (this._viewMode === "day") this._goToDay(today);
    else this._openDayView(today);
  }

  /** Back to the day view from the month or the year. */
  private _openDayView(date = this._dayForDayView()): void {
    // The clock stands while no day is on screen, and a window that was
    // following it is about to be read off it again.
    this._nowMs = Date.now();
    this._clearChartFocus();
    this._viewMode = "day";
    this._goToDay(date);
  }

  /** Make `date` the selected day; what the reader left behind has no say in it. */
  private _chooseDay(date: string): void {
    // The failed read of a day left behind says nothing about this one.
    if (date !== this._selectedDate) this._error = "";
    this._awaitedDay = null;
    this._spotMinutes = null;
    this._selectedDate = date;
    this._neighbourFailures.clear();
  }

  /** Have the ribbon scroll to the window, with its day or with no more than the frame. */
  private _revealInRibbon(frameOnly = false): void {
    this._ribbonReveal = { frameOnly };
  }

  /**
   * A spot pressed on the ribbon: its day is selected, and the window goes there
   * with the pressed time in its middle, as long as it is on screen. Like a
   * chosen start, it is the reader's own place: Sun and following end.
   */
  private readonly _handleRibbonSpot = (event: CustomEvent<RibbonSpotDetail>): void => {
    const { date, minutes } = event.detail;
    const { startMinutes, endMinutes } = this._currentWindow();
    const width = Math.max(MIN_WINDOW_MINUTES, endMinutes - startMinutes);
    this._chooseDay(date);
    this._stopFollowing(snapWindow(windowAround(minutes, width), this._slotMinutes));
    this._spotMinutes = minutes;
    this._revealInRibbon(true);
    this._ensureDayLoaded();
  };

  /**
   * Every other change of day goes through here, and none changes the window's
   * length: it keeps its clock hours on the new day, or takes that day's sun
   * hours. Today follows the clock again unless the reader has placed the window
   * themselves.
   */
  private _goToDay(date: string): void {
    const pinned = this._follow ? this._currentWindow() : this._window;
    this._chooseDay(date);
    this._revealInRibbon();
    if (this._resumeFollow && date === this._todayIso()) {
      // The clock stands while today is not on screen, so it is read afresh.
      this._nowMs = Date.now();
      this._follow = true;
      this._sunFit = false;
      this._windowMinutes = Math.max(MIN_WINDOW_MINUTES, this._windowMinutes);
      this._window = null;
    } else {
      this._follow = false;
      if (pinned !== null) this._pinWindow(pinned);
    }
    this._ensureDayLoaded();
  }

  /** Show the month or the year around what is on screen. The day view's window is kept for the way back. */
  private _openSpanView(mode: Exclude<InspectorViewMode, "day">) {
    if (this._viewMode === mode) return;
    // Worked out before the mode moves, because every helper it leans on reads
    // `_viewMode` to decide what a span is.
    const carried = this._spanForView(mode);
    this._viewMode = mode;
    this._selectedDate = carried.date;
    this._bucketSelection = carried.bucket === null
      ? EMPTY_SLOT_SELECTION
      : { selectedSlots: [carried.bucket], focusSlot: carried.bucket, anchorSlot: carried.bucket };
    this._hoveredBucketKey = null;
    this._loadSpan();
  }

  /**
   * What the next granularity should be showing, and which of its columns
   * should still be picked.
   *
   * A change of view is a change of *scale*, not of subject: the reader is
   * asking to see the same thing coarser or finer. So whatever was picked
   * carries across, reshaped to whatever a column is on the other side --
   * a month selected at M opens as the month D draws, and the day being read
   * at 15/30/60 arrives at D as the column already selected.
   *
   * Where nothing was picked there is nothing to carry, and the browsed date
   * decides on its own -- which is the case the reader means when they leave a
   * month unselected.
   */
  private _spanForView(mode: InspectorViewMode): { date: string; bucket: string | null } {
    const today = this._todayIso();
    const anchor = this._focusBucket() ?? (this._selectedDate || today);
    if (mode === "month") {
      // Into D, whose columns are days. A month picked at M names the month to
      // draw and leaves no day picked inside it; a day carries as itself.
      const day = this._correlatedRow() === "day" || this._viewMode === "day"
        ? anchor
        : null;
      return day !== null
        ? { date: day, bucket: day }
        : { date: monthBounds(anchor, today).start, bucket: null };
    }
    // Into M, whose columns are months: the month around whatever was picked.
    return { date: anchor, bucket: monthBounds(anchor, today).start };
  }

  /**
   * Which day the day view should open on, given where the reader is coming
   * from.
   *
   * At D the picked column is itself a day and is the obvious answer. At M the
   * columns are months, so the answer is whichever day the calendar was
   * offering: the one already selected when it falls inside the picked month,
   * and that month's first day otherwise -- a day from some other month would
   * be a jump nobody asked for.
   *
   * Then clamped into what the day view can actually open. The recorder purges
   * raw states from under the aggregates, so a month the year view draws
   * happily can be entirely beyond the day view; landing on the floor is the
   * first day that has anything to show, which beats an empty chart.
   */
  private _dayForDayView(): string {
    const today = this._todayIso();
    const column = this._shapedKey("day", this._focusBucket());
    const month = this._correlatedRow() === "month" ? this._focusBucket() : null;
    const selected = this._selectedDate || today;
    let day = column ?? selected;
    if (column === null && month !== null) {
      const bounds = monthBounds(month, today);
      day = selected >= bounds.start && selected <= bounds.end ? selected : bounds.start;
    }
    const floor = this._dayRange?.minDate ?? "";
    const horizon = this._dayRange?.maxDate ?? "";
    if (floor !== "" && day < floor) return floor;
    if (horizon !== "" && day > horizon) return horizon;
    return day;
  }

  /**
   * Whether the view on screen is waiting on its own fetch.
   *
   * The two views have separate in-flight flags, and a control that reads the
   * wrong one lies in both directions: the span arrows would stay live through
   * a span load, and freeze during a day load that has nothing to do with what
   * is drawn.
   */
  private _viewLoading(): boolean {
    return this._viewMode === "day" ? this._loading : this._spanLoading;
  }

  /** What one column is in the current view; the day view has no aggregate. */
  private _spanBucket(): "day" | "month" {
    return this._viewMode === "year" ? "month" : "day";
  }

  /**
   * Put a span on screen, whichever pill asked for it.
   *
   * The ways in must agree on what changing span means -- the date moves,
   * the bucket the panel was describing is no longer in view, and the new span
   * has to be fetched -- so they share this rather than each doing it. Landing
   * on the span already shown is a no-op, which is what keeps a pill click on
   * the current span from reloading it.
   *
   * The comparison is between *spans*, not dates. `_selectedDate` is a span
   * start only after span navigation put it there; arriving from the day view
   * on the 14th leaves it on the 14th, and comparing raw dates would treat a
   * click on the already-lit pill as a move -- dropping the selected column and
   * rewriting the date, so that returning to the day view landed on the 1st
   * rather than the day the reader came from.
   */
  private _showSpan(spanKey: string, mode: InspectorViewMode = this._viewMode) {
    const today = this._todayIso();
    // The mode is checked first and separately: picking a month from the year
    // view lands on a span the year view would call unchanged, and it is still
    // a move -- to a different view of it.
    if (mode === this._viewMode
      && spanKey === spanBounds(this._viewMode, this._selectedDate || today, today).start) {
      return;
    }
    this._viewMode = mode;
    this._selectedDate = spanKey;
    this._clearChartFocus();
    this._loadSpan();
  }

  /**
   * The oldest date the picker may offer, wherever the card currently is.
   *
   * The two payloads state the same floor, so this is about which one has
   * *arrived*: `_spanRange` is only ever assigned by `_loadSpan`, which never
   * runs while the card sits in its opening day view. Falling back to the day
   * view's floor is what keeps the expanded picker from collapsing to the
   * current month on a card nobody has taken to the month or year view yet, which since the
   * arrows went is a dead end.
   */
  private _navFloor(): string {
    return this._spanRange?.minDate ?? this._dayRange?.minDate ?? "";
  }

  private _handleSpanPillSelect = (event: CustomEvent<SpanPillSelectDetail>): void => {
    event.stopPropagation();
    // In the day view the rows are a calendar's header, not a view switch: the
    // reader opened them to reach a further month and then pick a day out of
    // it. The element cannot know that -- it emits the mode an aggregate view
    // would want -- so the card, which already owns the question of whether a
    // pill click is a move, answers it here.
    if (this._viewMode === "day") {
      this._slideDayCalendar(event.detail.date);
      return;
    }
    // At M the month row *is* the chart's columns, so pressing one picks the
    // bucket rather than opening it -- the same press the column takes. Every
    // other press moves the span the view is showing, and the view it is
    // showing in stays what it was.
    if (event.detail.row === "months" && this._correlatedRow() === "month") {
      this._pickBucket(event.detail.date);
      return;
    }
    this._showSpan(event.detail.date, this._viewMode);
  };

  /** Explicit browsing reveals a month; viewport feedback only updates its highlight. */
  private _slideDayCalendar(spanKey: string): void {
    const floor = this._dayRange?.minDate?.slice(0, 7) ?? "";
    const horizon = this._dayRange?.maxDate?.slice(0, 7) ?? "";
    let month = spanKey.slice(0, 7);
    if (floor && month < floor) month = floor;
    if (horizon && month > horizon) month = horizon;
    this._browsedMonth = this._calendarAnchor = `${month}-01`;
    this._calendarReveal++;
  }

  /**
   * One bucket in words -- a date in the month view, a month in the year view.
   *
   * The panel states what its numbers are for, so a month's totals must not be
   * headed with the 1st of that month, which is merely the key they arrive
   * under.
   */
  private _formatBucket(dateKey: string): string {
    if (this._spanBucket() === "day") return this._formatDay(dateKey);
    const { year, month } = this._parseIsoDate(dateKey);
    return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(undefined, {
      timeZone: "UTC",
      year: "numeric",
      month: "long",
    });
  }

  /** The span on screen, in words: "July 2026" or "2026". */
  private _spanLabel(): string {
    const anchor = this._selectedDate || this._todayIso();
    const { year, month } = this._parseIsoDate(anchor);
    if (this._viewMode === "year") return String(year);
    return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(undefined, {
      timeZone: "UTC",
      year: "numeric",
      month: "long",
    });
  }

  /**
   * Fetch the span the aggregate views draw.
   *
   * The same command the day pills use, with the bucket the view needs. Keyed
   * by what it asks for and checked again on arrival, so paging quickly through
   * months cannot let an older answer land on top of a newer one -- the
   * discipline `_loadDayAggregates` established for the pills, which share this
   * endpoint.
   */
  private async _loadSpan(silent = false) {
    if (!this.hass) return;
    if (!this._selectedDate) this._selectedDate = this._todayIso();
    const bucket = this._spanBucket();
    const { start, end } = spanBounds(this._viewMode, this._selectedDate, this._todayIso());
    const key = `${bucket}:${start}..${end}`;
    const request = this._spanRequest.begin(key);
    if (request === null) {
      // The span already on screen is the right one, but the selection may not
      // be: a stop change carries a focus bucket in, and one that this span has
      // no column for -- a future day the backend clamped away -- would light a
      // pill the chart cannot draw and head a panel with no rows behind it.
      this._bucketSelection = reconcileSlotSelection(
        this._orderedBuckets(),
        this._bucketSelection,
      );
      return;
    }
    // An announced change must not flash an overlay over the span the reader is
    // studying, exactly as it must not disturb the day view.
    if (!silent) this._spanLoading = true;
    this._spanError = "";
    // The previous span stays put -- see the matching comment in `_load` --
    // and is overwritten below on success or left in place under the error
    // note on failure.
    try {
      const result = await fetchDayAggregates(this.hass, {
        start_date: start,
        end_date: end,
        bucket,
        // Only this composition panel needs the per-consumer statistics read.
        house_breakdown: true,
      });
      if (!this._spanRequest.isCurrent(request)) return;
      this._span = { bucket, priceUnit: result?.priceUnit ?? null, days: result?.days ?? [] };
      // Drop anything the new span has no column for, exactly as the day load
      // re-grids its slot selection: a selection the chart cannot draw is a
      // panel describing buckets that are not on screen.
      this._bucketSelection = reconcileSlotSelection(this._orderedBuckets(), this._bucketSelection);
      // Same stale-request guard as the payload above: a span view is a way into
      // the card, so this is where the floor arrives when no day was ever loaded.
      if (result?.range) this._spanRange = result.range;
    } catch (err: any) {
      if (!this._spanRequest.isCurrent(request)) return;
      this._spanError = err?.message || this._t("bias_correction.inspector.load_failed");
    } finally {
      if (this._spanRequest.isCurrent(request)) this._spanLoading = false;
      this.requestUpdate();
    }
  }

  /**
   * The aggregate views: a chart, the clicked bucket, and the span's totals.
   *
   * Everything a day has and a span does not is simply absent -- no forecast to
   * compare against, no price rail, no planned actions, no SoC trajectory, no
   * house composition. They are not hidden here; they are on the other side of
   * the branch at the top of `_renderContent` and never run.
   */
  private _renderAggregateContent() {
    // A stale span is only stale, not wrong-shaped: month <-> year also
    // switches the bucket a row means, and drawing last month's daily rows
    // as though they were this year's monthly ones would label every column
    // with the wrong unit for as long as the new span takes to arrive. Rows
    // whose bucket no longer matches the view are treated as nothing to fall
    // back on, same as a cold mount.
    const rows = this._span?.bucket === this._spanBucket() ? this._span?.days ?? [] : [];
    if (rows.length === 0) {
      // Nothing stale to fall back on. Loading or errored, the note above
      // already says which; a second empty frame here would only flicker.
      // Only the "no data" case gets a note of its own, and only once the
      // request that would explain an empty span either way has finished.
      return this._spanLoading || this._spanError
        ? ""
        : html`<div class="note">${this._t("bias_correction.inspector.no_span_data", { span: this._spanLabel() })}</div>`;
    }
    const selected = this._selectedBucketRows(rows);
    const currency = currencyFromPriceUnit(this._span?.priceUnit);
    const panel = this._panelContext();
    return html`
      ${this._renderTooltip()}
      <div class="chart-wrap">
        <helman-solar-aggregate-chart
          .hass=${this.hass}
          .rows=${rows}
          .bucket=${this._spanBucket()}
          .selectedKeys=${this._bucketSelection.selectedSlots}
          .hoveredKey=${this._hoveredBucketKey}
          .currency=${currency}
          .width=${this._chartWidth}
          @aggregate-bucket-select=${this._handleBucketSelect}
          @aggregate-bucket-open=${this._handleBucketOpen}
          @aggregate-bucket-hover=${this._handleBucketHover}
        ></helman-solar-aggregate-chart>
      </div>
      ${renderSelectedBucket(panel, this._breakdownGroups, selected, {
        heading: this._formatBucketRange(selected.map((row) => row.date)),
        currency,
      })}
      ${renderSpanTotals(panel, rows, currency)}
    `;
  }

  /**
   * A bucket key the day pills can act on, or null.
   *
   * A row is handed the key only where its pills are the same shape as the
   * chart's columns, and otherwise null. Handing the day row a month key would
   * either light nothing -- its pills are keyed by day -- or, worse, light the
   * 1st, claiming a correspondence that is not there.
   */
  private _shapedKey(row: "day" | "month", key: string | null): string | null {
    return this._correlatedRow() === row ? key : null;
  }

  /**
   * The whole chart selection, for the pill row whose pills are its columns.
   *
   * The plural of `_shapedKey` and shaped by the same rule: a row only lights
   * keys it is keyed by. The rows take the set rather than the focus bucket
   * because a multi-column selection that lit one pill would read as the chart
   * and the row disagreeing about what is picked.
   */
  private _shapedKeys(row: "day" | "month"): readonly string[] {
    return this._correlatedRow() === row ? this._bucketSelection.selectedSlots : EMPTY_BUCKET_KEYS;
  }

  /**
   * Which navigation row the chart's columns line up with, if any.
   *
   * The picker has two rows of pills and the chart has one shape of column, so
   * exactly one row can correspond at a time: at D the columns are days and the
   * day pills match, at M they are months and the month row matches. The day
   * view matches nothing -- it draws no bucket chart at all, only slots inside
   * a single day -- which is why this is narrower than `_spanBucket()`, whose
   * answer there is "day".
   *
   * The year row never correlates. A year is not a bucket in either view.
   */
  private _correlatedRow(): "day" | "month" | null {
    if (this._viewMode === "month") return "day";
    if (this._viewMode === "year") return "month";
    return null;
  }

  /** Store the hovered bucket, skipping redundant updates. */
  private _setHoveredBucket(key: string | null) {
    if (this._hoveredBucketKey === key) return;
    this._hoveredBucketKey = key;
  }

  /** Drop whatever the chart was focused on; nothing survives a change of view. */
  private _clearChartFocus() {
    this._bucketSelection = EMPTY_SLOT_SELECTION;
    // The hovered key has no `mouseleave` to rely on here: a node removed from
    // under the pointer never fires one, so a view change that unmounts the
    // chart or the row would otherwise leave a phantom amber column waiting on
    // the next visit.
    this._hoveredBucketKey = null;
  }

  /**
   * The pill row's own hover, which is the other half of the correlation.
   *
   * It carries no pointer position and raises no popup. The popup belongs to
   * the thing being pointed *at* -- a column has numbers behind it, a pill is
   * already showing its own -- so a pill hover sets the key and stops there.
   */
  private _handleDayPillHover = (event: CustomEvent<DayPillHoverDetail>) => {
    event.stopPropagation();
    // Ignored outright in the day view, where the calendar is on screen with no
    // bucket chart beside it. Routing the hover through the card there would
    // buy a whole-card render per pill crossed -- thirty-one of them across an
    // open calendar -- to arrive back at the highlight `.pill:hover` had
    // already drawn for free.
    if (this._correlatedRow() !== "day") return;
    this._setHoveredBucket(event.detail.date);
  };

  /**
   * The month row's hover, which is the same correlation one granularity up.
   *
   * At M a column *is* a month pill, so the two behave exactly as the day pills
   * and the day columns do at D -- same key, same amber, same both-directions.
   * The guard is the mirror of the day row's: a month pill at D is a navigation
   * control with no column behind it.
   */
  private _handleSpanPillHover = (event: CustomEvent<SpanPillHoverDetail>) => {
    event.stopPropagation();
    if (this._correlatedRow() !== "month") return;
    this._setHoveredBucket(event.detail.date);
  };

  /**
   * A column was pressed, or the gutter beside them was.
   *
   * The chart reports which and with which modifiers; what that does to the
   * selection is decided here and only here, by the same two calls the day
   * view's slot press makes -- `applySlotSelection` for a column,
   * an empty selection for a press that missed them all.
   */
  private _handleBucketSelect = (event: CustomEvent<AggregateBucketSelectDetail>) => {
    event.stopPropagation();
    if (event.detail.key === null) {
      this._bucketSelection = EMPTY_SLOT_SELECTION;
      return;
    }
    this._selectBucket(event.detail.key, event.detail.mode);
  };

  /* The three ways to ask for a drill -- the chart (its columns and the row
     strips' hit rects alike), the month row at M, the day row at D -- all
     landing on the one place that decides what one is. Which of them the
     reader double-clicked says nothing about what they want, so none of them
     is allowed its own answer. */
  private _handleBucketOpen = (event: CustomEvent<AggregateBucketOpenDetail>) => {
    event.stopPropagation();
    this._openBucket(event.detail.key);
  };

  private _handleSpanPillOpen = (event: CustomEvent<SpanPillOpenDetail>): void => {
    event.stopPropagation();
    this._openBucket(event.detail.date);
  };

  private _handleDayPillOpen = (event: CustomEvent<DayPillOpenDetail>): void => {
    event.stopPropagation();
    this._openBucket(event.detail.date);
  };

  /** The bucket the pill rows light and the window control carries across. */
  private _focusBucket(): string | null {
    return this._bucketSelection.focusSlot;
  }

  /** The span's buckets in the order they are drawn -- the selection's universe. */
  private _orderedBuckets(): string[] {
    return this._span?.days.map((row) => row.date) ?? [];
  }

  /** Run one bucket press through the day view's own selection semantics. */
  private _selectBucket(key: string, mode: SlotSelectionMode) {
    this._bucketSelection = applySlotSelection({
      orderedSlots: this._orderedBuckets(),
      selection: this._bucketSelection,
      target: key,
      mode,
    });
  }

  /**
   * Pick a bucket from its pill.
   *
   * The column and its pill are two hit targets for one act, so a pill press is
   * a plain column press: it replaces the selection. A pill carries no modifier
   * keys of its own -- the chart is where a selection is built up and the
   * gutter is where it is emptied.
   */
  private _pickBucket(key: string) {
    this._selectBucket(key, "replace");
  }

  /**
   * Open a bucket: the view one level finer, showing the bucket that was
   * double-clicked.
   *
   * At M a column is a month, and the level below it is that month drawn as
   * days: exactly the span `D` would load, so `_showSpan` does it. At D a
   * column is a day, and the level below it is the day view, at the window and
   * the slot width the reader last had it. Picking the bucket first is what
   * makes the arrival land on the double-clicked day: `_openDayView` reads the
   * focus bucket to decide which day to open.
   *
   * The day view has no level below a slot, so a double-click there means
   * nothing and is never routed here.
   */
  private _openBucket(key: string) {
    if (this._viewMode === "year") {
      this._showSpan(key, "month");
      return;
    }
    if (this._viewMode === "month") {
      this._pickBucket(key);
      // A day the day view cannot draw is not opened at all. `_openDayView`
      // would clamp it into `_dayRange` and land somewhere else, which is the
      // right answer for the window control -- it names no column, so the nearest
      // day it can honour is what the reader asked for -- and the wrong one
      // here, where the reader named this day by pointing at it. The recorder
      // purges raw states from under the aggregates, so at D there are real
      // columns below the floor; picking the bucket still stands, and the panel
      // it opens is what that column has to say.
      if (!this._dayIsReachable(key)) return;
      this._openDayView();
    }
  }

  /** Whether the day view can draw a day at all: inside the range it reported. */
  private _dayIsReachable(dayKey: string): boolean {
    const floor = this._dayRange?.minDate ?? "";
    const horizon = this._dayRange?.maxDate ?? "";
    return (floor === "" || dayKey >= floor) && (horizon === "" || dayKey <= horizon);
  }

  /** The selected buckets, in the order the span draws them. */
  private _selectedBucketRows(rows: readonly SpanAggregateRow[]): SpanAggregateRow[] {
    const wanted = new Set(this._bucketSelection.selectedSlots);
    return rows.filter((row) => wanted.has(row.date));
  }

  /**
   * The selection in words: the bucket-key analogue of `formatSlotRange`.
   *
   * Adjacent buckets merge into one run, because a selection that reads
   * "3 Mar – 7 Mar" says what its sums are for where a list of five dates makes
   * the reader do the merging. A gap breaks the run and the runs are listed, so
   * the heading can never imply a bucket that is not selected. One bucket keeps
   * `_formatBucket`'s own wording -- a month is named as a month, not as its
   * first day.
   */
  private _formatBucketRange(keys: readonly string[]): string {
    if (keys.length === 1) return this._formatBucket(keys[0]);
    const ordered = this._orderedBuckets();
    const runs: Array<[string, string]> = [];
    let previousIndex: number | null = null;
    for (const key of keys) {
      const index = ordered.indexOf(key);
      const last = runs[runs.length - 1];
      if (last && previousIndex !== null && index !== -1 && index === previousIndex + 1) {
        last[1] = key;
      } else {
        runs.push([key, key]);
      }
      previousIndex = index === -1 ? null : index;
    }
    return runs
      .map(([start, end]) => (start === end
        ? this._formatBucket(start)
        : `${this._formatBucket(start)} – ${this._formatBucket(end)}`))
      .join(", ");
  }

  /**
   * Draw the card's one hover popup for an aggregate bucket.
   *
   * The same popup the day view uses, deliberately: the aggregate chart reports
   * which bucket and where the pointer is, and the rows are built here so both
   * views share one popup, one position rule and one set of styles. A bucket is
   * measured history with nothing to compare against, so `hasActual` is false
   * and each reading sits in the single guaranteed column -- the shape
   * `TooltipRow` already describes for a slot with only one vintage.
   */
  private _handleBucketHover = (event: CustomEvent<AggregateBucketHoverDetail>) => {
    event.stopPropagation();
    const { key, x, y } = event.detail;
    // Before either bail: the highlight is about which column the pointer is
    // over, and a bucket the span has no row for is still a column. Only the
    // popup needs the numbers.
    this._setHoveredBucket(key);
    if (key === null) {
      this._tooltip.hide();
      return;
    }
    const row = (this._span?.days ?? []).find((candidate) => candidate.date === key);
    if (!row) {
      this._tooltip.hide();
      return;
    }
    const kwhToWh = (value: number | null) => (value === null ? null : value * 1000);
    const cell = (wh: number | null, color: string): TooltipCell =>
      wh === null ? null : { value: formatWh(this._localize, wh), color };
    const measured = (label: string, wh: number | null, color: string): TooltipRow => ({
      label,
      actual: null,
      forecast: cell(wh, color),
    });
    const rows: TooltipRow[] = [
      measured(this._t("bias_correction.inspector.merged.solar"), row.solarWh, CHART_COLORS.corrected),
      measured(this._t("bias_correction.inspector.merged.house"), row.houseWh, CHART_COLORS.house),
      measured(this._t("bias_correction.inspector.grid_import"), kwhToWh(row.gridImportKwh), CHART_COLORS.gridImport),
      measured(this._t("bias_correction.inspector.grid_export"), kwhToWh(row.gridExportKwh), CHART_COLORS.gridExport),
      measured(this._t("bias_correction.inspector.battery_charge"), row.batteryChargeWh, CHART_COLORS.battery),
      measured(this._t("bias_correction.inspector.battery_discharge"), row.batteryDischargeWh, CHART_COLORS.battery),
    ].filter((candidate) => candidate.forecast !== null);
    // The popup says everything the three panels below it do, or hovering a
    // column would answer half the question and leave the reader to click for
    // the rest. The SoC range and the money are formatted rather than passed
    // through `formatWh`, so each carries its own unit.
    const socRange = formatSocRange([row]);
    if (socRange !== null) {
      rows.push({
        label: this._t("bias_correction.inspector.soc_range"),
        actual: null,
        forecast: { value: socRange, color: CHART_COLORS.battery },
      });
    }
    const money = spanMoney([row], [row.date]);
    if (money !== null) {
      const amount = (labelKey: string, value: number | null, color: string) => rows.push({
        label: this._t(`bias_correction.inspector.${labelKey}`),
        actual: null,
        forecast: { value: formatSpanMoney(value, currencyFromPriceUnit(this._span?.priceUnit)), color },
      });
      amount("import_cost", money.cost, CHART_COLORS.gridImport);
      amount("export_gain", money.gain, CHART_COLORS.gridExport);
      // The net too, or the popup stops one row short of the panel it claims to
      // repeat -- and the net is the figure a reader is usually after.
      amount("net_cost", money.net, CHART_COLORS.grid);
    }
    this._tooltip.showAt({ x, y }, { title: this._formatBucket(key), hasActual: false, rows }, event.currentTarget);
  };

  /**
   * Fetch the day view's payload unless it already holds the selected day.
   *
   * The day view can be opened with `_selectedDate` already on the day it
   * wants, because span navigation moves it to a span start. Guarding on
   * `_selectedDate` therefore skips the load in exactly the case that needs it.
   * A mismatched date is not, on its own, a reason to skip the fetch this
   * method exists to issue -- `_renderBody` keeps drawing that payload, dimmed,
   * while the fetch is in flight, but the fetch still has to be asked for. The
   * payload's own date is the only thing that answers "does the day view have
   * what it needs". Nor is a match enough while another day is on its way: that
   * request has to give way to one for the day drawn, or its overlay would stay.
   */
  private _ensureDayLoaded() {
    if (this._dayStale || this._payload?.date !== this._selectedDate || this._dayRequest.pending) {
      this._load();
    }
  }

  /**
   * Derive everything the day view draws from, once per change of its inputs.
   *
   * Called from `willUpdate`, so the render only reads. Each step is keyed on
   * what that step actually reads -- the re-bucketing on the payload and the
   * slot width, the coverage marks on those plus the legend, the stacks on the
   * view and the legend, the axis on the stacks and the box they have to fit
   * in, the SoC columns on the view and the seam the stacks put the forecast
   * at -- so a resize does not re-bucket the day and a pointer report rebuilds
   * nothing at all.
   */
  private _rebuildDayModelIfNeeded(): void {
    const payload = this._viewMode === "day" ? this._drawablePayload() : null;
    this._shownWindow = this._viewMode === "day" ? this._drawnWindow(payload) : null;
    this._sunAvailable = this._hasSunHours(payload);
    this._neighbour = null;
    this._sharedPriceScale = null;
    this._sharedMoneyScale = null;
    if (payload === null) {
      this._view = null;
      this._stacks = null;
      this._layout = null;
      this._stripGeometry = null;
      this._socBarsModel = EMPTY_SOC_BARS;
      this._selectedMinutesModel = EMPTY_SELECTED_MINUTES;
      return;
    }

    const slot = this._slotMinutes;
    const hidden = this._hiddenSeries;
    // Visibility reads the allowlist as well as the legend, so every step
    // handed `hidden` is handed this too.
    const enabled = this.chartSeries;
    const corrections = this._correctionsShown;

    const view = this._viewOf(payload, slot);
    this._view = view;

    this._coverage = this._coverageOf(payload, slot, hidden, enabled);

    // "Nothing to draw" is a fact about the payload alone, so it is decided
    // here with the stacks rather than beside them in the render.
    const stacks = dayHasSeries(payload, this.houseFocus)
      ? this._stacksOf(view, slot, hidden, enabled)
      : null;
    this._stacks = stacks;

    if (stacks === null) {
      this._layout = null;
      this._stripGeometry = null;
    } else {
      const window = this._shownWindow ?? WHOLE_DAY;
      // The day the window reaches into, once that day has arrived. Only ever for
      // the day actually selected: a stale payload kept up through a load is
      // drawn in the same minutes, but its neighbours are not the selected day's.
      const side = payload.date === this._selectedDate ? overhangSide(window) : 0;
      const neighbourPayload = side === 0
        ? null
        : this._dayPayloads.get(addDays(this._selectedDate, side)) ?? null;
      // Most windows reach into a neighbour with no drag to fetch it. Asked for here, once per update, and deduplicated by the loader itself.
      if (side !== 0 && neighbourPayload === null) {
        void this._ensureNeighbourLoaded(addDays(this._selectedDate, side));
      }
      // The neighbour at its own native width, as `_showDayPayload` would hold
      // it once selected: an hourly day spread over 15-minute slots would read
      // four times its power, and stretch the shared axis with it.
      const neighbourSlot = Math.max(slot, payloadGranularity(neighbourPayload));
      const neighbourView = neighbourPayload !== null && dayHasSeries(neighbourPayload, this.houseFocus)
        ? this._neighbourViewOf(neighbourPayload, neighbourSlot)
        : null;
      const neighbourStacks = neighbourView === null
        ? null
        : this._neighbourStacksOf(neighbourView, neighbourSlot, hidden, enabled);
      // Both days on one power axis, or the halves would not meet at the seam.
      const peakW = neighbourView === null || neighbourStacks === null
        ? null
        : Math.max(
          this._peakOf(view, stacks, slot, hidden, enabled, corrections),
          this._neighbourPeakOf(neighbourView, neighbourStacks, neighbourSlot, hidden, enabled, corrections),
        );
      this._layout = this._layoutOf(
        view, stacks, slot, this._chartWidth, hidden, enabled, corrections, window, peakW,
      );
      // One object per layout: the three strips compare it by identity, and a
      // fresh literal per render would re-render all three on every hover.
      this._stripGeometry = this._stripGeometryOf(this._layout);
      if (neighbourView !== null && neighbourStacks !== null) {
        // The selected window in the neighbour's own frame: its 00:00 lands
        // exactly where the selected day's 24:00 does, with no x scale of its own.
        const neighbourLayout = this._neighbourLayoutOf(
          neighbourView, neighbourStacks, neighbourSlot, this._chartWidth, hidden, enabled, corrections, this._shiftedWindowOf(window, -side), peakW,
        );
        this._neighbour = {
          slotMinutes: neighbourSlot,
          view: neighbourView,
          stacks: neighbourStacks,
          layout: neighbourLayout,
          stripGeometry: this._neighbourStripGeometryOf(neighbourLayout),
          socBars: this._neighbourSocBarsOf(neighbourView, hidden, enabled, neighbourStacks.fillFromMinutes),
        };
        this._sharedPriceScale = this._priceScaleOf(
          view.importPriceColumns, view.exportPriceColumns,
          neighbourView.importPriceColumns, neighbourView.exportPriceColumns,
        );
        const timeZone = this._haTimeZone() ?? "UTC";
        this._sharedMoneyScale = this._moneyScaleOf(
          this._moneyCellsOf(view.series.moneyActual, view.series.moneyForecast, slot,
            seamMinutes(this._nowMs, view.date, timeZone, slot)),
          this._layout.dayStartMinutes, this._layout.dayEndMinutes,
          this._neighbourMoneyCellsOf(neighbourView.series.moneyActual, neighbourView.series.moneyForecast,
            neighbourSlot, seamMinutes(this._nowMs, neighbourView.date, timeZone, neighbourSlot)),
          neighbourLayout.dayStartMinutes, neighbourLayout.dayEndMinutes,
        );
      }
    }

    // Off the seam the stacks put the forecast at, so the SoC columns turn
    // forecast where the stacks above turn hatched.
    this._socBarsModel = this._socBarsOf(view, hidden, enabled, stacks?.fillFromMinutes ?? Number.NEGATIVE_INFINITY);
    this._selectedMinutesModel = this._selectedMinutesOf(view, this._slotSelection.selectedSlots);
  }

  /** What the panels read off the card. */
  private _panelContext(): PanelContext {
    return {
      hass: this.hass,
      t: this._localize,
      isSeriesEnabled: (series) => this._isSeriesEnabled(series),
      isSeriesVisible: (series) => this._isSeriesVisible(series),
      toggleSeries: (series) => this._toggleSeries(series),
      toggleSeriesGroup: (series, visible) => this._toggleSeriesGroup(series, visible),
      correctionsShown: this._correctionsShown,
      toggleCorrections: () => { this._correctionsShown = !this._correctionsShown; },
      hideCorrections: this.hideCorrections,
    };
  }

  /** Whether the config allows this series at all; see `isSeriesEnabled`. */
  private _isSeriesEnabled(series: SeriesKey) {
    return isSeriesEnabled(this.chartSeries, series);
  }

  /**
   * Whether the config allows a house series at all. It gates the slot detail's
   * house breakdown -- and with it the device boxes whose schedule badges open
   * the day editor -- and the house mode lane.
   */
  private _houseSeriesEnabled() {
    return this._isSeriesEnabled("houseActual") || this._isSeriesEnabled("houseForecast");
  }

  /**
   * Whether anything on the card can still open the day editor: the band, or a
   * schedule badge on one of the device boxes a breakdown panel draws. The day
   * view's breakdown follows the house series; the aggregate views' does not,
   * because `chart_series` deliberately governs the day chart alone.
   */
  private _scheduleEditorReachable() {
    if (!this.hideScheduleStrip) return true;
    if (this._viewMode !== "day") return true;
    return this._houseSeriesEnabled();
  }

  private _isSeriesVisible(series: SeriesKey) {
    return isSeriesVisible(this._hiddenSeries, this.chartSeries, series);
  }

  private _toggleSeries(series: SeriesKey) {
    const next = new Set(this._hiddenSeries);
    if (!next.delete(series)) {
      next.add(series);
    }
    this._hiddenSeries = next;
  }

  /** Hide or show a merged card's series together, driven off its shown state. */
  private _toggleSeriesGroup(series: SeriesKey[], visible: boolean) {
    const next = new Set(this._hiddenSeries);
    for (const key of series) {
      if (visible) next.add(key);
      else next.delete(key);
    }
    this._hiddenSeries = next;
  }

  /** The schedule row under the charts: one track per entity. */
  private _renderScheduleActionsStrip(payload: InspectorPayload, layout: ChartLayout) {
    const executionLabel = this._t("scheduling.execution.toggle");
    const snapshot = this._scheduleSnapshot;
    return html`
      <div class="strip-section chart-separator">
        <div class="strip-header-row">
          ${this._renderScheduleHeaderHours(layout)}
          <span class="schedule-header-title">${this._t("bias_correction.inspector.scheduled_actions")}</span>
          <label class="execution-toggle">
            <span>${executionLabel}</span>
            <ha-switch
              .checked=${snapshot.schedule?.executionEnabled ?? false}
              ?disabled=${snapshot.schedule === null || snapshot.loading || snapshot.togglingExecution}
              aria-label=${executionLabel}
              @change=${this._handleToggleExecution}
            ></ha-switch>
          </label>
        </div>
        ${this._renderScheduleBand(payload, layout)}
      </div>
    `;
  }

  /** The schedule header repeats the chart axis's labelled ticks behind its controls. */
  private _renderScheduleHeaderHours(layout: ChartLayout) {
    return chartGridTicks(layout, this._slotMinutes).map((tick) => {
      if (tick.hour === null) return "";
      const left = (layout.xForMinutes(tick.minutes) / layout.width) * 100;
      return html`
        <span class="schedule-header-hour" aria-hidden="true" style=${`left: ${left}%`}>
          ${pad2(tick.hour)}
        </span>
      `;
    });
  }

  /**
   * Subscribe to the same schedule owner the scheduling card writes through, so
   * the execution switch here and the one there are one state, not two.
   */
  private _syncScheduleOwner(): void {
    const hass = this.hass;
    if (!hass) {
      return;
    }

    const owner = getSharedScheduleOwner(hass);
    if (this._scheduleOwner === owner) {
      this._applyScheduleSnapshot(owner.getSnapshot());
      return;
    }

    this._unsubscribeScheduleOwner?.();
    this._scheduleOwner = owner;
    this._unsubscribeScheduleOwner = owner.subscribe((snapshot) => this._applyScheduleSnapshot(snapshot));
  }

  /**
   * Take the owner's latest word. A clock tick hands back the same snapshot,
   * and the normalized model is the same object until the current slot or day
   * moves, so a tick that moved neither writes nothing reactive.
   */
  private _applyScheduleSnapshot(snapshot: ScheduleOwnerSnapshot): void {
    const previous = this._scheduleSnapshot;
    const scheduleChanged = snapshot.schedule !== previous.schedule;
    this._scheduleSnapshot = snapshot;
    if (!this.hideScheduleStrip && (
      scheduleChanged
      || snapshot.loading !== previous.loading
      || snapshot.togglingExecution !== previous.togglingExecution
    )) {
      this.requestUpdate();
    }
    this._renormalizeSchedule();
    if (scheduleChanged && snapshot.schedule !== null) {
      void this._loadForecast();
    }
  }

  /** The zone and locale the pills' schedule is normalized in. */
  private _normalizationKey(): string {
    return `${this._haTimeZone() ?? "UTC"}|${resolveLocale(this.hass)}`;
  }

  /** The schedule on the owner's clock, in the zone and locale the pills are drawn in. */
  private _renormalizeSchedule(): void {
    this._normalizedFor = this._normalizationKey();
    this._normalizedSchedule = this._scheduleOwner?.getNormalized(this._haTimeZone() ?? "UTC", resolveLocale(this.hass))
      ?? EMPTY_NORMALIZED_SCHEDULE;
  }

  /** The forecast, once the schedule has slots to draw it against. */
  private async _loadForecast(): Promise<void> {
    const hass = this.hass;
    if (!hass || !this._scheduleSnapshot.schedule?.slots?.length) {
      return;
    }
    const request = ++this._forecastRequest;
    const forecast = await getSharedHelmanStore(hass).getForecast();
    if (forecast && request === this._forecastRequest && this.hass?.connection === hass.connection) {
      this._forecast = forecast;
    }
  }

  /**
   * The house modes, for the lane above the chart: the same for every day, so
   * read once per connection and with each refresh, not with the days. A read
   * that fails keeps the lane as it was; the inspector works without it.
   */
  private async _loadHouseModes(): Promise<void> {
    const hass = this.hass;
    if (!hass || !this._houseSeriesEnabled()) return;
    this._houseModesConnection = hass.connection;
    const request = ++this._houseModesRequest;
    try {
      const houseModes = await callHelman(hass, "helman/get_house_modes", {});
      if (request === this._houseModesRequest) this._houseModes = houseModes;
    } catch (err) {
      console.error("helman-solar-inspector: failed to load the house modes", err);
    }
  }

  /**
   * Whichever view is on screen, asked for again -- and whatever is not, marked.
   *
   * Both ways in land here: the refresh button, which is a navigation and shows
   * itself (`silent` false), and the announced change, which must not disturb
   * the day the reader is on. What they share is the decision of *which* of the
   * three loads the card owns is worth a round trip. At D or M the day view is
   * not drawn, and asking for a full day of series, actuals and training so
   * that nothing can read it is the request this exists to stop; the day is
   * marked instead, and `_ensureDayLoaded` spends the request when the reader
   * comes back to it.
   *
   * Both request keys are cleared rather than left standing, because they
   * answer "is this the window we asked for" and the answer is still yes -- it
   * is the *contents* that moved. Without this the guard in `_loadSpan` reads
   * the announcement as nothing to do, which is exactly the case that needs the
   * fetch. The pills are keyed the same way and re-read on the next update, but
   * only where they are drawn: `willUpdate` asks that question already.
   */
  private _refreshActiveView(silent: boolean): void {
    // Before the views part: an announcement at D or M must reach the lane the
    // day view comes back with.
    void this._loadHouseModes();
    this._spanRequest.reset();
    this._historyRequest.reset();
    // Past days do not change with a new plan; today's figures do.
    this._dayHistory.refresh(this._todayIso());
    // The neighbours held went stale with the day beside them. The one the
    // window reaches into is on screen, so the day view asks for it again with
    // the day; any other is dropped, to be fetched by the next drag that
    // reaches it -- a refresh asks only for what is drawn.
    this._neighbourRequests.clear();
    this._neighbourFailures.clear();
    const window = this._viewMode === "day" ? this._drawnWindow(this._dayPayloads.get(this._selectedDate) ?? null) : null;
    const side = window === null ? 0 : overhangSide(window);
    const drawnNeighbour = side === 0 ? null : addDays(this._selectedDate, side);
    const kept = [...this._dayPayloads].filter(([date]) => date === this._payloadDate || date === drawnNeighbour);
    if (kept.length !== this._dayPayloads.size) {
      this._dayPayloads = new Map(kept);
    }
    if (this._viewMode === "day") {
      void this._load({ silent });
      if (drawnNeighbour !== null) void this._ensureNeighbourLoaded(drawnNeighbour, true);
      return;
    }
    this._dayStale = true;
    void this._loadSpan(silent);
  }

  private _handleToggleExecution = (event: Event): void => {
    const target = event.currentTarget as unknown as { checked: boolean };
    void this._scheduleOwner?.setExecutionEnabled(target.checked);
  };

  private _renderScheduleBand(payload: InspectorPayload, layout: ChartLayout) {
    return html`
      <helman-solar-schedule-band-strip
        .hass=${this.hass}
        .editorHost=${this._editorHost}
        .date=${payload.date}
        .timeZone=${this._haTimeZone() ?? "UTC"}
        .slotMinutes=${this._slotMinutes}
        .geometry=${this._stripGeometry}
        .selectedMinutes=${this._selectedMinutesModel}
        .hoverMinutes=${this._hoveredMinutes}
        @slot-hover=${this._handleStripHover}
        @slot-tooltip=${this._handleScheduleTooltip}
      ></helman-solar-schedule-band-strip>
    `;
  }

  /** Store the hovered minute at whole-minute resolution, skipping redundant updates. */
  private _setHoverMinutes(minutes: number | null) {
    const next = minutes === null ? null : Math.round(minutes);
    if (this._hoveredMinutes === next) return;
    this._hoveredMinutes = next;
  }

  /**
   * Publish the minute under the pointer, in the popup's own frame.
   *
   * A mouse reports far more often than the screen repaints, and the rows
   * report the minute and the popup as two separate events on one move; both
   * land in the controller's next frame, as one update.
   */
  private _hover(minutes: number | null) {
    // A drag owns the pointer: the hover stands down until it ends.
    if (this._panning) return;
    this._tooltip.inNextFrame(() => this._setHoverMinutes(minutes));
  }

  /** A popup some other element measured, at the viewport point it reported. */
  private _showReported(content: TooltipContent | null, anchor: EventTarget | null) {
    if (content === null || this._panning) {
      this._tooltip.hide();
      return;
    }
    const { x, y, ...body } = content;
    this._tooltip.showAt({ x, y }, body, anchor);
  }

  /** A strip reported the minute under its pointer. */
  private _handleStripHover = (event: CustomEvent<{ minutes: number | null }>): void => {
    this._hover(event.detail?.minutes ?? null);
  };

  /**
   * The day chart's popup, shown off the pointer event it follows: a hover
   * shows it and a tap toggles it -- and the tap that closes it takes the
   * hover band with it.
   */
  private _handleChartTooltip = (event: CustomEvent<DayChartTooltipDetail | null>): void => {
    const detail = event.detail;
    if (detail === null || this._panning) {
      this._tooltip.hide();
    } else if (!detail.tap) {
      this._tooltip.show(detail.event, detail.body);
    } else if (!this._tooltip.toggle(detail.event, detail.body)) {
      this._hover(null);
    }
  };

  /** A strip reported its own popup, already in the shared shape. */
  private _handleStripTooltip = (event: CustomEvent<TooltipContent | null>): void => {
    this._showReported(event.detail ?? null, event.currentTarget);
  };

  /**
   * The schedule band's own popup shape (one row per lane, no actual/forecast
   * duality) mapped onto the shared table -- always the forecast-only layout,
   * same as price's, with the tone class carrying the row's colour.
   */
  private _handleScheduleTooltip = (event: CustomEvent<ScheduleHoverTooltipContent | null>): void => {
    const content = event.detail ?? null;
    this._showReported(
      content === null
        ? null
        : {
            x: content.x,
            y: content.y,
            title: content.title,
            hasActual: false,
            rows: content.rows.map((row) => ({
              label: row.label,
              actual: null,
              forecast: { value: row.value, toneClass: row.toneClass },
            })),
          },
      event.currentTarget,
    );
  };

  /** The shared popup, its two columns captioned actual and forecast. */
  private _renderTooltip() {
    return this._tooltip.render(
      [this._t("bias_correction.inspector.column_actual"), this._t("bias_correction.inspector.column_forecast")],
    );
  }

  /** The two-rail price and money strips. */
  private _renderPriceStrip(payload: DayView) {
    return html`
      <div class="compact-strip-section chart-separator">
        <span class="compact-strip-label">${this._t("bias_correction.inspector.price_strip_compact")}</span>
        <div class="pan-stack">
        <helman-solar-price-strip
          .hass=${this.hass}
          .importColumns=${payload.importPriceColumns}
          .exportColumns=${payload.exportPriceColumns}
          .unit=${payload.priceUnit ?? ""}
          .date=${payload.date}
          .timeZone=${this._haTimeZone() ?? "UTC"}
          .selectedMinutes=${this._selectedMinutesModel}
          .geometry=${this._stripGeometry}
          .hoverMinutes=${this._hoveredMinutes}
          .slotMinutes=${this._slotMinutes}
          .nowMs=${this._nowMs}
          .valueScale=${this._sharedPriceScale}
          @slot-pick=${(event: CustomEvent<SlotPickDetail>) =>
            this._handleStripSlotPick(event)}
          @slot-hover=${this._handleStripHover}
          @slot-tooltip=${this._handleStripTooltip}
        ></helman-solar-price-strip>
        ${this._neighbour === null ? "" : html`
          <helman-solar-price-strip
            class="pan-overlay"
            overlay
            .hass=${this.hass}
            .importColumns=${this._neighbour.view.importPriceColumns}
            .exportColumns=${this._neighbour.view.exportPriceColumns}
            .unit=${this._neighbour.view.priceUnit ?? ""}
            .date=${this._neighbour.view.date}
            .timeZone=${this._haTimeZone() ?? "UTC"}
            .geometry=${this._neighbour.stripGeometry}
            .slotMinutes=${this._neighbour.slotMinutes}
            .nowMs=${this._nowMs}
            .valueScale=${this._sharedPriceScale}
          ></helman-solar-price-strip>
        `}
        </div>
      </div>
    `;
  }

  /** The money rails, split out so `hide_money_strip` can drop them alone. */
  private _renderMoneyStrip(payload: InspectorPayload) {
    return html`
      <div class="compact-strip-section chart-separator">
        <span class="compact-strip-label">${this._t("bias_correction.inspector.money_strip_compact")}</span>
        <div class="pan-stack">
        <helman-solar-money-strip
          .hass=${this.hass}
          .moneyActual=${payload.series.moneyActual}
          .moneyForecast=${payload.series.moneyForecast}
          .currency=${currencyFromPriceUnit(payload.priceUnit)}
          .date=${payload.date}
          .timeZone=${this._haTimeZone() ?? "UTC"}
          .selectedMinutes=${this._selectedMinutesModel}
          .geometry=${this._stripGeometry}
          .hoverMinutes=${this._hoveredMinutes}
          .slotMinutes=${this._slotMinutes}
          .nowMs=${this._nowMs}
          .valueScale=${this._sharedMoneyScale}
          @slot-pick=${(event: CustomEvent<SlotPickDetail>) =>
            this._handleStripSlotPick(event)}
          @slot-hover=${this._handleStripHover}
          @slot-tooltip=${this._handleStripTooltip}
        ></helman-solar-money-strip>
        ${this._neighbour === null ? "" : html`
          <helman-solar-money-strip
            class="pan-overlay"
            overlay
            .hass=${this.hass}
            .moneyActual=${this._neighbour.view.series.moneyActual}
            .moneyForecast=${this._neighbour.view.series.moneyForecast}
            .currency=${currencyFromPriceUnit(this._neighbour.view.priceUnit)}
            .date=${this._neighbour.view.date}
            .timeZone=${this._haTimeZone() ?? "UTC"}
            .geometry=${this._neighbour.stripGeometry}
            .slotMinutes=${this._neighbour.slotMinutes}
            .nowMs=${this._nowMs}
            .valueScale=${this._sharedMoneyScale}
          ></helman-solar-money-strip>
        `}
        </div>
      </div>
    `;
  }

  /** Resolve a strip click to the slot it lands in, or clear the selection. */
  private _handleStripSlotPick(event: CustomEvent<SlotPickDetail>) {
    const minutes = event.detail?.minutes ?? null;
    if (minutes === null) {
      this._deselectSlot();
      return;
    }
    this._selectSlot(
      this._slotLabelForMinutes(minutes),
      event.detail?.mode ?? "replace",
    );
  }

  /** The slot the detail panel and training table follow. */
  private get _selectedSlot(): string | null {
    return this._slotSelection.focusSlot;
  }

  /**
   * The day's impact slots in chronological order — the selection's universe.
   * Always on the active slot width, so a selection can never hold a slot the
   * charts aren't drawing.
   */
  /**
   * Every slot of the day, in chronological order. The day's grid, not a
   * summary of what happens to have data.
   *
   * Deliberately not derived from any series, though it once was. Impact is
   * built per *forecast* slot, and the forecast no longer necessarily spans the
   * day: it is read back from Helman's own recorded entity, so a restart at
   * noon leaves the morning without one. Selecting from impact made those slots
   * silently unclickable -- `applySlotSelection` drops a click on a slot it
   * does not recognise, so the selection just stayed put.
   *
   * Widening it to "impact plus actuals" fixed that case and left the rule
   * wrong: a slot is selectable because it is a slot of the day, not because
   * some series reaches it. A reader clicks a gap precisely to ask what is in
   * it, and the detail panel answers that honestly with dashes.
   */
  private _orderedSlots(_payload: InspectorPayload | null): string[] {
    const width = this._slotMinutes;
    if (!(width > 0)) return [];
    const slots: string[] = [];
    for (let minutes = 0; minutes < 24 * 60; minutes += width) {
      slots.push(minutesToSlot(minutes));
    }
    return slots;
  }

  private _selectSlot(
    slot: string,
    mode: SlotSelectionMode = "replace",
  ) {
    this._applySelection(applySlotSelection({
      orderedSlots: this._orderedSlots(null),
      selection: this._slotSelection,
      target: slot,
      mode,
    }));
  }

  private _deselectSlot() {
    this._applySelection(EMPTY_SLOT_SELECTION);
  }

  /** Commit a selection and re-derive everything that hangs off the focus slot. */
  private _applySelection(next: SlotSelectionState) {
    if (next === this._slotSelection) {
      return;
    }
    const focusChanged = next.focusSlot !== this._slotSelection.focusSlot;
    this._slotSelection = next;
    if (focusChanged) {
      this._selectedTrainingDate = next.focusSlot === null
        ? null
        : this._resolveSelectedTrainingDate(next.focusSlot);
      // The contribution table's open state is the reader's to keep: once it is
      // expanded, moving to another slot swaps the rows underneath rather than
      // folding it shut and making them re-open it every slot.
    }
  }

  /**
   * The selection, narrowed to slots of the day's own grid, in chronological
   * order.
   *
   * Narrowed against `_orderedSlots`, not `series.impact`: a slot belongs to the
   * day because the day has that slot, not because some series reaches it. Past
   * a few days back the forecast curve — and with it impact — is gone (the
   * recorded entity is purged), but the per-slot training contributions are
   * keyed by slot-of-day and are there for every date. Filtering on impact hid
   * the whole slot detail, the contribution table included, on exactly the days
   * a reader opens to see what a slot contributed to the fit.
   */
  private _selectedSlotsIn(_payload: InspectorPayload): string[] {
    const available = new Set(this._orderedSlots(null));
    return this._slotSelection.selectedSlots.filter((slot) => available.has(slot));
  }

  /**
   * The switch entities the house-composition panel draws a live badge for,
   * bubbled up so the card at the top can watch them. This is the inspector's
   * own contribution to the watch set — the ids come from the payload, not from
   * the schedule band — and without it, toggling one of these appliances
   * anywhere else in Home Assistant would leave its badge stale indefinitely.
   *
   * Taken from the *unfiltered* breakdown, not from the `wh > 0` subset
   * `renderHouseBreakdown` draws: the backend's consumer roster is built from
   * config and takes no date, so the unfiltered set is the same on every day,
   * while the rendered subset is not. Dispatching the rendered subset would make
   * the card's union grow as the user pages through days.
   */
  private _emitWatchedEntities(payload: InspectorPayload) {
    const ids = new Set<string>();
    for (const point of payload.series.houseActualBreakdown) {
      for (const appliance of point.appliances) {
        if (appliance.switchEntityId) ids.add(appliance.switchEntityId);
      }
    }
    dispatchWatchedEntities(this, "house-breakdown", [...ids]);
  }

  /**
   * Fetch the selected day.
   *
   * `silent` is the difference between a navigation and a background refresh.
   * A navigation is *asked for*: blanking the card and saying "loading" is the
   * honest answer, because what is drawn is about to be a different day. A
   * refresh is not asked for -- it happens because the backend re-planned --
   * so it must leave the day, the selection and the scroll position alone and
   * swap the payload underneath only once the new one has arrived.
   */
  private async _load(options: { silent?: boolean } = {}) {
    if (!this.hass) return;
    if (!this._selectedDate) {
      this._selectedDate = this._todayIso();
    }
    const silent = options.silent === true;
    const requestedDate = this._selectedDate;
    const request = this._dayRequest.begin(requestedDate);
    if (request === null) return;
    // A quiet read of the day still on its way is older than this one.
    this._neighbourRequests.delete(requestedDate);
    this._error = "";
    if (!silent) {
      // The previous payload is kept rather than nulled: `_renderBody` still
      // draws it, dimmed, under the loading overlay, instead of the card
      // collapsing and re-expanding around the request.
      this._loading = true;
    }
    try {
      const payload = await callHelman(this.hass, "helman/solar_bias/inspector", { date: requestedDate });
      if (this._dayRequest.isCurrent(request) && requestedDate === this._selectedDate) {
        // Cleared here rather than on the way out: a request dropped as a
        // duplicate or one that fails leaves the day owed, so returning to it
        // asks again instead of drawing what the announcement superseded.
        this._dayStale = false;
        this._dayPayloads = new Map(this._dayPayloads).set(requestedDate, payload);
        this._showDayPayload(payload, requestedDate);
      }
    } catch (err: any) {
      if (this._dayRequest.isCurrent(request) && requestedDate === this._selectedDate) {
        this._error = err?.message || this._t("bias_correction.inspector.load_failed");
      }
    } finally {
      // Also when the month or the year has moved the selection meanwhile: a key
      // left pending would refuse the next read of this day.
      if (this._dayRequest.isCurrent(request)) {
        this._loading = false;
        this._dayRequest.reset();
      }
      this.requestUpdate();
    }
  }

  /**
   * Make a payload at hand the day the view draws -- one `_load` fetched, or a
   * neighbour a drag handed the majority to.
   */
  private _showDayPayload(payload: InspectorPayload, date: string) {
    this._payloadDate = date;
    this._emitWatchedEntities(payload);
    void this._loadTrainingExplainability(payload.trainedAt);
    this._payloadRange = payload.range;
    // Pinned before the first range was known, it may reach past the last day.
    if (this._window !== null && this._dayIsReachable(date)) {
      this._window = clampWindow(this._window, date, this._dayRange);
    }
    // A day drawn from hourly statistics has nothing finer to show, so the
    // width comes down to what the data is. Through `_setSlotMinutes` rather
    // than by assignment, so the selection is re-gridded onto the coarser
    // grid the same way a manual press does it -- otherwise a selection
    // carried in from a 15-minute day would point at slots this day has no
    // columns for.
    if (payloadGranularity(payload) > this._slotMinutes) {
      this._setSlotMinutes(payloadGranularity(payload));
    }
    const reconciled = reconcileSlotSelection(
      this._orderedSlots(null),
      this._slotSelection,
    );
    this._slotSelection = reconciled;
    this._selectedTrainingDate = this._resolveSelectedTrainingDate(reconciled.focusSlot, date);
    // Only the day and its two neighbours are ever worth holding.
    const kept = [...this._dayPayloads].filter(([key]) => Math.abs(daysBetween(date, key)) <= 1);
    if (kept.length !== this._dayPayloads.size) {
      this._dayPayloads = new Map(kept);
    }
  }

  /**
   * Fetch a neighbouring day for the window to draw, quietly.
   *
   * No loading overlay and no error note: the view must not wait on it, and
   * until it lands its part of the window simply draws empty. A refresh forgets
   * the reads on their way, so an answer from before it is dropped rather than
   * parked beside the refreshed day; `force` is the refresh asking again for a day
   * already held.
   */
  private async _ensureNeighbourLoaded(date: string, force = false): Promise<void> {
    const hass = this.hass;
    if (!hass || this._neighbourRequests.has(date) || this._neighbourFailures.has(date)
      || (!force && this._dayPayloads.has(date))
      || !this._dayIsReachable(date)) {
      return;
    }
    const request = Symbol();
    const isCurrent = () => this._neighbourRequests.get(date) === request;
    this._neighbourRequests.set(date, request);
    try {
      const payload = await callHelman(hass, "helman/solar_bias/inspector", { date });
      if (!isCurrent() || Math.abs(daysBetween(this._selectedDate, date)) > 1) {
        return;
      }
      this._dayPayloads = new Map(this._dayPayloads).set(date, payload);
      // A drag that already passed the majority to this day was held on the
      // old one only for the want of it. No other window hands the day over.
      if (this._frameDrag !== null) {
        this._applyFrameDrag();
      } else if (this._panning || date === this._awaitedDay) {
        this._awaitedDay = null;
        this._followMajorityDay();
      }
    } catch {
      // The overhang stays empty; the next drag, change of day or press of the
      // window control that reaches it asks again.
      if (!isCurrent()) return;
      this._neighbourFailures.add(date);
      if (date === this._awaitedDay) this._awaitedDay = null;
    } finally {
      if (isCurrent()) this._neighbourRequests.delete(date);
    }
  }

  /**
   * A drag has moved the window: hand the selection to whichever day now covers
   * most of it, and fetch the neighbour it reaches into.
   *
   * The handover changes no load: the day is taken from what is at hand, and a
   * day that has not arrived yet keeps the selection where it is until it does.
   * The window is re-expressed in the new day's frame and keeps its length.
   */
  private _followMajorityDay() {
    const window = this._window;
    if (window === null || this._viewMode !== "day") return;
    const offset = majorityDayOffset(window);
    const date = addDays(this._selectedDate, offset);
    const cached = offset === 0 ? undefined : this._dayPayloads.get(date);
    // A day with nothing to draw is held off like one not loaded yet: handing
    // it the selection would blank the chart under the pointer.
    const payload = cached !== undefined && dayHasSeries(cached, this.houseFocus) ? cached : undefined;
    if (payload !== undefined) {
      // A load of the day being left is moot now, and must not stay keyed as
      // in flight: coming back to that day would then never ask for it. Its
      // spinner goes with it, and the copy of that day it was replacing is
      // dropped rather than drawn stale beside this one -- the overhang asks
      // for it afresh.
      if (this._dayRequest.pending) {
        this._dayRequest.reset();
        this._loading = false;
        const payloads = new Map(this._dayPayloads);
        payloads.delete(this._selectedDate);
        this._dayPayloads = payloads;
      }
      this._selectedDate = date;
      // The failed read of the day left behind says nothing about this one.
      this._error = "";
      this._window = clampWindow(shiftWindow(window, -offset), date, this._dayRange);
      this._showDayPayload(payload, date);
      // A drag in progress carries on from here, in the new day's frame.
      const press = this._press;
      if (press?.pan) {
        press.pan.anchorCentre = (this._window.startMinutes + this._window.endMinutes) / 2;
        press.pan.anchorX = press.lastX;
      }
    }
    const side = overhangSide(this._window!);
    if (side !== 0) {
      void this._ensureNeighbourLoaded(addDays(this._selectedDate, side));
    }
  }

  /** Pin the window, held on the selected day and inside the days navigation can reach. */
  private _pinWindow(window: DayWindow) {
    this._window = clampWindow(holdSelectedDay(window), this._selectedDate, this._dayRange);
  }

  /** The drag's own way of moving the window: only it may take the selected day along. */
  private _dragWindow(window: DayWindow) {
    this._window = clampWindow(window, this._selectedDate, this._dayRange);
    this._followMajorityDay();
  }

  /**
   * The window's frame, dragged on the ribbon.
   *
   * The ribbon moves the frame itself, any distance; the chart goes along as
   * long as it holds the days under it. Where the frame is dropped decides the
   * day: the one covering most of the window is selected, and loaded where it
   * is not at hand, unless the card is still following.
   */
  private readonly _handleRibbonFrame = (event: CustomEvent<RibbonFrameDetail>): void => {
    const detail = event.detail;
    if (this._frameDrag === null) {
      this._awaitedDay = null;
      this._neighbourFailures.clear();
    }
    const from = this._frameDrag?.from ?? {
      date: this._selectedDate,
      follow: this._follow,
      resumeFollow: this._resumeFollow,
      sunFit: this._sunFit,
      minutes: this._windowMinutes,
      window: this._window,
    };
    if (detail.phase === "cancel") {
      this._frameDrag = null;
      this._follow = from.follow;
      this._resumeFollow = from.resumeFollow;
      this._sunFit = from.sunFit;
      this._windowMinutes = from.minutes;
      this._window = from.window;
      this._selectDay(from.follow ? this._todayIso() : from.date);
      return;
    }
    this._frameDrag = { detail, from };
    this._applyFrameDrag();
    if (detail.phase === "drop") {
      this._frameDrag = null;
      this._settleFrame(detail);
    }
  };

  /** Take the chart to the dragged frame, if it holds the days it covers. */
  private _applyFrameDrag(): void {
    const { detail: { part, date, window }, from } = this._frameDrag!;
    const minutes = window.endMinutes - window.startMinutes;
    const here = shiftWindow(window, daysBetween(this._selectedDate, date));
    this._spotMinutes = null;
    // Its right edge leaves a following window its start, and following on. One
    // held at the end of the range would start elsewhere at this length: it stops.
    if (part === "end" && from.follow && this._followingWindow(minutes).startMinutes === here.startMinutes) {
      this._follow = true;
      this._resumeFollow = from.resumeFollow;
      this._window = null;
      this._setLength(minutes, here);
      return;
    }
    // Pinned where it is drawn, for as long as the chart can not go along.
    this._window ??= this._currentWindow();
    if (part !== "end" || from.follow) this._follow = this._resumeFollow = false;
    this._sunFit = false;
    this._windowMinutes = minutes;
    const missing = windowDayOffsets(here).filter((offset) => !this._dayPayloads.has(addDays(this._selectedDate, offset)));
    if (missing.length === 0) {
      this._dragWindow(here);
      return;
    }
    for (const offset of missing) {
      if (Math.abs(offset) === 1) void this._ensureNeighbourLoaded(addDays(this._selectedDate, offset));
    }
  }

  /** The frame was dropped: the window stays there, on the day it covers most of. */
  private _settleFrame({ part, date, window }: RibbonFrameDetail): void {
    if (this._follow && part === "end") return;
    // On the grid the chart draws now: a day under the frame may have made it coarser than the drag began on.
    const here = clampWindow(
      snapWindow(shiftWindow(window, daysBetween(this._selectedDate, date)), this._slotMinutes), this._selectedDate, this._dayRange,
    );
    const offset = majorityDayOffset(here);
    this._window = shiftWindow(here, -offset);
    this._selectDay(addDays(this._selectedDate, offset));
  }

  /** Select a day without moving the window: drawn from what is at hand, or loaded. */
  private _selectDay(date: string): void {
    if (date === this._selectedDate) return;
    this._error = "";
    this._selectedDate = date;
    const payload = this._dayPayloads.get(date);
    if (payload === undefined || this._dayStale || this._dayRequest.pending) this._ensureDayLoaded();
    else this._showDayPayload(payload, date);
  }

  /** Whatever the reader presses after a drag, the day that drag still waits for no longer takes over. */
  private readonly _handleClickCapture = (): void => {
    // Not the click the drag's own release makes.
    if (!this._suppressClick) this._awaitedDay = null;
  };

  /**
   * A press on the day view: the primary button, or one finger. It is only a
   * press so far -- it becomes a drag once it travels sideways, and otherwise
   * stays the click that selects a slot.
   */
  private readonly _handlePanPointerDown = (event: PointerEvent): void => {
    this._suppressClick = false;
    const touch = event.pointerType === "touch";
    if (this._press !== null || (touch ? !event.isPrimary : event.button !== 0)) {
      return;
    }
    this._press = {
      pointerId: event.pointerId,
      touch,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      pan: null,
    };
    window.addEventListener("pointermove", this._handlePanPointerMove);
    window.addEventListener("pointerup", this._handlePanPointerUp);
    window.addEventListener("pointercancel", this._handlePanPointerUp);
  };

  /**
   * The pressed pointer moved. A finger that sets off upright is a page scroll
   * and is let go; anything past the threshold sideways is a drag, applied at
   * most once a frame.
   */
  private readonly _handlePanPointerMove = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId) {
      return;
    }
    // A mouse moving with no button down was released where this never heard
    // of it: the press is over.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      this._handlePanPointerUp(event);
      return;
    }
    press.lastX = event.clientX;
    if (press.pan === null) {
      const dx = Math.abs(event.clientX - press.startX);
      const dy = Math.abs(event.clientY - press.startY);
      if (press.touch && dy > PAN_THRESHOLD_PX && dy >= dx) {
        this._endPress();
        return;
      }
      if (dx <= PAN_THRESHOLD_PX || !this._beginPan(press)) {
        return;
      }
    }
    event.preventDefault();
    if (this._panFrame === 0) {
      this._panFrame = requestAnimationFrame(() => {
        this._panFrame = 0;
        this._applyPan();
      });
    }
  };

  /** The drag ends where it is dropped, its start snapped to the slot grid. */
  private readonly _handlePanPointerUp = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId) {
      return;
    }
    if (press.pan !== null) {
      if (event.type === "pointerup") press.lastX = event.clientX;
      this._applyPan();
      if (this._window !== null) {
        this._dragWindow(snapWindow(this._window, this._slotMinutes));
        this._revealInRibbon(true);
        const majority = addDays(this._selectedDate, majorityDayOffset(this._window));
        this._awaitedDay = this._neighbourRequests.has(majority) ? majority : null;
      }
      // Only the click this release produces, dispatched in the same task: a
      // touch drag produces none, and a later click must not be swallowed.
      this._suppressClick = true;
      setTimeout(() => { this._suppressClick = false; });
    }
    this._endPress();
  };

  /** After a drag, the click its release produces must not select a slot. */
  private readonly _handlePanClickCapture = (event: Event): void => {
    if (!this._suppressClick) return;
    this._suppressClick = false;
    event.stopPropagation();
    event.preventDefault();
  };

  /**
   * Turn the press into a drag: pin the window where it is drawn, take the
   * plot's width on screen off the layout, and hide the hover.
   */
  private _beginPan(press: PanPress): boolean {
    const layout = this._layout;
    const chart = this.renderRoot.querySelector<HTMLElement>("helman-solar-day-chart");
    const renderedWidth = chart?.getBoundingClientRect().width ?? 0;
    if (layout === null || renderedWidth <= 0 || this._viewMode !== "day") {
      return false;
    }
    const window = { startMinutes: layout.dayStartMinutes, endMinutes: layout.dayEndMinutes };
    press.pan = {
      anchorCentre: (window.startMinutes + window.endMinutes) / 2,
      anchorX: press.startX,
      plotPx: (layout.plotWidth * renderedWidth) / layout.width,
    };
    this._stopFollowing(window);
    this._awaitedDay = null;
    this._panning = true;
    this._hoveredMinutes = null;
    this._tooltip.hide();
    this._neighbourFailures.clear();
    try {
      this.renderRoot.querySelector(".pan-surface")?.setPointerCapture(press.pointerId);
    } catch {
      // A pointer the browser no longer tracks has nothing to capture.
    }
    // Fetched as the drag sets off, towards the side it is heading.
    void this._ensureNeighbourLoaded(addDays(this._selectedDate, press.lastX < press.startX ? 1 : -1));
    return true;
  }

  /** Move the window to where the pointer has dragged it, in the selected day's frame. */
  private _applyPan() {
    const press = this._press;
    const pan = press?.pan;
    const window = this._window;
    if (!press || !pan || window === null) return;
    const width = window.endMinutes - window.startMinutes;
    const centre = pan.anchorCentre - (press.lastX - pan.anchorX) * (width / pan.plotPx);
    this._dragWindow(windowAround(centre, width));
  }

  /** Let go of the press, whether it ended as a click, a drag or a scroll. */
  private _endPress() {
    cancelAnimationFrame(this._panFrame);
    this._panFrame = 0;
    this._press = null;
    this._panning = false;
    window.removeEventListener("pointermove", this._handlePanPointerMove);
    window.removeEventListener("pointerup", this._handlePanPointerUp);
    window.removeEventListener("pointercancel", this._handlePanPointerUp);
  }

  /**
   * Fill the past days of the calendar with what was measured for them.
   *
   * The schedule and the forecast only reach forward, so without this every
   * pill of a past week would be a bare label — the calendar would be a picker
   * and stop being a comparison. One backend read covers the whole window:
   * asking for an inspector day per pill would be a full day of actuals,
   * forecast history and training for three numbers each.
   *
   * Keyed by the window, so paging is one request and clicking a pill inside
   * it is none.
   */
  private async _loadDayAggregates(start: string, end: string) {
    // No connection yet: decide nothing, so the window is still fetched once
    // `hass` arrives. This is the one branch that must not stamp the key.
    if (!this.hass) {
      return;
    }
    // Never ask past today: nothing after it has been measured, so the days
    // beyond are always an empty answer. Clamped in the key, so a range that
    // only widens ahead asks for nothing again.
    const floor = this._viewMode === "day" ? this._dayRange?.minDate : this._spanRange?.minDate;
    if (floor && start < floor) start = floor;
    const measuredEnd = end > this._todayKey ? this._todayKey : end;
    // The house focus asks for a field the plain pills do not, so it is part of
    // what the answer is for.
    const key = `${start}..${measuredEnd}${this.houseFocus ? ":house" : ""}`;
    const request = this._historyRequest.begin(key);
    if (request === null) return;
    this._historyDays = this._historyDays.filter((day) => day.dayKey >= start && day.dayKey <= end);
    if (start > measuredEnd) {
      // A window that begins after today has no measured days; one that begins
      // today has, up to now. Clearing keeps past measurements from lingering;
      // Lit drops the assignment on `===` once the constant is already in place.
      this._historyDays = EMPTY_HISTORY_DAYS;
      return;
    }
    try {
      const result = await fetchDayAggregates(this.hass, {
        start_date: start,
        end_date: measuredEnd,
        ...(this.houseFocus ? { house_forecast: true } : {}),
      });
      if (!this._historyRequest.isCurrent(request)) {
        return;
      }
      this._historyDays = buildHistoryDaysFromAggregates((result?.days ?? []).filter((day) => day.date >= start && day.date <= measuredEnd));
    } catch {
      // Keep overlapping measurements available if the replacement read fails.
    }
    this.requestUpdate();
  }

  /**
   * A day pill was pressed. What that means depends on what the chart is
   * drawing, and in no case is it a change of granularity.
   *
   * At D the columns *are* these days, so the press is the column press: it
   * picks the bucket the panel describes, exactly as clicking the column does.
   * In the day view there is no column for a day, and the press simply opens it:
   * in the calendar, by keyboard on the ribbon, or with the house in focus there.
   */
  private _handleDayPillSelect = (event: CustomEvent<DayPillSelectDetail>) => {
    event.stopPropagation();
    if (this._correlatedRow() === "day") {
      this._pickBucket(event.detail.date);
      return;
    }
    this._calendarSelection = event.detail.date;
    this._goToDay(event.detail.date);
  };

  private _selectTrainingDate(date: string) {
    this._selectedTrainingDate = date;
    this._goToDay(date);
  }

  private _syncChartResizeObserver() {
    // The aggregate chart's frame, or the day chart: either spans the card.
    const chartWrap = this.renderRoot.querySelector<HTMLElement>(".chart-wrap, helman-solar-day-chart");
    if (!chartWrap) {
      this._disconnectChartResizeObserver();
      return;
    }
    if (chartWrap === this._observedChartWrap) {
      return;
    }
    this._disconnectChartResizeObserver();
    this._observedChartWrap = chartWrap;
    this._chartResizeObserver = new ResizeObserver(() => this._updateChartWidth(chartWrap));
    this._chartResizeObserver.observe(chartWrap);
    this._updateChartWidth(chartWrap);
  }

  private _disconnectChartResizeObserver() {
    this._chartResizeObserver?.disconnect();
    this._chartResizeObserver = null;
    this._observedChartWrap = null;
  }

  private _updateChartWidth(chartWrap: HTMLElement) {
    // No floor: the viewBox is the card's width, so a unit is a pixel on every
    // row. A floored viewBox either spills past a narrow card or, squeezed to
    // fit under a fixed CSS height, letterboxes -- both break the stack's
    // one-hour-one-column alignment and gap the "now" line between rows.
    const width = Math.round(chartWrap.clientWidth || chartWrap.getBoundingClientRect().width);
    if (width > 0 && Math.abs(width - this._chartWidth) > 1) {
      this._chartWidth = width;
    }
  }

  private _resolveSelectedTrainingDate(
    slot: string | null,
    preferredDate: string | null = this._selectedDate,
  ) {
    const trainingSlot = findTrainingSlot(this._shownExplainability, slot);
    return resolveSelectedTrainingDate(
      trainingSlot?.rows ?? [],
      preferredDate,
      this._selectedTrainingDate,
    );
  }

  /** `_trainingExplainability` while the day drawn has a profile it explains; null otherwise. */
  private get _shownExplainability(): TrainingExplainability | null {
    return this._payload?.availability.hasProfile ? this._trainingExplainability : null;
  }

  /**
   * Read the explainability of the model a day was drawn with, when it is not
   * the one already held. Every day names its model's `trainedAt`, so moving
   * between days asks for nothing; a retrain shows up as a new `trainedAt` on
   * the next day load. The store keeps the answer per `trainedAt`, so the
   * object handed down keeps its identity between loads.
   */
  private async _loadTrainingExplainability(trainedAt: string | null) {
    if (trainedAt === this._explainabilityTrainedAt || !this.hass) return;
    this._explainabilityTrainedAt = trainedAt;
    this._trainingExplainability = null;
    if (trainedAt === null) return;
    try {
      const explainability = await getSharedHelmanStore(this.hass).getTrainingExplainability(trainedAt);
      if (trainedAt !== this._explainabilityTrainedAt) return;
      this._trainingExplainability = explainability;
      this._selectedTrainingDate = this._resolveSelectedTrainingDate(this._selectedSlot);
    } catch {
      // The panels say there is no explainability; the next day load asks again.
      if (trainedAt === this._explainabilityTrainedAt) this._explainabilityTrainedAt = null;
    }
  }

  /** Today's day key in the time zone this card reads dates in. See `shared/time/day-key`. */
  private _todayIso() {
    return todayKey(this._haTimeZone());
  }

  private _parseIsoDate(value: string): { year: number; month: number; day: number } {
    return navigationParseOrToday(value, this._todayIso());
  }

  private _formatDay(value: string) {
    const parsed = this._parseIsoDate(value);
    return new Date(
      Date.UTC(parsed.year, parsed.month - 1, parsed.day, 12),
    ).toLocaleDateString(undefined, {
      timeZone: "UTC",
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }

  private _haTimeZone(): string | undefined {
    return this._payload?.timezone ?? this.hass?.config?.time_zone;
  }

  /**
   * The slot of the day a pointer minute falls in, as an `HH:MM` label.
   *
   * This used to snap to the nearest *impact* slot, which was invisible while
   * impact spanned every day whole. It does not any more -- impact is built per
   * forecast slot, and the forecast is read back from Helman's own recorded
   * entity, so a restart at noon leaves the morning without one. Snapping then
   * collapsed every morning click onto the first slot that had impact: clicking
   * 07:00, 08:00 or 09:00 all selected 09:30, which reads as "selection is
   * stuck on the current slot".
   *
   * A pointer minute already names its slot; nothing needs to be searched for.
   */
  private _slotLabelForMinutes(minutes: number): string {
    const width = this._slotMinutes > 0 ? this._slotMinutes : 15;
    const start = Math.floor(minutes / width) * width;
    return formatClock(start);
  }

  /** `_t` as a stable function reference, for components taking a localizer. */
  private _localize: LocalizeFunction = (key: string, values?: Record<string, string | number>) => this._t(key, values);

  private _t(key: string, values?: Record<string, string | number>): string {
    return (this.hass ? getLocalizeFunction(this.hass) : this._fallbackLocalize)(key, values);
  }

}

declare global {
  interface HTMLElementTagNameMap {
    "helman-solar-inspector": HelmanSolarInspector;
  }
}

if (!customElements.get("helman-solar-inspector")) {
  customElements.define("helman-solar-inspector", HelmanSolarInspector);
}
