import type { ConfigEditorPanel } from "./support/elements";
import { configDoc } from "./support/payload-builders";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mountConfigEditor, openEditorTab } from "./support/config-editor";
import editorCs from "../cards/localize/editor-translations/cs.json";
import editorEn from "../cards/localize/editor-translations/en.json";

/**
 * Solar bias correction is edited on the Training tab (issue #306), and its
 * data lives there too (issue #312): the v19 migration flattened
 * `energy_nodes.solar.forecast.bias_correction` into `training.solar_bias`.
 * So the round trip is the claim -- edit on Training, save, and the document
 * the backend receives holds every solar bias setting in that one block.
 */

const CONFIG = configDoc({

    energy_nodes: {
        solar: {
            entities: { power: "sensor.solar_power" },
            forecast: {
                total_energy_entity_id: "sensor.solar_energy",
                daily_energy_entity_ids: ["sensor.solar_day_0"],
            },
        },
    },
    devices: { consumers: [] },
    data_and_learning: {
        solar_bias: {
            min_history_days: 10,
            enabled: false,
            clamp_min: 0.5,
            total_energy_entity_id: "sensor.solar_bias_energy",
            live_day_ratio: { enabled: true, full_confidence_share: 0.6, min_ratio: 0.3, max_ratio: 1.8 },
            slot_invalidation: { max_battery_soc_percent: 90 },
        },
    },
});

function job(id: string): Record<string, unknown> {
    return {
        id,
        enabled: true,
        health: "ok",
        lastOutcome: "profile_trained",
        errorReason: null,
        trainedAt: "2026-09-19T03:00:00+00:00",
        lastAttemptAt: "2026-09-19T03:00:00+00:00",
        artifactInUse: true,
        usingOlderArtifact: false,
        isStale: false,
        issues: [],
    };
}

const TRAINING_STATUS = {
    trainingTime: "03:00",
    nextScheduledTrainingAt: "2026-09-20T03:00:00+00:00",
    isRunning: false,
    currentJob: null,
    anyFailed: false,
    jobs: ["solar_bias", "house_consumption", "appliance_energy"].map(job),
};

async function mountEditor(page: Page, language = "en"): Promise<void> {
    await mountConfigEditor(page, {
        language,
        arg: { config: CONFIG, trainingStatus: TRAINING_STATUS },
        replies: ({ config, trainingStatus }) => {
            // The editor will not enter YAML mode until ha-yaml-editor is
            // defined; a stub is enough, as in entities-only-toggle.spec.ts.
            if (!customElements.get("ha-yaml-editor")) {
                customElements.define("ha-yaml-editor", class extends HTMLElement {});
            }
            const w = window as any;
            w.__stored = structuredClone(config);
            w.__saved = [];
            return {
                "helman/get_config": () => structuredClone(w.__stored),
                "helman/training/status": () => structuredClone(trainingStatus),
                "helman/validate_config": {
                    valid: false,
                    errors: [
                        {
                            section: "data_and_learning",
                            path: "data_and_learning.solar_bias.clamp_min",
                            code: "out_of_range",
                            message: "clamp_min is out of range",
                        },
                    ],
                    warnings: [],
                },
                "helman/save_config": (request: any) => {
                    w.__saved.push(structuredClone(request.config));
                    w.__stored = structuredClone(request.config);
                    return {
                        success: true,
                        validation: { valid: true, errors: [], warnings: [] },
                        reloadStarted: true,
                        reloadSucceeded: true,
                    };
                },
            };
        },
    });
}

/** A section card, by the label in its own summary (not a nested one's). */
function section(page: Page, label: string) {
    return page.locator("details.section-card", {
        has: page.locator(":scope > summary .section-summary-label", {
            hasText: new RegExp(`^${label}$`),
        }),
    });
}

/** A folded row of the Solar forecast correction section, by its `data-row`. */
function biasRow(page: Page, row: string): Locator {
    return page.locator(`details.section-card:has(helman-training-job-status[data-job="solar_bias"]) details.more-row[data-row="${row}"]`);
}

async function openSection(page: Page, label: string): Promise<void> {
    await openCard(section(page, label));
}

async function openCard(card: Locator): Promise<void> {
    await expect(card).toHaveCount(1);
    if (!(await card.evaluate((element) => (element as HTMLDetailsElement).open))) {
        await card.locator(":scope > summary .section-summary-label, :scope > summary .more-row-title").click();
    }
    await expect(card).toHaveJSProperty("open", true);
}

/** The input of a labelled field, set the way the user commits a value. */
async function setNumber(page: Page, label: string, value: string): Promise<void> {
    const input = page
        .locator(".field", { has: page.locator("label", { hasText: label }) })
        .locator("input");
    await expect(input).toHaveCount(1);
    await input.evaluate((element, next) => {
        (element as HTMLInputElement).value = next;
        element.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
}

test("bias correction edited on Data and learning saves under data_and_learning.solar_bias", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");
    await openSection(page, "Solar forecast correction");

    // One section owns the whole solar bias config: no nested one in it.
    const solarBias = section(page, "Solar forecast correction");
    await expect(solarBias.locator("details.section-card")).toHaveCount(0);
    await expect(solarBias).not.toContainText("energy_nodes.solar.forecast.bias_correction");
    // The settings used most are open; the clamp and the thresholds open in place.
    await openCard(biasRow(page, "clamp_and_aggregation"));
    await openCard(biasRow(page, "slot_invalidation"));

    const enabled = solarBias.locator(":scope > .section-content > .toggle-row");
    await expect(enabled).toHaveCount(1);
    // On a tab named Data and learning the switch says it gates applying too.
    await expect(enabled.locator(".help-btn")).toHaveCount(1);
    await enabled.locator("ha-switch").evaluate((element) => {
        (element as HTMLElement & { checked: boolean }).checked = true;
        element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    });
    await setNumber(page, "Min forecast clamp", "0.2");
    await setNumber(page, "Max battery SoC %", "95");

    await page.locator("button", { hasText: "Save and reload" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__saved.length)).toBe(1);

    const saved = await page.evaluate(() => (window as any).__saved[0]);
    expect(saved.data_and_learning.solar_bias).toEqual({
        min_history_days: 10,
        enabled: true,
        clamp_min: 0.2,
        total_energy_entity_id: "sensor.solar_bias_energy",
        live_day_ratio: CONFIG.data_and_learning.solar_bias.live_day_ratio,
        slot_invalidation: { max_battery_soc_percent: 95 },
    });
    expect(saved.energy_nodes.solar.forecast).not.toHaveProperty("bias_correction");
    expect(saved.energy_nodes.solar.forecast).toEqual(CONFIG.energy_nodes.solar.forecast);
});

test("Energy nodes -> Solar holds only its entities and forecast sources", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Energy nodes");

    const solar = section(page, "Solar");
    // Flat: its forecast sources sit with its entities, in no sub-panel of their own.
    await expect(solar.locator("details.section-card")).toHaveCount(0);
    await expect(solar.locator(".inline-note")).toHaveCount(0);

    // The training status and the bias diagnostics live on the Data and learning tab.
    await expect(solar.locator("helman-training-job-status")).toHaveCount(0);
    await expect(solar.locator("helman-solar-bias-diagnostics")).toHaveCount(0);

    // And the section's ? points to where correction went.
    await solar.locator(":scope > summary .help-btn").click();
    await expect(page.locator(".help-dialog-body")).toContainText("Data and learning tab");
});

/** Switch a section card to YAML or back, with its own summary toggle. */
async function setMode(card: Locator, mode: "YAML" | "Visual"): Promise<void> {
    await card.locator(":scope > summary .mode-toggle button", { hasText: mode }).click();
}

/** The value handed to the one YAML editor inside `root`. */
async function yamlValue(root: ReturnType<Page["locator"]>): Promise<unknown> {
    const editor = root.locator("ha-yaml-editor");
    await expect(editor).toHaveCount(1);
    return editor.evaluate((element) => (element as any).defaultValue);
}

test("the Solar bias panel's YAML view holds day counts and correction together", async ({
    page,
}) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");
    await openSection(page, "Solar forecast correction");
    const solarBias = section(page, "Solar forecast correction");
    await setMode(solarBias, "YAML");

    const value = (await yamlValue(solarBias)) as Record<string, any>;
    expect(value).toEqual(CONFIG.data_and_learning.solar_bias);

    // A live day ratio value edited there and back keeps its siblings.
    const live = { ...value.live_day_ratio, min_ratio: 0.4 };
    await solarBias.locator("ha-yaml-editor").evaluate((element, next) => {
        element.dispatchEvent(
            new CustomEvent("value-changed", { detail: { value: next, isValid: true }, bubbles: true, composed: true }),
        );
    }, { ...value, live_day_ratio: live });
    await setMode(solarBias, "Visual");
    await expect(biasRow(page, "live_day_ratio").locator(".more-row-summary")).toHaveText("on · full trust at 0.6 · 0.4–1.8");
    const draft = await page.evaluate(
        () => (document.querySelector("helman-config-editor-panel") as ConfigEditorPanel).draftConfig as any,
    );
    expect(draft.data_and_learning.solar_bias).toEqual({ ...CONFIG.data_and_learning.solar_bias, live_day_ratio: live });
});

test("the Training tab's YAML view holds the correction settings", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");
    await page.locator(".scope-toolbar .mode-toggle button", { hasText: "YAML" }).click();

    const value = (await yamlValue(page.locator(".tab-scope"))) as Record<string, any>;
    expect(value.solar_bias).toEqual(CONFIG.data_and_learning.solar_bias);
});

test("a validation issue on a bias field counts on the Training tab", async ({ page }) => {
    await mountEditor(page);
    await page.locator("button", { hasText: "Validate" }).click();

    const tab = (label: string) => page.locator(".tabs button", { hasText: label });
    await expect(tab("Data and learning").locator(".tab-count.errors")).toHaveText("1");
    await expect(tab("Energy nodes").locator(".tab-count")).toHaveCount(0);
});

for (const [language, bundle] of [["en", editorEn], ["cs", editorCs]] as const) {
    test(`the live day ratio row explains itself and each of its fields (${language})`, async ({ page }) => {
        const editor = bundle.editor;
        await mountEditor(page, language);
        await openEditorTab(page, editor.tabs.data_and_learning);
        await openSection(page, editor.sections.solar_bias);
        const live = biasRow(page, "live_day_ratio");
        await openCard(live);

        const help = live.locator(".help-btn");
        await expect(help).toHaveCount(5);
        const texts: string[] = [];
        for (let index = 0; index < 5; index += 1) {
            await help.nth(index).click();
            // The field's help comes first; a field's note, once under it, follows behind the same ?.
            const body = page.locator(".help-dialog-body");
            await expect(body.first()).toBeVisible();
            texts.push((await body.first().textContent())?.trim() ?? "");
            await page.locator(".help-dialog-close").click();
            await expect(body).toHaveCount(0);
        }
        // The row's own ? comes first, with the text that explains the whole setting.
        expect(texts.shift()).toBe(editor.notes.training_solar_bias_live_day_ratio);
        expect(texts).toEqual(
            ["enabled", "full_confidence_share", "min_ratio", "max_ratio"].map(
                (key) => editor.help[`bias_correction_live_day_ratio_${key}` as keyof typeof editor.help],
            ),
        );
        expect(texts.every((text) => text.length > 0)).toBe(true);
    });
}
