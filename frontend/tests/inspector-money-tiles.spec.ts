import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountInspector } from "./support/inspector";
import { daySeries } from "./support/payload-builders";

/**
 * Which money the three tiles report, and where each figure comes from.
 *
 * The bug this pins: money used to be derived in the card from the *drawn*
 * series — the ones that stop at the slot in progress — while every energy
 * total beside it was summed in Python from the undropped points. On today,
 * mid-slot, the grid tile therefore reported energy the money tiles had already
 * dropped, and the panel contradicted itself.
 *
 * The rule now is one line: each money tile follows the same rule as the energy
 * it sits next to. The daily-totals tiles read the payload's own totals, which
 * count the running slot. The selection tiles sum the drawn series, which stops
 * before it — exactly as the selection's energy figures do.
 */

const DAY = "2026-07-18";

/** One slot's money as the payload carries it: either side may be unpriced. */
type MoneyPoint = { slot: string; cost: number | null; gain: number | null };
type MoneyTotals = { cost: number | null; gain: number | null; net: number | null };

/**
 * Two elapsed slots and one running slot's worth of money, with the running
 * slot present in the totals and absent from the drawn series — the shape the
 * backend serves on today.
 */
const MONEY_ACTUAL: MoneyPoint[] = [
    { slot: "08:00", cost: 2, gain: 0 },
    { slot: "08:15", cost: 3, gain: 1 },
];
const RUNNING_SLOT_COST = 10;
const TOTALS_ACTUAL = { cost: 2 + 3 + RUNNING_SLOT_COST, gain: 1, net: 2 + 3 + RUNNING_SLOT_COST - 1 };

async function mount(
    page: Page,
    overrides: {
        moneyActual?: MoneyPoint[];
        totalsActual?: MoneyTotals | null;
    } = {},
): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");
    await mountInspector(page, {
        day: {
            date: DAY, status: "ok",
            range: { minDate: DAY, maxDate: DAY, isToday: true },
            series: {
                ...daySeries({
                    // A slot only becomes selectable once the impact series names it.
                    impact: () => ({ rawWh: 0, correctedWh: 0, impactWh: 0, factor: 1 }),
                    corrected: () => ({ valueWh: 100 }),
                }),
                moneyActual: overrides.moneyActual ?? MONEY_ACTUAL,
            },
            totals: { moneyActual: overrides.totalsActual === undefined ? TOTALS_ACTUAL : overrides.totalsActual },
            availability: { hasProfile: true },
            priceUnit: "CZK/kWh",
        },
        props: { daylightOnlyDefault: false, slotMinutesDefault: 15 },
        ready: ".metrics-section",
    });
}

/**
 * The actual cell of a money row, in the daily-totals panel or — when `slots`
 * is given — in the selection panel opened on those slots. Empty where the
 * actual is not known: an empty cell, or no row at all.
 */
async function moneyTile(
    page: Page,
    label: string,
    slots: string[] | null = null,
): Promise<string> {
    return page.evaluate(({ wanted, selected }) => {
        const el = document.querySelector("helman-solar-inspector") as any;
        if (selected !== null) {
            el._slotSelection = {
                selectedSlots: selected,
                focusSlot: selected[0],
                anchorSlot: selected[0],
            };
            el.requestUpdate();
        }
        return el.updateComplete.then(() => {
            const sections = [...el.shadowRoot.querySelectorAll(".metrics-section")];
            // The selection panel is rendered above the daily totals, so the
            // day's tiles are always the last section's.
            const section = selected === null
                ? sections[sections.length - 1]
                : sections[0];
            const card = [...section.querySelectorAll(".metric-card")].find(
                (node: Element) => (node.querySelector(".metric-label")?.textContent ?? "").trim() === wanted,
            );
            // The actual column follows the label; the forecast follows it.
            return (card?.querySelector(".metric-label + *")?.textContent ?? "").trim();
        });
    }, { wanted: label, selected: slots });
}

test.describe("solar inspector money tiles", () => {
    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1100, height: 900 });
    });

    test("the day's tiles report the payload's totals, running slot included", async ({ page }) => {
        await mount(page);
        // 15 CZK, not the 5 the drawn series adds up to: the slot in progress
        // counts here exactly as it counts in gridActualWh beside it.
        expect(await moneyTile(page, "Import cost")).toBe("15.00 CZK");
        expect(await moneyTile(page, "Export gain")).toBe("1.00 CZK");
        expect(await moneyTile(page, "Net cost")).toBe("14.00 CZK");
    });

    test("a selection sums the drawn series, stopping where its energy does", async ({ page }) => {
        await mount(page);
        expect(await moneyTile(page, "Import cost", ["08:00", "08:15"])).toBe("5.00 CZK");
        expect(await moneyTile(page, "Import cost", ["08:00"])).toBe("2.00 CZK");
    });

    test("a selection over slots the day never priced reads nothing", async ({ page }) => {
        // Presence is asked of the selection, not the day: an unpriced hour must
        // not inherit the day's total, nor be claimed to have cost nothing.
        await mount(page);
        expect(await moneyTile(page, "Import cost", ["14:00"])).toBe("");
    });

    test("a day that priced nothing shows no figure rather than 0.00", async ({ page }) => {
        // A day past the recorder's reach has real kWh at an unknown rate;
        // "cost 0" would be a claim the data cannot support.
        await mount(page, { moneyActual: [], totalsActual: null });
        expect(await moneyTile(page, "Import cost")).toBe("");
    });

    test("a day priced on one side only leaves that side out, and the net", async ({ page }) => {
        // The reachable case: an import rail filled from the configured
        // windows, an export rail from before the sell-price entity existed.
        // The import bill is real and stands; the exported kWh are real too and
        // their rate is unknown, so the gain shows nothing rather than 0.00 —
        // and the net follows it, since a balance missing one direction is the
        // import bill under another name.
        await mount(page, {
            moneyActual: [
                { slot: "08:00", cost: 2, gain: null },
                { slot: "08:15", cost: 3, gain: null },
            ],
            totalsActual: { cost: 5, gain: null, net: null },
        });
        expect(await moneyTile(page, "Import cost")).toBe("5.00 CZK");
        expect(await moneyTile(page, "Export gain")).toBe("");
        expect(await moneyTile(page, "Net cost")).toBe("");
    });

    test("a selection over one unpriced direction leaves it out too", async ({ page }) => {
        // The selection path asks the same question of its own sum, so the two
        // panels cannot disagree about what is known.
        await mount(page, {
            moneyActual: [
                { slot: "08:00", cost: 2, gain: null },
                { slot: "08:15", cost: 3, gain: null },
            ],
            totalsActual: { cost: 5, gain: null, net: null },
        });
        expect(await moneyTile(page, "Import cost", ["08:00"])).toBe("2.00 CZK");
        expect(await moneyTile(page, "Export gain", ["08:00"])).toBe("");
        expect(await moneyTile(page, "Net cost", ["08:00"])).toBe("");
    });
});
