import { test, expect } from "@playwright/test";
import {
    centreScroll,
    daysInView,
    daysToRender,
    dragFrame,
    hourlyAreaPath,
    keepScroll,
    previewScaleWh,
    revealScroll,
    ribbonDayAt,
    ribbonDayWidth,
    ribbonGeometry,
    ribbonReach,
    ribbonSpotAt,
    ribbonX,
    stackSources,
} from "../cards/helman-solar-inspector/day-ribbon-geometry";
import type { DaySource, SolarInspectorDayPill } from "../cards/helman-solar-inspector/day-pill-model";

/**
 * Where things stand on the day ribbon. Pure arithmetic of the widths and dates
 * it is handed, so it runs here directly; what the ribbon does with it is
 * `inspector-day-ribbon.spec.ts`.
 */

const TODAY = "2026-10-21";
/** A year behind today and a week ahead, 100 px a day on an 800 px ribbon, grips of 22 px. */
const year = ribbonGeometry("2025-10-21", "2026-10-28", TODAY, 800, 22, false);
const HOUR = 60;

test("a day is a phone's fixed width, or an eighth of the ribbon", () => {
    for (const [viewport, width] of [[359, 128], [479, 128], [480, 86], [688, 86], [800, 100], [1090, 136]]) {
        expect(ribbonDayWidth(viewport), `${viewport} px`).toBe(width);
    }
});

test("every day is 24 equal hours wide, also the ones the clock changes on", () => {
    // 25 October 2026 has 25 hours, 28 March 2027 has 23.
    for (const date of ["2026-10-25", "2027-03-28"]) {
        const geometry = ribbonGeometry(date, "2027-04-10", "2027-04-01", 800, 22, false);
        expect(ribbonX(geometry, date)).toBe(22);
        expect(ribbonX(geometry, date, 1440) - ribbonX(geometry, date)).toBe(100);
        expect(ribbonX(geometry, date, 720)).toBe(72);
    }
});

test("it opens with today at the left after a grip's width of yesterday, however short the forecast", () => {
    expect(ribbonX(year, TODAY) - year.openingX).toBe(22);
    expect(daysInView(year, year.openingX)).toEqual({ first: TODAY, last: "2026-10-28" });

    const short = ribbonGeometry("2025-10-21", "2026-10-22", TODAY, 800, 22, false);
    expect(ribbonX(short, TODAY) - short.openingX).toBe(22);
    // The scroller can reach it: the room after the last day is part of the content.
    expect(short.width - short.viewport).toBe(short.openingX);
});

test("one that ends today opens with today at the right, with a grip's width free after it", () => {
    for (const minDate of ["2025-10-21", "2026-10-20", TODAY]) {
        const house = ribbonGeometry(minDate, TODAY, TODAY, 800, 22, true);
        expect(ribbonX(house, TODAY, 1440) - house.openingX, minDate).toBe(778);
        expect(house.width - house.viewport, minDate).toBe(house.openingX);
    }
});

test("both ends have room for a grip", () => {
    expect(ribbonX(year, year.minDate)).toBe(22);
    expect(year.width - ribbonX(year, year.maxDate, 1440)).toBe(22);
});

test("a position names its day, and none outside the ribbon", () => {
    const at = ribbonX(year, TODAY);
    for (const [x, day] of [[at, TODAY], [at + 99, TODAY], [at + 100, "2026-10-22"], [at - 1, "2026-10-20"], [0, "2025-10-21"], [year.width, "2026-10-28"]] as const) {
        expect(ribbonDayAt(year, x)).toBe(day);
    }
});

test("a position is a time of its day, and at a grip beyond either end that end", () => {
    const at = ribbonX(year, TODAY);
    for (const [x, spot] of [
        [at, { date: TODAY, minutes: 0 }],
        [at + 75, { date: TODAY, minutes: 18 * HOUR }],
        [at - 25, { date: "2026-10-20", minutes: 18 * HOUR }],
        [5, { date: "2025-10-21", minutes: 0 }],
        [year.width - 5, { date: "2026-10-28", minutes: 24 * HOUR }],
    ] as const) {
        expect(ribbonSpotAt(year, x), `${x} px`).toEqual(spot);
    }
    // The room after a forecast too short to fill the ribbon belongs to no day.
    const short = ribbonGeometry("2025-10-21", "2026-10-22", TODAY, 800, 22, false);
    expect(ribbonSpotAt(short, short.width - 5)).toBeNull();
});

test("a day counts as in view past the opening's sliver, and is in the page a viewport either way", () => {
    const at = (scroll: number) => daysInView(year, ribbonX(year, "2026-06-10") + scroll);
    expect(at(-22)).toEqual({ first: "2026-06-10", last: "2026-06-17" });
    expect(at(-30)).toEqual({ first: "2026-06-09", last: "2026-06-17" });
    expect(daysToRender(year, ribbonX(year, "2026-06-10"))).toEqual({ first: "2026-06-02", last: "2026-06-25" });
});

test("a ribbon measured anew keeps the days that were on screen", () => {
    // The first range arrives: until then the ribbon began today.
    const before = ribbonGeometry(TODAY, "2026-10-28", TODAY, 800, 22, false);
    expect(keepScroll(before, 0, year)).toBe(year.openingX);
    expect(keepScroll(before, 40, year)).toBe(year.openingX + 40);
    // A new day, with the range moved along by one.
    const tomorrow = ribbonGeometry("2025-10-22", "2026-10-29", "2026-10-22", 800, 22, false);
    expect(keepScroll(year, year.openingX, tomorrow)).toBe(year.openingX - 100);
    // A wider ribbon: the first whole day stays first, and an opening one stays that.
    const wide = ribbonGeometry("2025-10-21", "2026-10-28", TODAY, 1200, 22, false);
    expect(keepScroll(year, year.openingX, wide)).toBe(wide.openingX);
    const from = ribbonX(year, "2026-06-10");
    expect(keepScroll(year, from, wide)).toBe(ribbonX(wide, "2026-06-10"));
    // Nothing about its position changed.
    expect(keepScroll(year, 1234, ribbonGeometry("2025-10-21", "2026-10-29", TODAY, 800, 22, false))).toBe(1234);
});

test("bringing the window into view scrolls no further than it takes", () => {
    const at = (day: string) => [ribbonX(year, day), ribbonX(year, day, 1440)] as const;
    const scroll = ribbonX(year, "2026-06-10") - 22;
    expect(revealScroll(year, scroll, ...at("2026-06-12"))).toBe(scroll);
    expect(revealScroll(year, scroll, ...at("2026-06-01"))).toBe(ribbonX(year, "2026-06-01") - 22);
    expect(revealScroll(year, scroll, ...at("2026-06-30"))).toBe(ribbonX(year, "2026-06-30", 1440) + 22 - 800);
    expect(centreScroll(year, ...at("2026-06-12"))).toBe(ribbonX(year, "2026-06-12", 720) - 400);
    // Not past the ends.
    expect(revealScroll(year, scroll, ...at(year.minDate))).toBe(0);
    expect(centreScroll(year, ...at(year.maxDate))).toBe(year.width - 800);
});

test("the frame is dragged in whole hours, between 3 and 24, and inside the ribbon", () => {
    const reach = ribbonReach(year, TODAY);
    expect(reach).toEqual({ startMinutes: -365 * 1440, endMinutes: 8 * 1440 });
    const quarter = { startMinutes: 8 * HOUR + 15, endMinutes: 14 * HOUR + 15 };
    const cases = [
        ["middle", 2, [10.25, 16.25]],
        ["middle", -30, [-21.75, -15.75]],
        ["start", -2, [6.25, 14.25]],
        ["start", 9, [11.25, 14.25]],
        ["start", -40, [-9.75, 14.25]],
        ["end", 2, [8.25, 16.25]],
        ["end", -9, [8.25, 11.25]],
        ["end", 40, [8.25, 32.25]],
        ["end", 0, [8.25, 14.25]],
    ] as const;
    for (const [part, hours, [start, end]] of cases) {
        expect(dragFrame(quarter, part, hours, reach), `${part} by ${hours}`)
            .toEqual({ startMinutes: start * HOUR, endMinutes: end * HOUR });
    }
    // At the last hours the ribbon reaches, and at the first.
    const last = { startMinutes: 7 * 1440 + 12 * HOUR + 15, endMinutes: 7 * 1440 + 22 * HOUR + 15 };
    expect(dragFrame(last, "middle", 5, reach).endMinutes).toBe(8 * 1440 - 45);
    expect(dragFrame(last, "end", 5, reach).endMinutes).toBe(8 * 1440 - 45);
    const first = { startMinutes: reach.startMinutes + 75, endMinutes: reach.startMinutes + 75 + 6 * HOUR };
    expect(dragFrame(first, "middle", -5, reach).startMinutes).toBe(reach.startMinutes + 15);
    expect(dragFrame(first, "start", -5, reach).startMinutes).toBe(reach.startMinutes + 15);
});

test("sun hours shorter than 3 h go to at least 3 h with the first step of an edge", () => {
    const reach = ribbonReach(year, TODAY);
    const short = { startMinutes: 11 * HOUR, endMinutes: 13 * HOUR + 30 };
    expect(dragFrame(short, "end", 0, reach)).toEqual(short);
    expect(dragFrame(short, "end", -1, reach)).toEqual({ startMinutes: 11 * HOUR, endMinutes: 14 * HOUR + 30 });
    expect(dragFrame(short, "start", 1, reach)).toEqual({ startMinutes: 10 * HOUR, endMinutes: 13 * HOUR + 30 });
});

test("the hours of a shape are drawn as steps, one outline per run", () => {
    // Four "hours" of 10 px, 40 px high: nothing, half, full, nothing.
    expect(hourlyAreaPath([0, 0, 0, 0], [0, 0.5, 1, 0], 40, 40))
        .toBe("M10.00 40.00V20.00H20.00V0.00H30.00V40.00H20.00V40.00H10.00Z");
    // What is forecast stands on what was measured.
    expect(hourlyAreaPath([0, 0.5, 0, 0], [0, 0.75, 0, 0.25], 40, 40))
        .toBe("M10.00 20.00V10.00H20.00V20.00H10.00ZM30.00 40.00V30.00H40.00V40.00H30.00Z");
    expect(hourlyAreaPath([0, 0], [0, 0], 40, 40)).toBe("");
    // A stack taller than the lane is cut off at its top, whichever band crosses it.
    expect(hourlyAreaPath([0, 0], [0.5, 3], 40, 40)).toBe("M0.00 40.00V20.00H20.00V0.00H40.00V40.00H20.00V40.00H0.00Z");
    expect(hourlyAreaPath([0.75], [2], 40, 40)).toBe("M0.00 10.00V0.00H40.00V10.00H0.00Z");
});

/** A day's hours from the sources given, each a figure by hour. */
function sourceHours(
    given: Partial<Record<DaySource, { measured?: Record<number, number>; forecast?: Record<number, number> }>>,
): SolarInspectorDayPill["sourceHours"] {
    const day = (hours: Record<number, number> | undefined) =>
        (hours === undefined ? null : Array.from({ length: 24 }, (_, hour) => hours[hour] ?? null));
    const of = (source: DaySource) => ({ measuredWh: day(given[source]?.measured), forecastWh: day(given[source]?.forecast) });
    return { solar: of("solar"), battery: of("battery"), grid: of("grid") };
}

test("the sources stand on each other by the hour, each one's forecast on what it measured", () => {
    // Noon is the current hour: part of it measured, the rest forecast. The battery's forecast ends before the grid's.
    const hours = sourceHours({
        solar: { measured: { 11: 900, 12: 400 }, forecast: { 12: 500, 13: 800 } },
        battery: { measured: { 11: 100, 12: 50 }, forecast: { 12: 30 } },
        grid: { measured: { 12: 10 }, forecast: { 12: 20, 13: 40 } },
    });
    const all = ["solar measured", "solar forecast", "battery measured", "battery forecast", "grid measured", "grid forecast"];
    for (const { shown, tops } of [
        { shown: all, tops: { 11: [900, 900, 1000, 1000, 1000, 1000], 12: [400, 900, 950, 980, 990, 1010], 13: [0, 800, 800, 800, 800, 840] } },
        // What the chart is not limited to takes no room either.
        { shown: ["solar measured", "grid forecast"], tops: { 11: [900, 900], 12: [400, 420], 13: [0, 40] } },
    ]) {
        const bands = stackSources(hours, (source, measured) => shown.includes(`${source} ${measured ? "measured" : "forecast"}`));
        expect(bands.map(({ source, measured }) => `${source} ${measured ? "measured" : "forecast"}`)).toEqual(shown);
        for (const [hour, expected] of Object.entries(tops)) {
            expect(bands.map((band) => band.tops[Number(hour)]), `${hour}:00`).toEqual(expected);
        }
        bands.forEach((band, index) => expect(band.bottoms).toEqual(index === 0 ? Array(24).fill(0) : bands[index - 1].tops));
    }
});

test("a preview is scaled to the sunniest hour, however tall an import, and to 2 kWh at least", () => {
    const day = (hours: Parameters<typeof sourceHours>[0]) => ({ sourceHours: sourceHours(hours) }) as SolarInspectorDayPill;
    const import9 = day({ grid: { measured: { 3: 9000 } } });
    expect(previewScaleWh([import9, day({ solar: { measured: { 12: 4000 } } }), day({ solar: { measured: { 12: 3000 }, forecast: { 12: 3000 } } })])).toBeCloseTo(6900, 6);
    expect(previewScaleWh([import9, day({ solar: { forecast: { 12: 1000 } } })])).toBe(2000);
    expect(previewScaleWh([])).toBe(2000);
});
