import { test, expect, type Page } from "@playwright/test";
import type { ConfigEditorPanel } from "./support/elements";
import { configDoc, treeNode, treePayload } from "./support/payload-builders";
import { deviceCard, mountConfigEditor, openDeviceRow, openEditorTab, openSectionCard } from "./support/config-editor";

/**
 * A device's Areas row in its own editor (#922).
 *
 * What the saved device tree says comes from Home Assistant is locked, each
 * area with the children that serve it. The user adds areas (`extra_areas`),
 * also those already there, which then stay without the child (#924), and on a
 * parent picks the one its meter's rest counts in (`rest_area`).
 */

const GATE = {
    id: "gate",
    name: "Gate",
    consumption: { energy_entity_id: "sensor.gate_energy" },
    children: [{ id: "camera", name: "Camera", controls: { switch: { entity_id: "switch.camera" } } }],
};
const LAMP = { id: "lamp", name: "Lamp", consumption: { energy_entity_id: "sensor.lamp_energy" }, extra_areas: ["gone"], rest_area: "gone" };
/** Not in the saved tree, so without a node. */
const NEW_DEVICES = [["heater", "gone"], ["pump", "yard"]].map(([id, rest_area]) => ({ id, name: id, rest_area }));

const AREAS = Object.fromEntries([["driveway", "Driveway"], ["yard", "Yard"], ["garage", "Garage"]]
    .map(([area_id, name]) => [area_id, { area_id, name, icon: null }]));

/** The saved tree, with the gate's camera in `areaId` and the lamp in `lampArea`, if any. */
const savedTree = (areaId: string, lampArea?: string) => treePayload({
    consumers: [treeNode({
        id: "house",
        children: [
            treeNode({
                id: "sensor.gate_energy", displayName: "Gate", deviceId: "gate", areaIds: [areaId], derivedAreaIds: [areaId],
                children: [treeNode({ id: "camera", displayName: "Camera", deviceId: "camera", areaIds: [areaId], derivedAreaIds: [areaId], countedAreaId: areaId })],
            }),
            treeNode({ id: "sensor.lamp_energy", displayName: "Lamp", deviceId: "lamp", ...(lampArea ? { areaIds: [lampArea], derivedAreaIds: [lampArea] } : {}) }),
        ],
    })],
});

async function mountEditor(page: Page, { treeFails = false, lampArea }: { treeFails?: boolean; lampArea?: string } = {}): Promise<void> {
    await mountConfigEditor(page, {
        config: configDoc({ devices: { consumers: [GATE, LAMP, ...NEW_DEVICES] } }),
        hass: { areas: AREAS },
        arg: treeFails ? null : savedTree("driveway", lampArea),
        replies: (tree) => ({ "helman/get_device_tree": tree ?? new Error("not ready") }),
    });
    await openEditorTab(page, "Devices");
    await openSectionCard(page, "Consumers");
}

const panel = (page: Page) => page.locator("helman-config-editor-panel");
const areasRow = (page: Page, id: string) => openDeviceRow(deviceCard(panel(page), id), "areas");
/** What `helman/get_device_tree` answers from now on. */
const serveTree = (page: Page, tree: unknown) => page.evaluate((tree) =>
    window.__setMockReply((document.querySelector("helman-config-editor-panel") as any).hass, "helman/get_device_tree", tree), tree);
/** The device as the draft has it. */
const draft = (page: Page, index: number) => page.evaluate((index) =>
    ((document.querySelector("helman-config-editor-panel") as ConfigEditorPanel).draftConfig as any).devices.consumers[index], index);

test("areas from Home Assistant are locked, and the user adds and removes others", async ({ page }) => {
    await mountEditor(page);
    const row = await areasRow(page, "gate");
    const chips = row.locator(".area-chip");
    const summary = row.locator(":scope > summary .more-row-summary");
    await expect(chips).toHaveText(["Driveway · Camera"]);
    await expect(row.locator(".chip-remove")).toHaveCount(0);
    await expect(summary).toHaveText("Driveway");

    const add = row.getByRole("combobox", { name: "Add area" });
    // Those not added yet, by name.
    await expect(add.locator("option")).toHaveText(["+ Add area", "Driveway · already from Camera", "Garage", "Yard"]);
    await add.selectOption({ label: "Yard" });
    await add.selectOption({ label: "Garage" });
    await expect(summary).toHaveText("Driveway, Yard, Garage");
    expect((await draft(page, 0)).extra_areas).toEqual(["yard", "garage"]);

    await row.getByRole("button", { name: "Remove Yard" }).click();
    await expect(chips).toHaveText(["Driveway · Camera", "Garage"]);
    expect((await draft(page, 0)).extra_areas).toEqual(["garage"]);
    await row.getByRole("button", { name: "Remove Garage" }).click();
    await expect(chips).toHaveText(["Driveway · Camera"]);
    expect(await draft(page, 0)).not.toHaveProperty("extra_areas");
});

test("an area a sub-device has can be added too, and stays when the sub-device leaves it", async ({ page }) => {
    await mountEditor(page);
    const row = await areasRow(page, "gate");
    const chips = row.locator(".area-chip");
    const add = row.getByRole("combobox", { name: "Add area" });
    const summary = row.locator(":scope > summary .more-row-summary");
    await add.selectOption("driveway");
    await expect(chips).toHaveText(["Driveway · Camera", "Driveway · also from Camera"]);
    await expect(summary).toHaveText("Driveway");
    expect((await draft(page, 0)).extra_areas).toEqual(["driveway"]);
    await expect(add.locator("option")).toHaveText(["+ Add area", "Garage", "Yard"]);

    await row.getByRole("button", { name: "Remove Driveway" }).click();
    await expect(chips).toHaveText(["Driveway · Camera"]);
    await add.selectOption("driveway");

    await serveTree(page, savedTree("yard"));
    await page.evaluate(() => window.__fireDataChanged("config"));
    await expect(chips).toHaveText(["Yard · Camera", "Driveway"]);
});

test("a device's own area is named after Home Assistant", async ({ page }) => {
    await mountEditor(page, { lampArea: "yard" });
    const row = await areasRow(page, "lamp");
    const add = row.getByRole("combobox", { name: "Add area" });
    await expect(add.locator("option")).toHaveText(["+ Add area", "Driveway", "Garage", "Yard · already in Home Assistant"]);
    await add.selectOption("yard");
    await expect(row.locator(".area-chip")).toHaveText(["Yard", "gone", "Yard · also in Home Assistant"]);
});

test("a parent's rest counts by the rule or in an area it serves", async ({ page }) => {
    await mountEditor(page);
    const row = await areasRow(page, "gate");
    const rest = row.getByRole("combobox", { name: "Count the rest in" });
    await expect(rest.locator("option")).toHaveText(["Automatic", "Driveway"]);

    await rest.selectOption({ label: "Driveway" });
    await expect.poll(async () => (await draft(page, 0)).rest_area).toBe("driveway");
    await rest.selectOption({ label: "Automatic" });
    await expect.poll(async () => "rest_area" in await draft(page, 0)).toBe(false);
});

for (const { picks, shown, stored } of [
    { picks: ["Garage", "Yard"], shown: "Yard", stored: "yard" },
    { picks: ["Yard", "Garage"], shown: "Garage (not used)", stored: "garage" },
]) {
    test(`the rest area shows what is stored when Garage goes after picking ${picks.join(", then ")}`, async ({ page }) => {
        await mountEditor(page);
        const row = await areasRow(page, "gate");
        const add = row.getByRole("combobox", { name: "Add area" });
        const rest = row.getByRole("combobox", { name: "Count the rest in" });
        await add.selectOption({ label: "Garage" });
        await add.selectOption({ label: "Yard" });
        for (const label of picks) await rest.selectOption({ label });

        await row.getByRole("button", { name: "Remove Garage" }).click();
        await expect(rest.locator("option:checked")).toHaveText(shown);
        expect((await draft(page, 0)).rest_area).toBe(stored);
        await add.selectOption({ label: "Garage" });
        await expect(rest.locator("option:checked")).toHaveText(picks[1]);

        await rest.selectOption({ label: "Automatic" });
        await expect.poll(async () => "rest_area" in await draft(page, 0)).toBe(false);
    });
}

test("without a saved node only a deleted rest area is marked as not used", async ({ page }) => {
    await mountEditor(page);
    for (const [id, shown] of [["heater", "gone (not used)"], ["pump", "Yard"]]) {
        const rest = (await areasRow(page, id)).getByRole("combobox", { name: "Count the rest in" });
        await expect(rest.locator("option:checked")).toHaveText(shown);
    }
});

test("the locked areas are read again after a save", async ({ page }) => {
    await mountEditor(page);
    const chips = (await areasRow(page, "gate")).locator(".area-chip");
    await expect(chips).toHaveText(["Driveway · Camera"]);
    await serveTree(page, savedTree("yard"));
    await page.evaluate(() => window.__fireDataChanged("config"));
    await expect(chips).toHaveText(["Yard · Camera"]);
});

test("the locked areas appear after a first read that failed", async ({ page }) => {
    await mountEditor(page, { treeFails: true });
    const row = await areasRow(page, "gate");
    await expect(row.locator(".toggle-row-description").first()).toBeVisible();
    await expect(row.locator(".area-chip")).toHaveCount(0);
    await serveTree(page, savedTree("driveway"));
    await page.evaluate(() => {
        const panel = document.querySelector("helman-config-editor-panel") as any;
        panel.hass = { ...panel.hass };
    });
    await expect(row.locator(".area-chip")).toHaveText(["Driveway · Camera"]);
});

test("a deleted area stays listed by its id until the user removes it", async ({ page }) => {
    await mountEditor(page);
    const row = await areasRow(page, "lamp");
    const rest = row.getByRole("combobox", { name: "Count the rest in" });
    await expect(rest.locator("option:checked")).toHaveText("gone (not used)");
    await row.getByRole("button", { name: "Remove gone" }).click();
    await expect(row.locator(".area-chip")).toHaveCount(0);

    // Nothing hangs under the lamp, so without a stored area there is no rest to place.
    await rest.selectOption({ label: "Automatic" });
    await expect(rest).toHaveCount(0);
    expect(await draft(page, 1)).toEqual({ id: "lamp", name: "Lamp", consumption: LAMP.consumption });
});
