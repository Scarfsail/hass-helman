import type { SolarInspector } from "./support/elements";
import type { HelmanSolarDayChart } from "../cards/helman-solar-inspector/helman-solar-day-chart";
import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountInspector, selectSlots } from "./support/inspector";
import { daySeries, solarBell } from "./support/payload-builders";

/**
 * The SoC strip at 30- and 60-minute widths.
 *
 * The forecast reports the level its slot *ends* at, so collapsing it onto a
 * wider grid has to keep each bucket's last reading rather than the one at its
 * start. Keeping the start reading dragged the whole trajectory a native slot
 * late, which painted columns as charging for up to a bucket's width after the
 * charging had stopped -- a strip that disagreed with the power chart above it
 * at 30 and 60 minutes while matching it exactly at 15.
 */

const DAY = "2026-07-18";

/** The battery charges from 10:00 to 12:00 and holds for the rest of the day. */
const CHARGE_FROM = 600;
const CHARGE_UNTIL = 720;

async function mount(page: Page, slotMinutes: number): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");
    const charging = (m: number) => m >= CHARGE_FROM && m < CHARGE_UNTIL;
    await mountInspector(page, {
        day: {
            date: DAY, status: "ok",
            range: { minDate: DAY, maxDate: DAY, isFuture: true },
            series: daySeries({
                corrected: (m) => ({ valueWh: solarBell(m) }),
                // A slot only counts as selectable once the impact series names it.
                impact: () => ({ rawWh: 0, correctedWh: 0, impactWh: 0, factor: 1 }),
                // 5 points of SoC per charging quarter hour from 40; the point
                // stamped with the slot carries the level that slot *ends* at.
                batterySocForecast: (m) => ({ pct: 40 + 5 * Math.min(Math.max(0, (m - CHARGE_FROM) / 15 + 1), (CHARGE_UNTIL - CHARGE_FROM) / 15) }),
                batteryForecast: (m) => ({ valueWh: charging(m) ? 500 : 0 }),
            }),
            availability: { hasProfile: true },
        },
        props: { daylightOnlyDefault: false, slotMinutesDefault: slotMinutes },
        ready: "helman-solar-day-chart .soc-strip-wrap svg",
    });
}

/** Every SoC column drawn as charging, as the minute-of-day it starts at. */
async function chargingColumnMinutes(page: Page): Promise<number[]> {
    return page.evaluate(() => {
        const el = document.querySelector("helman-solar-inspector") as SolarInspector;
        const layout = (el.shadowRoot!.querySelector("helman-solar-day-chart:not([overlay])") as HelmanSolarDayChart).layout!;
        const span = layout.dayEndMinutes - layout.dayStartMinutes;
        const minutesForX = (x: number) =>
            layout.dayStartMinutes + ((x - 0.5 - layout.margin.left) / layout.plotWidth) * span;
        const svg = el.shadowRoot!.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg") as SVGSVGElement;
        return [...svg.querySelectorAll("rect")]
            .filter((rect) => (rect.getAttribute("style") ?? "").includes("--helman-charge"))
            .map((rect) => Math.round(minutesForX(Number(rect.getAttribute("x")))))
            .sort((a, b) => a - b);
    });
}

test.describe("solar inspector SoC strip grouping", () => {
    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1100, height: 900 });
    });

    for (const slotMinutes of [15, 30, 60]) {
        test(`at ${slotMinutes} minutes only the charging slots read as charging`, async ({ page }) => {
            await mount(page, slotMinutes);
            const expected: number[] = [];
            for (let m = CHARGE_FROM; m < CHARGE_UNTIL; m += slotMinutes) expected.push(m);
            expect(await chargingColumnMinutes(page)).toEqual(expected);
        });
    }

    test("a 60-minute column is labelled with the level its hour ends at", async ({ page }) => {
        await mount(page, 60);
        const labels = await page.evaluate(() => {
            const el = document.querySelector("helman-solar-inspector") as SolarInspector;
            const svg = el.shadowRoot!.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg") as SVGSVGElement;
            // A column's own label is the centred one; the strip's percentage
            // axis is drawn with the same element on the left margin.
            return [...svg.querySelectorAll('text[text-anchor="middle"]')]
                .map((text) => ({ x: Number(text.getAttribute("x")), label: text.textContent ?? "" }))
                .sort((a, b) => a.x - b.x);
        });
        // 40% held until 10:00, then 5% per quarter hour: 60% by 11:00, 80% by
        // 12:00, and held there after -- so the strip reads 40, 60, 80, each
        // written on the hour that reaches it. The flat runs between them carry
        // no label: a level repeated is a level the previous column already gave.
        expect(labels.map((entry) => entry.label)).toEqual(["40%", "60%", "80%"]);
    });

    /**
     * The panel states a level, not a sum, so a selection reports the one it
     * ends on -- the same level the last column drawn under it shows. It used to
     * report the selection's opening reading, which for a multi-slot selection
     * is a level from somewhere in its middle.
     */
    test("a multi-slot selection reports the level it ends at", async ({ page }) => {
        await mount(page, 15);
        const socMetric = async (slots: string[]) => {
            await selectSlots(page, slots);
            return page.evaluate(() => {
                const el = document.querySelector("helman-solar-inspector") as SolarInspector;
                return el.updateComplete.then(() => {
                    const cards = [...el.shadowRoot!.querySelectorAll(".metric-card")];
                    const soc = cards.find((card: Element) => /SoC/.test(card.textContent ?? ""));
                    return (soc?.querySelector(".metric-value")?.textContent ?? "").trim();
                });
            });
        };

        // 10:00–11:00 charges 40% to 60%, four quarter hours at 5% each.
        expect(await socMetric(["10:00"])).toBe("45.0 %");
        expect(await socMetric(["10:00", "10:15", "10:30", "10:45"])).toBe("60.0 %");
    });
});
