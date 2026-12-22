import { daysBetween } from "../shared/time/day-key";
import { MINUTES_PER_DAY, type DayWindow } from "./inspector-day-model";

/**
 * The arithmetic of the day view's window: which neighbouring day it reaches
 * into, which day holds most of it, and how far it may go.
 *
 * Pure, and in minutes relative to the selected day's midnight, the frame
 * `DayWindow` is measured in. A day counts as 1440 minutes here exactly as it
 * does everywhere else in the inspector's day model.
 */

/** The shortest window the reader can set; the longest is a whole day. */
export const MIN_WINDOW_MINUTES = 180;

/**
 * How far a press travels before it is a drag rather than a click, on the
 * chart and on the day ribbon.
 */
export const PAN_THRESHOLD_PX = 6;

/** Which neighbour the window reaches into: -1 the day before, 1 the day after, 0 neither. */
export function overhangSide(window: DayWindow): -1 | 0 | 1 {
  if (window.startMinutes < 0) return -1;
  if (window.endMinutes > MINUTES_PER_DAY) return 1;
  return 0;
}

/** The days the window has any part of, as offsets from the selected one: one, or the two around a midnight. */
export function windowDayOffsets(window: DayWindow): number[] {
  const first = Math.floor(window.startMinutes / MINUTES_PER_DAY);
  const last = Math.ceil(window.endMinutes / MINUTES_PER_DAY) - 1;
  return first === last ? [first] : [first, last];
}

/**
 * The day covering most of the window, as an offset from the selected one,
 * however far off a drag took it. A tie keeps the selected day.
 */
export function majorityDayOffset(window: DayWindow): number {
  const covered = (day: number) =>
    Math.min(window.endMinutes, (day + 1) * MINUTES_PER_DAY) - Math.max(window.startMinutes, day * MINUTES_PER_DAY);
  return windowDayOffsets(window).reduce((most, day) => (covered(day) > covered(most) ? day : most), 0);
}

/** The window moved by whole days, e.g. into the frame of a neighbouring day. */
export function shiftWindow(window: DayWindow, days: number): DayWindow {
  const offset = days * MINUTES_PER_DAY;
  return { startMinutes: window.startMinutes + offset, endMinutes: window.endMinutes + offset };
}

/**
 * The window moved, where it has to be, so the selected day keeps an hour on
 * screen: only a drag may leave that day for a neighbour.
 */
export function holdSelectedDay(window: DayWindow): DayWindow {
  const width = window.endMinutes - window.startMinutes;
  const start = Math.min(Math.max(window.startMinutes, 60 - width), MINUTES_PER_DAY - 60);
  return { startMinutes: start, endMinutes: start + width };
}

/** A window `width` minutes wide around `centre`. */
export function windowAround(centre: number, width: number): DayWindow {
  return { startMinutes: centre - width / 2, endMinutes: centre + width / 2 };
}

/** Where the last day navigation can reach ends, or Infinity while it is unknown. */
export function latestWindowEnd(selectedDate: string, range: { maxDate: string } | null): number {
  return range?.maxDate ? (daysBetween(selectedDate, range.maxDate) + 1) * MINUTES_PER_DAY : Number.POSITIVE_INFINITY;
}

/**
 * The window held inside the days navigation can reach: not before the first
 * day's midnight, not past the last day's end. An empty bound is no bound.
 */
export function clampWindow(
  window: DayWindow,
  selectedDate: string,
  range: { minDate: string; maxDate: string } | null,
): DayWindow {
  const width = window.endMinutes - window.startMinutes;
  let start = Math.min(window.startMinutes, latestWindowEnd(selectedDate, range) - width);
  if (range?.minDate) {
    start = Math.max(start, daysBetween(selectedDate, range.minDate) * MINUTES_PER_DAY);
  }
  return { startMinutes: start, endMinutes: start + width };
}

/** The window with its start on the slot grid, as the editor snaps its own. */
export function snapWindow(window: DayWindow, slotMinutes: number): DayWindow {
  // Widths are whole minutes -- whole hours, in fact -- so the rounding only
  // sheds the float noise a drag's arithmetic leaves on them.
  const width = Math.round(window.endMinutes - window.startMinutes);
  const slot = slotMinutes > 0 ? slotMinutes : 15;
  const start = Math.round(window.startMinutes / slot) * slot;
  return { startMinutes: start, endMinutes: start + width };
}
