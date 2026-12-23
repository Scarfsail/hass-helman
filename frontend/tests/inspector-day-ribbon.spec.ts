import { test, expect, type Page } from "@playwright/test";

import type { DayAggregatesPayload } from "../cards/shared/data/helman-commands";
import type { FramePart } from "../cards/helman-solar-inspector/day-ribbon-geometry";
import { nextFrame } from "./support/card-page";
import type { SolarInspector } from "./support/elements";
import { dayChart, pressStop, pressWindow, windowControl } from "./support/inspector";
import { OFFERED_DAYS, dayAt, loadCardBundle, mountManyDays, type ManyDaysOptions } from "./support/many-days-inspector";
import { TOMORROW, YESTERDAY, mountThreeDays, mouseDrag, pressDay, readView, releaseDay, requestedDates, setClock } from "./support/pan-inspector";

/**
 * The closed day view's ribbon of days: what it draws, where its frame stands,
 * what dragging the frame and pressing a spot do to the chart, and what
 * scrolling reads.
 *
 * The arithmetic behind it is `inspector-day-ribbon-geometry.spec.ts`, the block
 * loader's bookkeeping `inspector-day-history-blocks.spec.ts`.
 */

const HOUR = 60;
const TODAY = dayAt(0);
/** At noon a following window opens an hour before now, 12 h long. */
const OPENING = { selected: TODAY, start: 11 * HOUR, end: 23 * HOUR, following: true };

const ribbon = (page: Page) => page.locator("helman-solar-day-ribbon");
const cell = (page: Page, day: string) => ribbon(page).locator(`.day[data-day="${day}"]`);

async function mount(page: Page, options: ManyDaysOptions = {}): Promise<void> {
    await page.setViewportSize({ width: 1200, height: 1000 });
    // Jumps are instant, so what one brings into view can be read at once.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await loadCardBundle(page);
    await mountManyDays(page, { minDaysBack: 60, measureToday: true, ...options });
    await expect.poll(() => readRibbon(page).then((state) => state.days.length)).toBeGreaterThan(3);
}

type RibbonState = {
    scroll: number;
    maxScroll: number;
    dayWidth: number;
    /** The days with any part in the visible box. */
    days: string[];
    /** Where today's cell stands from the box's left edge. */
    todayLeft: number | null;
    /** The frame in minutes of the selected day, off the pixels it is drawn at. */
    frame: { start: number; end: number } | null;
};

function readRibbon(page: Page): Promise<RibbonState> {
    return ribbon(page).evaluate((host, today) => {
        const root = host.shadowRoot!;
        const scroller = root.querySelector<HTMLElement>(".scroller")!;
        const box = scroller.getBoundingClientRect();
        const cells = [...root.querySelectorAll<HTMLElement>(".day")];
        const rects = new Map(cells.map((cell) => [cell.dataset.day!, cell.getBoundingClientRect()]));
        const selected = root.querySelector<HTMLElement>(".day.selected")?.getBoundingClientRect();
        const frame = root.querySelector(".frame")?.getBoundingClientRect();
        const minutes = (x: number) => ((x - selected!.left) / selected!.width) * 1440;
        return {
            scroll: scroller.scrollLeft,
            maxScroll: scroller.scrollWidth - scroller.clientWidth,
            dayWidth: cells[0]?.getBoundingClientRect().width ?? 0,
            days: [...rects].filter(([, rect]) => rect.right > box.left + 1 && rect.left < box.right - 1).map(([day]) => day).sort(),
            todayLeft: rects.has(today) ? rects.get(today)!.left - box.left : null,
            frame: frame && selected ? { start: minutes(frame.left), end: minutes(frame.right) } : null,
        };
    }, TODAY);
}

/** Scroll the ribbon so `day` is its first whole one, as a swipe does: nothing but the scroll position moves. */
async function scrollToDay(page: Page, day: string): Promise<void> {
    await ribbon(page).evaluate((host, offset) => {
        const root = host.shadowRoot!;
        const cell = root.querySelector<HTMLElement>(".day")!;
        const scroller = root.querySelector<HTMLElement>(".scroller")!;
        const width = cell.getBoundingClientRect().width;
        const from = Math.round((Date.parse(`${cell.dataset.day}T00:00:00Z`) - offset.day) / 86_400_000);
        scroller.scrollLeft = cell.offsetLeft - from * width;
    }, { day: Date.parse(`${day}T00:00:00Z`) });
    await expect(cell(page, day)).toBeAttached();
}

/** The ribbon coming to rest: it reports the days in view then. Asked for before what scrolls it. */
function nextView(page: Page): Promise<void> {
    return ribbon(page).evaluate((host) => new Promise<void>((resolve) => {
        host.addEventListener("ribbon-view", () => resolve(), { once: true });
    }));
}

/** The frame is where the chart's window is. */
async function expectFrameOnChart(page: Page): Promise<void> {
    await expect.poll(async () => {
        const [{ frame }, view] = [await readRibbon(page), await readView(page)];
        // A pixel of a 130 px day is 11 minutes.
        return frame !== null && Math.abs(frame.start - view.start) < 12 && Math.abs(frame.end - view.end) < 12;
    }).toBe(true);
}

/** The bands a day's preview draws anything of, from the baseline up. */
function previewBands(page: Page, day: string): Promise<string[]> {
    return cell(page, day).locator(".lane path:not(.tick)").evaluateAll((paths) => paths
        .filter((path) => path.getAttribute("d") !== "")
        .map((path) => path.getAttribute("class")!));
}

/** A day's SoC bars by hour, as "measured charging". */
function socBars(page: Page, day: string): Promise<Record<number, string>> {
    return cell(page, day).locator(".soc .bar").evaluateAll((bars) => Object.fromEntries(bars.map((bar) => [
        (bar as SVGElement).dataset.hour!,
        bar.getAttribute("class")!.split(" ").slice(1).reverse().join(" "),
    ])));
}

/** Where a time stands on the ribbon, over the previews or another part of the day, in client pixels. */
async function spotAt(page: Page, day: string, minutes: number, part = ".lane"): Promise<{ x: number; y: number }> {
    const [box, lane] = [(await cell(page, day).boundingBox())!, (await cell(page, day).locator(part).boundingBox())!];
    return { x: box.x + (minutes / 1440) * box.width, y: lane.y + lane.height / 2 };
}

/** Press a part of the frame and move `hours` along the ribbon; the button stays down. */
async function holdFrame(page: Page, part: FramePart, hours: number): Promise<void> {
    const { dayWidth } = await readRibbon(page);
    const box = (await ribbon(page).locator(part === "middle" ? ".frame" : `.grip.${part}`).boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (hours * dayWidth) / 24, y, { steps: 8 });
}

async function dragFrame(page: Page, part: FramePart, hours: number): Promise<void> {
    await holdFrame(page, part, hours);
    await page.mouse.up();
}

type AggregatesRequest = { start_date: string; end_date: string; source_hourly?: boolean; house_forecast?: boolean };

/** The day-aggregate reads so far, as `first..last`. */
async function readRanges(page: Page): Promise<string[]> {
    return page.evaluate(() => [...(window as unknown as { __requestedRanges: string[] }).__requestedRanges]);
}

/** Hold every day-aggregate read from here on, until `answerHeld` or `failHeld`. */
async function holdAggregates(page: Page): Promise<void> {
    await page.evaluate(() => {
        const page = window as unknown as {
            __held: Array<{ message: AggregatesRequest; resolve: (reply: unknown) => void; reject: (error: Error) => void }>;
        };
        page.__held = [];
        const inspector = document.querySelector("helman-solar-inspector") as SolarInspector;
        window.__setMockReply(inspector.hass, "helman/solar_bias/day_aggregates", (message: unknown) =>
            new Promise((resolve, reject) => page.__held.push({ message: message as AggregatesRequest, resolve, reject })));
    });
}

function heldRanges(page: Page): Promise<string[]> {
    return page.evaluate(() => (window as unknown as { __held: Array<{ message: AggregatesRequest }> }).__held
        .map(({ message }) => `${message.start_date}..${message.end_date}`));
}

/** Answer the held read `index`, with `extra` over the usual reply; without days in `empty`. */
async function answerHeld(page: Page, index: number, extra: Partial<DayAggregatesPayload> = {}, empty: string[] = []): Promise<void> {
    await page.evaluate(({ index, extra, empty }) => {
        const page = window as unknown as {
            __held: Array<{ message: AggregatesRequest; resolve: (reply: unknown) => void }>;
            __dayAggregates: (message: AggregatesRequest) => DayAggregatesPayload;
        };
        const { message, resolve } = page.__held[index];
        const reply = page.__dayAggregates(message);
        resolve({ ...reply, days: reply.days.filter((row) => !empty.includes(row.date)), ...extra });
    }, { index, extra, empty });
}

test.describe("what the ribbon shows", () => {
    test("it opens on today after a sliver of yesterday, with one read for today", async ({ page }) => {
        await mount(page);
        const state = await readRibbon(page);
        expect(state.todayLeft).toBeCloseTo(22, 0);
        expect(state.days[0]).toBe(dayAt(-1));
        // An eighth of the ribbon a day.
        const width = await ribbon(page).evaluate((host) => host.clientWidth);
        expect(state.dayWidth).toBe(Math.floor(width / 8));
        // The sliver is a hint of more, not a day to read.
        await expect(cell(page, dayAt(-1))).toHaveAttribute("data-waiting", "");
        expect(await readRanges(page)).toEqual([`${TODAY}..${TODAY}`]);
        const request = await page.evaluate(() => window.__mockRequests.find((request) => request.type === "helman/solar_bias/day_aggregates"));
        expect(request).toEqual({ type: "helman/solar_bias/day_aggregates", start_date: TODAY, end_date: TODAY, source_hourly: true });
    });

    test("a day names itself and shows its total, its hours and its battery", async ({ page }) => {
        await mount(page);
        await expect(cell(page, TODAY).locator(".label")).toHaveText("Today");
        await expect(cell(page, dayAt(1)).locator(".label")).toHaveText("Tomorrow");
        await expect(cell(page, "2026-10-23").locator(".label")).toHaveText("Fri 23");
        // 1.4 kWh measured by noon, and 1 kWh in each of the four hours of daylight left.
        await expect(cell(page, TODAY).locator(".total")).toHaveText("5.4 kWh");
        await expect(cell(page, dayAt(OFFERED_DAYS - 1)).locator(".total")).toHaveText("—");
        // Each source's past half solid, the rest hatched; a day ahead has only the hatch, and one past the forecast nothing.
        const measured = ["solar measured", "battery measured", "grid measured"];
        const forecast = ["solar forecast", "battery forecast", "grid forecast"];
        expect((await previewBands(page, TODAY)).sort()).toEqual([...measured, ...forecast].sort());
        expect(await previewBands(page, dayAt(1))).toEqual(forecast);
        expect(await previewBands(page, dayAt(OFFERED_DAYS - 1))).toEqual([]);
        // The battery went down to four, up from eight on, and is forecast from the running hour.
        expect(await socBars(page, TODAY)).toMatchObject({
            3: "measured discharging", 4: "measured idle", 8: "measured charging", 11: "measured charging", 12: "forecast idle", 13: "forecast charging",
        });
        expect(Object.keys(await socBars(page, TODAY))).toHaveLength(24);
        // A day past the forecast has its place, and nothing in it.
        await expect(cell(page, dayAt(OFFERED_DAYS - 1)).locator(".soc")).toBeAttached();
        await expect(cell(page, dayAt(OFFERED_DAYS - 1)).locator(".soc svg")).toHaveCount(0);
    });

    // Today was between 44 and 61 % and is forecast between 52 and 63 %: each gives the day one of its bounds.
    for (const { chartSeries, bars, figures, battery, height } of [
        { chartSeries: ["batterySocActual", "batterySocForecast"], bars: [12, 12], figures: ["63%", "44"], battery: ["Battery: 44–61% measured · 52–63% expected"], height: 86 },
        { chartSeries: ["batterySocActual", "actual"], bars: [12, 0], figures: ["61%", "44"], battery: ["Battery: 44–61% measured"], height: 86 },
        { chartSeries: ["batterySocForecast", "actual"], bars: [0, 12], figures: ["63%", "52"], battery: ["Battery: 52–63% expected"], height: 86 },
        // The solar Diagnostics chart's own list.
        { chartSeries: ["actual", "corrected"], bars: [0, 0], figures: [], battery: [], height: 60 },
    ] as const) {
        test(`a chart limited to ${chartSeries.join(", ")} limits the battery's bars, figures and tooltip, under one frame`, async ({ page }) => {
            await mount(page, { props: { chartSeries } });
            const today = cell(page, TODAY);
            for (const [index, kind] of ["measured", "forecast"].entries()) {
                await expect(today.locator(`.soc .bar.${kind}`)).toHaveCount(bars[index]);
            }
            await expect(today.locator(".soc text")).toHaveText([...figures]);
            const title = (await today.getAttribute("title"))!.split("\n");
            expect(title).toEqual(["Wednesday, October 21, 2026", "Solar: 1.4 kWh measured · 5.4 kWh expected", ...battery]);

            const box = async (selector: string) => (await ribbon(page).locator(selector).boundingBox())!;
            const [track, frame, now] = [await box(".track"), await box(".frame"), await box(".now")];
            const lane = (await today.locator(".lane").boundingBox())!;
            const last = battery.length === 0 ? lane : (await today.locator(".soc").boundingBox())!;
            expect(track.height).toBe(height);
            // The frame's border stands around the pictures, the now line runs over them.
            expect([now.y, now.y + now.height]).toEqual([lane.y, last.y + last.height]);
            expect([frame.y, frame.y + frame.height]).toEqual([lane.y - 2, last.y + last.height + 2]);
        });
    }

    test("the SoC bars go over to the forecast on the full hour, also while another day is selected", async ({ page }) => {
        await mount(page);
        await pressDay(page, dayAt(2));
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(2), loading: false });
        expect(await socBars(page, TODAY)).toMatchObject({ 11: "measured charging", 12: "forecast idle", 13: "forecast charging" });
        await setClock(page, `${TODAY}T13:00:10.000Z`);
        // Nothing read again yet: the hour that ended holds the level it was read at.
        await expect.poll(() => socBars(page, TODAY)).toMatchObject({ 11: "measured charging", 12: "measured idle", 13: "forecast idle", 14: "forecast charging" });
        expect(await readView(page)).toMatchObject({ selected: dayAt(2) });
    });

    // A cell's width alone decides what it writes: today, tomorrow and the day after.
    for (const { language, dayWidth, viewport, phoneDayWidth, weekdays = [], labels, totals, highest } of [
        { dayWidth: 125, viewport: 1200, labels: ["Today", "Tomorrow", "Fri 23"], totals: ["5.4 kWh", "4.0 kWh", "2.0 kWh"], highest: "63%" },
        { dayWidth: 125, phoneDayWidth: 125, labels: ["Today", "Tomorrow", "Fri 23"], totals: ["5.4 kWh", "4.0 kWh", "2.0 kWh"], highest: "63%" },
        { dayWidth: 104, viewport: 900, labels: ["Today", "Tomorrow", "Fri 23"], totals: ["5.4", "4.0", "2.0"], highest: "63%" },
        { dayWidth: 100, phoneDayWidth: 100, labels: ["Today", "Tomorrow", "Fri 23"], totals: ["5.4", "4.0", "2.0"], highest: "63%" },
        { dayWidth: 99, phoneDayWidth: 99, labels: ["Today", "Thu 22", "Fri 23"], totals: ["5.4", "4.0", "2.0"], highest: "63" },
        { dayWidth: 72, labels: ["Today", "Thu 22", "Fri 23"], totals: ["5.4", "4.0", "2.0"], highest: "63" },
        { dayWidth: 70, phoneDayWidth: 70, labels: ["Today", "Thu 22", "Fri 23"], totals: ["5.4", "4.0", "2.0"], highest: "63" },
        { dayWidth: 69, phoneDayWidth: 69, weekdays: ["Today", "Thu", "Fri"], labels: ["21", "22", "23"], totals: ["5.4", "4.0", "2.0"], highest: "63" },
        { dayWidth: 48, phoneDayWidth: 48, weekdays: ["Today", "Thu", "Fri"], labels: ["21", "22", "23"], totals: ["5.4", "4.0", "2.0"], highest: "63" },
        { language: "cs", dayWidth: 104, viewport: 900, labels: ["Dnes", "Zítra", "pá 23."], totals: ["5.4", "4.0", "2.0"], highest: "63%" },
        { language: "cs", dayWidth: 72, labels: ["Dnes", "čt 22.", "pá 23."], totals: ["5.4", "4.0", "2.0"], highest: "63" },
        { language: "cs", dayWidth: 48, phoneDayWidth: 48, weekdays: ["Dnes", "čt", "pá"], labels: ["21.", "22.", "23."], totals: ["5.4", "4.0", "2.0"], highest: "63" },
    ] as Array<{ language?: string; dayWidth: number; viewport?: number; phoneDayWidth?: number; weekdays?: string[]; labels: string[]; totals: string[]; highest: string }>) {
        test(`a day ${dayWidth} px wide ${viewport === undefined ? "on a phone " : ""}reads ${labels.join(", ")}`, async ({ page }) => {
            await mount(page, { language, props: { phoneDayWidth } });
            await page.addStyleTag({ content: "body { font-family: Roboto, Arial, sans-serif; }" });
            await page.setViewportSize({ width: viewport ?? 390, height: 900 });
            await expect.poll(() => readRibbon(page).then((state) => state.dayWidth)).toBe(dayWidth);
            const days = [TODAY, dayAt(1), dayAt(2)];
            const texts = (selector: string) => Promise.all(days.map((day) => cell(page, day).locator(selector).allTextContents())).then((found) => found.flat());
            expect(await texts(".weekday")).toEqual(weekdays);
            expect(await texts(".label")).toEqual(labels);
            expect(await texts(".total")).toEqual(totals);
            await expect(cell(page, TODAY).locator(".highest")).toHaveText(highest);
            // No name is cut, yesterday's beside its placeholder included.
            expect(await ribbon(page).locator(".label").evaluateAll((labels) => labels
                .filter((label) => label.scrollWidth > label.clientWidth).map((label) => label.textContent))).toEqual([]);
            expect((await ribbon(page).locator(".track").boundingBox())!.height).toBe(weekdays.length === 0 ? 86 : 100);
        });
    }

    // The error at its longest, beside the longest name; a day without room for units writes it as a whole number.
    for (const { language, dayWidth, viewport, houseForecastWh = 15860, yesterday, error } of [
        { dayWidth: 125, viewport: 1200, yesterday: "Yesterday", error: "-106.5 %" },
        { dayWidth: 104, viewport: 900, yesterday: "Yesterday", error: "-107" },
        { dayWidth: 72, viewport: 390, yesterday: "Tue 20", error: "-107" },
        { dayWidth: 72, viewport: 390, houseForecastWh: 7200, yesterday: "Tue 20", error: "+6" },
        { language: "cs", dayWidth: 104, viewport: 900, yesterday: "Včera", error: "-107" },
        { language: "cs", dayWidth: 72, viewport: 390, yesterday: "út 20.", error: "-107" },
    ] as Array<{ language?: string; dayWidth: number; viewport: number; houseForecastWh?: number; yesterday: string; error: string }>) {
        test(`with the house in focus a day ${dayWidth} px wide reads ${yesterday} ${error}`, async ({ page }) => {
            await mount(page, { language, houseForecastWh, props: { houseFocus: true } });
            await page.addStyleTag({ content: "body { font-family: Roboto, Arial, sans-serif; }" });
            await page.setViewportSize({ width: viewport, height: 900 });
            await expect.poll(() => readRibbon(page).then((state) => state.dayWidth)).toBe(dayWidth);
            await expect(cell(page, dayAt(-1)).locator(".label")).toHaveText(yesterday);
            // A week and more, so every weekday's name stands beside an error.
            for (let back = 1; back <= 8; back += 1) await expect(cell(page, dayAt(-back)).locator(".total")).toHaveText(error);
            expect(await ribbon(page).locator(".head").evaluateAll((heads) => heads
                .filter((head) => head.scrollWidth > head.clientWidth || head.firstElementChild!.scrollWidth > head.firstElementChild!.clientWidth)
                .map((head) => head.textContent))).toEqual([]);
        });
    }

    for (const [chartSeries, bands] of [
        // The solar Diagnostics chart's own list.
        [["actual", "corrected"], ["solar measured", "solar forecast"]],
        [["houseActual", "batteryActual", "gridForecast"], ["battery measured", "grid forecast"]],
    ] as const) {
        test(`a chart limited to ${chartSeries.join(", ")} limits the preview too`, async ({ page }) => {
            await mount(page, { props: { chartSeries } });
            await expect.poll(() => previewBands(page, TODAY)).toEqual(bands);
        });
    }

    test("on a phone the days scroll inside the card, and a day pressed at the edge comes into view", async ({ page }) => {
        await mount(page);
        await page.setViewportSize({ width: 360, height: 900 });
        await expect.poll(() => readRibbon(page).then((state) => state.dayWidth)).toBe(72);
        expect(await page.locator("helman-solar-inspector .body").evaluate((body) => body.scrollWidth - body.clientWidth)).toBe(0);
        // Still the opening position, at the new width.
        expect((await readRibbon(page)).todayLeft).toBeCloseTo(22, 0);

        await cell(page, dayAt(4)).evaluate((day: HTMLElement) => day.click());
        await expect(cell(page, dayAt(4))).toHaveClass(/selected/);
        await expect(cell(page, dayAt(4))).toBeInViewport({ ratio: 1 });
    });

    test("pressing a day loads it, and pressing it again does not", async ({ page }) => {
        await mount(page);
        const requested = () => page.evaluate(() => [...(window as unknown as { __requestedDates: string[] }).__requestedDates]);
        await cell(page, dayAt(2)).click({ position: { x: 60, y: 8 } });
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(2), following: false, loading: false });
        const before = await requested();
        expect(before).toContain(dayAt(2));
        await cell(page, dayAt(2)).click({ position: { x: 60, y: 8 } });
        await nextFrame(page);
        expect(await requested()).toEqual(before);
    });

    test("with the house in focus it ends today, at its right, and reads the days it opens on", async ({ page }) => {
        // The house Diagnostics chart's own list names no battery; the bar stays, and so does its height.
        await mount(page, { props: { houseFocus: true, chartSeries: ["houseForecast", "houseActual"] } });
        expect((await ribbon(page).locator(".track").boundingBox())!.height).toBe(86);
        const state = await readRibbon(page);
        expect(state.days.at(-1)).toBe(TODAY);
        expect(state.scroll).toBeCloseTo(state.maxScroll, 0);
        expect(state.days).toHaveLength(8);
        await expect.poll(() => readRanges(page)).toEqual([`${TODAY}..${TODAY}`, `${dayAt(-14)}..${dayAt(-1)}`]);
        // 7.68 kWh against 7.2 predicted, in the gauge the calendar draws, and no sun.
        await expect(cell(page, dayAt(-2)).locator(".total")).toHaveText("+6.3 %");
        await expect(cell(page, dayAt(-2)).locator(".day-aggregate-gauge.house")).toHaveText("7.7");
        await expect(cell(page, TODAY).locator(".total")).toHaveText("—");
        await expect(ribbon(page).locator(".lane svg, .soc svg")).toHaveCount(0);
        // Nothing reaches tomorrow: in the evening the window ends with today, and so does the frame's way.
        await setClock(page, `${TODAY}T20:10:00.000Z`);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 12 * HOUR, end: 24 * HOUR, following: true });
        await expectFrameOnChart(page);
        await dragFrame(page, "middle", 5);
        expect(await readView(page)).toMatchObject({ start: 12 * HOUR, end: 24 * HOUR });
    });
});

test.describe("the frame", () => {
    test("stands where the chart's window is", async ({ page }) => {
        await mount(page);
        await expectFrameOnChart(page);
        // Dragged on the chart to a start off the hour, across midnight, and on a coarser grid.
        await mouseDrag(page, -0.3);
        await expect.poll(() => readView(page).then((view) => view.following)).toBe(false);
        await expectFrameOnChart(page);
        await mouseDrag(page, -0.5);
        await expect.poll(() => readView(page).then((view) => view.overlayDate)).not.toBeNull();
        await expectFrameOnChart(page);
        await pressStop(page, "60");
        await expectFrameOnChart(page);
        await pressWindow(page, "sun");
        await expectFrameOnChart(page);
    });

    for (const { name, part, hours, label, view } of [
        { name: "its middle moves the window", part: "middle", hours: -4, label: null, view: { selected: TODAY, start: 7 * HOUR, end: 19 * HOUR, following: false } },
        { name: "its left edge moves the start", part: "start", hours: -3, label: "15 h", view: { selected: TODAY, start: 8 * HOUR, end: 23 * HOUR, following: false } },
        { name: "its left edge stops at 24 h", part: "start", hours: -20, label: "24 h max", view: { selected: TODAY, start: -HOUR, end: 23 * HOUR, following: false } },
        { name: "its right edge moves the end and keeps following", part: "end", hours: -4, label: "8 h", view: { selected: TODAY, start: 11 * HOUR, end: 19 * HOUR, following: true } },
        { name: "its right edge stops at 3 h", part: "end", hours: -11, label: "3 h min", view: { selected: TODAY, start: 11 * HOUR, end: 14 * HOUR, following: true } },
        { name: "its right edge takes a following window deep into tomorrow, with today selected", part: "end", hours: 12, label: "24 h max", view: { selected: TODAY, start: 11 * HOUR, end: 35 * HOUR, following: true } },
        { name: "dropped mostly in tomorrow, it selects tomorrow", part: "middle", hours: 9, label: null, view: { selected: dayAt(1), start: -4 * HOUR, end: 8 * HOUR, following: false } },
    ] as const) {
        test(name, async ({ page }) => {
            await mount(page);
            await expect.poll(() => readView(page)).toMatchObject(OPENING);
            await holdFrame(page, part, hours);
            await expect(ribbon(page).locator(".length")).toHaveText(label === null ? [] : [label]);
            await page.mouse.up();
            await expect.poll(() => readView(page)).toMatchObject(view);
            await expectFrameOnChart(page);
            await expect(ribbon(page).locator(".length")).toHaveCount(0);
        });
    }

    test("with a mouse an hour is a drag also on narrow days, and a jitter is still a press", async ({ page }) => {
        await mount(page);
        await page.setViewportSize({ width: 900, height: 1000 });
        // An hour is then narrower than the 6 px that make a drag elsewhere.
        await expect.poll(() => readRibbon(page).then((state) => state.dayWidth)).toBe(104);
        await dragFrame(page, "middle", 1);
        await expect.poll(() => readView(page)).toMatchObject({ start: 12 * HOUR, end: 24 * HOUR, following: false });
        await dragFrame(page, "start", -1);
        await expect.poll(() => readView(page)).toMatchObject({ start: 11 * HOUR, end: 24 * HOUR });
        await dragFrame(page, "end", -1);
        await expect.poll(() => readView(page)).toMatchObject({ start: 11 * HOUR, end: 23 * HOUR });

        const { x, y } = await spotAt(page, TODAY, 13 * HOUR);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 2, y);
        await page.mouse.up();
        await expect.poll(() => readView(page).then((view) => (view.start + view.end) / 2)).toBeLessThan(15 * HOUR);
    });

    test("its right edge ends a following held at the end of the range, and leaves the start", async ({ page }) => {
        await mount(page, { props: { houseFocus: true } });
        await setClock(page, `${TODAY}T20:10:00.000Z`);
        const held = { selected: TODAY, start: 12 * HOUR, end: 24 * HOUR, following: true };
        await expect.poll(() => readView(page)).toMatchObject(held);
        await holdFrame(page, "end", -4);
        await expect.poll(() => readView(page)).toMatchObject({ start: 12 * HOUR, end: 20 * HOUR, following: false });
        await expectFrameOnChart(page);
        // Taken back within the same drag, nothing has changed.
        const { x, y } = await spotAt(page, TODAY, 24 * HOUR);
        await page.mouse.move(x + 11, y);
        await expect.poll(() => readView(page)).toMatchObject(held);
        await page.mouse.up();
        await dragFrame(page, "end", -4);
        await pressDay(page, dayAt(-1));
        await pressDay(page, TODAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 12 * HOUR, end: 20 * HOUR, following: false });
    });

    test("stopped by its left edge, today no longer goes back to following", async ({ page }) => {
        await mount(page);
        await dragFrame(page, "start", -2);
        await pressDay(page, dayAt(1));
        await pressDay(page, TODAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 9 * HOUR, end: 23 * HOUR, following: false });
    });

    test("keeps a window on the quarter hour there", async ({ page }) => {
        await mount(page, { props: { slotMinutesDefault: 15 } });
        await mouseDrag(page, 0.27);
        const { start, end } = await expect.poll(() => readView(page).then((view) => view.start % 60)).not.toBe(0).then(() => readView(page));
        await dragFrame(page, "middle", 2);
        await expect.poll(() => readView(page)).toMatchObject({ start: start + 2 * HOUR, end: end + 2 * HOUR });
        await dragFrame(page, "start", 3);
        await expect.poll(() => readView(page)).toMatchObject({ start: start + 5 * HOUR, end: end + 2 * HOUR });
    });

    test("held near an end, it scrolls the ribbon under it", async ({ page }) => {
        await mount(page);
        const before = await readRibbon(page);
        const box = (await ribbon(page).boundingBox())!;
        await holdFrame(page, "middle", -2);
        await page.mouse.move(box.x + 4, box.y + 40);
        await expect.poll(() => readRibbon(page).then((state) => state.scroll)).toBeLessThan(before.scroll - 3 * before.dayWidth);
        await page.mouse.up();
        // Dropped days away, on a day the card had not loaded.
        await expect.poll(() => readView(page).then((view) => view.selected! < dayAt(-1) && !view.loading)).toBe(true);
        await expectFrameOnChart(page);
    });

    test("dropped on a day not loaded, it stays there and the card loads that day", async ({ page }) => {
        await mount(page);
        await dragFrame(page, "middle", 72);
        const dropped = { selected: dayAt(3), start: 11 * HOUR, end: 23 * HOUR, following: false };
        await expect.poll(() => readView(page)).toMatchObject({ ...dropped, loading: false });
        await expectFrameOnChart(page);
        await expect(page.locator("helman-solar-inspector helman-solar-day-chart:not([overlay])")).toHaveJSProperty("date", dayAt(3));
    });

    test("a failed load leaves it where it was dropped, with the error note", async ({ page }) => {
        await mount(page, { failedDates: [dayAt(3)] });
        await dragFrame(page, "middle", 72);
        await expect(page.locator("helman-solar-inspector .body > .note")).toContainText("No such day");
        const { frame } = await readRibbon(page);
        await expect(cell(page, dayAt(3))).toHaveClass(/selected/);
        expect(frame!.start).toBeCloseTo(11 * HOUR, -1);
        expect(frame!.end).toBeCloseTo(23 * HOUR, -1);
    });

    test("dragged back from a day that failed to load, it takes the error along", async ({ page }) => {
        await mountThreeDays(page, { failedDates: [TOMORROW] });
        await pressDay(page, TOMORROW);
        const note = page.locator("helman-solar-inspector .body > .note");
        await expect(note).toContainText("No such day");
        await dragFrame(page, "middle", -24);
        await expect.poll(() => readView(page)).toMatchObject({ ...OPENING, following: false });
        await expect(note).toHaveCount(0);
    });

    test("dropped on a day whose quiet read is still on its way, that older answer does not undo the newer one", async ({ page }) => {
        await mountThreeDays(page, {});
        await page.evaluate(() => {
            const answers: Array<() => void> = [];
            Object.assign(window, { __answers: answers });
            const inspector = document.querySelector("helman-solar-inspector") as SolarInspector;
            const { range } = dayRange(inspector);
            window.__setMockReply(inspector.hass, "helman/solar_bias/inspector", (message: { date?: unknown }) => new Promise((resolve) => {
                const correctedWh = 1000 * (answers.length + 1);
                answers.push(() => resolve(window.__inspectorDay({
                    date: String(message.date), range, totals: { correctedWh },
                    series: { corrected: [{ slot: "12:00", valueWh: 100 }] },
                })));
            }));
            function dayRange(inspector: SolarInspector) {
                const chart = inspector.shadowRoot!.querySelector("helman-solar-day-chart") as HTMLElement & { view: { range: { minDate: string; maxDate: string } } };
                return chart.view;
            }
        });
        const answers = () => page.evaluate(() => (window as unknown as { __answers: unknown[] }).__answers.length);
        const answer = (index: number) => page.evaluate((index) => (window as unknown as { __answers: Array<() => void> }).__answers[index](), index);
        const total = () => dayChart(page).evaluate((chart) => chart.view!.totals.correctedWh);
        await holdFrame(page, "middle", 9);
        await expect.poll(answers).toBe(1);
        await page.mouse.up();
        await expect.poll(answers).toBe(2);
        await answer(1);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, loading: false });
        expect(await total()).toBe(2000);
        await answer(0);
        await nextFrame(page);
        expect(await total()).toBe(2000);
    });

    test("dragged from a half hour onto a day kept by the hour, it lands on the hour", async ({ page }) => {
        await mountThreeDays(page, { hourlyDates: [YESTERDAY] });
        await scrollToDay(page, YESTERDAY);
        await mouseDrag(page, 0.2);
        await expect.poll(() => readView(page).then((view) => [view.start % 60, view.selected])).toEqual([30, TODAY]);
        const { start } = await readView(page);
        await dragFrame(page, "middle", -24);
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, start: start + 30, end: start + 30 + 12 * HOUR });
        await expect(windowControl(page).locator).toHaveJSProperty("slotMinutes", 60);
        await expectFrameOnChart(page);
    });

    test("held while the first range arrives, it stays under the pointer", async ({ page }) => {
        await mountThreeDays(page, { heldDates: [TODAY] });
        await expect(ribbon(page).locator(".frame")).toBeAttached();
        await holdFrame(page, "middle", 1);
        await expect.poll(() => readRibbon(page).then((state) => state.frame!.start)).toBeCloseTo(12 * HOUR, -1);
        await releaseDay(page, TODAY);
        await expect(cell(page, YESTERDAY)).toBeAttached();
        await page.mouse.up();
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 12 * HOUR, end: 24 * HOUR, following: false });
    });

    for (const how of ["Escape", "pointercancel"] as const) {
        test(`a drag called off by ${how} puts it and the chart back`, async ({ page }) => {
            await mount(page);
            await holdFrame(page, "middle", 26);
            await expect.poll(() => readRibbon(page).then((state) => state.frame!.start)).not.toBeCloseTo(11 * HOUR, -1);
            if (how === "Escape") await page.keyboard.press("Escape");
            else await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, pointerType: "mouse" })));
            await page.mouse.up();
            await expect.poll(() => readView(page)).toMatchObject({ ...OPENING, loading: false });
            await expectFrameOnChart(page);
        });
    }

    test("dragging it redraws no day", async ({ page }) => {
        await mount(page);
        await ribbon(page).evaluate((host) => {
            const mutated: string[] = [];
            Object.assign(window, { __mutatedDays: mutated });
            const observer = new MutationObserver((records) => mutated.push(...records.map((record) => (record.target as Element).className)));
            for (const day of host.shadowRoot!.querySelectorAll(".day")) {
                observer.observe(day, { subtree: true, childList: true, attributes: true, characterData: true });
            }
        });
        await dragFrame(page, "middle", -5);
        await expect.poll(() => readView(page).then((view) => view.start)).toBe(6 * HOUR);
        expect(await page.evaluate(() => (window as unknown as { __mutatedDays: string[] }).__mutatedDays)).toEqual([]);
    });
});

test.describe("pressing a spot", () => {
    for (const { name, before, day, minutes, part, view, options } of [
        { name: "a spike ahead", day: dayAt(2), minutes: 15 * HOUR, view: { start: 9 * HOUR, end: 21 * HOUR } },
        { name: "on the SoC bars", part: ".soc", day: dayAt(2), minutes: 15 * HOUR, view: { start: 9 * HOUR, end: 21 * HOUR } },
        { name: "just after midnight, whose window reaches into the day before", day: dayAt(2), minutes: HOUR, view: { start: -5 * HOUR, end: 7 * HOUR } },
        { name: "on today while following", day: TODAY, minutes: 5 * HOUR, view: { start: -HOUR, end: 11 * HOUR } },
        { name: "inside the frame", day: TODAY, minutes: 20 * HOUR, view: { start: 14 * HOUR, end: 26 * HOUR } },
        { name: "on the frame's grip", day: TODAY, minutes: 9.5 * HOUR, view: { start: 3.5 * HOUR, end: 15.5 * HOUR } },
        { name: "at the first day's start, where the window stops", options: { minDaysBack: 0 }, day: TODAY, minutes: HOUR, view: { start: 0, end: 12 * HOUR } },
        { name: "at the last day's end, where it stops too", before: (page: Page) => scrollToDay(page, dayAt(OFFERED_DAYS - 1)), day: dayAt(OFFERED_DAYS - 1), minutes: 23 * HOUR, view: { start: 12 * HOUR, end: 24 * HOUR } },
        { name: "with the sun hours on screen, whose length it keeps", before: (page: Page) => pressWindow(page, "sun"), day: dayAt(2), minutes: 17 * HOUR, view: { start: 13 * HOUR, end: 21 * HOUR } },
        { name: "with a whole day on screen", before: (page: Page) => pressWindow(page, "whole-day"), day: dayAt(2), minutes: 15 * HOUR, view: { start: 3 * HOUR, end: 27 * HOUR } },
    ] as Array<{ name: string; before?: (page: Page) => Promise<void>; day: string; minutes: number; part?: string; view: { start: number; end: number }; options?: ManyDaysOptions }>) {
        test(name, async ({ page }) => {
            await mount(page, options);
            await before?.(page);
            const { x, y } = await spotAt(page, day, minutes, part);
            await page.mouse.click(x, y);
            await expect.poll(() => readView(page)).toMatchObject({ ...view, selected: day, following: false, loading: false });
            await expectFrameOnChart(page);
            // Placed by the reader: the next day keeps these hours, and today does not go back to the clock.
            await pressDay(page, dayAt(3));
            await pressDay(page, TODAY);
            await expect.poll(() => readView(page)).toMatchObject({ ...view, selected: TODAY, following: false });
        });
    }

    test("on a day kept by the hour stays in the middle, until the window is placed anew", async ({ page }) => {
        await mountThreeDays(page, { hourlyDates: [YESTERDAY] });
        // The whole pixel nearest 14:22: 08:30 on the half-hour grid it is pressed on, 08:00 on the hourly one that loads.
        const press = async (day: string) => {
            const { x, y } = await spotAt(page, day, 14 * HOUR + 22);
            await page.mouse.click(Math.round(x), y);
        };
        await press(TODAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 8.5 * HOUR, end: 20.5 * HOUR });
        await dragFrame(page, "middle", 2);
        await pressStop(page, "60");
        await expect.poll(() => readView(page)).toMatchObject({ start: 11 * HOUR, end: 23 * HOUR });

        await pressStop(page, "30");
        await scrollToDay(page, YESTERDAY);
        await press(YESTERDAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, start: 8 * HOUR, end: 20 * HOUR, loading: false });
        await expect(windowControl(page).locator).toHaveJSProperty("slotMinutes", 60);
    });

    test("scrolls no further than the frame needs, also on today", async ({ page }) => {
        await mount(page);
        const { scroll, dayWidth } = await readRibbon(page);
        let spot = await spotAt(page, dayAt(3), 12 * HOUR);
        await page.mouse.click(spot.x, spot.y);
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(3), start: 6 * HOUR, end: 18 * HOUR });
        await expectFrameOnChart(page);
        expect((await readRibbon(page)).scroll).toBe(scroll);
        // Four hours of yesterday come in at the left, a grip's width inside; not today's opening place.
        spot = await spotAt(page, TODAY, 2 * HOUR);
        await page.mouse.click(spot.x, spot.y);
        await expect.poll(() => readRibbon(page).then((state) => state.scroll)).toBeCloseTo(scroll - dayWidth / 6, 0);
        await expectFrameOnChart(page);
    });

    for (const [name, props, choose] of [
        ["the keyboard has none to go to", {}, async (page: Page) => {
            await cell(page, dayAt(-2)).focus();
            await page.keyboard.press("Enter");
        }],
        ["the house's days have none to go to", { houseFocus: true }, async (page: Page) => {
            const { x, y } = await spotAt(page, dayAt(-2), 20 * HOUR);
            await page.mouse.click(x, y);
        }],
    ] as const) {
        test(`${name}, so the day keeps the hours`, async ({ page }) => {
            await mount(page, { props });
            await choose(page);
            await expect.poll(() => readView(page)).toMatchObject({ ...OPENING, selected: dayAt(-2), following: false });
            await pressDay(page, TODAY);
            await expect.poll(() => readView(page)).toMatchObject(OPENING);
        });
    }

    test("the last press wins, also on a day still loading", async ({ page }) => {
        await mountThreeDays(page, { heldDates: [TOMORROW] });
        for (const [minutes, start] of [[8 * HOUR, 2 * HOUR], [16 * HOUR, 10 * HOUR]]) {
            const { x, y } = await spotAt(page, TOMORROW, minutes);
            await page.mouse.click(x, y);
            // Today's figures at the new hours, dimmed, and the frame there at once.
            await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start, end: start + 12 * HOUR, loading: true });
            await expectFrameOnChart(page);
        }
        await releaseDay(page, TOMORROW);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: 10 * HOUR, end: 22 * HOUR, loading: false });
        expect((await requestedDates(page)).filter((day) => day === TOMORROW)).toHaveLength(1);
    });
});

test.describe("scrolling", () => {
    test("browses without touching the day, the window or following, and the button leads back", async ({ page }) => {
        await mount(page);
        await expect(ribbon(page).locator(".show-window")).toHaveCount(0);
        await scrollToDay(page, dayAt(-20));
        await expect.poll(() => readRibbon(page).then((state) => state.days)).toContain(dayAt(-20));
        expect(await readView(page)).toMatchObject(OPENING);

        await expect(ribbon(page).locator(".show-window")).toHaveText("→ Today");
        await ribbon(page).locator(".show-window").click();
        await expect.poll(() => readRibbon(page).then((state) => state.todayLeft)).toBeCloseTo(22, 0);
        await expect(ribbon(page).locator(".show-window")).toHaveCount(0);

        // So does the day view's own way back to now.
        await scrollToDay(page, dayAt(-20));
        await windowControl(page).locator.locator(".following").click();
        await expect.poll(() => readRibbon(page).then((state) => state.todayLeft)).toBeCloseTo(22, 0);
        expect(await readView(page)).toMatchObject(OPENING);
    });

    test("a change of the window scrolls only for the frame, not for its day", async ({ page }) => {
        await mount(page);
        // Today's first hours are out of view, its window is not.
        await ribbon(page).evaluate((host) => { host.shadowRoot!.querySelector(".scroller")!.scrollLeft += 50; });
        await nextFrame(page);
        const { scroll } = await readRibbon(page);
        for (const act of [() => pressWindow(page, "shorter"), () => mouseDrag(page, 0.05), () => pressWindow(page, "half-day")]) {
            const before = await readView(page);
            await act();
            await expect.poll(() => readView(page)).not.toEqual(before);
            await nextFrame(page);
            expect((await readRibbon(page)).scroll).toBe(scroll);
        }
        await scrollToDay(page, dayAt(-20));
        await expect(ribbon(page).locator(".show-window")).toBeVisible();
        await pressWindow(page, "shorter");
        await expect(ribbon(page).locator(".frame")).toBeInViewport({ ratio: 1 });
    });

    test("with a mouse, pulling it beside the frame scrolls, and lands no click on a day", async ({ page }) => {
        await mount(page);
        const { scroll, dayWidth } = await readRibbon(page);
        const box = (await cell(page, dayAt(3)).boundingBox())!;
        await page.mouse.move(box.x + 10, box.y + 10);
        await page.mouse.down();
        await page.mouse.move(box.x + 10 + 2 * dayWidth, box.y + 10, { steps: 6 });
        await page.mouse.up();
        expect((await readRibbon(page)).scroll).toBeCloseTo(scroll - 2 * dayWidth, 0);
        await nextFrame(page);
        expect(await readView(page)).toMatchObject(OPENING);
        // The next press is a press again.
        await cell(page, dayAt(1)).click({ position: { x: 40, y: 8 } });
        await expect.poll(() => readView(page).then((view) => view.selected)).toBe(dayAt(1));
    });

    test("the vertical wheel scrolls the page", async ({ page }) => {
        await mount(page);
        await page.evaluate(() => { document.body.style.height = "4000px"; });
        const { scroll } = await readRibbon(page);
        await cell(page, dayAt(3)).hover({ position: { x: 40, y: 8 } });
        await page.mouse.wheel(0, 300);
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
        expect((await readRibbon(page)).scroll).toBe(scroll);
    });

    for (const [name, width, props] of [
        ["wide days", 1400, {}],
        ["narrow days", 900, {}],
        ["the house's days", 1400, { houseFocus: true }],
    ] as const) {
        test(`the arrows leave the previews and the frame's grips free, with ${name}`, async ({ page }) => {
            await mount(page, { props });
            await page.setViewportSize({ width, height: 1000 });
            await scrollToDay(page, dayAt(-10));
            await expect(ribbon(page).locator(".arrow")).toHaveCount(2);
            const lane = (await cell(page, dayAt(-9)).locator(".lane").boundingBox())!;
            const back = (await ribbon(page).locator(".show-window").boundingBox())!;
            for (const arrow of await ribbon(page).locator(".arrow").all()) {
                const box = (await arrow.boundingBox())!;
                expect(box.y + box.height).toBeLessThanOrEqual(lane.y);
                expect(box.x + box.width <= back.x || box.x >= back.x + back.width || box.y + box.height <= back.y).toBe(true);
            }
        });
    }

    test("the arrows appear for the keyboard and page through the days", async ({ page }) => {
        await mount(page);
        const earlier = ribbon(page).getByRole("button", { name: "Earlier days" });
        await expect(earlier).toHaveCSS("opacity", "0");
        await cell(page, TODAY).focus();
        await page.keyboard.press("Tab");
        await expect(earlier).toHaveCSS("opacity", "1");
        await earlier.focus();
        await page.keyboard.press("Enter");
        await expect.poll(() => readRibbon(page).then((state) => state.days)).not.toContain(dayAt(1));
    });
});

test.describe("reading the past", () => {
    test("the days settled on are read in a block of 14, under placeholders that can be pressed", async ({ page }) => {
        await mount(page);
        await holdAggregates(page);
        await scrollToDay(page, dayAt(-10));
        // Back from the newest day in view.
        await expect.poll(() => heldRanges(page)).toEqual([`${dayAt(-16)}..${dayAt(-3)}`]);
        await expect(cell(page, dayAt(-9))).toHaveAttribute("data-waiting", "");
        await expect(cell(page, dayAt(-9)).locator(".label")).toHaveText("Mon 12");
        await expect(cell(page, dayAt(-9)).locator(".total")).toHaveText("");

        await cell(page, dayAt(-9)).click({ position: { x: 40, y: 8 } });
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(-9), loading: false });

        // Nothing moves as they arrive, and a day without data says so.
        const before = await readRibbon(page);
        await answerHeld(page, 0, {}, [dayAt(-8)]);
        await expect(cell(page, dayAt(-9)).locator(".total")).toHaveText("6.0 kWh");
        await expect(cell(page, dayAt(-8)).locator(".total")).toHaveText("—");
        expect((await readRibbon(page)).scroll).toBe(before.scroll);
        expect(await heldRanges(page)).toHaveLength(1);
    });

    test("a day's last SoC bar is grey until the day after it arrives, and then takes its level and direction", async ({ page }) => {
        await mount(page);
        await holdAggregates(page);
        await scrollToDay(page, dayAt(-20));
        await expect.poll(() => heldRanges(page)).toEqual([`${dayAt(-26)}..${dayAt(-13)}`]);
        await scrollToDay(page, dayAt(-13));
        await expect.poll(() => heldRanges(page)).toHaveLength(2);
        const lastBar = async () => {
            const height = Number(await cell(page, dayAt(-13)).locator('.soc .bar[data-hour="23"]').getAttribute("height"));
            return { kind: (await socBars(page, dayAt(-13)))[23], pct: Math.round((height / 16) * 100) };
        };
        await answerHeld(page, 0);
        await expect(cell(page, dayAt(-13))).not.toHaveAttribute("data-waiting");
        await expect(cell(page, dayAt(-12))).toHaveAttribute("data-waiting", "");
        expect(await lastBar()).toEqual({ kind: "measured idle", pct: 38 });
        await answerHeld(page, 1);
        await expect(cell(page, dayAt(-12))).not.toHaveAttribute("data-waiting");
        expect(await lastBar()).toEqual({ kind: "measured discharging", pct: 30 });
    });

    test("a swipe reads only where it ends", async ({ page }) => {
        await mount(page);
        await ribbon(page).evaluate(async (host) => {
            const scroller = host.shadowRoot!.querySelector<HTMLElement>(".scroller")!;
            // Some 40 days, a frame at a time: never at rest on the way.
            for (let step = 0; step < 10; step += 1) {
                scroller.scrollLeft -= scroller.clientWidth / 2;
                await new Promise((resolve) => requestAnimationFrame(resolve));
            }
        });
        await expect.poll(() => readRanges(page)).toHaveLength(2);
        const [, range] = await readRanges(page);
        const [first, last] = range.split("..");
        const { days } = await readRibbon(page);
        expect(days.includes(last) || last > days.at(-1)!).toBe(true);
        expect(last < dayAt(-25)).toBe(true);
        expect((Date.parse(last) - Date.parse(first)) / 86_400_000).toBe(13);
    });

    test("a read whose statistics failed shows no dash, and is made again when the days come back into view", async ({ page }) => {
        await mount(page);
        await holdAggregates(page);
        await scrollToDay(page, dayAt(-10));
        await expect.poll(() => heldRanges(page)).toHaveLength(1);
        await answerHeld(page, 0, { days: [], statisticsFailed: true });
        await nextFrame(page);
        await expect(cell(page, dayAt(-9))).toHaveAttribute("data-waiting", "");

        const settled = nextView(page);
        await scrollToDay(page, dayAt(1));
        await settled;
        await scrollToDay(page, dayAt(-10));
        await expect.poll(() => heldRanges(page)).toHaveLength(2);
        await answerHeld(page, 1);
        await expect(cell(page, dayAt(-9)).locator(".total")).toHaveText("6.0 kWh");
    });

    test("back on the same connection, the days whose read broke and today are read again under what is known", async ({ page }) => {
        await mount(page);
        await holdAggregates(page);
        await scrollToDay(page, dayAt(-10));
        const block = `${dayAt(-16)}..${dayAt(-3)}`;
        await expect.poll(() => heldRanges(page)).toEqual([block]);
        await answerHeld(page, 0, { days: [], statisticsFailed: true });
        await nextFrame(page);
        expect(await page.evaluate(() => window.__fireReconnected())).toBe(1);
        await expect.poll(() => heldRanges(page)).toEqual([block, `${TODAY}..${TODAY}`, block]);
        await expect(cell(page, TODAY)).not.toHaveAttribute("data-waiting");
        // Off the page it listens no more.
        expect(await page.evaluate(() => {
            document.querySelector("helman-solar-inspector")!.remove();
            return window.__fireReconnected();
        })).toBe(0);
    });

    test("a refresh reads today again, a reconnect everything, and neither scrolls", async ({ page }) => {
        await mount(page);
        await scrollToDay(page, dayAt(-10));
        await expect(cell(page, dayAt(-9)).locator(".total")).toHaveText("6.0 kWh");
        const { scroll } = await readRibbon(page);
        const before = (await readRanges(page)).length;

        await page.evaluate(() => window.__fireDataChanged("plan"));
        await expect.poll(async () => (await readRanges(page)).slice(before)).toEqual([`${TODAY}..${TODAY}`]);
        await expect(cell(page, dayAt(-9)).locator(".total")).toHaveText("6.0 kWh");

        await page.evaluate(() => {
            const inspector = document.querySelector("helman-solar-inspector") as SolarInspector;
            inspector.hass = { ...inspector.hass, connection: { ...inspector.hass.connection } } as typeof inspector.hass;
        });
        await expect.poll(async () => (await readRanges(page)).slice(before + 1)).toEqual([
            `${TODAY}..${TODAY}`, `${dayAt(-16)}..${dayAt(-3)}`,
        ]);
        expect((await readRibbon(page)).scroll).toBe(scroll);
    });

    test("at midnight the day that ended is read again, and the ribbon stays where it is", async ({ page }) => {
        await mount(page);
        const { scroll } = await readRibbon(page);
        const before = (await readRanges(page)).length;
        await setClock(page, `${dayAt(1)}T00:10:00.000Z`);
        await expect.poll(async () => (await readRanges(page)).slice(before).sort()).toEqual([
            `${TODAY}..${TODAY}`, `${dayAt(1)}..${dayAt(1)}`,
        ]);
        await expect(cell(page, TODAY).locator(".label")).toHaveText("Yesterday");
        // Following took the window along: an hour of the day that ended is still in it.
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(1), start: -HOUR, end: 11 * HOUR, following: true });
        await expectFrameOnChart(page);
        expect((await readRibbon(page)).scroll).toBe(scroll);
    });
});

test.describe("with a finger", () => {
    test.use({ hasTouch: true });

    /** A one-finger drag from a point, as the browser itself sees it: native scrolling included. */
    async function touchDrag(page: Page, from: { x: number; y: number }, dx: number): Promise<void> {
        const session = await page.context().newCDPSession(page);
        const send = (type: "touchStart" | "touchMove" | "touchEnd", x?: number) => session.send("Input.dispatchTouchEvent", {
            type, touchPoints: x === undefined ? [] : [{ x, y: from.y }],
        });
        await send("touchStart", from.x);
        for (let step = 1; step <= 10; step += 1) await send("touchMove", from.x + (dx * step) / 10);
        await send("touchEnd");
        await session.detach();
    }

    /** A swipe runs on after the finger is gone: wait until the ribbon stands. */
    async function flingEnded(page: Page): Promise<void> {
        await ribbon(page).evaluate(async (host) => {
            const scroller = host.shadowRoot!.querySelector(".scroller")!;
            for (let still = 0, last = scroller.scrollLeft; still < 10; last = scroller.scrollLeft) {
                await new Promise((resolve) => requestAnimationFrame(resolve));
                still = scroller.scrollLeft === last ? still + 1 : 0;
            }
        });
    }

    async function centreOf(page: Page, selector: string): Promise<{ x: number; y: number }> {
        const box = (await ribbon(page).locator(selector).boundingBox())!;
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }

    test("a swipe beside the frame scrolls, and one on the frame moves the window", async ({ page }) => {
        await mount(page);
        await page.setViewportSize({ width: 390, height: 900 });
        await expect.poll(() => readRibbon(page).then((state) => state.dayWidth)).toBe(72);
        // Wide enough for a finger, and as much of yesterday to match.
        await expect.poll(() => readRibbon(page).then((state) => state.todayLeft)).toBeCloseTo(34, 0);
        const { scroll, dayWidth } = await readRibbon(page);
        await touchDrag(page, { x: 300, y: (await centreOf(page, ".frame")).y }, 140);
        await expect.poll(() => readRibbon(page).then((state) => state.scroll)).toBeLessThan(scroll - 60);
        await flingEnded(page);
        expect(await readView(page)).toMatchObject(OPENING);

        await ribbon(page).evaluate((host, scroll) => { host.shadowRoot!.querySelector(".scroller")!.scrollLeft = scroll; }, scroll);
        await touchDrag(page, await centreOf(page, ".frame"), (-3 * dayWidth) / 24);
        await expect.poll(() => readView(page)).toMatchObject({ start: 8 * HOUR, end: 20 * HOUR, following: false });
        expect((await readRibbon(page)).scroll).toBeCloseTo(scroll, 0);
    });

    test("a tap brings its time to the middle, beside the frame and on a grip", async ({ page }) => {
        await mount(page);
        await page.setViewportSize({ width: 390, height: 900 });
        await expect.poll(() => readRibbon(page).then((state) => state.todayLeft)).toBeCloseTo(34, 0);
        // The left grip reaches six hours before the frame.
        for (const [day, minutes, start] of [[dayAt(1), 15 * HOUR, 9 * HOUR], [dayAt(1), 6 * HOUR, 0]] as const) {
            const { x, y } = await spotAt(page, day, minutes);
            await page.touchscreen.tap(x, y);
            await expect.poll(() => readView(page)).toMatchObject({ selected: day, start, end: start + 12 * HOUR, following: false, loading: false });
            await expectFrameOnChart(page);
        }
    });

    test("the grips are whole at both ends of the range, and resize there", async ({ page }) => {
        await mount(page, { minDaysBack: 3 });
        await page.setViewportSize({ width: 390, height: 900 });
        for (const { day, part, by, view } of [
            { day: dayAt(-3), part: "start", by: 5, view: { start: 5 * HOUR, end: 24 * HOUR } },
            { day: dayAt(OFFERED_DAYS - 1), part: "end", by: -5, view: { start: 0, end: 19 * HOUR } },
        ] as const) {
            await scrollToDay(page, day);
            await pressDay(page, day);
            await pressWindow(page, "whole-day");
            await expect.poll(() => readView(page)).toMatchObject({ selected: day, start: 0, end: 24 * HOUR });
            await expect(ribbon(page).locator(`.grip.${part}`)).toBeInViewport({ ratio: 0.99 });
            const { dayWidth } = await readRibbon(page);
            await touchDrag(page, await centreOf(page, `.grip.${part}`), (by * dayWidth) / 24);
            await expect.poll(() => readView(page)).toMatchObject({ selected: day, ...view });
            await expectFrameOnChart(page);
        }
    });
});
