import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountInspector } from "./support/inspector";

/** A slot kept out of training because snow lay on the panels is labelled so in the inspector's chart (#798). */

async function mount(page: Page): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");
    await mountInspector(page, {
        day: {
            date: "2026-11-10",
            status: "applied",
            effectiveVariant: "adjusted",
            range: { minDate: "2026-11-10", maxDate: "2026-11-10" },
            series: {
                raw: [{ slot: "10:00", valueWh: 300 }, { slot: "11:00", valueWh: 300 }],
                corrected: [{ slot: "10:00", valueWh: 300 }, { slot: "11:00", valueWh: 300 }],
                // A snow slot and three others in the 10:00 hour, none in the 11:00 hour.
                invalidated: ["10:00", "10:15", "10:30", "10:45", "11:00", "11:15", "11:30", "11:45"].map((slot) =>
                    slot === "10:00" ? { slot, valueWh: 10, reason: "snow" } : { slot, valueWh: 50 }),
            },
            totals: { rawWh: 600, correctedWh: 600, actualWh: 230 },
            availability: { hasProfile: true },
        },
    });
}

test("a slot holding a snow episode's slot is labelled snow, the others keep their label", async ({ page }) => {
    await mount(page);
    // Drawn at the default 30-minute slots: the 10:00 one is labelled by its snow slot.
    const titles = page.locator("helman-solar-inspector helman-solar-day-chart circle > title");
    await expect(titles).toHaveText([
        "excluded from training: snow on the panels",
        "excluded from training: battery full + export disabled",
        "excluded from training: battery full + export disabled",
        "excluded from training: battery full + export disabled",
    ]);
});
