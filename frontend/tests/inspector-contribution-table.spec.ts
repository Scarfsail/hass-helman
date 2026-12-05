import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountInspector } from "./support/inspector";
import { daySeries, solarBell } from "./support/payload-builders";

/**
 * The training-contribution table on a past day whose forecast curve is gone.
 *
 * A few days back the recorded forecast entity is purged, so a past day's
 * payload carries no `raw` or `impact` series — only `actual` (and here a
 * `corrected` curve the chart can still draw). The per-slot training
 * explainability comes from its own command, keyed by slot-of-day and the same
 * for every date. The selected-slot detail used to narrow the selection against
 * `series.impact`; on these days that set is empty, so the whole detail panel —
 * the "Training contribution" table included — rendered nothing on exactly the
 * days a reader opens to see what a slot contributed to the fit.
 *
 * The table rides with the raw diagnostic, so it shows only when that is on
 * (`show_bias_ratio` / the legend), and then on any date the slot has an
 * explainability entry.
 */

const PAST_DAY = "2026-07-10";

async function mountPurgedPastDay(
    page: Page,
    { biasRatioDefault }: { biasRatioDefault: boolean },
): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");

    const explainability = {
        trainedAt: "2026-07-11T03:00:00+00:00",
        aggregationMethod: "trimmed_mean",
        slots: {
            "12:00": {
                factor: 1.08,
                rawRatio: 1.08,
                clamped: false,
                forecastSumWh: 12000,
                actualSumWh: 12960,
                rows: [
                    { date: "2026-07-03", forecastWh: 2000, actualWh: 2200, ratio: 1.1, status: "included", reason: null },
                    { date: "2026-07-04", forecastWh: 1900, actualWh: 2010, ratio: 1.058, status: "included", reason: null },
                ],
                interpolated: false,
                interpolationAnchors: null,
            },
            "13:00": {
                factor: 0.92,
                rawRatio: 0.92,
                clamped: false,
                forecastSumWh: 11000,
                actualSumWh: 10120,
                rows: [
                    { date: "2026-07-05", forecastWh: 1800, actualWh: 1650, ratio: 0.917, status: "included", reason: null },
                ],
                interpolated: false,
                interpolationAnchors: null,
            },
        },
    };
    await mountInspector(page, {
        day: {
            date: PAST_DAY, status: "ok",
            effectiveVariant: "adjusted",
            trainedAt: "2026-07-11T03:00:00+00:00",
            range: { minDate: "2026-06-01", maxDate: PAST_DAY, canGoPrevious: true, canGoNext: true },
            // Past the forecast entity's purge horizon: no raw curve, and with
            // it no impact — only what the meter measured and the corrected
            // curve rebuilt from the profile.
            series: daySeries({
                corrected: (m) => ({ valueWh: solarBell(m) }),
                actual: (m) => ({ valueWh: solarBell(m) * 1.05 }),
            }),
            totals: { correctedWh: 3000, actualWh: 3150 },
            availability: { hasProfile: true },
        },
        replies: { "helman/solar_bias/explainability": explainability },
        props: { daylightOnlyDefault: false, slotMinutesDefault: 15, biasRatioDefault },
    });
}

/** Select a slot the way a chart click would, then let the card re-render. */
async function selectSlot(page: Page, slot: string): Promise<void> {
    await page.evaluate(async (slot) => {
        const el = document.querySelector("helman-solar-inspector") as any;
        el._selectSlot(slot, "replace");
        await el.updateComplete;
    }, slot);
}

function contributionToggleText(page: Page): Promise<string | null> {
    return page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as any;
        const btn = el.shadowRoot?.querySelector(".contribution-toggle");
        return btn ? (btn.textContent ?? "").trim() : null;
    });
}

/** Click the contribution toggle, then let the card re-render. */
async function toggleContribution(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const el = document.querySelector("helman-solar-inspector") as any;
        el.shadowRoot.querySelector(".contribution-toggle").click();
        await el.updateComplete;
    });
}

/** The first cell of every contribution row currently drawn, or null if collapsed. */
function contributionRowDates(page: Page): Promise<string[] | null> {
    return page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as any;
        const table = el.shadowRoot?.querySelector(".contribution-table");
        if (!table) return null;
        return [...table.querySelectorAll("tbody tr td:first-child")]
            .map((td) => td.textContent?.trim() ?? "");
    });
}

test("a purged past day still shows a slot's training contribution", async ({ page }) => {
    await mountPurgedPastDay(page, { biasRatioDefault: true });
    await selectSlot(page, "12:00");

    expect(await contributionToggleText(page)).toContain("Training contribution");
    expect(await contributionRowDates(page)).toBeNull(); // starts collapsed

    await toggleContribution(page);
    expect([...(await contributionRowDates(page))!].sort()).toEqual(["2026-07-03", "2026-07-04"]);
});

test("the contribution table stays expanded across slot changes", async ({ page }) => {
    await mountPurgedPastDay(page, { biasRatioDefault: true });
    await selectSlot(page, "12:00");
    await toggleContribution(page);
    expect(await contributionRowDates(page)).not.toBeNull();

    await selectSlot(page, "13:00");

    // Still open, and showing the new slot's rows rather than the old ones.
    expect(await contributionRowDates(page)).toEqual(["2026-07-05"]);
});

test("the contribution table stays behind the raw diagnostic", async ({ page }) => {
    await mountPurgedPastDay(page, { biasRatioDefault: false });
    await selectSlot(page, "12:00");

    expect(await contributionToggleText(page)).toBeNull();
});

test("moving to another day asks for the training explainability no second time", async ({ page }) => {
    await mountPurgedPastDay(page, { biasRatioDefault: true });
    await selectSlot(page, "12:00");
    await toggleContribution(page);

    // A training row navigates to its day; the day it lands on names the same
    // trained model, so the explainability already held serves it.
    await page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as any;
        el._selectTrainingDate("2026-07-03");
    });
    await page.waitForFunction(() => {
        const el = document.querySelector("helman-solar-inspector") as any;
        return el._payload?.date === "2026-07-03" && !el._loading;
    });

    const requests = await page.evaluate(() => window.__mockRequests.map((request) => request.type));
    expect(requests.filter((type) => type === "helman/solar_bias/inspector").length).toBeGreaterThan(1);
    expect(requests.filter((type) => type === "helman/solar_bias/explainability")).toHaveLength(1);
    expect([...(await contributionRowDates(page))!].sort()).toEqual(["2026-07-03", "2026-07-04"]);
});
