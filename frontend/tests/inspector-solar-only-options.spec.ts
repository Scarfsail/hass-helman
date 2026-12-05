import { test, expect, type Page } from "@playwright/test";
import { installFakeHass } from "./support/mock-hass";
import {
    HOUSE_INSPECTOR_EMBED_CONFIG,
    SOLAR_INSPECTOR_EMBED_CONFIG,
} from "../config-editor/solar-inspector-embed";
import { loadBundle } from "./support/card-page";
import { daySeries } from "./support/payload-builders";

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

/** Mount the wrapper card against the fake backend with the given config. */
async function mountCard(page: Page, config: Record<string, unknown>): Promise<void> {
    await page.goto("about:blank");
    await loadBundle(page, "helman-solar-inspector-card");
    await installFakeHass(page, { pillDays: 4 });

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
    await page.waitForFunction(() => !!(window as unknown as {
        __inspectorRoot: () => ShadowRoot | null | undefined;
    }).__inspectorRoot()?.querySelector(".metrics-section"));
}

/**
 * Give the day every series the four rows and the stacks read from.
 *
 * The fake backend serves solar alone, so without this a default card would
 * have no SoC row and no house, grid or battery columns to compare against --
 * and "absent" would prove nothing.
 */
async function seedEverySeries(page: Page): Promise<void> {
    await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const hours = Array.from({ length: 24 }, (_, hour) =>
            `${String(hour).padStart(2, "0")}:00`);
        const wh = (valueWh: number) =>
            hours.map((slot) => ({ slot, valueWh }));
        const pct = (value: number) => hours.map((slot) => ({ slot, pct: value }));
        payload.series.corrected = wh(500);
        payload.series.raw = wh(400);
        payload.series.profiled = wh(480);
        payload.series.snowAware = wh(480);
        payload.series.actual = wh(450);
        // Consumption-positive, as the backend sends it; the card flips it.
        payload.series.houseForecast = wh(300);
        payload.series.houseActual = wh(320);
        payload.series.gridForecast = wh(-100);
        payload.series.gridActual = wh(-120);
        payload.series.batteryForecast = wh(-80);
        payload.series.batteryActual = wh(-90);
        payload.series.batterySocForecast = pct(50);
        payload.series.batterySocActual = pct(55);
        payload.totals.rawWh = 9600;
        payload.totals.houseForecastWh = 7200;
        payload.totals.houseActualWh = 7680;
        payload.totals.gridForecastWh = -2400;
        payload.totals.gridActualWh = -2880;
        payload.totals.batteryForecastWh = -1920;
        payload.totals.batteryActualWh = -2160;
        payload.totals.moneyActual = { cost: 12.5, gain: 1.25, net: 11.25 };
        el._payload = payload;
        el.requestUpdate();
    });
    // Awaited, not merely read: `updateComplete` is a promise, so a truthiness
    // check passes before Lit has rendered anything.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        await (root?.host as any)?.updateComplete;
    });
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

/** Whether the inspector counts a series as drawable at all. */
function seriesEnabled(page: Page, series: string): Promise<boolean> {
    return page.evaluate((name) => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as unknown as { _isSeriesEnabled: (s: string) => boolean };
        return el._isSeriesEnabled(name);
    }, series);
}

test("a default card keeps every row and every series", async ({ page }) => {
    await mountCard(page, {});
    await seedEverySeries(page);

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
    expect(await seriesEnabled(page, "houseForecast")).toBe(true);

    // The colours the solar-only test claims are gone are here to begin with.
    const colors = await chartColors(page);
    expect(colors).toContain(GRID_COLOR);
    expect(colors).toContain(BATT_COLOR);
});

test("the solar-only config drops the four rows below the chart", async ({ page }) => {
    await mountCard(page, SOLAR_ONLY);
    await seedEverySeries(page);

    expect(await rowsPresent(page)).toEqual({
        soc: false,
        price: false,
        money: false,
        schedule: false,
        editorHost: false,
    });
});

test("the solar-only config leaves no tile for a series it dropped", async ({ page }) => {
    await mountCard(page, SOLAR_ONLY);
    await seedEverySeries(page);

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
    await mountCard(page, SOLAR_ONLY);
    await seedEverySeries(page);

    for (const series of ["corrected", "actual"]) {
        expect(await seriesEnabled(page, series)).toBe(true);
    }
    for (const series of [
        "houseForecast",
        "houseActual",
        "gridForecast",
        "gridActual",
        "batteryForecast",
        "batteryActual",
        "batterySocForecast",
        "batterySocActual",
    ]) {
        expect(await seriesEnabled(page, series)).toBe(false);
    }

    // The embed opens with the corrections shown, so the raw line is drawn too.
    const colors = await chartColors(page);
    expect(colors).toContain(SOLAR_COLOR);
    expect(colors).toContain(RAW_COLOR);
    expect(colors).not.toContain(GRID_COLOR);
    expect(colors).not.toContain(BATT_COLOR);
});

test("narrowing chart_series on a mounted card repaints the chart", async ({ page }) => {
    await mountCard(page, {});
    await seedEverySeries(page);
    expect(await chartColors(page)).toContain(GRID_COLOR);
    expect((await rowsPresent(page)).soc).toBe(true);

    // `chart_series` alone, and deliberately not through `SOLAR_ONLY`: flipping
    // `show_bias_ratio` switches the correction lines, which would invalidate
    // the day model by itself and hide the bug this pins. The
    // Lovelace editor reconfigures a live card on every keystroke, so the model
    // has to follow the allowlist too -- not just the payload, the slot width
    // and the legend. `_config` is not reactive, so the repaint comes from the
    // next render either way; `requestUpdate` stands in for the `hass` tick.
    await page.evaluate(async () => {
        const card = document.querySelector("helman-solar-inspector-card") as HTMLElement & {
            setConfig: (config: unknown) => void;
            requestUpdate: () => void;
            updateComplete: Promise<unknown>;
        };
        card.setConfig({
            type: "custom:helman-solar-inspector-card",
            chart_series: ["actual", "corrected", "raw"],
        });
        card.requestUpdate();
        await card.updateComplete;
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        await (root?.host as any)?.updateComplete;
    });

    const colors = await chartColors(page);
    expect(colors).toContain(SOLAR_COLOR);
    expect(colors).not.toContain(GRID_COLOR);
    expect(colors).not.toContain(BATT_COLOR);
    // The SoC row empties through the same model, so it goes with them.
    expect((await rowsPresent(page)).soc).toBe(false);
    expect(await metricLabels(page)).not.toContain("Energy");
});

test("an empty chart_series reads as unset rather than as an empty chart", async ({ page }) => {
    // The multi-select emits `[]` when the last option is unchecked, and a card
    // with axes and no series at all would not say why.
    await mountCard(page, { chart_series: [] });
    await seedEverySeries(page);

    expect(await seriesEnabled(page, "gridForecast")).toBe(true);
    expect(await chartColors(page)).toContain(SOLAR_COLOR);
    expect(await metricLabels(page)).toContain("Energy");
});

/** Select a slot, so the detail panel above the daily totals is drawn. */
async function selectSlot(page: Page, slot: string): Promise<void> {
    await page.evaluate(async (selected) => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        el._slotSelection = { selectedSlots: [selected], focusSlot: selected, anchorSlot: selected };
        el.requestUpdate();
        await el.updateComplete;
    }, slot);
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
        await (root?.host as any)?.updateComplete;
    }, config);
}

test("the slot detail's price tiles follow the price strip, hidden and shown again", async ({ page }) => {
    await mountCard(page, {});
    await seedEverySeries(page);
    // The fake backend serves no price rails, so the day gets two here. The
    // tiles read the day view's columns, the same ones the strip draws.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const rail = (value: number) => Array.from({ length: 24 }, (_, hour) => ({
            slot: `${String(hour).padStart(2, "0")}:00`,
            value,
        }));
        payload.series.importPrice = rail(6);
        payload.series.exportPrice = rail(2);
        payload.priceUnit = "CZK/kWh";
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });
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
    await mountCard(page, { chart_series: ["actual", "houseActual"] });
    await seedEverySeries(page);
    // A slot the day has no house actual for: both halves of the pair are then
    // absent, and the placeholder must still not speak for the dropped forecast.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        payload.series.houseActual = [];
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });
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

/** Seed a house breakdown with one schedulable consumer in every native slot. */
async function seedHouseBreakdown(page: Page): Promise<void> {
    const { houseActualBreakdown } = daySeries({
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
    });
    await page.evaluate(async (slots) => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        payload.series.houseActualBreakdown = slots;
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    }, houseActualBreakdown);
}

test("a hidden schedule strip keeps the editor the house badges open", async ({ page }) => {
    // The breakdown draws device boxes through the tree-item list, and
    // those carry schedule badges that open the day editor. They follow the
    // house series, not the strip -- so hiding the strip alone must not leave a
    // visible badge with nothing behind it.
    await mountCard(page, { hide_schedule_strip: true });
    await seedEverySeries(page);
    await seedHouseBreakdown(page);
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
    await mountCard(page, SOLAR_ONLY);
    await seedEverySeries(page);
    await seedHouseBreakdown(page);
    await selectSlot(page, "12:00");

    const rows = await rowsPresent(page);
    expect(rows.schedule).toBe(false);
    // Nothing left that can reach the editor, so it is not mounted at all.
    expect(rows.editorHost).toBe(false);
});

/** The hover popup's rows for one slot, as label plus which columns it quotes. */
function tooltipRows(page: Page, slot: string): Promise<
    { label: string; actual: boolean; forecast: boolean }[]
> {
    return page.evaluate((wanted) => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const chart = root?.querySelector("helman-solar-day-chart") as any;
        return chart._chartTooltipModel(el._payload, wanted).rows.map((row: any) => ({
            label: row.label,
            actual: row.actual !== null,
            forecast: row.forecast !== null,
        }));
    }, slot);
}

test("the hover popup quotes only the series the config allows", async ({ page }) => {
    await mountCard(page, {});
    await seedEverySeries(page);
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
    await mountCard(page, { chart_series: ["actual", "gridActual"] });
    await seedEverySeries(page);

    const grid = (await tooltipRows(page, "12:00")).find((row) => row.label === "Grid");
    expect(grid).toBeDefined();
    expect(grid!.actual).toBe(true);
    // The forecast half was left out, so the row keeps the column it can speak for.
    expect(grid!.forecast).toBe(false);
});

test("an aggregate view keeps the editor its own badges open", async ({ page }) => {
    // `chart_series` governs the day chart alone, so the month view still draws
    // its house breakdown -- and the schedule badges on it.
    await mountCard(page, SOLAR_ONLY);
    await seedEverySeries(page);
    expect((await rowsPresent(page)).editorHost).toBe(false);

    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        el._viewMode = "month";
        el.requestUpdate();
        await el.updateComplete;
    });

    expect((await rowsPresent(page)).editorHost).toBe(true);
});

/** The x range the chart is currently cropped to, in minutes of the day. */
function chartWindow(page: Page): Promise<{ start: number; end: number; daylightOnly: boolean }> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        return {
            start: el._layout.dayStartMinutes,
            end: el._layout.dayEndMinutes,
            daylightOnly: el._daylightOnly,
        };
    });
}

test("the correction lines crop the day only while they are drawn", async ({ page }) => {
    // A `chart_series` from before the `raw` key went still loads: the entry is
    // ignored, so this card draws no solar series and must not crop to solar
    // hours, which would hide the hours its house series lives in.
    await mountCard(page, { chart_series: ["raw", "houseActual"] });
    await seedEverySeries(page);
    // The seed is flat across the day, which is above the daylight threshold
    // everywhere and so crops to nothing; give the layers real solar hours instead.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const sunny = Array.from({ length: 24 }, (_, hour) => ({
            slot: `${String(hour).padStart(2, "0")}:00`,
            valueWh: hour >= 9 && hour < 15 ? 400 : 0,
        }));
        for (const key of ["raw", "profiled", "snowAware"]) payload.series[key] = sunny;
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });

    const hidden = await chartWindow(page);
    expect(hidden.daylightOnly).toBe(true);
    expect(hidden).toMatchObject({ start: 0, end: 1440 });

    // With the correction lines drawn, they crop to their solar hours.
    await reconfigure(page, { chart_series: ["raw", "houseActual"], show_bias_ratio: true });
    const drawn = await chartWindow(page);
    expect(drawn.end - drawn.start).toBeLessThan(1440);
});

/** The width toggle's stops, as labelled. */
function viewStops(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return [...(root?.querySelectorAll(".slot-size-button") ?? [])]
            .map((node) => node.textContent?.trim() ?? "");
    });
}

/** Move the loaded day to `offset` days from today, as a reload of it would. */
async function redateDay(page: Page, offset: number): Promise<void> {
    await page.evaluate(async (days) => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const today = Date.parse(`${el._todayIso()}T00:00:00Z`);
        payload.date = new Date(today + days * 86_400_000).toISOString().slice(0, 10);
        // The day view draws a payload only for the day it has selected.
        el._selectedDate = payload.date;
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    }, offset);
}

test("the house embed config draws the house series alone, day view only", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY);
    await seedEverySeries(page);

    expect(await rowsPresent(page)).toMatchObject({
        soc: false,
        price: false,
        money: false,
        schedule: false,
    });
    for (const series of ["houseForecast", "houseActual"]) {
        expect(await seriesEnabled(page, series)).toBe(true);
    }
    for (const series of [
        "corrected",
        "actual",
        "gridForecast",
        "gridActual",
        "batteryForecast",
        "batteryActual",
        "batterySocForecast",
        "batterySocActual",
    ]) {
        expect(await seriesEnabled(page, series)).toBe(false);
    }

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
    expect(await viewStops(page)).toEqual(["15", "30", "60"]);
});

test("a default card keeps the D and M stops and shows no forecast error", async ({ page }) => {
    await mountCard(page, {});
    await redateDay(page, -1);
    await seedEverySeries(page);

    expect(await viewStops(page)).toEqual(["15", "30", "60", "D", "M"]);
    const labels = await metricLabels(page);
    // The house totals are drawn, so the missing tile is the flag's doing.
    expect(labels).toContain("House");
    expect(labels).not.toContain("Forecast error");
});

test("the house embed shows the forecast error for a past day, not for today", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY);
    await seedEverySeries(page);

    // Today: the forecast covers the whole day and the actual only part of it.
    expect(await metricLabels(page)).not.toContain("Forecast error");

    // Re-seeded after the move: the seeded series are stamped with the day.
    await redateDay(page, -1);
    await seedEverySeries(page);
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
    await mountCard(page, HOUSE_ONLY);
    await seedEverySeries(page);
    // The shared seed is hourly, so every 30-minute bucket is short a native
    // slot; give the house series the full 15-minute grid this tile asks for.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const quarters = (valueWh: number) => Array.from({ length: 96 }, (_, i) => ({
            slot: `${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
            valueWh,
        }));
        payload.series.houseForecast = quarters(75);
        payload.series.houseActual = quarters(80);
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });
    await selectSlot(page, "12:00");

    // Today's totals carry none, so the one tile is the slot detail's.
    const labels = await metricLabels(page);
    expect(labels.filter((label) => label === "Forecast error")).toHaveLength(1);
});

test("the house embed's pills draw actual against predicted house energy", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY);
    // The expanded calendar reaches the past days the measured gauges are for.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        el._navExpanded = true;
        el.requestUpdate();
        await el.updateComplete;
    });
    await page.waitForFunction(() => !!(window as unknown as {
        __inspectorRoot: () => ShadowRoot | null | undefined;
    }).__inspectorRoot()?.querySelector("helman-solar-day-pills")?.shadowRoot
        ?.querySelector(".day-aggregate-gauge.house:not(.unavailable)"));

    const result = await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot()?.querySelector("helman-solar-day-pills")?.shadowRoot;
        const today = (root?.host as any).currentDate as string;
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
        await mountCard(page, config);
        await seedEverySeries(page);
        return page.evaluate(async () => {
            const root = (window as unknown as {
                __inspectorRoot: () => ShadowRoot | null | undefined;
            }).__inspectorRoot();
            const el = root?.host as any;
            el._payload = { ...el._payload, availability: { ...el._payload.availability, hasProfile: false } };
            el.requestUpdate();
            await el.updateComplete;
            return [...(root?.querySelectorAll(".note") ?? [])]
                .some((note) => note.textContent?.includes("No trained profile"));
        });
    };

    expect(await noProfileNote(SOLAR_ONLY)).toBe(true);
    expect(await noProfileNote(HOUSE_ONLY)).toBe(false);
});

test("the house embed draws a day that has house data but no solar", async ({ page }) => {
    const noData = async (config: Record<string, unknown>) => {
        await mountCard(page, config);
        await seedEverySeries(page);
        return page.evaluate(async () => {
            const root = (window as unknown as {
                __inspectorRoot: () => ShadowRoot | null | undefined;
            }).__inspectorRoot();
            const el = root?.host as any;
            const payload = JSON.parse(JSON.stringify(el._payload));
            for (const key of ["raw", "corrected", "actual", "invalidated"]) payload.series[key] = [];
            el._payload = payload;
            el.requestUpdate();
            await el.updateComplete;
            return [...(root?.querySelectorAll(".note") ?? [])]
                .some((note) => note.textContent?.includes("No data is available"));
        });
    };

    expect(await noData(SOLAR_ONLY)).toBe(true);
    expect(await noData(HOUSE_ONLY)).toBe(false);
});

test("the house embed's slot detail drops the forecast error over a partial bucket", async ({ page }) => {
    await mountCard(page, HOUSE_ONLY);
    await seedEverySeries(page);
    // A bucket missing native house-actual samples still carries a point once
    // aggregated; the coverage record (read off the payload) is what says it is
    // incomplete. The house forecast stays whole, so only the actual gates.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const quarters: string[] = [];
        for (let minutes = 0; minutes < 24 * 60; minutes += 15) {
            quarters.push(`${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`);
        }
        payload.dataGranularityMinutes = 15;
        payload.series.houseForecast = quarters.map((slot) => ({ slot, valueWh: 300 }));
        payload.series.houseActual = quarters
            .filter((slot) => slot !== "12:45")
            .map((slot) => ({ slot, valueWh: 320 }));
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });
    await selectSlot(page, "12:30");

    expect(await metricLabels(page)).not.toContain("Forecast error");
});

test("the house embed's health banner keeps only the house forecast", async ({ page }) => {
    const bannerLabels = async (config: Record<string, unknown>) => {
        await mountCard(page, config);
        return page.evaluate(async () => {
            const root = (window as unknown as {
                __inspectorRoot: () => ShadowRoot | null | undefined;
            }).__inspectorRoot();
            const el = root?.host as any;
            const stale = { generatedAt: null, isStale: true, reason: "stale_forecast", hint: null };
            el._forecast = { ...el._forecast, solar: { staleness: stale }, house_consumption: { staleness: stale } };
            el.requestUpdate();
            await el.updateComplete;
            const banner = root?.querySelector("helman-forecast-health-banner") as any;
            return (banner?.items ?? []).map((item: { label: string }) => item.label);
        });
    };

    expect(await bannerLabels(SOLAR_ONLY)).toHaveLength(2);
    expect(await bannerLabels(HOUSE_ONLY)).toEqual(["House consumption forecast"]);
});

/**
 * An elapsed slot where the actual is itemised and a deferrable appliance ran,
 * while the forecast carries only its recorded scalar -- no composition.
 */
async function seedDeferrableElapsedSlot(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        payload.series.houseActualBreakdown = [{
            slot: "12:00",
            unmeasuredWh: 220,
            appliances: [{
                entityId: "sensor.boiler", label: "Boiler", wh: 100, switchEntityId: null,
                powerEntityId: null, deferrable: true, controllableIds: [],
            }],
        }];
        payload.series.houseForecastBreakdown = [];
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });
}

for (const [name, config] of [["house embed", HOUSE_ONLY], ["dashboard card", {}]] as const) {
    test(`the ${name} popup quotes the forecast over a slot where something deferrable ran`, async ({ page }) => {
        await mountCard(page, config);
        await seedEverySeries(page);
        await seedDeferrableElapsedSlot(page);

        const house = (await tooltipRows(page, "12:00")).filter((row) => row.label.startsWith("House"));
        expect(house).toEqual([{ label: "House", actual: true, forecast: true }]);
    });
}

test("the popup quotes an invalidated solar slot as measured", async ({ page }) => {
    await mountCard(page, {});
    await seedEverySeries(page);
    // The backend moves a thrown-out slot from `actual` into `invalidated`.
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        const moved = payload.series.actual.filter((p: any) => p.slot === "12:00");
        payload.series.actual = payload.series.actual.filter((p: any) => p.slot !== "12:00");
        payload.series.invalidated = moved;
        el._payload = payload;
        el.requestUpdate();
        await el.updateComplete;
    });

    const solar = (await tooltipRows(page, "12:00")).find((row) => row.label === "Solar production");
    expect(solar).toEqual({ label: "Solar production", actual: true, forecast: true });
});


test("hiding the aggregate views from inside one returns the card to the day view", async ({ page }) => {
    await mountCard(page, {});
    await page.evaluate(async () => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        el._selectViewStop({ mode: "month" });
        el.requestUpdate();
        await el.updateComplete;
    });

    await reconfigure(page, { hide_aggregate_views: true });

    const mode = await page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return (root?.host as any)._viewMode;
    });
    expect(mode).toBe("day");
});

test("the forecast error needs both house series in the allowlist", async ({ page }) => {
    await mountCard(page, { ...HOUSE_ONLY, chart_series: ["houseActual"] });
    await seedEverySeries(page);
    await redateDay(page, -1);
    await seedEverySeries(page);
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
        expect(await inspectorRoot(page).evaluate((el) => (el as unknown as { _correctionsShown: boolean })._correctionsShown)).toBe(shown);
        await expect(chart.locator("[data-correction-line=raw]")).toHaveCount(shown ? 1 : 0);
        await expect(chart.locator(".impact-strip-wrap")).toHaveCount(shown ? 1 : 0);
    });
}

/**
 * Give the day a house-actual series with a two-slot hole, and draw it at hour
 * width so the 13:00 column is short of two of its four readings. After noon,
 * the fixed clock's hour, so today's window -- which starts an hour before now
 * -- has it on screen.
 *
 * Written rather than filtered: the fake backend serves this series empty, so
 * there is nothing to punch a hole in until there is a series.
 */
async function punchHoleAtHourWidth(page: Page): Promise<void> {
    const { houseActual } = daySeries({
        houseActual: (minutes) => minutes === 795 || minutes === 810 ? null : { valueWh: -200 }, // 13:15, 13:30 missing
    });
    await page.evaluate(async (points) => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        const el = root?.host as any;
        const payload = JSON.parse(JSON.stringify(el._payload));
        payload.series.houseActual = points;
        payload.totals.houseActualWh = -18000;
        el._payload = payload;
        el._slotMinutes = 60;
        el.requestUpdate();
        await el.updateComplete;
    }, houseActual);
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
        await mountCard(page, config);
        await punchHoleAtHourWidth(page);
        const inspector = inspectorRoot(page);
        await expect(inspector.locator("helman-solar-day-chart .chart-wrap svg g.partial-bucket-mark")).toHaveCount(dimmed);
        await expect(inspector.locator(".metrics-section", { hasText: "Daily totals" }).locator(".incomplete-mark").first()).toBeAttached();
    });
}
