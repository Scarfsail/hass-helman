import type { HelmanSolarAggregateChart } from "../cards/helman-solar-inspector/helman-solar-aggregate-chart";
import type { HelmanSolarDayChart } from "../cards/helman-solar-inspector/helman-solar-day-chart";
import { test, expect, type Page } from "@playwright/test";
import {
    STOP_MONTH_VIEW,
    clickStop,
    columnsWithClass,
    hoverColumn,
    loadCardBundle as loadAggregateBundle,
    mountAggregateInspector as mountAggregateInspector,
    waitForAggregateChart,
} from "./support/inspector-aggregate-harness";
import { loadBundle, nextFrame } from "./support/card-page";
import { mountInspector, pressStop } from "./support/inspector";
import { daySeries, solarBell } from "./support/payload-builders";

/**
 * What a pointer sweep across the inspector is allowed to cost.
 *
 * A mouse reports far more often than the screen repaints, and every report
 * used to rebuild the whole day: the re-bucketed view, the coverage marks, the
 * two stacks, the axis, the SoC columns, the price columns and the money cells
 * were all built inside `render()`, so reading the chart re-derived a day per
 * pixel travelled (#230, findings F1 and F4).
 *
 * ## Why these are hard zeros
 *
 * Like `render-discipline.spec.ts`, this states the rule rather than a budget.
 * None of the models counted here is a function of the pointer -- the pointer
 * moves highlights and a popup, and nothing else -- so the honest expectation
 * for a sweep that stays inside one slot is exactly none of them, forever. A
 * "fewer than N rebuilds" gate would drift with unrelated work and would be
 * repaired by raising N. **If this fails, the fix is in the card.**
 *
 * The sweep deliberately spends one frame per move rather than firing thirty
 * moves into one turn: the card coalesces pointer work to `requestAnimationFrame`,
 * and a burst inside a single frame would collapse into one update and pass
 * this test without proving anything about the caches.
 */

const DAY = "2026-07-18";
const SLOT_MINUTES = 30;

/** Every derivation a pointer report must not reach. */
type Counts = {
    view: number;
    coverage: number;
    stacks: number;
    layout: number;
    socBars: number;
    selectedMinutes: number;
    stripGeometry: number;
    priceColumns: number;
    moneyCells: number;
};

declare global {
    interface Window {
        __hoverCounts: Counts;
    }
}

/**
 * A full day with everything the strips need: a solar curve, measured house
 * and grid up to midday so the chart has both vintages and a seam, both price
 * rails, and money on both sides of that seam.
 */
async function mount(page: Page): Promise<void> {
    await mountInspector(page, {
        day: {
            date: DAY, status: "ok", priceUnit: "CZK/kWh",
            range: { minDate: DAY, maxDate: DAY, isToday: true },
            series: daySeries({
                corrected: (m) => ({ valueWh: solarBell(m) }),
                actual: (m) => m < 720 ? { valueWh: solarBell(m) * 0.9 } : null,
                houseForecast: () => ({ valueWh: 120 }),
                gridForecast: () => ({ valueWh: 60 }),
                batterySocForecast: (m) => ({ pct: 40 + (m % 300) / 10 }),
                importPrice: (m) => ({ value: 4 + (m % 120) / 60 }),
                exportPrice: () => ({ value: 1.5 }),
                moneyActual: (m) => m < 720 ? { cost: 0.4, gain: 0.1 } : null,
                moneyForecast: (m) => m < 720 ? null : { cost: 0.3, gain: 0.2 },
            }),
            availability: { hasProfile: true },
        },
        props: { daylightOnlyDefault: false, slotMinutesDefault: SLOT_MINUTES },
    });
    // The price strip lands a render after the chart -- it echoes its columns
    // back up -- so let the opening sequence finish before anything is counted.
    await nextFrame(page);
}

/**
 * Count the derivations that actually ran. Installed after the mount: what the
 * opening sequence costs is not what this test is about.
 *
 * The day model is pure functions the card memoises (`inspector-day-model.ts`),
 * so a rebuild is visible as a new identity on the property the card hands its
 * day chart or money strip -- each step returns a fresh object whenever it runs, and the very
 * same one whenever it does not. Those fields are compared after every update.
 */
async function installCounters(page: Page): Promise<void> {
    await page.evaluate(() => {
        window.__hoverCounts = {
            view: 0, coverage: 0, stacks: 0, layout: 0,
            socBars: 0, selectedMinutes: 0, stripGeometry: 0, priceColumns: 0, moneyCells: 0,
        };
        const inspector = document.querySelector("helman-solar-inspector") as unknown as
            Element & { shadowRoot: ShadowRoot };
        const watch = (
            tag: string,
            element: Element,
            fields: Partial<Record<keyof Counts, string>>,
        ): void => {
            const proto = customElements.get(tag)!.prototype as unknown as
                Record<string, (...args: unknown[]) => unknown>;
            const original = proto.updated;
            const snapshot = (el: Record<string, unknown>) => {
                const values: Record<string, unknown> = {};
                for (const [key, field] of Object.entries(fields)) {
                    if (!(field in el)) throw new Error(`${tag} has no ${field} to watch`);
                    values[key] = el[field];
                }
                return values;
            };
            const seen = new WeakMap<object, Record<string, unknown>>();
            seen.set(element, snapshot(element as unknown as Record<string, unknown>));
            proto.updated = function counted(this: Record<string, unknown>, ...args: unknown[]) {
                const last = seen.get(this);
                const now = snapshot(this);
                for (const key of Object.keys(now)) {
                    if (last && last[key] !== now[key]) window.__hoverCounts[key as keyof Counts] += 1;
                }
                seen.set(this, now);
                return original.apply(this, args);
            };
        };
        // What the card hands its day chart and its money strip.
        watch("helman-solar-day-chart", inspector.shadowRoot.querySelector("helman-solar-day-chart:not([overlay])")!, {
            view: "view",
            coverage: "coverage",
            stacks: "stacks",
            layout: "layout",
            socBars: "socBars",
        });
        watch("helman-solar-price-strip", inspector.shadowRoot.querySelector("helman-solar-price-strip")!, {
            priceColumns: "importColumns",
        });
        watch("helman-solar-money-strip", inspector.shadowRoot.querySelector("helman-solar-money-strip")!, {
            selectedMinutes: "selectedMinutes",
            stripGeometry: "geometry",
            moneyCells: "cells",
        });
    });
}

type Sweep = { counts: Counts; positions: string[]; titles: string[] };

/**
 * Sweep `moves` pointer reports across the main chart, from `fromMinutes` to
 * `toMinutes` of the drawn day, one report per frame.
 */
async function sweep(
    page: Page,
    fromMinutes: number,
    toMinutes: number,
    moves: number,
): Promise<Sweep> {
    return page.evaluate(async ({ from, to, steps }) => {
        const el = document.querySelector("helman-solar-inspector") as unknown as
            Record<string, any>;
        const root = el.shadowRoot as ShadowRoot;
        const svg = root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".chart-wrap svg") as SVGSVGElement;
        const rect = svg.getBoundingClientRect();
        const layout = (el.shadowRoot.querySelector("helman-solar-day-chart:not([overlay])") as HelmanSolarDayChart).layout!;
        const span = layout.dayEndMinutes - layout.dayStartMinutes;
        const clientXFor = (minutes: number): number => {
            const svgX = layout.margin.left
                + ((minutes - layout.dayStartMinutes) / span) * layout.plotWidth;
            return rect.left + (svgX / layout.width) * rect.width;
        };
        const popup = () => root.querySelector(".hover-tooltip") as HTMLElement | null;
        const positions: string[] = [];
        const titles: string[] = [];
        for (let i = 0; i < steps; i += 1) {
            const minutes = from + ((to - from) * i) / Math.max(1, steps - 1);
            svg.dispatchEvent(new MouseEvent("mousemove", {
                bubbles: true,
                clientX: clientXFor(minutes),
                clientY: rect.top + rect.height / 2,
            }));
            // One frame per report, then one turn for Lit to flush: a burst
            // inside a single frame would be coalesced and prove nothing.
            await new Promise((frame) => requestAnimationFrame(() => frame(null)));
            await new Promise((done) => setTimeout(done, 0));
            positions.push(`${popup()?.style.left ?? ""}|${popup()?.style.top ?? ""}`);
            titles.push(popup()?.querySelector(".hover-tooltip-title")?.textContent?.trim() ?? "");
        }
        return { counts: window.__hoverCounts, positions, titles };
    }, { from: fromMinutes, to: toMinutes, steps: moves });
}

const NO_REBUILDS: Counts = {
    view: 0, coverage: 0, stacks: 0, layout: 0,
    socBars: 0, selectedMinutes: 0, stripGeometry: 0, priceColumns: 0, moneyCells: 0,
};

test.describe("what a hover over the inspector costs", () => {
    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1100, height: 900 });
        await loadBundle(page, "helman-solar-inspector");
        await mount(page);
        await installCounters(page);
    });

    test("thirty moves inside one slot rebuild nothing, and the popup still follows", async ({ page }) => {
        // Well inside a single 30-minute slot, so not one report crosses a
        // boundary: 10:02 to 10:28.
        const result = await sweep(page, 602, 628, 30);

        expect(result.counts).toEqual(NO_REBUILDS);

        // The popup did appear, says one thing throughout, and moved with the
        // pointer -- otherwise "nothing was rebuilt" would be the report of a
        // hover that did nothing at all.
        expect(new Set(result.titles).size, "one slot, one popup title").toBe(1);
        expect(result.titles[0]).not.toBe("");
        expect(new Set(result.positions).size, "the popup tracked the pointer")
            .toBeGreaterThan(5);
    });

    test("crossing into the next slot re-reads the popup and still nothing else", async ({ page }) => {
        const result = await sweep(page, 602, 692, 30);

        // A slot boundary changes what the popup says and which column is lit.
        // Neither is a fact about the day's shape, so the day's models stay put.
        expect(result.counts).toEqual(NO_REBUILDS);
        expect(new Set(result.titles.filter((title) => title !== "")).size)
            .toBeGreaterThan(1);
    });

    test("a change of slot width does rebuild them", async ({ page }) => {
        // The guard above is only meaningful if these counters can move at all.
        await pressStop(page, "60");
        await nextFrame(page);

        const counts = await page.evaluate(() => window.__hoverCounts);
        expect(counts.view).toBeGreaterThan(0);
        expect(counts.stacks).toBeGreaterThan(0);
        expect(counts.layout).toBeGreaterThan(0);
        expect(counts.socBars).toBeGreaterThan(0);
        expect(counts.coverage).toBeGreaterThan(0);
        expect(counts.priceColumns).toBeGreaterThan(0);
        expect(counts.moneyCells).toBeGreaterThan(0);
    });
});

/**
 * The same rule one view up. At a month's width a column is a whole day, and
 * the chart is handed the hovered bucket by the card rather than deciding it
 * itself -- so a hover changes which column is lit and nothing else. The six
 * meters are stacked once per span.
 */
test.describe("what a hover over the aggregate chart costs", () => {
    test.beforeEach(async ({ page }) => {
        await loadAggregateBundle(page);
        await mountAggregateInspector(page);
        await clickStop(page, STOP_MONTH_VIEW);
        await waitForAggregateChart(page);
        // A restack hands the chart a new stack object.
        await page.evaluate(() => {
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-aggregate-chart") as HelmanSolarAggregateChart;
            (window as unknown as { __stackBefore: unknown }).__stackBefore = chart.stack;
        });
    });

    test("hovering column after column re-stacks nothing", async ({ page }) => {
        for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
            await hoverColumn(page, index);
        }

        expect(await page.evaluate(() => {
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-aggregate-chart") as HelmanSolarAggregateChart;
            return chart.stack !== null && chart.stack === (window as unknown as { __stackBefore: unknown }).__stackBefore;
        })).toBe(true);
        // And the hover did land -- a column reads as hovered.
        expect(await columnsWithClass(page, "hovered")).toHaveLength(1);
    });
});
