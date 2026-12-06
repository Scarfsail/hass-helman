import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { priceColumns, type PriceColumn } from "../cards/helman-solar-inspector/inspector-day-model";

/**
 * How the day's two price rails become drawable columns, and how the price strip
 * draws them.
 *
 * The rails come off the inspector day payload rather than the live forecast,
 * which is what lets the strip draw a day that has already elapsed. Each rail
 * arrives as `{slot, value}` on the schedule's 15-minute grid, and the day view
 * buckets both onto the inspector's *current* slot grid (`priceColumns`) so that
 * one cell holds one bar per rail. The strip draws those columns; the inspector's
 * selected-slot tiles quote the same ones.
 *
 * That shared grid is the property worth pinning. Coalescing equal neighbours
 * into natural cells was tried first and is what these tests exist to prevent
 * coming back: it gives each rail its own boundaries, so a window-shaped import
 * rate becomes one cell hours wide while a spot export price stays hourly, and
 * the strip draws a wide backdrop with unrelated bars across it instead of a
 * pair per slot.
 */

const DAY = "2026-07-18";

type RailPoint = { slot: string; value: number };

/** Both rails on the slot grid, the way the day view lays them out. */
function railsFor(rails: { importPrice?: RailPoint[]; exportPrice?: RailPoint[]; slotMinutes?: number }) {
    const slot = rails.slotMinutes ?? 15;
    return {
        importColumns: priceColumns(rails.importPrice ?? [], slot),
        exportColumns: priceColumns(rails.exportPrice ?? [], slot),
    };
}

/** Rail points every 15 minutes across the leading hours, one value per hour. */
function hourlyPoints(values: number[]): RailPoint[] {
    const points: RailPoint[] = [];
    values.forEach((value, hour) => {
        for (let m = 0; m < 60; m += 15) {
            const hh = String(hour).padStart(2, "0");
            const mm = String(m).padStart(2, "0");
            points.push({ slot: `${hh}:${mm}`, value });
        }
    });
    return points;
}

/**
 * Mount the strip with geometry so it actually draws, and read back the rects
 * of the first cell in document order -- which is also paint order, so the
 * first entry is the bar drawn underneath.
 */
async function barsFor(
    page: Page,
    rails: { importPrice?: RailPoint[]; exportPrice?: RailPoint[] },
): Promise<{ fill: string; y: number; height: number; width: number }[]> {
    return page.evaluate(async ({ mounted, day }) => {
        const el = document.createElement("helman-solar-price-strip") as any;
        el.hass = { language: "en", localize: () => "", states: {} };
        el.timeZone = "UTC";
        el.date = day;
        el.slotMinutes = 60;
        el.geometry = { width: 1000, marginLeft: 0, plotWidth: 1000, startMinutes: 0, endMinutes: 60 };
        el.nowMs = Date.parse(`${day}T23:59:00Z`);
        el.importColumns = mounted.importColumns;
        el.exportColumns = mounted.exportColumns;
        el.unit = "CZK/kWh";
        document.body.appendChild(el);
        await el.updateComplete;
        return [...el.shadowRoot.querySelectorAll("rect")]
            .filter((r: any) => /--helman-(grid-|price-negative)/.test(r.style.fill || ""))
            .map((r: any) => ({
                fill: r.style.fill.includes("import")
                    ? "import"
                    : r.style.fill.includes("negative") ? "negative" : "export",
                y: Math.round(parseFloat(r.getAttribute("y"))),
                height: Math.round(parseFloat(r.getAttribute("height"))),
                width: Math.round(parseFloat(r.getAttribute("width"))),
            }));
    }, { mounted: railsFor({ ...rails, slotMinutes: 60 }), day: DAY });
}

/**
 * The labels the strip draws across a whole day on a plot wide enough for all
 * of them, which is where the thinning should be doing nothing at all.
 */
async function dayLabelsFor(
    page: Page,
    rails: { importPrice?: RailPoint[]; exportPrice?: RailPoint[] },
): Promise<string[]> {
    return page.evaluate(async ({ mounted, day }) => {
        const el = document.createElement("helman-solar-price-strip") as any;
        el.hass = { language: "en", localize: () => "", states: {} };
        el.timeZone = "UTC";
        el.date = day;
        el.slotMinutes = 60;
        el.geometry = { width: 2400, marginLeft: 0, plotWidth: 2400, startMinutes: 0, endMinutes: 1440 };
        el.nowMs = Date.parse(`${day}T23:59:00Z`);
        el.importColumns = mounted.importColumns;
        el.exportColumns = mounted.exportColumns;
        el.unit = "CZK/kWh";
        document.body.appendChild(el);
        await el.updateComplete;
        // Column labels only: the axis guides are drawn with the same element
        // and the same formatting, and differ only by being a size larger.
        return [...el.shadowRoot.querySelectorAll('text[font-size="9"]')]
            .map((t: any) => t.textContent.trim());
    }, { mounted: railsFor({ ...rails, slotMinutes: 60 }), day: DAY });
}

/** The value labels the strip drew, in document order. */
async function labelsFor(
    page: Page,
    rails: { importPrice?: RailPoint[]; exportPrice?: RailPoint[] },
): Promise<string[]> {
    return page.evaluate(async ({ mounted, day }) => {
        const el = document.createElement("helman-solar-price-strip") as any;
        el.hass = { language: "en", localize: () => "", states: {} };
        el.timeZone = "UTC";
        el.date = day;
        el.slotMinutes = 60;
        el.geometry = { width: 1000, marginLeft: 0, plotWidth: 1000, startMinutes: 0, endMinutes: 60 };
        el.nowMs = Date.parse(`${day}T23:59:00Z`);
        el.importColumns = mounted.importColumns;
        el.exportColumns = mounted.exportColumns;
        el.unit = "CZK/kWh";
        document.body.appendChild(el);
        await el.updateComplete;
        return [...el.shadowRoot.querySelectorAll("text")].map((t: any) => t.textContent.trim());
    }, { mounted: railsFor({ ...rails, slotMinutes: 60 }), day: DAY });
}

test.describe("price columns", () => {
    test("both rails land on identical cells, whatever their own resolutions", () => {
        // The regression this file exists for. A fixed import window holding all
        // morning and a spot export price moving every quarter-hour must still
        // produce cell-for-cell matching columns, because each cell is split in
        // half to hold one bar from each rail.
        const rails = railsFor({
            importPrice: [
                { slot: "00:00", value: 6 },
                { slot: "00:15", value: 6 },
                { slot: "00:30", value: 6 },
                { slot: "00:45", value: 6 },
            ],
            exportPrice: [
                { slot: "00:00", value: 1 },
                { slot: "00:15", value: 4 },
                { slot: "00:30", value: 2 },
                { slot: "00:45", value: 9 },
            ],
        });

        const spans = (columns: PriceColumn[]) =>
            columns.map((column) => [column.startMinutes, column.endMinutes]);
        expect(spans(rails.importColumns)).toEqual(spans(rails.exportColumns));
        expect(rails.importColumns.map((column) => column.value)).toEqual([6, 6, 6, 6]);
        expect(rails.exportColumns.map((column) => column.value)).toEqual([1, 4, 2, 9]);
    });

    test("an unchanging price is one cell per slot, not one merged column", () => {
        // The old value-driven coalescing collapsed this to a single column
        // running to the end of the day; on the shared grid it stays four cells.
        const rails = railsFor({ exportPrice: hourlyPoints([4]) });

        expect(rails.exportColumns).toEqual([
            { startMinutes: 0, endMinutes: 15, value: 4 },
            { startMinutes: 15, endMinutes: 30, value: 4 },
            { startMinutes: 30, endMinutes: 45, value: 4 },
            { startMinutes: 45, endMinutes: 60, value: 4 },
        ]);
    });

    test("a wider slot width groups the day into fewer, wider cells", () => {
        // Density is the slot-size control's business: the same three hours that
        // draw as twelve pairs at 15 minutes draw as three at 60.
        const rails = railsFor({
            exportPrice: hourlyPoints([2, 5, 3]),
            slotMinutes: 60,
        });

        expect(rails.exportColumns).toEqual([
            { startMinutes: 0, endMinutes: 60, value: 2 },
            { startMinutes: 60, endMinutes: 120, value: 5 },
            { startMinutes: 120, endMinutes: 180, value: 3 },
        ]);
    });

    test("samples sharing a grouped cell average, because a price is a rate", () => {
        // Summing would be wrong here in a way that matters for P2: four
        // quarter-hours at 2 CZK/kWh is an hour at 2, not an hour at 8.
        const rails = railsFor({
            exportPrice: [
                { slot: "00:00", value: 1 },
                { slot: "00:15", value: 2 },
                { slot: "00:30", value: 3 },
                { slot: "00:45", value: 6 },
            ],
            slotMinutes: 60,
        });

        expect(rails.exportColumns).toEqual([{ startMinutes: 0, endMinutes: 60, value: 3 }]);
    });

    test("the last cell of the day is clamped to midnight", () => {
        const rails = railsFor({
            exportPrice: [{ slot: "23:45", value: 5 }],
        });

        expect(rails.exportColumns).toEqual([
            { startMinutes: 1425, endMinutes: 1440, value: 5 },
        ]);
    });

    test("one rail alone still lays out, and the other comes back empty", () => {
        // A setup with no sell-price entity configured: the import rail draws and
        // nothing throws over the missing export side.
        const rails = railsFor({
            importPrice: [{ slot: "06:00", value: 5 }],
        });

        expect(rails.importColumns).toEqual([
            { startMinutes: 360, endMinutes: 375, value: 5 },
        ]);
        expect(rails.exportColumns).toEqual([]);
    });

    test("malformed slot labels are left out", () => {
        const rails = railsFor({
            exportPrice: [
                { slot: "not-a-slot", value: 9 } as unknown as RailPoint,
                { slot: "06:00", value: 1 },
                { slot: "25:00", value: 9 },
            ],
        });

        expect(rails.exportColumns).toEqual([
            { startMinutes: 360, endMinutes: 375, value: 1 },
        ]);
    });
});

test.describe("the price strip", () => {
    test.beforeEach(async ({ page }) => {
        await loadBundle(page, "helman-solar-price-strip");
    });

    test("a cell is one full-width column, not two half-width ones", async ({ page }) => {
        const bars = await barsFor(page, {
            importPrice: [{ slot: "00:00", value: 7.2 }],
            exportPrice: [{ slot: "00:00", value: 5.8 }],
        });

        expect(bars).toHaveLength(2);
        // Both span the whole cell; neither is halved to sit beside the other.
        expect(bars[0].width).toBe(bars[1].width);
        expect(bars[0].width).toBeGreaterThan(900);
    });

    for (const c of [
        // The rule: the outer bar covers exactly the spread, in the colour of
        // the side paying it, stacked on the nearer rate rather than painted
        // under it, so two translucent fills never blend. Import is the outer
        // rate here, so import comes first.
        { title: "the rate further from zero is drawn as the spread past the nearer one", importRate: 7.2, exportRate: 5.8, fills: ["import", "export"] },
        { title: "when export is the higher rate the spread swaps colour", importRate: 7.2, exportRate: 8.1, fills: ["export", "import"] },
        // Both draw adverse, so the ordering is what carries the meaning: the
        // nearer one against the axis, the further one past it.
        { title: "two negative rates still spread by distance from zero", importRate: -1, exportRate: -3, fills: ["negative", "negative"] },
        // Each on its own side, both starting from the zero line.
        { title: "rates of opposite sign each run from zero", importRate: 7.3, exportRate: -0.3, fills: ["import", "negative"] },
        // No spread to show: one bar from zero, and no sliver of the other on it.
        { title: "equal rates draw one bar, not a spread", importRate: 3, exportRate: 3, fills: ["export"] },
    ]) {
        test(c.title, async ({ page }) => {
            const bars = await barsFor(page, {
                importPrice: [{ slot: "00:00", value: c.importRate }],
                exportPrice: [{ slot: "00:00", value: c.exportRate }],
            });

            expect(bars.map((b) => b.fill)).toEqual(c.fills);
            // The two meet at one line and never overlap.
            const [a, b] = [...bars].sort((x, y) => x.y - y.y);
            if (b) expect(Math.abs(a.y + a.height - b.y)).toBeLessThanOrEqual(1);
        });
    }

    test("a negative rate takes the adverse colour, not its side's", async ({ page }) => {
        // A price that has gone upside down is worth seeing before the
        // direction it was flowing in, so the flow colour gives way.
        const bars = await barsFor(page, {
            importPrice: [{ slot: "00:00", value: 7.3 }],
            exportPrice: [{ slot: "00:00", value: -0.3 }],
        });

        expect(bars.map((b) => b.fill)).toEqual(["import", "negative"]);
    });

    test("a small negative rate gets a band of its own, not a hairline", async ({ page }) => {
        // Scaling both sides by one shared maximum drew a lone -0.3 beside a 7.3
        // as something too small to see or label.
        const bars = await barsFor(page, {
            importPrice: [{ slot: "00:00", value: 7.3 }],
            exportPrice: [{ slot: "00:00", value: -0.3 }],
        });

        const negative = bars.find((b) => b.fill === "negative")!;
        expect(negative.height).toBeGreaterThan(8);
    });

    test("every rate keeps a label, however short its bar", async ({ page }) => {
        const labels = await labelsFor(page, {
            importPrice: [{ slot: "00:00", value: 7.3 }],
            exportPrice: [{ slot: "00:00", value: -0.3 }],
        });

        expect(labels).toContain("7.3");
        expect(labels).toContain("-0.3");
    });

    /**
     * A repeat is a repeat of the whole column, not of its outer rate.
     *
     * Keyed on the outer rate alone -- usually the import one -- a day on a
     * fixed tariff read as one long repeat and drew a single label at midnight,
     * while the export rate beside it swung all day with nothing written on it.
     */
    test("a flat import rate does not silence a fluctuating export one", async ({ page }) => {
        const hours = Array.from({ length: 24 }, (_, hour) => hour);
        const labels = await dayLabelsFor(page, {
            importPrice: hours.map((hour) => ({ slot: `${String(hour).padStart(2, "0")}:00`, value: 6 })),
            exportPrice: hours.map((hour) => ({
                slot: `${String(hour).padStart(2, "0")}:00`,
                value: Number((1 + (hour % 7) * 0.4).toFixed(1)),
            })),
        });

        // Every hour's export rate is written, and the flat import rate is
        // written beside each of them -- the column moved, so it is a reading.
        for (const hour of hours) {
            expect(labels, `hour ${hour}`).toContain((1 + (hour % 7) * 0.4).toFixed(2));
        }
        expect(labels.filter((label) => label === "6.00").length).toBe(24);
    });

    test("a cell with only one rate still draws its column", async ({ page }) => {
        const bars = await barsFor(page, {
            importPrice: [{ slot: "00:00", value: 4.4 }],
        });

        expect(bars.map((b) => b.fill)).toEqual(["import"]);
    });
});
