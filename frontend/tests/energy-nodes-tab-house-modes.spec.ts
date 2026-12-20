import { expect, test, type Page } from "@playwright/test";
import type { HouseModesPayload } from "../cards/helman-api";
import type { JsonObject } from "../cards/shared/config/types";
import { mountConfigEditor } from "./support/config-editor";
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

async function mount(page: Page, modes?: JsonObject[]): Promise<void> {
    const option = (id: string, learnedHours: number, ownForecast: boolean) =>
        ({ id, option: id, name: null, icon: null, color: null, ownForecast, learnedHours, inUse: learnedHours > 0 });
    await mountConfigEditor(page, {
        config: configDoc(modes ? { energy_nodes: { house: { modes } } } : {}),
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
    await expect(row(page, "normal")).toContainText("Built in, always first · 56 days learned");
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
