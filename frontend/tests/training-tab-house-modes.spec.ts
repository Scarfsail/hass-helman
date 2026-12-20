import { expect, test, type Page } from "@playwright/test";
import type { HouseModesPayload } from "../cards/helman-api";
import { mountConfigEditor } from "./support/config-editor";
import { configDoc } from "./support/payload-builders";
import { mockRequests } from "./support/mock-hass";

/** The list of house modes under Data and learning → House consumption forecast. */

const PERIODS: HouseModesPayload["periods"] = [
    { id: "a", mode: "vacation", start: "2026-05-01T08:00:00+02:00", end: "2026-05-03T19:30:00+02:00" },
    { id: "b", mode: "vacation", start: "2026-07-11T18:00:00+02:00", end: "2026-07-18T15:00:00+02:00" },
    { id: "c", mode: "vacation", start: "2099-07-11T18:00:00+02:00", end: null },
];

async function mount(page: Page, periods: HouseModesPayload["periods"] = []): Promise<void> {
    page.on("dialog", (dialog) => void dialog.accept());
    await mountConfigEditor(page, {
        config: configDoc({ data_and_learning: {} }),
        tab: "Data and learning",
        arg: {
            modes: [{ id: "normal", option: "normal", name: null, learnedHours: 1344, inUse: true }, { id: "vacation", option: "vacation", name: null, learnedHours: 237.6, inUse: true }],
            periods, forecastPeriods: periods,
        } satisfies HouseModesPayload,
        replies: (payload) => ({ "helman/get_house_modes": payload }),
    });
}

const rows = (page: Page) => page.locator("[data-house-mode]");
const row = (page: Page, id: string) => page.locator(`[data-house-mode="${id}"]`);

async function add(page: Page, name: string): Promise<void> {
    await page.getByRole("button", { name: "Add mode" }).click();
    const input = page.locator(".new-house-mode");
    await expect(input).toBeFocused();
    await input.fill(name);
    await input.press("Enter");
}

async function rename(page: Page, id: string, name: string): Promise<void> {
    const input = row(page, id).locator("input");
    await input.fill(name);
    await input.press("Tab");
}

/** The modes the next save sends. */
async function savedModes(page: Page): Promise<unknown> {
    const saves = async () => (await mockRequests(page)).filter((request) => request.type === "helman/save_config");
    const before = (await saves()).length;
    await page.getByRole("button", { name: "Save and reload" }).click();
    await expect.poll(async () => (await saves()).length).toBe(before + 1);
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);
    return ((await saves()).pop()!.config as any).data_and_learning?.house_consumption?.modes;
}

test("modes are added and renamed with stable ids, and removed down to an empty list", async ({ page }) => {
    await mount(page);
    await expect(rows(page)).toHaveCount(2);
    await add(page, "Návštěva");
    await add(page, "Normal");
    await rename(page, "navsteva", "Guests");
    expect(await savedModes(page)).toEqual([
        { id: "vacation", name: "Vacation" }, { id: "navsteva", name: "Guests" }, { id: "normal_2", name: "Normal" },
    ]);
    for (const id of ["normal_2", "navsteva", "vacation"]) await row(page, id).getByRole("button", { name: "Remove" }).click();
    await expect(rows(page)).toHaveCount(1);
    expect(await savedModes(page)).toEqual([]);
});

test("each mode says what it has learned, fresh figures leave unsaved edits alone, and a used mode stays", async ({ page }) => {
    await mount(page, PERIODS);
    await expect(row(page, "normal")).toContainText("built in · 56 days learned");
    await expect(row(page, "vacation")).toContainText("9.9 days learned · 2 periods");
    await expect(row(page, "vacation").getByRole("button")).toBeDisabled();
    await add(page, "Guests");
    await expect(row(page, "guests")).toContainText("under 12 hours learned · uses Normal");

    await page.evaluate(() => {
        const panel = document.querySelector("helman-config-editor-panel") as any;
        window.__setMockReply(panel.hass, "helman/get_house_modes", {
            modes: [{ id: "normal", name: null, learnedHours: 1200, inUse: true }, { id: "vacation", name: null, learnedHours: 0, inUse: false }], periods: [],
        });
        window.__fireDataChanged("house_modes");
    });
    await expect(row(page, "normal")).toContainText("50 days learned");
    await expect(row(page, "vacation").getByRole("button")).toBeEnabled();
    await expect(row(page, "guests").locator("input")).toHaveValue("Guests");
});
