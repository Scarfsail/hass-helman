import { test, expect, type Page } from "@playwright/test";

import { HA_DIALOG_STUB } from "./support/ha-dialog-stub";
import { loadBundle, nextFrame } from "./support/card-page";
import { cardTree, treeNode, treePayload, uiConfig } from "./support/payload-builders";

/**
 * `helman-entity-detail` is how another dashboard's card opens a Helman device
 * detail by entity id instead of HA's more-info.
 *
 * Its static `entityIds` lists the entities that open a detail: a config
 * device's switch, cover, power sensor, meter and climate entity, and nothing
 * of the rows that are not devices -- the house, the sources root, the unmeasured
 * remainder. Mounted with one of them it opens that device's detail; closing it
 * fires a non-bubbling `closed`. An entity that no longer maps to a device gets
 * HA's more-info, then `closed`. Mounted with `node` it opens that energy
 * node's detail; one the config does not have gets `closed` alone.
 */

const TREE = treePayload({
    sources: [treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" })],
    consumers: [
        treeNode({
            id: "house",
            displayName: "House",
            powerSensorId: "sensor.house",
            children: [
                treeNode({
                    id: "sensor.boiler_energy",
                    displayName: "Boiler",
                    powerSensorId: "sensor.boiler_power",
                    switchEntityId: "switch.boiler",
                    energyEntityId: "sensor.boiler_energy",
                    areaIds: ["cellar", "bedroom"],
                    children: [
                        treeNode({
                            id: "sensor.helman_share_energy_heat_pump",
                            displayName: "Heat pump",
                            powerSensorId: "sensor.helman_share_power_heat_pump",
                            energyEntityId: "sensor.helman_share_energy_heat_pump",
                            switchEntityId: "climate.heat_pump",
                            climateEntityId: "climate.heat_pump",
                            controllableIds: ["heat_pump"],
                            areaIds: ["bedroom"],
                            isEstimated: true,
                        }),
                    ],
                }),
                treeNode({
                    id: "sensor.helman_share_energy_awning",
                    displayName: "Awning",
                    powerSensorId: "sensor.helman_share_power_awning",
                    energyEntityId: "sensor.helman_share_energy_awning",
                    coverEntityId: "cover.awning",
                    areaIds: ["terrace"],
                    isEstimated: true,
                }),
                treeNode({
                    id: "house_unmeasured",
                    displayName: "",
                    powerSensorId: "sensor.house_unmeasured",
                    isUnmeasured: true,
                }),
            ],
        }),
    ],
    uiConfig: uiConfig(),
});

/** Load the bundle with HA's stubs and put a hass answering the tree on `window.__hass`. */
async function setup(page: Page, tree = TREE): Promise<void> {
    await loadBundle(page, "helman-entity-detail");
    await page.addScriptTag({ content: HA_DIALOG_STUB });
    await page.evaluate((tree) => {
        (window as any).loadCardHelpers = async () => ({ createCardElement: () => document.createElement("div") });
        (window as any).__events = [];
        document.addEventListener("hass-more-info", (event: Event) => {
            (window as any).__events.push(`hass-more-info:${(event as CustomEvent).detail?.entityId}`);
        });
        const state = (value: string) => ({ state: value, attributes: {} });
        (window as any).__hass = {
            language: "en",
            locale: { language: "en" },
            config: { time_zone: "UTC" },
            user: { is_admin: false },
            connection: {
                sendMessagePromise: async () => ({}),
                subscribeMessage: window.__mockHass().connection.subscribeMessage,
            },
            states: {
                "sensor.solar": state("0"),
                "sensor.house": state("2000"),
                "sensor.boiler_power": state("1200"),
                "sensor.boiler_energy": state("10"),
                "sensor.helman_share_power_heat_pump": state("300"),
                "sensor.helman_share_power_awning": state("0"),
                "sensor.house_unmeasured": state("500"),
                "switch.boiler": state("on"),
                "cover.awning": state("closed"),
            },
            callWS: window.__mockHass({
                "helman/get_device_tree": async () => tree,
                "helman/get_history": async () => ({ entity_history: {} }),
            }).callWS,
        };
    }, tree);
}

/** Append the element for `target`, recording its `closed` and whether it bubbled to the body. */
async function mount(page: Page, target: { entityId?: string; node?: string }): Promise<void> {
    await page.evaluate((target) => {
        document.body.addEventListener("closed", () => (window as any).__events.push("closed-bubbled"));
        const element = document.createElement("helman-entity-detail") as any;
        element.addEventListener("closed", () => (window as any).__events.push("closed"));
        element.hass = (window as any).__hass;
        Object.assign(element, target);
        document.body.appendChild(element);
    }, target);
}

const dialog = (page: Page) => page.locator("helman-entity-detail node-detail-dialog ha-dialog");
const events = (page: Page) => page.evaluate(() => (window as any).__events as string[]);

test("entityIds lists the config devices' switch, cover, power, energy and climate entities, and nothing else", async ({ page }) => {
    await setup(page);
    const ids = await page.evaluate(async () => {
        const element = customElements.get("helman-entity-detail") as any;
        return [...await element.entityIds((window as any).__hass)].sort();
    });
    expect(ids).toEqual([
        "climate.heat_pump",
        "cover.awning",
        "sensor.boiler_energy",
        "sensor.boiler_power",
        "sensor.helman_share_energy_awning",
        "sensor.helman_share_energy_heat_pump",
        "sensor.helman_share_power_awning",
        "sensor.helman_share_power_heat_pump",
        "switch.boiler",
    ]);
});

test("entityIdsByArea lists one entity per device under each area it serves", async ({ page }) => {
    await setup(page);
    const byArea = await page.evaluate(async () => {
        const element = customElements.get("helman-entity-detail") as any;
        return [...await element.entityIdsByArea((window as any).__hass)];
    });
    expect(byArea).toEqual([
        ["cellar", ["switch.boiler"]],
        ["bedroom", ["switch.boiler", "climate.heat_pump"]],
        ["terrace", ["cover.awning"]],
    ]);
});

/** `electricityTree` for a non-admin, or the message it rejects with. */
const electricityTree = (page: Page, tree: unknown, hass: object = {}): Promise<any> => page.evaluate(async ({ tree, hass }) => {
    const element = customElements.get("helman-entity-detail") as any;
    const full = { ...(window as any).__hass, ...hass };
    window.__setMockReply(full, "helman/get_device_tree", tree ?? new Error("not ready"));
    return element.electricityTree(full).catch((error: Error) => `rejected: ${error.message}`);
}, { tree, hass });

test("electricityTree nests the devices under their boxes, and each opens its own detail", async ({ page }) => {
    const device = (id: string, overrides: Parameters<typeof treeNode>[0] = {}) => treeNode({
        id: `sensor.${id}_energy`, displayName: id, energyEntityId: `sensor.${id}_energy`, ...overrides,
    });
    const tree = treePayload({
        consumers: [treeNode({
            id: "house", powerSensorId: "sensor.house", valueType: "negative", houseModeEntityId: "select.house_mode",
            houseModes: [
                { id: "normal", option: "normal", name: null, icon: null, color: null, ownForecast: true },
                { id: "night", option: "Night", name: "Night", icon: "mdi:weather-night", color: "#1e40af", ownForecast: false },
            ],
            children: [
                device("lights", {
                    switchEntityId: "switch.shared", powerSensorId: "sensor.lights_power", icon: "mdi:lightbulb",
                    distributionBoxId: "garage", isBreaker: true, roomCircuit: ["lights"],
                    areaIds: ["yard"], countedAreaId: "yard", offInModes: ["night"],
                    children: [
                        device("unit", { switchEntityId: "climate.unit", climateEntityId: "climate.unit", isEstimated: true }),
                        treeNode({ id: "lights_unmeasured", isUnmeasured: true, powerSensorId: "sensor.lights_rest" }),
                    ],
                }),
                device("pump", { switchEntityId: "switch.shared" }),
                treeNode({ id: "house_unmeasured", isUnmeasured: true, powerSensorId: "sensor.rest" }),
            ],
        })],
        uiConfig: uiConfig({ distribution_boxes: [
            { id: "garage", name: null, areaId: "garage", fedBy: "utility", backedUp: true },
            { id: "utility", name: "Main", areaId: null, fedBy: "backup_line", backedUp: true },
            { id: "shed", name: null, areaId: "shed", fedBy: null, backedUp: null },
        ] }),
    });
    await setup(page);
    const areas = { garage: { area_id: "garage", name: "Garage" }, shed: { area_id: "shed", name: "Shed" } };
    const result = await electricityTree(page, tree, { areas });

    expect(result).toEqual({
        housePower: { entityId: "sensor.house", sign: -1 },
        houseUnmeasuredPowerEntityId: "sensor.rest",
        houseModeEntityId: "select.house_mode",
        houseModes: [
            { id: "normal", option: "normal", name: "Normal", icon: "mdi:home", color: "var(--helman-house, #a855f7)" },
            { id: "night", option: "Night", name: "Night", icon: "mdi:weather-night", color: "#1e40af" },
        ],
        boxes: [
            { id: "utility", displayName: "Main", areaId: null, fedBy: "backup_line", backedUp: true },
            { id: "garage", displayName: "Garage, backed up", areaId: "garage", fedBy: "utility", backedUp: true },
            { id: "shed", displayName: "Shed", areaId: "shed", fedBy: null, backedUp: null },
        ],
        devices: [
            {
                id: "sensor.lights_energy", name: "lights", icon: "mdi:lightbulb",
                entityIds: ["switch.shared", "sensor.lights_power", "sensor.lights_energy"], detailEntityId: "sensor.lights_power",
                powerEntityId: "sensor.lights_power", unmeasuredPowerEntityId: "sensor.lights_rest", isEstimated: false,
                switchEntityId: "switch.shared", coverEntityId: null, climateEntityId: null,
                areaIds: ["yard"], countedAreaId: "yard",
                boxId: "garage", isBreaker: true, roomCircuit: ["lights"], offInModes: ["night"],
                children: [{
                    id: "sensor.unit_energy", name: "unit", icon: null,
                    entityIds: ["climate.unit", "sensor.unit_energy"], detailEntityId: "climate.unit",
                    powerEntityId: null, unmeasuredPowerEntityId: null, isEstimated: true,
                    switchEntityId: "climate.unit", coverEntityId: null, climateEntityId: "climate.unit",
                    areaIds: [], countedAreaId: null,
                    // The box of the device it is under.
                    boxId: "garage", isBreaker: false, roomCircuit: [], offInModes: [], children: [],
                }],
            },
            expect.objectContaining({ id: "sensor.pump_energy", detailEntityId: "sensor.pump_energy", boxId: null }),
        ],
    });

    const czech = await electricityTree(page, tree, { areas, language: "cs", locale: { language: "cs" } });
    expect(czech.boxes.map(({ displayName }: any) => displayName)).toEqual(["Main", "Garage, zálohovaný", "Shed"]);
    expect(czech.houseModes[0].name).toBe("Normální");

    // The lights and the pump share a switch, and each opens its own detail.
    for (const { detailEntityId } of result.devices) await mount(page, { entityId: detailEntityId });
    await expect.poll(() => dialog(page).evaluateAll((dialogs: any[]) => dialogs.map(({ heading }) => heading))).toEqual(["lights", "pump"]);
});

test("electricityTree is empty without a house, and rejects while the backend is not ready", async ({ page }) => {
    await setup(page);
    expect(await electricityTree(page, treePayload())).toEqual({
        housePower: null, houseUnmeasuredPowerEntityId: null, houseModeEntityId: null, houseModes: [], boxes: [], devices: [],
    });
    expect(await electricityTree(page, null)).toBe("rejected: not ready");
});

test("mounted with a device's switch it opens that device's detail, and closing it fires closed", async ({ page }) => {
    await setup(page);
    await mount(page, { entityId: "switch.boiler" });

    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toHaveJSProperty("heading", "Boiler");

    await dialog(page).evaluate((element: any) => element.close());
    await expect.poll(() => events(page)).toEqual(["closed"]);
    await expect(page.locator("helman-entity-detail node-detail-dialog")).toHaveCount(0);
});

test("a schedule lane's device icon swaps the open detail to that device without firing closed", async ({ page }) => {
    await setup(page);
    await mount(page, { entityId: "switch.boiler" });
    await expect(dialog(page)).toHaveJSProperty("heading", "Boiler");

    await page.locator("helman-entity-detail node-detail-dialog").evaluate((element) => {
        element.dispatchEvent(new CustomEvent("show-controllable-detail", {
            detail: { controllableId: "heat_pump", entityId: "climate.heat_pump" },
            bubbles: true,
            composed: true,
        }));
    });

    await expect(dialog(page)).toHaveJSProperty("heading", "Heat pump");
    expect(await events(page)).toEqual([]);
});

test("an entity that maps to no device gets more-info, then closed", async ({ page }) => {
    await setup(page);
    await mount(page, { entityId: "sensor.house" });

    await expect.poll(() => events(page)).toEqual(["hass-more-info:sensor.house", "closed"]);
    await expect(page.locator("helman-entity-detail node-detail-dialog")).toHaveCount(0);
});

test("a config refresh that removes the open device closes the detail and fires closed", async ({ page }) => {
    await setup(page);
    await mount(page, { entityId: "switch.boiler" });
    await expect(dialog(page)).toBeVisible();

    await page.evaluate((tree) => {
        window.__setMockReply((window as any).__hass, "helman/get_device_tree", tree);
        window.__fireDataChanged("config");
    }, treePayload({ uiConfig: uiConfig() }));

    await expect.poll(() => events(page)).toEqual(["closed"]);
    await expect(page.locator("helman-entity-detail node-detail-dialog")).toHaveCount(0);
});

test("a failed load gets more-info, then closed", async ({ page }) => {
    await setup(page);
    await page.evaluate(() => window.__setMockReply((window as any).__hass, "helman/get_device_tree", new Error("not ready")));
    await mount(page, { entityId: "switch.boiler" });

    await expect.poll(() => events(page)).toEqual(["hass-more-info:switch.boiler", "closed"]);
    await expect(page.locator("helman-entity-detail node-detail-dialog")).toHaveCount(0);
});

for (const [node, heading, other] of [
    ["solar", "Solar", "battery"],
    ["battery", "Battery", "grid"],
    ["grid", "Grid", "house"],
    ["house", "House", "solar"],
] as const) {
    test(`mounted with node "${node}" it opens that node's detail, and only closing it fires closed`, async ({ page }) => {
        await setup(page, cardTree());
        // The node is used instead of the entity.
        await mount(page, { node, entityId: "switch.boiler" });
        await expect(dialog(page)).toBeVisible();
        await expect(dialog(page)).toHaveJSProperty("heading", heading);

        // A hop to another node keeps the detail open.
        await page.locator(`helman-entity-detail node-detail-${node}-content`).evaluate((content, target) => {
            content.dispatchEvent(new CustomEvent("helman-node-detail-request", { detail: { target }, bubbles: true, composed: true }));
        }, other);
        await expect(page.locator(`helman-entity-detail node-detail-${other}-content`)).toBeAttached();
        expect(await events(page)).toEqual([]);

        await dialog(page).evaluate((element: any) => element.close());
        await expect(page.locator("helman-entity-detail node-detail-dialog")).toHaveCount(0);
        await nextFrame(page);
        expect(await events(page)).toEqual(["closed"]);
    });
}

for (const [name, ready] of [["a node the config does not have", true], ["a node after a failed load", false]] as const) {
    test(`${name} fires closed alone, without a dialog`, async ({ page }) => {
        await setup(page);
        if (!ready) await page.evaluate(() => window.__setMockReply((window as any).__hass, "helman/get_device_tree", new Error("not ready")));
        await mount(page, { node: ready ? "battery" : "solar" });
        await expect.poll(() => events(page)).toEqual(["closed"]);
        await nextFrame(page);
        expect(await events(page)).toEqual(["closed"]);
        await expect(page.locator("helman-entity-detail node-detail-dialog")).toHaveCount(0);
    });
}
