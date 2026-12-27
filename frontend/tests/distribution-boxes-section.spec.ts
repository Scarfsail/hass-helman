import { test, expect, type Locator, type Page } from "@playwright/test";
import {
    convertGroupingToBoxes,
    draftDistributionBoxes,
    pruneBreakerSettings,
    removeDistributionBox,
    suggestBreakers,
} from "../cards/shared/config/distribution-boxes";
import type { JsonObject } from "../cards/shared/config/types";
import type { ConfigEditorPanel } from "./support/elements";
import { deviceCard, dropMember, mountConfigEditor, openDeviceRow, openEditorTab, openSectionCard } from "./support/config-editor";
import { configDoc } from "./support/payload-builders";

/**
 * The Devices tab's Distribution boxes section and a device's "Breaker and
 * distribution box" row (#928).
 *
 * A box is a card under the one that feeds it, with the top-level devices whose
 * breaker sits in it. What would break a saved config is a device or a box that
 * names a box that is gone, or one of the three keys where the backend refuses
 * it, so removing strips and saving prunes.
 */

const metered = (id: string, name: string, extra: JsonObject = {}): JsonObject => ({
    id, name, consumption: { energy_entity_id: `sensor.${id}_energy`, power_entity_id: `sensor.${id}_power` }, ...extra,
});

const BOXES = [
    { id: "shed" },
    { id: "utility_backup", area: "utility", fed_by: "backup_line" },
    { id: "utility_grid", area: "utility", fed_by: "grid_line" },
    { id: "garage_backup", area: "garage", fed_by: "utility_backup" },
];
const CONSUMERS = [
    metered("lights", "Rear lights", { distribution_box: "utility_backup", breaker: true, room_circuit: ["lights"] }),
    metered("sockets", "Kitchen sockets", { distribution_box: "utility_backup", breaker: true, room_circuit: ["sockets"] }),
    metered("aircon", "Air conditioning", {
        distribution_box: "utility_grid", breaker: true,
        children: [{ id: "bedroom_unit", name: "Bedroom unit", controls: { switch: { entity_id: "switch.bedroom_unit" } } }],
    }),
    metered("charger", "Car charger", { breaker: false }),
];
const GROUPING = {
    id: "breakers",
    name: "Breaker boxes",
    groups: [{ id: "utility", name: "Utility", short_name: "U" }, { id: "grid_line", name: "Grid", short_name: "G" }],
};
const AREAS = Object.fromEntries([["utility", "Utility room"], ["garage", "Garage"], ["attic", "Attic"]]
    .map(([area_id, name]) => [area_id, { area_id, name, icon: null }]));

async function mountEditor(page: Page, devices: JsonObject = { distribution_boxes: BOXES, consumers: CONSUMERS }): Promise<void> {
    await mountConfigEditor(page, {
        config: configDoc({ devices }),
        hass: { areas: AREAS },
        replies: () => {
            (window as any).__saved = [];
            return {
                "helman/save_config": async (request: any) => {
                    (window as any).__saved.push(JSON.parse(JSON.stringify(request.config)));
                    return { success: true, validation: { valid: true, errors: [], warnings: [] }, reloadStarted: false };
                },
            };
        },
    });
    await openEditorTab(page, "Devices");
    for (const label of ["Distribution boxes", "Consumers"]) await openSectionCard(page, label);
    // Every removal asks first; the tests answer yes.
    page.on("dialog", (dialog) => void dialog.accept());
}

/** Put a card in YAML mode, as its toggle does; a bare element stands in for Home Assistant's editor. */
async function openYaml(page: Page, card: Locator): Promise<Locator> {
    await page.evaluate(() => {
        if (!customElements.get("ha-yaml-editor")) customElements.define("ha-yaml-editor", class extends HTMLElement {});
    });
    await card.locator(":scope > summary").getByRole("button", { name: "YAML" }).click();
    await expect(card.locator("ha-yaml-editor")).toHaveCount(1);
    return card.locator("ha-yaml-editor");
}

const panel = (page: Page) => page.locator("helman-config-editor-panel");
const sectionCard = (page: Page, label: string) => panel(page).locator("details.section-card", {
    has: page.locator(":scope > summary .section-summary-label", { hasText: label }),
});
const section = (page: Page) => sectionCard(page, "Distribution boxes");
const box = (page: Page, id: string) => section(page).locator(`.distribution-box[data-box-id="${id}"]`);
const fedBy = (page: Page, id: string) => box(page, id).getByRole("combobox", { name: "Fed by" });
const draft = (page: Page): Promise<any> => page.evaluate(() =>
    ((document.querySelector("helman-config-editor-panel") as ConfigEditorPanel).draftConfig as any).devices);

/** The boxes as listed: each one's name, indented by its depth. */
const listed = (page: Page) => section(page).locator(".distribution-box").evaluateAll((cards) => cards.map((card) => {
    const name = card.querySelector<HTMLInputElement>(".box-name-input")!;
    return "  ".repeat(Number((card as HTMLElement).style.getPropertyValue("--box-depth"))) + (name.value || name.placeholder);
}));
/** Each lane's chips, by box id; `""` is Not in a box. */
const lanes = (page: Page) => section(page).locator(".group-members").evaluateAll((found) => Object.fromEntries(found.map((lane) => [
    (lane as HTMLElement).dataset.groupId,
    [...lane.querySelectorAll<HTMLElement>(".member-chip")].map((chip) => chip.dataset.deviceId),
])));

test("a box is listed under the one that feeds it, named by its area and line", async ({ page }) => {
    await mountEditor(page);

    await expect(section(page).locator(":scope > summary")).toContainText("4 boxes · 3 breakers · 2 room circuits");
    expect(await listed(page)).toEqual(["shed", "Utility room, backed up", "  Garage, backed up", "Utility room, grid only"]);
    const [shed, garage] = await Promise.all(["shed", "garage_backup"].map(async (id) => (await box(page, id).boundingBox())!.x));
    expect(garage).toBeGreaterThan(shed);
    expect(await lanes(page)).toEqual({
        shed: [], utility_backup: ["lights", "sockets"], garage_backup: [], utility_grid: ["aircon"], "": ["charger"],
    });
    // Only top-level devices; an icon for what a breaker powers, and a dashed chip for no breaker.
    await expect(section(page).getByRole("button", { name: "Rear lights Lights" })).toHaveCount(1);
    await expect(section(page).locator(".member-chip.lacking")).toHaveText(["Car charger"]);

    const name = box(page, "garage_backup").getByRole("textbox", { name: "Name" });
    await name.fill("Garage box");
    await name.dispatchEvent("change");
    expect(await listed(page)).toContain("  Garage box");
    expect((await draft(page)).distribution_boxes[3].name).toBe("Garage box");
});

test("a device dragged to another box moves only there, and closes the devices' YAML first", async ({ page }) => {
    await mountEditor(page);
    const yaml = await openYaml(page, sectionCard(page, "Consumers"));

    await dropMember(section(page), "lights", "garage_backup");
    await expect.poll(() => lanes(page)).toEqual({
        shed: [], utility_backup: ["sockets"], garage_backup: ["lights"], utility_grid: ["aircon"], "": ["charger"],
    });
    await expect(yaml).toHaveCount(0);
    expect((await draft(page)).consumers[0]).toEqual({ ...CONSUMERS[0], distribution_box: "garage_backup" });

    await dropMember(section(page), "lights", "");
    await expect.poll(async () => "distribution_box" in (await draft(page)).consumers[0]).toBe(false);
});

for (const { action, broken, boxes, act } of [
    { action: "dragging a device", broken: "Consumers", boxes: [{ id: "shed" }], act: (page: Page) => dropMember(section(page), "oven", "shed") },
    { action: "tapping a device", broken: "tv", boxes: [{ id: "shed" }], act: (page: Page) => section(page).locator('.member-chip[data-device-id="oven"]').click() },
    { action: "removing a box", broken: "tv", boxes: [{ id: "shed" }], act: (page: Page) => section(page).locator(".remove-box").click() },
    { action: "suggesting breakers", broken: "tv", boxes: [{ id: "shed" }], act: (page: Page) => section(page).locator(".suggest-breakers").click() },
    { action: "converting a grouping", broken: "Distribution boxes", boxes: [], act: (page: Page) => panel(page).locator(".use-as-boxes").click() },
]) {
    test(`${action} changes nothing while the YAML of ${broken} has an error`, async ({ page }) => {
        await mountEditor(page, {
            distribution_boxes: boxes,
            groupings: [GROUPING],
            consumers: [metered("oven", "Breaker oven", { groups: { breakers: "utility" } }), metered("tv", "TV")],
        });
        await openSectionCard(page, "Groupings and phases");
        await panel(page).locator('details.more-row[data-row="grouping:breakers"]').evaluate((details) => ((details as HTMLDetailsElement).open = true));
        const card = broken === "tv" ? deviceCard(panel(page), "tv") : sectionCard(page, broken);
        const yaml = await openYaml(page, card);
        await yaml.evaluate((editor) => editor.dispatchEvent(new CustomEvent("value-changed", {
            detail: { isValid: false, errorMsg: "Broken YAML" }, bubbles: true, composed: true,
        })));
        await expect(card).toContainText("Broken YAML");
        const before = await draft(page);

        await act(page);
        await expect(panel(page)).toContainText("Fix the errors in the open YAML first.");
        await expect(yaml).toHaveCount(1);
        await expect(card).toContainText("Broken YAML");
        expect(await draft(page)).toEqual(before);
    });
}

test("the order, the indent and the labels follow Fed by, which never offers a loop", async ({ page }) => {
    await mountEditor(page);
    await expect(fedBy(page, "utility_backup").locator("option")).toHaveText([
        "Fed by: not set", "Fed by: Backup line", "Fed by: Grid line", "Fed by: shed", "Fed by: Utility room, grid only",
    ]);

    await fedBy(page, "garage_backup").selectOption("utility_grid");
    await expect.poll(() => listed(page)).toEqual(["shed", "Utility room, backed up", "Utility room, grid only", "  Garage, grid only"]);

    await fedBy(page, "utility_grid").selectOption("shed");
    await expect.poll(() => listed(page)).toEqual(["shed", "  Utility room", "    Garage", "Utility room, backed up"]);
    // Neither the box itself nor one it feeds, at any level.
    await expect(fedBy(page, "shed").locator("option")).toHaveText([
        "Fed by: not set", "Fed by: Backup line", "Fed by: Grid line", "Fed by: Utility room, backed up",
    ]);

    await box(page, "utility_grid").getByRole("combobox", { name: "Area" }).selectOption({ label: "Attic" });
    await fedBy(page, "shed").selectOption("backup_line");
    await expect.poll(() => listed(page)).toEqual(["shed", "  Attic, backed up", "    Garage, backed up", "Utility room, backed up"]);
});

test("a loop written in YAML still lists its boxes and can be broken", async ({ page }) => {
    await mountEditor(page, { distribution_boxes: [{ id: "a", fed_by: "b" }, { id: "b", fed_by: "a" }], consumers: [] });
    expect(await listed(page)).toEqual(["a", "  b"]);
    await expect(fedBy(page, "a").locator("option:checked")).toHaveText("Fed by: b");
    await fedBy(page, "a").selectOption("grid_line");
    expect((await draft(page)).distribution_boxes).toEqual([{ id: "a", fed_by: "grid_line" }, { id: "b", fed_by: "a" }]);
});

test("an added box gets an id of its own, and a removed one leaves its devices and the boxes it fed", async ({ page }) => {
    await mountEditor(page);
    for (let added = 0; added < 2; added++) await section(page).locator(".add-box").click();
    expect((await draft(page)).distribution_boxes.slice(4)).toEqual([{ id: "box" }, { id: "box_2" }]);

    await box(page, "utility_backup").getByRole("button", { name: "Remove distribution box" }).click();
    const devices = await draft(page);
    expect(devices.distribution_boxes[2]).toEqual({ id: "garage_backup", area: "garage" });
    expect(devices.consumers.map((device: any) => device.distribution_box)).toEqual([undefined, undefined, "utility_grid", undefined]);
});

test("removeDistributionBox: an id that is still another box's or a line's keeps its references", () => {
    for (const id of ["utility", "backup_line"]) {
        const boxes = [{ id: "utility" }, { id: "garage", fed_by: id }];
        const consumers = [{ id: "lights", distribution_box: "utility" }];
        const config: any = { devices: { distribution_boxes: [...boxes, { id, fed_by: "grid_line" }], consumers } };
        removeDistributionBox(config, draftDistributionBoxes(config)[2]);
        expect(config.devices).toEqual({ distribution_boxes: boxes, consumers });
    }
});

test("draftDistributionBoxes: a line feeds from nothing, even where a box has its name", () => {
    const boxes = draftDistributionBoxes({ devices: { distribution_boxes: [
        { id: "backup_line", fed_by: "grid_line" }, { id: "utility", fed_by: "backup_line" },
    ] } });
    expect(boxes[1].backedUp).toBe(true);
});

test("a tapped chip opens the device at its breaker, which the row edits", async ({ page }) => {
    // The charger's box is gone, as after an edit in YAML.
    const charger = { ...CONSUMERS[3], distribution_box: "gone" };
    await mountEditor(page, { distribution_boxes: BOXES, consumers: [...CONSUMERS.slice(0, 3), charger] });
    // Hidden twice: by the filter, and in a folded section.
    await panel(page).getByRole("button", { name: "Schedulable", exact: true }).click();
    await sectionCard(page, "Consumers").evaluate((details) => ((details as HTMLDetailsElement).open = false));
    await section(page).locator('.member-chip[data-device-id="charger"]').click();

    const row = deviceCard(panel(page), "charger").locator('details.more-row[data-row="breaker"]');
    await expect(row).toHaveJSProperty("open", true);
    await expect(row).toBeInViewport();
    const summary = row.locator(".more-row-summary");
    // Only a breaker has a room circuit.
    await expect(summary).toHaveText("gone");
    await expect(row.getByRole("button", { name: "Lights" })).toHaveCount(0);

    const select = row.getByRole("combobox", { name: "Distribution box" });
    await expect(select.locator("option")).toHaveText([
        "No distribution box", "shed", "Utility room, backed up", "Garage, backed up", "Utility room, grid only", "gone",
    ]);
    await expect(select).toHaveValue("gone");
    const stored = async () => (await draft(page)).consumers[3];
    await select.selectOption({ label: "No distribution box" });
    expect(await stored()).toEqual(CONSUMERS[3]);
    await expect(summary).toHaveText("No distribution box");
    await expect(select.locator("option")).toHaveCount(5);
    await select.selectOption({ label: "Garage, backed up" });
    await row.locator(".toggle-row-title").click();
    for (const name of ["Sockets", "Lights"]) await row.getByRole("button", { name }).click();
    await expect(summary).toHaveText("Garage, backed up · Breaker · Lights · Sockets");
    expect(await stored()).toEqual({ ...CONSUMERS[3], distribution_box: "garage_backup", breaker: true, room_circuit: ["lights", "sockets"] });

    for (const name of ["Sockets", "Lights"]) await row.getByRole("button", { name }).click();
    expect(await stored()).not.toHaveProperty("room_circuit");
    // Off is stored, so that it is not suggested again.
    await row.locator(".toggle-row-title").click();
    expect((await stored()).breaker).toBe(false);
});

test("a device under another shows its box, and its own settings go at save", async ({ page }) => {
    await mountEditor(page);
    const unit = await openDeviceRow(deviceCard(panel(page), "bedroom_unit"), "breaker");
    await expect(unit.locator("input")).toHaveValue("From Air conditioning: Utility room, grid only");
    await expect(unit.locator("select, .toggle-row")).toHaveCount(0);

    const parent = await openDeviceRow(deviceCard(panel(page), "lights"), "parent");
    await parent.locator("select").selectOption({ label: "Air conditioning" });
    await expect.poll(() => lanes(page)).toMatchObject({ utility_backup: ["sockets"], utility_grid: ["aircon"] });
    await panel(page).getByRole("button", { name: "Save and reload" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__saved.length)).toBe(1);
    const saved = await page.evaluate(() => (window as any).__saved[0].devices.consumers);
    expect(saved.find(({ id }: any) => id === "aircon").children[1]).toEqual(metered("lights", "Rear lights"));
});

test("pruneBreakerSettings: only a top-level breaker keeps a room circuit", () => {
    const keys = { distribution_box: "utility", breaker: true, room_circuit: ["lights"] };
    const config: any = { devices: { consumers: [
        { id: "top", ...keys, children: [{ id: "child", ...keys }] },
        { id: "plain", ...keys, breaker: false },
    ] } };
    pruneBreakerSettings(config);
    expect(config.devices.consumers).toEqual([
        { id: "top", ...keys, children: [{ id: "child" }] },
        { id: "plain", distribution_box: "utility", breaker: false },
    ]);
});

test("a grouping turns into boxes and stays, with every device's groups", async ({ page }) => {
    const consumers = [
        metered("lights", "Rear lights", { groups: { breakers: "utility" }, children: [metered("lamp", "Lamp", { groups: { breakers: "grid_line" } })] }),
        metered("hob", "Hob", { groups: { breakers: "grid_line" } }),
        metered("pump", "Pump", { groups: { other: "utility" } }),
    ];
    await mountEditor(page, { groupings: [GROUPING], consumers });
    await openSectionCard(page, "Groupings and phases");
    const grouping = sectionCard(page, "Groupings and phases").locator('details.more-row[data-row="grouping:breakers"]');
    await grouping.evaluate((details) => ((details as HTMLDetailsElement).open = true));
    await grouping.getByRole("button", { name: "Use as distribution boxes" }).click();

    expect(await listed(page)).toEqual(["Utility", "Grid"]);
    expect(await draft(page)).toEqual({
        groupings: [GROUPING],
        distribution_boxes: [{ id: "utility", name: "Utility" }, { id: "grid_line_2", name: "Grid" }],
        consumers: [{ ...consumers[0], distribution_box: "utility" }, { ...consumers[1], distribution_box: "grid_line_2" }, consumers[2]],
    });
    // Offered only while there are no boxes.
    await expect(grouping.locator(".use-as-boxes")).toHaveCount(0);
});

test("convertGroupingToBoxes: a group without a name gives a box without one", () => {
    const config: any = { devices: { consumers: [] } };
    convertGroupingToBoxes(config, { id: "breakers", groups: [{ id: "utility", name: " " }] });
    expect(config.devices.distribution_boxes).toEqual([{ id: "utility" }]);
});

test("convertGroupingToBoxes: a group named like a line does not take another group's id", () => {
    const config: any = { devices: { consumers: [] } };
    convertGroupingToBoxes(config, { id: "breakers", groups: ["backup_line", "backup_line_2"].map((id) => ({ id, name: id })) });
    expect(config.devices.distribution_boxes.map(({ id }: any) => id)).toEqual(["backup_line_3", "backup_line_2"]);
});

test("suggestBreakers: reads the name and the switch in both languages, where nobody decided", () => {
    const cases: [string, string | undefined, object, object][] = [
        ["Breaker kitchen sockets", undefined, {}, { breaker: true, room_circuit: ["sockets"] }],
        ["Outdoor", "switch.breaker_outdoor_lights", {}, { breaker: true, room_circuit: ["lights"] }],
        ["Breaker outlets and lights", undefined, {}, { breaker: true, room_circuit: ["lights", "sockets"] }],
        ["Jistič Světla ložnice", undefined, {}, { breaker: true, room_circuit: ["lights"] }],
        ["Dílna", "switch.jistic_zasuvky_dilna", {}, { breaker: true, room_circuit: ["sockets"] }],
        ["JISTIČ ZÁSUVKA", undefined, {}, { breaker: true, room_circuit: ["sockets"] }],
        ["Breaker oven", undefined, {}, { breaker: true }],
        ["Bedside light", "switch.bedside_light", {}, {}],
        ["Breaker garage", undefined, { breaker: false }, { breaker: false }],
        ["Breaker attic lights", undefined, { breaker: true }, { breaker: true }],
    ];
    const device = ([name, entity_id]: (typeof cases)[number]) => ({ name, ...(entity_id ? { controls: { switch: { entity_id } } } : {}) });
    const config: any = { devices: { consumers: [
        ...cases.map((row) => ({ ...device(row), ...row[2] })),
        { name: "Panel", breaker: true, children: [{ name: "Breaker lights" }] },
    ] } };

    expect(suggestBreakers(config, (item) => String(item.name))).toBe(7);
    expect(config.devices.consumers.slice(0, -1)).toEqual(cases.map((row) => ({ ...device(row), ...row[3] })));
    expect(config.devices.consumers.at(-1).children).toEqual([{ name: "Breaker lights" }]);
    expect(suggestBreakers(config, (item) => String(item.name))).toBe(0);
});

test("suggested breakers are unsaved edits, and the editor says how many", async ({ page }) => {
    await mountEditor(page, { consumers: [metered("oven", "Breaker oven"), metered("tv", "TV")] });
    const suggest = section(page).getByRole("button", { name: "Suggest breakers" });
    await suggest.click();
    await expect(panel(page)).toContainText("1 breaker marked by its name.");
    await expect(panel(page)).toContainText("Unsaved changes");
    expect((await draft(page)).consumers.map((device: any) => device.breaker)).toEqual([true, undefined]);
    // Marking nothing closes no YAML.
    const yaml = await openYaml(page, deviceCard(panel(page), "tv"));
    await suggest.click();
    await expect(panel(page)).toContainText("No other device has the name of a breaker.");
    await expect(yaml).toHaveCount(1);
});
