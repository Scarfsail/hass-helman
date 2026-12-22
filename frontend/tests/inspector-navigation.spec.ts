import { test, expect } from "@playwright/test";
import {
    monthBounds,
    pillWindow,
    spanBounds,
} from "../cards/helman-solar-inspector/inspector-navigation";

/**
 * Where the inspector can navigate to: spans, months and the calendar's
 * window. Pure functions of the dates they are handed, so they run here
 * directly; the pills they feed stay covered by `inspector-day-pills.spec.ts`, `inspector-span-pills.spec.ts` and
 * `inspector-aggregate-views.spec.ts`.
 */

const TODAY = "2026-07-15";

const calendar = {
    today: TODAY,
    mode: "day" as const,
    calendarAnchor: "",
    focusBucket: null,
    dayRange: { minDate: "2025-01-01", maxDate: "2026-07-17" },
    firstWeekday: 1,
};

test("a month runs from its first day to its last, leap years included", () => {
    expect(monthBounds("2028-02-10", TODAY)).toEqual({ start: "2028-02-01", end: "2028-02-29" });
    // A key that does not parse reads as today's month.
    expect(monthBounds("not-a-day", TODAY)).toEqual({ start: "2026-07-01", end: "2026-07-31" });
});

test("a span is the day, the month or the year the day falls in, by view", () => {
    expect(spanBounds("day", "2026-03-09", TODAY)).toEqual({ start: "2026-03-09", end: "2026-03-09" });
    expect(spanBounds("month", "2026-03-09", TODAY)).toEqual({ start: "2026-03-01", end: "2026-03-31" });
    expect(spanBounds("year", "2026-03-09", TODAY)).toEqual({ start: "2026-01-01", end: "2026-12-31" });
});

test("the day view's calendar buffers the months around the browsed one, inside the reachable days", () => {
    // June to July in whole weeks: navigation ends in July, so August is not offered.
    expect(pillWindow({ ...calendar, selectedDate: "2026-07-10", calendarAnchor: "2026-07-01" }))
        .toEqual({ start: "2026-06-01", end: "2026-08-02" });
});

test("in an aggregate view the calendar is the month around the focused bucket", () => {
    expect(pillWindow({ ...calendar, mode: "year", selectedDate: "2026-01-01", focusBucket: "2026-05-01" }))
        .toEqual({ start: "2026-05-01", end: "2026-05-31" });
});
