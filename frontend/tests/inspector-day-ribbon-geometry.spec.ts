import { test, expect } from "@playwright/test";
import {
    calendarWeeks,
    centreScroll,
    daysInView,
    daysToRender,
    dragFrame,
    framePiece,
    frameReach,
    hourlyAreaPath,
    keepScroll,
    placeSocFigures,
    previewScaleWh,
    revealScroll,
    ribbonDayAt,
    ribbonDayWidth,
    ribbonGeometry,
    ribbonSpotAt,
    ribbonX,
    stackSources,
} from "../cards/helman-solar-inspector/day-ribbon-geometry";
import type { DaySource, SolarInspectorDayPill } from "../cards/helman-solar-inspector/day-pill-model";

/**
 * Where things stand on a line of days, the ribbon's one or a week of the
 * calendar. Pure arithmetic of the widths and dates it is handed, so it runs
 * here directly; what is done with it is `inspector-day-ribbon.spec.ts` and
 * `inspector-day-pills.spec.ts`.
 */

const TODAY = "2026-10-21";
/** A year behind today and a week ahead, 120 px a day on a 960 px ribbon, grips of 22 px. */
const year = ribbonGeometry("2025-10-21", "2026-10-28", TODAY, 960, 22, false);
const HOUR = 60;

test("a day is as wide as the card sets on a phone, elsewhere an eighth of the ribbon", () => {
    for (const [viewport, configured, width] of [
        [359, undefined, 72], [479, 72, 72], [479, 100, 100], [359, 48, 48], [359, 160, 160],
        // Held to the range, and rounded.
        [359, 47, 48], [359, -5, 48], [359, 161, 160], [359, Infinity, 160], [359, 90.6, 91], [359, 48.4, 48],
        // Anything that is no number is the default.
        [359, null, 72], [359, "90", 72], [359, NaN, 72],
        // From 480 px on the option says nothing.
        [480, 72, 104], [688, 160, 104], [832, 72, 104], [1090, 72, 136],
    ] as const) {
        expect(ribbonDayWidth(viewport, configured), `${viewport} px, ${configured}`).toBe(width);
    }
});

test("every day is 24 equal hours wide, also the ones the clock changes on", () => {
    // 25 October 2026 has 25 hours, 28 March 2027 has 23.
    for (const date of ["2026-10-25", "2027-03-28"]) {
        const geometry = ribbonGeometry(date, "2027-04-10", "2027-04-01", 960, 22, false);
        expect(ribbonX(geometry, date)).toBe(22);
        expect(ribbonX(geometry, date, 1440) - ribbonX(geometry, date)).toBe(120);
        expect(ribbonX(geometry, date, 720)).toBe(82);
    }
});

test("it opens with today at the left after a grip's width of yesterday, however short the forecast", () => {
    expect(ribbonX(year, TODAY) - year.openingX).toBe(22);
    expect(daysInView(year, year.openingX)).toEqual({ first: TODAY, last: "2026-10-28" });

    const short = ribbonGeometry("2025-10-21", "2026-10-22", TODAY, 960, 22, false);
    expect(ribbonX(short, TODAY) - short.openingX).toBe(22);
    // The scroller can reach it: the room after the last day is part of the content.
    expect(short.width - short.viewport).toBe(short.openingX);
});

test("one that ends today opens with today at the right, with a grip's width free after it", () => {
    for (const minDate of ["2025-10-21", "2026-10-20", TODAY]) {
        const house = ribbonGeometry(minDate, TODAY, TODAY, 960, 22, true);
        expect(ribbonX(house, TODAY, 1440) - house.openingX, minDate).toBe(938);
        expect(house.width - house.viewport, minDate).toBe(house.openingX);
    }
});

test("both ends have room for a grip", () => {
    expect(ribbonX(year, year.minDate)).toBe(22);
    expect(year.width - ribbonX(year, year.maxDate, 1440)).toBe(22);
});

test("a position names its day, and none outside the ribbon", () => {
    const at = ribbonX(year, TODAY);
    for (const [x, day] of [[at, TODAY], [at + 119, TODAY], [at + 120, "2026-10-22"], [at - 1, "2026-10-20"], [0, "2025-10-21"], [year.width, "2026-10-28"]] as const) {
        expect(ribbonDayAt(year, x)).toBe(day);
    }
});

test("a position is a time of its day, and at a grip beyond either end that end", () => {
    const at = ribbonX(year, TODAY);
    for (const [x, spot] of [
        [at, { date: TODAY, minutes: 0 }],
        [at + 90, { date: TODAY, minutes: 18 * HOUR }],
        [at - 30, { date: "2026-10-20", minutes: 18 * HOUR }],
        [5, { date: "2025-10-21", minutes: 0 }],
        [year.width - 5, { date: "2026-10-28", minutes: 24 * HOUR }],
    ] as const) {
        expect(ribbonSpotAt(year, x), `${x} px`).toEqual(spot);
    }
    // The room after a forecast too short to fill the ribbon belongs to no day.
    const short = ribbonGeometry("2025-10-21", "2026-10-22", TODAY, 960, 22, false);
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
    const before = ribbonGeometry(TODAY, "2026-10-28", TODAY, 960, 22, false);
    expect(keepScroll(before, 0, year)).toBe(year.openingX);
    expect(keepScroll(before, 40, year)).toBe(year.openingX + 40);
    // A new day, with the range moved along by one.
    const tomorrow = ribbonGeometry("2025-10-22", "2026-10-29", "2026-10-22", 960, 22, false);
    expect(keepScroll(year, year.openingX, tomorrow)).toBe(year.openingX - 120);
    // A wider ribbon: the first whole day stays first, and an opening one stays that.
    const wide = ribbonGeometry("2025-10-21", "2026-10-28", TODAY, 1440, 22, false);
    expect(keepScroll(year, year.openingX, wide)).toBe(wide.openingX);
    const from = ribbonX(year, "2026-06-10");
    expect(keepScroll(year, from, wide)).toBe(ribbonX(wide, "2026-06-10"));
    // Nothing about its position changed.
    expect(keepScroll(year, 1234, ribbonGeometry("2025-10-21", "2026-10-29", TODAY, 960, 22, false))).toBe(1234);
});

test("bringing the window into view scrolls no further than it takes", () => {
    const at = (day: string) => [ribbonX(year, day), ribbonX(year, day, 1440)] as const;
    const scroll = ribbonX(year, "2026-06-10") - 22;
    expect(revealScroll(year, scroll, ...at("2026-06-12"))).toBe(scroll);
    expect(revealScroll(year, scroll, ...at("2026-06-01"))).toBe(ribbonX(year, "2026-06-01") - 22);
    expect(revealScroll(year, scroll, ...at("2026-06-30"))).toBe(ribbonX(year, "2026-06-30", 1440) + 22 - 960);
    expect(centreScroll(year, ...at("2026-06-12"))).toBe(ribbonX(year, "2026-06-12", 720) - 480);
    // Not past the ends.
    expect(revealScroll(year, scroll, ...at(year.minDate))).toBe(0);
    expect(centreScroll(year, ...at(year.maxDate))).toBe(year.width - 960);
});

test("the frame is dragged in whole hours, between 3 and 24, and inside the ribbon", () => {
    const quarter = { startMinutes: 8 * HOUR + 15, endMinutes: 14 * HOUR + 15 };
    const reach = frameReach({ first: year.minDate, last: year.maxDate }, TODAY, quarter);
    expect(reach).toEqual({ startMinutes: -365 * 1440, endMinutes: 8 * 1440 });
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
    const short = { startMinutes: 11 * HOUR, endMinutes: 13 * HOUR + 30 };
    const reach = frameReach({ first: year.minDate, last: year.maxDate }, TODAY, short);
    expect(dragFrame(short, "end", 0, reach)).toEqual(short);
    expect(dragFrame(short, "end", -1, reach)).toEqual({ startMinutes: 11 * HOUR, endMinutes: 14 * HOUR + 30 });
    expect(dragFrame(short, "start", 1, reach)).toEqual({ startMinutes: 10 * HOUR, endMinutes: 13 * HOUR + 30 });
});

/** Monday 19 to Sunday 25 October, 50 px a day. */
const [week] = calendarWeeks("2026-10-19", "2026-10-25", 1, 50);

test("a calendar's weeks run from its first weekday, the ones at its ends cut to its days", () => {
    const weeks = (first: string, last: string, firstWeekday: number) => calendarWeeks(first, last, firstWeekday, 50)
        .map(({ minDate, maxDate, originX, width }) => [minDate, maxDate, originX, width]);
    // October 2026 begins on a Thursday and ends on a Saturday.
    expect(weeks("2026-10-01", "2026-10-31", 1)).toEqual([
        ["2026-10-01", "2026-10-04", 150, 350],
        ["2026-10-05", "2026-10-11", 0, 350],
        ["2026-10-12", "2026-10-18", 0, 350],
        ["2026-10-19", "2026-10-25", 0, 350],
        ["2026-10-26", "2026-10-31", 0, 350],
    ]);
    expect(weeks("2026-10-01", "2026-10-31", 0)[0]).toEqual(["2026-10-01", "2026-10-03", 200, 350]);
    // There is no room beside its days, so a position there is on none of them.
    expect(ribbonSpotAt(week, -1)).toBeNull();
    expect(ribbonSpotAt(calendarWeeks("2026-10-01", "2026-10-04", 1, 50)[0], 149)).toBeNull();
});

test("a drag stays on the days given, and with a window that lay beside them where that was", () => {
    const days = { first: "2026-10-19", last: "2026-10-25" };
    // Wednesday to Thursday: from Monday's start to Sunday's end.
    const inside = { startMinutes: 20 * HOUR, endMinutes: 32 * HOUR };
    expect(frameReach(days, TODAY, inside)).toEqual({ startMinutes: -48 * HOUR, endMinutes: 120 * HOUR });
    // Sunday 20:00 to Monday 08:00, held on the Sunday and on the Monday.
    const across = { startMinutes: 20 * HOUR, endMinutes: 32 * HOUR };
    expect(frameReach(days, "2026-10-25", across)).toEqual({ startMinutes: -144 * HOUR, endMinutes: 32 * HOUR });
    expect(frameReach({ first: "2026-10-26", last: "2026-11-01" }, "2026-10-25", across)).toEqual({ startMinutes: 20 * HOUR, endMinutes: 192 * HOUR });
});

test("a frame on a line is the part of it that lies there, its grips beside it or inside where the line ends", () => {
    const piece = (line: typeof week, date: string, start: number, end: number) =>
        framePiece(line, date, { startMinutes: start * HOUR, endMinutes: end * HOUR }, 22);
    // An hour is 50 / 24 px, so eleven of them are room for a grip.
    expect(piece(week, TODAY, 0, 24)).toEqual({ left: 100, right: 150, start: "beside", end: "beside" });
    expect(piece(week, "2026-10-19", 0, 24)).toEqual({ left: 0, right: 50, start: "inside", end: "beside" });
    expect(piece(week, "2026-10-19", 10, 13)).toMatchObject({ start: "inside", end: "beside" });
    expect(piece(week, "2026-10-19", 11, 14)).toMatchObject({ start: "beside", end: "beside" });
    expect(piece(week, "2026-10-25", 12, 24)).toEqual({ left: 325, right: 350, start: "beside", end: "inside" });
    // Sunday 12:00 to Monday 12:00, on both of its weeks and on neither of the next.
    const next = calendarWeeks("2026-10-26", "2026-11-08", 1, 50);
    expect(piece(week, "2026-10-25", 12, 36)).toEqual({ left: 325, right: 350, start: "beside", end: null });
    expect(piece(next[0], "2026-10-25", 12, 36)).toEqual({ left: 0, right: 25, start: null, end: "beside" });
    expect(piece(next[1], "2026-10-25", 12, 36)).toBeNull();
    // Up to midnight is not into the next day, and the ribbon's gutters keep its grips beside the frame.
    expect(piece(next[0], "2026-10-25", 12, 24)).toBeNull();
    expect(framePiece(year, year.minDate, { startMinutes: 0, endMinutes: 180 }, 22)).toMatchObject({ start: "beside" });
    expect(framePiece(year, year.maxDate, { startMinutes: 1260, endMinutes: 1440 }, 22)).toMatchObject({ end: "beside" });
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

test("the SoC figures stand at the first highest hour and at the lowest one farthest from it, and never touch", () => {
    // 120 px a day, 5 px an hour. A digit is 5.8 px wide and the percent sign 9: "80%" takes 21 px, "20" 12.
    const flat = (pct: number) => Array<number>(24).fill(pct);
    const at = (levels: Record<number, number>, others: number) => Object.assign(flat(others), levels);
    for (const { name, levels, min, max, figures } of [
        { name: "far apart", levels: at({ 4: 20, 14: 80 }, 50), min: 18.4, max: 81.6, figures: [["82%", 72.5], ["18", 22.5]] },
        { name: "tied: the first highest, the lowest farthest from it", levels: at({ 10: 80, 11: 80, 2: 20, 13: 20, 19: 20 }, 50), min: 20, max: 80, figures: [["80%", 52.5], ["20", 97.5]] },
        { name: "close together, the lowest after", levels: at({ 10: 80, 11: 20 }, 50), min: 20, max: 80, figures: [["80%", 52.5], ["20", 70.6]] },
        { name: "close together, the lowest before", levels: at({ 10: 20, 11: 80 }, 50), min: 20, max: 80, figures: [["80%", 57.5], ["20", 39.4]] },
        { name: "the highest at midnight, held inside the day", levels: at({ 0: 80, 1: 20 }, 50), min: 20, max: 80, figures: [["80%", 12.3], ["20", 30.4]] },
        { name: "the highest at the day's end, with room only before it", levels: at({ 22: 80, 23: 20 }, 50), min: 20, max: 80, figures: [["80%", 107.7], ["20", 89.6]] },
        { name: "the lowest at both midnights", levels: at({ 0: 20, 23: 20, 12: 100 }, 50), min: 20, max: 100, figures: [["100%", 62.5], ["20", 7.8]] },
        { name: "the same once rounded", levels: flat(10), min: 9.8, max: 10.4, figures: [["10%", 12.3]] },
        { name: "a day without bars", levels: Array<null>(24).fill(null), min: 20, max: 80, figures: [["80%", 107.7], ["20", 7.8]] },
    ] as Array<{ name: string; levels: (number | null)[]; min: number; max: number; figures: Array<[string, number]> }>) {
        const placed = placeSocFigures({
            hours: levels.map((pct) => (pct === null ? null : { pct, direction: "idle", forecast: false })), minPct: min, maxPct: max,
        }, 120, { fontPx: 10, unit: true });
        expect(placed.map(({ text, x }) => [text, Math.round(x * 10) / 10]), name).toEqual(figures);
        expect(placed.map(({ kind }) => kind), name).toEqual(["highest", "lowest"].slice(0, figures.length));
    }
});

test("on the narrowest day the SoC figures keep apart and inside, wherever the hours are", () => {
    const [dayWidth, fontPx] = [48, 9];
    for (let high = 0; high < 24; high += 1) {
        for (let low = 0; low < 24; low += 1) {
            if (low === high) continue;
            const hours = Array.from({ length: 24 }, (_, hour) =>
                ({ pct: hour === high ? 100 : hour === low ? 10 : 50, direction: "idle", forecast: false }) as const);
            const [highest, lowest] = placeSocFigures({ hours, minPct: 10, maxPct: 100 }, dayWidth, { fontPx, unit: false });
            // Three digits and two, by the widest digits a card's font has.
            const [wide, slim] = [(3 * 0.56 * fontPx) / 2, (2 * 0.56 * fontPx) / 2];
            expect(Math.abs(highest.x - lowest.x), `${high}/${low}`).toBeGreaterThan(wide + slim);
            for (const [{ x }, half] of [[highest, wide], [lowest, slim]] as const) {
                expect(x - half, `${high}/${low}`).toBeGreaterThanOrEqual(0);
                expect(x + half, `${high}/${low}`).toBeLessThanOrEqual(dayWidth);
            }
        }
    }
});
