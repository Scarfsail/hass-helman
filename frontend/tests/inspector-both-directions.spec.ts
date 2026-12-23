import { test, expect, type Page } from "@playwright/test";
import { CHART_COLORS } from "../cards/helman-solar-inspector/chart-colors";
import { loadBundle } from "./support/card-page";
import { hoverDayChart, mountInspector, selectSlots } from "./support/inspector";
import { daySeries } from "./support/payload-builders";

/**
 * An hour that both imported from and exported to the grid, and both charged
 * and discharged the battery: the chart draws each direction on its own side of
 * zero, and the totals, the slot detail and the popup name all four (#896).
 *
 * What each width stacks is covered as pure functions in
 * `inspector-day-model.spec.ts`; this is the card around it.
 */

const DAY = "2026-07-18";
const NOON = 12 * 60;

/** A measured day whose noon hour does everything, each in a quarter of its own. */
async function mountDay(page: Page): Promise<void> {
    const inQuarter = (quarter: number, valueWh: number) => (minute: number) => ({ valueWh: minute === NOON + quarter * 15 ? valueWh : 0 });
    await loadBundle(page, "helman-solar-inspector");
    await mountInspector(page, {
        day: {
            date: DAY, status: "ok",
            range: { minDate: DAY, maxDate: DAY },
            series: daySeries({
                corrected: () => ({ valueWh: 500 }),
                actual: () => ({ valueWh: 500 }),
                houseActual: () => ({ valueWh: 400 }),
                gridImportActual: inQuarter(0, 1000),
                gridExportActual: inQuarter(1, 200),
                batteryChargeActual: inQuarter(2, 600),
                batteryDischargeActual: inQuarter(3, 300),
                gridImportForecast: inQuarter(0, 900),
                gridExportForecast: inQuarter(1, 100),
                batteryChargeForecast: inQuarter(2, 500),
                batteryDischargeForecast: inQuarter(3, 400),
            }),
            // Not the noon hour's figures: the totals come from the backend, never from the series.
            totals: {
                gridImportActualWh: 1400, gridExportActualWh: 3300, batteryChargeActualWh: 2600, batteryDischargeActualWh: 1500,
                gridImportForecastWh: 900, gridExportForecastWh: 3600, batteryChargeForecastWh: 2800, batteryDischargeForecastWh: 1100,
            },
        },
        props: { openingWindow: "day", slotMinutesDefault: 60 },
    });
}

test("both directions of the grid and the battery are drawn, named and switched together", async ({ page }) => {
    await mountDay(page);
    await selectSlots(page, ["12:00"]);
    const inspector = page.locator("helman-solar-inspector");
    const totals = inspector.locator(".metrics-section", { hasText: "Daily totals" });
    const detail = inspector.locator(".metrics-section", { hasText: "Selected slot" });
    const bands = (color: string) => inspector.locator(`helman-solar-day-chart .chart-wrap svg path.band-fill[fill="${color}"]`);
    const outlines = (color: string) => inspector.locator(`helman-solar-day-chart .chart-wrap svg path[stroke="${color}"]`);

    // Actual, then forecast.
    const noon = {
        "Grid import": ["1.0 kWh", "900 Wh"],
        "Grid export": ["200 Wh", "100 Wh"],
        "Battery charge": ["600 Wh", "500 Wh"],
        "Battery discharge": ["300 Wh", "400 Wh"],
    };
    for (const [section, rows] of [
        [totals, {
            "Grid import": ["1.4 kWh", "900 Wh"],
            "Grid export": ["3.3 kWh", "3.6 kWh"],
            "Battery charge": ["2.6 kWh", "2.8 kWh"],
            "Battery discharge": ["1.5 kWh", "1.1 kWh"],
        }],
        [detail, noon],
    ] as const) {
        for (const [label, figures] of Object.entries(rows)) {
            await expect(section.locator(".metric-card", { hasText: label }).locator(".metric-chip")).toHaveText([...figures]);
        }
    }
    expect(await hoverDayChart(page, NOON + 30)).toEqual(
        ["Solar production", "House", "Battery charge", "Battery discharge", "Grid import", "Grid export"]
            .map((label) => ({ label, actual: true, forecast: label !== "House" })),
    );
    // The popup sums its own figures, so they are read off it too.
    const popup = inspector.locator(".hover-tooltip-table");
    for (const [label, [actual, forecast]] of Object.entries(noon)) {
        const name = popup.locator(`.hover-tooltip-label:text-is("${label}")`);
        await expect(name.locator("+ *")).toHaveText(actual);
        await expect(name.locator("+ * + *")).toHaveText(forecast);
    }
    // One band above zero and one below.
    await expect(bands(CHART_COLORS.grid)).toHaveCount(2);
    await expect(bands(CHART_COLORS.battery)).toHaveCount(2);

    await totals.locator(".metric-card", { hasText: "Grid import" }).click();

    for (const section of [totals, detail]) {
        for (const label of ["Grid import", "Grid export"]) {
            await expect(section.locator(".metric-card", { hasText: label })).toHaveClass(/hidden-series/);
        }
        await expect(section.locator(".metric-card", { hasText: "Battery charge" })).not.toHaveClass(/hidden-series/);
    }
    await expect(bands(CHART_COLORS.grid)).toHaveCount(0);
    await expect(outlines(CHART_COLORS.grid)).toHaveCount(0);
    await expect(bands(CHART_COLORS.battery)).toHaveCount(2);
});
