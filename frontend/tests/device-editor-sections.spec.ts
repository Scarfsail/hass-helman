import type { ConfigEditorPanel } from "./support/elements";
import type { JsonObject } from "../cards/shared/config/types";
import { configDoc } from "./support/payload-builders";
import { test, expect, type Locator, type Page } from "@playwright/test";

import { HA_DIALOG_STUB } from "./support/ha-dialog-stub";
import { deviceCard, mountConfigEditor, openDeviceRow, openEditorTab, openSectionCard } from "./support/config-editor";
import { loadBundle } from "./support/card-page";

/**
 * An open device's layout (#855).
 *
 * What every device is set up with is open, in one field look, without
 * section boxes; what is set once is folded into "More settings" rows that
 * say what they are set to and open in place. A row holding a validation
 * issue opens by itself; fixing the issue never closes it, and one the reader
 * closes stays closed until a new issue appears in it.
 *
 * The fixture: a generic heater with both meters, a schedulable boiler on
 * history average, an AC breaker whose climate children draw from its meter,
 * and an EV charger with use modes, eco gears and a vehicle.
 */

const HEATER = {
    id: "heater",
    name: "Heater",
    controls: { switch: { entity_id: "switch.heater" } },
    consumption: { energy_entity_id: "sensor.heater_energy", power_entity_id: "sensor.heater_power" },
};

const BOILER = {
    id: "boiler",
    name: "Boiler",
    schedulable: true,
    controls: { switch: { entity_id: "switch.boiler" } },
    consumption: {
        energy_entity_id: "sensor.boiler_energy",
        projection: { strategy: "history_average", hourly_energy_kwh: 2, lookback_days: 30 },
    },
};

const klima = (id: string) => ({
    id,
    kind: "climate",
    schedulable: true,
    controls: { climate: { entity_id: `climate.${id}` } },
    consumption: { projection: { strategy: "fixed", hourly_energy_kwh: 0.5 } },
});

const BREAKER = {
    id: "breaker",
    name: "AC breaker",
    consumption: { energy_entity_id: "sensor.breaker_energy", power_entity_id: "sensor.breaker_power" },
    children: [klima("klima_obyvak"), klima("klima_loznice")],
};

const WALLBOX = {
    id: "wallbox",
    name: "Wallbox",
    kind: "ev_charger",
    schedulable: true,
    consumption: { energy_entity_id: "sensor.wallbox_energy" },
    controls: {
        charge: { entity_id: "switch.wallbox" },
        use_mode: {
            entity_id: "select.wallbox_mode",
            values: { fast: { behavior: "fixed_max_power" }, solar: { behavior: "surplus_aware" } },
        },
        eco_gear: { entity_id: "select.wallbox_gear", values: { "6A": { min_power_kw: 1.4 } } },
    },
    limits: { max_charging_power_kw: 11 },
    vehicles: [
        {
            id: "car",
            name: "Car",
            telemetry: { soc_entity_id: "sensor.car_soc" },
            limits: { battery_capacity_kwh: 60, max_charging_power_kw: 11 },
        },
    ],
};

const VALID = { valid: true, errors: [], warnings: [] };

const INVERTER = {
    controls: {
        mode: {
            entity_id: "select.solax_charger_use_mode",
            options: { normal: "Self Use", stop_export: "Feedin Priority" },
        },
    },
};

type Device = Record<string, any>;

declare global {
    interface Window {
        __sectionsEditorConfig: () => { devices: { consumers: Device[] } };
        __validation: unknown;
    }
}

async function mountEditor(
    page: Page,
    consumers: JsonObject[],
    validation: unknown = VALID,
    inverter: JsonObject | null = null,
): Promise<void> {
    await mountConfigEditor(page, {
        config: configDoc({
            ...(inverter ? { energy_nodes: { inverter } } : {}),
            devices: { consumers },
        }),
        arg: validation,
        replies: (report) => {
            window.__sectionsEditorConfig = () => (document.querySelector("helman-config-editor-panel") as ConfigEditorPanel).draftConfig as any;
            window.__validation = report;
            return {
                "helman/validate_config": async () => window.__validation,
                "helman/inspect_entities": async (request: any) => ({
                    results: (request.targets ?? []).map((target: any) => ({
                        key: target.key,
                        draft: { entityId: null, status: "ok", facts: [] },
                        saved: null,
                    })),
                }),
            };
        },
    });
    await openEditorTab(page, "Devices");
    await openSectionCard(page, "Consumers");
}

/** The labels of a card's open fields, in order, entity pickers included. */
const openFields = (card: Locator) =>
    card.locator(":scope > .appliance-body > .device-form > .field, :scope > .appliance-body > .device-form > helman-entity-group")
        .evaluateAll((fields) =>
            fields.map((field) => {
                const root = field.shadowRoot ?? field;
                return (root.querySelector(".field-label-row label, :scope > label, .toggle-row-title span")?.textContent ?? "").trim();
            }),
        );

/** A card's "More settings" rows, in order: key, title, summary and whether open. */
const rows = (card: Locator) =>
    card.locator(":scope > .appliance-body > .more-settings > details.more-row").evaluateAll((all) =>
        all.map((details) => ({
            row: (details as HTMLElement).dataset.row,
            title: details.querySelector(":scope > summary .more-row-title")?.textContent?.trim(),
            summary: details.querySelector(":scope > summary .more-row-summary")?.textContent?.trim(),
            open: (details as HTMLDetailsElement).open,
        })),
    );

/** The keys of a card's open rows. */
const openRows = async (card: Locator) => (await rows(card)).filter((row) => row.open).map((row) => row.row);

const panel = (page: Page) => page.locator("helman-config-editor-panel");
const card = (page: Page, id: string) => deviceCard(panel(page), id);

async function validate(page: Page, report: unknown): Promise<void> {
    await page.evaluate((next) => (window.__validation = next), report);
    await panel(page).locator(".actions button", { hasText: "Validate" }).click();
}

const issue = (path: string, message: string) => ({ section: "devices", path, code: "x", message });

test("an open device shows each kind's everyday fields, with no section boxes and no helper text", async ({ page }) => {
    await mountEditor(page, [HEATER, BOILER, BREAKER, WALLBOX]);
    await expect(panel(page).locator("details.device-card")).toHaveCount(6);

    const common = ["Name", "Icon", "Kind", "Energy meter entity", "Power entity", "Schedulable"];
    expect(await openFields(card(page, "heater"))).toEqual([...common, "Control type", "Switch, light, fan or media player entity"]);
    expect(await openFields(card(page, "boiler"))).toEqual([
        ...common,
        "Control type",
        "Switch, light, fan or media player entity",
        "Consumption estimate",
        "Fallback hourly energy kWh",
        "History lookback days",
    ]);
    expect(await openFields(card(page, "klima_obyvak"))).toEqual([
        ...common,
        "Climate entity",
        "Consumption estimate",
        "Average hourly energy kWh",
    ]);
    expect(await openFields(card(page, "wallbox"))).toEqual([
        ...common,
        "Charge switch entity",
        "Max charging power kW",
        "Use mode entity",
        "Eco gear entity",
    ]);
    await expect(card(page, "wallbox").locator(":scope > .appliance-body > .vehicles .nested-card")).toHaveCount(1);

    await expect(panel(page).locator("details.device-card details.section-card")).toHaveCount(0);
    await expect(panel(page).locator("details.device-card .helper")).toHaveCount(0);
});

test("the header names the id and kind, and the profile when one is set", async ({ page }) => {
    await mountEditor(page, [HEATER, { ...WALLBOX, profile: { id: "solax_ev_charger" } }]);
    await expect(card(page, "heater").locator(".device-subtitle > span")).toHaveText("heater · Generic");
    // The profile list is the backend's; with none known the id stays unnamed.
    await expect(card(page, "wallbox").locator(".device-subtitle > span")).toHaveText("wallbox · EV charger");
    // The Id's ? sits on the header, and opens help without folding the card.
    await card(page, "heater").locator(".device-subtitle .help-btn").click();
    await expect(panel(page).locator(".help-dialog")).toContainText("Id");
    await expect(card(page, "heater")).not.toHaveAttribute("open", "");
    await expect(panel(page).locator("input.device-id")).toHaveCount(0);
});

test("More settings folds what is set once, each row saying what it is set to", async ({ page }) => {
    await mountEditor(page, [HEATER, BREAKER, WALLBOX]);
    const custom = { row: "profile", title: "Hardware profile", summary: "Custom", open: false };
    const topLevel = { row: "parent", title: "Parent device", summary: "None (top level)", open: false };
    const modes = { row: "house_modes", title: "House modes", summary: "no modes", open: false };
    const ungrouped = { row: "groups", title: "Groups and phase", summary: "Unassigned · no groups", open: false };
    const areas = { row: "areas", title: "Areas", summary: "no areas", open: false };
    const box = { row: "breaker", title: "Breaker and distribution box", summary: "No distribution box", open: false };

    expect(await rows(card(page, "heater"))).toEqual([custom, topLevel, modes, ungrouped, areas, box]);
    expect(await rows(card(page, "breaker"))).toEqual([
        custom,
        topLevel,
        ungrouped,
        areas,
        box,
        { row: "share", title: "Share of the meter", summary: "Children get all energy", open: false },
    ]);
    expect(await rows(card(page, "klima_obyvak"))).toEqual([
        custom,
        { ...topLevel, summary: "AC breaker" },
        ungrouped,
        areas,
        box,
    ]);
    expect(await rows(card(page, "wallbox"))).toEqual([
        custom,
        topLevel,
        ungrouped,
        areas,
        box,
        { row: "use_modes", title: "Use modes", summary: "fast, solar", open: false },
        { row: "eco_gears", title: "Eco gears", summary: "6A", open: false },
    ]);

    // A row opens in place, onto its fields.
    const share = await openDeviceRow(card(page, "breaker"), "share");
    await share.locator(".children-distribute-field .toggle-row").click();
    await expect(share.locator(":scope > summary .more-row-summary")).toHaveText("Tolerance 20 %");
});

test("on a narrow screen a long row summary ellipsises, its chevron inside the card", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const modes = Object.fromEntries(
        ["fast charging", "solar surplus only", "scheduled overnight", "minimum guaranteed"].map((mode) => [mode, { behavior: "surplus_aware" }]),
    );
    await mountEditor(page, [{ ...WALLBOX, controls: { ...WALLBOX.controls, use_mode: { entity_id: "select.wallbox_mode", values: modes } } }]);
    const wallbox = card(page, "wallbox");
    const summary = wallbox.locator('details.more-row[data-row="use_modes"] > summary');
    const [cardBox, chevronBox] = await Promise.all([wallbox.boundingBox(), summary.locator(".more-row-chevron").boundingBox()]);
    expect(chevronBox!.x + chevronBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
    expect(await summary.locator(".more-row-summary").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
});

test("a reader's open row survives a re-render", async ({ page }) => {
    await mountEditor(page, [HEATER]);
    await openDeviceRow(card(page, "heater"), "parent");
    await expect.poll(() => openRows(card(page, "heater"))).toEqual(["parent"]);

    const name = card(page, "heater").locator(".device-form .field input").first();
    await name.fill("Radiator");
    await name.dispatchEvent("change");
    await expect.poll(() => page.evaluate(() => window.__sectionsEditorConfig().devices.consumers[0].name)).toBe("Radiator");
    expect(await openRows(card(page, "heater"))).toEqual(["parent"]);
});

test("a reorder does not hand a device another device's open rows", async ({ page }) => {
    await mountEditor(page, [HEATER, BOILER]);
    await openDeviceRow(card(page, "heater"), "groups");
    await expect.poll(() => openRows(card(page, "heater"))).toEqual(["groups"]);

    await card(page, "heater").evaluate((details) => {
        details.closest("ha-sortable")!.dispatchEvent(new CustomEvent("item-moved", {
            detail: { oldIndex: 0, newIndex: 1 }, bubbles: true, composed: true,
        }));
    });
    await expect.poll(() => page.evaluate(() => window.__sectionsEditorConfig().devices.consumers[0].id)).toBe("boiler");
    expect(await openRows(card(page, "boiler"))).toEqual([]);
});

test("an issue opens the row holding its field, and one on an open field opens none", async ({ page }) => {
    await mountEditor(page, [HEATER, BREAKER]);
    const cases: [string, string[]][] = [
        ["devices.consumers[0].consumption.energy_entity_id", []],
        ["devices.consumers[0].profile.device_id", ["profile"]],
        ["devices.consumers[0].phase", ["profile", "groups"]],
        ["devices.consumers[0].room_circuit[0]", ["profile", "groups", "breaker"]],
    ];
    const seen = [];
    for (const [path, open] of cases) {
        seen.push(issue(path, path));
        await validate(page, { valid: false, errors: [...seen], warnings: [] });
        await expect.poll(() => openRows(card(page, "heater"))).toEqual(open);
    }

    // A broken child is on the tree: its own card says so, its parent opens nothing.
    await validate(page, {
        valid: false,
        errors: [issue("devices.consumers[1].children[1].controls.climate", "loznice needs a climate entity")],
        warnings: [],
    });
    await expect(card(page, "klima_loznice").locator(".device-issues")).toContainText("loznice needs a climate entity");
    expect(await openRows(card(page, "breaker"))).toEqual([]);
    expect(await openRows(card(page, "klima_loznice"))).toEqual([]);
});

test("a row closed by hand stays closed until a new issue appears in it", async ({ page }) => {
    await mountEditor(page, [BREAKER]);
    const tolerance = issue("devices.consumers[0].consumption.children_tolerance_percent", "tolerance is odd");
    const groups = issue("devices.consumers[0].groups.boxes", "group is odd");
    const breaker = card(page, "breaker");

    await validate(page, { valid: false, errors: [], warnings: [tolerance] });
    await expect.poll(() => openRows(breaker)).toEqual(["share"]);

    await breaker.locator('details.more-row[data-row="share"]').evaluate((details) => ((details as HTMLDetailsElement).open = false));
    await expect.poll(() => openRows(breaker)).toEqual([]);

    // The same issue again: nothing new, so the row stays closed.
    await validate(page, { valid: false, errors: [], warnings: [tolerance] });
    await validate(page, { valid: false, errors: [groups], warnings: [tolerance] });
    await expect.poll(() => openRows(breaker)).toEqual(["groups"]);

    // Gone and back: a new issue in it opens it again.
    await validate(page, VALID);
    await validate(page, { valid: false, errors: [], warnings: [tolerance] });
    await expect.poll(() => openRows(breaker)).toEqual(["groups", "share"]);
});

test("the device edit dialog opens its device with every row folded, its children below it", async ({ page }) => {
    const config = configDoc({
        devices: { consumers: [BREAKER] },
        automation: { enabled: true, appliance_optimizers: [], system_optimizers: [] },
    });
    await loadBundle(page, "node-detail-dialog");
    await page.addScriptTag({ content: HA_DIALOG_STUB });
    await page.evaluate((config) => {
        const content = document.createElement("node-detail-dialog") as any;
        content.localize = (key: string) => (key === "node_detail.device.edit.button" ? "Settings" : key);
        content.hass = {
            language: "en",
            locale: { language: "en" },
            user: { is_admin: true },
            states: {},
            connection: window.__mockHass().connection,
            callWS: window.__mockHass({
                "helman/get_config": async (request: any) => {
                    return JSON.parse(JSON.stringify(config));
                }
            }).callWS,
        };
        content.params = {
            nodeType: "device",
            item: { id: "breaker", name: "AC breaker", displayName: "AC breaker", deviceKey: "sensor.breaker_energy", areaIds: [], children: [] },
            ancestors: [],
        };
        content.open = true;
        document.body.appendChild(content);
    }, JSON.parse(JSON.stringify(config)));

    await page.locator("node-detail-dialog ha-button[data-settings]").click();
    const dialog = page.locator("helman-device-edit-dialog");
    const breaker = deviceCard(dialog, "breaker");
    await expect(breaker).toHaveAttribute("open", "");
    await expect.poll(() => rows(breaker).then((all) => all.map(({ row, open }) => ({ row, open })))).toEqual([
        { row: "profile", open: false },
        { row: "parent", open: false },
        { row: "groups", open: false },
        { row: "areas", open: false },
        { row: "breaker", open: false },
        { row: "share", open: false },
    ]);
    await expect(dialog.locator(".device-node > .device-children details.device-card")).toHaveCount(2);
});

test("kind, control and strategy are buttons, and pressing the chosen one changes nothing", async ({ page }) => {
    await mountEditor(page, [{ ...HEATER, schedulable: true, consumption: { ...HEATER.consumption, projection: { strategy: "fixed", hourly_energy_kwh: 1 } } }]);
    const heater = card(page, "heater");
    await heater.evaluate((details) => ((details as HTMLDetailsElement).open = true));
    const pressed = (field: string) => heater.locator(`.${field} button[aria-pressed="true"]`);
    const device = () => page.evaluate(() => window.__sectionsEditorConfig().devices.consumers[0]);
    await expect(pressed("device-kind")).toHaveText("Generic");
    await expect(pressed("device-control-type")).toHaveText("Switch");
    await expect(pressed("projection-strategy")).toHaveText("Fixed");

    // The chosen button again: the control keeps its entity.
    await pressed("device-control-type").click();
    await pressed("device-kind").click();
    expect((await device()).controls).toEqual({ switch: { entity_id: "switch.heater" } });

    await heater.locator(".device-control-type button", { hasText: "Cover" }).click();
    await expect.poll(async () => (await device()).controls).toEqual({ cover: {} });
    await heater.locator(".device-control-type button", { hasText: "Switch" }).click();
    await expect.poll(async () => (await device()).controls).toEqual({ switch: {} });

    await heater.locator(".projection-strategy button", { hasText: "History average" }).click();
    await expect.poll(async () => (await device()).consumption.projection).toEqual({ strategy: "history_average", hourly_energy_kwh: 1, lookback_days: 30 });

    await heater.locator(".device-kind button", { hasText: "Climate" }).click();
    await expect.poll(async () => (await device()).kind).toBe("climate");
    expect((await device()).controls).toBeUndefined();
});

/** The inverter sits first on the Energy nodes tab, straight in its section. */
async function mountInverter(page: Page, inverter: JsonObject): Promise<void> {
    await mountEditor(page, [HEATER], VALID, inverter);
    await panel(page).locator(".tabs").getByRole("button", { name: "Energy nodes", exact: true }).click();
    await expect(panel(page).locator(".inverter-section")).toHaveCount(1);
}

/** The inverter's folded rows, in order: key, whether open, and what the summary says. */
const inverterRows = (page: Page) =>
    panel(page)
        .locator(".inverter-section > .more-settings > details.more-row")
        .evaluateAll((all) =>
            all.map((details) => ({
                row: (details as HTMLElement).dataset.row,
                open: (details as HTMLDetailsElement).open,
                summary: details.querySelector(":scope > summary .more-row-summary")?.textContent?.trim(),
            })),
        );

test("the inverter's mode entity is open and its action options fold into a row counting them", async ({ page }) => {
    await mountInverter(page, INVERTER);
    await expect(panel(page).locator(".inverter-section details.section-card")).toHaveCount(0);
    await expect(
        panel(page).locator(".inverter-section > helman-entity-group").evaluate((group: any) => group.path.join(".")),
    ).resolves.toBe("energy_nodes.inverter.controls.mode.entity_id");
    expect(await inverterRows(page)).toEqual([{ row: "action_options", open: false, summary: "2 of 6 set" }]);
});

test("an inverter issue opens its row, and a closed one reopens only for a new issue", async ({ page }) => {
    await mountInverter(page, { controls: { mode: { options: {} } } });
    const open = async () => (await inverterRows(page)).filter((row) => row.open).map((row) => row.row);
    expect((await inverterRows(page)).map((row) => row.summary)).toEqual(["0 of 6 set"]);

    const mode = {
        section: "energy_nodes",
        path: "energy_nodes.inverter.controls.mode.entity_id",
        code: "required",
        message: "mode entity is required",
    };
    await validate(page, { valid: false, errors: [mode], warnings: [] });
    // Counted on the Inverter section's own summary; the mode field is open already, so no row opens.
    await expect(
        panel(page)
            .locator("details.section-card", {
                has: page.locator(":scope > summary .section-summary-label", { hasText: /^Inverter$/ }),
            })
            .locator(':scope > summary .device-badge[data-badge="issues"]'),
    ).toHaveText("Issues: 1");
    expect(await open()).toEqual([]);

    const option = { ...mode, path: "energy_nodes.inverter.controls.mode.options.normal", code: "x" };
    await validate(page, { valid: false, errors: [mode, option], warnings: [] });
    await expect.poll(open).toEqual(["action_options"]);

    await panel(page)
        .locator('.inverter-section details.more-row[data-row="action_options"]')
        .evaluate((details) => ((details as HTMLDetailsElement).open = false));
    await expect.poll(open).toEqual([]);
    await validate(page, { valid: false, errors: [mode, option], warnings: [] });
    expect(await open()).toEqual([]);
    const another = { ...option, path: "energy_nodes.inverter.controls.mode.options.stop_export", code: "z" };
    await validate(page, { valid: false, errors: [mode, option, another], warnings: [] });
    await expect.poll(open).toEqual(["action_options"]);
});

