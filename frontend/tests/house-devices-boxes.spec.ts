import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";

/**
 * The house section grouped by distribution boxes (#928).
 *
 * Every top-level device is in one box, whole, so each watt counts once. The
 * boxes keep their chain order although the devices are sorted by power, and
 * the devices in none come last.
 */

const BOXES = [
    { id: "garage", name: null, areaId: "garage", fedBy: "utility", backedUp: true },
    { id: "cellar", name: "Cellar box", areaId: null, fedBy: "grid_line", backedUp: false },
    { id: "utility", name: null, areaId: "utility", fedBy: "backup_line", backedUp: true },
];

function node(id: string, powerValue: number | undefined, box: string | null, children: unknown[] = [], unmeasured = false) {
    const history = powerValue === undefined ? [] : [powerValue / 2, powerValue];
    return {
        id, name: id, groups: {}, offInModes: [], areaIds: [], countedAreaId: null, distributionBoxId: box, children,
        valueType: "default", isSource: false, isUnmeasured: unmeasured, powerValue,
        powerSensorId: powerValue === undefined ? null : `sensor.${id.toLowerCase().replace(/ /g, "_")}`,
        childrenCollapsed: true, historyBuckets: 2, powerHistory: history,
        sourcePowerHistory: history.map((power) => ({ grid: { power, color: "#4488ff" } })),
    };
}

const DEVICES = [
    node("Lights", 30, "utility"),
    // Its own meter counts, with the child that has one too.
    node("Sockets", 200, "utility", [node("TV", 120, null), node("Not measured", 80, null, [], true)]),
    // No power sensor, so what is under it counts, at any level.
    node("Panel", undefined, "garage", [node("Hub", undefined, null, [node("Saw", 40, null)]), node("Gate", 5, null)]),
    node("Heat pump", 900, null),
    node("Freezer", 60, "gone"),
    node("Untracked", 25, null, [], true),
];

async function mountSection(page: Page, boxes: unknown[], flags: Record<string, unknown> = {}): Promise<void> {
    await loadBundle(page, "helman-house-devices-section");
    await page.evaluate(async ({ boxes, devices, flags }) => {
        const el = document.createElement("helman-house-devices-section") as any;
        const area = (area_id: string, name: string) => ({ area_id, name, icon: null });
        el.hass = {
            states: {}, language: "en", locale: { language: "en" },
            areas: { garage: area("garage", "Garage"), utility: area("utility", "Utility room") },
        };
        el.devices = devices;
        el.historyBuckets = 2;
        el.uiConfig = { device_groupings: [], distribution_boxes: boxes };
        Object.assign(el, flags);
        document.body.appendChild(el);
        await el.updateComplete;
    }, { boxes, devices: DEVICES, flags });
}

const chip = (page: Page) => page.getByRole("button", { name: "Distribution boxes", exact: true });

/** The drawn groups in order: the name, then the watts now and one bucket ago. */
const groups = (page: Page) => page.evaluate(() => {
    const list = (document.querySelector("helman-house-devices-section") as any).shadowRoot.querySelector("helman-tree-item-list");
    return [...list.shadowRoot.querySelectorAll("helman-tree-item")].map(({ device }: any) =>
        [device.name, device.powerValue, device.powerHistory.at(-2) ?? 0]);
});

test("each device counts once in its box, in chain order with the unplaced last", async ({ page }) => {
    await mountSection(page, BOXES);
    await chip(page).click();

    const drawn = await groups(page);
    expect(drawn).toEqual([
        ["Utility room, backed up", 230, 115],
        ["Garage, backed up", 45, 22.5],
        ["No distribution box", 960, 480],
    ]);
    // The top-level devices' total, the one without a sensor by what is under it.
    expect(drawn.reduce((sum, [, watts]) => sum + watts, 0)).toBe(30 + 200 + 40 + 5 + 900 + 60);

    // The devices in a box are still sorted, and one without a sensor shows what it counts with.
    const utility = page.locator("helman-tree-item").filter({ has: page.locator(":scope > .device > .row .deviceName", { hasText: "Utility room" }) });
    await utility.locator(".childrenToggle").first().click();
    await expect(utility.locator(".childrenContainer helman-tree-item .deviceName")).toHaveText(["Sockets", "Lights"]);
    const garage = page.locator("helman-tree-item").filter({ has: page.locator(":scope > .device > .row .deviceName", { hasText: "Garage" }) });
    await garage.locator(".childrenToggle").first().click();
    await expect(garage.locator(".childrenContainer helman-tree-item .powerValue")).toHaveText(/^\s*45\s*W\s*$/);
});

test("empty boxes and the devices in none follow the card's options", async ({ page }) => {
    await mountSection(page, BOXES, { showEmptyGroups: true, showOthersGroup: false });
    await chip(page).click();
    expect((await groups(page)).map(([name]) => name)).toEqual(["Cellar box", "Utility room, backed up", "Garage, backed up"]);
});

test("there is no Distribution boxes chip without a box", async ({ page }) => {
    await mountSection(page, []);
    await expect(page.locator("helman-tree-item").first()).toBeVisible();
    await expect(chip(page)).toHaveCount(0);
});
