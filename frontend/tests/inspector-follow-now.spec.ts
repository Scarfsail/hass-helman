import type { SolarInspector } from "./support/elements";
import { test, expect, type Page } from "@playwright/test";
import { nextFrame } from "./support/card-page";
import { pressWindow, windowControl } from "./support/inspector";

import {
    TODAY,
    TOMORROW,
    YESTERDAY,
    dayAt,
    mountThreeDays,
    mouseDrag,
    pressPill,
    readPanels,
    readView,
    releaseDay,
    requestedDates,
    setClock,
    solarHours,
} from "./support/pan-inspector";

/**
 * Where the day view's window is: following the clock, and across a change of day.
 *
 * It opens on 12 hours that start an hour before the current hour and moves on
 * the hour by itself, into tomorrow's morning late in the day. Another day keeps
 * the same hours, or takes its own sun hours while Sun is chosen, and today
 * follows again unless the reader has placed the window themselves.
 *
 * The fixture's today has sun from 08:00 to 16:00 and tomorrow from 06:00 to
 * 18:00 (see `support/pan-inspector`). What each press of the window control
 * does is `inspector-window-control.spec.ts`.
 */

const NOON = `${TODAY}T12:20:00.000Z`;

/** Place a 12-hour window at 06:00 by hand. */
async function placeAtSix(page: Page): Promise<void> {
    await pressWindow(page, "six");
    expect(await readView(page)).toMatchObject({ start: 360, end: 1080, following: false });
}

test.describe("following the clock", () => {
    for (const [time, start, overlayDate] of [
        ["12:20", 660, null],
        // Before sunrise as at any other hour.
        ["05:30", 240, null],
        // Just after midnight it starts in yesterday, and late in the day it runs into tomorrow.
        ["00:20", -60, YESTERDAY],
        ["23:30", 1320, TOMORROW],
    ] as const) {
        test(`at ${time} the view opens on 12 hours from an hour before the current one`, async ({ page }) => {
            await mountThreeDays(page, { nowIso: `${TODAY}T${time}:00.000Z` });
            await expect.poll(() => readView(page))
                .toMatchObject({ selected: TODAY, start, end: start + 720, overlayDate, following: true });
        });
    }

    test("it moves on the hour, through a silent refresh too", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        // Still the 12:00 hour: nothing moves.
        await setClock(page, `${TODAY}T12:55:00.000Z`);
        await nextFrame(page);
        expect(await readView(page)).toMatchObject({ start: 660 });

        await setClock(page, `${TODAY}T13:05:00.000Z`);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 720, end: 1440 });

        await page.evaluate(() => window.__fireDataChanged("plan"));
        await setClock(page, `${TODAY}T14:10:00.000Z`);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 780, end: 1500, following: true });
    });

    test("with no tomorrow to show, the window stops at 24:00", async ({ page }) => {
        await mountThreeDays(page, { nowIso: `${TODAY}T19:30:00.000Z`, lastDay: TODAY });
        expect(await readView(page)).toMatchObject({ selected: TODAY, start: 720, end: 1440, overlayDate: null });
        expect(await requestedDates(page)).not.toContain(TOMORROW);
    });

    for (const [name, pass] of [
        ["the clock ticks", (page: Page) => setClock(page, `${TOMORROW}T00:10:00.000Z`)],
        // The live hass object is replaced every few seconds, so it often beats the tick.
        ["a hass update sees it before the clock", async (page: Page) => {
            await page.clock.setFixedTime(new Date(`${TOMORROW}T00:00:05.000Z`));
            await page.evaluate(() => {
                const inspector = document.querySelector("helman-solar-inspector") as SolarInspector;
                inspector.hass = { ...inspector.hass };
            });
        }],
    ] as const) {
        test(`at midnight it moves to the new day as ${name}`, async ({ page }) => {
            await mountThreeDays(page, { nowIso: `${TODAY}T23:30:00.000Z` });
            await pass(page);
            await expect.poll(() => readView(page))
                .toMatchObject({ selected: TOMORROW, start: -60, end: 660, overlayDate: TODAY, following: true });
            // The day that ended is read again: its last hour is on screen, and was still ahead when it was read.
            expect((await requestedDates(page)).filter((day) => day === TODAY)).toHaveLength(2);
        });
    }

    test("a start chosen before the first day is here is held inside the last one", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON, lastDay: TODAY, heldDates: [TODAY] });
        await pressWindow(page, "whole-day", "six");
        await releaseDay(page, TODAY);
        await expect(page.locator("helman-solar-inspector helman-solar-day-chart .main-chart-wrap svg")).toBeAttached();
        expect(await readView(page)).toMatchObject({ selected: TODAY, start: 0, end: 1440, following: false });
    });

    test("at midnight a window the reader placed stays on its day", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await placeAtSix(page);
        await setClock(page, `${TOMORROW}T00:10:00.000Z`);
        await nextFrame(page);
        expect(await readView(page)).toMatchObject({ selected: TODAY, start: 360, end: 1080 });
    });
});

test.describe("a change of day", () => {
    test("from following, the other day keeps the hours and today follows again", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressPill(page, TOMORROW);
        await expect.poll(() => readView(page))
            .toMatchObject({ selected: TOMORROW, start: 660, end: 1380, following: false, loading: false });

        await setClock(page, `${TODAY}T14:10:00.000Z`);
        await pressPill(page, TODAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 780, end: 1500, following: true });
    });

    test("after a drag, every day keeps the hours and today does not follow", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        // A sixth of 12 hours later.
        await mouseDrag(page, -1 / 6);
        const dragged = { start: 780, end: 1500, following: false };
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, ...dragged });
        // The day already selected changes nothing.
        await pressPill(page, TODAY);
        expect(await readView(page)).toMatchObject({ selected: TODAY, ...dragged });

        await pressPill(page, TOMORROW);
        // Tomorrow is the last day there is, so the window is held inside it.
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: 720, end: 1440, loading: false });
        await pressPill(page, TODAY);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 720, end: 1440, following: false });
    });

    test("with Sun chosen, each day gets its own sun hours", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressWindow(page, "sun");
        for (const [day, offset] of [[TODAY, 0], [TOMORROW, 1], [TODAY, 0]] as const) {
            await pressPill(page, day);
            await expect.poll(() => readView(page)).toMatchObject({
                selected: day, start: solarHours(offset).start * 60, end: solarHours(offset).end * 60, following: false,
            });
        }
    });

    test("a day chosen with an overnight window stays selected once the day after it loads", async ({ page }) => {
        const dayAfter = dayAt(2);
        await mountThreeDays(page, { nowIso: `${TODAY}T21:20:00.000Z`, lastDay: dayAfter, heldDates: [dayAfter] });
        await expect.poll(() => readView(page)).toMatchObject({ start: 1200, end: 1920, overlayDate: TOMORROW });
        await pressPill(page, TOMORROW);
        await expect.poll(() => requestedDates(page)).toContain(dayAfter);
        await releaseDay(page, dayAfter);
        await expect.poll(() => readView(page))
            .toMatchObject({ selected: TOMORROW, start: 1200, end: 1920, overlayDate: dayAfter });
    });

    test("while the next day loads, the old one stays up in the same minutes with no day beside it", async ({ page }) => {
        await mountThreeDays(page, { nowIso: `${TODAY}T00:20:00.000Z`, heldDates: [TOMORROW] });
        await expect.poll(() => readView(page)).toMatchObject({ start: -60, end: 660, overlayDate: YESTERDAY });
        await pressPill(page, TOMORROW);
        await expect.poll(() => readView(page)).toMatchObject({ start: -60, end: 660, overlayDate: null, loading: true });
        // The totals are still the old day's, and say so.
        expect((await readPanels(page)).at(-1)).toContain("Daily totals · Wed, Oct 21");

        await releaseDay(page, TOMORROW);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: -60, end: 660, overlayDate: TODAY });
        expect((await readPanels(page)).at(-1)).toContain("Daily totals · Thu, Oct 22");
    });

    test("a day that failed to load leaves no error on the next one", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON, failedDates: [TOMORROW] });
        const error = page.locator("helman-solar-inspector .note", { hasText: "No such day" });
        await pressPill(page, TOMORROW);
        await expect(error).toBeVisible();
        await pressPill(page, TODAY);
        await expect(error).toHaveCount(0);
        await expect(page.locator("helman-solar-inspector .content-shell.is-loading")).toHaveCount(0);
        expect(await readView(page)).toMatchObject({ selected: TODAY, following: true });
    });

    test("back to now reads the clock afresh after two hours on another day", async ({ page }) => {
        await mountThreeDays(page, { nowIso: NOON });
        await pressPill(page, TOMORROW);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, loading: false });
        await setClock(page, `${TODAY}T14:20:00.000Z`);
        await windowControl(page).locator.locator(".back-to-now").click();
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 780, end: 1500, following: true });
    });
});
