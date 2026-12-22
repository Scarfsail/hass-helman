import type { SolarInspector } from "./support/elements";
import { test, expect, type Page } from "@playwright/test";

import { loadCardBundle, mountAggregateInspector, clickStop, STOP_SLOT_60 } from "./support/inspector-aggregate-harness";
import { inspectorElement } from "./support/inspector";
import type { SeriesKey } from "../cards/helman-solar-inspector/inspector-day-model";

/**
 * #202: an hour that is only partly measured must not read the same as an hour
 * the forecast genuinely called low.
 *
 * The harness's day fixture (`inspector-aggregate-harness.ts`) fills the house
 * actual series across the whole day with no holes; this punches a two-slot
 * hole into it at 10:15-10:45 through the harness's `houseActualGap`, and checks the three places the mark can show:
 * the chart's scrim at 60 minutes, the same hole marked slot by slot at the
 * native 15, and the totals chip.
 */

/** Mount the harness's day with 10:15 and 10:30 missing from the house actual. */
const mountWithHole = (page: Page) => mountAggregateInspector(page, false, "", undefined, null, false, ["10:15", "10:30"]);

/** Show or hide the house's row in the daily totals, as a reader presses its legend card. */
async function toggleHouseRow(page: Page): Promise<void> {
    await page.locator("helman-solar-inspector .metrics-section", { hasText: "Daily totals" })
        .locator(".metric-card.merged", { has: page.locator(".metric-label", { hasText: "House" }) })
        .click();
}

/** Every series the day chart can draw. */
const ALL_SERIES: SeriesKey[] = [
    "corrected", "actual", "houseForecast", "houseActual", "batterySocForecast", "batterySocActual",
    "gridForecast", "gridActual", "batteryForecast", "batteryActual",
];

/** Configure the chart to draw every series but `dropped`, as the card's `chart_series` does. */
async function dropSeries(page: Page, dropped: SeriesKey): Promise<void> {
    await inspectorElement(page).evaluate((element, series) => { element.chartSeries = series; }, ALL_SERIES.filter((key) => key !== dropped));
}

/** The chart's partial-bucket scrim rects, by the bucket-start minute they carry. */
async function partialBucketMarks(page: Page): Promise<number[]> {
    return page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as SolarInspector;
        return [...el.shadowRoot!.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelectorAll(".chart-wrap svg g.partial-bucket-mark") ?? []]
            .map((rect: Element) => Number(rect.getAttribute("data-bucket-start")));
    });
}

/** Whether the daily-totals "house" chip carries the incomplete marker. */
async function houseChipIncomplete(page: Page): Promise<boolean> {
    return page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as SolarInspector;
        const sections = [...el.shadowRoot!.querySelectorAll(".metrics-section")];
        const totals = sections.find((section: Element) =>
            section.querySelector("strong")?.textContent?.includes("Daily totals"));
        for (const card of totals?.querySelectorAll(".metric-card.merged") ?? []) {
            if (card.querySelector(".metric-label")?.textContent?.includes("House")) {
                return !!card.querySelector(".incomplete-mark");
            }
        }
        return false;
    });
}

test.describe("a day with a hole inside one hour", () => {
    test("marks the 10:00 column at 60 minutes and its own slots at 15", async ({ page }) => {
        await loadCardBundle(page);
        await mountWithHole(page);

        // Native 15-minute width: the missing slots mark themselves. The other
        // series still draw in those columns, so leaving them unmarked would
        // make the day read as clean here and broken one width later. The
        // harness opens at 30, so this width has to be asked for explicitly.
        await clickStop(page, "15");
        expect(await partialBucketMarks(page)).toEqual([615, 630]); // 10:15, 10:30

        await clickStop(page, STOP_SLOT_60);
        expect(await partialBucketMarks(page)).toEqual([600]); // 10:00
    });

    test("names the short series and says how many of its readings are missing", async ({ page }) => {
        await loadCardBundle(page);
        await mountWithHole(page);
        await clickStop(page, STOP_SLOT_60);

        // The denominator is the point: "2" alone cannot be read as half an
        // hour lost out of an hour rather than a rounding error.
        const title = await page.evaluate(() => {
            const el = document.querySelector("helman-solar-inspector") as SolarInspector;
            return el.shadowRoot!.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".chart-wrap svg g.partial-bucket-mark title")
                ?.textContent ?? "";
        });
        expect(title).toContain("2 of 4");
        expect(title).toContain("50%");
        // And which series is short: the column looks the same whichever of
        // the six it is, so the count alone leaves the reader guessing.
        expect(title).toContain("Actual house");
    });

    test("marks the daily-totals house chip, and no other chip", async ({ page }) => {
        await loadCardBundle(page);
        await mountWithHole(page);
        await clickStop(page, STOP_SLOT_60);

        expect(await houseChipIncomplete(page)).toBe(true);

        // The other series are untouched, so no other row may pick up a mark
        // just because one series on the same card did.
        const marked = await page.evaluate(() => {
            const el = document.querySelector("helman-solar-inspector") as SolarInspector;
            const sections = [...el.shadowRoot!.querySelectorAll(".metrics-section")];
            const totals = sections.find((section: Element) =>
                section.querySelector("strong")?.textContent?.includes("Daily totals"));
            return [...(totals?.querySelectorAll(".metric-card") ?? [])]
                .filter((card: Element) => card.querySelector(".incomplete-mark"))
                .map((card: Element) => card.querySelector(".metric-label")?.textContent?.trim());
        });
        expect(marked).toEqual(["House"]);
    });
});

test.describe("a hole in a series the legend has switched off", () => {
    test("stops marking its column until that series is shown again", async ({ page }) => {
        await loadCardBundle(page);
        await mountWithHole(page);
        await clickStop(page, STOP_SLOT_60);
        expect(await partialBucketMarks(page)).toEqual([600]);

        // Switched off, it has nothing on screen to be short of, so a wash over
        // the column would be a mark for a reason the reader cannot see.
        await toggleHouseRow(page);
        expect(await partialBucketMarks(page)).toEqual([]);

        await toggleHouseRow(page);
        expect(await partialBucketMarks(page)).toEqual([600]);
    });
});

test.describe("a complete day", () => {
    test("is unmarked at every width, and the totals carry no marker", async ({ page }) => {
        await loadCardBundle(page);
        await mountAggregateInspector(page);

        for (const stop of ["15", "30", STOP_SLOT_60] as const) {
            await clickStop(page, stop);
            expect(await partialBucketMarks(page)).toEqual([]);
        }
        expect(await houseChipIncomplete(page)).toBe(false);
    });
});

test.describe("a hole in the actual house series", () => {
    test("is marked for that series, not for the house forecast beside it", async ({ page }) => {
        await loadCardBundle(page);
        await mountWithHole(page);
        await clickStop(page, STOP_SLOT_60);

        // The legend's House row toggles the pair; the configured series can drop either half alone.
        await dropSeries(page, "houseForecast");
        await expect.poll(() => partialBucketMarks(page)).toEqual([600]);

        await dropSeries(page, "houseActual");
        await expect.poll(() => partialBucketMarks(page)).toEqual([]);
    });
});
