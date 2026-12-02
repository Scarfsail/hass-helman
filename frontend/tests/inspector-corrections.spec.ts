import { test, expect, type Locator, type Page } from "@playwright/test";
import type { CorrectionLayersDTO } from "../cards/helman-api";
import { FIXED_TODAY, installFixedClock } from "./support/fixed-clock";
import { installFakeHass } from "./support/mock-hass";
import { loadBundle } from "./support/card-page";
import { clickStop, loadCardBundle, mountInspector as mountAggregateInspector, STOP_MONTH_VIEW } from "./support/inspector-aggregate-harness";

/**
 * The forecast corrections (#806, #812): the raw forecast leading the solar
 * group of the inspector's ledger -- the daily totals, the selected-slot panel
 * and the span totals -- opening into a row per layer, and the dashed line
 * before each correction it switches on the day chart.
 */

type Day = {
    /** The day's layer totals; null where no slot had them recorded. */
    totals: { [K in keyof CorrectionLayersDTO]: number | null };
    /** Each slot's Wh after each layer, 08:00 to 16:00. */
    slot: CorrectionLayersDTO;
    layersStored?: boolean;
    /** The elapsed slots no layers were recorded for. */
    unrecordedLayerSlots?: string[];
    /** A flat import price over the day; none by default. */
    importPrice?: number;
    /** The day shown; a past one by default. */
    date?: string;
    /** A slot the corrected forecast has no value for. */
    gap?: string;
    /** The payload's grain, minutes: 60 for a statistics-backed day; 15 by default. */
    granularity?: number;
};

/** A snow day: the slot profile −4 %, snow −44 %, the live day ratio −12 %. */
const SNOW_DAY: Day = {
    totals: { rawWh: 17900, profiledWh: 17200, snowAwareWh: 9600, finalWh: 8450 },
    slot: { rawWh: 400, profiledWh: 380, snowAwareWh: 190, finalWh: 170 },
};
/** No snow, and a brighter day than forecast: the live day ratio raises the rest. */
const CLEAR_DAY: Day = {
    totals: { rawWh: 10000, profiledWh: 11000, snowAwareWh: 11000, finalWh: 11900 },
    slot: { rawWh: 300, profiledWh: 330, snowAwareWh: 330, finalWh: 357 },
};
/** The quarter-hours from `from` up to `to`, "HH:MM". */
function quarters(from: number, to: number): string[] {
    const slots: string[] = [];
    for (let m = from * 60; m < to * 60; m += 15) {
        slots.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
    }
    return slots;
}

/** A day from before the layers were recorded. */
const UNSTORED_DAY: Day = {
    ...SNOW_DAY,
    totals: { rawWh: 17900, profiledWh: null, snowAwareWh: null, finalWh: null },
    layersStored: false,
    unrecordedLayerSlots: quarters(8, 16),
};
/** The day the layers shipped: recorded from 10:00, summed over those slots. */
const PARTIAL_DAY: Day = { ...SNOW_DAY, layersStored: false, unrecordedLayerSlots: quarters(8, 10) };

async function mountDay(page: Page, day: Day): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");
    await page.evaluate((day) => {
        const slots: string[] = [];
        for (let m = 8 * 60; m < 16 * 60; m += day.granularity ?? 15) {
            slots.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
        }
        const series = (wh: number) => slots.map((slot) => ({ slot, valueWh: wh }));
        const payload = window.__inspectorDay({
            date: day.date ?? "2026-11-10",
            status: "applied",
            effectiveVariant: "adjusted",
            range: { minDate: "2026-11-10", maxDate: "2026-11-10" },
            series: {
                raw: series(day.slot.rawWh),
                profiled: series(day.slot.profiledWh),
                snowAware: series(day.slot.snowAwareWh),
                corrected: series(day.slot.finalWh).filter((point) => point.slot !== day.gap),
                importPrice: day.importPrice === undefined ? [] : slots.map((slot) => ({ slot, value: day.importPrice! })),
                impact: slots.map((slot) => ({
                    slot, rawWh: day.slot.rawWh, correctedWh: day.slot.profiledWh,
                    impactWh: day.slot.profiledWh - day.slot.rawWh, factor: day.slot.profiledWh / day.slot.rawWh,
                })),
            },
            totals: {
                ...day.totals, correctedWh: day.totals.finalWh, actualWh: null,
                // A grid and a home group beside the solar one.
                gridForecastWh: -1000, gridActualWh: -1200, houseForecastWh: 7000, houseActualWh: 6500,
            },
            availability: { hasProfile: true },
            layersStored: day.layersStored ?? true,
            unrecordedLayerSlots: day.unrecordedLayerSlots ?? [],
            ...(day.granularity ? { dataGranularityMinutes: day.granularity } : {}),
        });
        document.body.innerHTML = "";
        const el = document.createElement("helman-solar-inspector") as any;
        el.slotMinutesDefault = 15;
        el.hass = {
            language: "en",
            locale: { language: "en" },
            config: { time_zone: "UTC" },
            connection: {},
            callWS: window.__mockHass({
                "helman/solar_bias/inspector": async (msg: { date: string }) => ({ ...payload, date: msg.date }),
            }).callWS,
        };
        document.body.appendChild(el);
    }, day);
    await page.waitForFunction(() =>
        !!(document.querySelector("helman-solar-inspector") as any)?.shadowRoot?.querySelector("[data-corrections]"));
}

const inspector = (page: Page) => page.locator("helman-solar-inspector");
const totalsTile = (page: Page) => inspector(page).locator(".metrics-section", { hasText: "Daily totals" }).locator("[data-corrections]");
const selectedTile = (page: Page) => inspector(page).locator(".metrics-section", { hasText: "Selected slot" }).locator("[data-corrections]");
/** A row of the corrections: raw, slots, snow or live. */
const row = (tile: Locator, layer: string) => tile.locator(`[data-layer=${layer}]`);
/** A row's correction cell: the energy, then the %. */
const change = (tile: Locator, layer: string) => row(tile, layer).locator(".correction");
/** A row's forecast chip. */
const chip = (tile: Locator, layer: string) => row(tile, layer).locator(".metric-chip");
/** Open the corrections by their raw row. */
const open = (tile: Locator) => row(tile, "raw").click();
const select = (page: Page, slot: string, mode = "replace") => page.evaluate(([slot, mode]) =>
    (document.querySelector("helman-solar-inspector") as any)._selectSlot(slot, mode), [slot, mode]);
const lines = (page: Page) => inspector(page).locator("helman-solar-day-chart:not([overlay]) [data-correction-line]");
/** The ledger's groups and the value chips in them. */
const group = (page: Page, key: string) => inspector(page).locator(".metrics-section", { hasText: "Daily totals" }).locator(`.ledger-group[data-group=${key}]`);

test("collapsed, the raw forecast leads the solar group with the total correction", async ({ page }) => {
    await mountDay(page, SNOW_DAY);
    const tile = totalsTile(page);
    await expect(row(tile, "raw").locator(".metric-label")).toHaveText("Raw forecast");
    await expect(row(tile, "raw")).toHaveAttribute("aria-expanded", "false");
    await expect(change(tile, "raw")).toHaveText(/^−9\.4 kWh\s*−53 %$/);
    await expect(chip(tile, "raw")).toHaveText("17.9 kWh");
    for (const layer of ["slots", "snow", "live"]) await expect(row(tile, layer)).toHaveCount(0);
    // The group head titles the corrections' columns, a sub-head the production's.
    const solar = group(page, "solar");
    await expect(solar.locator(".ledger-head.lead .ledger-column")).toHaveText(["correction", "Forecast"]);
    await expect(solar.locator(".ledger-head.sub .ledger-column")).toHaveText(["Actual", "Forecast"]);
    const order = await solar.evaluate((el) => [...el.children].map((child) =>
        child.matches("[data-corrections]") ? "corrections" : child.matches(".ledger-head.sub") ? "sub" : child.matches(".ledger-head") ? "head" : "row"));
    expect(order).toEqual(["head", "corrections", "sub", "row"]);
});

test("opened, each layer gives its change against the layer before and the forecast after it", async ({ page }) => {
    await mountDay(page, SNOW_DAY);
    const tile = totalsTile(page);
    await open(tile);
    await expect(row(tile, "raw")).toHaveAttribute("aria-expanded", "true");
    await expect(change(tile, "slots")).toHaveText(/^−700 Wh\s*−4 %$/);
    await expect(chip(tile, "slots")).toHaveText("17.2 kWh");
    await expect(change(tile, "snow")).toHaveText(/^−7\.6 kWh\s*−44 %$/);
    await expect(chip(tile, "snow")).toHaveText("9.6 kWh");
    await expect(change(tile, "live")).toHaveText(/^−1\.1 kWh\s*−12 %$/);
    // Live's forecast is the production's.
    const production = group(page, "solar").locator(".metric-card", { hasText: "Production" }).locator(".metric-chip").last();
    await expect(chip(tile, "live")).toHaveText((await production.textContent())!.trim());
});

test("a layer that changed nothing reads ±0 without a %, and a raise is signed", async ({ page }) => {
    await mountDay(page, CLEAR_DAY);
    const tile = totalsTile(page);
    await expect(change(tile, "raw")).toHaveText(/^\+1\.9 kWh\s*\+19 %$/);
    await open(tile);
    await expect(change(tile, "slots")).toHaveText(/^\+1\.0 kWh\s*\+10 %$/);
    await expect(change(tile, "snow")).toHaveText("±0");
    await expect(change(tile, "snow").locator(".pct")).toHaveCount(0);
    await expect(chip(tile, "snow")).toHaveText("11.0 kWh");
    await expect(change(tile, "live")).toHaveText(/^\+900 Wh\s*\+8 %$/);
});

test("a day without stored layers says so in every layer row", async ({ page }) => {
    await mountDay(page, UNSTORED_DAY);
    const tile = totalsTile(page);
    await expect(change(tile, "raw")).toHaveText("–");
    await expect(chip(tile, "raw")).toHaveText("17.9 kWh");
    await open(tile);
    for (const layer of ["slots", "snow", "live"]) {
        await expect(change(tile, layer)).toHaveText("not stored");
        await expect(chip(tile, layer)).toHaveCount(0);
    }
});

test("a day with only some slots recorded shows their figures, marked", async ({ page }) => {
    await mountDay(page, PARTIAL_DAY);
    const tile = totalsTile(page);
    await open(tile);
    await expect(change(tile, "snow")).toHaveText(/^−7\.6 kWh\s*−44 %$/);
    const mark = row(tile, "raw").locator(".metric-label .incomplete-mark");
    await expect(mark).toHaveCount(1);
    expect(await mark.getAttribute("title")).toMatch(/no stored layers and are left out/);
});

test("a change the % rounds away still shows, and one from nothing has no %", async ({ page }) => {
    // 0.4 % of 60 kWh is 240 Wh: a change, not "no effect".
    await mountDay(page, { ...SNOW_DAY, totals: { rawWh: 60000, profiledWh: 60240, snowAwareWh: 60240, finalWh: 60000 } });
    let tile = totalsTile(page);
    await expect(change(tile, "raw")).toHaveText("±0");
    await open(tile);
    await expect(change(tile, "slots")).toHaveText(/^\+240 Wh\s*<1 %$/);
    await expect(change(tile, "snow")).toHaveText("±0");
    await expect(change(tile, "live")).toHaveText(/^−240 Wh\s*<1 %$/);

    await mountDay(page, { ...SNOW_DAY, totals: { rawWh: 0, profiledWh: 300, snowAwareWh: 300, finalWh: 300 } });
    tile = totalsTile(page);
    await expect(change(tile, "raw")).toHaveText("+300 Wh");
    await expect(row(tile, "slots")).toHaveCount(0);
    await open(tile);
    await expect(change(tile, "slots")).toHaveText("+300 Wh");
    await expect(change(tile, "slots").locator(".pct")).toHaveCount(0);
});

test("a day with a gap in its forecast marks the raw row as the solar row is", async ({ page }) => {
    await mountDay(page, { ...SNOW_DAY, gap: "12:00" });
    await expect(row(totalsTile(page), "raw").locator(".incomplete-mark")).toHaveCount(1);
    await mountDay(page, SNOW_DAY);
    await expect(row(totalsTile(page), "raw").locator(".incomplete-mark")).toHaveCount(0);
});

test("on the day the layers shipped, a slot ahead of the clock is not called unstored", async ({ page }) => {
    await installFixedClock(page);
    await mountDay(page, { ...UNSTORED_DAY, date: FIXED_TODAY, unrecordedLayerSlots: quarters(8, 12) });
    const tile = selectedTile(page);

    // Noon is now: 14:00 comes from the live forecast.
    await select(page, "14:00");
    await open(tile);
    await expect(change(tile, "snow")).toHaveText(/−50 %$/);
    await select(page, "10:00");
    await expect(change(tile, "snow")).toHaveText("not stored");
});

test("a selection sums the slots it had layers recorded for, as the day totals do", async ({ page }) => {
    await mountDay(page, PARTIAL_DAY);
    const tile = selectedTile(page);
    const mark = row(tile, "raw").locator(".incomplete-mark");

    // A recorded slot reads its own figures, whatever the rest of the day lacks.
    await select(page, "10:00");
    await open(tile);
    await expect(chip(tile, "raw")).toHaveText("400 Wh");
    await expect(change(tile, "snow")).toHaveText(/−50 %$/);
    await expect(mark).toHaveCount(0);
    // A selection reaching into an unrecorded slot sums the recorded one, marked.
    await select(page, "09:45");
    await select(page, "10:00", "extend");
    await expect(chip(tile, "raw")).toHaveText("400 Wh");
    await expect(change(tile, "snow")).toHaveText(/−50 %$/);
    await expect(mark).toHaveCount(1);
    expect(await mark.getAttribute("title")).toMatch(/no stored layers and are left out/);
    // Only with none of its slots recorded is it not stored.
    await select(page, "09:45");
    await expect(change(tile, "snow")).toHaveText("not stored");
    await expect(mark).toHaveCount(0);
});

test("on an hourly day an unrecorded hour is not stored, not a partial sum", async ({ page }) => {
    // A statistics-backed past day: hourly samples, hourly unrecorded slots.
    await mountDay(page, { ...SNOW_DAY, granularity: 60, layersStored: false, unrecordedLayerSlots: ["08:00", "09:00"] });
    const tile = selectedTile(page);
    const mark = row(tile, "raw").locator(".incomplete-mark");

    await select(page, "08:00");
    await open(tile);
    await expect(chip(tile, "raw")).toHaveText("400 Wh");
    for (const layer of ["slots", "snow", "live"]) await expect(change(tile, layer)).toHaveText("not stored");
    await expect(mark).toHaveCount(0);
    // A recorded hour reads its own figures, unmarked.
    await select(page, "10:00");
    await expect(change(tile, "snow")).toHaveText(/−50 %$/);
    await expect(mark).toHaveCount(0);
});

test("a group none of whose rows fills the columns has no column titles", async ({ page }) => {
    await mountDay(page, { ...SNOW_DAY, importPrice: 4.5 });
    await select(page, "10:00");
    const panel = inspector(page).locator(".metrics-section", { hasText: "Selected slot" });
    // The selection's grid group holds only its price.
    await expect(panel.locator(".ledger-group[data-group=grid] .metric-label", { hasText: "Import price" })).toHaveCount(1);
    await expect(panel.locator(".ledger-group[data-group=grid] .ledger-column")).toHaveCount(2);
    for (const column of await panel.locator(".ledger-group[data-group=grid] .ledger-column").all()) await expect(column).toBeHidden();
    for (const column of await panel.locator(".ledger-group[data-group=solar] .ledger-column").all()) await expect(column).toBeVisible();
});

test("opening the raw row shows the line before each correction, closing it hides them", async ({ page }) => {
    await mountDay(page, SNOW_DAY);
    const tile = totalsTile(page);
    await expect(lines(page)).toHaveCount(0);

    await open(tile);
    await expect(lines(page)).toHaveCount(3);
    expect(await lines(page).evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-correction-line"))))
        .toEqual(["raw", "profiled", "snowAware"]);
    for (const line of await lines(page).all()) await expect(line).toHaveAttribute("stroke-dasharray", "4 3");
    await expect(inspector(page).locator("helman-solar-day-chart:not([overlay]) .correction-legend"))
        .toHaveText(/Raw forecast.*After slots.*After snow/);

    await open(tile);
    await expect(row(tile, "raw")).toHaveAttribute("aria-expanded", "false");
    await expect(row(tile, "slots")).toHaveCount(0);
    await expect(lines(page)).toHaveCount(0);
    await expect(inspector(page).locator("helman-solar-day-chart:not([overlay]) .correction-legend")).toHaveCount(0);
});

test("without snow the after-snow line is not drawn", async ({ page }) => {
    await mountDay(page, CLEAR_DAY);
    await open(totalsTile(page));
    expect(await lines(page).evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-correction-line"))))
        .toEqual(["raw", "profiled"]);
    await expect(inspector(page).locator("helman-solar-day-chart:not([overlay]) .correction-legend")).not.toContainText("After snow");
});

test("the selected-slot panel shows the same rows for the selection", async ({ page }) => {
    await mountDay(page, SNOW_DAY);
    await select(page, "10:00");
    const panel = inspector(page).locator(".metrics-section", { hasText: "Selected slot" });
    const tile = panel.locator("[data-corrections]");
    await expect(tile).toHaveCount(1);
    await expect(chip(tile, "raw")).toHaveText("400 Wh");
    // The slot diagnostics come with the opened corrections, the factor after the production.
    await expect(panel.locator(".metric-label", { hasText: "Factor" })).toHaveCount(0);
    await open(tile);
    await expect(change(tile, "slots")).toHaveText(/^−20 Wh\s*−5 %$/);
    await expect(change(tile, "snow")).toHaveText(/^−190 Wh\s*−50 %$/);
    await expect(change(tile, "live")).toHaveText(/^−20 Wh\s*−11 %$/);
    await expect(lines(page)).toHaveCount(3);
    const labels = await panel.locator(".ledger-group[data-group=solar] > .metric-card .metric-label").allTextContents();
    expect(labels.map((label) => label.trim())).toEqual(["Production", "Correction impact", "Factor"]);
});

test("on a wide card the groups sit side by side, every chip one width, the corrections lined up", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await mountDay(page, SNOW_DAY);
    await open(totalsTile(page));
    const boxes = await Promise.all(["solar", "grid", "home"].map(async (key) => (await group(page, key).boundingBox())!));
    for (const box of boxes) expect(box.y).toBeCloseTo(boxes[0].y, 0);
    expect(boxes[1].x).toBeGreaterThan(boxes[0].x + boxes[0].width);
    expect(boxes[2].x).toBeGreaterThan(boxes[1].x + boxes[1].width);
    // The solar group is the widest, for the corrections' column.
    expect(boxes[0].width).toBeGreaterThan(boxes[1].width);
    const widths = await inspector(page).locator(".metrics-section", { hasText: "Daily totals" }).locator(".metric-chip")
        .evaluateAll((chips) => chips.map((chip) => Math.round(chip.getBoundingClientRect().width)));
    expect(widths.length).toBeGreaterThan(7);
    expect(new Set(widths)).toEqual(new Set([92]));
    // The column titles share the group's heading row, over their own column.
    const head = group(page, "grid").locator(".ledger-head");
    const [name, actual] = [(await head.locator(".ledger-name").boundingBox())!, (await head.locator(".ledger-column").first().boundingBox())!];
    expect(actual.y + actual.height / 2).toBeCloseTo(name.y + name.height / 2, 0);
    const gridChip = (await group(page, "grid").locator(".metric-chip").first().boundingBox())!;
    expect(gridChip.x + gridChip.width).toBeCloseTo(actual.x + actual.width, 0);
    // Down the solar group, every forecast chip ends under the forecast title,
    // and every change under the correction title.
    const solar = group(page, "solar");
    const right = async (locator: Locator) => { const box = (await locator.boundingBox())!; return box.x + box.width; };
    const forecastTitle = await right(solar.locator(".ledger-head.lead .ledger-column").last());
    const production = solar.locator(".metric-card", { hasText: "Production" }).locator(".metric-chip").last();
    for (const forecast of [chip(totalsTile(page), "raw"), chip(totalsTile(page), "slots"), chip(totalsTile(page), "live"), production]) {
        expect(await right(forecast)).toBeCloseTo(forecastTitle, 0);
    }
    const correctionTitle = await right(solar.locator(".ledger-column.correction"));
    for (const layer of ["raw", "slots", "snow", "live"]) expect(await right(change(totalsTile(page), layer))).toBeCloseTo(correctionTitle, 0);
});

test("on a phone the groups stack, the chips narrow and the rows fit", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await mountDay(page, SNOW_DAY);
    const [solar, grid, home] = await Promise.all(["solar", "grid", "home"].map(async (key) => (await group(page, key).boundingBox())!));
    expect(grid.y).toBeGreaterThan(solar.y + solar.height - 1);
    expect(home.y).toBeGreaterThan(grid.y + grid.height - 1);
    expect(grid.x).toBeCloseTo(solar.x, 0);
    expect(grid.width).toBeCloseTo(solar.width, 0);
    expect(Math.round((await group(page, "home").locator(".metric-chip").first().boundingBox())!.width)).toBe(80);
    const tile = totalsTile(page);
    await open(tile);
    expect(Math.round((await chip(tile, "snow").boundingBox())!.width)).toBe(80);
    // Nothing spills out of a row or the group.
    expect(await tile.locator(".row").evaluateAll((rows) => rows.filter((el) => el.scrollWidth > el.clientWidth).length)).toBe(0);
    for (const layer of ["raw", "slots", "snow", "live"]) {
        const box = (await row(tile, layer).boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(solar.x + solar.width);
        expect((await change(tile, layer).boundingBox())!.height).toBeLessThan(24);
    }
});

test("on a light theme the pale layers' % takes a darker ink", async ({ page }) => {
    await mountDay(page, SNOW_DAY);
    const tile = totalsTile(page);
    await open(tile);
    const ink = () => change(tile, "snow").locator(".pct").evaluate((el) => getComputedStyle(el).color);
    await page.evaluate(() => { document.documentElement.style.colorScheme = "light"; });
    expect(await ink()).toBe("rgb(14, 116, 144)");
    await page.evaluate(() => { document.documentElement.style.colorScheme = "dark"; });
    expect(await ink()).toBe("rgb(127, 216, 240)");
});

test("the D view sums the corrections over the buckets that recorded every layer", async ({ page }) => {
    await loadCardBundle(page);
    await mountAggregateInspector(page);
    await clickStop(page, STOP_MONTH_VIEW);
    const panel = inspector(page).locator(".metrics-section", { hasText: "Span totals" });
    const tile = panel.locator("[data-corrections]");
    await expect(tile).toHaveCount(1);
    // The span's head: the corrections' columns, then the measured production's.
    await expect(panel.locator(".ledger-group[data-group=solar] .ledger-head.sub .ledger-column")).toHaveText(["Actual"]);
    // Collapsed, then opened by the raw row, though the chart has no lines to switch.
    await expect(row(tile, "slots")).toHaveCount(0);
    await open(tile);
    await expect(change(tile, "slots")).toHaveText(/−5 %$/);
    await expect(change(tile, "snow")).toHaveText("±0");
    await expect(change(tile, "live")).toHaveText(/−10 %$/);
    // The first bucket predates the layers: left out, and marked.
    const mark = row(tile, "raw").locator(".incomplete-mark");
    await expect(mark).toHaveCount(1);
    // ... as is the second, which recorded them for part of its hours only.
    expect(await mark.getAttribute("title")).toMatch(/^incomplete: 2 of \d+ columns/);
});

/** The wrapper card against the fake backend, with `config`. */
async function mountCard(page: Page, config: Record<string, unknown>): Promise<string[]> {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("about:blank");
    await loadBundle(page, "helman-solar-inspector-card");
    await installFakeHass(page, { pillDays: 4 });
    await page.evaluate((cfg) => {
        const card = document.createElement("helman-solar-inspector-card") as HTMLElement &
            { setConfig: (config: unknown) => void; hass: unknown };
        card.setConfig({ type: "custom:helman-solar-inspector-card", ...cfg });
        card.hass = (window as unknown as { __fakeHass: unknown }).__fakeHass;
        document.body.appendChild(card);
    }, config);
    await page.waitForFunction(() => (window as unknown as { __pendingInspector: () => number }).__pendingInspector() === 1);
    await page.evaluate(() => (window as unknown as { __releaseInspector: () => void }).__releaseInspector());
    await page.locator("helman-solar-inspector-card helman-solar-inspector .metrics-section").first().waitFor();
    return errors;
}

const cardTile = (page: Page) => page.locator("helman-solar-inspector-card helman-solar-inspector [data-corrections]");

test("the corrections show whatever chart_series lists, and only hide_corrections hides them", async ({ page }) => {
    await mountCard(page, { chart_series: ["actual", "corrected"] });
    await expect(cardTile(page)).toHaveCount(1);

    await mountCard(page, { chart_series: ["houseForecast", "houseActual"] });
    await expect(cardTile(page)).toHaveCount(1);

    await mountCard(page, { hide_corrections: true });
    await expect(cardTile(page)).toHaveCount(0);
    // The solar group heads its plain actual and forecast columns again.
    const solar = page.locator("helman-solar-inspector-card helman-solar-inspector .ledger-group[data-group=solar]").first();
    await expect(solar.locator(".ledger-head")).toHaveCount(1);
    await expect(solar.locator(".ledger-head .ledger-column")).toHaveText(["Actual", "Forecast"]);
});

test("a chart_series that still lists raw loads without error", async ({ page }) => {
    const errors = await mountCard(page, { chart_series: ["actual", "corrected", "raw"] });
    await expect(cardTile(page)).toHaveCount(1);
    await expect(page.locator("helman-solar-inspector-card helman-solar-inspector .metric-label", { hasText: "Production" })).toHaveCount(1);
    expect(errors).toEqual([]);
});

test("a chart_series of only raw reads as unset, not as no series", async ({ page }) => {
    await mountCard(page, { chart_series: ["raw"] });
    const labels = page.locator("helman-solar-inspector-card helman-solar-inspector .metric-label");
    await expect(labels.filter({ hasText: "Production" })).toHaveCount(1);
    expect(await page.evaluate(() => (document.querySelector("helman-solar-inspector-card")?.shadowRoot
        ?.querySelector("helman-solar-inspector") as unknown as { _isSeriesEnabled: (s: string) => boolean })
        ._isSeriesEnabled("houseForecast"))).toBe(true);
});

test("show_bias_ratio: true opens with the corrections open and the lines drawn", async ({ page }) => {
    await mountCard(page, { show_bias_ratio: true });
    await expect(cardTile(page).first().locator("[data-layer=raw]")).toHaveAttribute("aria-expanded", "true");
    await expect(cardTile(page).first().locator("[data-layer=live]")).toHaveCount(1);
    await expect(page.locator("helman-solar-inspector-card helman-solar-day-chart:not([overlay]) [data-correction-line=raw]")).toHaveCount(1);
});
