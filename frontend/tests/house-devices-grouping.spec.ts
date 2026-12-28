import { test, expect, type Page } from "@playwright/test";
import { GROUPINGS, MODE_DEVICES, mountSection, node, offIn } from "./support/house-devices";

/**
 * The house section's grouped view on `devices.groupings` (#363).
 *
 * The chips are the groupings, by name and in order. Picking one files every
 * top-level house device under its own group of that grouping -- `name (short
 * name)`, in group order -- or under "Others", and each group totals its
 * members. A child in its parent's group stays nested; one in another group is
 * lifted into it (#365, see house-grouping-lift.spec.ts), and the unmeasured
 * remainder is never filed.
 *
 * The Modes chip, before the groupings, files a device under every house mode
 * that turns it off (#887).
 */

const chips = (page: Page) =>
    page.evaluate(() =>
        Array.from(
            document
                .querySelector("helman-house-devices-section")!
                .shadowRoot!.querySelectorAll("button.chip:not(.show-toggle)"),
        ).map((chip) => chip.textContent?.trim()),
    );

/** Pick a grouping's chip, then read the rows it lists: name, total, members. */
async function groupedBy(page: Page, chip: string) {
    return page.evaluate(async (label) => {
        const el = document.querySelector("helman-house-devices-section") as any;
        const button = Array.from(el.shadowRoot.querySelectorAll("button.chip:not(.show-toggle)")).find(
            (candidate: any) => candidate.textContent.trim() === label,
        ) as HTMLButtonElement;
        button.click();
        await el.updateComplete;
        const list = el.shadowRoot.querySelector("helman-tree-item-list") as any;
        return (list.devices as any[]).map((group) => ({
            name: group.name,
            power: group.powerValue,
            members: group.children.map((member: any) => [member.name, member.children.map((c: any) => c.name)]),
        }));
    }, chip);
}

const ROWS = ".house-section > helman-tree-item-list > .container > helman-tree-item";
/** The rows as drawn, and the names of all and of the opened ones. */
const rows = (page: Page) => page.locator(ROWS);
const names = (page: Page) => page.locator(`${ROWS} > .device > .row .deviceName`);
const openNames = (page: Page) => page.locator(`${ROWS}[is-expanded] > .device > .row .deviceName`);

test("the chips are the groupings, by name and in order", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS });

    expect(await chips(page)).toEqual(["Jističe", "Režimy"]);
});

test("a grouping files devices under their group, the rest under Others", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS });

    expect(await groupedBy(page, "Jističe")).toEqual([
        {
            name: "Technická FV (🔋T)",
            power: 1100,
            members: [
                ["Boiler", []],
                ["Washer", []],
            ],
        },
        { name: "Technická síť (⚡T)", power: 200, members: [["Pump", []]] },
        { name: "Others", power: 50, members: [["Fridge", []]] },
    ]);
    expect(await groupedBy(page, "Režimy")).toEqual([
        { name: "Vypnout na noc (😴)", power: 1000, members: [["Boiler", ["Pump"]]] },
        { name: "Others", power: 350, members: [["Washer", []], ["Fridge", []]] },
    ]);
});

test("empty groups and Others follow their settings", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, { showEmptyGroups: true, showOthersGroup: false });

    expect((await groupedBy(page, "Jističe")).map(({ name, power }) => [name, power])).toEqual([
        ["Technická FV (🔋T)", 1100],
        ["Technická síť (⚡T)", 200],
    ]);
});

test("an opened group stays the open one when another overtakes it", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS });
    await page.getByRole("button", { name: "Jističe" }).click();
    await expect(names(page)).toHaveText(["Technická FV (🔋T)", "Technická síť (⚡T)", "Others"]);
    await rows(page).first().locator(".childrenToggle").click();
    await expect(openNames(page)).toHaveText(["Technická FV (🔋T)"]);

    // The fridge, under Others, outgrows both groups.
    await page.evaluate(() => {
        const el = document.querySelector("helman-house-devices-section") as any;
        el.devices.find((device: any) => device.name === "Fridge").powerHistory.push(9000);
        el.historyRevision = 1;
    });
    await expect(names(page)).toHaveText(["Others", "Technická FV (🔋T)", "Technická síť (⚡T)"]);
    await expect(openNames(page)).toHaveText(["Technická FV (🔋T)"]);
});

test("Modes files a device under every mode that turns it off, the rest under Others", async ({ page }) => {
    await mountSection(page, { device_groupings: [] }, {}, MODE_DEVICES);

    expect(await chips(page)).toEqual(["Modes"]);
    expect(await groupedBy(page, "Modes")).toEqual([
        { name: "House night", power: 80, members: [["Sockets", ["Printer"]]] },
        { name: "House away", power: 180, members: [["Sockets", ["Printer"]], ["Oven", []]] },
        { name: "House vacation", power: 140, members: [["Sockets", ["Printer"]], ["Valve", []]] },
        // The boiler without its valve; the lamp's only mode is no longer listed.
        { name: "Others", power: 450, members: [["Boiler", ["Heater"]], ["Lamp", []]] },
    ]);
});

test("empty modes and their Others follow the settings, and Normal is never listed", async ({ page }) => {
    await mountSection(page, { device_groupings: [] }, { showEmptyGroups: true, showOthersGroup: false }, MODE_DEVICES);

    expect((await groupedBy(page, "Modes")).map(({ name, power }) => [name, power])).toEqual([
        ["House night", 80], ["House away", 180], ["House vacation", 140], ["House party", 0],
    ]);
});

test("the Modes chip comes first, beside a grouping whose id is modes", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, {}, [
        node("Boiler", 1000, { modes: "night" }), offIn("Oven", 100, ["night"]),
    ]);

    expect(await chips(page)).toEqual(["Modes", "Jističe", "Režimy"]);
    expect((await groupedBy(page, "Režimy")).map(({ name, power }) => [name, power])).toEqual([["Vypnout na noc (😴)", 1000], ["Others", 100]]);
    await expect(page.locator("button.chip.active")).toHaveText(["Režimy"]);
    expect((await groupedBy(page, "Modes")).map(({ name, power }) => [name, power])).toEqual([["House night", 100], ["Others", 1000]]);
    await expect(page.locator("button.chip.active")).toHaveText(["Modes"]);
});

test("there is no Modes chip while no device is off in a listed mode", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, {}, [offIn("Lamp", 10, ["deleted"])]);

    expect(await chips(page)).toEqual(["Jističe", "Režimy"]);
});

test("switching between Modes and a grouping leaves no other row open", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, {}, MODE_DEVICES);
    await page.getByRole("button", { name: "Modes" }).click();
    await expect(names(page)).toHaveText(["Others", "House away", "House vacation", "House night"]);
    await rows(page).first().locator(".childrenToggle").click();
    await expect(openNames(page)).toHaveText(["Others"]);

    await page.getByRole("button", { name: "Jističe" }).click();
    await expect(names(page)).toHaveText(["Others"]);
    await expect(page.locator("button.chip.active")).toHaveText(["Jističe"]);
    await expect(openNames(page)).toHaveCount(0);
});

test("the plain list, with More, returns when what it is grouped by is gone", async ({ page }) => {
    const plain = MODE_DEVICES.map((device) => ({ ...device, offInModes: [], children: [] }));
    const more = page.getByRole("button", { name: "More" });
    for (const [chip, remove] of [
        ["Modes", () => page.evaluate((devices) => (window as any).__setDevices(devices), plain)],
        ["Jističe", () => page.evaluate(() => { (document.querySelector("helman-house-devices-section") as any).uiConfig = { device_groupings: [] }; })],
    ] as const) {
        await mountSection(page, { device_groupings: GROUPINGS }, {}, MODE_DEVICES);
        await page.getByRole("button", { name: chip }).click();
        await expect(more).toHaveCount(0);
        await remove();
        await expect(more).toBeVisible();
        await expect(names(page)).toHaveText(["Boiler", "Oven", "Sockets"]);
        await expect(page.locator("button.chip.active")).toHaveCount(0);
    }
});

test("without groupings there are no chips", async ({ page }) => {
    await mountSection(page, { device_groupings: [] });

    expect(await chips(page)).toEqual([]);
});

test("a group whose id is others keeps apart from the Others group", async ({ page }) => {
    const groupings = [
        { id: "breakers", name: "Jističe", groups: [{ id: "others", name: "Ostatní jističe", short_name: "O" }] },
    ];
    await mountSection(page, { device_groupings: groupings }, { showEmptyGroups: true });

    expect((await groupedBy(page, "Jističe")).map(({ name }) => name)).toEqual(["Ostatní jističe (O)", "Others"]);
    const ids = await page.evaluate(() => {
        const el = document.querySelector("helman-house-devices-section") as any;
        return (el.shadowRoot.querySelector("helman-tree-item-list").devices as any[]).map((group) => group.id);
    });
    expect(new Set(ids).size).toBe(2);
});
