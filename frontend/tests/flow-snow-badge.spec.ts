import { test, expect, type Page } from "@playwright/test";
import { mountSimpleCard, state } from "./support/node-detail-harness";

/**
 * The snow cover on the power card's solar node (#798): a "❄ N %" badge on
 * the sun, read off `sensor.helman_solar_snow_cover`, only while the cover is
 * above 0.
 */

async function mount(page: Page, cover: string | null): Promise<void> {
    const states: Record<string, unknown> = {
        "sensor.solar": state("1300", "W"),
        "sensor.grid": state("-300", "W"),
        "sensor.battery": state("0", "W"),
        "sensor.house": state("1000", "W"),
    };
    if (cover !== null) states["sensor.helman_solar_snow_cover"] = state(cover, "%");
    await mountSimpleCard(page, { states }, "helman-card");
    await expect(page.locator("helman-card helman-tree-item-icon simple-card-solar").first()).toBeVisible();
}

const badge = (page: Page) => page.locator("helman-card helman-tree-item-icon [data-snow-badge]");

test("the solar node carries the snow cover on its sun during snow", async ({ page }) => {
    await mount(page, "67.4");
    await expect(badge(page)).toHaveText("❄67%");
});

test("the solar node has no snow badge at 0 % cover", async ({ page }) => {
    await mount(page, "0.0");
    await expect(badge(page)).toHaveCount(0);
});

test("the solar node has no snow badge while snow cover is off", async ({ page }) => {
    await mount(page, null);
    await expect(badge(page)).toHaveCount(0);
});
