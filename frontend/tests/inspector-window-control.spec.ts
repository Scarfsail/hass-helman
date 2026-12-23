import { test, expect, type Locator, type Page } from "@playwright/test";
import { loadBundle, nextFrame } from "./support/card-page";
import { installFixedClock } from "./support/fixed-clock";
import { hoverDayChart, inspectorElement, mountInspector, pressStop, pressWindow, windowControl, windowSummary } from "./support/inspector";
import {
    TODAY,
    TOMORROW,
    YESTERDAY,
    mountThreeDays,
    mouseDrag,
    plotBox,
    pressDay,
    readView,
    releaseDay,
    requestedDates,
} from "./support/pan-inspector";
import { daySeries } from "./support/payload-builders";

/**
 * The one control over time on screen: what its button says, what each choice
 * of its picker does to the window, and where the two stand in the header.
 *
 * The three-day fixture opens at 12:20, so its following window is 11:00-23:00.
 * What a change of day does to the window is `inspector-follow-now.spec.ts`.
 */

const NOON = `${TODAY}T12:20:00.000Z`;

function control(page: Page): Locator {
    return windowControl(page).locator;
}

async function openPicker(page: Page): Promise<Locator> {
    await control(page).locator(".trigger").click();
    const picker = control(page).locator(".picker");
    await expect(picker).toBeVisible();
    return picker;
}

/** Set the picker's Follow now switch, as a press on it does. */
async function switchFollow(page: Page, on: boolean): Promise<void> {
    const picker = await openPicker(page);
    await picker.locator("ha-switch").evaluate((element, on) => {
        (element as HTMLInputElement).checked = on;
        element.dispatchEvent(new Event("change"));
    }, on);
    await control(page).locator(".trigger").click();
}

/** Leave for tomorrow and come back: whether today then follows the clock. */
async function todayFollowsAgain(page: Page): Promise<boolean> {
    for (const day of [TOMORROW, TODAY]) {
        await pressDay(page, day);
        await expect.poll(() => readView(page)).toMatchObject({ selected: day, loading: false });
    }
    return (await readView(page)).following;
}

/** The choices lit in the open picker. */
function lit(page: Page): Promise<string[]> {
    return control(page).locator('.picker [aria-pressed="true"]')
        .evaluateAll((buttons) => buttons.map((button) => (button as HTMLElement).dataset.action!));
}

test.describe("what each action does to the window", () => {
    const press = (...actions: string[]) => (page: Page) => pressWindow(page, ...actions);
    for (const { name, before = [], act, window: [start, end], following, resumes } of [
        { name: "+ moves a following window's end", act: press("longer"), window: [660, 1440], following: true, resumes: true },
        { name: "− moves a placed window's end", before: ["six"], act: press("shorter"), window: [360, 1020], following: false, resumes: false },
        { name: "12 h keeps a following window's start", before: ["whole-day"], act: press("half-day"), window: [660, 1380], following: true, resumes: true },
        { name: "12 h keeps a placed window's centre", before: ["midnight", "whole-day"], act: press("half-day"), window: [360, 1080], following: false, resumes: false },
        { name: "12 h after a start at 23:00 keeps an hour of the day on screen", before: ["whole-day"], act: async (page: Page) => {
            const picker = await openPicker(page);
            await picker.locator("select").selectOption({ label: "23:00" });
            await picker.locator('[data-action="half-day"]').click();
            await control(page).locator(".trigger").click();
        }, window: [1380, 2100], following: false, resumes: false },
        { name: "− keeps an hour of the day on screen of a window dragged into the day before", before: ["midnight"], act: async (page: Page) => {
            await mouseDrag(page, 0.4);
            await pressWindow(page, ...Array(9).fill("shorter"));
        }, window: [-120, 60], following: false, resumes: false },
        { name: "24 h keeps a following window's start", act: press("whole-day"), window: [660, 2100], following: true, resumes: true },
        { name: "24 h shows a placed window the whole day", before: ["six"], act: press("whole-day"), window: [0, 1440], following: false, resumes: false },
        { name: "Sun fits today's sun hours", act: press("sun"), window: [480, 960], following: false, resumes: false },
        { name: "a start keeps the length", before: ["longer"], act: press("six"), window: [360, 1140], following: false, resumes: false },
        { name: "a start takes over the sun hours' length", before: ["sun"], act: press("six"), window: [360, 840], following: false, resumes: false },
        { name: "a chart drag keeps the length", before: ["sun"], act: (page: Page) => mouseDrag(page, -0.25), window: [600, 1080], following: false, resumes: false },
        { name: "Follow now switched off leaves the window where it is", act: (page: Page) => switchFollow(page, false), window: [660, 1380], following: false, resumes: false },
        { name: "Follow now keeps the length", before: ["six", "shorter"], act: (page: Page) => switchFollow(page, true), window: [660, 1320], following: true, resumes: true },
        { name: "Back to now after a drag of the sun hours keeps their length", before: ["sun"], act: async (page: Page) => {
            await mouseDrag(page, -0.25);
            await control(page).locator(".back-to-now").click();
        }, window: [660, 1140], following: true, resumes: true },
    ] as { name: string; before?: string[]; act: (page: Page) => Promise<void>; window: [number, number]; following: boolean; resumes: boolean }[]) {
        test(name, async ({ page }) => {
            await mountThreeDays(page, { nowIso: NOON });
            await pressWindow(page, ...before);
            await act(page);
            await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start, end, following });
            await expect(control(page).locator(following ? ".following" : ".back-to-now")).toBeVisible();
            await expect(control(page).locator(following ? ".back-to-now" : ".following")).toHaveCount(0);
            expect(await todayFollowsAgain(page)).toBe(resumes);
        });
    }

    test("24 h on another day places the window, so today no longer follows", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressDay(page, TOMORROW);
        await pressWindow(page, "whole-day");
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: 0, end: 1440, loading: false });
        expect(await todayFollowsAgain(page)).toBe(false);
    });

    test("the length stays between 3 and 24 hours, and at the last day's end the start moves", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressDay(page, TOMORROW);
        await pressWindow(page, "noon", "longer");
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: 660, end: 1440 });
        await pressWindow(page, "shorter");
        expect(await readView(page)).toMatchObject({ start: 720, end: 1440 });

        await pressWindow(page, ...Array(12).fill("longer"));
        expect(await readView(page)).toMatchObject({ start: 0, end: 1440 });
        const picker = await openPicker(page);
        await expect(picker.locator('[data-action="longer"]')).toBeDisabled();
        await control(page).locator(".trigger").click();

        await pressWindow(page, ...Array(21).fill("shorter"));
        expect(await readView(page)).toMatchObject({ start: 1260, end: 1440 });
        await openPicker(page);
        await expect(picker.locator('[data-action="shorter"]')).toBeDisabled();
    });

    test("the button reads whole hours all through a drag", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressWindow(page, "shorter", "shorter");
        const plot = await plotBox(page);
        await page.mouse.move(plot.left + plot.width - 4, plot.top + 40);
        await page.mouse.down();
        const read = new Set<string>();
        for (let step = 1; step <= 40; step += 1) {
            await page.mouse.move(plot.left + plot.width - 4 - 7 * step, plot.top + 40);
            await nextFrame(page);
            read.add(await windowSummary(page));
        }
        await page.mouse.up();
        expect([...read]).toEqual(["10 h | 30 min"]);
    });

    /** A day with a single hour of sun. */
    async function mountDarkDay(page: Page): Promise<void> {
        await installFixedClock(page);
        await loadBundle(page, "helman-solar-inspector");
        await mountInspector(page, { day: {
            date: TODAY,
            range: { minDate: YESTERDAY, maxDate: TOMORROW, canGoPrevious: true, isToday: true },
            series: daySeries({ corrected: (minutes) => ({ valueWh: minutes >= 660 && minutes < 720 ? 100 : 0 }) }),
            totals: { correctedWh: 400 },
        } });
    }

    for (const [name, act] of [
        ["+ takes it to 3 h", (page: Page) => pressWindow(page, "longer")],
        ["a start takes it to 3 h", (page: Page) => pressWindow(page, "six")],
        ["a spot pressed on the ribbon takes it to 3 h", (page: Page) =>
            page.locator("helman-solar-day-ribbon .day.selected").click({ position: { x: 60, y: 8 } })],
        ["a drag keeps it, and following then takes it to 3 h", async (page: Page) => {
            await mouseDrag(page, -0.9);
            expect(await windowSummary(page)).toMatch(/^1 h/);
            // It starts at noon, but pressing 12 would take it to 3 h too.
            const picker = await openPicker(page);
            await expect(picker.locator("option:checked")).toHaveText("12:00");
            expect(await lit(page)).not.toContain("noon");
            await control(page).locator(".trigger").click();
            await control(page).locator(".back-to-now").click();
        }],
    ] as const) {
        test(`sun hours shorter than 3 h: ${name}`, async ({ page }) => {
            await mountDarkDay(page);
            await pressWindow(page, "sun");
            expect(await windowSummary(page)).toMatch(/^1 h/);
            await act(page);
            const view = await readView(page);
            expect(view.end - view.start).toBe(180);
        });
    }

    test("Sun is not offered while the solar series are hidden, and says why", async ({ page }) => {
        await mountDarkDay(page);
        const picker = await openPicker(page);
        await expect(picker.locator('[data-action="sun"]')).toBeEnabled();
        await page.locator("helman-solar-inspector .metrics-section", { hasText: "Daily totals" })
            .locator(".metric-card", { hasText: "Production" }).evaluate((row: HTMLElement) => row.click());
        await expect(picker.locator('[data-action="sun"]')).toBeDisabled();
        await expect(picker.locator('[data-action="sun"]')).toHaveAttribute("title", /no hours with sun/);
    });
});

test.describe("the start", () => {
    const starts = (page: Page) => control(page).locator(".picker select");
    const chosen = (page: Page) => starts(page).locator("option:checked");

    test("the field says where the window starts, also off the hour and the day before", async ({ page }) => {
        await mountThreeDays(page, { nowIso: `${TODAY}T00:20:00.000Z`, slotMinutes: 15 });
        await openPicker(page);
        await expect(chosen(page)).toHaveText("23:00 (−1d)");
        await expect(starts(page).locator("option")).toHaveCount(25);
        await expect(control(page).locator(".trigger")).toHaveAttribute("title", "23:00 (−1d)–11:00, 12 h, 15 min");

        await starts(page).selectOption({ label: "06:00" });
        await expect(chosen(page)).toHaveText("06:00");
        await expect(starts(page).locator("option")).toHaveCount(24);
        await control(page).locator(".trigger").click();

        // 135 minutes of the 720 on screen.
        await mouseDrag(page, -135 / 720);
        await openPicker(page);
        await expect(chosen(page)).toHaveText("08:15");
        // A chosen hour keeps the day, though most of the window is in the next one.
        await starts(page).selectOption({ label: "23:00" });
        await expect.poll(() => readView(page))
            .toMatchObject({ selected: TODAY, start: 1380, end: 2100, overlayDate: TOMORROW });
    });

    test("a start the last day has no room for is not offered", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressDay(page, TOMORROW);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, loading: false });
        const picker = await openPicker(page);
        const offered = starts(page).locator("option:enabled");
        await expect(offered).toHaveCount(13);
        await expect(offered.last()).toHaveText("12:00");
        await expect(picker.getByRole("button", { name: "Noon" })).toBeEnabled();

        await picker.locator('[data-action="whole-day"]').click();
        await expect(offered).toHaveText(["00:00"]);
        await expect(picker.getByRole("button", { name: "Midnight" })).toBeEnabled();
        await expect(picker.getByRole("button", { name: "6 in the morning" })).toBeDisabled();
        await expect(picker.getByRole("button", { name: "Noon" })).toBeDisabled();
    });

    test("only a choice that would change nothing is lit", async ({ page }) => {
        await mountThreeDays(page, { nowIso: `${TODAY}T07:20:00.000Z` });
        const picker = await openPicker(page);
        const choose = (action: string) => picker.locator(`[data-action="${action}"]`).click();
        // Following from 06:00, which pressing 06 would stop.
        expect(await lit(page)).toEqual(["half-day", "30"]);
        await choose("whole-day");
        await expect.poll(() => lit(page)).toEqual(["whole-day", "30"]);
        // 24 hours from 06:00 are not the whole day.
        await choose("six");
        await expect.poll(() => lit(page)).toEqual(["six", "30"]);
        await choose("sun");
        await expect.poll(() => lit(page)).toEqual(["sun", "30"]);
        await choose("60");
        await expect.poll(() => lit(page)).toEqual(["sun", "60"]);
    });
});

test("the picker stays open while adjusting and closes on each way out", async ({ page }) => {
    await mountThreeDays(page, { nowIso: NOON });
    const trigger = control(page).locator(".trigger");
    const picker = await openPicker(page);
    await picker.locator('[data-action="longer"]').click();
    await picker.locator('[data-action="60"]').click();
    await expect(picker).toBeVisible();
    expect(await windowSummary(page)).toBe("13 h | 60 min");

    for (const close of [
        () => page.keyboard.press("Escape"),
        () => trigger.click(),
        () => page.locator("helman-solar-inspector .metrics-section").last().click({ position: { x: 2, y: 2 } }),
        () => picker.locator('[data-action="month"]').click(),
    ]) {
        await close();
        await expect(picker).toHaveCount(0);
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        await openPicker(page);
    }
    // From the button the keyboard goes into the picker, and comes back as it closes.
    await page.keyboard.press("Tab");
    await expect(picker.locator("button").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await openPicker(page);
    await picker.locator('[data-action="year"]').press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(trigger).toBeFocused();
});

test.describe("the month and the year", () => {
    for (const [stop, summary] of [["month", "Month | by day"], ["year", "Year | by month"]] as const) {
        test(`the ${stop} offers no hours, and is left for the window it was entered with`, async ({ page }) => {
            await mountThreeDays(page, { nowIso: NOON });
            await pressWindow(page, "six");
            await pressStop(page, stop);
            expect(await windowSummary(page)).toBe(summary);
            const picker = await openPicker(page);
            await expect(picker.locator(".stepper, select, [data-action='30']")).toHaveCount(0);
            expect(await lit(page)).toEqual([stop]);

            await picker.locator('[data-action="half-day"]').click();
            await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 360, end: 1080, following: false });
        });
    }

    for (const [action, window] of [["half-day", [660, 1380]], ["whole-day", [660, 2100]]] as const) {
        test(`${action} comes back following if the view was`, async ({ page }) => {
            await mountThreeDays(page, { nowIso: NOON });
            await pressStop(page, "month");
            await expect(control(page).locator(".back-to-now")).toBeVisible();
            await pressWindow(page, action);
            await expect.poll(() => readView(page))
                .toMatchObject({ selected: TODAY, start: window[0], end: window[1], following: true });
        });
    }

    test("a day whose read ended behind the month is read again on the way back", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON, heldDates: [YESTERDAY] });
        // Yesterday is in the calendar, not in the row of days ahead.
        await page.locator("helman-solar-inspector .nav-more").click();
        await pressDay(page, YESTERDAY);
        await expect.poll(() => requestedDates(page)).toContain(YESTERDAY);
        // Through the year, so the month comes up on its first day rather than on yesterday.
        await pressStop(page, "year");
        await pressStop(page, "month");
        await releaseDay(page, YESTERDAY);
        await expect(page.locator("helman-solar-inspector .refresh")).toBeEnabled();

        await pressWindow(page, "half-day");
        await expect.poll(async () => (await requestedDates(page)).filter((day) => day === YESTERDAY)).toHaveLength(2);
        await releaseDay(page, YESTERDAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, start: 660, end: 1380, loading: false });
    });

    test("Sun comes back to the day's sun hours, Back to now to a following view", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressStop(page, "month");
        await pressWindow(page, "sun");
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 480, end: 960, following: false });

        await pressStop(page, "year");
        await control(page).locator(".back-to-now").click();
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 660, end: 1380, following: true });
    });
});

test.describe("the header's layout", () => {
    /** The header's parts, in client pixels. */
    async function boxes(page: Page) {
        const inspector = page.locator("helman-solar-inspector");
        const box = async (selector: string) => (await inspector.locator(selector).first().boundingBox())!;
        return {
            days: await box(".day-nav"),
            control: await box("helman-inspector-window-control"),
            trigger: await box(".trigger"),
            status: await box(".following"),
            calendar: await box(".nav-more"),
            refresh: await box(".refresh"),
            picker: await box(".picker"),
            body: await box(".body"),
        };
    }
    const centre = (box: { y: number; height: number }) => box.y + box.height / 2;

    test("on a wide card the control is a column of two lines right of the days", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await openPicker(page);
        const at = await boxes(page);
        expect(at.control.width).toBe(164);
        expect(at.days.x + at.days.width).toBeLessThanOrEqual(at.control.x);
        expect(at.control.y).toBe(at.days.y);
        expect(centre(at.status)).toBeGreaterThan(at.trigger.y + at.trigger.height);
        for (const box of [at.calendar, at.refresh]) expect(centre(box)).toBeCloseTo(centre(at.status), 0);
        // The picker hangs off the button's right edge.
        expect(at.picker.x + at.picker.width).toBeCloseTo(at.trigger.x + at.trigger.width, 0);
        expect(at.picker.y).toBeGreaterThanOrEqual(at.trigger.y + at.trigger.height);
    });

    test("on a phone it is one row above the days, and the picker opens over them across the card", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await page.setViewportSize({ width: 360, height: 900 });
        await openPicker(page);
        const at = await boxes(page);
        expect(at.control.y + at.control.height).toBeLessThanOrEqual(at.days.y);
        for (const box of [at.status, at.calendar, at.refresh]) expect(centre(box)).toBeCloseTo(centre(at.trigger), 0);
        expect(at.trigger.x + at.trigger.width).toBeLessThan(at.status.x);
        expect(at.status.x + at.status.width).toBeLessThan(at.calendar.x);
        expect(at.refresh.x + at.refresh.width).toBeLessThanOrEqual(at.body.x + at.body.width);
        expect(at.picker.width).toBeCloseTo(at.body.width, 0);
        expect(at.picker.y + at.picker.height).toBeGreaterThan(at.days.y + at.days.height);
        // On top of the ribbon, not under it.
        expect(await page.evaluate(({ x, y }) => document.querySelector("helman-solar-inspector")!.shadowRoot!.elementFromPoint(x, y)!.localName,
            { x: at.days.x + at.days.width / 2, y: centre(at.days) })).toBe("helman-inspector-window-control");
    });

    test("Home Assistant's toolbar lies over the header row and under the tooltip, and the picker covers the lane names", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        // Narrow and with no row between the chart and the lanes, so the picker reaches down to them.
        await page.setViewportSize({ width: 224, height: 1000 });
        await inspectorElement(page).evaluate((inspector) => {
            Object.assign(inspector, { chartSeries: ["corrected"], hidePriceStrip: true, hideMoneyStrip: true });
        });
        const inspector = page.locator("helman-solar-inspector");
        await expect(inspector.locator(".soc-strip-wrap")).toHaveCount(0);
        /** What is painted on top at the middle of this; the names and the tooltip are hit only once they take the pointer. */
        const topAt = (target: Locator) => target.evaluate((element: HTMLElement) => {
            element.style.pointerEvents = "auto";
            const box = element.getBoundingClientRect();
            let root: Document | ShadowRoot | null = document;
            let hit: Element | null = null;
            while (root) {
                hit = root.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
                root = hit?.shadowRoot ?? null;
            }
            return hit?.closest(".toolbar, .picker, .track-label, .hover-tooltip")?.className;
        });
        const laneName = inspector.locator(".track-label").first();
        expect(await topAt(laneName)).toBe("track-label");
        await openPicker(page);
        expect(await topAt(laneName)).toBe("picker");
        await control(page).locator(".trigger").click();

        // As high as the page, so it is over the header and the tooltip alike.
        await page.evaluate(() => {
            const toolbar = document.createElement("div");
            toolbar.className = "toolbar";
            toolbar.style.cssText = "position: fixed; inset: 0; z-index: 4;";
            document.body.append(toolbar);
        });
        expect(await topAt(control(page).locator(".trigger"))).toBe("toolbar");
        await hoverDayChart(page, 15 * 60);
        expect(await topAt(inspector.locator(".hover-tooltip"))).toBe("hover-tooltip");
    });

    // What the padding around the header leaves of a 360 px phone.
    for (const [language, place, width] of [
        ["en", "the card", 318], ["cs", "the card", 318],
        ["en", "the settings page", 224], ["cs", "the settings page", 224],
    ] as const) {
        test(`in ${language} the controls fit ${place} on a 360 px phone in every view`, async ({ page }) => {
            await mountThreeDays(page, { nowIso: NOON, language });
            await page.addStyleTag({ content: "body { margin: 0; font-family: Roboto, Arial, sans-serif; }" });
            await page.setViewportSize({ width, height: 900 });
            const inspector = page.locator("helman-solar-inspector");
            const fits = async (status: string) => {
                const box = async (selector: string) => (await inspector.locator(selector).first().boundingBox())!;
                const [row, state, button] = [await box("helman-inspector-window-control"), await box(status), await box(".icon-button")];
                const refresh = await box(".refresh");
                expect(state.x + state.width).toBeLessThanOrEqual(button.x);
                expect(refresh.x + refresh.width).toBeLessThanOrEqual(row.x + row.width);
            };
            await fits(".following");
            await pressWindow(page, "midnight");
            await fits(".back-to-now");
            for (const stop of ["month", "year"] as const) {
                await pressStop(page, stop);
                await fits(".back-to-now");
            }
        });
    }
});
