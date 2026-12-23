import { test, expect, type Page } from "@playwright/test";
import { mountInspector } from "./support/inspector";
import { daySeries } from "./support/payload-builders";
import {
    STOP_MONTH_VIEW,
    clickStop,
    loadCardBundle,
    mountAggregateInspector as mountAggregateInspector,
    selectColumn,
    selectDaySlots,
    waitForAggregateChart,
} from "./support/inspector-aggregate-harness";

/**
 * Review fixture: the inspector's day and month views, whole, as a reader sees
 * them -- for comparing a change that should leave both looking the same.
 * Opt-in, like the node-detail captures: runs only when `SCREENS` names a
 * directory to write them to.
 */

/** When the captures are taken, so they read the same whenever the suite runs. */
const SCREEN_NOW = "2026-06-15T12:00:00Z";

/** Today, half measured and half forecast, with every row below the chart drawn. */
async function mountDay(page: Page): Promise<void> {
    const date = SCREEN_NOW.slice(0, 10);
    const measured = (minutes: number) => minutes < 12 * 60;
    const sun = (minutes: number) => Math.max(0, 900 - Math.abs(minutes - 780) * 2);
    const house = (minutes: number) => -(150 + (minutes > 1080 && minutes < 1320 ? 250 : 0));
    const battery = (minutes: number) => sun(minutes) > 400 ? -(sun(minutes) - 400) / 2 : 120;
    const grid = (minutes: number) => -(sun(minutes) + house(minutes) + battery(minutes));
    const soc = (minutes: number) => Math.min(95, Math.max(15, 30 + (minutes - 480) / 12));
    const money = (minutes: number) => ({ cost: grid(minutes) > 0 ? grid(minutes) / 1000 * 3.4 : 0, gain: grid(minutes) < 0 ? -grid(minutes) / 1000 : 0 });
    const actual = <T>(point: (minutes: number) => T) => (minutes: number) => measured(minutes) ? point(minutes) : null;
    await mountInspector(page, {
        day: {
            date,
            status: "ok",
            priceUnit: "CZK/kWh",
            range: { minDate: "2026-01-01", maxDate: date, canGoPrevious: true, isToday: true },
            series: daySeries({
                corrected: (m) => ({ valueWh: sun(m) }),
                raw: (m) => ({ valueWh: sun(m) * 0.85 }),
                impact: (m) => ({ rawWh: sun(m) * 0.85, correctedWh: sun(m), impactWh: sun(m) * 0.15, factor: 1.15 }),
                houseForecast: (m) => ({ valueWh: house(m) }),
                gridImportForecast: (m) => ({ valueWh: Math.max(0, grid(m)) }),
                gridExportForecast: (m) => ({ valueWh: Math.max(0, -grid(m)) }),
                batteryChargeForecast: (m) => ({ valueWh: Math.max(0, -battery(m)) }),
                batteryDischargeForecast: (m) => ({ valueWh: Math.max(0, battery(m)) }),
                batterySocForecast: (m) => ({ pct: soc(m) }),
                importPrice: (m) => ({ value: m > 1020 && m < 1260 ? 6.2 : 3.4 }),
                exportPrice: () => ({ value: 1.1 }),
                moneyForecast: money,
                houseForecastBreakdown: (m) => ({ unmeasuredWh: -house(m) * 0.6, appliances: [
                    { entityId: "sensor.washer_energy", label: "Washer", wh: -house(m) * 0.4, switchEntityId: "switch.washer",
                        powerEntityId: "sensor.washer_power", deferrable: true, controllableIds: ["washer"] },
                ] }),
                actual: actual((m) => ({ valueWh: sun(m) * 0.9 })),
                houseActual: actual((m) => ({ valueWh: house(m) * 1.1 })),
                gridImportActual: actual((m) => ({ valueWh: Math.max(0, grid(m) * 1.1) })),
                gridExportActual: actual((m) => ({ valueWh: Math.max(0, -grid(m) * 1.1) })),
                batteryChargeActual: actual((m) => ({ valueWh: Math.max(0, -battery(m)) })),
                batteryDischargeActual: actual((m) => ({ valueWh: Math.max(0, battery(m)) })),
                batterySocActual: actual((m) => ({ pct: soc(m) - 3 })),
                moneyActual: actual(money),
                houseActualBreakdown: actual((m) => ({ unmeasuredWh: -house(m) * 0.7, appliances: [
                    { entityId: "sensor.fridge_energy", label: "Fridge", wh: -house(m) * 0.4, switchEntityId: null,
                        powerEntityId: null, deferrable: false, controllableIds: [] },
                ] })),
            }),
            totals: { rawWh: 9000, correctedWh: 10500, actualWh: 5100, houseForecastWh: -4800, houseActualWh: -2300,
                gridImportForecastWh: 900, gridExportForecastWh: 3000, gridImportActualWh: 400, gridExportActualWh: 1300,
                batteryChargeForecastWh: 2400, batteryDischargeForecastWh: 1800, batteryChargeActualWh: 1300, batteryDischargeActualWh: 1000,
                moneyActual: { cost: 3.1, gain: 1.2, net: 1.9 }, moneyForecast: { cost: 7.4, gain: 2.6, net: 4.8 } },
            availability: { hasProfile: true },
        },
        props: { openingWindow: "day", slotMinutesDefault: 60, biasRatioDefault: true },
        ready: "helman-solar-price-strip",
    });
}

test("screenshots of the inspector's day and month views", { tag: "@screens" }, async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 2000 });
    await loadCardBundle(page);
    // A fixed clock, so a capture reads the same whenever it is taken.
    await page.clock.setFixedTime(new Date(SCREEN_NOW));

    await mountDay(page);
    await selectDaySlots(page, 9 * 60, 10 * 60);
    await page.mouse.move(0, 0);
    await expect(page.locator("helman-solar-inspector")).toBeVisible();
    await page.locator("helman-solar-inspector").screenshot({ path: `${process.env.SCREENS}/inspector-day.png` });

    await mountAggregateInspector(page);
    await clickStop(page, STOP_MONTH_VIEW);
    await waitForAggregateChart(page);
    await selectColumn(page, 2);
    await page.mouse.move(0, 0);
    await page.locator("helman-solar-inspector").screenshot({ path: `${process.env.SCREENS}/inspector-month.png` });
});
