import { expect, test, type Page } from "@playwright/test";
import type { HouseModeDevicesStatus } from "../cards/shared/house-modes";
import { mockRequests } from "./support/mock-hass";
import { mountSimpleCard, state, treeNode } from "./support/node-detail-harness";
import { cardTree } from "./support/payload-builders";
import type { EnergyCard } from "./support/elements";

/**
 * What the cards say about devices a house mode switches: the badges on the
 * Flow card's rows, and the progress, the devices that did not follow and the
 * control switch in the House detail. All of it is read from the control
 * switch, whose attributes alone change during a run.
 */

const CONTROL = "switch.modes_control";
const MODE = "select.trip";
const OPTIONS = [
    { id: "normal", option: "normal", name: null, icon: null, color: null, ownForecast: true },
    { id: "night", option: "night", name: "Night", icon: "mdi:weather-night", color: "#6366f1", ownForecast: false },
    { id: "away", option: "away", name: "Away", icon: "mdi:lock", color: "#f59e0b", ownForecast: false },
    { id: "vacation", option: "vacation", name: "Vacation", icon: "mdi:beach", color: "#14b8a6", ownForecast: true },
];

const status = (changes: Partial<HouseModeDevicesStatus> = {}) =>
    state("on", undefined, { progress: null, waiting: [], failed: [], totals: {}, ...changes });

async function mount(page: Page, card: "helman-card" | "helman-simple-card", mode: string, control: ReturnType<typeof state> | null, assigned = true): Promise<void> {
    const device = (id: string, name: string, offInModes: string[], children: ReturnType<typeof treeNode>[] = []) => treeNode({
        id: `sensor.${id}_energy`, displayName: name, powerSensorId: `sensor.${id}`, deviceId: id,
        offInModes: assigned ? offInModes : [], children, childrenFullWidth: true,
    });
    const tree = cardTree();
    Object.assign(tree.consumers[0], {
        houseModeEntityId: MODE, houseModes: OPTIONS, houseModeDevicesEntityId: control ? CONTROL : null,
        children: [
            {
                ...device("office", "Office sockets", ["night", "away", "vacation"], [device("hob", "Induction hob", ["away"])]),
                groupBadgeTexts: ["Upstairs sockets"],
            },
            device("garage", "Garage doors", ["night"]),
            device("boiler", "Boiler", []),
        ],
    });
    const states: Record<string, unknown> = { [MODE]: state(mode) };
    if (control) states[CONTROL] = control;
    for (const id of ["solar", "grid", "battery"]) states[`sensor.${id}`] = state("0", "W");
    for (const id of ["house", "office", "hob", "boiler"]) states[`sensor.${id}`] = state("100", "W");
    states["sensor.garage"] = state("0", "W");
    await mountSimpleCard(page, {
        tree, states,
        overviews: { house: { node: "house", asOf: "2026-10-21T12:00:00+00:00", profile: null, entities: { house_mode: MODE, power: "sensor.house" }, sections: [], phasePowerPolarity: null, condition: null } },
        forecast: "error",
        replies: { "helman/get_house_modes": {
            modes: OPTIONS.map((option) => ({ ...option, learnedHours: 0, inUse: false })), periods: [], forecastPeriods: [],
        } },
    }, card);
}

/** A hass push in which nothing but these states changed. */
async function push(page: Page, states: Record<string, unknown>): Promise<void> {
    await page.evaluate((states) => {
        const hass = window.__NodeDetailHass;
        window.__NodeDetailHass = { ...hass, states: { ...hass.states, ...states } };
        (document.querySelector("helman-card, helman-simple-card") as EnergyCard).hass = window.__NodeDetailHass;
    }, states);
}

const row = (page: Page, name: string) => page.locator("helman-tree-item").filter({ has: page.locator(".deviceName", { hasText: name }) }).last();
const info = (page: Page, name: string) => row(page, name).locator("helman-tree-item-info").first();
const modes = (page: Page, name: string) => info(page, name).getByRole("img");

test("a device row shows its modes, the current one filled in its colour", async ({ page }) => {
    await mount(page, "helman-card", "normal", status());
    await expect(modes(page, "Garage doors")).toHaveCount(1);
    await expect(page.locator(".mode.active")).toHaveCount(0);
    await expect(modes(page, "Boiler")).toHaveCount(0);

    await push(page, { [MODE]: state("night") });
    const night = info(page, "Garage doors").getByRole("img", { name: "Off in Night" });
    await expect(night).toHaveCSS("background-color", "rgb(99, 102, 241)");
    await expect(night.locator("ha-icon")).toHaveJSProperty("icon", "mdi:weather-night");
    await expect(page.locator(".mode.active")).toHaveCount(2);
});

test("a nested device row shows its own modes", async ({ page }) => {
    await mount(page, "helman-card", "away", status());
    await row(page, "Office sockets").locator(".childrenToggle").click();
    await expect(modes(page, "Induction hob")).toHaveCount(1);
    await expect(info(page, "Induction hob").getByRole("img", { name: "Off in Away" })).toHaveClass(/active/);
});

test("a mode's row has its icon in its colour, filled while it is the current mode", async ({ page }) => {
    await mount(page, "helman-card", "night", status());
    await page.getByRole("button", { name: "Modes" }).click();
    const icon = (name: string) => row(page, name).locator("helman-tree-item-icon").first().locator(".mode-icon");
    const NONE = "rgba(0, 0, 0, 0)";
    const [night, away] = ["rgb(99, 102, 241)", "rgb(245, 158, 11)"];
    await expect(icon("Night").locator("ha-icon")).toHaveJSProperty("icon", "mdi:weather-night");
    await expect(icon("Night")).toHaveCSS("background-color", night);
    await expect(icon("Away")).toHaveCSS("background-color", NONE);
    await expect(icon("Away")).toHaveCSS("color", away);

    await push(page, { [MODE]: state("away") });
    await expect(icon("Away")).toHaveCSS("background-color", away);
    await expect(icon("Night")).toHaveCSS("background-color", NONE);
    await expect(icon("Night")).toHaveCSS("color", night);

    // The icon opens the row, as on any row without a switch.
    await icon("Night").click();
    await expect(row(page, "Garage doors")).toBeVisible();
});

test("a narrow Flow row wraps the grouping, three modes and pending warning inside the row", async ({ page }) => {
    await page.setViewportSize({ width: 180, height: 800 });
    await mount(page, "helman-card", "away", status({ waiting: [{ device_id: "office", target: "turn_off" }] }));
    const office = info(page, "Office sockets");
    await expect(modes(page, "Office sockets")).toHaveCount(3);
    await expect(office.locator(".custom-labels")).toHaveText("Upstairs sockets");
    await expect(office.locator("[data-warning]")).toHaveText("unavailable");
    const box = (await row(page, "Office sockets").locator(".deviceContent").first().boundingBox())!;
    const strip = (await office.locator(".container").boundingBox())!;
    expect(strip.height).toBeGreaterThan(16);
    for (const badge of await office.locator(".mode, .custom-labels, [data-warning]").all()) {
        const bounds = (await badge.boundingBox())!;
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(box.x + box.width);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(box.y + box.height);
    }
});

test("the Flow card warns of a device that did not follow, from the switch's attributes alone", async ({ page }) => {
    await mount(page, "helman-card", "night", status());
    const warning = (name: string) => info(page, name).locator("[data-warning]");
    await expect(warning("Garage doors")).toHaveCount(0);
    for (const { changes, text } of [
        { changes: { failed: [{ device_id: "garage", target: "turn_off" as const }] }, text: "still on" },
        { changes: { failed: [{ device_id: "garage", target: "turn_on" as const }] }, text: "still off" },
        { changes: { waiting: [{ device_id: "garage", target: "turn_off" as const }] }, text: "unavailable" },
        // A device released by its last mode is turned on once more.
        { changes: { failed: [{ device_id: "boiler", target: "turn_on" as const }] }, text: "still off" },
    ]) {
        await push(page, { [CONTROL]: status(changes) });
        const [{ device_id }] = [...(changes.failed ?? []), ...(changes.waiting ?? [])];
        await expect(warning(device_id === "garage" ? "Garage doors" : "Boiler")).toHaveText(text);
        await expect(page.locator("[data-warning]")).toHaveCount(1);
        // The row of a device at 0 W is dimmed, but not while it warns.
        await expect(row(page, "Garage doors").locator(".is-off")).toHaveCount(device_id === "garage" ? 0 : 1);
    }
});

const section = (page: Page) => page.locator("helman-house-mode-devices");

async function openHouse(page: Page, control: ReturnType<typeof state> | null, assigned = true): Promise<void> {
    await mount(page, "helman-simple-card", "night", control, assigned);
    await page.locator(".node-cell:has(simple-card-house)").click();
    await expect(page.locator("helman-mode-tiles")).toBeVisible();
}

test("the House detail follows a change to its end, and tries a failed device again", async ({ page }) => {
    await openHouse(page, status({ progress: { target: "turn_off", done: 0, total: 6 } }));
    await expect(section(page).locator("[data-progress]")).toHaveText("Turning off 1 of 6…");
    await push(page, { [CONTROL]: status({ progress: { target: "turn_off", done: 2, total: 6 } }) });
    await expect(section(page).locator("[data-progress]")).toHaveText("Turning off 3 of 6…");
    // The last one is sent but not confirmed yet.
    await push(page, { [CONTROL]: status({ progress: { target: "turn_on", done: 2, total: 2 } }) });
    await expect(section(page).locator("[data-progress]")).toHaveText("Turning on 2 of 2…");

    const problem = section(page).locator("[data-not-switched]");
    await push(page, { [CONTROL]: status({
        failed: [{ device_id: "hob", target: "turn_off" }], waiting: [{ device_id: "garage", target: "turn_off" }], totals: { turn_off: 6 },
    }) });
    await expect(section(page).locator("[data-progress]")).toHaveCount(0);
    await expect(problem).toContainText("2 of 6 devices are not off yet");
    await expect(problem).toContainText("Induction hob is still on · Garage doors is unavailable");
    await problem.getByRole("button", { name: "Try again" }).click();
    expect((await mockRequests(page)).filter((request) => request.type === "helman/retry_house_mode_devices")).toHaveLength(1);

    // An unavailable device is switched when it returns: there is nothing to try.
    await push(page, { [CONTROL]: status({ waiting: [{ device_id: "garage", target: "turn_on" }], totals: { turn_on: 4 } }) });
    await expect(problem).toContainText("1 of 4 devices is not on yet");
    await expect(problem.getByRole("button")).toHaveCount(0);
    await push(page, { [CONTROL]: status() });
    await expect(problem).toHaveCount(0);
});

test("the House detail switches the control switch, and shows its state when that is refused", async ({ page }) => {
    await openHouse(page, status());
    const toggle = section(page).locator("ha-switch");
    const flip = (checked: boolean) => toggle.evaluate((element, checked) => {
        (element as HTMLInputElement).checked = checked;
        element.dispatchEvent(new Event("change", { bubbles: true }));
    }, checked);
    const calls = async () => (await mockRequests(page)).filter((request) => request.type === "call_service");
    await expect(toggle).toHaveJSProperty("checked", true);
    await flip(false);
    await expect.poll(async () => (await calls()).length).toBe(1);
    expect((await calls())[0]).toMatchObject({ domain: "switch", service: "turn_off", service_data: { entity_id: CONTROL } });
    await push(page, { [CONTROL]: { ...status(), state: "off" } });
    await expect(toggle).toHaveJSProperty("checked", false);

    await page.evaluate(() => window.__setMockReply(window.__NodeDetailHass, "call_service", () => { throw new Error("not allowed"); }));
    await flip(true);
    await expect(section(page).getByRole("alert")).toContainText("not allowed");
    await expect(toggle).toHaveJSProperty("checked", false);
});

test("the House detail says nothing about devices while no mode has any", async ({ page }) => {
    await openHouse(page, status(), false);
    await expect(section(page)).toHaveText("");
});
