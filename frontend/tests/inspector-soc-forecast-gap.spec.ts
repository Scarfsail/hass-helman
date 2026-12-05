import type { SolarInspector } from "./support/elements";
import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountInspector } from "./support/inspector";
import { daySeries } from "./support/payload-builders";

/**
 * The dashed SoC forecast line across a stretch the forecast never covered.
 *
 * Since the history readers stopped holding across an `unavailable` (#191), a
 * day where the battery forecast sensor was down has slots simply missing from
 * `batterySocForecast`. The line traced over the measured columns joined every
 * bar it had, so those missing slots came out as a smooth diagonal ramp between
 * the last level before the outage and the first one after it -- a trajectory
 * nothing ever forecast, drawn in the one place the change was meant to make
 * the card honest. The pen must lift instead.
 */

const DAY = "2026-07-18";

/** The forecast is missing from 10:00 up to (not including) 12:00. */
const GAP_FROM = 600;
const GAP_UNTIL = 720;

async function mount(page: Page, gap: boolean): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");
    await mountInspector(page, {
        day: {
            date: DAY, status: "ok",
            range: { minDate: DAY, maxDate: DAY },
            series: daySeries({
                impact: () => ({ rawWh: 0, correctedWh: 0, impactWh: 0, factor: 1 }),
                // A forecast and an actual across the whole day: the card needs a
                // chart to draw a body at all.
                corrected: () => ({ valueWh: 100 }),
                actual: () => ({ valueWh: 90 }),
                // Measured across the whole day, so the dashed forecast line is
                // drawn over every slot -- it only traces the measured part.
                batterySocActual: () => ({ pct: 50 }),
                // The forecast climbs either side of the outage, so a ramp across
                // it would be visibly smooth rather than a step.
                batterySocForecast: (m) => gap && m >= GAP_FROM && m < GAP_UNTIL ? null : { pct: m < GAP_FROM ? 40 : 80 },
            }),
            availability: { hasProfile: true },
        },
        props: { daylightOnlyDefault: false, slotMinutesDefault: 15 },
        ready: "helman-solar-day-chart .soc-strip-wrap svg",
    });
}

/** The dashed forecast trace's `d`, or "" when it is not drawn. */
async function forecastLinePath(page: Page): Promise<string> {
    return page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as SolarInspector;
        const svg = el.shadowRoot!.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg") as SVGSVGElement;
        const dashed = [...svg.querySelectorAll("path")].find(
            (path) => path.getAttribute("stroke-dasharray") === "4 3",
        );
        return dashed?.getAttribute("d") ?? "";
    });
}

test.describe("solar inspector SoC forecast line", () => {
    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1100, height: 900 });
    });

    test("an unbroken forecast is one continuous trace", async ({ page }) => {
        await mount(page, false);
        const path = await forecastLinePath(page);
        expect(path).not.toBe("");
        expect(path.match(/M/g) ?? []).toHaveLength(1);
    });

    test("a missing stretch breaks the trace rather than ramping across it", async ({ page }) => {
        await mount(page, true);
        const path = await forecastLinePath(page);
        // One subpath either side of the outage: the pen lifts at 10:00 and
        // comes back down at 12:00 instead of drawing a line between them.
        expect(path.match(/M/g) ?? []).toHaveLength(2);
    });
});
