import type { ConfigEditorPanel } from "./support/elements";
import type { JsonObject } from "../cards/shared/config/types";
import { configDoc } from "./support/payload-builders";
import { test, expect, type Page } from "@playwright/test";
import { editDocumentYaml, editorSettled, mountConfigEditor, openEditorTab, openSectionCard } from "./support/config-editor";
import { mockRequests } from "./support/mock-hass";

/**
 * The Devices tab (#332): the `devices` tree as nested cards.
 *
 * A card renders its children with the same card, so every assertion here
 * finds a card by its device id and reads only what the card itself owns --
 * a parent's body also holds its children's cards, and a selector that did not
 * stop at them would read a child's field as the parent's.
 *
 * The fixture is the live setup in miniature: an AC breaker whose climate
 * children draw from its meter, a study breaker with a sub-metered PC and a
 * passive lamp on its meter, and a schedulable boiler of its own. The inverter
 * is no device: it sits at `energy_nodes.inverter`, edited first on the Energy
 * nodes tab.
 */

const INVERTER = {
    controls: {
        mode: {
            entity_id: "select.solax_charger_use_mode",
            options: { normal: "Self Use", stop_export: "Feedin Priority" },
        },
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
    id: "jistic_klimatizace_energy",
    consumption: {
        energy_entity_id: "sensor.jistic_klimatizace_energy",
        power_entity_id: "sensor.jistic_klimatizace_power",
    },
    children: [klima("klima_obyvak"), klima("klima_loznice")],
};

const STUDY = {
    id: "study",
    name: "Study breaker",
    consumption: {
        energy_entity_id: "sensor.study_energy",
        power_entity_id: "sensor.study_power",
    },
    children: [
        {
            id: "pc",
            name: "PC",
            consumption: {
                energy_entity_id: "sensor.pc_energy",
                power_entity_id: "sensor.pc_power",
            },
        },
        { id: "lamp", name: "Lamp", controls: { switch: { entity_id: "" } } },
    ],
};

const BOILER = {
    kind: "generic",
    schedulable: true,
    id: "boiler",
    name: "Boiler",
    controls: { switch: { entity_id: "switch.boiler" } },
    consumption: {
        energy_entity_id: "sensor.boiler_energy_total",
        projection: { strategy: "fixed", hourly_energy_kwh: 2 },
    },
};

const DEVICES = [BREAKER, STUDY, BOILER];

/** What the backend's name resolution answers, by name/icon path key. */
const PLACEHOLDERS: Record<string, string> = {
    "devices.consumers.0.name": "AC breaker",
    "devices.consumers.0.icon": "mdi:air-conditioner",
    "devices.consumers.0.children.0.name": "Obývák",
    "devices.consumers.0.children.1.name": "Ložnice",
};

/**
 * What `helman/get_vendors` answers: the inverter's profile, which no device
 * card offers, and the SolaX EV charger, bound to one of two HA devices.
 */
const VENDORS = {
    profiles: [
        {
            id: "solax_inverter",
            label: "SolaX inverter",
            deviceKind: "inverter",
            binding: "entry",
            ownedConfigPaths: [],
            ownedDevicePaths: [],
            entries: [{ entryId: "solax-entry", title: "SolaX" }],
        },
        {
            id: "solax_ev_charger",
            label: "SolaX EV charger",
            deviceKind: "ev_charger",
            binding: "device",
            ownedConfigPaths: [],
            ownedDevicePaths: ["consumption.energy_entity_id", "controls.charge"],
            candidates: [
                { deviceId: "garage-charger", name: "Garage charger", entryTitle: "SolaX_EV_Charger" },
                { deviceId: "drive-charger", name: "Drive charger", entryTitle: "SolaX_EV_Charger_2" },
            ],
        },
    ],
    devices: {},
};

type Device = Record<string, any>;

declare global {
    interface Window {
        __devicesConfig: () => { devices: { consumers: Device[] }; energy_nodes?: { inverter?: Device } };
        __inspectKeys: string[];
        __validation: unknown;
        __card: (id: string) => HTMLDetailsElement | null;
        __own: (id: string, selector: string) => HTMLElement[];
    }
}

async function mountEditor(
    page: Page,
    devices: JsonObject[] = DEVICES,
    validation: unknown = { valid: true, errors: [], warnings: [] },
    inverter: JsonObject | null = INVERTER,
    vendors: unknown = null,
): Promise<void> {
    await mountConfigEditor(page, {
        config: configDoc({
            ...(inverter ? { energy_nodes: { inverter } } : {}),
            devices: { consumers: devices },
        }),
        arg: { placeholders: PLACEHOLDERS, report: validation, vendors },
        replies: ({ placeholders, report, vendors }) => {
            // Stubbed so YAML mode can be entered; driven with the
            // `value-changed` the real editor fires.
            if (!customElements.get("ha-yaml-editor")) {
                customElements.define("ha-yaml-editor", class extends HTMLElement {});
            }
            const panel = () => document.querySelector("helman-config-editor-panel")!;
            window.__devicesConfig = () =>
                (panel() as ConfigEditorPanel).draftConfig as unknown as { devices: { consumers: Device[] } };
            window.__inspectKeys = [];
            window.__validation = report;
            window.__card = (id) =>
                panel().shadowRoot?.querySelector(
                    `details.device-card[data-device-id="${id}"]`,
                ) ?? null;
            // What a card owns: its own elements, not those of the cards
            // nested inside it.
            window.__own = (id, selector) => {
                const card = window.__card(id);
                return Array.from(card?.querySelectorAll<HTMLElement>(selector) ?? []).filter(
                    (found) => found.closest("details.device-card") === card,
                );
            };
            return {
                "helman/validate_config": async () => window.__validation,
                "helman/get_vendors": async () => vendors ?? {},
                "helman/inspect_entities": async (request: any) => {
                    return {
                        results: (request.targets ?? []).map((target: any) => {
                            window.__inspectKeys.push(target.key);
                            return {
                                key: target.key,
                                draft: {
                                    entityId: null,
                                    status: "ok",
                                    facts: [],
                                    // Cleaned as the backend's resolution cleans it,
                                    // so the draft's regex shows in the answer.
                                    placeholder: request.config?.devices?.name_cleaner_regex
                                        ? placeholders[target.key]?.replace(new RegExp(request.config.devices.name_cleaner_regex), "")
                                        : placeholders[target.key],
                                },
                                saved: null,
                            };
                        }),
                    };
                }
            };
        },
    });
}

test("the device settings sit above the list and the regex renames the cards", async ({
    page,
}) => {
    await mountEditor(page);
    await openEditorTab(page, "Devices");

    const sections = page.locator("helman-config-editor-panel").locator("details.section-card");
    expect(await tabSections(page)).toEqual([
        { label: "Device settings", open: false },
        { label: "Groupings and phases", open: false },
        { label: "Consumers", open: false },
    ]);
    await expect
        .poll(() =>
            page.evaluate(() => window.__own("jistic_klimatizace_energy", ".card-title strong")[0]?.textContent?.trim()),
        )
        .toBe("AC breaker");

    const settings = sections.first();
    await expect(settings).not.toHaveAttribute("open", "");
    await settings.evaluate((details) => ((details as HTMLDetailsElement).open = true));
    const regex = settings.locator(".field").filter({ hasText: "Device name cleaner regex" }).locator("input");
    await regex.fill("\\sbreaker$");
    await regex.dispatchEvent("change");

    expect(
        await page.evaluate(() => (window.__devicesConfig().devices as any).name_cleaner_regex),
    ).toBe("\\sbreaker$");
    await expect
        .poll(() =>
            page.evaluate(() => window.__own("jistic_klimatizace_energy", ".card-title strong")[0]?.textContent?.trim()),
        )
        .toBe("AC");
});

/** The active tab's own sections, in order, and whether each is open. */
const tabSections = (page: Page) =>
    page.evaluate(() =>
        Array.from(
            document
                .querySelector("helman-config-editor-panel")
                ?.shadowRoot?.querySelectorAll<HTMLDetailsElement>("details.section-card") ?? [],
        )
            // Device cards nest sections of their own.
            .filter((details) => !details.parentElement?.closest("details"))
            .map((details) => ({
                label: details.querySelector(":scope > summary .section-summary-label")?.textContent?.trim(),
                open: details.open,
            })),
    );

test("the Automation tab lists system optimizers first, every section collapsed", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Automation");

    await expect
        .poll(() => tabSections(page))
        .toEqual([
            { label: "Automation settings", open: false },
            { label: "System optimizers", open: false },
            { label: "Appliance optimizers", open: false },
        ]);
});

/**
 * Switch tabs. The Devices tab starts with every section collapsed, so its
 * Consumers section is opened too unless `expand` is false.
 */
async function openDevices(page: Page): Promise<void> {
    await openEditorTab(page, "Devices");
    await openSectionCard(page, "Consumers");
}

const config = (page: Page) => page.evaluate(() => window.__devicesConfig().devices.consumers);

/** Rename a device through its card's Name field, as a user would. */
async function renameDevice(page: Page, id: string, name: string): Promise<void> {
    await page.evaluate(({ id, name }) => {
        const field = window
            .__own(id, ".field")
            .find((candidate) => candidate.querySelector("label")?.textContent?.trim() === "Name");
        const input = field?.querySelector("input") as HTMLInputElement;
        input.value = name;
        input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }, { id, name });
}

/** The ids of the cards the tab shows, in document order, hidden ones left out. */
const visibleCardIds = (page: Page) =>
    page.evaluate(() =>
        Array.from(
            document
                .querySelector("helman-config-editor-panel")
                ?.shadowRoot?.querySelectorAll<HTMLDetailsElement>("details.device-card") ?? [],
        )
            .filter((card) => !card.closest("[hidden]"))
            .map((card) => card.dataset.deviceId ?? ""),
    );

/** Set a select the card owns, as a user would. */
async function choose(page: Page, id: string, selector: string, value: string): Promise<void> {
    await page.evaluate(
        ({ id, selector, value }) => {
            const select = window.__own(id, selector)[0] as HTMLSelectElement;
            select.value = value;
            select.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        },
        { id, selector, value },
    );
}

/** Open one of a card's own sections, which all start collapsed. */
async function openSection(page: Page, id: string, label: string): Promise<void> {
    await page.evaluate(
        ({ id, label }) => {
            const section = window
                .__own(id, "details.section-card")
                .find(
                    (details) =>
                        details.querySelector(":scope > summary .section-summary-label")?.textContent?.trim() === label,
                ) as HTMLDetailsElement;
            section.open = true;
        },
        { id, label },
    );
}

/** Flip a card's Schedulable switch. */
async function setSchedulable(page: Page, id: string, checked: boolean): Promise<void> {
    await page.evaluate(
        ({ id, checked }) => {
            const toggle = window.__own(id, ".schedulable-field ha-switch")[0] as HTMLElement & {
                checked: boolean;
            };
            toggle.checked = checked;
            toggle.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        },
        { id, checked },
    );
}

/** Pick an entity in an "Add device" picker, opened from `button`. */
async function addDevice(page: Page, button: string, entityId: string, nth = 0): Promise<void> {
    const panel = page.locator("helman-config-editor-panel");
    await panel.locator(button).nth(nth).dispatchEvent("click");
    await panel
        .locator(".add-device-picker ha-entity-picker")
        .evaluate((picker, value) => {
            picker.dispatchEvent(
                new CustomEvent("value-changed", {
                    detail: { value },
                    bubbles: true,
                    composed: true,
                }),
            );
        }, entityId);
}

test("the Devices tab replaces Controllables and lists no inverter", async ({ page }) => {
    await mountEditor(page);
    const tabs = page.locator("helman-config-editor-panel").locator(".tabs button");
    await expect(tabs).toContainText(["Energy nodes", "Devices"]);
    await expect(tabs.filter({ hasText: "Controllables" })).toHaveCount(0);

    await openDevices(page);
    await expect
        .poll(() => visibleCardIds(page))
        .toEqual([
            "jistic_klimatizace_energy",
            "klima_obyvak",
            "klima_loznice",
            "study",
            "pc",
            "lamp",
            "boiler",
        ]);
});

test("the overview row shows the resolved name, icon and derived badges", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    // The name nobody typed comes from the backend's resolution.
    await expect
        .poll(() =>
            page.evaluate(() => window.__own("jistic_klimatizace_energy", ".card-title strong")[0]?.textContent?.trim()),
        )
        .toBe("AC breaker");
    expect(await page.evaluate(() => window.__inspectKeys)).toEqual(
        expect.arrayContaining(["devices.consumers.0.name", "devices.consumers.0.icon", "devices.consumers.0.children.0.name"]),
    );
    // The overview row's own badges, not its sections' chips.
    const breaker = await page.evaluate(() => ({
        icon: (window.__own("jistic_klimatizace_energy", "summary ha-icon")[0] as any)?.icon,
        namePlaceholder: window
            .__own("jistic_klimatizace_energy", ".field")
            .find((field) => field.querySelector("label")?.textContent?.trim() === "Name")
            ?.querySelector("input")
            ?.getAttribute("placeholder"),
        id: (window.__own("jistic_klimatizace_energy", "input.device-id")[0] as HTMLInputElement)
            .readOnly,
        badges: window
            .__own("jistic_klimatizace_energy", ":scope > summary .device-badge")
            .map((badge) => badge.dataset.badge),
    }));
    expect(breaker).toEqual({
        icon: "mdi:air-conditioner",
        namePlaceholder: "AC breaker",
        id: true,
        badges: ["energy", "power"],
    });

    const badges = (id: string) =>
        page.evaluate(
            (id) => window.__own(id, ":scope > summary .device-badge").map((badge) => badge.dataset.badge),
            id,
        );
    expect(await badges("klima_obyvak")).toEqual(["switch", "schedulable"]);
    expect(await badges("boiler")).toEqual(["energy", "switch", "schedulable"]);
});

test("the filter shows schedulable or passive devices, keeping their parents", async ({
    page,
}) => {
    await mountEditor(page);
    await openDevices(page);
    const filter = page.locator("helman-config-editor-panel").locator(".device-filter button");

    await filter.filter({ hasText: "Schedulable" }).click();
    await expect
        .poll(() => visibleCardIds(page))
        .toEqual(["jistic_klimatizace_energy", "klima_obyvak", "klima_loznice", "boiler"]);

    await filter.filter({ hasText: "Passive" }).click();
    await expect
        .poll(() => visibleCardIds(page))
        .toEqual(["jistic_klimatizace_energy", "study", "pc", "lamp"]);
});

test("adding a device takes one entity and generates its id", async ({ page }) => {
    // Hardware profiles on offer change nothing while Custom is picked.
    await mountEditor(page, DEVICES, undefined, INVERTER, VENDORS);
    await openDevices(page);
    // The top-level button comes after every card, each of which may hold a
    // child button of its own.
    await addDevice(page, ".add-device", "sensor.washer_energy", -1);
    await expect.poll(async () => (await config(page)).at(-1)).toEqual({
        id: "washer_energy",
        consumption: { energy_entity_id: "sensor.washer_energy" },
    });

    // An object id that is already a device id gets a suffix.
    await addDevice(page, ".add-device", "sensor.study", -1);
    await expect.poll(async () => (await config(page)).at(-1)?.id).toBe("study_2");

    // A new child starts passive, independent of its siblings.
    await addDevice(page, ".add-device", "climate.kuchyn");
    await expect.poll(async () => (await config(page))[0].children.at(-1)).toEqual({
        id: "kuchyn",
        kind: "climate",
        controls: { climate: { entity_id: "climate.kuchyn" } },
    });

    // A light is switched like a switch: it becomes the child's switch control.
    await addDevice(page, ".add-device", "light.hall");
    await expect.poll(async () => (await config(page))[0].children.at(-1)).toEqual({
        id: "hall",
        controls: { switch: { entity_id: "light.hall" } },
    });

    // A passive cover may sit beside a schedulable child.
    const breakerChildrenCount = (await config(page))[0].children.length;
    await addDevice(page, ".add-device", "cover.garage");
    expect((await config(page))[0].children.length).toBe(breakerChildrenCount + 1);

    // Under a parent without schedulable meterless siblings, adding a cover child succeeds.
    await addDevice(page, 'details.device-card[data-device-id="washer_energy"] .add-device', "cover.garage");
    await expect
        .poll(async () => (await config(page)).find((device: Device) => device.id === "washer_energy")?.children?.at(-1))
        .toEqual({
            id: "garage_2",
            controls: { cover: { entity_id: "cover.garage" } },
        });
});

/** The texts of an open "Add device" picker's select. */
const addPickerOptions = (page: Page, field: string) =>
    page
        .locator("helman-config-editor-panel")
        .locator(`.add-device-picker select[data-field="${field}"] option`)
        .allTextContents()
        .then((texts) => texts.map((text) => text.trim()));

/**
 * Set an open "Add device" picker's select, as a user would; a child's picker
 * sits in a collapsed card, so not through the visible-only `selectOption`.
 */
async function pickInAdd(page: Page, field: string, value: string): Promise<void> {
    await page
        .locator("helman-config-editor-panel")
        .locator(`.add-device-picker select[data-field="${field}"]`)
        .evaluate((select: HTMLSelectElement, next) => {
            select.value = next;
            select.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        }, value);
}

/** Open an "Add device" picker, the `nth` button's, and pick a hardware profile in it. */
async function openProfileAdd(page: Page, nth: number, profileId: string): Promise<void> {
    const panel = page.locator("helman-config-editor-panel");
    await panel.locator(".add-device").nth(nth).dispatchEvent("click");
    await expect
        .poll(() => addPickerOptions(page, "add-device-profile"))
        .toEqual(["Custom", "SolaX EV charger"]);
    await pickInAdd(page, "add-device-profile", profileId);
}

test("adding a device with a hardware profile binds an HA device and stores no entity", async ({ page }) => {
    await mountEditor(page, DEVICES, undefined, INVERTER, VENDORS);
    await openDevices(page);
    const panel = page.locator("helman-config-editor-panel");

    // The inverter's profile goes on no device card, so only the charger's is offered.
    await openProfileAdd(page, -1, "solax_ev_charger");
    await expect.poll(() => addPickerOptions(page, "add-device-vendor-device")).toEqual([
        "",
        "Garage charger (SolaX_EV_Charger)",
        "Drive charger (SolaX_EV_Charger_2)",
    ]);
    await expect(panel.locator(".add-device-picker ha-entity-picker")).toHaveCount(0);
    await pickInAdd(page, "add-device-vendor-device", "garage-charger");
    await expect.poll(async () => (await config(page)).at(-1)).toEqual({
        id: "garage_charger",
        name: "Garage charger",
        kind: "ev_charger",
        profile: { id: "solax_ev_charger", device_id: "garage-charger" },
    });
    // The card opens on the new device, for what is left to set.
    await expect.poll(() => page.evaluate(() => window.__card("garage_charger")?.open)).toBe(true);

    // A second add no longer offers the charger now bound.
    await openProfileAdd(page, -1, "solax_ev_charger");
    await expect.poll(() => addPickerOptions(page, "add-device-vendor-device")).toEqual([
        "",
        "Drive charger (SolaX_EV_Charger_2)",
    ]);
    await pickInAdd(page, "add-device-vendor-device", "drive-charger");
    await expect.poll(async () => (await config(page)).at(-1)?.id).toBe("drive_charger");

    // With every charger bound, the picker says so instead of an empty select.
    await openProfileAdd(page, -1, "solax_ev_charger");
    await expect(panel.locator('.add-device-picker [data-field="vendor-no-devices"]')).toContainText(
        "No device for SolaX EV charger",
    );
    await expect(panel.locator('.add-device-picker select[data-field="add-device-vendor-device"]')).toHaveCount(0);
});

test("a child added with a hardware profile binds an HA device the same way", async ({ page }) => {
    await mountEditor(page, DEVICES, undefined, INVERTER, VENDORS);
    await openDevices(page);

    await openProfileAdd(page, 0, "solax_ev_charger");
    await pickInAdd(page, "add-device-vendor-device", "garage-charger");
    await expect.poll(async () => (await config(page))[0].children.at(-1)).toEqual({
        id: "garage_charger",
        name: "Garage charger",
        kind: "ev_charger",
        profile: { id: "solax_ev_charger", device_id: "garage-charger" },
    });

    // A charger bound under a parent is taken everywhere, the top level too.
    await openProfileAdd(page, -1, "solax_ev_charger");
    await expect.poll(() => addPickerOptions(page, "add-device-vendor-device")).toEqual([
        "",
        "Drive charger (SolaX_EV_Charger_2)",
    ]);
});

test("new scheduling uses the displayed fixed projection without changing the selector", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);
    await addDevice(page, ".add-device", "sensor.washer_energy", -1);
    await setSchedulable(page, "washer_energy", true);
    // The figure the backend requires comes with it, so the draft stays valid.
    await expect.poll(async () => (await config(page)).at(-1)?.consumption.projection).toEqual({
        strategy: "fixed",
        hourly_energy_kwh: 1,
    });
});

test("scheduling keeps a configured projection's figures and seeds the required fallback", async ({ page }) => {
    const learner = {
        id: "boiler",
        consumption: {
            energy_entity_id: "sensor.boiler_energy",
            projection: { strategy: "history_average", lookback_days: 14 },
        },
    };
    await mountEditor(page, [learner]);
    await openDevices(page);
    await setSchedulable(page, "boiler", true);
    await expect.poll(async () => (await config(page))[0].schedulable).toBe(true);
    // The backend requires hourly_energy_kwh for every strategy, so it is
    // seeded; the configured strategy and lookback stay as they were.
    expect((await config(page))[0].consumption.projection).toEqual({
        strategy: "history_average",
        lookback_days: 14,
        hourly_energy_kwh: 1,
    });
});

test("generated child ids avoid share sensor slug collisions", async ({ page }) => {
    const breaker = structuredClone(BREAKER);
    breaker.children[0].id = "ac-room";
    await mountEditor(page, [breaker]);
    await openDevices(page);
    await addDevice(page, ".add-device", "climate.ac_room");
    await expect.poll(async () => (await config(page))[0].children.at(-1)?.id).toBe("ac_room_2");
});

test("reordering devices closes an add picker tied to the old parent path", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);
    const panel = page.locator("helman-config-editor-panel");
    await panel.locator(".add-device").first().dispatchEvent("click");
    await expect(panel.locator(".add-device-picker")).toHaveCount(1);
    await panel.locator("ha-sortable:has(> .list-stack)").first().evaluate((sortable) => {
        sortable.dispatchEvent(new CustomEvent("item-moved", {
            detail: { oldIndex: 0, newIndex: 1 }, bubbles: true, composed: true,
        }));
    });
    await expect.poll(async () => (await config(page))[1].id).toBe(BREAKER.id);
    await expect(panel.locator(".add-device-picker")).toHaveCount(0);
});

test("nested children render and edit in place", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    await page.evaluate(() => {
        const field = window
            .__own("klima_loznice", ".field")
            .find((candidate) => candidate.querySelector("label")?.textContent?.trim() === "Name");
        const input = field?.querySelector("input") as HTMLInputElement;
        input.value = "Bedroom AC";
        input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    });

    const devices = await config(page);
    expect(devices[0].children[1]).toEqual({ ...klima("klima_loznice"), name: "Bedroom AC" });
    expect(devices[0].children[0]).toEqual(klima("klima_obyvak"));
});

test("changing a child kind clears controls that could hide its new running signal", async ({ page }) => {
    const study = structuredClone(STUDY);
    (study.children[1] as Device).controls.switch.entity_id = "switch.lamp";
    await mountEditor(page, [BREAKER, study, BOILER]);
    await openDevices(page);
    await page.evaluate(() => {
        const picker = window.__own("lamp", "select.device-kind")[0] as HTMLSelectElement;
        picker.value = "climate";
        picker.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    });
    await expect.poll(async () => (await config(page))[1].children[1].kind).toBe("climate");
    expect((await config(page))[1].children[1]).not.toHaveProperty("controls");
    await page.evaluate(() => {
        const group = window.__own("lamp", "helman-entity-group").find(
            (element) => (element as HTMLElement & { path: string[] }).path.includes("climate"),
        );
        group?.shadowRoot?.querySelector("ha-entity-picker")?.dispatchEvent(new CustomEvent("value-changed", {
            detail: { value: "climate.lamp" }, bubbles: true, composed: true,
        }));
    });
    await expect.poll(async () => (await config(page))[1].children[1].controls).toEqual({
        climate: { entity_id: "climate.lamp" },
    });
});

test("the parent picker lists only non-schedulable meter owners", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    const options = (id: string) =>
        page.evaluate(
            (id) =>
                Array.from(
                    (window.__own(id, "select.device-parent")[0] as HTMLSelectElement).options,
                ).map((option) => option.textContent?.trim()),
            id,
        );
    // Never the boiler itself, a schedulable device, or a device without a
    // meter of its own.
    await expect
        .poll(() => options("boiler"))
        .toEqual(["None (top level)", "AC breaker", "Study breaker", "PC"]);
    // Never anything under the device being moved.
    expect(await options("study")).toEqual(["None (top level)", "AC breaker"]);
});

test("the parent picker moves a device with its subtree", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    await choose(page, "study", "select.device-parent", "devices.consumers.0");
    await expect.poll(() => config(page)).toEqual([
        { ...BREAKER, children: [...BREAKER.children, STUDY] },
        BOILER,
    ]);

    // And back out to the top level; the emptied list is not left behind.
    await choose(page, "pc", "select.device-parent", "");
    const devices = await config(page);
    expect(devices.at(-1)).toEqual(STUDY.children[0]);
    expect(devices[0].children[2]).toEqual({ ...STUDY, children: [STUDY.children[1]] });
});

test("schedulable toggles one metered device at a time", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    await setSchedulable(page, "boiler", false);
    await setSchedulable(page, "pc", true);

    const devices = await config(page);
    expect(devices[2]).not.toHaveProperty("schedulable");
    expect(devices[1].children[0].schedulable).toBe(true);
    expect(devices[1]).not.toHaveProperty("schedulable");
    expect(devices[1].children[1]).not.toHaveProperty("schedulable");
});

test("schedulable toggles one meterless child at a time", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    await setSchedulable(page, "klima_obyvak", false);
    await expect
        .poll(async () => (await config(page))[0].children.map((child: Device) => child.schedulable))
        .toEqual([undefined, true]);

    await setSchedulable(page, "klima_loznice", false);
    await expect
        .poll(async () => (await config(page))[0].children.map((child: Device) => child.schedulable))
        .toEqual([undefined, undefined]);
    await setSchedulable(page, "klima_obyvak", true);
    await expect
        .poll(async () => (await config(page))[0].children.map((child: Device) => child.schedulable))
        .toEqual([true, undefined]);
});

test("schedulable is disabled with a reason on a device with children", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    const field = await page.evaluate(() => ({
        disabled: window.__own("study", ".schedulable-field ha-switch")[0]?.hasAttribute("disabled"),
        note: window.__own("study", ".schedulable-note")[0]?.textContent?.trim(),
        explanation: window.__own("study", ".schedulable-field .helper")[0]?.textContent?.trim(),
    }));
    expect(field).toEqual({
        disabled: true,
        note: "A device with children cannot be schedulable; make its children schedulable instead.",
        explanation:
            "Helman may plan and run it; it can be an optimizer target; its consumption then leaves the baseline forecast.",
    });
    expect(
        await page.evaluate(() =>
            window.__own("boiler", ".schedulable-field ha-switch")[0]?.hasAttribute("disabled"),
        ),
    ).toBe(false);
});

test("a passive meterless child's control is editable and required", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);

    const group = await page.evaluate(() => {
        const found = window.__own("lamp", "helman-entity-group") as (HTMLElement & {
            path: (string | number)[];
            required: boolean;
        })[];
        return found.map((candidate) => ({
            path: candidate.path.join("."),
            required: candidate.required,
        }));
    });
    expect(group).toContainEqual({
        path: "devices.consumers.1.children.1.controls.switch.entity_id",
        required: true,
    });
    // No projection on a passive device.
    expect(
        await page.evaluate(() => window.__own("lamp", "select.projection-strategy").length),
    ).toBe(0);

    await page.evaluate(() => {
        const found = window.__own("lamp", "helman-entity-group").find(
            (candidate: any) => candidate.path.join(".").endsWith("controls.switch.entity_id"),
        );
        found?.shadowRoot?.querySelector("ha-entity-picker")?.dispatchEvent(
            new CustomEvent("value-changed", {
                detail: { value: "switch.lamp" },
                bubbles: true,
                composed: true,
            }),
        );
    });
    await expect
        .poll(async () => (await config(page))[1].children[1].controls.switch.entity_id)
        .toBe("switch.lamp");
});

test("the tree round-trips through YAML, whole and per card", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);
    const panel = page.locator("helman-config-editor-panel");
    const fire = (value: unknown) =>
        panel.locator("ha-yaml-editor").evaluate((editor, value) => {
            editor.dispatchEvent(
                new CustomEvent("value-changed", {
                    detail: { value, isValid: true },
                    bubbles: true,
                    composed: true,
                }),
            );
        }, value);

    // The tab's YAML is the whole `devices` section, and handing it back changes nothing.
    await panel.locator(".scope-toolbar .mode-toggle button", { hasText: "YAML" }).click();
    const tabYaml = await panel
        .locator("ha-yaml-editor")
        .evaluate((editor) => (editor as any).defaultValue);
    expect(tabYaml).toEqual({ consumers: DEVICES });
    await fire(tabYaml);
    await panel.locator(".scope-toolbar .mode-toggle button", { hasText: "Visual" }).click();
    expect(await config(page)).toEqual(DEVICES);
    await expect.poll(() => visibleCardIds(page)).toContain("klima_loznice");

    // A nested card's YAML is that device alone.
    await page.evaluate(() => {
        const button = window
            .__own("pc", "summary .mode-toggle button")
            .find((candidate) => candidate.textContent?.trim() === "YAML");
        button?.click();
    });
    const pcYaml = await panel
        .locator("ha-yaml-editor")
        .evaluate((editor) => (editor as any).defaultValue);
    expect(pcYaml).toEqual(STUDY.children[0]);
    await fire({ ...pcYaml, name: "Workstation" });
    const devices = await config(page);
    expect(devices[1]).toEqual({
        ...STUDY,
        children: [{ ...STUDY.children[0], name: "Workstation" }, STUDY.children[1]],
    });
    expect(devices[0]).toEqual(BREAKER);
});

for (const ancestor of ["card", "tab"] as const) {
    test(`replacing ${ancestor} YAML clears descendant caches and removed errors`, async ({ page }) => {
        await mountEditor(page);
        await openDevices(page);
        const panel = page.locator("helman-config-editor-panel");
        const mode = async (id: string, label: string) => {
            await page.evaluate(({ id, label }) => {
                window.__own(id, "summary .mode-toggle button").find(
                    (button) => button.textContent?.trim() === label,
                )?.click();
            }, { id, label });
        };
        await mode("pc", "YAML");
        await expect(panel.locator("ha-yaml-editor")).toHaveCount(1);
        await panel.locator("ha-yaml-editor").evaluate((editor) => {
            editor.dispatchEvent(new CustomEvent("value-changed", {
                detail: { isValid: false, errorMsg: "Broken child YAML" },
                bubbles: true, composed: true,
            }));
        });
        await expect(panel.locator(".header button", { hasText: "Save" })).toBeDisabled();

        if (ancestor === "card") {
            await mode("study", "YAML");
        } else {
            await panel.locator(".scope-toolbar .mode-toggle button", { hasText: "YAML" }).click();
        }
        const nextStudy = { ...STUDY, children: [STUDY.children[1]] };
        const replacement = ancestor === "card"
            ? nextStudy
            : { consumers: [BREAKER, nextStudy, BOILER] };
        await panel.locator("ha-yaml-editor").evaluate((editor, value) => {
            editor.dispatchEvent(new CustomEvent("value-changed", {
                detail: { value, isValid: true }, bubbles: true, composed: true,
            }));
        }, replacement);
        if (ancestor === "card") {
            await mode("study", "Visual");
        } else {
            await panel.locator(".scope-toolbar .mode-toggle button", { hasText: "Visual" }).click();
        }
        await expect(panel.locator("ha-yaml-editor")).toHaveCount(0);
        await expect(panel.locator(".header button", { hasText: "Save" })).toBeEnabled();
        await mode("lamp", "YAML");
        await expect(panel.locator("ha-yaml-editor")).toHaveCount(1);
        expect(await panel.locator("ha-yaml-editor").evaluate((editor) => (editor as any).defaultValue))
            .toEqual(STUDY.children[1]);
        expect((await config(page))[1]).toEqual(nextStudy);
    });
}

for (const editKind of ["form", "device_yaml", "scope_yaml", "section_scope_yaml"] as const) {
    test(`draft change via ${editKind} marks draft dirty and stales validation through draft door`, async ({ page }) => {
        await mountEditor(page);
        await openDevices(page);
        const panel = page.locator("helman-config-editor-panel");

        const readBadges = () =>
            panel.locator(".status-row .badge").allTextContents();

        // 1. Validate clean draft: validation passes, success message shown, not dirty
        await panel.locator(".header .actions button", { hasText: "Validate" }).click();
        await expect.poll(readBadges).toContain("Last validation passed");
        expect(await readBadges()).toContain("Stored config loaded");
        expect(await readBadges()).not.toContain("Unsaved changes");
        await expect(panel.locator(".message.success")).toHaveText("Validation passed in the backend.");

        // 2. Perform edit
        if (editKind === "form") {
            const settings = panel.locator("details.section-card").first();
            await settings.evaluate((details) => ((details as HTMLDetailsElement).open = true));
            const regex = settings.locator(".field").filter({ hasText: "Device name cleaner regex" }).locator("input");
            await regex.fill("\\sbreaker$");
            await regex.dispatchEvent("change");
        } else if (editKind === "device_yaml") {
            await page.evaluate(() => {
                const button = (window as any)
                    .__own("pc", "summary .mode-toggle button")
                    .find((candidate: HTMLElement) => candidate.textContent?.trim() === "YAML");
                button?.click();
            });
            const pcYaml = await panel
                .locator("ha-yaml-editor")
                .evaluate((editor) => (editor as any).defaultValue);
            await panel.locator("ha-yaml-editor").evaluate((editor, value) => {
                editor.dispatchEvent(
                    new CustomEvent("value-changed", {
                        detail: { value, isValid: true },
                        bubbles: true,
                        composed: true,
                    }),
                );
            }, { ...pcYaml, name: "Workstation PC" });
        } else if (editKind === "scope_yaml") {
            await panel.locator(".scope-toolbar .mode-toggle button", { hasText: "YAML" }).click();
            const tabYaml = (await panel
                .locator("ha-yaml-editor")
                .evaluate((editor) => (editor as any).defaultValue)) as { consumers: any[] };
            await panel.locator("ha-yaml-editor").evaluate((editor, value) => {
                editor.dispatchEvent(
                    new CustomEvent("value-changed", {
                        detail: { value, isValid: true },
                        bubbles: true,
                        composed: true,
                    }),
                );
            }, { ...tabYaml, consumers: [{ ...tabYaml.consumers[0], name: "Renamed Breaker" }, ...tabYaml.consumers.slice(1)] });
        } else {
            const consumersSection = panel.locator("details.section-card", {
                has: page.locator(":scope > summary .section-summary-label", { hasText: "Consumers" }),
            });
            await consumersSection.locator(":scope > summary .mode-toggle button", { hasText: "YAML" }).click();
            const sectionYaml = (await consumersSection
                .locator("ha-yaml-editor")
                .evaluate((editor) => (editor as any).defaultValue)) as any[];
            await consumersSection.locator("ha-yaml-editor").evaluate((editor, value) => {
                editor.dispatchEvent(
                    new CustomEvent("value-changed", {
                        detail: { value, isValid: true },
                        bubbles: true,
                        composed: true,
                    }),
                );
            }, [{ ...sectionYaml[0], name: "Renamed Breaker" }, ...sectionYaml.slice(1)]);
        }

        // 3. Assert what _markDraftChanged drives:
        // - Dirty flag set
        // - Validation cleared (stale notice shown, clean & passed notices gone)
        // - Success message cleared
        // - Save button enabled
        await expect.poll(readBadges).toContain("Unsaved changes");
        expect(await readBadges()).toContain("Validation results are stale until you validate or save");
        expect(await readBadges()).not.toContain("Last validation passed");
        expect(await readBadges()).not.toContain("Stored config loaded");
        await expect(panel.locator(".page > .message")).toHaveCount(0);
        await expect(panel.locator(".header button", { hasText: "Save" })).toBeEnabled();
    });
}

test("array section scope YAML shows expected_array error on null or scalar input", async ({ page }) => {
    await mountEditor(page);
    await openDevices(page);
    const panel = page.locator("helman-config-editor-panel");

    const consumersSection = panel.locator("details.section-card", {
        has: page.locator(":scope > summary .section-summary-label", { hasText: "Consumers" }),
    });
    await consumersSection.locator(":scope > summary .mode-toggle button", { hasText: "YAML" }).click();
    const editor = consumersSection.locator("ha-yaml-editor");
    await expect(editor).toHaveCount(1);

    const fireYaml = async (value: unknown) => {
        await editor.evaluate((el, val) => {
            el.dispatchEvent(
                new CustomEvent("value-changed", {
                    detail: { value: val, isValid: true },
                    bubbles: true,
                    composed: true,
                }),
            );
        }, value);
    };

    // null input (e.g. comment-only or empty editor)
    await fireYaml(null);
    await expect(consumersSection.locator(".yaml-error")).toContainText("YAML for this scope must be a list.");
    await expect(panel.locator(".header button", { hasText: "Save" })).toBeDisabled();

    // scalar input (e.g. string or number)
    await fireYaml("invalid scalar");
    await expect(consumersSection.locator(".yaml-error")).toContainText("YAML for this scope must be a list.");
    await expect(panel.locator(".header button", { hasText: "Save" })).toBeDisabled();

    // valid list input clears the error and enables save
    await fireYaml([{ ...BREAKER, name: "Valid Breaker" }]);
    await expect(consumersSection.locator(".yaml-error")).toHaveCount(0);
    await expect(panel.locator(".header button", { hasText: "Save" })).toBeEnabled();
});

test("validation errors surface on the nested card they name", async ({ page }) => {
    const issue = (path: string, message: string) => ({
        section: "devices",
        path,
        code: "x",
        message,
    });
    await mountEditor(page, DEVICES, {
        valid: false,
        errors: [
            issue("devices.consumers[1].children[1].controls", "lamp needs a switch"),
            issue("devices.consumers[1].children", "study children rule"),
            issue("devices.consumers[0].children[0].consumption.projection", "obyvak projection"),
        ],
        warnings: [],
    });
    await openDevices(page);
    await page
        .locator("helman-config-editor-panel")
        .locator(".actions button", { hasText: "Validate" })
        .click();

    const issues = (id: string) =>
        page.evaluate(
            (id) =>
                window
                    .__own(id, ".device-issues li")
                    .map((item) => item.lastElementChild?.textContent?.trim()),
            id,
        );
    await expect.poll(() => issues("lamp")).toEqual(["lamp needs a switch"]);
    expect(await issues("study")).toEqual(["study children rule"]);
    expect(await issues("klima_obyvak")).toEqual(["obyvak projection"]);
    expect(await issues("jistic_klimatizace_energy")).toEqual([]);
    expect(
        await page.evaluate(() =>
            window.__own("lamp", '.device-badge[data-badge="issues"]')[0]?.textContent?.trim(),
        ),
    ).toBe("Issues: 1");
});

test("the empty state says nothing is imported and offers Add device", async ({ page }) => {
    await mountEditor(page, []);
    await openDevices(page);
    const panel = page.locator("helman-config-editor-panel");

    await expect(panel.locator(".devices-empty")).toContainText(
        "Nothing is imported automatically after installation",
    );
    await expect(panel.locator(".add-device")).toHaveText("Add device");
    await expect(panel.locator("details.device-card")).toHaveCount(0);
});

const inverter = (page: Page) => page.evaluate(() => window.__devicesConfig().energy_nodes?.inverter);

test("the inverter is edited first on the Energy nodes tab", async ({ page }) => {
    await mountEditor(page);
    const panel = page.locator("helman-config-editor-panel");
    await openEditorTab(page, "Energy nodes");

    expect((await tabSections(page)).map((section) => section.label)).toEqual([
        "Inverter",
        "House",
        "Solar",
        "Battery",
        "Grid",
    ]);
    await openSectionCard(page, "Inverter");
    // Laid out straight in its section: no card inside it repeats the title.
    const card = panel.locator(".inverter-section");
    await expect(card.locator("details.list-card, .card-title")).toHaveCount(0);
    await expect(card.locator(":scope > details.section-card > summary .section-summary-label")).toHaveText([
        "Identity",
        "Controls",
        "Action options",
    ]);
    await card.evaluate((card) => {
        const field = Array.from(card.querySelectorAll(".field")).find(
            (candidate) => candidate.querySelector("label")?.textContent?.trim() === "Stop export option",
        );
        const input = field?.querySelector("input") as HTMLInputElement;
        input.value = "Feed-in Priority";
        input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    });
    await expect
        .poll(async () => (await inverter(page))?.controls.mode.options.stop_export)
        .toBe("Feed-in Priority");
    await expect(
        card.locator("helman-entity-group").evaluate((group: any) => group.path.join(".")),
    ).resolves.toBe("energy_nodes.inverter.controls.mode.entity_id");
    // The consumer list never holds it.
    expect((await config(page)).map((device) => device.id)).toEqual([BREAKER.id, STUDY.id, BOILER.id]);
});

test("the inverter section is always there, like House: no add or remove, and editing it creates the mapping", async ({
    page,
}) => {
    await mountEditor(page, [BOILER], undefined, null);
    const panel = page.locator("helman-config-editor-panel");
    await openEditorTab(page, "Energy nodes");
    await openSectionCard(page, "Inverter");

    const section = panel.locator(".inverter-section");
    await expect(section).toHaveCount(1);
    await expect(panel.locator(".add-button", { hasText: /inverter/i })).toHaveCount(0);
    await expect(section.locator("button.danger")).toHaveCount(0);
    expect(await inverter(page)).toBeUndefined();

    await section.evaluate((card) => {
        const field = Array.from(card.querySelectorAll(".field")).find(
            (candidate) => candidate.querySelector("label")?.textContent?.trim() === "Stop export option",
        );
        const input = field?.querySelector("input") as HTMLInputElement;
        input.value = "Feed-in Priority";
        input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    });
    // A mapping, not a list entry: its id, kind and name are implied.
    await expect
        .poll(() => inverter(page))
        .toEqual({ controls: { mode: { options: { stop_export: "Feed-in Priority" } } } });
    expect((await config(page)).map((device) => device.kind)).toEqual(["generic"]);
});

test("clearing a custom inverter's settings deconfigures it, with no remove button needed", async ({ page }) => {
    await mountEditor(page, [BOILER], undefined, {
        controls: { mode: { entity_id: "select.solax_charger_use_mode" } },
    });
    const panel = page.locator("helman-config-editor-panel");
    await openEditorTab(page, "Energy nodes");
    await openSectionCard(page, "Inverter");

    await panel.locator(".inverter-section helman-entity-group").evaluate((group) => {
        group.shadowRoot?.querySelector("ha-entity-picker")?.dispatchEvent(new CustomEvent("value-changed", {
            detail: { value: "" }, bubbles: true, composed: true,
        }));
    });
    // Cleared, not written as "": the emptied mapping goes with it.
    await expect.poll(() => inverter(page)).toBeUndefined();
    await expect(panel.locator(".inverter-section")).toHaveCount(1);
});

test("the Devices tab has no inverter section", async ({ page }) => {
    await mountEditor(page);
    const panel = page.locator("helman-config-editor-panel");
    await openDevices(page);

    await expect(panel.locator(".inverter-section")).toHaveCount(0);
    await expect(panel.locator(".section-summary-label", { hasText: /^(System|Inverter)$/ })).toHaveCount(0);
});

test("the EV charger gets a meter and its lists but no projection", async ({ page }) => {
    await mountEditor(page, [
        {
            kind: "ev_charger",
            schedulable: true,
            id: "ev",
            name: "EV Charging",
            limits: { max_charging_power_kw: 11 },
            controls: {
                charge: { entity_id: "switch.ev_charge" },
                use_mode: { entity_id: "input_select.ev_use_mode", values: {} },
                eco_gear: { entity_id: "input_select.ev_eco_gear", values: {} },
            },
            vehicles: [],
            consumption: { energy_entity_id: "sensor.ev_energy_total" },
        },
    ]);
    await openDevices(page);

    const sections = await page.evaluate(() =>
        window.__own("ev", ".section-summary-label").map((label) => label.textContent?.trim()),
    );
    expect(sections).toEqual([
        "Identity",
        "Groups and phase",
        "Measurements",
        "Controls",
        "Use modes",
        "Eco gears",
        "Vehicles",
    ]);
});

const candidate = (entityId: string) => ({
  entityId,
  name: "Breaker switch",
  reasons: [{ code: "same_device" }, { code: "name_match" }],
  rank: 1,
});

test("viewing ambiguous suggestions keeps the draft clean and preserves other choices", async ({ page }) => {
    const device = { id: "breaker", controls: { switch: { entity_id: "switch.anchor" } } };
    await mountEditor(page, [device]);
    await openDevices(page);
    await page.evaluate(() => { window.__card("breaker")!.open = true; });
    await deviceResponse(page, "helman/suggest_device_entities", {
        energy: [candidate("sensor.energy_a"), candidate("sensor.energy_b")],
        power: [candidate("sensor.power_a"), candidate("sensor.power_b")],
        switch: [],
    });
    await page.locator(".apply-suggestions").click();
    await expect(page.locator('select.suggestion-candidates[data-field="energy"]')).toBeVisible();
    await expect(page.locator("helman-config-editor-panel .status-row .badge", { hasText: "Unsaved changes" })).toHaveCount(0);
    expect(await config(page)).toEqual([device]);
    await page.locator('select.suggestion-candidates[data-field="energy"]').selectOption("sensor.energy_b");
    await expect(page.locator('select.suggestion-candidates[data-field="power"]')).toBeVisible();
    await page.locator('select.suggestion-candidates[data-field="power"]').selectOption("sensor.power_a");
    expect((await config(page))[0].consumption).toEqual({ energy_entity_id: "sensor.energy_b", power_entity_id: "sensor.power_a" });
});

async function deviceResponse(
  page: Page,
  type: string,
  response: unknown,
  deferred = false,
): Promise<void> {
  await page.evaluate(
    ({ type, response, deferred }) => {
      const panel = document.querySelector("helman-config-editor-panel") as ConfigEditorPanel;
      window.__setMockReply(panel.hass, type, async (request: any) => {
        (window as any).__deviceRequest = request;
        if (deferred)
          return new Promise((resolve) => {
            (window as any).__resolveDeviceRequest = () => resolve(response);
          });
        return response;
      });
    },
    { type, response, deferred },
  );
}

function importResponse(
  devices: unknown[],
  overrides: Record<string, unknown> = {},
) {
  return {
    devices,
    additions: [
      {
        deviceId: "restored",
        energyEntityId: "sensor.restored",
        powerEntityId: null,
        parentId: null,
      },
    ],
    powerEntities: [],
    nestingChanges: [],
    skippedRows: [],
    warnings: [],
    validation: { valid: true, errors: [] },
    ...overrides,
  };
}

test("Apply suggestions fills empty singleton fields and exposes all six switches for selection", async ({
  page,
}) => {
  const passive = {
    id: "breaker",
    consumption: { energy_entity_id: "sensor.energy" },
  };
  await mountEditor(page, [passive]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("breaker")!.open = true;
  });
  await deviceResponse(page, "helman/suggest_device_entities", {
    energy: [candidate("sensor.other")],
    power: [candidate("sensor.power")],
    switch: Array.from({ length: 6 }, (_, index) =>
      candidate(`switch.breaker_${index}`),
    ),
  });
  await page.locator(".apply-suggestions").click();
  await expect
    .poll(async () => (await config(page))[0].consumption.power_entity_id)
    .toBe("sensor.power");
  expect((await config(page))[0].consumption.energy_entity_id).toBe(
    "sensor.energy",
  );
  expect((await config(page))[0].controls).toBeUndefined();
  await expect(
    page.locator('select.suggestion-candidates[data-field="switch"] option'),
  ).toHaveCount(7);
  await expect(
    page.locator('select.suggestion-candidates[data-field="switch"]'),
  ).toContainText("Same Home Assistant device, Name matches the device");
  await page
    .locator('select.suggestion-candidates[data-field="switch"]')
    .selectOption("switch.breaker_4");
  expect((await config(page))[0].controls.switch.entity_id).toBe(
    "switch.breaker_4",
  );
  await deviceResponse(page, "helman/suggest_device_entities", {
    energy: [],
    power: [candidate("sensor.replace")],
    switch: [candidate("switch.replace")],
  });
  await page.locator(".apply-suggestions").click();
  // The answer has landed: nothing it offers may replace a picked entity.
  await expect.poll(async () => (await mockRequests(page))
    .filter((request) => request.type === "helman/suggest_device_entities").length).toBe(2);
  await editorSettled(page);
  expect((await config(page))[0].consumption.power_entity_id).toBe(
    "sensor.power",
  );
  expect((await config(page))[0].controls.switch.entity_id).toBe(
    "switch.breaker_4",
  );
});

test("import preview cancel is inert and apply changes only the draft with moves and overlap warnings", async ({
  page,
}) => {
  const parent = {
    id: "parent",
    consumption: { energy_entity_id: "sensor.parent" },
  };
  const child = {
    id: "child",
    consumption: { energy_entity_id: "sensor.child" },
    children: [
      {
        id: "plug",
        schedulable: true,
        controls: { switch: { entity_id: "switch.plug" } },
      },
    ],
  };
  const restored = {
    id: "restored",
    consumption: {
      energy_entity_id: "sensor.restored",
      power_entity_id: "sensor.restored_power",
    },
  };
  await mountEditor(page, [parent, child]);
  await openDevices(page);
  await deviceResponse(
    page,
    "helman/preview_energy_import",
    importResponse([{ ...parent, children: [child] }, restored], {
      additions: [
        {
          deviceId: "restored",
          energyEntityId: "sensor.restored",
          powerEntityId: "sensor.restored_power",
          parentId: null,
        },
      ],
      nestingChanges: [
        { deviceId: "child", fromParentId: null, parentId: "parent" },
      ],
      skippedRows: [
        {
          energy_entity_id: "external:stat",
          reason: "external_statistic",
          device_id: null,
        },
      ],
      warnings: [
        {
          energy_entity_id: "sensor.pool_heater",
          device_id: "climate-pool",
          reason: "schedulable",
        },
      ],
    }),
  );
  await page.locator(".import-energy").click();
  await expect(page.locator(".energy-import-preview")).toContainText(
    "restored — sensor.restored, sensor.restored_power",
  );
  await expect(page.locator(".energy-import-preview")).toContainText(
    "child → parent",
  );
  // Codes from the backend are worded by the editor's translations.
  await expect(page.locator(".energy-import-preview")).toContainText(
    "Energy reports sensor.pool_heater inside the meter of schedulable device climate-pool",
  );
  await expect(page.locator(".energy-import-preview")).toContainText(
    "external:stat — an external statistic, not an entity",
  );
  await page.locator(".cancel-energy-import").click();
  expect(await config(page)).toEqual([parent, child]);
  // The move shifts "child" off devices.consumers[1]; its YAML state must not follow the path.
  await page.evaluate(() => {
    window
      .__own("child", "summary .mode-toggle button")
      .find((button) => button.textContent?.trim() === "YAML")
      ?.click();
  });
  await expect(page.locator("ha-yaml-editor")).toHaveCount(1);
  await page.locator(".import-energy").click();
  await page.locator(".apply-energy-import").click();
  expect(await config(page)).toEqual([
    { ...parent, children: [child] },
    restored,
  ]);
  await expect(page.locator("ha-yaml-editor")).toHaveCount(0);
  await expect(page.locator(".energy-import-preview")).toHaveCount(0);
  await deviceResponse(
    page,
    "helman/preview_energy_import",
    importResponse(await config(page), { additions: [] }),
  );
  await page.locator(".import-energy").click();
  await expect(page.locator(".energy-import-preview")).toContainText(
    "No changes to apply",
  );
});

test("late suggestions and previews are discarded after the draft changes", async ({
  page,
}) => {
  const device = {
    id: "breaker",
    consumption: { energy_entity_id: "sensor.energy" },
  };
  await mountEditor(page, [device]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("breaker")!.open = true;
  });
  await deviceResponse(
    page,
    "helman/suggest_device_entities",
    { energy: [], power: [candidate("sensor.stale")], switch: [] },
    true,
  );
  await page.locator(".apply-suggestions").click();
  await page.waitForFunction(() => !!(window as any).__resolveDeviceRequest);
  await renameDevice(page, "breaker", "New draft name");
  await page.evaluate(() => (window as any).__resolveDeviceRequest());
  await editorSettled(page);
  expect((await config(page))[0].consumption.power_entity_id).toBeUndefined();
  await deviceResponse(
    page,
    "helman/preview_energy_import",
    importResponse([]),
    true,
  );
  await page.locator(".import-energy").click();
  await renameDevice(page, "breaker", "Still newer");
  await page.evaluate(() => (window as any).__resolveDeviceRequest());
  await editorSettled(page);
  await expect(page.locator(".energy-import-preview")).toHaveCount(0);
  expect((await config(page))[0].name).toBe("Still newer");
});

test("visible candidates disappear when the draft is replaced outside a field edit", async ({
  page,
}) => {
  const device = {
    id: "breaker",
    consumption: { energy_entity_id: "sensor.energy" },
  };
  await mountEditor(page, [device]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("breaker")!.open = true;
  });
  await deviceResponse(page, "helman/suggest_device_entities", {
    energy: [],
    power: [candidate("sensor.old_a"), candidate("sensor.old_b")],
    switch: [],
  });
  await page.locator(".apply-suggestions").click();
  await expect(
    page.locator('select.suggestion-candidates[data-field="power"]'),
  ).toHaveCount(1);
  // YAML editors and reloads assign the draft directly, keeping the device id.
  const panel = page.locator("helman-config-editor-panel");
  await panel.locator(".scope-toolbar .mode-toggle button", { hasText: "YAML" }).click();
  await panel.locator("ha-yaml-editor").evaluate((editor) => {
    editor.dispatchEvent(new CustomEvent("value-changed", {
      detail: { value: { consumers: [{ id: "breaker", consumption: { energy_entity_id: "sensor.new" } }] }, isValid: true },
      bubbles: true,
      composed: true,
    }));
  });
  await expect(
    page.locator('select.suggestion-candidates[data-field="power"]'),
  ).toHaveCount(0);
});

test("invalid import cannot be applied and empty state offers import", async ({
  page,
}) => {
  await mountEditor(page, []);
  await openDevices(page);
  await expect(page.locator(".devices-empty")).toBeVisible();
  // Importing is a list action, offered beside "Add device" below the list.
  await expect(
    page.locator(".section-footer:has(.add-device) .import-energy"),
  ).toHaveCount(1);
  await deviceResponse(
    page,
    "helman/preview_energy_import",
    importResponse([], {
      validation: {
        valid: false,
        errors: [{ path: "devices.consumers[0]", message: "Invalid draft" }],
      },
    }),
  );
  await page.locator(".import-energy").click();
  await expect(page.locator(".apply-energy-import")).toBeDisabled();
  await expect(page.locator(".energy-import-preview")).toContainText(
    "The import would add errors of these kinds.",
  );
  expect(await config(page)).toEqual([]);
});

test("Apply suggestions is disabled until the device has an entity to anchor on", async ({
  page,
}) => {
  await mountEditor(page, [{ id: "blank", name: "Blank" }]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("blank")!.open = true;
  });
  await expect(page.locator(".apply-suggestions")).toBeDisabled();
});

test("suggestions are anchored on the switching control, never a mode select", async ({
  page,
}) => {
  // The mode select is listed first in the config but never anchors: it may
  // belong to another integration's device. Entity ids are trimmed.
  const ev = {
    id: "garage-ev",
    kind: "ev_charger",
    controls: {
      use_mode: { entity_id: "input_select.ev_mode" },
      charge: { entity_id: " switch.ev_charge " },
    },
  };
  await mountEditor(page, [ev]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("garage-ev")!.open = true;
  });
  await deviceResponse(page, "helman/suggest_device_entities", {
    energy: [candidate("sensor.ev_energy")],
    power: [candidate("sensor.ev_power")],
    switch: [],
  });
  await page.locator(".apply-suggestions").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__deviceRequest?.anchor_entity_ids))
    .toEqual(["switch.ev_charge"]);
  await expect
    .poll(async () => (await config(page))[0].consumption)
    .toEqual({ energy_entity_id: "sensor.ev_energy", power_entity_id: "sensor.ev_power" });
});

test("a device's meter and climate control lead its anchors", async ({ page }) => {
  await mountEditor(page, [
    {
      id: "ac",
      kind: "climate",
      consumption: { energy_entity_id: "sensor.ac_energy" },
      controls: { climate: { entity_id: "climate.ac" } },
    },
  ]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("ac")!.open = true;
  });
  await deviceResponse(page, "helman/suggest_device_entities", {
    energy: [],
    power: [],
    switch: [],
  });
  await page.locator(".apply-suggestions").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__deviceRequest?.anchor_entity_ids))
    .toEqual(["sensor.ac_energy", "climate.ac"]);
});

test("a charger with only its mode select has nothing to anchor on", async ({ page }) => {
  // Its HA device may be the car's or evcc's, whose sensors must not be
  // suggested as the charger's meter.
  await mountEditor(page, [
    {
      id: "garage-ev",
      kind: "ev_charger",
      controls: { use_mode: { entity_id: "select.evcc_mode" } },
    },
  ]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("garage-ev")!.open = true;
  });
  await expect(page.locator(".apply-suggestions")).toBeDisabled();
});

test("a failed suggestion request shows a readable error that a retry clears", async ({
  page,
}) => {
  const device = {
    id: "breaker",
    consumption: { energy_entity_id: "sensor.energy" },
  };
  await mountEditor(page, [device]);
  await openDevices(page);
  await page.evaluate(() => {
    window.__card("breaker")!.open = true;
    const panel = document.querySelector("helman-config-editor-panel") as ConfigEditorPanel;
    window.__setMockReply(panel.hass, "helman/suggest_device_entities", () =>
      Promise.reject({ code: "unknown_error" }));
  });
  await page.locator(".apply-suggestions").click();
  await expect(page.locator(".message.error")).toHaveText(
    "Failed to load entity suggestions.",
  );
  await deviceResponse(page, "helman/suggest_device_entities", {
    energy: [],
    power: [],
    switch: [],
  });
  await page.locator(".apply-suggestions").click();
  await expect(page.locator(".message.error")).toHaveCount(0);
});

test("an up-to-date Energy preview cannot dirty an unchanged draft", async ({ page }) => {
    const device = { id: "breaker", consumption: { energy_entity_id: "sensor.energy" } };
    await mountEditor(page, [device]);
    await openDevices(page);
    await deviceResponse(page, "helman/preview_energy_import", importResponse([device], { additions: [] }));
    await page.locator(".import-energy").click();
    await expect(page.locator(".energy-import-preview")).toContainText("No changes to apply");
    await expect(page.locator(".apply-energy-import")).toBeDisabled();
    await expect(page.locator("helman-config-editor-panel .status-row .badge", { hasText: "Unsaved changes" })).toHaveCount(0);
    expect(await config(page)).toEqual([device]);
});

test("routine hass snapshots retain pending suggestions and import previews", async ({ page }) => {
    const device = { id: "breaker", consumption: { energy_entity_id: "sensor.energy" } };
    await mountEditor(page, [device]);
    await openDevices(page);
    await page.evaluate(() => { window.__card("breaker")!.open = true; });
    await deviceResponse(page, "helman/suggest_device_entities", { energy: [], power: [candidate("sensor.power")], switch: [] }, true);
    await page.locator(".apply-suggestions").click();
    await page.waitForFunction(() => !!(window as any).__resolveDeviceRequest);
    await page.evaluate(() => {
        const panel = document.querySelector("helman-config-editor-panel") as ConfigEditorPanel;
        panel.hass = { ...panel.hass, states: { ...panel.hass.states } };
        (window as any).__resolveDeviceRequest();
        delete (window as any).__resolveDeviceRequest;
    });
    await expect.poll(async () => (await config(page))[0].consumption.power_entity_id).toBe("sensor.power");
    await deviceResponse(page, "helman/preview_energy_import", importResponse(await config(page), { additions: [] }), true);
    await page.locator(".import-energy").click();
    await page.waitForFunction(() => !!(window as any).__resolveDeviceRequest);
    await page.evaluate(() => {
        const panel = document.querySelector("helman-config-editor-panel") as ConfigEditorPanel;
        panel.hass = { ...panel.hass, states: { ...panel.hass.states } };
        (window as any).__resolveDeviceRequest();
    });
    await expect(page.locator(".energy-import-preview")).toBeVisible();
});

for (const hasPower of [false, true]) {
    test(`shared-meter energy suggestions require a usable power sensor: ${hasPower}`, async ({ page }) => {
        const parent = {
            id: "parent",
            consumption: { energy_entity_id: "sensor.parent_energy", power_entity_id: "sensor.parent_power" },
            children: [
                { id: "first", controls: { switch: { entity_id: "switch.first" } } },
                { id: "second", controls: { switch: { entity_id: "switch.second" } } },
            ],
        };
        await mountEditor(page, [parent]);
        await openDevices(page);
        await page.evaluate(() => {
            window.__card("parent")!.open = true;
            window.__card("first")!.open = true;
        });
        await openSection(page, "parent", "Children");
        await deviceResponse(page, "helman/suggest_device_entities", {
            energy: [candidate("sensor.first_energy")],
            power: hasPower ? [candidate("sensor.first_power")] : [],
            switch: [],
        });
        await page.locator('details[data-device-id="first"] .apply-suggestions').click();
        if (hasPower) {
            await expect.poll(async () => (await config(page))[0].children[0].consumption).toEqual({ energy_entity_id: "sensor.first_energy", power_entity_id: "sensor.first_power" });
        } else {
            await expect(page.locator('details[data-device-id="first"] select.suggestion-candidates[data-field="energy"]')).toBeVisible();
            expect(await config(page)).toEqual([parent]);
            await expect(page.locator("helman-config-editor-panel .status-row .badge", { hasText: "Unsaved changes" })).toHaveCount(0);
        }
    });
}

test("suggestions preserve a climate child's control and shared meter", async ({ page }) => {
    await mountEditor(page, [BREAKER]);
    await openDevices(page);
    await page.evaluate(() => {
        window.__card("jistic_klimatizace_energy")!.open = true;
        window.__card("klima_obyvak")!.open = true;
    });
    await openSection(page, "jistic_klimatizace_energy", "Children");
    await deviceResponse(page, "helman/suggest_device_entities", {
        energy: [candidate("sensor.jistic_klimatizace_energy")],
        power: [],
        switch: [candidate("switch.breaker")],
    });
    await page.locator('details[data-device-id="klima_obyvak"] .apply-suggestions').click();
    await expect.poll(async () => (await config(page))[0].children[0].controls).toEqual({ climate: { entity_id: "climate.klima_obyvak" } });
    expect((await config(page))[0].children[0].consumption.energy_entity_id).toBeUndefined();
});

test("suggestions on a cover device only fill cover control, never conflicting with switch", async ({ page }) => {
    const COVER_DEV = {
        id: "awning",
        name: "Awning",
        consumption: { energy_entity_id: "sensor.awning_energy" },
        controls: { cover: {} },
    };
    await mountEditor(page, [COVER_DEV]);
    await openDevices(page);
    await page.evaluate(() => {
        window.__card("awning")!.open = true;
    });
    await deviceResponse(page, "helman/suggest_device_entities", {
        energy: [candidate("sensor.awning_energy")],
        power: [candidate("sensor.awning_power")],
        switch: [candidate("switch.awning_unused")],
        cover: [candidate("cover.awning_gate")],
    });
    await page.locator('details[data-device-id="awning"] .apply-suggestions').click();
    await expect.poll(async () => (await config(page))[0].controls).toEqual({ cover: { entity_id: "cover.awning_gate" } });
    expect((await config(page))[0].controls.switch).toBeUndefined();
    expect((await config(page))[0].consumption.power_entity_id).toBe("sensor.awning_power");
});


/** What `helman/preview_energy_export` answers: nothing to change, unless overridden. */
function exportResponse(overrides: Record<string, unknown> = {}) {
    return {
        rows: [],
        added: [],
        removed: [],
        changed: [],
        unchanged: [],
        orderChanged: false,
        skipped: [],
        fingerprint: "fp-1",
        ...overrides,
    };
}

const ENERGY_BREAKER_ROW = {
    stat_consumption: "sensor.jistic_klimatizace_energy",
    stat_rate: "sensor.jistic_klimatizace_power",
    name: "AC breaker",
};

test("the Energy export preview lists each change and Apply sends its fingerprint", async ({ page }) => {
    await mountEditor(page, [BREAKER]);
    await openDevices(page);
    // The sync switch beside it draws its own label.
    await expect(
        page.locator("helman-config-editor-panel .toggle-label", { has: page.locator(".energy-dashboard-sync") }),
    ).toHaveText("Keep the Energy dashboard in sync");
    await deviceResponse(page, "helman/preview_energy_export", exportResponse({
        added: [ENERGY_BREAKER_ROW],
        removed: [{ stat_consumption: "sensor.pool_energy", name: "Pool" }],
        changed: [{
            before: { stat_consumption: "sensor.helman_share_energy_klima_obyvak", name: "Old" },
            after: { stat_consumption: "sensor.helman_share_energy_klima_obyvak", name: "Obývák" },
        }],
        skipped: [{ deviceId: "garage-ev", name: "Garage EV", reason: "no_energy_entity" }],
    }));
    await page.locator(".export-energy").click();
    const preview = page.locator(".energy-export-preview");
    for (const text of [
        "Add: AC breaker — sensor.jistic_klimatizace_energy, sensor.jistic_klimatizace_power",
        "Remove: Pool — sensor.pool_energy",
        "Change: Obývák — name: Old → Obývák",
        "Skipped: Garage EV — no energy entity to export",
    ]) {
        await expect(preview).toContainText(text);
    }
    await deviceResponse(page, "helman/apply_energy_export", { written: true });
    await page.locator(".apply-energy-export").click();
    await expect(page.locator("helman-config-editor-panel .message.success")).toHaveText("Energy dashboard devices updated.");
    await expect(preview).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__deviceRequest)).toMatchObject({
        type: "helman/apply_energy_export",
        fingerprint: "fp-1",
    });
});

for (const { name, overrides, text, enabled } of [
    { name: "an order-only change", overrides: { orderChanged: true, unchanged: [ENERGY_BREAKER_ROW] }, text: "Order changes to match Helman's device tree.", enabled: true },
    { name: "no change", overrides: { unchanged: [ENERGY_BREAKER_ROW] }, text: "The Energy dashboard already matches.", enabled: false },
]) {
    test(`the Energy export preview of ${name} ${enabled ? "can" : "cannot"} be applied`, async ({ page }) => {
        await mountEditor(page, [BREAKER]);
        await openDevices(page);
        await deviceResponse(page, "helman/preview_energy_export", exportResponse(overrides));
        await page.locator(".export-energy").click();
        await expect(page.locator(".energy-export-preview")).toContainText(text);
        await expect(page.locator(".apply-energy-export")).toBeEnabled({ enabled });
    });
}

test("the Energy export waits for unsaved device changes, not for unrelated ones", async ({ page }) => {
    await mountEditor(page, [BREAKER]);
    await openDevices(page);
    await deviceResponse(page, "helman/preview_energy_export", exportResponse({ orderChanged: true }));
    await page.locator(".export-energy").click();
    await expect(page.locator(".energy-export-preview")).toBeVisible();

    await editDocumentYaml(page, { forecast_days: 3 });
    await expect(page.locator(".export-energy")).toBeEnabled();
    // An edit after the preview opened leaves it behind.
    await expect(page.locator(".energy-export-preview")).toHaveCount(0);

    await editDocumentYaml(page, { devices: { consumers: [{ ...BREAKER, name: "Renamed" }] } });
    await expect(page.locator(".export-energy")).toBeDisabled();
    await expect(page.locator(".export-energy-hint")).toHaveText("Save first: the export uses the saved devices.");
});

test("a save whose Energy sync failed says so as a warning", async ({ page }) => {
    await mountEditor(page, [BREAKER]);
    await openDevices(page);
    await deviceResponse(page, "helman/save_config", {
        success: true,
        validation: { valid: true, errors: [], warnings: [] },
        reloadStarted: true,
        energySynced: false,
        energySyncError: "Energy dashboard sync failed",
    });
    await page.locator("helman-config-editor-panel").getByRole("button", { name: "Save and reload" }).click();
    await expect(page.locator("helman-config-editor-panel .message.warning")).toHaveText(
        "Config saved, but the Energy dashboard was not updated: Energy dashboard sync failed",
    );
});
