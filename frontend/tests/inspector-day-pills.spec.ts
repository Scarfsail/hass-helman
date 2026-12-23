import { test, expect, type Page } from "@playwright/test";

import type { FramePart } from "../cards/helman-solar-inspector/day-ribbon-geometry";
import { nextFrame } from "./support/card-page";
import { answerHeld, cell, heldRanges, holdAggregates, previewBands, readRanges, socBars, spotAt, touchDrag } from "./support/day-line";
import { pressStop, pressWindow } from "./support/inspector";
import { selectedSpan } from "./support/inspector-aggregate-harness";
import type { SolarInspector } from "./support/elements";
import { OFFERED_DAYS, dayAt, loadCardBundle, mountManyDays, type ManyDaysOptions } from "./support/many-days-inspector";
import { pressDay, readView, releaseDay, requestedDates, setClock } from "./support/pan-inspector";

/**
 * The inspector's calendar, open over the day view: that it draws the ribbon's
 * days, what pressing and dragging in it does, that neither scrolls it, how a
 * window across the end of a week behaves, and which days it reads.
 *
 * What a day draws and how a drag is held to its limits is the ribbon's too:
 * `inspector-day-ribbon.spec.ts` and `inspector-day-ribbon-geometry.spec.ts`. The
 * month view's calendar is `inspector-pill-chart-link.spec.ts`.
 */

const HOUR = 60;
/** A Wednesday. The weeks here begin on a Monday. */
const TODAY = dayAt(0);
const SUNDAY = "2026-10-25";
const MONDAY = "2026-10-26";
const LAST_DAY = dayAt(OFFERED_DAYS - 1);
/** At noon a following window opens an hour before now, 12 h long. */
const OPENING = { selected: TODAY, start: 11 * HOUR, end: 23 * HOUR, following: true };

const calendar = (page: Page) => page.locator("helman-solar-day-pills");
const scroller = (page: Page) => calendar(page).locator(".scroller");
const frames = (page: Page) => calendar(page).locator(".frame");

type MountOptions = ManyDaysOptions & { width?: number; settled?: boolean };

/** Mount the inspector with its calendar open, and unless told otherwise with the days in it read. */
async function mount(page: Page, { width = 1200, settled = true, ...options }: MountOptions = {}): Promise<void> {
    await page.setViewportSize({ width, height: 1000 });
    // Jumps are instant, so what one brings into view can be read at once.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await loadCardBundle(page);
    await mountManyDays(page, { minDaysBack: 120, firstWeekday: "monday", measureToday: true, ...options });
    await toggleCalendar(page);
    await expect(cell(page, TODAY)).toBeInViewport({ ratio: 1 });
    if (settled) await expect(cell(page, "2026-10-19")).not.toHaveAttribute("data-waiting");
}

const toggleCalendar = (page: Page) => page.locator("helman-solar-inspector .nav-more").click();

/** Go to a month with the year and month rows over the calendar. */
async function browseMonth(page: Page, month: string): Promise<void> {
    await page.locator(`helman-solar-span-pills .years .pill[data-span="${month.slice(0, 4)}-01-01"]`).click();
    await page.locator(`helman-solar-span-pills .months .pill[data-span="${month}-01"]`).click();
    await expect.poll(() => browsedMonth(page)).toBe(`${month}-01`);
}

/** The month the rows over the calendar light. */
const browsedMonth = (page: Page) =>
    page.locator("helman-solar-span-pills .months .pill.selected").getAttribute("data-span");

/** The first days of the weeks wholly in view, and how far the calendar is scrolled. */
function readCalendar(page: Page): Promise<{ weeks: string[]; scroll: number; held: number }> {
    return calendar(page).evaluate((host) => {
        const scroller = host.shadowRoot!.querySelector(".scroller")!;
        const box = scroller.getBoundingClientRect();
        const lines = [...scroller.querySelectorAll("helman-solar-day-line")];
        return {
            weeks: lines.filter((line) => {
                const rect = line.getBoundingClientRect();
                return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
            }).map((line) => line.shadowRoot!.querySelector<HTMLElement>(".day")!.dataset.day!),
            scroll: scroller.scrollTop,
            held: lines.length,
        };
    });
}

/** The pieces of the frame in minutes from `day`'s midnight, off the pixels they are drawn at, with the grips each has. */
function readPieces(page: Page, day: string): Promise<Array<{ start: number; end: number; grips: string[] }>> {
    return frames(page).evaluateAll((pieces, day) => pieces.map((piece) => {
        const cell = piece.parentElement!.querySelector<HTMLElement>(".day")!;
        const [rect, first] = [piece.getBoundingClientRect(), cell.getBoundingClientRect()];
        const origin = (Date.parse(cell.dataset.day!) - Date.parse(day)) / 60_000;
        const minutes = (x: number) => origin + ((x - first.left) / first.width) * 1440;
        return {
            start: minutes(rect.left), end: minutes(rect.right),
            grips: [...piece.querySelectorAll<HTMLElement>(".grip")].map((grip) => grip.dataset.part!),
        };
    }), day);
}

/** The frame is where the chart's window is, over however many weeks. */
async function expectFrameOnChart(page: Page): Promise<void> {
    await expect.poll(async () => {
        const view = await readView(page);
        const pieces = await readPieces(page, view.selected!);
        // A pixel of a phone's day is half an hour.
        const slack = 1440 / (await cell(page, view.selected!).boundingBox())!.width;
        return pieces.length > 0 && Math.abs(pieces[0].start - view.start) <= slack && Math.abs(pieces.at(-1)!.end - view.end) <= slack;
    }).toBe(true);
}

/** Where to take hold of an edge of the frame or of its middle: always on the upper half for the middle, on the lower for an edge. */
async function gripAt(page: Page, part: FramePart, piece = 0): Promise<{ x: number; y: number }> {
    const target = part === "middle" ? frames(page).nth(piece) : calendar(page).locator(`.grip.${part}`);
    const box = (await target.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height * (part === "middle" ? 0.25 : 0.75) };
}

/** Take hold of the frame with the mouse and move it by `hours`; the button stays down. */
async function hold(page: Page, part: FramePart, hours: number, piece = 0): Promise<void> {
    const { width } = (await cell(page, TODAY).boundingBox())!;
    const { x, y } = await gripAt(page, part, piece);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (hours * width) / 24, y, { steps: 8 });
}

async function drag(page: Page, part: FramePart, hours: number, piece = 0): Promise<void> {
    await hold(page, part, hours, piece);
    await page.mouse.up();
}

async function pressSpot(page: Page, day: string, minutes: number): Promise<void> {
    const { x, y } = await spotAt(page, day, minutes);
    await page.mouse.click(x, y);
}

test.describe("what the calendar shows", () => {
    test("a day is the ribbon's day, in weeks under each other", async ({ page }) => {
        await mount(page);
        const read = async (day: string) => ({
            label: await cell(page, day).locator(".label").textContent(),
            total: await cell(page, day).locator(".total").textContent(),
            title: await cell(page, day).getAttribute("title"),
            figures: await cell(page, day).locator(".soc text").allTextContents(),
            bands: await previewBands(page, day),
            soc: await socBars(page, day),
        });
        const days = [dayAt(-1), TODAY, dayAt(1), dayAt(5), LAST_DAY];
        const inCalendar = await Promise.all(days.map(read));
        expect(inCalendar[1]).toMatchObject({ label: "Today", total: "5.4 kWh", figures: ["63%", "44"] });
        expect((await readCalendar(page)).weeks).toEqual(["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", MONDAY]);
        expect((await scroller(page).evaluate((host) => host.clientHeight))).toBe(430);
        await toggleCalendar(page);
        await expect(page.locator("helman-solar-day-ribbon")).toBeAttached();
        await expect(cell(page, dayAt(-1))).not.toHaveAttribute("data-waiting");
        expect(await Promise.all(days.map(read))).toEqual(inCalendar);
    });

    for (const [name, props, height, pictures] of [
        ["without a series of the battery it is lower", { chartSeries: ["actual", "corrected"] }, 300, ".lane path.solar"],
        ["with the house in focus it has the house's bars", { houseFocus: true }, 430, ".day-aggregate-gauge.house"],
    ] as const) {
        test(`${name}, and still five weeks high`, async ({ page }) => {
            await mount(page, { props });
            expect(await scroller(page).evaluate((host) => host.clientHeight)).toBe(height);
            expect((await readCalendar(page)).weeks).toHaveLength(5);
            await expect(cell(page, dayAt(-1)).locator(pictures).first()).toBeAttached();
            await expect(calendar(page).locator(".soc svg")).toHaveCount(0);
        });
    }

    // A day's width alone decides what it writes: the 1st, yesterday, today, tomorrow and the day after.
    const MON_TO_SUN = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    for (const { language, width, day, heading = [], labels, totals, figures } of [
        { width: 1200, day: 143, labels: ["Thu 1 Oct", "Yesterday", "Today", "Tomorrow", "Fri 23"], totals: ["6.0 kWh", "6.0 kWh", "5.4 kWh", "4.0 kWh", "2.0 kWh"], figures: ["63%", "44"] },
        { width: 900, day: 100, labels: ["Thu 1 Oct", "Yesterday", "Today", "Tomorrow", "Fri 23"], totals: ["6.0", "6.0", "5.4", "4.0", "2.0"], figures: ["63%", "44"] },
        { width: 700, day: 72, labels: ["1 Oct", "Tue 20", "Today", "Thu 22", "Fri 23"], totals: ["6.0", "6.0", "5.4", "4.0", "2.0"], figures: ["63", "44"] },
        { width: 390, day: 53, heading: MON_TO_SUN, labels: ["1", "20", "21", "22", "23"], totals: ["6.0", "6.0", "5.4", "4.0", "2.0"], figures: ["63", "44"] },
        { width: 320, day: 43, heading: MON_TO_SUN, labels: ["1", "20", "21", "22", "23"], totals: ["6", "6", "5", "4", "2"], figures: ["63"] },
        { language: "cs", width: 1200, day: 143, labels: ["čt 1. říj", "Včera", "Dnes", "Zítra", "pá 23."], totals: ["6.0 kWh", "6.0 kWh", "5.4 kWh", "4.0 kWh", "2.0 kWh"], figures: ["63%", "44"] },
        { language: "cs", width: 390, day: 53, heading: ["po", "út", "st", "čt", "pá", "so", "ne"], labels: ["1.", "20.", "21.", "22.", "23."], totals: ["6.0", "6.0", "5.4", "4.0", "2.0"], figures: ["63", "44"] },
    ]) {
        test(`a day ${day} px wide reads ${labels.join(", ")}`, async ({ page }) => {
            await mount(page, { language, width });
            await page.addStyleTag({ content: "body { font-family: Roboto, Arial, sans-serif; }" });
            expect(Math.floor((await cell(page, TODAY).boundingBox())!.width)).toBe(day);
            const days = ["2026-10-01", dayAt(-1), TODAY, dayAt(1), dayAt(2)];
            const texts = (selector: string) => Promise.all(days.map((day) => cell(page, day).locator(selector).textContent()));
            expect(await texts(".label")).toEqual(labels);
            expect(await texts(".total")).toEqual(totals);
            await expect(cell(page, TODAY).locator(".soc text")).toHaveText(figures);
            await expect(calendar(page).locator(".weekdays span")).toHaveText(heading);
            // No name is cut and no total runs out of its day.
            expect(await calendar(page).locator(".head").evaluateAll((heads) => heads
                .filter((head) => head.scrollWidth > head.clientWidth || head.firstElementChild!.scrollWidth > head.firstElementChild!.clientWidth)
                .map((head) => head.textContent))).toEqual([]);
            // The seven columns fill the calendar, and none sticks out.
            const [first, last, box] = [await cell(page, "2026-10-19").boundingBox(), await cell(page, SUNDAY).boundingBox(), await scroller(page).boundingBox()];
            expect(first!.x).toBeCloseTo(box!.x, 0);
            expect(last!.x + last!.width).toBeCloseTo(box!.x + box!.width, 0);
        });
    }

    for (const { firstWeekday, column } of [{ firstWeekday: "monday", column: 3 }, { firstWeekday: "sunday", column: 4 }]) {
        test(`with weeks from ${firstWeekday}, the 1st stands under its own weekday`, async ({ page }) => {
            await mount(page, { firstWeekday, width: 390 });
            const [first, box] = [(await cell(page, "2026-10-01").boundingBox())!, (await scroller(page).boundingBox())!];
            expect(Math.round((first.x - box.x) / first.width)).toBe(column);
            await expect(calendar(page).locator(".weekdays span").nth(column)).toHaveText("Thu");
        });
    }

    test("days out of reach are drawn without figures, and take no press and no key", async ({ page }) => {
        await mount(page, { minDaysBack: 12 });
        for (const day of [dayAt(OFFERED_DAYS), "2026-10-08"]) {
            await expect(cell(page, day)).toBeDisabled();
            await expect(cell(page, day).locator(".label")).toHaveText(/\d/);
            await expect(cell(page, day).locator(".total, .lane, .soc")).toHaveCount(0);
            const box = (await cell(page, day).boundingBox())!;
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        }
        // The first that can be reached is the first to take the keyboard.
        await cell(page, LAST_DAY).focus();
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => {
            let active: Element | null = document.activeElement;
            while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
            return active?.classList.contains("day");
        })).toBe(false);
        expect(await readView(page)).toMatchObject(OPENING);
        // A read never asks for them either.
        expect((await readRanges(page)).every((range) => range >= dayAt(-12))).toBe(true);
    });

    test("the selected day stays marked under the pointer", async ({ page }) => {
        await mount(page);
        await page.addStyleTag({ content: "body { --primary-text-color: #111; }" });
        const background = (day: string) => cell(page, day).evaluate((day) => getComputedStyle(day).backgroundColor);
        const [selected, other] = [await background(TODAY), await background(dayAt(1))];
        for (const day of [TODAY, dayAt(1)]) {
            const { x, y } = (await cell(page, day).boundingBox())!;
            await page.mouse.move(x + 20, y + 8);
            await nextFrame(page);
            if (day === TODAY) expect(await background(day)).toBe(selected);
            else expect(await background(day)).not.toBe(other);
        }
    });

    test("the previews are scaled to the days in view", async ({ page }) => {
        // The days more than five weeks back are five times as sunny.
        await mount(page, { brightPast: true });
        const height = (day: string) => cell(page, day).locator(".lane path.solar").first().evaluate((path) => (path as SVGPathElement).getBBox().height);
        const before = await height("2026-10-01");
        await browseMonth(page, "2026-09");
        // The heights go by the square root.
        await expect.poll(() => height("2026-10-01")).toBeLessThan(before / 2);
    });

    test("the house's bars are scaled to the days in view, not to a larger one out of it", async ({ page }) => {
        // The house used five times as much on the days more than five weeks back.
        await mount(page, { brightPast: true, props: { houseFocus: true } });
        const share = (day: string) => cell(page, day).locator(".day-aggregate-gauge-fill").evaluate((fill: HTMLElement) => parseFloat(fill.style.width));
        await browseMonth(page, "2026-09");
        await expect.poll(() => share("2026-10-01")).toBeCloseTo(20);
        expect(await share("2026-09-10")).toBe(100);
        await browseMonth(page, "2026-10");
        await expect.poll(() => share("2026-10-01")).toBe(100);
        // The larger day is still in the page, and drawn.
        await expect(cell(page, "2026-09-10")).not.toBeInViewport();
        expect(await share("2026-09-10")).toBe(100);
    });
});

test.describe("pressing a time", () => {
    for (const { name, day, minutes, view } of [
        { name: "of a day ahead", day: dayAt(2), minutes: 15 * HOUR, view: { start: 9 * HOUR, end: 21 * HOUR } },
        { name: "of today, inside the frame", day: TODAY, minutes: 20 * HOUR, view: { start: 14 * HOUR, end: 26 * HOUR } },
        { name: "just after a Monday's midnight, whose window reaches into the week before", day: MONDAY, minutes: HOUR, view: { start: -5 * HOUR, end: 7 * HOUR } },
        { name: "at the end of the last day that can be reached", day: LAST_DAY, minutes: 23 * HOUR, view: { start: 12 * HOUR, end: 24 * HOUR } },
    ]) {
        test(`${name} brings it to the middle and leaves the calendar where it is`, async ({ page }) => {
            await mount(page);
            const { scroll } = await readCalendar(page);
            await pressSpot(page, day, minutes);
            await expect.poll(() => readView(page)).toMatchObject({ ...view, selected: day, following: false, loading: false });
            await expectFrameOnChart(page);
            await expect(calendar(page)).toBeAttached();
            expect((await readCalendar(page)).scroll).toBe(scroll);
            // Placed by the reader: today does not go back to the clock.
            await pressDay(page, TODAY);
            await expect.poll(() => readView(page)).toMatchObject({ ...view, selected: TODAY, following: false });
        });
    }

    test("in a week half out of view, of another month, moves neither the calendar nor its month", async ({ page }) => {
        await mount(page);
        await scroller(page).evaluate((host) => { host.scrollTop -= 86 * 2 - 40; });
        await nextFrame(page);
        const before = await readCalendar(page);
        const month = await browsedMonth(page);
        const { x, y } = await spotAt(page, "2026-09-17", 12 * HOUR, ".soc");
        await page.mouse.click(x, y);
        await expect.poll(() => readView(page)).toMatchObject({ selected: "2026-09-17", start: 6 * HOUR, end: 18 * HOUR, loading: false });
        await nextFrame(page);
        expect(await readCalendar(page)).toEqual(before);
        expect(await browsedMonth(page)).toBe(month);
    });

    for (const [name, props, choose] of [
        ["the keyboard has none to go to", {}, async (page: Page) => {
            await cell(page, dayAt(-2)).focus();
            await page.keyboard.press("Enter");
        }],
        ["the house's days have none to go to", { houseFocus: true }, (page: Page) => pressSpot(page, dayAt(-2), 20 * HOUR)],
    ] as const) {
        test(`${name}, so the day keeps the hours`, async ({ page }) => {
            await mount(page, { props });
            const { scroll } = await readCalendar(page);
            await choose(page);
            await expect.poll(() => readView(page)).toMatchObject({ ...OPENING, selected: dayAt(-2), following: false, loading: false });
            expect((await readCalendar(page)).scroll).toBe(scroll);
            await pressDay(page, TODAY);
            await expect.poll(() => readView(page)).toMatchObject(OPENING);
        });
    }
});

test.describe("the frame", () => {
    for (const { name, part, hours, view } of [
        { name: "its middle moves the window", part: "middle", hours: -4, view: { selected: TODAY, start: 7 * HOUR, end: 19 * HOUR, following: false } },
        { name: "its left edge moves the start", part: "start", hours: -3, view: { selected: TODAY, start: 8 * HOUR, end: 23 * HOUR, following: false } },
        { name: "its right edge moves the end and keeps following", part: "end", hours: -4, view: { selected: TODAY, start: 11 * HOUR, end: 19 * HOUR, following: true } },
        { name: "dropped days away, it takes that day", part: "middle", hours: -48, view: { selected: dayAt(-2), start: 11 * HOUR, end: 23 * HOUR, following: false } },
        { name: "it stops at the end of the week", part: "middle", hours: 150, view: { selected: SUNDAY, start: 12 * HOUR, end: 24 * HOUR, following: false } },
        { name: "it stops at the start of the week", part: "middle", hours: -100, view: { selected: "2026-10-19", start: 0, end: 12 * HOUR, following: false } },
    ] as const) {
        test(`${name}, and the calendar stays where it is`, async ({ page }) => {
            await mount(page);
            const { scroll } = await readCalendar(page);
            await hold(page, part, hours);
            await expect.poll(async () => (await readPieces(page, view.selected)).length).toBe(1);
            await page.mouse.up();
            await expect.poll(() => readView(page)).toMatchObject({ ...view, loading: false });
            await expectFrameOnChart(page);
            await nextFrame(page);
            expect((await readCalendar(page)).scroll).toBe(scroll);
        });
    }

    for (const { name, options, day, hours, view } of [
        { name: "the first", options: { minDaysBack: 1 }, day: TODAY, hours: -100, view: { selected: dayAt(-1), start: 0, end: 12 * HOUR } },
        { name: "the last", options: {}, day: "2026-10-27", hours: 100, view: { selected: LAST_DAY, start: 12 * HOUR, end: 24 * HOUR } },
    ]) {
        test(`it stops at ${name} day that can be reached`, async ({ page }) => {
            await mount(page, options);
            await pressSpot(page, day, 12 * HOUR);
            await expect.poll(() => readView(page)).toMatchObject({ selected: day, start: 6 * HOUR });
            await drag(page, "middle", hours);
            await expect.poll(() => readView(page)).toMatchObject({ ...view, loading: false });
        });
    }

    for (const how of ["Escape", "pointercancel"] as const) {
        test(`a drag into another day called off by ${how} puts it back, with the calendar still`, async ({ page }) => {
            await mount(page);
            const { scroll } = await readCalendar(page);
            await hold(page, "middle", -26);
            await expect.poll(() => readView(page).then((view) => view.selected)).toBe(dayAt(-1));
            if (how === "Escape") await page.keyboard.press("Escape");
            else await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, pointerType: "mouse" })));
            await page.mouse.up();
            await expect.poll(() => readView(page)).toMatchObject({ ...OPENING, loading: false });
            await expectFrameOnChart(page);
            expect((await readCalendar(page)).scroll).toBe(scroll);
        });
    }

    test("dragged in a week half out of view, over days still loading, it scrolls nothing until they are in and dropped", async ({ page }) => {
        await mount(page, { heldDates: [dayAt(-1), dayAt(-2)] });
        // Today's week is the last in view, its battery cut off.
        const { scroll } = await readCalendar(page);
        await scroller(page).evaluate((host) => { host.scrollTop -= 86 + 30; });
        await nextFrame(page);
        const before = await readCalendar(page);
        expect(before).toMatchObject({ scroll: scroll - 116, weeks: ["2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12"] });
        await hold(page, "middle", -27);
        await expect.poll(async () => (await readPieces(page, TODAY))[0].start).toBeCloseTo(-16 * HOUR, -2);
        expect(await readView(page)).toMatchObject({ selected: TODAY });
        await releaseDay(page, dayAt(-1));
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(-1), start: 8 * HOUR });
        expect(await readCalendar(page)).toEqual(before);
        await page.mouse.up();
        await expect.poll(() => readView(page)).toMatchObject({ selected: dayAt(-1), loading: false });
        await nextFrame(page);
        expect(await readCalendar(page)).toEqual(before);
    });

    // Where a week ends there is no room beside it: the grip takes the lower half inside, the upper half moves.
    for (const width of [1200, 390]) {
        for (const { edge, day, part, inwards } of [
            { edge: "first", day: "2026-10-19", part: "start", inwards: 1 },
            { edge: "last", day: SUNDAY, part: "end", inwards: -1 },
        ] as const) {
            for (const hours of [24, 3]) {
                const [start, end] = part === "start" ? [0, hours] : [24 - hours, 24];
                const resized = hours === 24 ? { [part]: (part === "start" ? 6 : 18) * HOUR } : { [part]: (part === "start" ? 0 : 24) * HOUR };
                test(`${hours} h at the outer edge of the ${edge} weekday can be moved and resized at ${width} px`, async ({ page }) => {
                    await mount(page, { width });
                    await placeWindow(page, day, start * HOUR, end * HOUR);
                    const inner = calendar(page).locator(`.grip.${part}`);
                    const [grip, frame] = [(await inner.boundingBox())!, (await frames(page).boundingBox())!];
                    expect(grip.x).toBeGreaterThanOrEqual(frame.x - 0.5);
                    expect(grip.x + grip.width).toBeLessThanOrEqual(frame.x + frame.width + 0.5);
                    expect(grip.y).toBeCloseTo(frame.y + frame.height / 2, 0);

                    await drag(page, "middle", 6 * inwards);
                    await expect.poll(() => readView(page).then(({ selected, start, end }) => [abs(selected!, start), abs(selected!, end)]))
                        .toEqual([abs(day, start * HOUR) + 6 * HOUR * inwards, abs(day, end * HOUR) + 6 * HOUR * inwards]);
                    await drag(page, "middle", -6 * inwards);
                    await expect.poll(() => readView(page)).toMatchObject({ selected: day, start: start * HOUR, end: end * HOUR });

                    // The shortest grows only outwards, so its other edge goes, beside it.
                    if (hours === 24) await drag(page, part, 6 * inwards);
                    else await drag(page, part === "start" ? "end" : "start", 5 * inwards);
                    await expect.poll(() => readView(page)).toMatchObject({ selected: day, ...resized });
                    await expectFrameOnChart(page);
                    // And back by the grip inside, which the frame now has room beside or not.
                    if (hours === 3) {
                        await drag(page, part, 4 * inwards);
                        await expect.poll(() => readView(page)).toMatchObject({ selected: day, [part]: (part === "start" ? 4 : 20) * HOUR });
                    }
                });
            }
        }
    }
});

/** Minutes since a common origin, for windows whose day may change. */
const abs = (day: string, minutes: number) => Date.parse(day) / 60_000 + minutes;

/** Put the window on a day from `start` to `end`, with the control and a press. */
async function placeWindow(page: Page, day: string, start: number, end: number): Promise<void> {
    if (end - start === 24 * HOUR) await pressWindow(page, "whole-day");
    else await pressWindow(page, ...Array.from({ length: 12 - (end - start) / HOUR }, () => "shorter"));
    // The press puts its time in the middle and the reachable or the drag's limits do the rest.
    await pressSpot(page, day, (start + end) / 2);
    await expect.poll(() => readView(page).then((view) => view.selected)).toBe(day);
    const view = await readView(page);
    if (view.start !== start) await drag(page, "middle", (start - view.start) / HOUR);
    await expect.poll(() => readView(page)).toMatchObject({ selected: day, start, end, loading: false });
}

test.describe("a window across the end of a week", () => {
    /** Sunday 19:00 to Monday 07:00. */
    async function placeAcross(page: Page): Promise<void> {
        await pressSpot(page, MONDAY, HOUR);
        await expect.poll(() => readView(page).then(({ selected, start }) => ({ selected, start }))).toEqual({ selected: MONDAY, start: -5 * HOUR });
        await expectPieces(page, MONDAY, [-5, 0, ["start"]], [0, 7, ["end"]]);
    }

    /** The frame's pieces, in hours of `day`, with the grips each has. */
    async function expectPieces(page: Page, day: string, ...expected: Array<[start: number, end: number, grips: string[]]>): Promise<void> {
        await expect.poll(async () => (await readPieces(page, day)).map(({ start, end, grips }) =>
            [Math.round(start / HOUR), Math.round(end / HOUR), grips])).toEqual(expected);
    }

    test("is framed in two pieces, which move together by either and keep their grips at its own ends", async ({ page }) => {
        await mount(page);
        const { scroll } = await readCalendar(page);
        await placeAcross(page);
        await hold(page, "middle", 2, 1);
        await expectPieces(page, MONDAY, [-3, 0, ["start"]], [0, 9, ["end"]]);
        await page.mouse.up();
        await expect.poll(() => readView(page)).toMatchObject({ selected: MONDAY, start: -3 * HOUR, end: 9 * HOUR });
        await hold(page, "middle", -5, 0);
        await expectPieces(page, SUNDAY, [16, 24, ["start"]], [24, 28, ["end"]]);
        await page.mouse.up();
        await expect.poll(() => readView(page)).toMatchObject({ selected: SUNDAY, start: 16 * HOUR, end: 28 * HOUR });

        // Each edge from its own week, and out of the other one altogether.
        await drag(page, "end", 5);
        await expect.poll(() => readView(page)).toMatchObject({ selected: MONDAY, start: -8 * HOUR, end: 9 * HOUR });
        await hold(page, "middle", 12, 1);
        await expectPieces(page, MONDAY, [4, 21, ["start", "end"]]);
        await page.mouse.up();
        await expect.poll(() => readView(page)).toMatchObject({ selected: MONDAY, start: 4 * HOUR, end: 21 * HOUR });
        expect((await readCalendar(page)).scroll).toBe(scroll);
    });

    test("held on one week it reaches no further into the other than it did", async ({ page }) => {
        await mount(page);
        await placeAcross(page);
        await hold(page, "middle", 3, 0);
        await expectPieces(page, MONDAY, [-5, 0, ["start"]], [0, 7, ["end"]]);
        await page.mouse.up();
        await hold(page, "middle", -4, 1);
        await expectPieces(page, MONDAY, [-5, 0, ["start"]], [0, 7, ["end"]]);
        await page.mouse.up();
        expect(await readView(page)).toMatchObject({ selected: MONDAY, start: -5 * HOUR, end: 7 * HOUR });
    });

    test("moves in both pieces also while the day it is taken to is being read", async ({ page }) => {
        await mount(page, { heldDates: [SUNDAY] });
        await placeAcross(page);
        await hold(page, "middle", -5, 0);
        await expectPieces(page, SUNDAY, [14, 24, ["start"]], [24, 26, ["end"]]);
        expect(await readView(page)).toMatchObject({ selected: MONDAY });
        await releaseDay(page, SUNDAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: SUNDAY, start: 14 * HOUR, end: 26 * HOUR });
        await expectPieces(page, SUNDAY, [14, 24, ["start"]], [24, 26, ["end"]]);
        await page.mouse.up();
        await expect.poll(() => readView(page)).toMatchObject({ selected: SUNDAY, start: 14 * HOUR, loading: false });
    });

    test("follows the clock through Sunday's midnight in two pieces", async ({ page }) => {
        await mount(page);
        await setClock(page, `${SUNDAY}T22:00:00.000Z`);
        await expect.poll(() => readView(page)).toMatchObject({ selected: SUNDAY, start: 21 * HOUR, following: true });
        await expectPieces(page, SUNDAY, [21, 24, ["start"]], [24, 33, ["end"]]);
        await setClock(page, `${MONDAY}T00:00:00.000Z`);
        await expect.poll(() => readView(page)).toMatchObject({ selected: MONDAY, start: -HOUR, following: true });
        await expectPieces(page, MONDAY, [-1, 0, ["start"]], [0, 11, ["end"]]);
    });
});

test.describe("with a finger", () => {
    test.use({ hasTouch: true });

    test("a swipe beside the frame scrolls the calendar, and one on the frame moves the window", async ({ page }) => {
        await mount(page, { width: 390 });
        const { scroll } = await readCalendar(page);
        const middle = await gripAt(page, "middle");
        const { width } = (await cell(page, TODAY).boundingBox())!;
        await touchDrag(page, middle, (-6 * width) / 24, 30);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 5 * HOUR, end: 17 * HOUR, following: false });
        expect((await readCalendar(page)).scroll).toBe(scroll);

        const view = await readView(page);
        await touchDrag(page, await spotAt(page, dayAt(-2), 12 * HOUR), 0, 150);
        await expect.poll(() => readCalendar(page).then((state) => state.weeks[0])).not.toBe("2026-09-28");
        expect(await readView(page)).toMatchObject({ selected: view.selected, start: view.start, end: view.end });
    });

    for (const { edge, day, part, inwards } of [
        { edge: "first", day: "2026-10-19", part: "start", inwards: 1 },
        { edge: "last", day: SUNDAY, part: "end", inwards: -1 },
    ] as const) {
        for (const hours of [24, 3]) {
            test(`${hours} h at the outer edge of the ${edge} weekday can be moved and resized`, async ({ page }) => {
                await mount(page, { width: 390 });
                const [start, end] = part === "start" ? [0, hours] : [24 - hours, 24];
                await placeWindow(page, day, start * HOUR, end * HOUR);
                const { width } = (await cell(page, TODAY).boundingBox())!;
                const drag = async (part: FramePart, by: number) => touchDrag(page, await gripAt(page, part), (by * inwards * width) / 24);
                const place = () => readView(page).then(({ selected, start, end }) => [abs(selected!, start), abs(selected!, end)]);
                const placed = [abs(day, start * HOUR), abs(day, end * HOUR)];

                await drag("middle", 12);
                await expect.poll(place).toEqual(placed.map((at) => at + 12 * HOUR * inwards));
                await drag("middle", -12);
                await expect.poll(place).toEqual(placed);

                // The shortest is first made longer by its other edge.
                const [outer, inner] = part === "start" ? [0, 1] : [1, 0];
                if (hours === 3) {
                    await drag(part === "start" ? "end" : "start", 9);
                    placed[inner] += 9 * HOUR * inwards;
                    await expect.poll(place).toEqual(placed);
                }
                await drag(part, 7);
                placed[outer] += 7 * HOUR * inwards;
                await expect.poll(place).toEqual(placed);
            });
        }
    }

    test("a tap brings its time to the middle, beside the frame and on it", async ({ page }) => {
        await mount(page, { width: 390 });
        const { scroll } = await readCalendar(page);
        for (const [day, minutes] of [[dayAt(1), 12 * HOUR], [dayAt(1), 16 * HOUR]] as const) {
            const { x, y } = await spotAt(page, day, minutes);
            await page.touchscreen.tap(x, y);
            await expect.poll(async () => {
                const { selected, start, loading } = await readView(page);
                // A finger's pixel is half an hour.
                return selected === day && !loading && Math.abs(start + 6 * HOUR - minutes) <= 30;
            }).toBe(true);
        }
        expect((await readCalendar(page)).scroll).toBe(scroll);
    });
});

test.describe("reading the past", () => {
    test("opening reads what the ribbon has not, back from the newest day missing, and closing nothing", async ({ page }) => {
        await mount(page);
        // The ribbon opened on today; the calendar on the weeks from 28 September.
        const opened = [`${TODAY}..${TODAY}`, "2026-10-07..2026-10-20", "2026-09-28..2026-10-06"];
        expect(await readRanges(page)).toEqual(opened);
        await toggleCalendar(page);
        await expect(cell(page, dayAt(-1))).not.toHaveAttribute("data-waiting");
        await toggleCalendar(page);
        await expect(cell(page, "2026-10-01").locator(".total")).toHaveText("6.0 kWh");
        expect(await readRanges(page)).toEqual(opened);
    });

    test("scrolling reads the weeks it stops on, from their first day, and touches neither day nor window", async ({ page }) => {
        await mount(page);
        const [ranges, dates] = [(await readRanges(page)).length, await requestedDates(page)];
        await scroller(page).evaluate(async (host) => {
            // Six weeks up, two a frame: never at rest on the way.
            for (let step = 0; step < 3; step += 1) {
                host.scrollTop -= 172;
                await new Promise((resolve) => requestAnimationFrame(resolve));
            }
        });
        await expect.poll(async () => (await readRanges(page)).slice(ranges)).toEqual(["2026-09-07..2026-09-20", "2026-08-24..2026-09-06", "2026-08-17..2026-08-23"]);
        expect((await readCalendar(page)).weeks[0]).toBe("2026-08-17");
        expect(await requestedDates(page)).toEqual(dates);
        expect(await readView(page)).toMatchObject(OPENING);
    });

    test("days on their way are drawn without figures, and a failed read is made again when they come back into view", async ({ page }) => {
        await mount(page);
        await holdAggregates(page);
        await browseMonth(page, "2026-09");
        const failed = "2026-09-14..2026-09-27";
        await expect.poll(() => heldRanges(page)).toEqual([failed, "2026-08-31..2026-09-13"]);
        await expect(cell(page, "2026-09-16")).toHaveAttribute("data-waiting", "");
        await expect(cell(page, "2026-09-16").locator(".label")).toHaveText("Wed 16");
        await expect(cell(page, "2026-09-16").locator(".total")).toHaveText("");
        await answerHeld(page, 0, { days: [], statisticsFailed: true });
        await answerHeld(page, 1, {}, ["2026-09-09"]);
        await expect(cell(page, "2026-09-10").locator(".total")).toHaveText("6.0 kWh");
        await expect(cell(page, "2026-09-09").locator(".total")).toHaveText("—");
        await expect(cell(page, "2026-09-16")).toHaveAttribute("data-waiting", "");

        const settled = calendar(page).evaluate((host) => new Promise<void>((resolve) => host.addEventListener("ribbon-view", () => resolve(), { once: true })));
        await browseMonth(page, "2026-10");
        await settled;
        await browseMonth(page, "2026-09");
        await expect.poll(async () => (await heldRanges(page)).slice(2)).toEqual([failed]);
        await answerHeld(page, 2);
        await expect(cell(page, "2026-09-16").locator(".total")).toHaveText("6.0 kWh");
    });

    test("the month view's calendar, taken out of the page and put back, reads its days for a new connection", async ({ page }) => {
        await mount(page);
        await pressStop(page, "month");
        await expect(calendar(page).locator(".day")).toHaveCount(31);
        await expect(cell(page, "2026-10-01").locator(".total")).toHaveText("6.0 kWh");
        // Its view is reported before it goes, so only a report on its return can bring the days.
        await expect(calendar(page).locator(".day[data-waiting]")).toHaveCount(0);
        const before = (await readRanges(page)).length;
        await page.evaluate(() => {
            const inspector = document.querySelector("helman-solar-inspector") as SolarInspector;
            const parent = inspector.parentElement!;
            inspector.remove();
            parent.append(inspector);
            inspector.hass = { ...inspector.hass, connection: { ...inspector.hass.connection } } as typeof inspector.hass;
        });
        await expect.poll(async () => (await readRanges(page)).slice(before)).toEqual(expect.arrayContaining(["2026-10-08..2026-10-21", "2026-10-01..2026-10-07"]));
        await expect(cell(page, "2026-10-01").locator(".total")).toHaveText("6.0 kWh");
        await expect(calendar(page).locator(".day[data-waiting]")).toHaveCount(0);
    });

    test("at midnight the day that ended and the one that began are read, and nothing after them", async ({ page }) => {
        await mount(page);
        const [before, { scroll }] = [(await readRanges(page)).length, await readCalendar(page)];
        await setClock(page, `${dayAt(1)}T00:10:00.000Z`);
        await expect.poll(async () => (await readRanges(page)).slice(before)).toEqual([`${TODAY}..${dayAt(1)}`]);
        await expect(cell(page, TODAY).locator(".label")).toHaveText("Yesterday");
        await expect(cell(page, dayAt(1)).locator(".label")).toHaveText("Today");
        expect((await readCalendar(page)).scroll).toBe(scroll);
    });
});

test.describe("browsing", () => {
    /** The days in the page, and where each week stands under the calendar's top. */
    const weekTops = (page: Page) => scroller(page).evaluate((host) => Object.fromEntries([...host.querySelectorAll("helman-solar-day-line")].map((line) => [
        line.shadowRoot!.querySelector<HTMLElement>(".day")!.dataset.day!,
        line.getBoundingClientRect().top - host.getBoundingClientRect().top,
    ])));

    test("scrolls through more months than are in the page, holding what is on screen, and the button leads back", async ({ page }) => {
        await mount(page, { minDaysBack: 400 });
        await browseMonth(page, "2026-02");
        for (const step of [...Array(8).fill(-172), ...Array(8).fill(172)] as number[]) {
            const before = await weekTops(page);
            await scroller(page).evaluate((host, step) => { host.scrollTop += step; }, step);
            await nextFrame(page);
            await nextFrame(page);
            const after = await weekTops(page);
            const kept = Object.keys(after).filter((week) => week in before);
            expect(kept.length).toBeGreaterThan(0);
            for (const week of kept) expect(after[week]).toBeCloseTo(before[week] - step, 0);
            const weeks = Object.keys(after);
            expect(weeks.length).toBeLessThanOrEqual(15);
            weeks.slice(1).forEach((week, index) => expect(Date.parse(week) - Date.parse(weeks[index])).toBe(7 * 86_400_000));
            if (step < 0) expect((await browsedMonth(page))! < "2026-02-02").toBe(true);
        }
        expect(await browsedMonth(page)).toBe("2026-02-01");
        expect(await readView(page)).toMatchObject(OPENING);
        await calendar(page).locator(".return-selected").focus();
        await page.keyboard.press("Enter");
        await expect(cell(page, TODAY)).toBeInViewport({ ratio: 1 });
        await expect(calendar(page).locator(".return-selected")).toHaveCount(0);
        expect(await browsedMonth(page)).toBe("2026-10-01");
    });

    test("a month opens on its 1st, its sixth week under the edge, and again when pressed again", async ({ page }) => {
        // March 2026 begins on a Sunday.
        await mount(page, { minDaysBack: 400, width: 390 });
        await browseMonth(page, "2026-03");
        const weeks = ["2026-02-23", "2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23"];
        await expect.poll(async () => (await readCalendar(page)).weeks).toEqual(weeks);
        await scroller(page).evaluate((host) => { host.scrollTop += 86; });
        await expect.poll(async () => (await readCalendar(page)).weeks[0]).toBe("2026-03-02");
        await page.locator('helman-solar-span-pills .months [data-span="2026-03-01"]').click();
        await expect.poll(async () => (await readCalendar(page)).weeks).toEqual(weeks);
    });

    for (const [day, weeks] of [
        ["2026-03-31", ["2026-03-02", "2026-03-30"]],
        ["2026-03-20", ["2026-02-23", "2026-03-23"]],
    ] as const) {
        test(`opened with ${day} selected it shows its month from the 1st on, as far as that day allows`, async ({ page }) => {
            await mount(page, { minDaysBack: 400 });
            await browseMonth(page, "2026-03");
            await scroller(page).evaluate((host) => { host.scrollTop += 86; });
            await pressDay(page, day);
            await expect.poll(() => readView(page)).toMatchObject({ selected: day, loading: false });
            await toggleCalendar(page);
            await toggleCalendar(page);
            await expect.poll(async () => { const shown = (await readCalendar(page)).weeks; return [shown[0], shown.at(-1)]; }).toEqual(weeks);
        });
    }

    test("a day chosen outside it comes into view, and leaving takes the loaded day's month, not the browsed one", async ({ page }) => {
        await mount(page);
        await pressStop(page, "month");
        await page.locator('helman-solar-span-pills .months .pill[data-span="2026-07-01"]').click();
        await page.locator("helman-solar-aggregate-chart .bucket-column").nth(13).dblclick();
        await expect.poll(() => readView(page).then((view) => view.selected)).toBe("2026-07-14");
        await expect(cell(page, "2026-07-14")).toBeInViewport({ ratio: 1 });
        expect(await browsedMonth(page)).toBe("2026-07-01");
        await browseMonth(page, "2026-09");
        await pressStop(page, "month");
        await expect.poll(() => selectedSpan(page)).toBe("2026-07-01");
    });

    test("of two months with as many days in view the lit one stays, and otherwise the earlier is lit", async ({ page }) => {
        await mount(page, { minDaysBack: 400 });
        const alignTo = async (week: string, below = 0) => {
            await scroller(page).evaluate((host, { week, below }) => {
                const line = [...host.querySelectorAll("helman-solar-day-line")].find((line) => line.shadowRoot!.querySelector(`[data-day="${week}"]`))!;
                host.scrollTop += line.getBoundingClientRect().top - host.getBoundingClientRect().top + below;
            }, { week, below });
            await nextFrame(page);
        };
        // June 2026 begins on a Monday. Halfway into the week of 11 May six weeks are in view: 21 days of May and 21 of June.
        const alignToTie = async () => {
            await alignTo("2026-05-11", 43);
            expect((await readCalendar(page)).weeks).toEqual(["2026-05-18", "2026-05-25", "2026-06-01", "2026-06-08"]);
        };
        await browseMonth(page, "2026-06");
        await alignToTie();
        expect(await browsedMonth(page)).toBe("2026-06-01");

        // From April, which has no day among them.
        await browseMonth(page, "2026-05");
        await alignTo("2026-04-13");
        expect(await browsedMonth(page)).toBe("2026-04-01");
        await alignToTie();
        expect(await browsedMonth(page)).toBe("2026-05-01");
    });

    test("a leap February is whole, and another width keeps the weeks in view", async ({ page }) => {
        await mount(page, { minDaysBack: 1000 });
        await browseMonth(page, "2024-02");
        await expect(cell(page, "2024-02-29")).toBeInViewport({ ratio: 1 });
        const { weeks } = await readCalendar(page);
        await page.setViewportSize({ width: 390, height: 1000 });
        await expect.poll(() => cell(page, "2024-02-29").boundingBox().then((box) => Math.round(box!.width))).toBe(53);
        expect((await readCalendar(page)).weeks).toEqual(weeks);
    });
});
