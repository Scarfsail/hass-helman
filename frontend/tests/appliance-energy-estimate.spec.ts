import { configDoc } from "./support/payload-builders";
import type { JsonObject } from "../cards/shared/config/types";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mountConfigEditor, openEditorTab } from "./support/config-editor";

/**
 * The learned appliance energy, where a reader can see it (issue #321).
 *
 * `helman/training/status` carries the appliance job's adopted `estimates`,
 * and its per-appliance failures arrive as the job's issues. The Training
 * tab's appliance table and each device's own Projection settings read both
 * through one resolver, so this file stubs the status once and checks that
 * both places say the same thing for each device.
 *
 * Every other device reads its usage record from the job's `devices`, by the
 * card's deviceKey, through the same resolver (issue #384).
 *
 * Every figure is auto-scaled power, coloured by where it came from: green
 * learned, orange the daily mean over 24, blue configured with the learned
 * figure in parentheses (issue #392). A schedulable device headlines its
 * average while switched on, with the scheduler note; any other device its
 * power while active (issue #395).
 */

function learner(id: string, name: string, meter: string): JsonObject {
    return {
        id,
        name,
        kind: "generic",
        schedulable: true,
        controls: { switch: { entity_id: `switch.${id}` } },
        consumption: {
            energy_entity_id: meter,
            projection: { strategy: "history_average", hourly_energy_kwh: 0.5, lookback_days: 21 },
        },
    };
}

const CONFIG = configDoc({

    devices: { consumers: [
        learner("dishwasher", "Dishwasher", "sensor.dishwasher_energy"),
        learner("washer", "Laundry", "sensor.washer_energy"),
        learner("dryer", "Dryer", "sensor.dryer_energy"),
        learner("kettle", "Kettle", "sensor.kettle_new_energy"),
        {
            id: "pool",
            name: "Pool",
            kind: "generic",
            schedulable: true,
            controls: { switch: { entity_id: "switch.pool" } },
            consumption: {
                energy_entity_id: "sensor.pool_energy",
                projection: { strategy: "fixed", hourly_energy_kwh: 1 },
            },
        },
        // Fixed, with a record: its configured figure, then what it learned.
        {
            id: "heater",
            name: "Heater",
            kind: "generic",
            schedulable: true,
            controls: { switch: { entity_id: "switch.heater" } },
            consumption: {
                energy_entity_id: "sensor.heater_energy",
                projection: { strategy: "fixed", hourly_energy_kwh: 2 },
            },
        },
        // None can be scheduled: each has a record, and no projection.
        { id: "fridge", name: "Fridge", consumption: { energy_entity_id: "sensor.fridge_energy" } },
        { id: "sauna", name: "Sauna", consumption: { energy_entity_id: "sensor.sauna_energy" } },
        {
            id: "breaker",
            name: "Breaker",
            consumption: { energy_entity_id: "sensor.breaker_energy" },
            children: [
                { id: "lamp", name: "Lamp", controls: { switch: { entity_id: "switch.lamp" } } },
            ],
        },
        // No meter of its own and no parent's: nothing is ever trained for it.
        { id: "lights", name: "Lights", consumption: { power_entity_id: "sensor.lights_power" } },
    ] },
});

function job(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        enabled: true,
        health: "ok",
        lastOutcome: "estimates_trained",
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

// The dishwasher learned, the washer failed, the dryer was never trained.
const TRAINING_STATUS = {
    trainingTime: "03:00",
    nextScheduledTrainingAt: "2026-09-20T03:00:00+00:00",
    isRunning: false,
    currentJob: null,
    anyFailed: false,
    jobs: [
        job("solar_bias"),
        job("house_consumption"),
        job("appliance_energy", {
            health: "degraded",
            // The kettle's meter changed: its estimate outlives a record under the new key.
            estimates: { dishwasher: 1.1234, kettle: 2.5 },
            issues: [{ subject: "washer", reason: "no running hours" }],
            devices: {
                // A history_average device's estimate is its record's figure.
                "sensor.dishwasher_energy": {
                    daily_kwh: { mean: 2.4, median: 2.2, min: 0, max: 5, days: 21 },
                    running_kw: 1.8,
                    on_kwh_per_hour: 1.1234,
                },
                "sensor.heater_energy": { on_kwh_per_hour: 1.5 },
                // Metered, no power sensor: its mean day.
                "sensor.fridge_energy": {
                    daily_kwh: { mean: 1.234, median: 1.1, min: 0, max: 2, days: 29 },
                },
                "sensor.sauna_energy": {
                    daily_kwh: { mean: 36, median: 30, min: 0, max: 80, days: 29 },
                    on_kwh_per_hour: 4,
                },
                // A meterless child, by its share-energy sensor: its runs are
                // its on-intervals, so its power while active equals its
                // average while on.
                "sensor.helman_share_energy_lamp": {
                    daily_kwh: { mean: 0.2, median: 0.2, min: 0, max: 0.5, days: 29 },
                    running_kw: 0.05,
                    on_kwh_per_hour: 0.05,
                },
            },
        }),
    ],
};

async function mountEditor(page: Page, config = CONFIG, status: Record<string, unknown> = TRAINING_STATUS): Promise<void> {
    await mountConfigEditor(page, {
        config,
        arg: status,
        replies: (trainingStatus) => ({
            "helman/training/status": () => structuredClone(trainingStatus),
            "helman/inspect_entities": async (request: any) => ({
                results: (request.targets ?? []).map((target: any) => ({
                    key: target.key,
                    draft: target.key === "helman.share_energy.lamp"
                        ? {
                            entityId: "sensor.helman_share_energy_lamp",
                            status: "ok",
                            facts: [],
                            dependsOn: [],
                        }
                        : { entityId: null, status: "unsupported", facts: [] },
                    saved: null,
                })),
            }),
        }),
    });
}

/** The Energy cell of the appliance table's row for `name`. */
function learnedCell(page: Page, name: string) {
    return page
        .locator("details.section-card", {
            has: page.locator('helman-training-job-status[data-job="appliance_energy"]'),
        })
        .locator(".training-depth-table tbody tr", {
            has: page.locator(".training-depth-label", { hasText: new RegExp(`^${name}$`) }),
        })
        .locator("td")
        .nth(1);
}

/** The read-only estimate line in a device card, by its meters or its consumption estimate. */
function estimateLine(page: Page, name: string) {
    return page
        .locator("details.list-card", {
            has: page.locator(":scope > summary strong", { hasText: new RegExp(`^${name}$`) }),
        })
        .locator(".appliance-energy-estimate");
}


/** The hover's learned measures, in their fixed order, for a record. */
function measures(whileOn: string, running: string, average: string, perDay: string): string {
    return [
        `Average while switched on: ${whileOn}`,
        `Average power while active: ${running}`,
        `Daily average: ${average}`,
        `Per day: ${perDay}`,
    ].join("\n");
}

const NOTE = "The device scheduler projects with this figure";
const NONE = measures("—", "—", "—", "—");

/** A rendered value: its text, the colour class of each figure, and its hover. */
async function energyValue(cell: Locator) {
    const value = cell.locator(".device-energy");
    await expect(value).toHaveCount(1);
    return value.evaluate((element) => ({
        text: element.textContent?.replace(/\s+/g, " ").trim(),
        sources: Array.from(element.querySelectorAll(".device-energy-value")).map((figure) =>
            ["on", "running", "day", "configured"].find((source) => figure.classList.contains(source)),
        ),
        title: element.getAttribute("title"),
    }));
}

test("a history_average device shows its estimate, else its configured fallback in blue", async ({
    page,
}) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");

    // Schedulable: its average while switched on, which the scheduler projects with.
    expect(await energyValue(learnedCell(page, "Dishwasher"))).toEqual({
        text: "1.1 kW",
        sources: ["on"],
        title: `${measures("1.1 kW", "1.8 kW", "100 W", "2.40 kWh")}\n${NOTE}`,
    });
    expect(await energyValue(learnedCell(page, "Laundry"))).toEqual({
        text: "500 W (—)",
        sources: ["configured"],
        title: `${NONE}\nConfigured: 500 W\n${NOTE}\nNo estimate: no running hours`,
    });
    expect(await energyValue(learnedCell(page, "Dryer"))).toEqual({
        text: "500 W (—)",
        sources: ["configured"],
        title: `${NONE}\nConfigured: 500 W\n${NOTE}\nNot trained yet`,
    });
    expect(await energyValue(learnedCell(page, "Kettle"))).toEqual({
        text: "2.5 kW",
        sources: ["on"],
        title: `${measures("2.5 kW", "—", "—", "—")}\n${NOTE}`,
    });
});

test("every other device shows what it learned, on the same scale", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");

    // Not schedulable, without a power while active: its mean day over 24 hours, in orange.
    expect(await energyValue(learnedCell(page, "Fridge"))).toEqual({
        text: "51 W",
        sources: ["day"],
        title: measures("—", "—", "51 W", "1.23 kWh"),
    });
    // 1000 W or more reads in kW; its average while switched on stays in the hover.
    expect(await energyValue(learnedCell(page, "Sauna"))).toEqual({
        text: "1.5 kW",
        sources: ["day"],
        title: measures("4.0 kW", "—", "1.5 kW", "36.00 kWh"),
    });
    // Not schedulable: its power while active, in green, with no scheduler note.
    expect(await energyValue(learnedCell(page, "Lamp"))).toEqual({
        text: "50 W",
        sources: ["running"],
        title: measures("50 W", "50 W", "8 W", "0.20 kWh"),
    });
    // Fixed: its configured figure, then what it learned or a dash.
    expect(await energyValue(learnedCell(page, "Pool"))).toEqual({
        text: "1.0 kW (—)",
        sources: ["configured"],
        title: `${NONE}\nConfigured: 1.0 kW\n${NOTE}\nNot trained yet`,
    });
    expect(await energyValue(learnedCell(page, "Heater"))).toEqual({
        text: "2.0 kW (1.5 kW)",
        sources: ["configured", "on"],
        title: `${measures("1.5 kW", "—", "—", "—")}\nConfigured: 2.0 kW\n${NOTE}`,
    });
    // No record and nothing configured.
    expect(await energyValue(learnedCell(page, "Breaker"))).toEqual({
        text: "—",
        sources: [],
        title: `${NONE}\nNot trained yet`,
    });
    // A device the job never trains has no row to stay untrained in.
    await expect(learnedCell(page, "Lights")).toHaveCount(0);

    // The lamp reads its own estimated energy sensor over its own lookback.
    const lamp = learnedCell(page, "Lamp").locator("xpath=..");
    await expect(lamp.locator("td").nth(2)).toHaveText("30 d");
    await expect(lamp.locator("td").nth(0)).toContainText("sensor.helman_share_energy_lamp");
});

test("every row's hover lists the same measures in the same order", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");

    const values = page
        .locator("details.section-card", {
            has: page.locator('helman-training-job-status[data-job="appliance_energy"]'),
        })
        .locator(".training-depth-table tbody .device-energy");
    await expect(values).toHaveCount(10);
    const labels = await values.evaluateAll((elements) =>
        elements.map((element) =>
            (element.getAttribute("title") ?? "")
                .split("\n")
                .filter((line) => line.includes(": "))
                .map((line) => line.split(":")[0])
                .filter((label) => label !== "No estimate"),
        ),
    );
    const order = ["Average while switched on", "Average power while active", "Daily average", "Per day", "Configured"];
    for (const row of labels) {
        // Configured is listed only where the forecast projects with it.
        expect(row).toEqual(order.slice(0, row.length));
        expect(row.length).toBeGreaterThanOrEqual(4);
    }
});

test("each device's settings show the same value as its table row", async ({ page }) => {
    await mountEditor(page);
    await openEditorTab(page, "Data and learning");
    // Each named by its headline: a configured figure is energy per hour switched on.
    const labels: Record<string, string> = {
        Dishwasher: "Average while switched on",
        Laundry: "Average while switched on",
        Dryer: "Average while switched on",
        Heater: "Average while switched on",
        Fridge: "Daily average",
    };
    const names = Object.keys(labels);
    const table = [];
    for (const name of names) table.push(await energyValue(learnedCell(page, name)));

    await openEditorTab(page, "Devices");
    for (const [index, name] of names.entries()) {
        await expect(estimateLine(page, name)).toHaveText(`${labels[name]}: ${table[index].text}`);
        expect(await energyValue(estimateLine(page, name))).toEqual(table[index]);
    }
    // A fixed device without a record has nothing learned to show.
    await expect(estimateLine(page, "Pool")).toHaveCount(0);
    // A child on its parent's meter says what it learned from that instead.
    await expect(estimateLine(page, "Lamp")).toHaveCount(0);
});

test("a child on its parent's meter says what it learned from it, or that it is not known", async ({ page }) => {
    const child = (id: string, name: string): JsonObject => ({ id, name, controls: { switch: { entity_id: `light.${id}` } } });
    const config = configDoc({
        devices: { consumers: [
            {
                id: "breaker",
                name: "Breaker",
                consumption: { energy_entity_id: "sensor.breaker_energy", power_entity_id: "sensor.breaker_power" },
                children: [
                    child("strip", "LED kitchen"),
                    child("hall_1", "Hall light 1"),
                    child("hall_2", "Hall light 2"),
                    child("desk", "LED desk"),
                    child("new", "New light"),
                ],
            },
            {
                id: "gate_breaker",
                name: "Gate breaker",
                // Only a complete circuit estimates from its energy.
                consumption: {
                    energy_entity_id: "sensor.gate_breaker_energy",
                    power_entity_id: "sensor.gate_breaker_power",
                    all_devices_known: true,
                },
                children: [child("door", "Garage door")],
            },
        ] },
    });
    const member = { source: "steps", changes: 0, dimmable: false, together_with: [] };
    await mountEditor(page, config, {
        ...TRAINING_STATUS,
        jobs: [job("appliance_energy", {
            sharedMembers: {
                strip: { ...member, kw: 0.053, changes: 17, dimmable: true },
                hall_1: { ...member, kw: 0.0081, changes: 9, together_with: ["hall_2"] },
                hall_2: { ...member, kw: 0.0081, changes: 9, together_with: ["hall_1"] },
                door: { ...member, kw: 0.24, source: "energy" },
                desk: { ...member, kw: null, source: null, changes: 7, dimmable: true },
            },
        })],
    });
    await openEditorTab(page, "Devices");

    for (const [name, state, text] of [
        ["LED kitchen", "learned", "Learned power: 53 W at full brightness From 17 on/off changes that agree. Follows the brightness."],
        ["Hall light 1", "learned", "Learned power: 8 W Always switched together with Hall light 2. Their 16 W is divided evenly."],
        ["Garage door", "learned", "Learned power: 240 W Estimated from the circuit's energy, because its on/off changes do not show it."],
        ["LED desk", "unknown", "Learned power: not known yet 7 on/off changes seen, but the breaker’s power did not clearly change."],
        ["New light", "unknown", "Learned power: not known yet No usable on/off changes seen yet."],
    ]) {
        const line = page
            .locator("details.device-card", {
                has: page.locator(":scope > summary strong", { hasText: new RegExp(`^${name}$`) }),
            })
            .locator(":scope > .appliance-body .learned-power");
        await expect(line).toHaveText(text.replace(/\s+/g, " "));
        await expect(line.locator(".device-energy-value")).toHaveClass(new RegExp(`\\b${state}\\b`));
    }
});

test("the consumption estimate opens on the configured strategy and names the kWh field by it", async ({
    page,
}) => {
    await mountEditor(page);
    await openEditorTab(page, "Devices");

    const card = (name: string) =>
        page.locator("details.list-card", {
            has: page.locator(":scope > summary strong", { hasText: new RegExp(`^${name}$`) }),
        });

    await expect(card("Dishwasher").locator('.projection-strategy button[aria-pressed="true"]')).toHaveText("History average");
    await expect(card("Pool").locator('.projection-strategy button[aria-pressed="true"]')).toHaveText("Fixed");

    await expect(card("Dishwasher").locator("label", { hasText: "Fallback hourly energy kWh" })).toHaveCount(1);
    await expect(card("Pool").locator("label", { hasText: "Average hourly energy kWh" })).toHaveCount(1);
});
