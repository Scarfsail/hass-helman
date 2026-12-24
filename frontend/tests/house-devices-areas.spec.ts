import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountSimpleCard, prepareNodeDetailPage, treeNode } from "./support/node-detail-harness";
import { treePayload, uiConfig } from "./support/payload-builders";

/**
 * The house section grouped by Home Assistant areas (#922).
 *
 * Every device counts once: in the area its own consumption counts in, under
 * Shared between areas, or under No area. In each other area it serves it is
 * listed as a reference, a muted row the area's total leaves out. The totals of
 * all the groups therefore add up to the top-level devices, without the house's
 * own untracked row.
 */

const AREAS = {
    attic: { area_id: "attic", name: "Attic", icon: null },
    bedroom: { area_id: "bedroom", name: "Bedroom", icon: "mdi:bed" },
    living: { area_id: "living", name: "Living room", icon: null },
};

interface NodeOptions {
    /** The one area its own consumption counts in. */
    counted?: string;
    children?: unknown[];
    unmeasured?: boolean;
}

function node(id: string, powerValue: number, areaIds: string[], { counted, children = [], unmeasured = false }: NodeOptions = {}) {
    return {
        id, name: id, groups: {}, offInModes: [], areaIds, countedAreaId: counted ?? null, children,
        valueType: "default", isSource: false, isUnmeasured: unmeasured, powerValue,
        historyBuckets: 3, powerHistory: [powerValue, powerValue], sourcePowerHistory: [],
    };
}

/** What a parent's meter reads beyond its children, a row of its own that never leaves the parent. */
const remainder = (powerValue: number) => node("Not measured", powerValue, [], { unmeasured: true });

const DEVICES = [
    // Shared. Two of its children serve the very same areas and one serves fewer.
    node("Sockets", 1000, ["living", "bedroom"], { children: [
        node("Purifier", 100, ["bedroom", "living"]),
        node("Lamp", 200, ["living"], { counted: "living" }),
        remainder(700),
    ] }),
    // Shared by three, over a child shared by two of them.
    node("Lights", 600, ["living", "bedroom", "attic"], { children: [node("Strip", 150, ["living", "bedroom"]), remainder(450)] }),
    // Its rest counts in one of its two areas.
    node("Heating", 300, ["living", "bedroom"], { counted: "living", children: [node("Valve", 50, ["bedroom"], { counted: "bedroom" })] }),
    // Its only area is its child's, and nobody said where the rest is.
    node("Breaker", 80, ["bedroom"], { children: [node("Charger", 30, ["bedroom"], { counted: "bedroom" })] }),
    node("Pump", 40, []),
    node("Untracked", 25, [], { unmeasured: true }),
];

async function mountSection(page: Page, { areas = AREAS as object | null, devices = DEVICES as unknown[], ...flags } = {}): Promise<void> {
    await loadBundle(page, "helman-house-devices-section");
    await page.evaluate(async ({ areas, devices, flags }) => {
        const el = document.createElement("helman-house-devices-section") as any;
        el.hass = { states: {}, language: "en", locale: { language: "en" }, areas };
        el.devices = devices;
        el.historyBuckets = 3;
        el.uiConfig = { device_groupings: [{ id: "floors", name: "Floors", groups: [] }] };
        Object.assign(el, flags);
        document.body.appendChild(el);
        await el.updateComplete;
    }, { areas, devices, flags });
}

/** A listed group's own row. */
const groupRow = (page: Page, name: string) => page.locator(".house-section > helman-tree-item-list > .container > helman-tree-item")
    .filter({ has: page.locator(":scope > .device > .row .deviceName", { hasText: name }) });
const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** Each listed group: its name, total and second line, the members it counts and the references under them. */
const groups = (page: Page) => page.evaluate(() => {
    const el = document.querySelector("helman-house-devices-section") as any;
    return el.shadowRoot.querySelector("helman-tree-item-list").devices.map((group: any) => ({
        name: group.name,
        power: group.powerValue,
        note: group.note,
        counts: group.children.filter((child: any) => !child.isReference).map((child: any) => [child.name, child.powerValue]),
        references: group.children.filter((child: any) => child.isReference).map((child: any) => [child.name, child.note]),
    }));
});

test("the areas and the shared and unassigned devices add up to the top-level devices", async ({ page }) => {
    await mountSection(page);
    // After the user's own groupings.
    await expect(page.locator("button.chip:not(.show-toggle)")).toHaveText(["Floors", "Areas"]);
    await chip(page, "Areas").click();

    const listed = await groups(page);
    const byName = Object.fromEntries(listed.map(({ name, ...group }: any) => [name, group]));
    expect(byName).toEqual({
        "Attic": {
            power: 0, note: "+ 450 W shared", counts: [],
            references: [["Lights", "Shared with Living room, Bedroom, not in this total"]],
        },
        "Bedroom": {
            // The sockets less their lamp (with the purifier inside), the lights less their strip, and the strip.
            power: 80, note: "+ 1.4 kW shared", counts: [["Valve", 50], ["Charger", 30]],
            references: [
                ["Sockets", "Shared with Living room, not in this total"],
                ["Lights", "Shared with Living room, Attic, not in this total"],
                ["Heating", "Counted in Living room"],
                ["Breaker", "Not counted in any area"],
                ["Strip", "Shared with Living room, not in this total"],
            ],
        },
        "Living room": {
            power: 450, note: "+ 1.4 kW shared", counts: [["Heating", 250], ["Lamp", 200]],
            references: [
                ["Sockets", "Shared with Bedroom, not in this total"],
                ["Lights", "Shared with Bedroom, Attic, not in this total"],
                ["Strip", "Shared with Bedroom, not in this total"],
            ],
        },
        "Shared between areas": {
            power: 1400, note: undefined, counts: [["Sockets", 800], ["Lights", 450], ["Strip", 150]], references: [],
        },
        "No area": { power: 90, note: undefined, counts: [["Breaker", 50], ["Pump", 40]], references: [] },
    });
    // The top-level devices without the untracked row.
    expect(listed.reduce((sum: number, { power }: any) => sum + power, 0)).toBe(1000 + 600 + 300 + 80 + 40);
});

test("a reference row comes last, without a share, and a shared row names its areas", async ({ page }) => {
    await mountSection(page);
    await chip(page, "Areas").click();
    const members = (name: string) => groupRow(page, name).locator("helman-tree-item-list helman-tree-item");

    await expect(groupRow(page, "Bedroom").locator(".deviceNote")).toHaveText("+ 1.4 kW shared");
    await groupRow(page, "Bedroom").locator(".childrenToggle").click();
    // The references draw more power than what counts here, and still follow it.
    await expect(members("Bedroom").locator(".deviceName")).toContainText(["Valve", "Charger", "Breaker", "Heating"]);
    await expect(members("Bedroom").filter({ hasText: "Charger" }).locator(".powerPercentages")).toHaveText("38%");
    const reference = members("Bedroom").filter({ hasText: "Heating" });
    await expect(reference.locator(".deviceContent.reference")).toHaveCount(1);
    await expect(reference.locator(".powerPercentages")).toHaveCount(0);

    await groupRow(page, "Shared between areas").locator(".childrenToggle").first().click();
    await expect(members("Shared between areas").filter({ hasText: "Sockets" }).locator(".deviceNote").first())
        .toHaveText("Living room, Bedroom");
});

test("empty areas and No area follow their settings", async ({ page }) => {
    const devices = [node("Heater", 300, ["living"], { counted: "living" }), node("Pump", 40, [])];
    await mountSection(page, { devices });
    await chip(page, "Areas").click();
    expect((await groups(page)).map(({ name }: any) => name)).toEqual(["Living room", "No area"]);

    await page.evaluate(() => Object.assign(document.querySelector("helman-house-devices-section") as any, { showEmptyGroups: true, showOthersGroup: false }));
    await expect.poll(async () => (await groups(page)).map(({ name }: any) => name)).toEqual(["Attic", "Bedroom", "Living room"]);
});

test("there is no Areas chip while no device serves an area", async ({ page }) => {
    await mountSection(page, { devices: [node("Pump", 40, [])] });
    await expect(page.locator("button.chip:not(.show-toggle)")).toHaveText(["Floors"]);
});

test("the areas' names arrive after the first draw", async ({ page }) => {
    await mountSection(page, { areas: null, devices: [node("Heater", 300, ["living"], { counted: "living" })] });
    await chip(page, "Areas").click();
    expect((await groups(page)).map(({ name }: any) => name)).toEqual(["living"]);

    await page.evaluate((areas) => {
        const el = document.querySelector("helman-house-devices-section") as any;
        el.hass = { ...el.hass, areas };
    }, AREAS);
    await expect.poll(async () => (await groups(page)).map(({ name }: any) => name)).toEqual(["Living room"]);
});

test("a detail opened from a reference or a shared row lists every subdevice", async ({ page }) => {
    const device = (id: string, name: string, overrides = {}) =>
        treeNode({ id, displayName: name, powerSensorId: `sensor.${id}`, energyEntityId: `sensor.${id}_energy`, ...overrides });
    const tree = treePayload({
        sources: [treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" })],
        consumers: [treeNode({
            id: "house", displayName: "House", powerSensorId: "sensor.house",
            children: [device("sockets", "Sockets", {
                areaIds: ["living", "bedroom"],
                children: [
                    device("lamp", "Lamp", { areaIds: ["living"], countedAreaId: "living" }),
                    device("radio", "Radio", { areaIds: ["bedroom"], countedAreaId: "bedroom" }),
                ],
            })],
        })],
        uiConfig: uiConfig(),
    });
    await prepareNodeDetailPage(page);
    await page.evaluate(({ tree, areas }) => {
        const watts = (value: string) => window.__nodeDetailState(value, "W");
        window.__configureNodeDetail({
            tree,
            states: { "sensor.solar": watts("0"), "sensor.house": watts("900"), "sensor.sockets": watts("300"), "sensor.lamp": watts("100"), "sensor.radio": watts("50") },
            hass: { user: { is_admin: false }, areas },
            replies: { "helman/get_device_stats": null, "recorder/statistic_during_period": { change: 1 } },
        });
    }, { tree, areas: AREAS });
    await mountSimpleCard(page, undefined, "helman-card");
    await chip(page, "Areas").click();

    for (const [group, kind] of [["Bedroom", ".reference"], ["Shared between areas", ":not(.reference)"]]) {
        const row = groupRow(page, group);
        await row.locator(".childrenToggle").first().click();
        await row.locator(`helman-tree-item .deviceContent${kind} .deviceName`, { hasText: "Sockets" }).click();
        await expect(page.locator("node-detail-dialog [slot=headerTitle]")).toHaveText("Sockets");
        await expect(page.locator("helman-subdevice-list .user-row .user-name")).toHaveText(["Lamp", "Radio", "Not measured"]);
        await page.locator("node-detail-dialog ha-dialog").evaluate((dialog: any) => dialog.close());
        await expect(page.locator("node-detail-dialog")).toHaveCount(0);
    }
});
