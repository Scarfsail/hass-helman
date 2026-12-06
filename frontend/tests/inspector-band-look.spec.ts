import type { SolarInspector } from "./support/elements";
import { test, expect, type Page } from "@playwright/test";
import { CHART_COLORS } from "../cards/helman-solar-inspector/chart-colors";
import { accumulateBands, bandShares, steppedEdgePaths, type StackLayer } from "../cards/helman-solar-inspector/chart-stack";
import { FIXED_TODAY } from "./support/fixed-clock";
import { mountInspector } from "./support/inspector";
import { daySeries } from "./support/payload-builders";
import {
    STOP_MONTH_VIEW,
    clickStop,
    loadCardBundle,
    mountAggregateInspector,
    selectedColumns,
    waitForAggregateChart,
} from "./support/inspector-aggregate-harness";

/**
 * The inspector draws its bands and strips in the node rows' look (#843): a
 * flat fill with no outline, and a lit edge whose brightness follows the band's
 * share of its side of the stack. Forecasts keep their hatch and dash the edge.
 */

const layer = (color: string, values: Record<number, number>): StackLayer =>
    ({ color, values: new Map(Object.entries(values).map(([k, v]) => [Number(k), v])) });

test.describe("band shares", () => {
    test("each band's share is of its own side, and an empty side or a flat band shares nothing", () => {
        const slots = [0, 15, 30];
        const supply = accumulateBands([
            layer("solar", { 0: 950, 15: 0, 30: 500 }),
            layer("grid", { 0: 50, 15: 0, 30: 0 }),
        ], slots, 1);
        const demand = accumulateBands([layer("house", { 0: -400, 15: 0, 30: -100 })], slots, -1);

        const share = (bands: typeof supply) => bandShares(bands, slots).map((m) => [...m.values()]);
        expect(share(supply)).toEqual([[0.95, 0, 1], [0.05, 0, 0]]);
        expect(share(demand)).toEqual([[1, 0, 1]]);
        expect(bandShares([], slots)).toEqual([]);
    });
});

test.describe("stepped edge", () => {
    const geometry = (ys: Record<number, number>, shares: Record<number, number>) => ({
        x0: (slot: number) => slot,
        x1: (slot: number) => slot + 1,
        y: (slot: number) => ys[slot],
        share: (slot: number) => shares[slot],
    });

    const cases: { title: string; runs: number[][]; ys: Record<number, number>; shares: Record<number, number>; paths: { opacity: number; d: string }[] }[] = [
        {
            title: "one level, one subpath, with the riser between two heights",
            runs: [[0, 1]], ys: { 0: 10, 1: 5 }, shares: { 0: 1, 1: 1 },
            paths: [{ opacity: 1, d: "M0.0,10.0 L1.0,10.0 L1.0,5.0 L2.0,5.0" }],
        },
        {
            // A step up into a bright slot is not drawn dim.
            title: "a riser takes the brighter of its two slots",
            runs: [[0, 1]], ys: { 0: 10, 1: 5 }, shares: { 0: 0.05, 1: 1 },
            paths: [
                { opacity: 0.12, d: "M0.0,10.0 L1.0,10.0" },
                { opacity: 1, d: "M1.0,10.0 L1.0,5.0 L2.0,5.0" },
            ],
        },
        {
            title: "two neighbours at one height need no riser",
            runs: [[0, 1]], ys: { 0: 10, 1: 10 }, shares: { 0: 0.5, 1: 0.5 },
            paths: [{ opacity: 0.56, d: "M0.0,10.0 L1.0,10.0 L2.0,10.0" }],
        },
        {
            // Two runs either side of a zero-height gap: one path, two subpaths, no bridge.
            title: "the pen lifts between runs",
            runs: [[0], [2]], ys: { 0: 10, 2: 5 }, shares: { 0: 1, 2: 1 },
            paths: [{ opacity: 1, d: "M0.0,10.0 L1.0,10.0 M2.0,5.0 L3.0,5.0" }],
        },
    ];
    for (const c of cases) {
        test(c.title, () => {
            expect(steppedEdgePaths(c.runs, geometry(c.ys, c.shares))).toEqual(c.paths);
        });
    }
});

/**
 * Today at the fixed clock's noon: solar with a 5 % grid top-up measured, forecast
 * after. The grid is off from 08:00 to 10:00, a zero-height gap in its band.
 */
async function mountDay(page: Page): Promise<void> {
    await loadCardBundle(page);
    const measured = (m: number) => m < 12 * 60;
    await mountInspector(page, {
        day: {
            date: FIXED_TODAY,
            status: "ok",
            priceUnit: "CZK/kWh",
            range: { minDate: FIXED_TODAY, maxDate: FIXED_TODAY, isToday: true },
            series: daySeries({
                corrected: () => ({ valueWh: 500 }),
                impact: () => ({ rawWh: 500, correctedWh: 500, impactWh: 0, factor: 1 }),
                actual: (m) => (measured(m) ? { valueWh: 475 } : null),
                // Consumption-positive, as the payload carries them: a grid import is negative.
                gridActual: (m) => (measured(m) && (m < 480 || m >= 600) ? { valueWh: -25 } : null),
                houseActual: (m) => (measured(m) ? { valueWh: 500 } : null),
                houseForecast: () => ({ valueWh: 500 }),
                batterySocForecast: () => ({ pct: 50 }),
                batterySocActual: (m) => (measured(m) ? { pct: 40 } : null),
                importPrice: () => ({ value: 4 }),
                exportPrice: () => ({ value: 1 }),
                moneyActual: (m) => (measured(m) ? { cost: 0.4, gain: 0.1 } : null),
                moneyForecast: () => ({ cost: 0.4, gain: 0.1 }),
            }),
            availability: { hasProfile: true },
        },
        props: { daylightOnlyDefault: false, slotMinutesDefault: 60 },
        ready: "helman-solar-money-strip",
    });
}

test.describe("the day chart's look", () => {
    test("bands are flat fills with a lit edge weighed by share, and the forecast's edge is dashed", async ({ page }) => {
        await mountDay(page);
        const drawn = await page.evaluate(() => {
            const chart = (document.querySelector("helman-solar-inspector") as SolarInspector).shadowRoot!
                .querySelector("helman-solar-day-chart:not([overlay])")!.shadowRoot!;
            const svg = chart.querySelector(".chart-wrap svg")!;
            return {
                fillStrokes: [...svg.querySelectorAll("path.band-fill")].map((p) => p.getAttribute("stroke")),
                edges: [...svg.querySelectorAll("path.band-edge")].map((p) => ({
                    color: p.getAttribute("stroke"),
                    opacity: p.getAttribute("stroke-opacity"),
                    subpaths: (p.getAttribute("d") ?? "").match(/M/g)?.length ?? 0,
                    dashed: p.getAttribute("stroke-dasharray") !== "",
                    events: p.getAttribute("pointer-events"),
                })),
            };
        });

        expect(drawn.fillStrokes.length).toBeGreaterThan(0);
        expect(drawn.fillStrokes.every((stroke) => stroke === null)).toBe(true);
        expect(drawn.edges.every((edge) => edge.events === "none")).toBe(true);
        const measured = drawn.edges.filter((edge) => !edge.dashed);
        // 95 % of the supply: the top step. 5 %: the quietest one.
        expect(measured).toContainEqual(expect.objectContaining({ color: CHART_COLORS.actual, opacity: "1" }));
        // Its edge never bridges the gap: one subpath either side of it.
        expect(measured).toContainEqual(expect.objectContaining({ color: CHART_COLORS.grid, opacity: "0.12", subpaths: 2 }));
        expect(measured).toContainEqual(expect.objectContaining({ color: CHART_COLORS.house, opacity: "1" }));
        // Outer band's edge painted first, so the inner band's riser lands on
        // top where the two overlap at a step.
        const colors = measured.map((edge) => edge.color);
        expect(colors.lastIndexOf(CHART_COLORS.grid)).toBeLessThan(colors.indexOf(CHART_COLORS.actual));
        // Past the seam the forecast alone supplies the slot, edged dashed at full strength.
        expect(drawn.edges).toContainEqual(expect.objectContaining({ color: CHART_COLORS.corrected, opacity: "1", dashed: true }));
    });

    test("every strip column is a borderless fill with one edge, dashed when forecast", async ({ page }) => {
        await mountDay(page);
        const strips = await page.evaluate(() => {
            const root = (document.querySelector("helman-solar-inspector") as SolarInspector).shadowRoot!;
            const read = (scope: ShadowRoot | null | undefined, selector: string) => {
                const svg = scope!.querySelector(selector)!;
                const columns = [...svg.querySelectorAll("rect")]
                    .filter((rect) => /--helman-(charge|discharge|neutral|grid-|price-negative)/.test(rect.getAttribute("style") ?? ""));
                const edges = [...svg.querySelectorAll("line.strip-edge")];
                return {
                    columns: columns.length,
                    edges: edges.length,
                    bordered: columns.filter((rect) => rect.hasAttribute("stroke-width") || /stroke/.test(rect.getAttribute("style") ?? "")).length,
                    dashed: edges.filter((edge) => edge.getAttribute("stroke-dasharray")).length,
                    solid: edges.filter((edge) => !edge.getAttribute("stroke-dasharray")).length,
                };
            };
            return {
                soc: read(root.querySelector("helman-solar-day-chart:not([overlay])")?.shadowRoot, ".soc-strip-wrap svg"),
                price: read(root.querySelector("helman-solar-price-strip:not([overlay])")?.shadowRoot, "svg"),
                money: read(root.querySelector("helman-solar-money-strip:not([overlay])")?.shadowRoot, "svg"),
            };
        });

        for (const [name, strip] of Object.entries(strips)) {
            expect(strip.columns, name).toBeGreaterThan(0);
            expect(strip.edges, name).toBe(strip.columns);
            expect(strip.bordered, name).toBe(0);
            // Half the day measured, half ahead.
            expect(strip.dashed, name).toBeGreaterThan(0);
            expect(strip.solid, name).toBeGreaterThan(0);
        }
    });
});

test.describe("the aggregate chart's look", () => {
    test.beforeEach(async ({ page }) => {
        await loadCardBundle(page);
        await mountAggregateInspector(page);
        await clickStop(page, STOP_MONTH_VIEW);
        await waitForAggregateChart(page);
    });

    test("energy, SoC and money rows are borderless fills with lit edges", async ({ page }) => {
        const drawn = await page.evaluate(() => {
            const chart = (document.querySelector("helman-solar-inspector") as SolarInspector).shadowRoot!
                .querySelector("helman-solar-aggregate-chart")!.shadowRoot!;
            const count = (selector: string) => chart.querySelectorAll(selector).length;
            return {
                stroked: [...chart.querySelectorAll("path.energy-band, path.soc-band, path.money-band")]
                    .filter((path) => path.hasAttribute("stroke")).length,
                edges: { energy: count("path.energy-edge"), soc: count("path.soc-edge"), money: count("path.money-edge") },
                takingPointer: [...chart.querySelectorAll("path.energy-edge, path.soc-edge, path.money-edge")]
                    .filter((path) => path.getAttribute("pointer-events") !== "none").length,
            };
        });

        expect(drawn.stroked).toBe(0);
        expect(drawn.edges.energy).toBeGreaterThan(0);
        expect(drawn.edges.soc).toBeGreaterThan(0);
        expect(drawn.edges.money).toBeGreaterThan(0);
        expect(drawn.takingPointer).toBe(0);
    });

    test("a click on a painted edge still selects the bucket under it", async ({ page }) => {
        const selected = await selectedColumns(page);
        // A point on an edge, over a bucket that is not selected yet.
        const target = await page.evaluate((already) => {
            const chart = (document.querySelector("helman-solar-inspector") as SolarInspector).shadowRoot!
                .querySelector("helman-solar-aggregate-chart")!.shadowRoot!;
            const columns = [...chart.querySelectorAll(".bucket-column")];
            for (const edge of chart.querySelectorAll<SVGPathElement>("path.energy-edge")) {
                const at = edge.getPointAtLength(edge.getTotalLength() / 2).matrixTransform(edge.getScreenCTM()!);
                const under = columns.find((column) => {
                    const box = column.getBoundingClientRect();
                    return at.x > box.left + 1 && at.x < box.right - 1;
                });
                const bucket = under?.getAttribute("data-bucket");
                if (bucket && !already.includes(bucket)) return { x: at.x, y: at.y, bucket };
            }
            return null;
        }, selected);
        expect(target).not.toBeNull();

        await page.mouse.click(target!.x, target!.y);

        await expect.poll(() => selectedColumns(page)).toEqual([target!.bucket]);
    });
});
