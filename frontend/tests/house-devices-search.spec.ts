import { test, expect, type Locator, type Page } from "@playwright/test";
import { GROUPINGS, MODE_DEVICES, mountSection, node, offIn } from "./support/house-devices";
import { mountSimpleCard, prepareNodeDetailPage, treeNode } from "./support/node-detail-harness";
import { treePayload, uiConfig } from "./support/payload-builders";

/**
 * The house section's device search (#931): its field, and the list of results
 * it shows in place of the normal one, which stays mounted. What matches and
 * what is listed is covered in device-search.spec.ts.
 */

const DEVICES = [
    node("Heat pump", 900),
    node("Boiler", 700, { breakers: "fv" }),
    node("Kitchen sockets", 500, { breakers: "fv" }, [node("Fridge", 300), node("Kettle", 200)]),
    node("Lights", 100, {}, [node("Kitchen lamp", 60), node("Hall lamp", 40)]),
    node("Pump", 5, { breakers: "grid" }),
    { ...node("Untracked", 20), isUnmeasured: true },
];

const normalList = (page: Page) => page.locator(".house-section > helman-tree-item-list:not(.found)");
const foundList = (page: Page) => page.locator(".house-section > helman-tree-item-list.found");
/** The names of a list's rows at any level, and of the open ones. */
const names = (list: Locator) => list.locator(".deviceName");
const openNames = (list: Locator) => list.locator("helman-tree-item[is-expanded] > .device > .row .deviceName");
/** A row of a list, and its arrow. */
const row = (list: Locator, name: string) => list.locator("helman-tree-item")
    .filter({ has: list.page().locator(":scope > .device > .row .deviceName", { hasText: name }) });
const arrow = (item: Locator) => item.locator("> .device > .row .childrenToggle");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const field = (page: Page) => page.getByRole("textbox", { name: "Search devices" });

test("a device is found at any level, under its parent and highlighted", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, {}, DEVICES);
    await expect(names(normalList(page))).toHaveText(["Heat pump", "Boiler", "Kitchen sockets"]);

    await button(page, "Search devices").click();
    await expect(field(page)).toBeFocused();
    await expect(button(page, "More")).toHaveCount(0);
    await expect(foundList(page)).toHaveCount(0);

    // In the usual order, and the matching parent keeps its other devices.
    await page.keyboard.type("kitch");
    await expect(normalList(page)).toBeHidden();
    await expect(names(foundList(page))).toHaveText(["Kitchen sockets", "Lights", "Kitchen lamp"]);
    await expect(foundList(page).locator("mark")).toHaveText(["Kitch", "Kitch"]);
    await expect(row(foundList(page), "Lights").first().locator(".powerValue").first()).toHaveText(/^\s*100\s*W\s*$/);
    await arrow(row(foundList(page), "Kitchen sockets")).click();
    await expect(names(foundList(page))).toHaveText(["Kitchen sockets", "Fridge", "Kettle", "Lights", "Kitchen lamp"]);

    await field(page).fill("pump");
    await expect(names(foundList(page))).toHaveText(["Heat pump", "Pump"]);
    await field(page).fill(" xyz ");
    await expect(page.locator(".no-match")).toHaveText("No device matches “xyz”");
    await expect(foundList(page)).toHaveCount(0);
    await expect(normalList(page)).toBeHidden();
});

test("the button is there for a single device, not for the untracked rest alone", async ({ page }) => {
    const [untracked] = DEVICES.slice(-1);
    for (const [devices, count] of [[[node("Pump", 5), untracked], 1], [[untracked], 0]] as const) {
        await mountSection(page, { device_groupings: [] }, {}, [...devices]);
        await expect(names(normalList(page)).first()).toBeVisible();
        await expect(page.getByRole("button")).toHaveCount(count);
    }

    // A config reload that removes the last device leaves an open search closable.
    await mountSection(page, { device_groupings: [] }, {}, [node("Pump", 5), untracked]);
    await button(page, "Search devices").click();
    await page.keyboard.type("pump");
    await page.evaluate((devices) => (window as any).__setDevices(devices), [untracked]);
    await button(page, "Close search").click();
    await expect(field(page)).toHaveCount(0);
    await expect(page.getByRole("button")).toHaveCount(0);
});

test("without a word the normal list works as usual, and it comes back as it was", async ({ page }) => {
    await mountSection(page, { device_groupings: [] }, {}, DEVICES);
    await button(page, "Search devices").click();
    await page.keyboard.type("  ");
    await arrow(row(normalList(page), "Kitchen sockets")).click();
    await expect(openNames(normalList(page))).toHaveText(["Kitchen sockets"]);

    await page.keyboard.press("Tab");
    await field(page).fill("lamp");
    await expect(openNames(foundList(page))).toHaveText(["Lights"]);
    await button(page, "Close search").click();
    await expect(foundList(page)).toHaveCount(0);
    await expect(normalList(page)).toBeVisible();
    await expect(openNames(normalList(page))).toHaveText(["Kitchen sockets"]);
    await expect(button(page, "More")).toBeVisible();
});

test("the grouping can be switched during a search, and its groups are searched too", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, {}, DEVICES);
    await button(page, "Search devices").click();
    await page.keyboard.type("technicka fv");
    await expect(page.locator(".no-match")).toBeVisible();

    await button(page, "Jističe").click();
    await expect(names(foundList(page))).toHaveText(["Technická FV (🔋T)"]);
    await expect(foundList(page).locator("mark")).toHaveText(["Technická", "FV"]);
    await arrow(row(foundList(page), "Technická FV")).click();
    await expect(names(foundList(page))).toHaveText(["Technická FV (🔋T)", "Boiler", "Kitchen sockets"]);

    await field(page).fill("lamp");
    await expect(names(foundList(page))).toHaveText(["Others", "Lights", "Kitchen lamp", "Hall lamp"]);
    // The chip has the focus now, and Esc still closes the search. The new grouping stays, closed.
    await button(page, "Režimy").click();
    await expect(names(foundList(page))).toHaveText(["Others", "Lights", "Kitchen lamp", "Hall lamp"]);
    await page.keyboard.press("Escape");
    await expect(field(page)).toHaveCount(0);
    await expect(page.locator("button.chip.active")).toHaveText(["Režimy"]);
    await expect(names(normalList(page))).toHaveText(["Others"]);
});

test("a device outside the groups is not found when the card hides them", async ({ page }) => {
    await mountSection(page, { device_groupings: GROUPINGS }, { showOthersGroup: false }, DEVICES);
    await button(page, "Search devices").click();
    await page.keyboard.type("hall");
    await expect(names(foundList(page))).toHaveText(["Lights", "Hall lamp"]);
    await button(page, "Jističe").click();
    await expect(page.locator(".no-match")).toBeVisible();
});

test("a new reading keeps the rows as the user left them, a letter that changes the matches does not", async ({ page }) => {
    await mountSection(page, { device_groupings: [] }, {}, DEVICES);
    await button(page, "Search devices").click();
    await page.keyboard.type("kitchen");
    const found = foundList(page);
    await arrow(row(found, "Lights").first()).click();
    await arrow(row(found, "Kitchen sockets")).click();
    await expect(openNames(found)).toHaveText(["Kitchen sockets"]);

    await page.evaluate(() => {
        const el = document.querySelector("helman-house-devices-section") as any;
        const lights = el.devices.find((device: any) => device.name === "Lights");
        lights.powerValue = 9000;
        lights.powerHistory.push(9000);
        el.historyRevision = 1;
    });
    await expect(names(found)).toHaveText(["Lights", "Kitchen sockets", "Fridge", "Kettle"]);
    await expect(row(found, "Lights").locator(".powerValue")).toHaveText(/^\s*9(\.0)?\s*kW\s*$/);
    await expect(openNames(found)).toHaveText(["Kitchen sockets"]);

    // Lights has a match by its own name only, then a lamp under it again.
    await field(page).fill("li");
    await expect(names(found)).toHaveText(["Lights"]);
    await field(page).fill("l");
    await expect(openNames(found)).toHaveText(["Lights", "Kitchen sockets"]);
});

test("Esc closes only the search, and each mode has its own rows open again", async ({ page }) => {
    // The sockets are off in three modes, one shared device in three groups.
    await mountSection(page, { device_groupings: GROUPINGS }, {}, [...MODE_DEVICES, offIn("Kiln", 1, ["night"])]);
    await button(page, "Modes").click();
    const normal = normalList(page);
    for (const mode of ["House away", "House night"]) await arrow(row(normal, mode)).click();
    await arrow(row(row(normal, "House away"), "Sockets")).click();
    const open = ["House away", "Sockets", "House night"];
    await expect(openNames(normal)).toHaveText(open);

    await button(page, "Search devices").click();
    await page.keyboard.type("printer");
    await expect(openNames(foundList(page))).toHaveText(["House away", "Sockets", "House vacation", "Sockets", "House night", "Sockets"]);
    await arrow(row(row(foundList(page), "House night"), "Sockets")).click();

    await page.evaluate(() => {
        (window as any).__escapes = 0;
        document.addEventListener("keydown", (event) => { if (event.key === "Escape") (window as any).__escapes++; });
    });
    await field(page).press("Escape");
    await expect(button(page, "Search devices")).toBeFocused();
    await expect(foundList(page)).toHaveCount(0);
    await expect(openNames(normal)).toHaveText(open);
    // Nothing behind it heard the first one; without a search the key is not ours.
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => (window as any).__escapes)).toBe(1);
});

test("leaving the page ends the search", async ({ page }) => {
    await mountSection(page, { device_groupings: [] }, {}, DEVICES);
    await button(page, "Search devices").click();
    await page.keyboard.type("lamp");
    await expect(foundList(page)).toBeVisible();
    await page.evaluate(() => {
        const el = document.querySelector("helman-house-devices-section")!;
        el.remove();
        document.body.append(el);
    });
    await expect(foundList(page)).toHaveCount(0);
    await expect(field(page)).toHaveCount(0);
    await expect(normalList(page)).toBeVisible();
});

test("the detail of a found parent lists every subdevice, and the search is still there after it", async ({ page }) => {
    const device = (id: string, name: string, children: ReturnType<typeof treeNode>[] = []) =>
        treeNode({ id, displayName: name, powerSensorId: `sensor.${id}`, energyEntityId: `sensor.${id}_energy`, children });
    const tree = treePayload({
        sources: [treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" })],
        consumers: [treeNode({
            id: "house", displayName: "House", powerSensorId: "sensor.house",
            children: [device("sockets", "Sockets", [
                device("lamp", "Lamp"), device("radio", "Radio"),
                treeNode({ id: "sockets_unmeasured", displayName: "", powerSensorId: "sensor.sockets_rest", isUnmeasured: true }),
            ])],
        })],
        uiConfig: uiConfig(),
    });
    await prepareNodeDetailPage(page);
    await page.evaluate((tree) => {
        const watts = (value: string) => window.__nodeDetailState(value, "W");
        window.__configureNodeDetail({
            tree,
            states: { "sensor.solar": watts("0"), "sensor.house": watts("900"), "sensor.sockets": watts("300"), "sensor.lamp": watts("100"), "sensor.radio": watts("50"), "sensor.sockets_rest": watts("150") },
            hass: { user: { is_admin: false } },
            replies: { "helman/get_device_stats": null, "recorder/statistic_during_period": { change: 1 } },
        });
    }, tree);
    await mountSimpleCard(page, undefined, "helman-card");

    await button(page, "Search devices").click();
    await page.keyboard.type("lamp");
    await expect(names(foundList(page))).toHaveText(["Sockets", "Lamp"]);
    await names(foundList(page)).first().click();
    const dialog = page.locator("node-detail-dialog");
    await expect(dialog.locator("[slot=headerTitle]")).toHaveText("Sockets");
    await expect(dialog.locator("helman-subdevice-list .user-row .user-name")).toHaveText(["Lamp", "Radio", "Not measured"]);
    await dialog.locator("ha-dialog").evaluate((el: any) => el.close());
    await expect(dialog).toHaveCount(0);
    await expect(field(page)).toHaveValue("lamp");
    await expect(names(foundList(page))).toHaveText(["Sockets", "Lamp"]);
});
