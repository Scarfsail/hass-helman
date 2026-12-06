import { test, expect } from "@playwright/test";
import { loadBundle } from "./support/card-page";

/**
 * `helman-power-history-bars` draws the device detail's period chart: one stacked
 * bar per hour or day, split by source. A bucket with no source split falls back
 * to `historyBarColor`, and only such a bucket does.
 */

const SOLAR = "#facc15";
const SOLAR_RGB = "rgb(250, 204, 21)";
const FALLBACK_RGB = "rgb(122, 59, 59)";

test.describe("helman-power-history-bars", () => {
    test.beforeEach(async ({ page }) => {
        await loadBundle(page, "helman-power-history-bars");
    });

    const cases: Array<{ title: string; sourceHistory: Array<Record<string, { power: number; color: string }>>; colours: string[] }> = [
        { title: "an attributed bucket is painted its source colour", sourceHistory: [{ solar: { power: 1000, color: SOLAR } }], colours: [SOLAR_RGB] },
        { title: "an empty bucket falls back to the node colour", sourceHistory: [{}], colours: [FALLBACK_RGB] },
    ];
    for (const c of cases) {
        test(c.title, async ({ page }) => {
            const colours = await page.evaluate(async (sourceHistory) => {
                const el = document.createElement("helman-power-history-bars") as any;
                Object.assign(el, { historyToRender: [1000], maxHistoryPower: 1000, historyBarColor: "rgb(122, 59, 59)", sourceHistory });
                document.body.appendChild(el);
                await el.updateComplete;
                return Array.from(el.shadowRoot!.querySelectorAll("path"), (p: any) => getComputedStyle(p).fill);
            }, c.sourceHistory);
            expect(colours).toEqual(c.colours);
        });
    }
});
