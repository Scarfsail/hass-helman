import { expect, test, type Page } from "@playwright/test";
import type { HouseModesPayload } from "../cards/helman-api";
import type { JsonObject } from "../cards/shared/config/types";
import { dropMember, editDocumentYaml, expandSections, mountConfigEditor, openEditorTab, openSectionCard } from "./support/config-editor";
import { configDoc } from "./support/payload-builders";
import { mockRequests } from "./support/mock-hass";

/** The list of house modes under Energy nodes → House. */

const VACATION = { id: "vacation", name: "Vacation", icon: "mdi:beach", color: "#f97316", own_forecast: true };
const NIGHT = { id: "night", name: "Night", icon: "mdi:weather-night", color: "#6366f1" };

const PERIODS: HouseModesPayload["periods"] = [
    { id: "a", mode: "vacation", start: "2026-05-01T08:00:00+02:00", end: "2026-05-03T19:30:00+02:00" },
    { id: "b", mode: "vacation", start: "2099-07-11T18:00:00+02:00", end: null },
    { id: "c", mode: "night", start: "2026-06-01T22:00:00+02:00", end: "2026-06-02T06:00:00+02:00" },
];

async function mount(page: Page, modes?: JsonObject[], consumers: JsonObject[] = []): Promise<void> {
    const option = (id: string, learnedHours: number, ownForecast: boolean) =>
        ({ id, option: id, name: null, icon: null, color: null, ownForecast, learnedHours, inUse: learnedHours > 0 });
    await mountConfigEditor(page, {
        config: configDoc({
            ...(modes ? { energy_nodes: { house: { modes } } } : {}),
            ...(consumers.length ? { devices: { consumers } } : {}),
        }),
        tab: "Energy nodes",
        arg: {
            modes: [option("normal", 1344, true), option("vacation", 237.6, true), option("night", 0, false), option("away", 0, false)],
            periods: PERIODS, forecastPeriods: [],
        } satisfies HouseModesPayload,
        replies: (payload) => ({ "helman/get_house_modes": payload }),
    });
}

const rows = (page: Page) => page.locator("[data-house-mode]");
const row = (page: Page, id: string) => page.locator(`[data-house-mode="${id}"]`);
const name = (page: Page, id: string) => row(page, id).getByRole("textbox", { name: "Mode name" });
const dialog = (page: Page) => page.getByRole("alertdialog");
const remove = (page: Page, id: string) => row(page, id).getByRole("button", { name: "Remove" }).click();

async function add(page: Page, typed: string): Promise<void> {
    await page.getByRole("button", { name: "Add mode" }).click();
    const input = page.locator(".new-house-mode");
    await expect(input).toBeFocused();
    await input.fill(typed);
    await input.press("Enter");
}

/** What the next save sends: the modes, and the confirmed deletions. */
async function save(page: Page): Promise<{ modes: unknown; removed: unknown }> {
    const saves = async () => (await mockRequests(page)).filter((request) => request.type === "helman/save_config");
    const before = (await saves()).length;
    await page.getByRole("button", { name: "Save and reload" }).click();
    await expect.poll(async () => (await saves()).length).toBe(before + 1);
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);
    const sent = (await saves()).pop()!;
    return { modes: (sent.config as any).energy_nodes?.house?.modes, removed: sent.remove_house_modes };
}

test("the first edit writes Vacation out as it is, and a new mode keeps its id over a rename", async ({ page }) => {
    await mount(page);
    await expect(rows(page)).toHaveCount(2);
    await expect(row(page, "vacation")).toContainText("9.9 days learned");
    await add(page, "Návštěva");
    await add(page, "Normal");
    await expect(row(page, "navsteva")).toContainText("counts as Normal");
    await name(page, "navsteva").fill("Guests");
    await name(page, "navsteva").press("Tab");
    expect(await save(page)).toEqual({ removed: undefined, modes: [
        VACATION, { id: "navsteva", name: "Guests", color: "#3b82f6" }, { id: "normal_2", name: "Normal", color: "#14b8a6" },
    ] });
});

test("icon, colour and own forecast are set per mode", async ({ page }) => {
    await mount(page, [{ id: "away", name: "Away" }]);
    await expect(row(page, "away").locator(".house-mode-look ha-icon")).toHaveJSProperty("icon", "mdi:home-clock-outline");
    await row(page, "away").locator("ha-selector").evaluate((picker) =>
        picker.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "mdi:lock" } })));
    await row(page, "away").getByLabel("Colour").fill("#112233");
    await row(page, "away").locator("ha-switch").evaluate((element) => {
        (element as HTMLInputElement).checked = true;
        element.dispatchEvent(new Event("change"));
    });
    await expect(row(page, "away").locator(".house-mode-look ha-icon")).toHaveJSProperty("icon", "mdi:lock");
    await expect(row(page, "away")).toContainText("under 12 hours learned · uses Normal");
    expect((await save(page)).modes).toEqual([
        { id: "away", name: "Away", icon: "mdi:lock", color: "#112233", own_forecast: true },
    ]);
});

test("reordering moves a mode and no colour, also where none was stored", async ({ page }) => {
    await mount(page, [{ id: "away", name: "Away" }, NIGHT, { id: "guests", name: "Guests" }]);
    await page.locator("ha-sortable:has([data-house-mode])").evaluate((list) =>
        list.dispatchEvent(new CustomEvent("item-moved", { detail: { oldIndex: 0, newIndex: 2 } })));
    await expect(rows(page).locator(".house-mode-name")).toHaveCount(3);
    expect((await save(page)).modes).toEqual([
        NIGHT, { id: "guests", name: "Guests", color: "#14b8a6" }, { id: "away", name: "Away", color: "#f97316" },
    ]);
});

test("deleting a mode says what goes, changes nothing when cancelled, and is sent with the save alone", async ({ page }) => {
    await mount(page, [VACATION, NIGHT, { id: "away", name: "Away", color: "#112233" }]);
    for (const { id, text } of [
        { id: "vacation", text: "Its 2 periods and 9.9 days of learned consumption are removed too. Those hours will count as Normal" },
        { id: "night", text: "Its 1 period will be removed too. Those hours count as Normal, as they do now." },
        { id: "away", text: "It has no periods, so no history is lost." },
    ]) {
        await remove(page, id);
        await expect(dialog(page)).toContainText(text);
        await page.keyboard.press("Escape");
        await expect(dialog(page)).toHaveCount(0);
    }
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);

    await remove(page, "vacation");
    await dialog(page).getByRole("button", { name: "Delete with history" }).click();
    await expect(row(page, "vacation")).toHaveCount(0);
    // The old periods belong to the old id until the save.
    await add(page, "Vacation");
    const modes = [NIGHT, { id: "away", name: "Away", color: "#112233" }, { id: "vacation_2", name: "Vacation", color: "#f97316" }];
    expect(await save(page)).toEqual({ modes, removed: ["vacation"] });
    await name(page, "away").fill("Out");
    await name(page, "away").press("Tab");
    expect((await save(page)).removed).toBeUndefined();
});

test("deleting an unused mode reserves its id without authorising history loss", async ({ page }) => {
    await mount(page, [{ ...VACATION, color: "#F97316" }, { id: "away", name: "Away" }]);
    await remove(page, "away");
    await expect(dialog(page)).toContainText("It has no periods");
    await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
    await add(page, "Away");
    await expect(row(page, "away_2").getByLabel("Colour")).toHaveValue("#3b82f6");
    expect((await save(page)).removed).toBeUndefined();
    await add(page, "Away");
    await expect(row(page, "away")).toBeVisible();
});

test("a replacement draft closes the delete dialog and the new mode field", async ({ page }) => {
    await mount(page, [VACATION]);
    const replace = async (replacement: string) => {
        const config = configDoc({ energy_nodes: { house: { modes: [{ ...VACATION, name: replacement }] } } });
        await page.evaluate((json) => {
            const panel = document.querySelector("helman-config-editor-panel") as any;
            window.__setMockReply(panel.hass, "helman/get_config", JSON.parse(json));
            window.__fireDataChanged("config", json);
        }, JSON.stringify(config));
        await expect(name(page, "vacation")).toHaveValue(replacement);
    };
    await remove(page, "vacation");
    await expect(dialog(page)).toBeVisible();
    await replace("Trip");
    await expect(dialog(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Add mode" }).click();
    await expect(page.locator(".new-house-mode")).toBeFocused();
    await replace("Holiday");
    await expect(page.locator(".new-house-mode")).toHaveCount(0);
});

test("a discarded draft forgets its deletions, and the last mode leaves an empty list", async ({ page }) => {
    await mount(page, [VACATION]);
    page.on("dialog", (question) => void question.accept());
    const deleteVacation = async () => {
        await remove(page, "vacation");
        await dialog(page).getByRole("button", { name: "Delete with history" }).click();
        await expect(rows(page)).toHaveCount(1);
    };
    await deleteVacation();
    await page.getByRole("button", { name: "Reload stored config" }).click();
    await expect(row(page, "vacation")).toBeVisible();
    await add(page, "Night");
    expect((await save(page)).removed).toBeUndefined();
    await remove(page, "night");
    await dialog(page).getByRole("button", { name: "Delete with history" }).click();
    await deleteVacation();
    expect(await save(page)).toEqual({ modes: [], removed: ["night", "vacation"] });
});

test("a save that lost the periods but not the config says so and keeps the draft", async ({ page }) => {
    await mount(page, [VACATION]);
    await page.evaluate(() => {
        const panel = document.querySelector("helman-config-editor-panel") as any;
        window.__setMockReply(panel.hass, "helman/save_config", () => { throw { code: "config_not_stored_periods_removed", message: "x" }; });
    });
    await remove(page, "vacation");
    await dialog(page).getByRole("button", { name: "Delete with history" }).click();
    await page.getByRole("button", { name: "Save and reload" }).click();
    await expect(page.locator(".message.error")).toContainText("the periods of the deleted house modes are already gone");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
});

test("fresh figures leave unsaved edits alone", async ({ page }) => {
    await mount(page, [VACATION]);
    await expect(row(page, "normal")).toContainText("56 days learned · Built in, always first. Assigned devices are on.");
    await name(page, "vacation").fill("Trip");
    await name(page, "vacation").press("Tab");
    await page.evaluate(() => {
        const panel = document.querySelector("helman-config-editor-panel") as any;
        window.__setMockReply(panel.hass, "helman/get_house_modes", {
            modes: [{ id: "normal", learnedHours: 1200, inUse: true }, { id: "vacation", learnedHours: 0, inUse: false }], periods: [],
        });
        window.__fireDataChanged("house_modes");
    });
    await expect(row(page, "normal")).toContainText("50 days learned");
    await expect(row(page, "vacation")).toContainText("under 12 hours learned · uses Normal");
    await expect(name(page, "vacation")).toHaveValue("Trip");
});

/** A device switched by `control`. */
const device = (id: string, name: string, extra: JsonObject = {}, control = "switch"): JsonObject => ({
    id, name, consumption: { energy_entity_id: `sensor.${id}` }, controls: { [control]: { entity_id: `${control}.${id}` } }, ...extra,
});
const AWAY = { id: "away", name: "Away", icon: "mdi:lock", color: "#f59e0b" };
const draft = (page: Page) => page.evaluate(() => (document.querySelector("helman-config-editor-panel") as any).draftConfig);
/** The lists as the draft has them, by device id. */
const lists = async (page: Page) => Object.fromEntries((await draft(page)).devices.consumers.flatMap((item: any) => [item, ...(item.children ?? [])])
    .map((item: any) => [item.id, item.off_in_modes]));
const chips = (page: Page, mode: string) => row(page, mode).locator(".member-chip");
const board = (page: Page) => page.locator('details.more-row[data-row="house_modes"]');
const fixed = (page: Page, mode: string) => row(page, mode).locator(".member-chip:not(.draggable)");
/** The button under `mode` that has it take everything from `source`. */
const linkButton = (page: Page, mode: string, source: string) => row(page, mode).locator(`.mode-chip[data-mode="${source}"]`);
/** Which modes each mode takes from, as the draft has them. */
const links = async (page: Page) => Object.fromEntries((await draft(page)).energy_nodes.house.modes.map((mode: any) => [mode.id, mode.also_off_from]));
const linked = (mode: JsonObject, ...from: string[]): JsonObject => ({ ...mode, also_off_from: from });
const lane = (page: Page, id: string) => board(page).locator(`.group-members[data-group-id="${id}"]`);
const editorChip = (page: Page, id: string, mode: string) =>
    page.locator(`details.device-card[data-device-id="${id}"] > .appliance-body > .more-settings > [data-row="house_modes"] .mode-chip[data-mode="${mode}"]`);
const editorSummary = (page: Page, id: string) =>
    page.locator(`details.device-card[data-device-id="${id}"] > .appliance-body > .more-settings > [data-row="house_modes"] > summary .more-row-summary`);

test("a mode's device list and the device's own editor write the same list", async ({ page }) => {
    await mount(page, [NIGHT, AWAY], [
        device("office", "Office sockets", { children: [device("lamp", "Lamp", {}, "switch")] }),
        device("ac", "Air conditioning", { kind: "climate" }, "climate"),
        device("gate", "Gate", {}, "cover"),
        device("washer", "Washer", { schedulable: true }),
        { id: "meter", name: "Meter", consumption: { energy_entity_id: "sensor.meter" } },
    ]);
    // Only what a mode can switch is offered, children included.
    await expect(lane(page, "").locator(".member-name")).toHaveText(["Office sockets", "Lamp", "Air conditioning"]);
    for (const [id, mode] of [["lamp", "night"], ["office", "night"], ["lamp", "away"]]) {
        await dropMember(board(page), id, mode, "");
    }
    // A duplicate drop leaves both assignments intact, even from another mode.
    for (const from of ["", "night"]) await dropMember(board(page), "lamp", "away", from);
    for (const source of ["", "night", "away"]) {
        const lamp = lane(page, source).locator('[data-device-id="lamp"]');
        for (const [mode, color] of [[NIGHT, "rgb(99, 102, 241)"], [AWAY, "rgb(245, 158, 11)"]] as const) {
            const icon = lamp.getByTitle(mode.name);
            await expect(icon).toHaveJSProperty("icon", mode.icon);
            await expect(icon).toHaveCSS("color", color);
        }
    }
    await expect(chips(page, "night")).toHaveText([/Office sockets/, /Lamp/]);
    await expect(row(page, "night")).toContainText("2 devices");
    await expect(page.locator('[data-row="house_modes"] > summary')).toContainText("Normal · 2 modes · 2 devices");
    const written = { office: ["night"], lamp: ["night", "away"], ac: undefined, gate: undefined, washer: undefined, meter: undefined };
    expect(await lists(page)).toEqual(written);

    await openEditorTab(page, "Devices");
    await openSectionCard(page, "Consumers");
    await expect(editorSummary(page, "lamp")).toHaveText("Off in Night, Away");
    await expect(editorSummary(page, "gate")).toHaveCount(0);
    await expect(editorSummary(page, "washer")).toHaveCount(0);
    for (const mode of ["night", "away"]) await editorChip(page, "lamp", mode).dispatchEvent("click");
    await editorChip(page, "office", "night").dispatchEvent("click");
    await expect(editorSummary(page, "lamp")).toHaveText("no modes");
    expect(await lists(page)).toEqual({ ...written, office: undefined, lamp: undefined });
    await editorChip(page, "office", "night").dispatchEvent("click");
    for (const mode of ["night", "away"]) await editorChip(page, "lamp", mode).dispatchEvent("click");
    expect(await lists(page)).toEqual(written);

    // Its schedule decides from now on.
    await page.locator('details.device-card[data-device-id="lamp"] > .appliance-body .schedulable-field ha-switch').evaluate((element) => {
        (element as HTMLInputElement).checked = true;
        element.dispatchEvent(new Event("change"));
    });
    await expect(editorSummary(page, "lamp")).toHaveCount(0);
    expect(await lists(page)).toEqual({ ...written, lamp: undefined });

    await openEditorTab(page, "Energy nodes");
    await expandSections(page);
    await row(page, "night").getByRole("button", { name: "Do not turn off Office sockets in Night" }).click();
    await expect(chips(page, "night")).toHaveCount(0);
    expect(await lists(page)).toEqual({ ...written, office: undefined, lamp: undefined });

    // A mode that takes from Night has its devices too, and says so.
    await linkButton(page, "away", "night").click();
    await openEditorTab(page, "Devices");
    await openSectionCard(page, "Consumers");
    await editorChip(page, "office", "night").dispatchEvent("click");
    await expect(editorSummary(page, "office")).toHaveText("Off in Night, Away");
    await expect(editorChip(page, "office", "away")).toHaveText(/^\s*Away through Night\s*$/);
    await expect(editorChip(page, "office", "away")).toBeDisabled();
    await expect(editorChip(page, "office", "night")).toBeEnabled();
    expect((await lists(page)).office).toEqual(["night"]);
});

test("dragging between modes moves only the source assignment", async ({ page }) => {
    await mount(page, [NIGHT, AWAY, VACATION], [device("lamp", "Lamp", { off_in_modes: ["night", "away"] })]);
    await dropMember(board(page), "lamp", "vacation", "night");
    expect(await lists(page)).toEqual({ lamp: ["away", "vacation"] });
    await expect(chips(page, "night")).toHaveCount(0);
    await expect(chips(page, "vacation")).toHaveText(/Lamp/);
    await expect(lane(page, "").getByTitle("Night")).toHaveCount(0);
});

test("deleting a mode says how many devices lose it and takes it off them", async ({ page }) => {
    await mount(page, [NIGHT, AWAY], [
        device("office", "Office sockets", { off_in_modes: ["night", "away"], children: [device("lamp", "Lamp", { off_in_modes: ["away"] })] }),
    ]);
    await remove(page, "away");
    await expect(dialog(page)).toContainText("2 devices added to this mode lose it. It happens when you save the settings.");
    await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
    expect(await lists(page)).toEqual({ office: ["night"], lamp: undefined });
});

test("a mode takes everything from another one, and what that makes redundant goes", async ({ page }) => {
    await mount(page, [NIGHT, AWAY, linked(VACATION, "night", "away")], [
        device("hob", "Hob", { off_in_modes: ["night", "away"] }),
        device("oven", "Oven", { off_in_modes: ["away"] }),
        device("lamp", "Lamp", { off_in_modes: ["vacation", "away"] }),
        device("tv", "TV", { off_in_modes: ["night"] }),
    ]);
    // As written: a redundant device is a normal chip, a redundant link a button that is on.
    await expect(chips(page, "vacation").and(page.locator(".draggable"))).toHaveText([/Lamp/]);
    await expect(linkButton(page, "vacation", "night")).toHaveAttribute("aria-pressed", "true");
    await expect(linkButton(page, "vacation", "night")).toBeEnabled();

    await linkButton(page, "away", "night").click();
    expect(await links(page)).toEqual({ night: undefined, away: ["night"], vacation: ["away"] });
    const cleaned = { hob: ["night"], oven: ["away"], lamp: ["away"], tv: ["night"] };
    expect(await lists(page)).toEqual(cleaned);
    // Its own devices first, then those of the other mode.
    await expect(chips(page, "away").locator(".member-name")).toHaveText(["Oven", "Lamp", "Hob", "TV"]);
    await expect(fixed(page, "away").locator(".member-name")).toHaveText(["Hob", "TV"]);
    await expect(row(page, "away")).toContainText("4 devices");
    await expect(fixed(page, "vacation")).toHaveCount(4);
    for (const chip of await fixed(page, "vacation").all()) await expect(chip).toHaveAttribute("title", "Comes from Away");
    await expect(fixed(page, "vacation").getByRole("button")).toHaveCount(0);
    await expect(lane(page, "").locator('[data-device-id="tv"]').getByTitle("Vacation")).toHaveCount(1);

    await expect(linkButton(page, "vacation", "night")).toHaveText(/^\s*Night through Away\s*$/);
    await expect(linkButton(page, "vacation", "night")).toBeDisabled();
    for (const [mode, source] of [["night", "away"], ["night", "vacation"], ["away", "vacation"]]) {
        await expect(linkButton(page, mode, source)).toBeDisabled();
        await expect(linkButton(page, mode, source)).toHaveAttribute("title", /cannot take from each other/);
    }

    await linkButton(page, "away", "night").click();
    expect(await links(page)).toEqual({ night: undefined, away: undefined, vacation: ["away"] });
    expect(await lists(page)).toEqual(cleaned);
    await expect(chips(page, "away").locator(".member-name")).toHaveText(["Oven", "Lamp"]);
});

test("dragging to a mode that takes from the source moves the device, unless it has it another way", async ({ page }) => {
    const GUESTS = { id: "guests", name: "Guests", color: "#112233" };
    await mount(page, [NIGHT, linked(AWAY, "night", "guests"), GUESTS], [
        device("hob", "Hob", { off_in_modes: ["night"] }),
        device("tv", "TV", { off_in_modes: ["night", "guests"] }),
    ]);
    await dropMember(board(page), "hob", "night", "night");
    await dropMember(board(page), "tv", "away", "night");
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);
    await dropMember(board(page), "hob", "away", "night");
    expect(await lists(page)).toEqual({ hob: ["away"], tv: ["night", "guests"] });
    // A drop from the pool on a mode that has the device through another one adds nothing.
    await dropMember(board(page), "tv", "away", "");
    expect(await lists(page)).toEqual({ hob: ["away"], tv: ["night", "guests"] });
});

test("a loop from YAML keeps its assignments and is undone with the buttons", async ({ page }) => {
    await mount(page, [NIGHT, AWAY], []);
    await editDocumentYaml(page, {
        energy_nodes: { house: { modes: [linked(NIGHT, "away"), linked(AWAY, "night"), VACATION] } },
        devices: { consumers: [device("hob", "Hob", { off_in_modes: ["night", "away"] })] },
    });
    await expandSections(page);
    for (const mode of ["night", "away"]) await expect(chips(page, mode)).toHaveClass(/draggable/);
    // The clean-up a new link starts leaves the device in one of the two.
    await linkButton(page, "vacation", "night").click();
    expect(await lists(page)).toEqual({ hob: ["away"] });
    await expect(fixed(page, "night")).toHaveText(/Hob/);
    await linkButton(page, "night", "away").click();
    expect(await links(page)).toEqual({ night: undefined, away: ["night"], vacation: ["night"] });
    await expect(chips(page, "night")).toHaveCount(0);
    await expect(linkButton(page, "night", "away")).toBeDisabled();
});

test("deleting a mode drops the links to it and names the modes that took from it", async ({ page }) => {
    await mount(page, [NIGHT, linked(AWAY, "night"), linked(VACATION, "away")], [
        device("hob", "Hob", { off_in_modes: ["night"] }),
        device("oven", "Oven", { off_in_modes: ["away"] }),
    ]);
    await remove(page, "away");
    await expect(dialog(page)).toContainText("1 device added to this mode loses it. Vacation takes from it and no longer turns off");
    await page.keyboard.press("Escape");
    await remove(page, "night");
    await expect(dialog(page)).toContainText("Away, Vacation take from it and no longer turn off the devices they had only through it.");
    await dialog(page).getByRole("button", { name: "Delete with history" }).click();
    expect(await links(page)).toEqual({ away: undefined, vacation: ["away"] });
    expect((await draft(page)).energy_nodes.house.modes[0]).not.toHaveProperty("also_off_from");
    expect(await lists(page)).toEqual({ hob: undefined, oven: ["away"] });
});

test("a long device list stays visible, and the times of switching are optional", async ({ page }) => {
    await mount(page, [NIGHT], Array.from({ length: 9 }, (_, index) => device(`d${index}`, `Device ${index}`, { off_in_modes: ["night"] })));
    await expect(chips(page, "night")).toHaveCount(9);
    for (const { label, key } of [
        { label: "Time between devices", key: "mode_switch_delay_ms" },
        { label: "Pause before a parent turns off", key: "mode_switch_off_pause_s" },
        { label: "Pause after a parent turns on", key: "mode_switch_on_pause_s" },
    ]) {
        const input = page.locator(".house-mode-delay", { hasText: label }).locator("input");
        for (const { typed, stored } of [{ typed: "1500", stored: 1500 }, { typed: "", stored: undefined }]) {
            await input.fill(typed);
            await input.press("Tab");
            expect((await draft(page)).energy_nodes.house[key]).toBe(stored);
        }
    }
});
