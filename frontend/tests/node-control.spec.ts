import type { DayEditor, DayBand, DayEditorHost } from "./support/elements";
import type { SchedulingEntityDayEditor } from "../cards/shared/schedule/dialogs/scheduling-entity-day-editor";
import { test, expect, type Page } from "@playwright/test";
import { prepareNodeDetailPage, mountSimpleCard } from "./support/node-detail-harness";
import { treeNode, treePayload, uiConfig } from "./support/payload-builders";
import type { SchedulePayload } from "../cards/helman-api";
import { hourTile, minuteButton, openTimeEnd, pickTime, readPickedRange, timeEnd } from "./support/time-picker";

/**
 * The Schedule section of the inverter and battery details, on the real simple card against a fake backend.
 *
 * What is pinned: your runs in the section (the run in progress and where it
 * ends, a future one and its removal) and the summary they make; that
 * "+ Schedule…" opens the card's day editor on the lane alone, whose save claims its slots
 * even where the automation planned the same, keeping every other lane's user
 * action and never copying an automation's; that Return to plan clears only
 * the run in progress;
 * that an admin's automation switch saves one flag against the revision it
 * read; and the tabs and nested dialogs' keyboard and Back behaviour.
 */

declare global {
    interface Window {
        __schedule: SchedulePayload;
        __toasts: string[];
        __moreInfo: string[];
        __setScheduleFails: boolean;
        __releaseNodeSave: (() => void) | null;
        __detailClosed: boolean;
        __coverageFails: boolean;
        __configFails: boolean;
        __scheduleWrite: Promise<void> | null;
        /** Hold the next roster reads until `__releaseRoster`. */
        __holdRoster: boolean;
        __releaseRoster?: () => void;
        /** Answer every schedule read the new connection holds. */
        __releaseSchedule?: () => void;
    }
}

const DAY = "2026-10-21";
const auto = (kind: string, extra: object = {}) => ({ kind, setBy: "automation", ...extra });
const user = (kind: string, extra: object = {}) => ({ kind, setBy: "user", ...extra });

type Stretch = [from: string, to: string, lanes: Record<string, object>];

/**
 * 15-minute slots from `start` for `hours`, the inverter planned "normal"
 * by the automation throughout unless a stretch says otherwise; a time in
 * `skip` (HH:MM, UTC) is a gap. A stretch's times are HH:MM today, UTC, or
 * full ISO instants.
 */
function plan(stretches: Stretch[] = [], { start = `${DAY}T12:00:00Z`, hours = 24, skip = [] as string[], executionEnabled = true } = {}): SchedulePayload {
    const instant = (value: string) => Date.parse(value.includes("T") ? value : `${DAY}T${value}:00Z`);
    const slots = [];
    for (let ms = Date.parse(start); ms < Date.parse(start) + hours * 3_600_000; ms += 900_000) {
        const id = new Date(ms).toISOString().replace(".000Z", "+00:00");
        if (skip.includes(id.slice(11, 16))) continue;
        const controllables: Record<string, object> = { inverter: auto("normal") };
        for (const [from, to, lanes] of stretches) {
            if (ms >= instant(from) && ms < instant(to)) Object.assign(controllables, lanes);
        }
        slots.push({ id, controllables });
    }
    return { executionEnabled, slotMinutes: 15, slots } as unknown as SchedulePayload;
}

const OPTIMIZERS = [
    { id: "export_price", kind: "export_price", enabled: true },
    { id: "charge_hold", kind: "charge_hold", enabled: true },
];

/** The full card's tree, as its inverter spec mounts it. */
const FULL_CARD_TREE = treePayload({
    sources: [
        treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" }),
        treeNode({ id: "battery", displayName: "Battery", powerSensorId: "sensor.battery", isSource: true, sourceType: "battery" }),
    ],
    consumers: [treeNode({ id: "house", displayName: "House", powerSensorId: "sensor.house" })],
    uiConfig: uiConfig(),
});

interface Setup {
    schedule?: SchedulePayload | "pending" | "error";
    coverage?: "active" | "disabled_only" | "none";
    /** Every coverage read fails until `__coverageFails` is cleared. */
    coverageFails?: boolean;
    /** The roster read fails. */
    rosterFails?: boolean;
    /** Every config read fails until `__configFails` is cleared. */
    configFails?: boolean;
    /** Every config save stores the document but its reload fails. */
    reloadFails?: boolean;
    admin?: boolean;
    /** Answer every save with a conflict and this newer document. */
    conflict?: object;
    /** Hold every config save until `__releaseNodeSave`. */
    holdSave?: boolean;
    timeZone?: string;
    /** The page's clock, before anything mounts. */
    now?: string;
    appliances?: unknown[];
    states?: Record<string, unknown>;
    tree?: unknown;
}

async function mount(page: Page, setup: Setup = {}, card = "helman-simple-card"): Promise<void> {
    await prepareNodeDetailPage(page);
    if (setup.now) await page.clock.setFixedTime(new Date(setup.now));
    await page.evaluate(({ o, schedule, optimizers, tree }) => {
        const s = window.__nodeDetailState;
        window.__toasts = [];
        window.__moreInfo = [];
        window.__setScheduleFails = false;
        window.__scheduleWrite = null;
        window.__releaseNodeSave = null;
        window.__coverageFails = !!o.coverageFails;
        window.__holdRoster = false;
        window.__configFails = !!o.configFails;
        window.addEventListener("hass-notification", (event) => window.__toasts.push((event as CustomEvent).detail.message));
        window.addEventListener("hass-more-info", (event) => window.__moreInfo.push((event as CustomEvent).detail.entityId));
        if (typeof schedule === "object") window.__schedule = schedule;
        const kinds = ["normal", "stop_charging", "stop_discharging", "charge_to_target_soc", "discharge_to_target_soc", "stop_export"];
        const coverage = o.coverage ?? "active";
        const roster = (): unknown => {
            if (window.__holdRoster) return new Promise((resolve) => {
                window.__releaseRoster = () => { window.__holdRoster = false; resolve(roster()); };
            });
            if (o.rosterFails) throw new Error("roster down");
            if (o.appliances) return { appliances: o.appliances };
            return { appliances: [{
                id: "inverter", name: "Inverter", kind: "inverter", primaryEntityId: "select.helman_inverter_mode",
                supportsAuthoring: true, normalState: "normal", actionOptions: Object.fromEntries(kinds.map((kind) => [kind, kind])),
            }] };
        };
        window.__configureNodeDetail({
            ...(tree ? { tree } : {}),
            states: {
                "sensor.solar": s("4200", "W"), "sensor.grid": s("-300", "W"), "sensor.battery": s("-500", "W"), "sensor.house": s("1200", "W"),
                "select.helman_inverter_mode": s("normal", undefined, { friendly_name: "Helman inverter mode" }),
                ...(o.states ?? {}),
            },
            overviews: { inverter: window.__inverterOverview({ configured: true }) },
            timeZone: o.timeZone,
            hass: { user: { is_admin: !!o.admin } },
            replies: {
                "helman/get_schedule": schedule === "pending" ? () => new Promise(() => undefined)
                    : schedule === "error" ? () => { throw new Error("schedule down"); }
                    : () => window.__schedule,
                "helman/set_schedule": async () => {
                    await window.__scheduleWrite;
                    if (window.__setScheduleFails) throw new Error("write refused");
                    return window.__schedule;
                },
                "helman/get_appliances": roster,
                // What the day editor reads as it opens.
                "helman/get_entity_actual_history": { entities: {} },
                "helman/get_appliance_projections": { appliances: [] },
                "helman/get_automation_coverage": () => {
                    if (window.__coverageFails) throw new Error("coverage down");
                    return {
                        masterEnabled: true,
                        controllables: coverage === "none" ? {} : { inverter: { state: coverage, optimizerIds: optimizers.map((entry) => entry.id) } },
                    };
                },
                "helman/get_config": () => {
                    if (window.__configFails) throw new Error("config down");
                    return { automation: { enabled: true, system_optimizers: optimizers, appliance_optimizers: [] } };
                },
                ...(o.reloadFails ? { "helman/save_config": () => ({
                    success: false, validation: { valid: true, errors: [], warnings: [] }, reloadStarted: true, reloadError: "reload exploded",
                }) } : {}),
                ...(o.conflict ? { "helman/save_config": () => ({ success: false, conflict: true, config: o.conflict, revision: "newer" }) } : {}),
                ...(o.holdSave ? { "helman/save_config": () => new Promise((resolve) => {
                    window.__releaseNodeSave = () => resolve({ success: true, validation: { valid: true, errors: [], warnings: [] }, reloadStarted: true });
                }) } : {}),
            },
        });
    }, { o: setup, schedule: setup.schedule ?? plan(), optimizers: OPTIMIZERS, tree: setup.tree ?? (card === "helman-card" ? FULL_CARD_TREE : undefined) });
    await mountSimpleCard(page, undefined, card);
}

const control = (page: Page) => page.locator("helman-node-control");
/** Your run in progress, as the Schedule section lists it, with Return to plan. */
const manualNow = (page: Page) => control(page).locator("[data-manual-now]");
const scheduleSection = (page: Page) => page.locator("node-detail-dialog helman-detail-section[data-schedule]");
/** The Schedule section's summary in its header. */
const summary = (page: Page) => scheduleSection(page).locator('[slot="summary"]');
const scheduleButton = (page: Page) => scheduleSection(page).locator("button").first();
/** The card's day editor, as "+ Schedule…" opens it over the detail. */
const editor = (page: Page) => page.locator("scheduling-entity-day-editor");
const requests = (page: Page, type: string) => page.evaluate((type) => window.__NodeDetailRequests.filter((r) => r.type === type), type);

async function openControl(page: Page, node: "inverter" | "battery" = "inverter"): Promise<void> {
    await (node === "inverter" ? page.locator(".inverter-cell") : page.locator(".node-cell:has(simple-card-battery)")).click();
    await scheduleButton(page).click();
    await expect(control(page)).toBeVisible();
}

/** The shared clock's tick, as the page becoming visible again delivers it. */
async function tickAt(page: Page, iso: string): Promise<void> {
    await page.clock.setFixedTime(new Date(iso));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

/** Deliver the data changes collected so far, as the page becoming visible again does. */
async function flushDataChanged(page: Page): Promise<void> {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

async function openOverride(page: Page): Promise<void> {
    await control(page).locator("[data-add]").click();
    await expect(editor(page).locator("[data-add-block]")).toBeVisible();
}

/** Add an hour from the slot in progress, with the lane's default action unless `kind` is picked. */
async function overrideHour(page: Page, kind?: string): Promise<void> {
    await editor(page).locator("[data-add-block]").click();
    // The option's radio is visually hidden: a reader presses its chip.
    if (kind) await editor(page).locator(`scheduling-action-option-card:has(input[value="${kind}"])`).click();
}

async function save(page: Page): Promise<void> {
    await editor(page).locator("ha-button[slot=primaryAction]").click();
}

/** Whether the card's day editor is open, the lane it selected, and whether on that lane alone. */
const dayEditor = (page: Page, card = "helman-simple-card") => page.evaluate(async (card) => {
    const host = document.querySelector(card)!.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost;
    await host.updateComplete;
    const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
    return { open: editor?.open === true, selected: editor?.snapshotDraftState().selectedLaneKey ?? null, single: editor?.single === true };
}, card);

/** Close the card's day editor as its header's close does. */
const closeDayEditor = (page: Page, card = "helman-simple-card") => page.evaluate((card) => {
    const host = document.querySelector(card)!.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost;
    host.shadowRoot!.querySelector("scheduling-entity-day-editor")!.shadowRoot!.querySelector<HTMLElement & { close(): void }>("ha-dialog")!.close();
}, card);

const setScheduleSlots = async (page: Page) => (await requests(page, "helman/set_schedule")).map((r) => r.slots as Array<{ id: string; controllables: unknown }>);

test.describe("your run in the Schedule section", () => {
    test("the run in progress is tagged yours, until it ends, and the summary says so", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "13:00", { inverter: user("stop_export") }]]) });
        await openControl(page);
        await expect(manualNow(page)).toHaveText(/until 13:00\s+Stop export You\s+Return to plan/);
        await expect(summary(page)).toHaveText("Now: Stop export, you · Next: Normal at 13:00");
    });

    test("execution off says no hardware changes, and the run can still be released", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "13:00", { inverter: user("stop_export") }]], { executionEnabled: false }) });
        await openControl(page);
        await expect(control(page).locator("[data-execution-off]")).toContainText("no hardware change");
        await expect(manualNow(page).locator("[data-return]")).toBeEnabled();
    });

    test("a failed roster read is unavailable, never read as no controllable, and cannot add a run", async ({ page }) => {
        await mount(page, { rosterFails: true });
        await openControl(page);
        await expect(control(page).locator("[data-roster-failed]")).toHaveText("Control state unavailable");
        await expect(control(page).locator("[data-not-on-roster]")).toHaveCount(0);
        await expect(control(page).locator("[data-add]")).toBeDisabled();
    });

    for (const c of [
        { title: "a run ending tomorrow ends at its time", schedule: plan([["12:00", "2026-10-22T01:00:00Z", { inverter: user("stop_export") }]]), until: "until 01:00" },
        {
            title: "a run carries differing user actions and stops at the first automation slot",
            schedule: plan([
                ["12:00", "12:30", { inverter: user("normal") }],
                ["12:30", "13:00", { inverter: user("charge_to_target_soc", { targetSoc: 80 }) }],
                ["13:15", "14:00", { inverter: user("stop_export") }],
            ]),
            until: "until 13:00",
        },
        { title: "a run stops at a gap in the schedule", schedule: plan([["12:00", "14:00", { inverter: user("stop_export") }]], { skip: ["12:30"] }), until: "until 12:30" },
    ]) {
        test(c.title, async ({ page }) => {
            await mount(page, { schedule: c.schedule });
            await openControl(page);
            await expect(manualNow(page).locator(".when")).toHaveText(c.until);
        });
    }

    test("the run in progress moves on at the slot boundary", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "12:15", { inverter: user("stop_export") }]]) });
        await openControl(page);
        await expect(manualNow(page)).toHaveCount(1);
        await tickAt(page, `${DAY}T12:15:30Z`);
        await expect(manualNow(page)).toHaveCount(0);
    });

    test("a future run of yours makes the summary name it, not nothing planned", async ({ page }) => {
        await mount(page, { schedule: plan([["2026-10-21T22:00:00Z", "2026-10-22T06:00:00Z", { inverter: user("stop_export") }]]) });
        await openControl(page);
        await expect(summary(page)).toHaveText("Next: Stop export at 22:00");
        await expect(manualNow(page)).toHaveCount(0);
    });

    test("× removes a future run of yours and only it, keeping other lanes", async ({ page }) => {
        await mount(page, { schedule: plan([
            ["12:00", "12:30", { inverter: user("stop_export") }],
            ["14:00", "14:30", { inverter: user("stop_charging"), boiler: { on: true, setBy: "user" } }],
            ["15:00", "15:30", { inverter: auto("stop_export") }],
        ]) });
        await openControl(page);
        const rows = control(page).locator("[data-change-row]");
        // Only your runs have the remove button; the automation's has its author.
        await expect(control(page).locator("[data-remove]")).toHaveCount(1);
        await expect(rows.filter({ hasText: "14:00" })).toHaveText(/14:00\s+Stop charging You\s+×/);
        await expect(rows.filter({ hasText: "15:00" })).toHaveText(/Helman's schedule/);
        await rows.filter({ hasText: "14:00" }).locator("[data-remove]").click();
        await expect.poll(() => setScheduleSlots(page)).toEqual([[
            { id: `${DAY}T14:00:00+00:00`, controllables: { boiler: { on: true } } },
            { id: `${DAY}T14:15:00+00:00`, controllables: { boiler: { on: true } } },
        ]]);
        expect(await page.evaluate(() => window.__toasts)).toEqual(["Removed from the plan."]);
    });

    test("a refused removal says why", async ({ page }) => {
        await mount(page, { schedule: plan([["14:00", "14:30", { inverter: user("stop_charging") }]]) });
        await openControl(page);
        await page.evaluate(() => { window.__setScheduleFails = true; });
        await control(page).locator("[data-remove]").click();
        await expect(control(page).locator("[data-error]")).toContainText("Could not remove the run:");
    });

    test("the battery shows the inverter's lane, its strip titled and explained as the inverter's", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "13:00", { inverter: user("stop_export") }]]) });
        await openControl(page, "battery");
        await expect(control(page).locator("[data-strip-title]")).toHaveText(/^Inverter modes · today → tomorrow noon/);
        expect(await control(page).locator("[data-strip-title] helman-help-tip").evaluate((tip: any) => tip.explanation))
            .toContain("editing them changes the inverter");
        // One strip, not the inverter's own two rows.
        await expect(control(page).locator("helman-mode-strip [data-row]")).toHaveCount(0);
    });
});

test.describe("the plan", () => {
    test("lists today's and tomorrow's changes with who set them, a candidate by its range", async ({ page }) => {
        await mount(page, { schedule: plan([
            ["12:00", "13:00", { inverter: user("stop_export") }],
            ["15:00", "16:00", { inverter: auto("charge_to_target_soc", { targetSoc: 80 }) }],
            ["2026-10-22T01:00:00Z", "2026-10-22T02:00:00Z", { inverter: auto("discharge_to_target_soc", { targetSoc: 30, conditionMet: false }) }],
        ]) });
        await openControl(page, "battery");
        expect(await control(page).locator("[data-change-row]").allInnerTexts()).toEqual([
            "13:00 Normal\ndefault",
            "15:00 Charge to 80 %\nHelman's schedule",
            "16:00 Normal\ndefault",
            "01:00–02:00 Discharge to 30 %\ncandidate",
            "02:00 Normal\ndefault",
        ]);
        const planned = control(page).locator("helman-mode-strip [data-segment][data-planned=true]");
        expect(await planned.evaluateAll((segments) => segments.map((s) => s.getAttribute("data-tone"))))
            .toEqual(["stop", "normal", "charge", "normal", "neutral", "normal"]);
        await expect(planned.nth(4)).toHaveAttribute("data-candidate", "true");
    });

    test("a change of author while the lane rests is no change unless the rest is yours; a change of author while it acts is", async ({ page }) => {
        await mount(page, { schedule: plan([
            ["13:00", "14:00", { inverter: auto("stop_export") }],
            ["14:00", "15:00", { inverter: user("stop_export") }],
            ["15:00", "16:00", { inverter: user("normal") }],
        ]) });
        await openControl(page, "battery");
        expect(await control(page).locator("[data-change-row]").allInnerTexts()).toEqual([
            "13:00 Stop export\nHelman's schedule",
            "14:00 Stop export You\n×",
            "15:00 Normal You\n×",
            // Your resting block ends: the plan's own rest is a row again.
            "16:00 Normal\ndefault",
        ]);
    });

    test("names the optimizer that placed a change; a change of optimizer is a change of author", async ({ page }) => {
        await mount(page, { schedule: plan([
            ["13:00", "14:00", { inverter: auto("stop_export", { optimizer: "export_price" }) }],
            ["14:00", "15:00", { inverter: auto("stop_export", { optimizer: "charge_hold" }) }],
            ["15:00", "16:00", { inverter: auto("stop_charging") }],
            ["16:00", "17:00", { inverter: auto("stop_discharging", { optimizer: "retired_kind" }) }],
        ]) });
        await openControl(page, "battery");
        expect(await control(page).locator("[data-change-row]").allInnerTexts()).toEqual([
            "13:00 Stop export\nExport price",
            "14:00 Stop export\nCharge hold",
            // Not recorded, or a kind without a name: Helman's schedule.
            "15:00 Stop charging\nHelman's schedule",
            "16:00 Stop discharging\nHelman's schedule",
            "17:00 Normal\ndefault",
        ]);
    });

    test("names each mode once in the legend, by the inverter's short mode names; modes that share a tone share an entry", async ({ page }) => {
        await mount(page, { schedule: plan([
            ["13:00", "14:00", { inverter: auto("stop_export") }],
            ["14:00", "15:00", { inverter: auto("stop_discharging") }],
            ["15:00", "16:00", { inverter: auto("charge_to_target_soc", { targetSoc: 80 }) }],
            ["16:00", "17:00", { inverter: auto("charge_to_target_soc", { targetSoc: 90 }) }],
        ]) });
        await openControl(page, "battery");
        expect(await control(page).locator("helman-mode-strip [data-legend-entry]").allInnerTexts())
            .toEqual(["Normal", "No export / No discharging", "Charging"]);
    });

    test("says when nothing changes today or tomorrow", async ({ page }) => {
        await mount(page);
        await openControl(page);
        await expect(control(page).locator("[data-no-changes]")).toHaveText("No changes planned today or tomorrow");
    });
});

test.describe("the Schedule section", () => {
    test("opens collapsed and expands with a button", async ({ page }) => {
        await mount(page);
        await page.locator(".inverter-cell").click();
        await expect(page.locator("node-detail-inverter-content")).toBeVisible();
        await expect(scheduleButton(page)).toHaveAttribute("aria-expanded", "false");
        await scheduleButton(page).click();
        await expect(scheduleButton(page)).toHaveAttribute("aria-expanded", "true");
        await expect(control(page)).toBeVisible();
    });

    test("Back closes the override's editor first, then the node detail", async ({ page }) => {
        await mount(page);
        await openControl(page);
        await page.locator("node-detail-dialog").evaluate((detail: any) => {
            window.__detailClosed = false;
            detail.shadowRoot.querySelector("[data-dialog='close']").addEventListener("click", () => { window.__detailClosed = true; });
        });
        await openOverride(page);
        await expect.poll(() => page.evaluate(() => window.history.state?.__helmanEntityScheduleDialogId)).toBeTruthy();
        await page.evaluate(() => window.history.back());
        await expect.poll(() => dayEditor(page).then((state) => state.open)).toBe(false);
        expect(await page.evaluate(() => window.__detailClosed)).toBe(false);
        await expect(control(page)).toBeVisible();
        await page.evaluate(() => window.history.back());
        await expect.poll(() => page.evaluate(() => window.__detailClosed)).toBe(true);
    });
});

test.describe("+ Schedule…", () => {
    for (const card of ["helman-simple-card", "helman-card"]) {
        test(`opens ${card}'s day editor on this lane alone, titled by the device, and closing it returns to the detail`, async ({ page }) => {
            await mount(page, {}, card);
            await openControl(page);
            await openOverride(page);
            await expect.poll(() => dayEditor(page, card)).toEqual({ open: true, selected: "inverter", single: true });
            await expect.poll(() => editor(page).locator("ha-dialog").evaluate((dialog: any) => dialog.heading)).toBe("Schedule · Inverter");
            const band = editor(page).locator("scheduling-entity-day-band");
            // One lane, already selected at the taller height, with no label of its own.
            await expect(band.locator(".lane")).toHaveCount(1);
            await expect(band.locator('.lane.selected[data-lane="inverter"]')).toHaveCount(1);
            await expect(band.locator(".track-label")).toHaveCount(0);
            expect(await band.locator(".lane.selected .track").evaluate((track) => track.getBoundingClientRect().height)).toBe(44);
            // The device is named by the title, not again in the panel.
            await expect(editor(page).locator(".edit-panel .lane-name")).toHaveCount(0);
            await closeDayEditor(page, card);
            await expect.poll(() => dayEditor(page, card).then((state) => state.open)).toBe(false);
            await expect(control(page)).toBeVisible();
            await expect(scheduleButton(page)).toHaveAttribute("aria-expanded", "true");
        });
    }

    test("Add writes the hour as user slots, keeping another lane's user action and no automation's", async ({ page }) => {
        await mount(page, { schedule: plan([
            ["12:00", "12:30", { boiler: { on: true, setBy: "user" } }],
            ["12:00", "14:00", { heater: { on: true, setBy: "automation" } }],
        ]) });
        await openControl(page);
        await openOverride(page);
        await overrideHour(page, "stop_export");
        await expect(page.getByRole("radio", { name: "Stop export" })).toBeChecked();
        await save(page);
        await expect.poll(() => dayEditor(page).then((state) => state.open)).toBe(false);
        expect(await setScheduleSlots(page)).toEqual([[
            { id: `${DAY}T12:00:00+00:00`, controllables: { boiler: { on: true }, inverter: { kind: "stop_export" } } },
            { id: `${DAY}T12:15:00+00:00`, controllables: { boiler: { on: true }, inverter: { kind: "stop_export" } } },
            { id: `${DAY}T12:30:00+00:00`, controllables: { inverter: { kind: "stop_export" } } },
            { id: `${DAY}T12:45:00+00:00`, controllables: { inverter: { kind: "stop_export" } } },
        ]]);
        await expect(control(page)).toBeVisible();
    });

    test("saving keeps another lane's change that arrived while the editor was open", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "12:30", { boiler: { on: true, setBy: "user" } }]]) });
        await openControl(page);
        await openOverride(page);
        // Another client turns the boiler off at 12:15 and on at 12:30 while this editor is open.
        await page.evaluate((schedule) => {
            window.__schedule = schedule;
            window.__fireDataChanged("schedule");
        }, plan([
            ["12:00", "12:15", { boiler: { on: true, setBy: "user" } }],
            ["12:30", "12:45", { boiler: { on: true, setBy: "user" } }],
        ]));
        await flushDataChanged(page);
        await expect(editor(page).locator("ha-dialog")).toBeVisible();
        await expect.poll(() => editor(page).evaluate((el: any, id) => el.slots.some(
            (slot: any) => slot.id === id && slot.assignments.boiler?.setBy === "user",
        ), `${DAY}T12:30:00+00:00`)).toBe(true);
        await overrideHour(page, "stop_export");
        await save(page);
        await expect.poll(() => setScheduleSlots(page).then((writes) => writes.length)).toBe(1);
        expect(await setScheduleSlots(page)).toEqual([[
            { id: `${DAY}T12:00:00+00:00`, controllables: { boiler: { on: true }, inverter: { kind: "stop_export" } } },
            { id: `${DAY}T12:15:00+00:00`, controllables: { inverter: { kind: "stop_export" } } },
            { id: `${DAY}T12:30:00+00:00`, controllables: { boiler: { on: true }, inverter: { kind: "stop_export" } } },
            { id: `${DAY}T12:45:00+00:00`, controllables: { inverter: { kind: "stop_export" } } },
        ]]);
    });

    test("holding the automation's own action still takes the slots over", async ({ page }) => {
        await mount(page);
        await openControl(page);
        await openOverride(page);
        // The automation's own "normal", picked over the lane's default.
        await overrideHour(page, "normal");
        await expect(page.getByRole("radio", { name: "Normal" })).toBeChecked();
        await save(page);
        await expect.poll(() => setScheduleSlots(page).then((writes) => writes.length)).toBe(1);
        const [slots] = await setScheduleSlots(page);
        expect(slots).toHaveLength(4);
        expect(slots.every((slot) => JSON.stringify(slot.controllables) === JSON.stringify({ inverter: { kind: "normal" } }))).toBe(true);
    });

    test("with execution off the editor says the hardware does not change, and still saves", async ({ page }) => {
        await mount(page, { schedule: plan([], { executionEnabled: false }) });
        await openControl(page);
        await openOverride(page);
        await expect(editor(page).locator("[data-execution-off]")).toContainText("does not change the hardware");
        await overrideHour(page);
        await save(page);
        await expect.poll(() => setScheduleSlots(page).then((writes) => writes.length)).toBe(1);
    });

    test("with execution on there is no such notice", async ({ page }) => {
        await mount(page);
        await openControl(page);
        await openOverride(page);
        await expect(editor(page).locator("[data-execution-off]")).toHaveCount(0);
        await expect(editor(page).locator("[data-other-lanes-unsaved]")).toHaveCount(0);
    });

    test("the editor stays open while a save is on its way, so a refused write is still shown", async ({ page }) => {
        await mount(page);
        await openControl(page);
        await openOverride(page);
        await page.evaluate(() => {
            window.__setScheduleFails = true;
            window.__scheduleWrite = new Promise((resolve) => { window.__releaseNodeSave = resolve; });
        });
        await overrideHour(page, "stop_export");
        await save(page);
        await expect.poll(() => requests(page, "helman/set_schedule").then((list) => list.length)).toBe(1);
        await expect(editor(page).locator("[data-add-block]")).toBeDisabled();
        // Escape or the scrim, as the real dialog asks: a cancellable hide, then closed unless refused.
        await editor(page).locator("ha-dialog").evaluate((dialog: any) => {
            if (dialog.dispatchEvent(new CustomEvent("wa-hide", { cancelable: true, bubbles: true, composed: true }))) dialog.close();
        });
        await editor(page).locator("ha-button[slot=secondaryAction]").click();
        await page.evaluate(() => window.history.back());
        await expect.poll(() => page.evaluate(() => window.history.state?.__helmanEntityScheduleDialogId)).toBeTruthy();
        expect((await dayEditor(page)).open).toBe(true);
        await page.evaluate(() => window.__releaseNodeSave!());
        await expect(editor(page).locator(".save-error")).toContainText("write refused");
        await expect.poll(() => dayEditor(page)).toEqual({ open: true, selected: "inverter", single: true });
    });

    test("Add holds what the lane is doing now, and saving claims it from the automation", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "14:00", { inverter: auto("stop_charging") }]]) });
        await openControl(page);
        await openOverride(page);
        await overrideHour(page);
        await expect(page.getByRole("radio", { name: "Stop charging" })).toBeChecked();
        await save(page);
        await expect.poll(() => setScheduleSlots(page).then((writes) => writes.length)).toBe(1);
        const [slots] = await setScheduleSlots(page);
        expect(slots).toHaveLength(4);
        expect(slots.every((slot) => JSON.stringify(slot.controllables) === JSON.stringify({ inverter: { kind: "stop_charging" } }))).toBe(true);
    });

    test("pressed while a reconnect reads the schedule again, it opens once the schedule arrives", async ({ page }) => {
        await mount(page);
        await openControl(page);
        const scheduleReads = () => requests(page, "helman/get_schedule").then((list) => list.length);
        const before = await scheduleReads();
        // A reconnect: a new connection, whose schedule read is held.
        await page.evaluate(() => {
            const previous = window.__NodeDetailHass;
            const held: Array<() => void> = [];
            window.__releaseSchedule = () => held.splice(0).forEach((release) => release());
            const callWS = (request: { type: string }) => {
                if (request.type !== "helman/get_schedule") return previous.callWS(request);
                window.__NodeDetailRequests.push({ ...request });
                return new Promise((resolve) => { held.push(() => resolve(window.__schedule)); });
            };
            window.__NodeDetailHass = { ...previous, callWS, connection: { ...previous.connection, sendMessagePromise: callWS } };
            (document.querySelector("helman-simple-card") as HTMLElement & { hass: unknown }).hass = window.__NodeDetailHass;
        });
        await expect.poll(scheduleReads).toBeGreaterThan(before);
        await control(page).locator("[data-add]").click();
        expect((await dayEditor(page)).open).toBe(false);
        expect(await page.evaluate(() => window.__toasts)).toEqual([]);
        await page.evaluate(() => window.__releaseSchedule!());
        await expect.poll(() => dayEditor(page)).toEqual({ open: true, selected: "inverter", single: true });
        expect(await page.evaluate(() => window.__toasts)).toEqual([]);
    });

    test("pressed before its lane is listed, it opens on that lane alone once it is, never on every lane", async ({ page }) => {
        await mount(page);
        await openControl(page);
        // A config change makes the host forget its roster and read it again; that read is held.
        const rosterReads = () => requests(page, "helman/get_appliances").then((list) => list.length);
        const before = await rosterReads();
        await page.evaluate(() => {
            window.__holdRoster = true;
            window.__fireDataChanged("config");
        });
        await flushDataChanged(page);
        await expect.poll(rosterReads).toBeGreaterThan(before);
        await control(page).locator("[data-add]").click();
        expect((await dayEditor(page)).open).toBe(false);
        await page.evaluate(() => window.__releaseRoster!());
        await expect.poll(() => dayEditor(page)).toEqual({ open: true, selected: "inverter", single: true });
    });

    test("spans midnight and the repeated hour as daylight saving ends, as two distinct ends", async ({ page }) => {
        // 23:30 in Prague on the night the clocks go back: 02:00–03:00 happens twice.
        await mount(page, { now: "2026-10-24T21:30:00Z", timeZone: "Europe/Prague", schedule: plan([], { start: "2026-10-24T21:30:00Z", hours: 6 }) });
        await openControl(page);
        await openOverride(page);
        await overrideHour(page, "stop_export");
        expect(await readPickedRange(editor(page))).toBe(`${Date.parse("2026-10-24T21:30:00Z")}|${Date.parse("2026-10-24T22:30:00Z")}`);
        await openTimeEnd(editor(page), "to");
        // Both 02:00s are hours of their own, and each names its UTC offset.
        const repeated = editor(page).locator(".edit-panel [data-hour]", { hasText: "02" });
        await expect(repeated).toHaveCount(2);
        await expect(repeated.nth(0)).toHaveAccessibleName(/02:00.*UTC\+02:00/);
        await expect(repeated.nth(1)).toHaveAccessibleName(/02:00.*UTC\+01:00/);
        // Set the second 02:00, then reopen Until for :15. That makes 15 slots across midnight and both 02:00 hours.
        await pickTime(editor(page), "to", Date.parse("2026-10-25T01:15:00Z"));
        await expect(timeEnd(editor(page), "to")).toContainText("02:15 (UTC+01:00)");
        await save(page);
        await expect.poll(() => setScheduleSlots(page).then((writes) => writes.length)).toBe(1);
        const [slots] = await setScheduleSlots(page);
        expect(slots.map((slot) => slot.id)).toEqual(Array.from({ length: 15 }, (_, i) =>
            new Date(Date.parse("2026-10-24T21:30:00Z") + i * 900_000).toISOString().replace(".000Z", "+00:00")));
        expect(slots.every((slot) => JSON.stringify(slot.controllables) === JSON.stringify({ inverter: { kind: "stop_export" } }))).toBe(true);
    });

    test("a time before a gap in the schedule ends a block but starts none", async ({ page }) => {
        // No slots from 14:00 to 15:00: the 13:45 one ends at 14:00, and none starts there.
        await mount(page, { schedule: plan([], { skip: ["14:00", "14:15", "14:30", "14:45"] }) });
        await openControl(page);
        await openOverride(page);
        await overrideHour(page);
        const gap = hourTile(editor(page), Date.parse(`${DAY}T14:00:00Z`));
        await openTimeEnd(editor(page), "from");
        await expect(gap).toBeDisabled();
        await openTimeEnd(editor(page), "to");
        await expect(gap).toBeEnabled();
    });

    test("a start that has passed still shows but cannot be chosen again", async ({ page }) => {
        await mount(page);
        await openControl(page);
        await openOverride(page);
        await overrideHour(page);
        const started = timeEnd(editor(page), "from").locator(".end-time");
        const before = await started.textContent();
        await tickAt(page, `${DAY}T12:20:00Z`);
        const passedMinute = minuteButton(editor(page), 0);
        await expect(passedMinute).toBeDisabled();
        await expect(passedMinute).toHaveAttribute("aria-pressed", "true");
        expect(await started.textContent()).toBe(before);
        // The hour now gives the slot in progress.
        await hourTile(editor(page), Date.parse(`${DAY}T12:00:00Z`)).click();
        expect(await readPickedRange(editor(page))).toBe(`${Date.parse(`${DAY}T12:15:00Z`)}|${Date.parse(`${DAY}T13:00:00Z`)}`);
    });

    test("with nothing ahead in the schedule it says so instead of opening", async ({ page }) => {
        await mount(page);
        await openControl(page);
        // The clock past the schedule's last slot.
        await tickAt(page, "2026-10-22T13:00:00Z");
        await control(page).locator("[data-add]").click();
        await expect.poll(() => page.evaluate(() => window.__toasts)).toEqual(["The schedule has no slot in progress to start from."]);
        expect((await dayEditor(page)).open).toBe(false);
    });
});

test("Return to plan in the Schedule section clears only the run in progress and keeps a later override and other lanes", async ({ page }) => {
    await mount(page, { schedule: plan([
        ["12:00", "12:15", { inverter: user("stop_export"), boiler: { on: true, setBy: "user" } }],
        ["12:15", "12:30", { inverter: user("normal") }],
        ["13:00", "13:30", { inverter: user("stop_charging") }],
    ]) });
    await openControl(page);
    // The schedule the write returns: the run in progress released.
    await page.evaluate((schedule) => { window.__schedule = schedule; }, plan([
        ["12:00", "12:15", { boiler: { on: true, setBy: "user" } }],
        ["13:00", "13:30", { inverter: user("stop_charging") }],
    ]));
    await manualNow(page).locator("[data-return]").click();
    await expect.poll(() => setScheduleSlots(page)).toEqual([[
        { id: `${DAY}T12:00:00+00:00`, controllables: { boiler: { on: true } } },
        { id: `${DAY}T12:15:00+00:00`, controllables: {} },
    ]]);
    expect(await page.evaluate(() => window.__toasts)).toEqual(["Returned to the plan."]);
    await expect(manualNow(page)).toHaveCount(0);
});

test.describe("the automation rows", () => {
    const toggle = (page: Page, id: string) => control(page).locator(`[data-optimizer="${id}"] ha-switch`);
    const flip = (page: Page, id: string, checked: boolean) => toggle(page, id).evaluate((element: any, checked) => {
        element.checked = checked;
        element.dispatchEvent(new Event("change"));
    }, checked);

    test("an admin's switch saves only its optimizer's flag with the revision read, disabled while writing", async ({ page }) => {
        await mount(page, { admin: true, holdSave: true });
        await openControl(page);
        await expect(control(page).locator("[data-optimizer]")).toHaveCount(2);
        // Each automation by its localised name alone, never its raw id.
        await expect(control(page).locator('[data-optimizer="export_price"] [data-edit]')).toHaveText("Export price");
        await expect(toggle(page, "export_price")).toHaveJSProperty("checked", true);
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", false);
        await flip(page, "export_price", false);
        await expect.poll(() => requests(page, "helman/save_config").then((list) => list.length)).toBe(1);
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", true);
        await expect(toggle(page, "charge_hold")).toHaveJSProperty("disabled", true);
        const [saved] = await requests(page, "helman/save_config");
        expect(saved.config).toEqual({ automation: { enabled: true, appliance_optimizers: [], system_optimizers: [
            { id: "export_price", kind: "export_price", enabled: false },
            { id: "charge_hold", kind: "charge_hold", enabled: true },
        ] } });
        expect(saved.expected_revision).toBe(await page.evaluate(() => window.__configRevision({
            automation: { enabled: true, system_optimizers: [{ id: "export_price", kind: "export_price", enabled: true }, { id: "charge_hold", kind: "charge_hold", enabled: true }], appliance_optimizers: [] },
        })));
        await page.evaluate(() => window.__releaseNodeSave!());
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", false);
        await expect(toggle(page, "export_price")).toHaveJSProperty("checked", false);
        expect(await page.evaluate(() => window.__toasts)).toEqual(["Config saved. Helman reload started."]);
    });

    test("a conflict shows the newer document and saves nothing more", async ({ page }) => {
        const newer = { automation: { enabled: true, appliance_optimizers: [], system_optimizers: [
            { id: "export_price", kind: "export_price", enabled: true },
            { id: "charge_hold", kind: "charge_hold", enabled: false },
        ] } };
        await mount(page, { admin: true, conflict: newer });
        await openControl(page);
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", false);
        await flip(page, "export_price", false);
        await expect.poll(() => page.evaluate(() => window.__toasts)).toEqual(["The stored config changed elsewhere — reload to see it"]);
        await expect(toggle(page, "export_price")).toHaveJSProperty("checked", true);
        await expect(toggle(page, "charge_hold")).toHaveJSProperty("checked", false);
        expect(await requests(page, "helman/save_config")).toHaveLength(1);
    });

    test("a save whose reload failed says so, not that it saved", async ({ page }) => {
        await mount(page, { admin: true, reloadFails: true });
        await openControl(page);
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", false);
        await flip(page, "export_price", false);
        await expect.poll(() => page.evaluate(() => window.__toasts)).toEqual(["reload exploded"]);
    });

    test("a failed config read is shown and the next data change reads again", async ({ page }) => {
        await mount(page, { admin: true, configFails: true });
        await openControl(page);
        await expect(control(page).locator("[data-config-error]")).toContainText("config down");
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", true);
        await page.evaluate(() => { window.__configFails = false; window.__fireDataChanged("config"); });
        await flushDataChanged(page);
        await expect(control(page).locator("[data-config-error]")).toHaveCount(0);
        await expect(toggle(page, "export_price")).toHaveJSProperty("disabled", false);
    });

    test("a non-admin gets the schedule controls without reading the config", async ({ page }) => {
        await mount(page, { admin: false });
        await openControl(page);
        await expect(control(page).locator("[data-automations]")).toHaveCount(0);
        await openOverride(page);
        await overrideHour(page);
        await save(page);
        await expect.poll(() => requests(page, "helman/set_schedule").then((list) => list.length)).toBe(1);
        expect(await requests(page, "helman/get_config")).toHaveLength(0);
    });
});

test.describe("Schedule lane icons in power card editor", () => {
    const APPLIANCES = [
        {
            id: "inverter", name: "Inverter", kind: "inverter", primaryEntityId: "select.helman_inverter_mode",
            supportsAuthoring: true, normalState: "normal",
        },
        {
            id: "boiler", name: "Boiler", kind: "generic", primaryEntityId: "switch.boiler",
            supportsAuthoring: true, normalState: "off",
            metadata: { icon: "mdi:water-boiler", scheduleCapabilities: { onOffToggle: true } },
            controls: { switch: { entityId: "switch.boiler" } },
        },
        {
            id: "unmatched", name: "Unmatched", kind: "generic", primaryEntityId: "switch.unmatched",
            supportsAuthoring: true, normalState: "off",
            metadata: { icon: "mdi:help", scheduleCapabilities: { onOffToggle: true } },
            controls: { switch: { entityId: "switch.unmatched" } },
        },
    ];

    const TREE_WITH_BOILER = treePayload({
        sources: [
            treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" }),
            treeNode({ id: "battery", displayName: "Battery", powerSensorId: "sensor.battery", isSource: true, sourceType: "battery" }),
        ],
        consumers: [
            treeNode({
                id: "house", displayName: "House", powerSensorId: "sensor.house",
                children: [
                    treeNode({
                        id: "boiler", displayName: "Boiler", powerSensorId: "sensor.boiler",
                        switchEntityId: "switch.boiler", controllableIds: ["boiler"],
                        energyEntityId: "sensor.boiler_energy",
                    }),
                ],
            }),
        ],
        uiConfig: uiConfig(),
    });

    const openDayEditor = async (page: Page, card: string) => {
        await mount(page, {
            appliances: APPLIANCES,
            tree: TREE_WITH_BOILER,
            states: {
                "switch.boiler": { state: "off", attributes: { friendly_name: "Boiler" } },
                "switch.unmatched": { state: "off", attributes: { friendly_name: "Unmatched" } },
            },
        }, card);
        await expect.poll(() => page.locator(card).evaluate((el) =>
            (el.shadowRoot?.querySelector("scheduling-day-editor-host") as DayEditorHost).lanes?.length ?? 0,
        )).toBe(3);
        // As the card's schedule entry opens it: every lane, on the inverter's.
        await page.locator(card).evaluate((el) => (el.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost).openFor("inverter"));
        await expect.poll(() => dayEditor(page, card)).toEqual({ open: true, selected: "inverter", single: false });
    };

    /** The inverter lane's unsaved draft in the card's day editor. */
    const inverterDraft = (page: Page, card: string) => page.evaluate((card) => {
        const host = document.querySelector(card)!.shadowRoot!.querySelector("scheduling-day-editor-host")!;
        const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as SchedulingEntityDayEditor | null;
        return editor?.snapshotDraftState().drafts.inverter;
    }, card);

    const clickLaneIcon = async (page: Page, card: string, laneKey: string) => {
        await page.evaluate(({ card, laneKey }) => {
            const host = document.querySelector(card)!.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost;
            const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = editor.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            const tracks = [...band.shadowRoot!.querySelectorAll(".track-label")];
            const laneTrack = tracks.find((track: any) => track.textContent.includes(laneKey === "boiler" ? "Boiler" : laneKey === "inverter" ? "Inverter" : "Unmatched"));
            if (!laneTrack) throw new Error(`track for ${laneKey} not found`);
            const badge = laneTrack.querySelector("state-badge, ha-icon");
            if (!badge) throw new Error(`badge for ${laneKey} not found`);
            badge.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
        }, { card, laneKey });
    };

    for (const card of ["helman-simple-card", "helman-card"]) {
        test(`lane whose controllable a house device drives opens that device's dialog from ${card}`, async ({ page }) => {
            await page.evaluate(() => window.history.replaceState({ dashboard: "energy" }, ""));
            await openDayEditor(page, card);
            await clickLaneIcon(page, card, "boiler");
            const detail = page.locator("node-detail-dialog");
            await expect(detail.locator('[slot="headerTitle"]')).toHaveText("Boiler");
            expect(await page.evaluate(() => window.__moreInfo)).toEqual([]);
            expect(await page.locator(card).evaluate((el) =>
                [...el.shadowRoot!.querySelectorAll("scheduling-day-editor-host, node-detail-dialog")].map((e) => e.localName),
            )).toEqual(["scheduling-day-editor-host", "node-detail-dialog"]);
            await detail.locator("ha-dialog").evaluate((dialog: any) => dialog.close());
            await expect(detail).toHaveCount(0);
            await expect.poll(() => dayEditor(page, card)).toEqual({ open: true, selected: "inverter", single: false });
            await page.evaluate(({ card }) => {
                const host = document.querySelector(card)!.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost;
                const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
                editor.shadowRoot!.querySelector<HTMLElement & { close(): void }>("ha-dialog")!.close();
            }, { card });
            await expect.poll(() => page.evaluate(() => window.history.state)).toEqual({ dashboard: "energy" });
        });

        test(`+ Schedule… from device detail opened over day editor brings editor forward on that device alone, keeping the drafts, from ${card}`, async ({ page }) => {
            await page.evaluate(() => window.history.replaceState({ dashboard: "energy" }, ""));
            await openDayEditor(page, card);
            // An unsaved override on the inverter's lane.
            await overrideHour(page, "stop_export");
            const drafted = await inverterDraft(page, card);
            expect(Object.keys(drafted ?? {})).not.toHaveLength(0);
            await clickLaneIcon(page, card, "boiler");
            const detail = page.locator("node-detail-dialog");
            await expect(detail.locator('[slot="headerTitle"]')).toHaveText("Boiler");
            await scheduleButton(page).click();
            await control(page).locator("[data-add]").click();
            await expect.poll(() => dayEditor(page, card)).toEqual({ open: true, selected: "boiler", single: true });
            await expect.poll(() => inverterDraft(page, card)).toEqual(drafted);
            // The inverter's lane is not on screen, so the editor says Save writes it too.
            await expect(editor(page).locator("[data-other-lanes-unsaved]")).toHaveText("Unsaved changes on 1 other devices will also be saved.");
            await page.evaluate(({ card }) => {
                const host = document.querySelector(card)!.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost;
                const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
                editor.shadowRoot!.querySelector<HTMLElement & { close(): void }>("ha-dialog")!.close();
            }, { card });
            await expect.poll(() => dayEditor(page, card).then((editor) => editor.open)).toBe(false);
            await detail.locator("ha-dialog").evaluate((dialog: any) => dialog.close());
            await expect(detail).toHaveCount(0);
            await expect.poll(() => page.evaluate(() => window.history.state)).toEqual({ dashboard: "energy" });
        });

        test(`inverter lane opens the inverter detail dialog from ${card}`, async ({ page }) => {
            await openDayEditor(page, card);
            await clickLaneIcon(page, card, "inverter");
            const detail = page.locator("node-detail-dialog");
            await expect(detail.locator('[slot="headerTitle"]')).toHaveText("Inverter");
            expect(await page.evaluate(() => window.__moreInfo)).toEqual([]);
            expect(await page.locator(card).evaluate((el) =>
                [...el.shadowRoot!.querySelectorAll("scheduling-day-editor-host, node-detail-dialog")].map((e) => e.localName),
            )).toEqual(["scheduling-day-editor-host", "node-detail-dialog"]);
            await detail.locator("ha-dialog").evaluate((dialog: any) => dialog.close());
            await expect(detail).toHaveCount(0);
            await expect.poll(() => dayEditor(page, card)).toEqual({ open: true, selected: "inverter", single: false });
        });

        test(`unmatched lane falls back to more-info from ${card}`, async ({ page }) => {
            await openDayEditor(page, card);
            await clickLaneIcon(page, card, "unmatched");
            expect(await page.evaluate(() => window.__moreInfo)).toEqual(["switch.unmatched"]);
        });
    }
});

test.describe("on both cards and a phone", () => {
    test("the full card opens the same Schedule tab", async ({ page }) => {
        await mount(page, { schedule: plan([["12:00", "13:00", { inverter: user("stop_export") }]]) }, "helman-card");
        await openControl(page);
        await expect(manualNow(page).locator(".when")).toHaveText("until 13:00");
    });

    test("fits 360 px without sideways scrolling", async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 800 });
        await mount(page, { admin: true });
        await openControl(page);
        // Every box inside stays within the screen and none scrolls sideways.
        const fits = (selector: string) => page.locator(selector).evaluate((root) => [root, ...root.shadowRoot!.querySelectorAll("*")]
            .every((element) => element.getBoundingClientRect().right <= 360
                && (element.clientWidth === 0 || element.scrollWidth <= element.clientWidth + 1)));
        expect(await fits("helman-node-control")).toBe(true);
    });
});
