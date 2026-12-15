import { configDoc } from "./support/payload-builders";
import { test, expect, type Page } from "@playwright/test";
import { mountConfigEditor, openEditorTab } from "./support/config-editor";
import editorEn from "../cards/localize/editor-translations/en.json";

/**
 * The Data and learning tab's one section shape (#313, #862).
 *
 * Every model is one flat section: the status list with its Train now, the
 * settings changed often, and the rest in folded rows that say what they are
 * set to, Diagnostics last. Health and the last training show in the header;
 * a YAML switch only where there is config; the explanation is behind the ?;
 * and the Diagnostics row warns when something inside needs attention.
 *
 * The fixture gives each job a different reason to warn or not: solar has
 * issues, appliance energy has only a short depth row (its meter is 10 days
 * deep against a 21-day lookback), house consumption has neither.
 */

const DISHWASHER_METER_KEY = "devices.consumers.0.consumption.energy_entity_id";

const CONFIG = configDoc({

    energy_nodes: {
        house: { forecast: { total_energy_entity_id: "sensor.house_energy" } },
    },
    devices: { consumers: [
        {
            id: "dishwasher",
            name: "Dishwasher",
            schedulable: true,
            consumption: {
                energy_entity_id: "sensor.dishwasher_energy",
                projection: { strategy: "history_average", lookback_days: 21 },
            },
        },
    ] },
    data_and_learning: {
        solar_bias: {
            total_energy_entity_id: "sensor.solar_bias_energy",
            min_history_days: 7,
            max_training_window_days: 30,
            max_interpolated_consecutive_slots: 1,
            live_day_ratio: { enabled: false },
            slot_invalidation: { max_battery_soc_percent: 95 },
        },
    },
});

/** The backend's defaults for what the fixture leaves unset. */
const CONFIG_DEFAULTS = {
    "data_and_learning.training_time": "03:00",
    "data_and_learning.house_consumption.min_history_days": 14,
    "data_and_learning.house_consumption.training_window_days": 56,
    "data_and_learning.solar_bias.min_valid_slot_days": 5,
    "data_and_learning.solar_bias.clamp_min": 0,
    "data_and_learning.solar_bias.clamp_max": 3,
    "data_and_learning.solar_bias.aggregation_method": "ratio_of_sums",
};

function job(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
        ...overrides,
    };
}

const TRAINING_STATUS = {
    trainingTime: "03:00",
    nextScheduledTrainingAt: "2026-09-20T03:00:00+00:00",
    isRunning: false,
    currentJob: null,
    anyFailed: true,
    jobs: [
        job("solar_bias", {
            health: "failed",
            enabled: false,
            issues: [{ subject: "2026-09-15", reason: "day_ratio_out_of_band" }],
            details: {
                minHistoryDays: 7,
                usableDays: 22,
                omittedSlotCount: 62,
                invalidatedSlotCount: 0,
                factorSummary: { min: null, median: null, max: null },
                effectiveVariant: "adjusted",
                fallbackReason: null,
            },
        }),
        job("house_consumption"),
        job("appliance_energy"),
    ],
};

async function mountEditor(page: Page): Promise<void> {
    await mountConfigEditor(page, {
        config: CONFIG,
        arg: { trainingStatus: TRAINING_STATUS, defaults: CONFIG_DEFAULTS, shortKey: DISHWASHER_METER_KEY },
        replies: ({ trainingStatus, defaults, shortKey }) => ({
            "helman/get_config_defaults": () => structuredClone(defaults),
            "helman/training/status": () => structuredClone(trainingStatus),
            "helman/inspect_entities": async (request: any) => ({
                results: (request.targets ?? [])
                    .filter((target: any) => target.key === shortKey)
                    .map((target: any) => ({
                        key: target.key,
                        draft: {
                            entityId: "sensor.dishwasher_energy",
                            status: "ok",
                            facts: [
                                {
                                    id: "history",
                                    token: "history_depth",
                                    params: { available: 10, raw_states: 10, statistics: 10 },
                                    severity: "ok",
                                },
                            ],
                            dependsOn: [],
                        },
                        saved: null,
                    })),
            }),
        }),
    });
    await openEditorTab(page, "Data and learning");
    await expect(page.locator("helman-training-job-status")).toHaveCount(3);
}

/** A top-level panel, by the label in its own summary. */
function parentPanel(page: Page, label: string) {
    return page.locator(".tab-scope details.section-card", {
        has: page.locator(":scope > summary .section-summary-label", {
            hasText: new RegExp(`^${label}$`),
        }),
    });
}

/** A folded row of `parent`, by its `data-row`. */
function row(page: Page, parent: string, id: string) {
    return parentPanel(page, parent).locator(`details.more-row[data-row="${id}"]`);
}

/** The folded rows of `parent`, in order. */
function rowIds(page: Page, parent: string): Promise<(string | undefined)[]> {
    return parentPanel(page, parent)
        .locator("details.more-row")
        .evaluateAll((rows) => rows.map((element) => (element as HTMLElement).dataset.row));
}

const JOB_PANELS = {
    solar_bias: "Solar forecast correction",
    house_consumption: "House consumption forecast",
    appliance_energy: "Device energy",
} as const;

test("(a) a model is one flat section: status, then its rows, all folded", async ({ page }) => {
    await mountEditor(page);

    expect(await rowIds(page, JOB_PANELS.house_consumption)).toEqual(["training_window", "diagnostics"]);
    // No weather entity in the fixture, so no Snow cover row.
    expect(await rowIds(page, JOB_PANELS.solar_bias)).toEqual([
        "training_window",
        "clamp_and_aggregation",
        "live_day_ratio",
        "slot_invalidation",
        "diagnostics",
    ]);
    expect(await rowIds(page, JOB_PANELS.appliance_energy)).toEqual(["diagnostics"]);
    for (const label of Object.values(JOB_PANELS)) {
        const panel = parentPanel(page, label);
        await expect(panel).toHaveJSProperty("open", false);
        await expect(panel.locator("details.section-card")).toHaveCount(0);
        await expect(panel.locator("details[open]")).toHaveCount(0);
        await expect(panel.locator(":scope > .section-content > helman-training-job-status:first-child")).toHaveCount(1);
    }
});

test("a folded row and a section say what they are set to", async ({ page }) => {
    await mountEditor(page);

    const summaries = async (label: string) =>
        (await parentPanel(page, label).locator(".more-row-summary").allTextContents()).map((text) => text.trim());
    expect(await summaries(JOB_PANELS.solar_bias)).toEqual([
        "7–30 days · 5 per slot",
        "0–3 · ratio of sums · 1 slot",
        "off",
        "on",
        "22 / 7 days · 62 omitted slots",
    ]);
    expect((await summaries(JOB_PANELS.house_consumption))[0]).toBe("14–56 days");
    await expect(row(page, JOB_PANELS.appliance_energy, "diagnostics").locator(".more-row-summary")).toHaveText("1 device");
    await expect(
        parentPanel(page, "Training schedule").locator(":scope > summary .section-summary-value"),
    ).toHaveText("Daily at 03:00");
});

test("Slot invalidation is off only with every rule off; an explicit 0 cap beats the solar maximum power", async ({ page }) => {
    await mountEditor(page);
    const set = (values: [string[], unknown][]) =>
        page.locator("helman-config-editor-panel").evaluate((panel, entries) => {
            for (const [path, value] of entries) (panel as any).setValue(path, value);
        }, values);
    const rules = ["data_and_learning", "solar_bias", "slot_invalidation"];
    const summary = row(page, JOB_PANELS.solar_bias, "slot_invalidation").locator(".more-row-summary");

    await set([[rules, { data_glitch_min_neighbour_forecast_wh: 0 }], [["energy_nodes", "solar", "max_power"], 10000]]);
    await expect(summary).toHaveText("on");
    await set([[[...rules, "data_glitch_max_slot_wh"], 0]]);
    await expect(summary).toHaveText("off");
    await set([[[...rules, "data_glitch_max_slot_wh"], 2500]]);
    await expect(summary).toHaveText("on");
});

test("Snow cover is a row only with a weather entity set", async ({ page }) => {
    await mountEditor(page);
    await page.locator("helman-config-editor-panel").evaluate((panel) =>
        (panel as any).setValue(["energy_nodes", "solar", "forecast", "weather_entity_id"], "weather.home"));
    await expect(row(page, JOB_PANELS.solar_bias, "snow_cover")).toHaveCount(1);
});

test("in YAML mode only a model's settings are replaced: status and Diagnostics stay", async ({ page }) => {
    await mountEditor(page);
    await page.evaluate(() => {
        if (!customElements.get("ha-yaml-editor")) customElements.define("ha-yaml-editor", class extends HTMLElement {});
    });
    const solar = parentPanel(page, JOB_PANELS.solar_bias);
    await solar.locator(":scope > summary .mode-toggle button", { hasText: "YAML" }).click();

    await expect(solar.locator("ha-yaml-editor")).toHaveCount(1);
    await expect(solar.locator("helman-training-job-status button.train-job")).toHaveCount(1);
    expect(await rowIds(page, JOB_PANELS.solar_bias)).toEqual(["diagnostics"]);
    await expect(solar.locator(".toggle-row")).toHaveCount(0);
});

test("the tabs follow the document's top-level keys, and the sections their agreed order", async ({
    page,
}) => {
    await mountEditor(page);

    await expect(page.locator(".tabs button")).toHaveText([
        "Energy nodes",
        "Devices",
        "Automation",
        "Data and learning",
    ]);
    const sections = await page
        .locator(".tab-body > details.section-card > summary .section-summary-label")
        .allTextContents();
    expect(sections.map((label) => label.trim())).toEqual([
        "Training schedule",
        JOB_PANELS.house_consumption,
        JOB_PANELS.solar_bias,
        JOB_PANELS.appliance_energy,
        "Recent power history",
    ]);
    // A settings scope of its own: a YAML toggle in its header, and it is last.
    await expect(
        parentPanel(page, "Recent power history").locator(":scope > summary .mode-toggle"),
    ).toHaveCount(1);
});

test("each tab's YAML shows exactly its own top-level key", async ({ page }) => {
    await mountEditor(page);
    await page.evaluate(() => {
        if (!customElements.get("ha-yaml-editor")) customElements.define("ha-yaml-editor", class extends HTMLElement {});
    });

    for (const [tab, key] of [
        ["Energy nodes", "energy_nodes"],
        ["Devices", "devices"],
        ["Automation", "automation"],
        ["Data and learning", "data_and_learning"],
    ] as const) {
        await page.locator(".tabs button", { hasText: tab }).click();
        await page.locator(".scope-toolbar .mode-toggle button", { hasText: "YAML" }).click();
        await expect
            .poll(() => page.locator(".tab-scope ha-yaml-editor").evaluate((editor: any) => editor.defaultValue))
            .toEqual((CONFIG as Record<string, unknown>)[key] ?? {});
        await page.locator(".scope-toolbar .mode-toggle button", { hasText: "Visual" }).click();
    }
});

test("(b) a YAML switch on every section with settings of its own, none on Device energy", async ({ page }) => {
    await mountEditor(page);

    for (const [label, count] of [
        ["Training schedule", 1],
        [JOB_PANELS.house_consumption, 1],
        [JOB_PANELS.solar_bias, 1],
        [JOB_PANELS.appliance_energy, 0],
    ] as const) {
        await expect(parentPanel(page, label)).toHaveCount(1);
        await expect(parentPanel(page, label).locator(".mode-toggle")).toHaveCount(count);
    }
});

test("(c) the header chip shows health with its scoped styles applied", async ({ page }) => {
    await mountEditor(page);

    const badge = (label: string) =>
        parentPanel(page, label).locator(":scope > summary helman-training-health-badge .badge");
    await expect(badge(JOB_PANELS.solar_bias)).toHaveText("Failed · Disabled");
    await expect(badge(JOB_PANELS.house_consumption)).toHaveText("OK");

    const background = (label: string) =>
        badge(label).evaluate((element) => getComputedStyle(element).backgroundColor);
    const failed = await background(JOB_PANELS.solar_bias);
    const ok = await background(JOB_PANELS.house_consumption);
    expect(failed).not.toBe("rgba(0, 0, 0, 0)");
    expect(ok).not.toBe("rgba(0, 0, 0, 0)");
    expect(failed).not.toBe(ok);
});

test("(d) the status block carries neither health nor issues", async ({ page }) => {
    await mountEditor(page);

    const status = page.locator('helman-training-job-status[data-job="solar_bias"]');
    await expect(status.locator(".status-row")).not.toHaveCount(0);
    await expect(status.locator(".status-label", { hasText: "Health" })).toHaveCount(0);
    await expect(status.locator(".badge")).toHaveCount(0);
    await expect(status.locator(".issues")).toHaveCount(0);
});

test("(e) Diagnostics warns on issues or a short row, and lists issues styled", async ({
    page,
}) => {
    await mountEditor(page);

    const warning = (label: string) =>
        row(page, label, "diagnostics").locator(":scope > summary .training-attention");
    // Issues alone.
    await expect(warning(JOB_PANELS.solar_bias)).toHaveCount(1);
    await expect(warning(JOB_PANELS.solar_bias)).toHaveAttribute(
        "aria-label",
        "Something here needs attention",
    );
    // A short depth row alone -- which also proves the inspection has landed.
    await expect(warning(JOB_PANELS.appliance_energy)).toHaveCount(1);
    await expect(
        row(page, JOB_PANELS.appliance_energy, "diagnostics").locator("tr.training-depth-warn"),
    ).toHaveCount(1);
    // Neither.
    await expect(warning(JOB_PANELS.house_consumption)).toHaveCount(0);

    const issues = row(page, JOB_PANELS.solar_bias, "diagnostics").locator(
        "helman-training-issues ul.issues",
    );
    await expect(issues.locator("li")).toHaveText(["2026-09-15: day_ratio_out_of_band"]);
});

test("(f) a section's explanation is behind its ?, a paragraph per text", async ({ page }) => {
    await mountEditor(page);
    const notes = editorEn.editor.notes;

    for (const [label, texts] of [
        [JOB_PANELS.solar_bias, [notes.training_solar_bias_what, notes.training_solar_bias]],
        [JOB_PANELS.appliance_energy, [notes.training_appliance_energy]],
        ["Recent power history", [notes.recent_power_history]],
    ] as const) {
        await parentPanel(page, label).locator(":scope > summary .help-btn").click();
        await expect(page.locator(".help-dialog-body")).toHaveText(texts);
        await page.locator(".help-dialog-close").click();
        await expect(parentPanel(page, label)).toHaveJSProperty("open", false);
    }
});
