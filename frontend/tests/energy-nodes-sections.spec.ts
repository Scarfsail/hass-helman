import type { ConfigEditorPanel } from "./support/elements";
import { configDoc } from "./support/payload-builders";
import { test, expect, type Page } from "@playwright/test";
import { mountConfigEditor, openEditorTab, openSectionCard } from "./support/config-editor";
import editorEn from "../cards/localize/editor-translations/en.json";

/**
 * The Energy nodes sections' shared shell (#861): each header says what the
 * section is set to and carries its ? on the right of the title, the Visual /
 * YAML switch beside the chevron; settings set once fold into rows, and lists
 * are slim rows with a dashed "+ Add" leaf.
 */

const CONFIG = configDoc({
    energy_nodes: {
        battery: {
            max_power: 8000,
            entities: { power: "sensor.battery_power" },
            forecast: { charge_efficiency: 0.9, discharge_efficiency: 0.95, max_charge_power_w: 5000 },
        },
        grid: {
            max_allowed_export_power: 9900,
            forecast: {
                import_price_unit: "CZK/kWh",
                import_price_windows: [{ start: "22:00", end: "06:00", price: 5.03 }],
            },
        },
    },
});

async function mountEditor(page: Page): Promise<void> {
    await mountConfigEditor(page, {
        config: CONFIG,
        replies: () => {
            // A bare element stands in for Home Assistant's YAML editor.
            if (!customElements.get("ha-yaml-editor")) customElements.define("ha-yaml-editor", class extends HTMLElement {});
            return {};
        },
    });
    await openEditorTab(page, "Energy nodes");
}

const draft = (page: Page) =>
    page.evaluate(() => (document.querySelector("helman-config-editor-panel") as ConfigEditorPanel).draftConfig as any);

function section(page: Page, label: string) {
    return page.locator("helman-config-editor-panel details.section-card", {
        has: page.locator(":scope > summary .section-summary-label", { hasText: new RegExp(`^${label}$`) }),
    });
}

test("a section's header says what it is set to, with its help behind the ? and the mode switch last", async ({ page }) => {
    await mountEditor(page);
    const battery = section(page, "Battery");
    const summary = battery.locator(":scope > summary");

    await expect(summary.locator(".section-summary-value")).toHaveText("8 kW · 90 % / 95 %");
    // The intro once printed above the fields is behind the ?.
    await expect(battery.locator(":scope > .section-content > .inline-note")).toHaveCount(0);
    await summary.locator(".help-btn").click();
    await expect(page.locator(".help-dialog-body")).toContainText("one battery entity group");
    await page.locator(".help-dialog-close").click();

    // The switch sits last, beside the chevron, and clicking it never unfolds the section.
    const order = await summary.locator(".section-summary-end").evaluate((row) =>
        Array.from(row.children).map((child) => child.getAttribute("class")),
    );
    expect(order.slice(-3)).toEqual(["section-summary-value", "section-summary-controls", "section-chevron"]);
    await summary.locator(".mode-toggle button", { hasText: "Visual" }).click();
    expect(await battery.evaluate((details) => (details as HTMLDetailsElement).open)).toBe(false);
});

test("the battery's forecast settings are open fields, with nothing under More settings without a profile", async ({ page }) => {
    await mountEditor(page);
    await openSectionCard(page, "Battery");
    const battery = section(page, "Battery");

    for (const [key, value] of [
        ["charge_efficiency", "0.9"],
        ["discharge_efficiency", "0.95"],
        ["max_charge_power_w", "5000"],
        ["max_discharge_power_w", ""],
    ] as const) {
        const field = battery.locator(".field", {
            has: page.locator("label", { hasText: new RegExp(`^${editorEn.editor.fields[key].replace(/[()]/g, "\\$&")}$`) }),
        });
        await expect(field.locator("input")).toBeVisible();
        await expect(field.locator("input")).toHaveValue(value);
        await expect(field.locator(".help-btn")).toHaveCount(1);
    }
    await expect(battery.locator(".more-settings")).toHaveCount(0);
});

test("an import price window is added and removed as a slim row", async ({ page }) => {
    await mountEditor(page);
    await openSectionCard(page, "Grid");
    const grid = section(page, "Grid");
    const rows = grid.locator(".slim-row.import-window-row:not(.slim-head)");
    await expect(rows).toHaveCount(1);
    await expect(grid.locator(":scope > summary .section-summary-value")).toHaveText("9.9 kW export · 1 price window");

    await grid.locator("button.add-leaf", { hasText: "Add window" }).click();
    await expect(rows).toHaveCount(2);
    expect((await draft(page)).energy_nodes.grid.forecast.import_price_windows).toHaveLength(2);
    await expect(grid.locator(":scope > summary .section-summary-value")).toHaveText("9.9 kW export · 2 price windows");

    page.on("dialog", (dialog) => void dialog.accept());
    await rows.nth(1).locator(".list-actions button").click();
    await expect(rows).toHaveCount(1);
    expect((await draft(page)).energy_nodes.grid.forecast.import_price_windows).toEqual(
        CONFIG.energy_nodes.grid.forecast.import_price_windows,
    );
});

test("on a phone a header's summary and an import window's values are not cut", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await mountEditor(page);
    await openSectionCard(page, "Grid");
    const uncut = (element: Element) => element.clientWidth > 0 && element.scrollWidth <= element.clientWidth;

    const value = section(page, "Battery").locator(":scope > summary .section-summary-value");
    await expect(value).toHaveText("8 kW · 90 % / 95 %");
    expect(await value.evaluate(uncut)).toBe(true);

    // Each input keeps to its own column, and its text to the input.
    const cells = section(page, "Grid").locator(".import-window-row:not(.slim-head) > .field");
    await expect(cells).toHaveCount(3);
    for (const cell of await cells.all()) {
        expect(await cell.evaluate(uncut)).toBe(true);
        expect(await cell.locator("input").evaluate(uncut)).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("a forecast value edited in the section's YAML keeps its siblings, and invalid YAML keeps the section in YAML", async ({ page }) => {
    await mountEditor(page);
    const battery = section(page, "Battery");
    const mode = (label: string) => battery.locator(":scope > summary .mode-toggle button", { hasText: label }).click();
    const editor = battery.locator("ha-yaml-editor");

    await mode("YAML");
    await expect(editor).toHaveCount(1);
    const value = (await editor.evaluate((element) => (element as any).defaultValue)) as any;
    expect(value.forecast).toEqual(CONFIG.energy_nodes.battery.forecast);
    await editor.evaluate((element, next) => {
        element.dispatchEvent(new CustomEvent("value-changed", { detail: { value: next, isValid: true }, bubbles: true, composed: true }));
    }, { ...value, forecast: { ...value.forecast, charge_efficiency: 0.85 } });
    await mode("Visual");
    await expect(editor).toHaveCount(0);
    expect((await draft(page)).energy_nodes.battery).toEqual({
        ...CONFIG.energy_nodes.battery,
        forecast: { ...CONFIG.energy_nodes.battery.forecast, charge_efficiency: 0.85 },
    });

    await mode("YAML");
    await editor.evaluate((element) => {
        element.dispatchEvent(new CustomEvent("value-changed", {
            detail: { isValid: false, errorMsg: "Broken battery YAML" }, bubbles: true, composed: true,
        }));
    });
    await mode("Visual");
    await expect(editor).toHaveCount(1);
    await expect(battery.locator(".yaml-error")).toContainText("Broken battery YAML");
    await expect(page.locator(".tabs button", { hasText: "Energy nodes" }).locator(".tab-count")).toHaveText("1");
});
