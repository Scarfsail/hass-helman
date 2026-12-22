import { addDays, daysBetween } from "../shared/time/day-key";
import { DAY_SOURCES, type DaySource, type SocBounds, type SolarInspectorDayPill } from "./day-pill-model";
import { MINUTES_PER_DAY, type DayWindow } from "./inspector-day-model";
import { MIN_WINDOW_MINUTES } from "./pan-window";

/**
 * Where things stand on the day ribbon: one time scale from the first day
 * navigation reaches to the last, every day an equally wide cell and an hour a
 * 24th of it -- also on the days the clock changes. Pure, in pixels of the
 * scrolled content and minutes of a day.
 */

/** Below this width the ribbon is a phone's: its days have the width the card sets. */
const NARROW_RIBBON_PX = 480;
/** The card's `phone_day_width`. */
export const PHONE_DAY_PX = { min: 48, max: 160, default: 72 } as const;
const DAYS_ACROSS = 8;
/** Room for "Tomorrow 12.3". */
const MIN_DAY_PX = 104;

export interface RibbonGeometry {
  minDate: string;
  maxDate: string;
  /** The width of the visible part. */
  viewport: number;
  dayWidth: number;
  /** One grip's width, free at both ends of the content. It is also how much of yesterday shows on opening. */
  gutter: number;
  /** Where the first day's midnight stands. */
  originX: number;
  /** The content's whole width. */
  width: number;
  /** The scroll position the ribbon opens at. */
  openingX: number;
}

/** The part of the ribbon two dates span, both included. */
export interface DaySpan {
  first: string;
  last: string;
}

/** A day's width; `phoneDayWidth` is the card option as it was written, which may be anything. */
export function ribbonDayWidth(viewport: number, phoneDayWidth: unknown): number {
  if (viewport >= NARROW_RIBBON_PX) return Math.max(MIN_DAY_PX, Math.floor(viewport / DAYS_ACROSS));
  return typeof phoneDayWidth !== "number" || Number.isNaN(phoneDayWidth)
    ? PHONE_DAY_PX.default
    : Math.round(Math.max(PHONE_DAY_PX.min, Math.min(PHONE_DAY_PX.max, phoneDayWidth)));
}

/**
 * The ribbon opens with today at its left, so a forecast too short to fill the
 * rest leaves room after it. One that ends today opens with today at its right,
 * and leaves the room before its first day.
 */
export function ribbonGeometry(
  minDate: string,
  maxDate: string,
  today: string,
  viewport: number,
  gutter: number,
  endsToday: boolean,
  phoneDayWidth?: unknown,
): RibbonGeometry {
  const dayWidth = ribbonDayWidth(viewport, phoneDayWidth);
  const days = (daysBetween(minDate, maxDate) + 1) * dayWidth + gutter;
  const originX = endsToday ? Math.max(gutter, viewport - days) : gutter;
  const openingX = endsToday ? originX + days - viewport : daysBetween(minDate, today) * dayWidth;
  return {
    minDate, maxDate, viewport, dayWidth, gutter, originX, openingX,
    width: Math.max(originX + days, openingX + viewport),
  };
}

/** Where a minute of a day stands; the minute may lie outside that day. */
export function ribbonX(geometry: RibbonGeometry, date: string, minutes = 0): number {
  return geometry.originX + (daysBetween(geometry.minDate, date) + minutes / MINUTES_PER_DAY) * geometry.dayWidth;
}

/** The day at `x`, held inside the ribbon. */
export function ribbonDayAt(geometry: RibbonGeometry, x: number): string {
  const day = addDays(geometry.minDate, Math.floor((x - geometry.originX) / geometry.dayWidth));
  return day < geometry.minDate ? geometry.minDate : day > geometry.maxDate ? geometry.maxDate : day;
}

/** A time on the ribbon: a day, and the minutes from its midnight. */
export interface RibbonSpot {
  date: string;
  minutes: number;
}

/**
 * The time at `x`, or null beside the days. A grip's width past either end
 * still counts as that end, since that is where a grip stands there.
 */
export function ribbonSpotAt(geometry: RibbonGeometry, x: number): RibbonSpot | null {
  const { originX, gutter, minDate, maxDate, dayWidth } = geometry;
  if (x < originX - gutter || x > ribbonX(geometry, maxDate, MINUTES_PER_DAY) + gutter) return null;
  const date = ribbonDayAt(geometry, x);
  const minutes = ((x - originX) / dayWidth - daysBetween(minDate, date)) * MINUTES_PER_DAY;
  return { date, minutes: Math.max(0, Math.min(MINUTES_PER_DAY, minutes)) };
}

/** The days with any part between `left` and `right`, or null where there are none. */
function daysBetweenX(geometry: RibbonGeometry, left: number, right: number): DaySpan | null {
  const end = ribbonX(geometry, geometry.maxDate, MINUTES_PER_DAY);
  if (right <= geometry.originX || left >= end || right <= left) return null;
  // The right edge itself belongs to the day before it.
  return { first: ribbonDayAt(geometry, left), last: ribbonDayAt(geometry, right - 0.5) };
}

/** The days in view by more than the sliver the ribbon opens with. */
export function daysInView(geometry: RibbonGeometry, scrollX: number): DaySpan | null {
  // A pixel of slack: the browser rounds a scroll position.
  const sliver = geometry.gutter + 1;
  return daysBetweenX(geometry, scrollX + sliver, scrollX + geometry.viewport - sliver);
}

/** The days worth having in the page: within one viewport of the visible part. */
export function daysToRender(geometry: RibbonGeometry, scrollX: number): DaySpan | null {
  return daysBetweenX(geometry, scrollX - geometry.viewport, scrollX + 2 * geometry.viewport);
}

/** A scroll position the content has. */
function clampScroll(geometry: RibbonGeometry, x: number): number {
  return Math.max(0, Math.min(x, geometry.width - geometry.viewport));
}

/**
 * The scroll position that keeps what is on screen in place when the ribbon is
 * measured anew: the first range arriving, or another width.
 */
export function keepScroll(from: RibbonGeometry, scrollX: number, to: RibbonGeometry): number {
  if (from.minDate === to.minDate && from.dayWidth === to.dayWidth && from.originX === to.originX && from.viewport === to.viewport) {
    return scrollX;
  }
  if (from.viewport !== to.viewport && Math.abs(scrollX - from.openingX) <= 1) return to.openingX;
  const day = ribbonDayAt(from, scrollX + from.dayWidth - 1);
  return clampScroll(to, ribbonX(to, day) - (ribbonX(from, day) - scrollX));
}

/** The least scrolling that brings `left` to `right` into view, with a grip's width beside it. */
export function revealScroll(geometry: RibbonGeometry, scrollX: number, left: number, right: number): number {
  const from = left - geometry.gutter;
  const to = right + geometry.gutter;
  if (from >= scrollX - 1 && to <= scrollX + geometry.viewport + 1) return scrollX;
  return clampScroll(geometry, from < scrollX ? from : Math.min(from, to - geometry.viewport));
}

/** The scroll position with `left` to `right` in the middle. */
export function centreScroll(geometry: RibbonGeometry, left: number, right: number): number {
  return clampScroll(geometry, (left + right - geometry.viewport) / 2);
}

/** What of the window's frame is held. */
export type FramePart = "start" | "end" | "middle";

/**
 * The frame dragged by `hours` from where it was grabbed. Whole hours, so a
 * window on the quarter hour stays on it; a dragged edge leaves the other one
 * where it is. Held to the lengths a window may have and to `reach`, the
 * minutes navigation covers in the same day's frame.
 */
export function dragFrame(grabbed: DayWindow, part: FramePart, hours: number, reach: DayWindow): DayWindow {
  if (hours === 0) return grabbed;
  const { startMinutes, endMinutes } = grabbed;
  const width = endMinutes - startMinutes;
  const back = Math.ceil((reach.startMinutes - startMinutes) / 60);
  const ahead = Math.floor((reach.endMinutes - endMinutes) / 60);
  const toShortest = (MIN_WINDOW_MINUTES - width) / 60;
  const toLongest = (MINUTES_PER_DAY - width) / 60;
  const held = (least: number, most: number) => Math.max(least, Math.min(most, hours)) * 60;
  if (part === "middle") {
    const by = held(back, ahead);
    return { startMinutes: startMinutes + by, endMinutes: endMinutes + by };
  }
  return part === "end"
    ? { startMinutes, endMinutes: endMinutes + held(Math.ceil(toShortest), Math.min(ahead, Math.floor(toLongest))) }
    : { startMinutes: startMinutes + held(Math.max(back, Math.ceil(-toLongest)), Math.floor(-toShortest)), endMinutes };
}

/** The minutes the ribbon covers, counted from `date`'s midnight. */
export function ribbonReach(geometry: RibbonGeometry, date: string): DayWindow {
  return {
    startMinutes: daysBetween(date, geometry.minDate) * MINUTES_PER_DAY,
    endMinutes: (daysBetween(date, geometry.maxDate) + 1) * MINUTES_PER_DAY,
  };
}

/** One band of a day's preview: a source's measured or forecast energy, in Wh from `bottoms` up to `tops` by hour. */
export interface PreviewBand {
  source: DaySource;
  measured: boolean;
  bottoms: readonly number[];
  tops: readonly number[];
}

/**
 * A day's sources stacked by the hour in the chart's order, each one's forecast
 * on top of what it measured. A part `shown` leaves out takes no room, and an
 * hour a source has no figure for adds nothing.
 */
export function stackSources(
  hours: SolarInspectorDayPill["sourceHours"],
  shown: (source: DaySource, measured: boolean) => boolean,
): PreviewBand[] {
  const bands: PreviewBand[] = [];
  let tops: readonly number[] = Array<number>(24).fill(0);
  for (const source of DAY_SOURCES) {
    for (const measured of [true, false]) {
      if (!shown(source, measured)) continue;
      const wh = measured ? hours[source].measuredWh : hours[source].forecastWh;
      const bottoms = tops;
      tops = bottoms.map((bottom, hour) => bottom + (wh?.[hour] ?? 0));
      bands.push({ source, measured, bottoms, tops });
    }
  }
  return bands;
}

/** The battery's day as the ribbon draws it: the level of each of its bars, and its lowest and highest. */
export interface ShownSoc extends SocBounds {
  hours: SolarInspectorDayPill["soc"]["hours"];
}

/** What is `shown` of a day's battery, measured and forecast; null where that leaves nothing. */
export function shownSoc({ hours, measured, forecast }: SolarInspectorDayPill["soc"], shown: (measured: boolean) => boolean): ShownSoc | null {
  const bounds = [shown(true) ? measured : null, shown(false) ? forecast : null].filter((part) => part !== null);
  if (bounds.length === 0) return null;
  return {
    hours: hours.map((hour) => (hour !== null && shown(!hour.forecast) ? hour : null)),
    minPct: Math.min(...bounds.map(({ minPct }) => minPct)),
    maxPct: Math.max(...bounds.map(({ maxPct }) => maxPct)),
  };
}

/** A figure over a day's SoC bars: its middle, and the level of the bar it stands on. */
export interface SocFigure {
  kind: "highest" | "lowest";
  text: string;
  x: number;
  pct: number;
}

/** A digit's width and a percent sign's, as shares of the font size. */
const DIGIT_EM = 0.58;
const PERCENT_EM = 0.9;
/** Free beside a figure, to the day's edge and to the other one. */
const FIGURE_MARGIN_PX = 2;

/**
 * A day's highest and lowest SoC, near the hours they were reached in. The bars
 * are averages, so the figures are the day's own and only their place comes from
 * the bars: the first of the highest, and of the lowest the one farthest from
 * it. The lowest steps aside where the two would touch, and one that would
 * read the same as the highest is left out. Without bars they stand at both ends.
 */
export function placeSocFigures(
  { hours, minPct, maxPct }: ShownSoc,
  dayWidth: number,
  { fontPx, unit }: { fontPx: number; unit: boolean },
): SocFigure[] {
  const figure = (kind: SocFigure["kind"], pct: number, unit: boolean) => {
    const digits = String(Math.round(pct));
    return { kind, text: unit ? `${digits}%` : digits, half: ((digits.length * DIGIT_EM + (unit ? PERCENT_EM : 0)) * fontPx) / 2 };
  };
  const highest = figure("highest", maxPct, unit);
  const lowest = figure("lowest", minPct, false);
  const inside = (x: number, half: number) =>
    Math.max(FIGURE_MARGIN_PX + half, Math.min(dayWidth - FIGURE_MARGIN_PX - half, x));

  const bars = hours.flatMap((hour, at) => (hour === null ? [] : [{ x: ((at + 0.5) * dayWidth) / 24, pct: hour.pct }]));
  const top = bars.reduce((best, bar) => (bar.pct > best.pct ? bar : best), bars[0] ?? { x: dayWidth, pct: 0 });
  const bottom = bars.reduce((best, bar) =>
    (bar.pct < best.pct || (bar.pct === best.pct && Math.abs(bar.x - top.x) > Math.abs(best.x - top.x)) ? bar : best), bars[0] ?? { x: 0, pct: 0 });

  const highX = inside(top.x, highest.half);
  const figures: SocFigure[] = [{ kind: highest.kind, text: highest.text, x: highX, pct: top.pct }];
  if (Math.round(minPct) === Math.round(maxPct)) return figures;

  let lowX = inside(bottom.x, lowest.half);
  const apart = highest.half + lowest.half + FIGURE_MARGIN_PX;
  if (Math.abs(lowX - highX) < apart) {
    // To the side it is already on, unless the day ends there.
    const sides = bottom.x <= top.x ? [highX - apart, highX + apart] : [highX + apart, highX - apart];
    lowX = sides.find((x) => x === inside(x, lowest.half)) ?? lowX;
  }
  return [...figures, { kind: lowest.kind, text: lowest.text, x: lowX, pct: bottom.pct }];
}

/** Room above the sunniest hour, so its top is still seen as one. */
const PREVIEW_HEADROOM = 1.15;
/** A dark week is not to turn every hour of import into a full column. */
const LEAST_PREVIEW_WH = 2000;

/** What a preview's full height stands for: led by the sun of these days, so a tall import does not flatten it. */
export function previewScaleWh(days: readonly SolarInspectorDayPill[]): number {
  const sunWh = days.flatMap(({ sourceHours: { solar } }) => Array.from({ length: 24 }, (_, hour) =>
    (solar.measuredWh?.[hour] ?? 0) + (solar.forecastWh?.[hour] ?? 0)));
  return Math.max(LEAST_PREVIEW_WH, PREVIEW_HEADROOM * Math.max(0, ...sunWh));
}

/**
 * The outline of an hourly area: from `bottoms` up to `tops`, both shares of
 * `height` by hour, as one path per run of hours that has any. What would stand
 * above the full height is cut off.
 */
export function hourlyAreaPath(bottoms: readonly number[], tops: readonly number[], width: number, height: number): string {
  const x = (hour: number) => ((hour * width) / tops.length).toFixed(2);
  const y = (share: number) => (height * (1 - Math.min(1, share))).toFixed(2);
  let path = "";
  for (let hour = 0; hour < tops.length; hour += 1) {
    if (tops[hour] <= bottoms[hour]) continue;
    const first = hour;
    while (hour < tops.length && tops[hour] > bottoms[hour]) hour += 1;
    path += `M${x(first)} ${y(bottoms[first])}`;
    for (let at = first; at < hour; at += 1) path += `V${y(tops[at])}H${x(at + 1)}`;
    for (let at = hour - 1; at >= first; at -= 1) path += `V${y(bottoms[at])}H${x(at)}`;
    path += "Z";
  }
  return path;
}
