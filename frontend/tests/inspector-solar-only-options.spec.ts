import { test, expect, type Page } from "@playwright/test";
import { installFakeHass, mockRequests, type FakeHassOptions, type MockHass } from "./support/mock-hass";
import {
    HOUSE_INSPECTOR_EMBED_CONFIG,
    SOLAR_INSPECTOR_EMBED_CONFIG,
} from "../config-editor/solar-inspector-embed";
import { loadBundle } from "./support/card-page";
import { dayAt } from "./support/pan-inspector";
import { daySeries, houseModesPayload, scheduleSlots, type InspectorDayOverrides } from "./support/payload-builders";
import { FIXED_TODAY } from "./support/fixed-clock";
import { dayChart, hoverDayChart, pickSlot, pressStop, windowControl, type PopupRow } from "./support/inspector";
import type { HelmanSolarDayPills } from "../cards/helman-solar-inspector/helman-solar-day-pills";

/**
 * The solar-only options on `helman-solar-inspector-card`:
 * `hide_schedule_strip`, `hide_price_strip`, `hide_money_strip` and
 * `chart_series`.
 *
 * Unlike `show_bias_ratio`, which only seeds an opening state the legend can
 * move away from, these are hard hides: the row is not rendered, the series is
 * not drawn, and the tile that would toggle it is gone rather than dimmed. A
 * card configured down to the three solar series has to read as a solar chart,
 * not as the dashboard card with four rows switched off.
 *
 * The house consumption Diagnostics embed rides the same options plus two of
 * its own, `hide_aggregate_views` and `house_focus`; its config is covered at
 * the end of this file, for the same reason the solar one is covered here.
 *
 * Two options that only seed or soften what the card draws close the file:
 * `show_bias_ratio` and `dim_incomplete_slots`.
 */

/**
 * The config the Training tab's solar Diagnostics mounts the card with.
 *
 * The embed's own object, not a copy of it: what these options do to the card is
 * covered here, and an embed that drifted away from the fixture would take its
 * coverage with it.
 */
const SOLAR_ONLY = SOLAR_INSPECTOR_EMBED_CONFIG;

/** The config the Training tab's house consumption Diagnostics mounts the card with. */
const HOUSE_ONLY = HOUSE_INSPECTOR_EMBED_CONFIG;

const SOLAR_COLOR = "#facc15";
const RAW_COLOR = "#64748b";
const GRID_COLOR = "#38bdf8";
const BATT_COLOR = "#22c55e";

/**
 * Mount the wrapper card against the fake backend with the given config, serving `fake`'s day and forecast,
 * and wait until the inspector draws `ready`: its metrics, or a note for a day it cannot draw.
 */
async function mountCard(page: Page, config: Record<string, unknown>, fake: Omit<FakeHassOptions, "pillDays"> = {}, ready = ".metrics-section"): Promise<void> {
    await page.goto("about:blank");
    await loadBundle(page, "helman-solar-inspector-card");
    await installFakeHass(page, { pillDays: 4, ...fake });

    await page.evaluate((cfg) => {
        (window as unknown as { __inspectorRoot: () => ShadowRoot | null | undefined })
            .__inspectorRoot = () =>
                document.querySelector("helman-solar-inspector-card")
                    ?.shadowRoot?.querySelector("helman-solar-inspector")?.shadowRoot;

        const card = document.createElement("helman-solar-inspector-card") as HTMLElement &
            { setConfig: (config: unknown) => void; hass: unknown };
        card.setConfig({ type: "custom:helman-solar-inspector-card", ...cfg });
        card.hass = (window as unknown as { __fakeHass: unknown }).__fakeHass;
        document.body.appendChild(card);
    }, config);

    await page.waitForFunction(() => (window as unknown as {
        __pendingInspector: () => number;
    }).__pendingInspector() === 1);
    await page.evaluate(() => (window as unknown as {
        __releaseInspector: () => void;
    }).__releaseInspector());
    await page.waitForFunction((selector) => !!(window as unknown as {
        __inspectorRoot: () => ShadowRoot | null | undefined;
    }).__inspectorRoot()?.querySelector(selector), ready);
}

const HOURS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);
const hourlyWh = (valueWh: number) => HOURS.map((slot) => ({ slot, valueWh }));
const hourlyPct = (pct: number) => HOURS.map((slot) => ({ slot, pct }));

/**
 * Give the day every series the four rows and the stacks read from.
 *
 * The fake backend serves solar alone, so without this a default card would
 * have no SoC row and no house, grid or battery columns to compare against --
 * and "absent" would prove nothing.
 */
const EVERY_SERIES = {
    series: {
        corrected: hourlyWh(500),
        raw: hourlyWh(400),
        profiled: hourlyWh(480),
        snowAware: hourlyWh(480),
        actual: hourlyWh(450),
        // Consumption-positive, as the backend sends it; the card flips it.
        houseForecast: hourlyWh(300),
        houseActual: hourlyWh(320),
        gridForecast: hourlyWh(-100),
        gridActual: hourlyWh(-120),
        batteryForecast: hourlyWh(-80),
        batteryActual: hourlyWh(-90),
        batterySocForecast: hourlyPct(50),
        batterySocActual: hourlyPct(55),
    },
    totals: {
        rawWh: 9600,
        houseForecastWh: 7200,
        houseActualWh: 7680,
        gridForecastWh: -2400,
        gridActualWh: -2880,
        batteryForecastWh: -1920,
        batteryActualWh: -2160,
        moneyActual: { cost: 12.5, gain: 1.25, net: 11.25 },
    },
} satisfies InspectorDayOverrides;

/** {@link EVERY_SERIES} with `series` over its own. */
function everySeries(series: InspectorDayOverrides["series"], rest: Omit<InspectorDayOverrides, "series"> = {}): InspectorDayOverrides {
    return { ...EVERY_SERIES, ...rest, series: { ...EVERY_SERIES.series, ...series } };
}

/** Which of the four rows below the chart are currently in the DOM. */
function rowsPresent(page: Page): Promise<Record<string, boolean>> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const has = (selector: string) => !!root?.querySelector(selector);
        return {
            soc: !!root?.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg"),
            price: has("helman-solar-price-strip"),
            money: has("helman-solar-money-strip"),
            schedule: has("helman-solar-schedule-band-strip"),
            // The day editor the band opens: its only consumer and its only
            // entry point is that band, and it does backend work of its own.
            editorHost: has("scheduling-day-editor-host"),
        };
    });
}

/** Every metric tile label currently drawn, across totals and slot detail. */
function metricLabels(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return [...(root?.querySelectorAll(".metric-label") ?? [])]
            .map((node) => node.textContent?.trim() ?? "");
    });
}

/** Tiles a reader could mistake for a series switched off rather than absent. */
function dimmedTileLabels(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return [...(root?.querySelectorAll(".metric-card.hidden-series") ?? [])]
            .map((node) => node.querySelector(".metric-label")?.textContent?.trim() ?? "");
    });
}

/** Every colour the main chart paints with, as fill or stroke. */
function chartColors(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const svg = root?.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".main-chart-wrap svg");
        const colors = new Set<string>();
        for (const node of svg?.querySelectorAll("*") ?? []) {
            // A hatch pattern is defined for the whole palette whether its
            // series is drawn or not, so only drawn marks count.
            if (node.closest("defs")) continue;
            for (const name of ["fill", "stroke"]) {
                const value = node.getAttribute(name);
                if (value) colors.add(value.toLowerCase());
            }
        }
        return [...colors];
    });
}

/**
 * The series the chart draws, as its hover popup quotes them at noon: a row per
 * pair and a filled column per half. The SoC pair has no popup row; the SoC
 * strip in {@link rowsPresent} speaks for it.
 */
async function quotedSeries(page: Page): Promise<string[]> {
    const pairs: Record<string, [actual: string, forecast: string]> = {
        "Solar production": ["actual", "corrected"],
        House: ["houseActual", "houseForecast"],
        Grid: ["gridActual", "gridForecast"],
        Battery: ["batteryActual", "batteryForecast"],
    };
    return (await tooltipRows(page, "12:00")).flatMap((row) => [
        ...(row.actual ? [pairs[row.label][0]] : []),
        ...(row.forecast ? [pairs[row.label][1]] : []),
    ]);
}

test("a default card keeps every row and every series", async ({ page }) => {
    await mountCard(page, {}, { day: EVERY_SERIES });

    expect(await rowsPresent(page)).toEqual({
        soc: true,
        price: true,
        money: true,
        schedule: true,
        editorHost: true,
    });
    const labels = await metricLabels(page);
    expect(labels).toContain("House");
    expect(labels).toContain("Energy");
    expect(labels).toContain("Battery");
    expect(labels).toContain("Import cost");
    expect(await quotedSeries(page)).toContain("houseForecast");

    // The colours the solar-only test claims are gone are here to begin with.
    const colors = await chartColors(page);
    expect(colors).toContain(GRID_COLOR);
    expect(colors).toContain(BATT_COLOR);
});

test("the solar-only config drops the four rows below the chart", async ({ page }) => {
    await mountCard(page, SOLAR_ONLY, { day: EVERY_SERIES });

    expect(await rowsPresent(page)).toEqual({
        soc: false,
        price: false,
        money: false,
        schedule: false,
        editorHost: false,
    });
});

test("the solar-only config leaves no tile for a series it dropped", async ({ page }) => {
    await mountCard(page, SOLAR_ONLY, { day: EVERY_SERIES });

    const labels = await metricLabels(page);
    // Gone, not dimmed: a tile that cannot be un-dimmed reads as toggled off.
    expect(labels).not.toContain("House");
    expect(labels).not.toContain("Energy");
    expect(labels).not.toContain("Battery");
    expect(labels).not.toContain("Battery SoC");
    // The money tiles go with the money rails.
    expect(labels).not.toContain("Import cost");
    expect(labels).not.toContain("Export gain");
    expect(labels).not.toContain("Net cost");
    expect(await dimmedTileLabels(page)).toEqual([]);

    // What the diagnostic is for is still there.
    expect(labels).toContain("Production");
    // The corrections lead the Solar group as ledger rows (their own shadow root, so not among the labels), marked incomplete as the solar forecast is where the seeded day has gaps.
    const raw = await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return root?.querySelector("[data-corrections]")?.shadowRoot?.querySelector("[data-layer=raw] .metric-label")?.textContent?.trim() ?? "";
    });
    expect(raw.replace(/\*$/, "")).toBe("Raw forecast");
});

test("the solar-only config draws the three solar series and nothing else", async ({ page }) => {
    await mountCard(page, SOLAR_ONLY, { day: EVERY_SERIES });

    expect(await quotedSeries(page)).toEqual(["actual", "corrected"]);
    expect((await rowsPresent(page)).soc).toBe(false);

    // The embed opens with the corrections shown, so the raw line is drawn too.
    const colors = await chartColors(page);
    expect(colors).toContain(SOLAR_COLOR);
    expect(colors).toContain(RAW_COLOR);
    expect(colors).not.toContain(GRID_COLOR);
    expect(colors).not.toContain(BATT_COLOR);
});

test("narrowing chart_series on a mounted card repaints the chart", async ({ page }) => {
    await mountCard(page, {}, { day: EVERY_SERIES });
    expect(await chartColors(page)).toContain(GRID_COLOR);
    expect((await rowsPresent(page)).soc).toBe(true);

    // `chart_series` alone, and deliberately not through `SOLAR_ONLY`: flipping
    // `show_bias_ratio` switches the correction lines, which would invalidate
    // the day model by itself and hide the bug this pins. The
    // Lovelace editor reconfigures a live card on every keystroke, so the model
    // has to follow the allowlist too -- not just the payload, the slot width
    // and the legend.
    await page.evaluate(async () => {
        const card = document.querySelector("helman-solar-inspector-card") as HTMLElement & {
            setConfig: (config: unknown) => void;
            updateComplete: Promise<unknown>;
        };
        card.setConfig({
            type: "custom:helman-solar-inspector-card",
            chart_series: ["actual", "corrected", "raw"],
        });
        await card.updateComplete;
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        await (root?.host as HTMLElement & { updateComplete: Promise<unknown> } | undefined)?.updateComplete;
    });

    const colors = await chartColors(page);
    expect(colors).toContain(SOLAR_COLOR);
    expect(colors).not.toContain(GRID_COLOR);
    expect(colors).not.toContain(BATT_COLOR);
    // The SoC row empties through the same model, so it goes with them.
    expect((await rowsPresent(page)).soc).toBe(false);
    expect(await metricLabels(page)).not.toContain("Energy");
});

test("phone_day_width reaches the ribbon of a mounted card with no other update", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await mountCard(page, {});
    const dayWidth = () => page.locator("helman-solar-day-ribbon .day").first().evaluate((day) => day.getBoundingClientRect().width);
    await expect.poll(dayWidth).toBe(72);
    for (const [phone_day_width, width] of [[100, 100], [20, 48], [undefined, 72]]) {
        await page.evaluate((config) => {
            (document.querySelector("helman-solar-inspector-card") as HTMLElement & { setConfig: (config: unknown) => void }).setConfig(config);
        }, { type: "custom:helman-solar-inspector-card", ...(phone_day_width === undefined ? {} : { phone_day_width }) });
        await expect.poll(dayWidth).toBe(width);
    }
});

test("an empty chart_series reads as unset rather than as an empty chart", async ({ page }) => {
    // The multi-select emits `[]` when the last option is unchecked, and a card
    // with axes and no series at all would not say why.
    await mountCard(page, { chart_series: [] }, { day: EVERY_SERIES });

    expect(await quotedSeries(page)).toContain("gridForecast");
    expect(await chartColors(page)).toContain(SOLAR_COLOR);
    expect(await metricLabels(page)).toContain("Energy");
});

/** Select a slot, so the detail panel above the daily totals is drawn. */
async function selectSlot(page: Page, slot: string): Promise<void> {
    const [hours, minutes] = slot.split(":").map(Number);
    await pickSlot(page, hours * 60 + minutes);
}

/** Reconfigure a mounted card the way the Lovelace editor does. */
async function reconfigure(page: Page, config: Record<string, unknown>): Promise<void> {
    await page.evaluate(async (cfg) => {
        const card = document.querySelector("helman-solar-inspector-card") as HTMLElement & {
            setConfig: (config: unknown) => void;
            requestUpdate: () => void;
            updateComplete: Promise<unknown>;
        };
        card.setConfig({ type: "custom:helman-solar-inspector-card", ...cfg });
        card.requestUpdate();
        await card.updateComplete;
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        await (root?.host as HTMLElement & { updateComplete: Promise<unknown> } | undefined)?.updateComplete;
    }, config);
}

test("the slot detail's price tiles follow the price strip, hidden and shown again", async ({ page }) => {
    // The fake backend serves no price rails, so the day gets two here. The
    // tiles read the day view's columns, the same ones the strip draws.
    const rail = (value: number) => HOURS.map((slot) => ({ slot, value }));
    await mountCard(page, {}, { day: everySeries({ importPrice: rail(6), exportPrice: rail(2) }, { priceUnit: "CZK/kWh" }) });
    await selectSlot(page, "12:00");
    const priceTiles = async () => (await metricLabels(page))
        .filter((label) => label === "Import price" || label === "Export price");
    expect((await rowsPresent(page)).price).toBe(true);
    expect(await priceTiles()).toEqual(["Import price", "Export price"]);

    await reconfigure(page, { hide_price_strip: true });
    expect((await rowsPresent(page)).price).toBe(false);
    expect(await priceTiles()).toEqual([]);

    // And back: nothing about hiding the strip took the columns with it.
    await reconfigure(page, {});
    expect((await rowsPresent(page)).price).toBe(true);
    expect(await priceTiles()).toEqual(["Import price", "Export price"]);
});

test("an actual-only pair places no chip for the forecast it dropped", async ({ page }) => {
    // A slot the day has no house actual for: both halves of the pair are then
    // absent, and the placeholder must still not speak for the dropped forecast.
    await mountCard(page, { chart_series: ["actual", "houseActual"] }, { day: everySeries({ houseActual: [] }) });
    await selectSlot(page, "12:00");

    const chips = await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const card = [...(root?.querySelectorAll(".metric-card") ?? [])].find(
            (node) => (node.querySelector(".metric-label")?.textContent ?? "").trim() === "House",
        );
        return [...(card?.querySelectorAll(".metric-chip") ?? [])].map((node) => ({
            title: node.getAttribute("title") ?? "",
            // The hatched fill is the forecast's, the flat wash the actual's.
            hatched: (node.getAttribute("style") ?? "").includes("repeating-linear-gradient"),
        }));
    });

    expect(chips).toHaveLength(1);
    expect(chips[0].hatched).toBe(false);
});

/** Every series, plus a house breakdown with one schedulable consumer in every native slot. */
const HOUSE_BREAKDOWN = everySeries({
    houseActualBreakdown: daySeries({
        houseActualBreakdown: () => ({
            unmeasuredWh: 40,
            appliances: [{
                entityId: "sensor.boiler_power",
                label: "Boiler",
                wh: 60,
                switchEntityId: "switch.boiler",
                powerEntityId: "sensor.boiler_power",
                deferrable: true,
                controllableIds: ["boiler"],
            }],
        }),
    }).houseActualBreakdown,
});

test("a hidden schedule strip keeps the editor the house badges open", async ({ page }) => {
    // The breakdown draws device boxes through the tree-item list, and
    // those carry schedule badges that open the day editor. They follow the
    // house series, not the strip -- so hiding the strip alone must not leave a
    // visible badge with nothing behind it.
    await mountCard(page, { hide_schedule_strip: true }, { day: HOUSE_BREAKDOWN });
    await selectSlot(page, "12:00");

    // The badge is three shadow roots down, inside the device box the breakdown
    // draws, so the demonstration is a deep walk rather than a flat query.
    const badges = await page.evaluate(() => {
        const found: string[] = [];
        const walk = (node: ParentNode) => {
            for (const child of node.querySelectorAll("*")) {
                if (child.tagName.toLowerCase() === "helman-schedule-badge") {
                    found.push(child.tagName.toLowerCase());
                }
                const shadow = (child as HTMLElement).shadowRoot;
                if (shadow) walk(shadow);
            }
        };
        walk(document.querySelector("helman-solar-inspector-card")!.shadowRoot!);
        return found;
    });
    expect(badges.length).toBeGreaterThan(0);

    const rows = await rowsPresent(page);
    expect(rows.schedule).toBe(false);
    expect(rows.editorHost).toBe(true);
});

test("dropping the house series too takes the editor host with them", async ({ page }) => {
    await mountCard(page, SOLAR_ONLY, { day: HOUSE_BREAKDOWN });
    await selectSlot(page, "12:00");

    const rows = await rowsPresent(page);
    expect(rows.schedule).toBe(false);
    // Nothing left that can reach the editor, so it is not mounted at all.
    expect(rows.editorHost).toBe(false);
});

/** The hover popup's rows for one slot, as label plus which columns it quotes. */
async function tooltipRows(page: Page, slot: string): Promise<PopupRow[]> {
    const [hours, minutes] = slot.split(":").map(Number);
    // A minute in, off the edge the slot shares with the empty one before it.
    return hoverDayChart(page, hours * 60 + minutes + 1);
}

test("the hover popup quotes only the series the config allows", async ({ page }) => {
    await mountCard(page, {}, { day: EVERY_SERIES });
    // Present by default, so their absence below is the allowlist's doing.
    expect((await tooltipRows(page, "12:00")).map((row) => row.label))
        .toEqual(expect.arrayContaining(["Solar production", "House", "Grid", "Battery"]));

    await reconfigure(page, SOLAR_ONLY);

    const labels = (await tooltipRows(page, "12:00")).map((row) => row.label);
    expect(labels).toContain("Solar production");
    expect(labels).not.toContain("House");
    expect(labels).not.toContain("Grid");
    expect(labels).not.toContain("Battery");
});

test("an actual-only pair quotes no forecast column in the popup", async ({ page }) => {
    await mountCard(page, { chart_series: ["actual", "gridActual"] }, { day: EVERY_SERIES });

    const grid = (await tooltipRows(page, "12:00")).find((row) => row.label === "Grid");
    expect(grid).toBeDefined();
    expect(grid!.actual).toBe(true);
    // The forecast half was left out, so the row keeps the column it can speak for.
    expect(grid!.forecast).toBe(false);
});

test("an aggregate view keeps the editor its own badges open", async ({ page }) => {
    // `chart_series` governs the day chart alone, so the month view still draws
    // its house breakdown -- and the schedule badges on it.
    await mountCard(page, SOLAR_ONLY, { day: EVERY_SERIES });
    expect((await rowsPresent(page)).editorHost).toBe(false);

    await pressStop(page, "month");

    await expect.poll(async () => (await rowsPresent(page)).editorHost).toBe(true);
});

/** The minutes of the day the chart is drawn over. */
function chartWindow(page: Page): Promise<number[]> {
    return dayChart(page).evaluate((chart) => [chart.layout!.dayStartMinutes, chart.layout!.dayEndMinutes]);
}

const SUNNY = HOURS.map((slot, hour) => ({ slot, valueWh: hour >= 9 && hour < 15 ? 400 : 0 }));

test("the correction lines give sun hours to fit only while they are drawn", async ({ page }) => {
    // A `chart_series` from before the `raw` key went still loads: the entry is
    // ignored, so this card draws no solar series and has no sun hours to fit --
    // they would hide the hours its house series lives in.
    const config = { chart_series: ["raw", "houseActual"], opening_window: "sun" };
    await mountCard(page, config, { day: everySeries({ raw: SUNNY, profiled: SUNNY, snowAware: SUNNY }) });
    expect(await chartWindow(page)).toEqual([0, 1440]);

    // With the correction lines drawn, theirs are.
    await reconfigure(page, { ...config, show_bias_ratio: true });
    await expect.poll(() => chartWindow(page)).toEqual([540, 900]);
});

for (const [name, config, opening] of [
    ["solar embed opens on today's sun hours", SOLAR_ONLY, [540, 900]],
    ["house embed opens on the whole of today", HOUSE_ONLY, [0, 1440]],
] as const) {
    test(`the ${name} and does not follow now`, async ({ page }) => {
        await mountCard(page, config, { day: everySeries({ raw: SUNNY, profiled: SUNNY, snowAware: SUNNY, corrected: SUNNY, actual: SUNNY }) });
        expect(await chartWindow(page)).toEqual(opening);
        expect(await windowControl(page).evaluate((control) => control.following)).toBe(false);

        // Nor does a trip to another day and back make it follow.
        await redateDay(page, -1);
        await redateDay(page, 0);
        expect(await chartWindow(page)).toEqual(opening);
        expect(await windowControl(page).evaluate((control) => control.following)).toBe(false);
    });
}

/** Whether the picker offers the month and the year. */
async function offersSpans(page: Page): Promise<boolean> {
    const control = windowControl(page).locator;
    await control.locator(".trigger").click();
    await expect(control.locator(".picker")).toBeVisible();
    return await control.locator('[data-action="month"], [data-action="year"]').count() === 2;
}

/** Open the day `offset` days from today through the calendar, and let its read return. */
async function redateDay(page: Page, offset: number): Promise<void> {
    const date = dayAt(offset);
    const pill = page.locator(`helman-solar-day-pills .pill[data-day="${date}"]`);
    if (await pill.count() === 0) await page.locator("helman-solar-inspector .nav-more").click();
    await pill.click();
    // Every read the move started returns, and the chart then draws the day.
    await expect.poll(async () => {
        await page.evaluate(() => { while (window.__pendingInspector() > 0) window.__releaseInspector(); });
        return dayChart(page).evaluate((chart) => chart.date);
    }).toBe(date);
}

test("the house embed config draws the house series alone, day view only", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY, { day: EVERY_SERIES });

    expect(await rowsPresent(page)).toMatchObject({
        soc: false,
        price: false,
        money: false,
        schedule: false,
    });
    expect(await quotedSeries(page)).toEqual(["houseActual", "houseForecast"]);

    const labels = await metricLabels(page);
    expect(labels).toContain("House");
    expect(labels).not.toContain("Production");
    // The embed judges the house forecast: no solar forecast corrections.
    expect(labels).not.toContain("Forecast corrections");
    expect(labels).not.toContain("Energy");
    expect(labels).not.toContain("Battery");
    expect(labels).not.toContain("Battery SoC");

    const colors = await chartColors(page);
    expect(colors).not.toContain(SOLAR_COLOR);
    expect(colors).not.toContain(GRID_COLOR);
    expect(colors).not.toContain(BATT_COLOR);

    // The month and year views ignore chart_series, so they are not offered.
    expect(await offersSpans(page)).toBe(false);
});

test("a default card offers the month and the year and shows no forecast error", async ({ page }) => {
    await mountCard(page, {}, { day: EVERY_SERIES });
    await redateDay(page, -1);

    expect(await offersSpans(page)).toBe(true);
    const labels = await metricLabels(page);
    // The house totals are drawn, so the missing tile is the flag's doing.
    expect(labels).toContain("House");
    expect(labels).not.toContain("Forecast error");
});

test("the house embed shows the forecast error for a past day, not for today", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY, { day: EVERY_SERIES });

    // Today: the forecast covers the whole day and the actual only part of it.
    expect(await metricLabels(page)).not.toContain("Forecast error");

    await redateDay(page, -1);
    const totals = await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const card = [...(root?.querySelectorAll(".metric-card") ?? [])].find(
            (node) => node.querySelector(".metric-label")?.textContent?.trim() === "Forecast error",
        );
        return card?.querySelector(".metric-value")?.textContent?.trim() ?? null;
    });
    // 7.68 kWh measured against 7.2 kWh predicted: under-predicted by 0.48 kWh.
    expect(totals).not.toBeNull();
    expect(totals).toMatch(/^\+480 Wh/);
    expect(totals).toContain("(+6.3 %)");
});

test("the house embed's slot detail carries the forecast error", async ({ page }) => {
    // The shared seed is hourly, so every 30-minute bucket is short a native
    // slot; give the house series the full 15-minute grid this tile asks for.
    const quarters = (valueWh: number) => Array.from({ length: 96 }, (_, i) => ({
        slot: `${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
        valueWh,
    }));
    await mountCard(page, HOUSE_ONLY, { day: everySeries({ houseForecast: quarters(75), houseActual: quarters(80) }) });
    await selectSlot(page, "12:00");

    // Today's totals carry none, so the one tile is the slot detail's.
    const labels = await metricLabels(page);
    expect(labels.filter((label) => label === "Forecast error")).toHaveLength(1);
});

test("the house embed's pills draw actual against predicted house energy", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY);
    // The expanded calendar reaches the past days the measured gauges are for.
    await page.locator("helman-solar-inspector .nav-more").click();
    await page.waitForFunction(() => !!(window as unknown as {
        __inspectorRoot: () => ShadowRoot | null | undefined;
    }).__inspectorRoot()?.querySelector("helman-solar-day-pills")?.shadowRoot
        ?.querySelector(".day-aggregate-gauge.house:not(.unavailable)"));

    const result = await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot()?.querySelector("helman-solar-day-pills")?.shadowRoot;
        const today = (root?.host as HelmanSolarDayPills).currentDate;
        const pills = [...(root?.querySelectorAll(".pill[data-day]") ?? [])];
        const past = pills.find((pill) => (pill.getAttribute("data-day") ?? "") < today
            && pill.querySelector(".day-aggregate-gauge.house:not(.unavailable)"));
        const todayPill = pills.find((pill) => pill.getAttribute("data-day") === today);
        return {
            solarOrBattery: !!root?.querySelector(".day-aggregate-gauge.solar, .day-aggregate-gauge.battery"),
            title: past?.querySelector(".day-aggregate-gauge.house")?.getAttribute("title") ?? "",
            value: past?.querySelector(".day-aggregate-gauge-value")?.textContent?.trim() ?? "",
            tick: !!past?.querySelector(".house-forecast-tick"),
            todayUnavailable: !!todayPill?.querySelector(".day-aggregate-gauge.house.unavailable"),
        };
    });

    expect(result.solarOrBattery).toBe(false);
    expect(result.title).toContain("predicted 7.2 kWh");
    expect(result.title).toContain("actual 7.7 kWh");
    expect(result.title).toContain("error +6.3 %");
    expect(result.value).toBe("7.7");
    expect(result.tick).toBe(true);
    expect(result.todayUnavailable).toBe(true);
});

test("the house embed does not warn about a missing solar profile", async ({ page }) => {
    const noProfileNote = async (config: Record<string, unknown>) => {
        await mountCard(page, config, { day: { ...EVERY_SERIES, availability: { hasProfile: false } } });
        return page.evaluate(() => {
            const root = (window as unknown as {
                __inspectorRoot: () => ShadowRoot | null | undefined;
            }).__inspectorRoot();
            return [...(root?.querySelectorAll(".note") ?? [])]
                .some((note) => note.textContent?.includes("No trained profile"));
        });
    };

    expect(await noProfileNote(SOLAR_ONLY)).toBe(true);
    expect(await noProfileNote(HOUSE_ONLY)).toBe(false);
});

test("the house embed draws a day that has house data but no solar", async ({ page }) => {
    const noData = async (config: Record<string, unknown>) => {
        // The solar embed has nothing to draw, so it is ready once it says so.
        await mountCard(page, config, { day: everySeries({ raw: [], corrected: [], actual: [], invalidated: [] }) }, config === SOLAR_ONLY ? ".note" : ".metrics-section");
        return page.evaluate(() => {
            const root = (window as unknown as {
                __inspectorRoot: () => ShadowRoot | null | undefined;
            }).__inspectorRoot();
            return [...(root?.querySelectorAll(".note") ?? [])]
                .some((note) => note.textContent?.includes("No data is available"));
        });
    };

    expect(await noData(SOLAR_ONLY)).toBe(true);
    expect(await noData(HOUSE_ONLY)).toBe(false);
});

test("the house embed's slot detail drops the forecast error over a partial bucket", async ({ page }) => {
    // A bucket missing native house-actual samples still carries a point once
    // aggregated; the coverage record (read off the payload) is what says it is
    // incomplete. The house forecast stays whole, so only the actual gates.
    const quarters: string[] = [];
    for (let minutes = 0; minutes < 24 * 60; minutes += 15) {
        quarters.push(`${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`);
    }
    await mountCard(page, HOUSE_ONLY, { day: everySeries({
        houseForecast: quarters.map((slot) => ({ slot, valueWh: 300 })),
        houseActual: quarters.filter((slot) => slot !== "12:45").map((slot) => ({ slot, valueWh: 320 })),
    }, { dataGranularityMinutes: 15 }) });
    await selectSlot(page, "12:30");

    expect(await metricLabels(page)).not.toContain("Forecast error");
});

test("the house embed's health banner keeps only the house forecast", async ({ page }) => {
    const bannerLabels = async (config: Record<string, unknown>) => {
        const stale = { generatedAt: null, isStale: true, reason: "stale_forecast", hint: null };
        await mountCard(page, config, { schedule: scheduleSlots({ slotMinutes: 60, start: `${FIXED_TODAY}T00:00:00.000Z`, count: 24 }), forecast: (served) => ({
            ...served,
            solar: { ...served.solar, staleness: stale },
            house_consumption: { ...served.house_consumption, staleness: stale },
        }) });
        const sources = page.locator("helman-forecast-health-banner .source");
        await expect(sources.first()).toBeVisible();
        return (await sources.allTextContents()).map((text) => text.replace(/:$/, "").trim());
    };

    expect(await bannerLabels(SOLAR_ONLY)).toHaveLength(2);
    expect(await bannerLabels(HOUSE_ONLY)).toEqual(["House consumption forecast"]);
});

/**
 * An elapsed slot where the actual is itemised and a deferrable appliance ran,
 * while the forecast carries only its recorded scalar -- no composition.
 */
const DEFERRABLE_ELAPSED_SLOT = everySeries({
    houseActualBreakdown: [{
        slot: "12:00",
        unmeasuredWh: 220,
        appliances: [{
            entityId: "sensor.boiler", label: "Boiler", wh: 100, switchEntityId: null,
            powerEntityId: null, deferrable: true, controllableIds: [],
        }],
    }],
    houseForecastBreakdown: [],
});

for (const [name, config] of [["house embed", HOUSE_ONLY], ["dashboard card", {}]] as const) {
    test(`the ${name} popup quotes the forecast over a slot where something deferrable ran`, async ({ page }) => {
        await mountCard(page, config, { day: DEFERRABLE_ELAPSED_SLOT });

        const house = (await tooltipRows(page, "12:00")).filter((row) => row.label.startsWith("House"));
        expect(house).toEqual([{ label: "House", actual: true, forecast: true }]);
    });
}

test("the popup quotes an invalidated solar slot as measured", async ({ page }) => {
    // The backend moves a thrown-out slot from `actual` into `invalidated`.
    await mountCard(page, {}, { day: everySeries({
        actual: EVERY_SERIES.series.actual.filter((point) => point.slot !== "12:00"),
        invalidated: EVERY_SERIES.series.actual.filter((point) => point.slot === "12:00"),
    }) });

    const solar = (await tooltipRows(page, "12:00")).find((row) => row.label === "Solar production");
    expect(solar).toEqual({ label: "Solar production", actual: true, forecast: true });
});


for (const [name, config, bars] of [["house embed", HOUSE_ONLY, 1], ["solar embed", SOLAR_ONLY, 0]] as const) {
    test(`the ${name} ${bars ? "has the house mode lane" : "neither has the house mode lane nor reads the modes"}`, async ({ page }) => {
        await mountCard(page, config, { day: EVERY_SERIES });
        await page.evaluate((modes) => {
            window.__setMockReply(window.__fakeHass as unknown as MockHass, "helman/get_house_modes", modes);
            window.__fireDataChanged("house_modes");
        }, houseModesPayload([{ id: "trip", mode: "vacation", start: `${dayAt(-1)}T00:00:00+00:00`, end: null }]));
        // The refresh the announcement brings asks for the day, whatever the card draws.
        await page.waitForFunction(() => window.__pendingInspector() === 1);
        await page.evaluate(() => window.__releaseInspector());
        await expect(inspectorRoot(page).locator("helman-solar-house-mode-lane").getByRole("button")).toHaveCount(bars);
        const reads = (await mockRequests(page)).filter((request) => request.type === "helman/get_house_modes");
        // On opening and with the refresh.
        expect(reads).toHaveLength(2 * bars);
    });
}

test("hiding the aggregate views from inside one returns the card to the day view", async ({ page }) => {
    await mountCard(page, {});
    await pressStop(page, "year");
    await expect(page.locator("helman-solar-aggregate-chart")).toBeAttached();

    await reconfigure(page, { hide_aggregate_views: true });

    // Back in the day view: the day chart is drawn again, and the month chart is gone.
    await expect(page.locator("helman-solar-day-chart:not([overlay]) .chart-wrap svg")).toBeAttached();
    await expect(page.locator("helman-solar-aggregate-chart")).toHaveCount(0);
});

test("the forecast error needs both house series in the allowlist", async ({ page }) => {
    await mountCard(page, { ...HOUSE_ONLY, chart_series: ["houseActual"] }, { day: EVERY_SERIES });
    await redateDay(page, -1);
    await selectSlot(page, "12:00");

    expect(await metricLabels(page)).not.toContain("Forecast error");
});

/** The inspector inside the card. */
function inspectorRoot(page: Page) {
    return page.locator("helman-solar-inspector-card helman-solar-inspector");
}

/**
 * `show_bias_ratio` seeds the card with the bias-correction diagnostics shown:
 * the forecast before each correction as dashed lines, and the correction
 * impact strip that rides with them. Unset, they wait for a click on the
 * forecast-corrections tile, so the opening state is unchanged for every card
 * that does not set it.
 */
for (const [config, shown] of [[{}, false], [{ show_bias_ratio: true }, true]] as const) {
    test(`${JSON.stringify(config)} opens the card with the corrections ${shown ? "shown" : "hidden"}`, async ({ page }) => {
        await mountCard(page, config);
        const chart = inspectorRoot(page).locator("helman-solar-day-chart");
        await expect(chart.locator("[data-correction-line=raw]")).toHaveCount(shown ? 1 : 0);
        await expect(chart.locator(".impact-strip-wrap")).toHaveCount(shown ? 1 : 0);
    });
}

/**
 * Mount a day with a house-actual series with a two-slot hole, and draw it at hour
 * width so the 13:00 column is short of two of its four readings. After noon,
 * the fixed clock's hour, so today's window -- which starts an hour before now
 * -- has it on screen.
 *
 * Written rather than filtered: the fake backend serves this series empty, so
 * there is nothing to punch a hole in until there is a series.
 */
async function punchHoleAtHourWidth(page: Page, config: Record<string, unknown>): Promise<void> {
    const { houseActual } = daySeries({
        houseActual: (minutes) => minutes === 795 || minutes === 810 ? null : { valueWh: -200 }, // 13:15, 13:30 missing
    });
    await mountCard(page, config, { day: { series: { houseActual }, totals: { houseActualWh: -18000 } } });
    await pressStop(page, "60");
}

/**
 * `dim_incomplete_slots` is the only incomplete-data mark with no runtime
 * control -- there is no legend tile for it -- so the config is the one way to
 * switch it off. What it must not switch off is the wording: the daily total of
 * an incomplete series keeps its marker either way, since a total quietly
 * reading low is a fact about the number, not a matter of taste.
 */
for (const [config, dimmed] of [[{}, 1], [{ dim_incomplete_slots: false }, 0]] as const) {
    test(`${JSON.stringify(config)} dims ${dimmed} incomplete column and still marks the total`, async ({ page }) => {
        await punchHoleAtHourWidth(page, config);
        const inspector = inspectorRoot(page);
        await expect(inspector.locator("helman-solar-day-chart .chart-wrap svg g.partial-bucket-mark")).toHaveCount(dimmed);
        await expect(inspector.locator(".metrics-section", { hasText: "Daily totals" }).locator(".incomplete-mark").first()).toBeAttached();
    });
}
