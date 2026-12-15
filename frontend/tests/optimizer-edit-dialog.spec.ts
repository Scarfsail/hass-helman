import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { installFixedClock } from "./support/fixed-clock";
import { explanationRows } from "./support/payload-builders";

/**
 * Editing the deciding optimizer from the slot it decided.
 *
 * The point of the feature is that the reader never leaves the explanation to
 * change the rule it explains, and that what they get when they do is the
 * *config editor's* card rather than a second one that looks similar. So these
 * tests pin three things:
 *
 * - **Who is offered it.** `helman/save_config` is admin-gated on the backend,
 *   so a non-admin must not see a button whose save can only fail.
 * - **What the save sends.** `save_config` replaces the whole document; the
 *   dialog therefore has to send the whole document, differing from the loaded
 *   one in that optimizer's subtree and nowhere else.
 * - **What happens when the answer is no.** A rejected validation keeps the
 *   dialog open and says so, and an optimizer the config no longer has is
 *   named rather than rendered as a blank card.
 */

const DATE = "2026-07-31";
const RUN_AT = `${DATE}T20:15:00+02:00`;
const SLOT_IDS = [`${DATE}T13:00:00+02:00`, `${DATE}T13:30:00+02:00`];

/** One optimizer, one slot it rejected on price — enough to draw a diagram. */
const PAYLOAD = explanationRows({
    controllableId: "inverter",
    date: DATE,
    slotIds: SLOT_IDS,
    runAt: RUN_AT,
    optimizers: [
        {
            optimizerId: "export_price",
            slots: SLOT_IDS.map((slotId, slot) => ({
                slotId,
                verdict: slot === 0 ? "execute" : "skip",
                winningOptimizer: slot === 0 ? "export_price" : undefined,
                matchedGroupIndex: slot === 0 ? 0 : undefined,
                groups: [{
                    conditions: [{
                        key: "when_price_below",
                        scope: "slot",
                        state: slot === 0 ? "true" : "false",
                        value: 1.0,
                        actual: [0.8, 1.2][slot],
                    }],
                }],
            })),
        },
    ],
});

const SCHEMA = {
    version: 2,
    kinds: [{
        kind: "export_price",
        target: [],
        params: [],
        conditionTypes: [{
            key: "when_price_below",
            scope: "slot",
            field: { key: "when_price_below", type: "number", default: 0 },
        }],
        newDraft: { conditions: [{ when_price_below: 0 }] },
    }],
};

/** `appliance_runtime`'s target as the backend serves it: an ordered group. */
const GROUP_TARGET_FIELD = {
    key: "controllables",
    type: "object_list",
    minItems: 1,
    fields: [
        { key: "controllable_id", type: "string" },
        { key: "climate_mode", type: "string", required: false, choices: ["heat", "cool"] },
    ],
};

/** A document with more in it than the optimizer, so a clobber would show. */
const CONFIG = {
    config_version: 4,
    energy_nodes: { house: { base_load_w: 350 } },
    appliances: [],
    automation: {
        enabled: true,
        appliance_optimizers: [],
        system_optimizers: [
            {
                id: "charge_hold",
                kind: "charge_hold",
                enabled: true,
                conditions: [{ min_soc_pct: 40 }],
            },
            {
                id: "export_price",
                kind: "export_price",
                enabled: true,
                conditions: [{ when_price_below: 1.0 }],
            },
        ],
    },
};

/**
 * The dialog's own strings, in English.
 *
 * A localize that answers with the key would make every `getByText` here a test
 * of the key rather than of the label, and would hide the one string that has
 * to interpolate: `not_found` names the optimizer the config no longer has.
 */
const STRINGS: Record<string, string> = {
    "scheduling.explanation.diagram.edit_automation": "Edit automation",
    "scheduling.explanation.diagram.edit.title": "Edit automation",
    "scheduling.explanation.diagram.edit.loading": "Loading config…",
    "scheduling.explanation.diagram.edit.load_failed": "Could not load the config",
    "scheduling.explanation.diagram.edit.not_found":
        "Optimizer \u201c{id}\u201d is not in the stored config.",
    "scheduling.explanation.diagram.edit.close": "Close",
    "scheduling.explanation.diagram.edit.cancel": "Cancel",
    "scheduling.explanation.diagram.edit.discard": "Discard unsaved changes?",
    // The card's own switch, which the dialog gets by mounting the editor.
    "editor.mode.visual": "Visual",
    "editor.mode.yaml": "YAML",
    // The kind name the diagram head titles an inverter-lane optimizer by.
    "editor.values.export_price": "Export price",
};

interface MountOptions {
    isAdmin?: boolean;
    config?: unknown;
    /**
     * Successive `helman/get_config` answers, for the collision tests.
     *
     * The dialog reads once on open and once more before saving; handing those
     * two reads different documents is how "someone else wrote it in between"
     * is expressed here. The last entry repeats.
     */
    configSequence?: unknown[];
    saveResponse?: unknown;
    payload?: unknown;
    applianceName?: string | null;
    schema?: unknown;
    holdSave?: boolean;
}

async function mountPanel(page: Page, options: MountOptions = {}): Promise<void> {
    const {
        isAdmin = true,
        config = CONFIG,
        configSequence = [config],
        saveResponse = { success: true, validation: { valid: true, errors: [], warnings: [] }, reloadStarted: true },
        payload = PAYLOAD,
        applianceName = null,
        schema = SCHEMA,
        holdSave = false,
    } = options;

    // The page's timers run on the test's clock: see `fireDataChanged`.
    await installFixedClock(page, { timers: true });
    await loadBundle(page, "scheduling-explanation-panel");

    await page.evaluate(
        ({ fixture, slotId, admin, schema, configs, save, strings, appliance, holdSave }) => {
            // The card enters YAML mode only once `ha-yaml-editor` is defined,
            // and the chunk it walks for does not exist in a bare page. The
            // stub short-circuits the walk; the YAML tests drive it with the
            // `value-changed` the real editor fires.
            if (!customElements.get("ha-yaml-editor")) {
                customElements.define("ha-yaml-editor", class extends HTMLElement {});
            }
            const calls: { type: string; config?: unknown }[] = [];
            const globals = window as unknown as Record<string, unknown>;
            globals.__calls = calls;
            let releaseSave: (() => void) | undefined;
            globals.__releaseSave = () => releaseSave?.();

            // The dialog closes on a successful save and hands the "restart
            // started" line to Home Assistant's own toast on the way out.
            const notifications: string[] = [];
            globals.__notifications = notifications;
            document.addEventListener("hass-notification", (event) => {
                notifications.push((event as CustomEvent).detail?.message ?? "");
            });

            // The shared data-changed feed subscribes through `connection`;
            // holding the listener lets a test play the backend's announcement.
            const listeners: ((event: unknown) => void)[] = [];
            let eventConfig = configs[1] ?? configs[0];
            let currentConfig = eventConfig;
            globals.__fireDataChanged = (kind: string, revision?: string) => {
                for (const listener of listeners) {
                    listener({ kind, revision: kind === "config" ? revision ?? window.__configRevision(eventConfig) : undefined });
                }
            };

            let reads = 0;

            const panel = document.createElement("scheduling-explanation-panel") as unknown as HTMLElement
                & Record<string, unknown>;
            panel.localize = (key: string) => strings[key] ?? key;
            panel.hass = {
                language: "en",
                locale: { language: "en" },
                user: { is_admin: admin },
                connection: {
                    subscribeMessage: async (
                        callback: (message: unknown) => void,
                        _request: { type: string },
                    ) => {
                        listeners.push(callback);
                        return () => {
                            listeners.splice(listeners.indexOf(callback), 1);
                        };
                    },
                },
                callWS: window.__mockHass({
                    "helman/get_config": async (request: {
                        type: string;
                        config?: unknown;
                    }) => {
                        const answer = configs[Math.min(reads, configs.length - 1)];
                        reads += 1;
                        return answer;
                    },
                    "helman/get_optimizer_schema": async (request: {
                        type: string;
                        config?: unknown;
                    }) => {
                        return schema;
                    },
                    "helman/save_config": async (request: {
                        type: string;
                        config?: unknown;
                        expected_revision?: string;
                    }) => {
                        if (holdSave) await new Promise<void>((resolve) => { releaseSave = resolve; });
                        if (request.expected_revision !== window.__configRevision(currentConfig)) {
                            return { success: false, conflict: true, config: currentConfig, revision: window.__configRevision(currentConfig) };
                        }
                        eventConfig = { ...(request.config as object), config_version: 33 };
                        currentConfig = eventConfig;
                        return save;
                    }
                }, (request: {
                    type: string;
                    config?: unknown;
                }) => {
                    calls.push({ type: request.type, config: request.config });
                }).callWS,
            };
            panel.applianceName = appliance;
            panel.payload = fixture;
            panel.slotId = slotId;
            panel.locale = "cs";
            panel.timeZone = "Europe/Prague";
            document.body.appendChild(panel);
        },
        {
            fixture: payload,
            slotId: SLOT_IDS[0],
            admin: isAdmin,
            schema,
            configs: configSequence,
            save: saveResponse,
            strings: STRINGS,
            appliance: applianceName,
            holdSave,
        },
    );

    await expect(page.locator("scheduling-explanation-panel .explanation-panel")).toHaveCount(1);
}

function editButton(page: Page) {
    return page.locator("scheduling-explanation-panel .edit-automation");
}

function dialog(page: Page) {
    return page.locator("helman-optimizer-edit-dialog");
}

async function openDialog(page: Page): Promise<void> {
    await editButton(page).click();
    await expect(dialog(page)).toHaveCount(1);
}

/** Play the backend's `helman_data_changed` announcement. */
async function fireDataChanged(page: Page, kind = "config"): Promise<void> {
    await page.evaluate((k) => {
        (window as unknown as Record<string, (kind: string) => void>).__fireDataChanged(k);
    }, kind);
    // The shared feed collects a burst for 400 ms before telling listeners.
    await page.clock.runFor(600);
}

/**
 * The hide a scrim click, Escape or the header's x starts.
 *
 * `ha-dialog` wraps `wa-dialog`, whose `wa-hide` is cancellable and retargets
 * to the `ha-dialog` host on its way out -- so this is what the dialog actually
 * sees. The harness's `ha-dialog` is an undefined element with no hide of its
 * own, so the caller is told whether the hide was refused and plays the rest.
 *
 * Answers `true` when the hide went through, which in the real component is
 * what goes on to fire `closed`.
 */
async function requestHide(page: Page): Promise<boolean> {
    return page.evaluate(() => {
        const host = document
            .querySelector("scheduling-explanation-panel")!
            .shadowRoot!.querySelector("helman-optimizer-edit-dialog");
        if (!host) {
            return false;
        }
        const dialogElement = host.shadowRoot!.querySelector("ha-dialog")!;
        const hide = new CustomEvent("wa-hide", {
            bubbles: true,
            composed: true,
            cancelable: true,
            detail: {},
        });
        const allowed = dialogElement.dispatchEvent(hide);
        if (allowed) {
            dialogElement.dispatchEvent(new CustomEvent("closed", { bubbles: true, composed: true }));
        }
        return allowed;
    });
}

/** Leave a draft behind, so the dialog has something to guard. */
async function editThreshold(page: Page, value: string): Promise<void> {
    const threshold = dialog(page)
        .locator(".optimizer-card .appliance-body input[type=number]")
        .first();
    await threshold.fill(value);
    await threshold.blur();
}

/** Every websocket request the panel and the dialog made, in order. */
async function calls(page: Page): Promise<{ type: string; config?: unknown }[]> {
    return page.evaluate(() => (window as unknown as Record<string, unknown>).__calls as never);
}

test.describe("editing the deciding optimizer from the slot diagram", () => {
    test("a pending save prevents Cancel and dialog hide", async ({ page }) => {
        await mountPanel(page, { holdSave: true });
        await openDialog(page);
        await editThreshold(page, "0.5");
        await dialog(page).getByText("Save and reload").click();
        await expect.poll(async () => (await calls(page)).some((call) => call.type === "helman/save_config")).toBe(true);
        // The draft is still unsaved, so without the save's guard each way out would ask to
        // discard it -- and, agreed to, close. While the save is out, neither asks.
        const asked: string[] = [];
        page.on("dialog", (confirmation) => {
            asked.push(confirmation.message());
            void confirmation.accept();
        });
        await dialog(page).getByText("Cancel").click({ force: true });
        await expect(dialog(page)).toHaveCount(1);
        expect(await requestHide(page)).toBe(false);
        await expect(dialog(page)).toHaveCount(1);
        expect(asked).toEqual([]);
        await page.evaluate(() => ((window as any).__releaseSave as () => void)());
    });
    test("an admin is offered the edit button in the diagram head", async ({ page }) => {
        await mountPanel(page);
        await expect(editButton(page)).toHaveCount(1);
    });

    test("a non-admin is not — the save it leads to is admin-gated", async ({ page }) => {
        await mountPanel(page, { isAdmin: false });
        await expect(editButton(page)).toHaveCount(0);
    });

    test("the diagram head names the optimizer whose logic it is drawing", async ({ page }) => {
        await mountPanel(page);
        // The tab strip labels by kind and disappears when a slot has one
        // optimizer, so without this the head names no optimizer at all.
        await expect(page.locator("scheduling-explanation-panel .optimizer"))
            .toHaveText("Export price");
    });

    test("an appliance-driving optimizer is named the way its card is", async ({ page }) => {
        // The config editor titles these by the appliance, not the id — an id
        // like `surplus-appliance-4` names nothing a reader recognises, and
        // showing it here would leave them matching it against "Bathroom
        // radiator" by hand.
        await mountPanel(page, {
            payload: {
                ...PAYLOAD,
                controllableId: "heater-shower",
                optimizers: [{
                    ...PAYLOAD.optimizers[0],
                    optimizerId: "surplus-appliance-4",
                    kind: "appliance_runtime",
                    controllableId: "heater-shower",
                }],
            },
            applianceName: "Bathroom radiator",
        });

        await expect(page.locator("scheduling-explanation-panel .optimizer"))
            .toHaveText("Bathroom radiator");
    });

    test("an optimizer that drives no appliance is named by its kind", async ({ page }) => {
        // The inverter lane's optimizers are named by kind in the config
        // editor too, so a lane name must not leak onto them.
        await mountPanel(page, { applianceName: "Bathroom radiator" });

        await expect(page.locator("scheduling-explanation-panel .optimizer"))
            .toHaveText("Export price");
    });

    test("pressing it opens the config editor's card for that optimizer", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);

        // The same element the config panel's optimizer list is made of, and
        // the kind it renders is this optimizer's — not the first in the
        // pipeline, which is the bug an index-based lookup would have.
        await expect(dialog(page).locator("helman-optimizer-editor")).toHaveCount(1);
        // Open already: the reader chose this optimizer to get here, so making
        // them click the card open would be asking the same question twice.
        const card = dialog(page).locator(".optimizer-card");
        await expect(card).toHaveAttribute("open", "");
        await expect(card.locator(".card-title strong")).toHaveText("Export price");
    });

    test("the card offers no way to disturb the pipeline it came from", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);

        // Move and remove are *pipeline* operations — they change which
        // optimizers exist and in what order they run, which is the document's
        // business and not something to do from a dialog opened on one slot.
        // The on/off switch is the exception, and it is about this optimizer
        // alone.
        const actions = dialog(page).locator(".optimizer-card > summary .list-actions");
        await expect(actions.locator("button:not(.mode-toggle button)")).toHaveCount(0);
        await expect(actions.locator(".sortable-handle")).toHaveCount(0);
        await expect(actions.locator(".summary-toggle ha-switch")).toHaveCount(1);
    });

    test("the target picker offers only controllables the kind can drive", async ({
        page,
    }) => {
        // The rule lives in one place — `CONTROLLABLE_SPECS.optimizer_kinds`,
        // served to the editor as `controllableKinds` — so the picker cannot
        // offer a target config validation would then reject. A `charge_hold`
        // drives the inverter and nothing else, so the boiler sitting right
        // configured beside it under `devices` must not be on offer.
        await mountPanel(page, {
            payload: {
                ...PAYLOAD,
                optimizers: [{
                    ...PAYLOAD.optimizers[0],
                    optimizerId: "charge_hold",
                    kind: "charge_hold",
                }],
            },
            schema: {
                version: 2,
                kinds: [{
                    kind: "charge_hold",
                    target: [{
                        key: "controllable_id",
                        type: "string",
                        default: "inverter",
                    }],
                    params: [],
                    conditionTypes: [],
                    controllableKinds: ["inverter"],
                    newDraft: { conditions: [{}] },
                }],
            },
            config: {
                ...CONFIG,
                energy_nodes: { inverter: { controls: {} } },
                devices: {
                    consumers: [{ kind: "generic", schedulable: true, id: "boiler", name: "Boiler" }],
                },
                // A target the kind cannot drive: the one case the picker is on
                // screen for, since the only inverter needs no choosing.
                automation: {
                    ...CONFIG.automation,
                    system_optimizers: [{
                        ...CONFIG.automation.system_optimizers[0],
                        target: { controllable_id: "boiler" },
                    }],
                },
            },
        });
        await openDialog(page);

        const picker = dialog(page).locator("helman-optimizer-editor select").first();
        await expect(picker.locator("option")).toHaveText([
            /Select controllable/,
            /boiler/,
            /Inverter \(inverter\)/,
        ]);
        await expect(picker).toHaveValue("boiler");
        await picker.selectOption("inverter");
        await expect(picker).toHaveCount(0);
        await expect(dialog(page).locator(".optimizer-card .card-subtitle"))
            .toHaveText("Inverter · system");
    });

    /** The dependency-picker fixture: one heat pump depending on one provider. */
    const mountDependencyPanel = async (
        page: import("@playwright/test").Page,
        {
            devices,
            requires,
            targets = ["heatpump"],
        }: { devices: unknown[]; requires: string; targets?: string[] },
    ) =>
        mountPanel(page, {
            payload: {
                ...PAYLOAD,
                optimizers: [{
                    ...PAYLOAD.optimizers[0],
                    optimizerId: "heat",
                    kind: "appliance_runtime",
                    controllableId: "heatpump",
                }],
            },
            schema: {
                version: 2,
                applianceKinds: ["climate", "ev_charger", "generic"],
                kinds: [{
                    kind: "appliance_runtime",
                    target: [GROUP_TARGET_FIELD],
                    params: [],
                    conditionTypes: [{
                        key: "requires_appliance",
                        scope: "slot",
                        field: {
                            key: "requires_appliance",
                            type: "string",
                            required: false,
                        },
                    }],
                    controllableKinds: ["climate", "generic"],
                    newDraft: { conditions: [{}] },
                }],
            },
            config: {
                ...CONFIG,
                devices: { consumers: devices },
                automation: {
                    enabled: true,
                    appliance_optimizers: [{
                        id: "heat",
                        kind: "appliance_runtime",
                        enabled: true,
                        target: {
                            controllables: targets.map((id) => ({ controllable_id: id })),
                        },
                        conditions: [{ requires_appliance: requires }],
                    }],
                    system_optimizers: [],
                },
            },
        });

    test("a group target titles the card by its members in priority order", async ({
        page,
    }) => {
        await mountDependencyPanel(page, {
            requires: "",
            targets: ["heatpump", "filtration"],
            devices: [
                { kind: "generic", schedulable: true, id: "filtration", name: "Filtration" },
                { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
            ],
        });
        await openDialog(page);

        await expect(dialog(page).locator(".optimizer-card .card-title strong"))
            .toHaveText("Heat pump, Filtration");
    });

    test("a target no longer in the config titles the card as stale", async ({ page }) => {
        await mountDependencyPanel(page, {
            requires: "",
            targets: ["gone"],
            devices: [
                { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
            ],
        });
        await openDialog(page);

        await expect(dialog(page).locator(".optimizer-card .card-title strong"))
            .toHaveText("gone (no longer in current config)");
    });

    /** The second select on the card; the first is the target picker. */
    const dependencyPicker = (page: import("@playwright/test").Page) =>
        dialog(page).locator("helman-optimizer-editor select").nth(1);

    test("a climate provider whose modes have not loaded is offered plainly", async ({
        page,
    }) => {
        // `selectionDisabled` means "cannot be a *target* until the live modes
        // load" — it says nothing about being a provider. Labelling this one
        // "save and reload to enable" would tell the user to do something it
        // does not need, next to an option that selects fine.
        await mountDependencyPanel(page, {
            requires: "filtration",
            devices: [
                { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
                { kind: "climate", schedulable: true, id: "filtration", name: "Filtration" },
            ],
        });
        await openDialog(page);

        await expect(dependencyPicker(page).locator("option")).toHaveText([
            "None",
            "Filtration (filtration)",
        ]);
        await expect(dependencyPicker(page)).toHaveValue("filtration");
    });

    test("a stored self-reference is shown, not silently blanked", async ({ page }) => {
        // The own target is filtered out of the options, so a config that names
        // it has a value no option matches. Rendering blank would show nothing
        // to clear while the draft still carried the self-reference that
        // validation is about to reject.
        await mountDependencyPanel(page, {
            requires: "heatpump",
            devices: [
                { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
                { kind: "generic", schedulable: true, id: "filtration", name: "Filtration" },
            ],
        });
        await openDialog(page);

        // The blank option comes first — `renderOptionalSelectField` renders it
        // ahead of the list — so there is always a visible way to clear it.
        await expect(dependencyPicker(page).locator("option")).toHaveText([
            "None",
            "heatpump (this optimizer's own appliance — pick another)",
            "Filtration (filtration)",
        ]);
        await expect(dependencyPicker(page)).toHaveValue("heatpump");
    });

    test("the requires_appliance picker offers the other appliances, not itself", async ({
        page,
    }) => {
        // The dependency is on the plan, so the provider may be any appliance
        // in the draft — filtered by `applianceKinds`, which the backend serves
        // from the same declaration its validation reads. The inverter is not
        // an appliance and the optimizer's own target cannot depend on itself,
        // so neither is on offer.
        await mountPanel(page, {
            payload: {
                ...PAYLOAD,
                optimizers: [{
                    ...PAYLOAD.optimizers[0],
                    optimizerId: "heat",
                    kind: "appliance_runtime",
                    controllableId: "heatpump",
                }],
            },
            schema: {
                version: 2,
                applianceKinds: ["climate", "ev_charger", "generic"],
                kinds: [{
                    kind: "appliance_runtime",
                    target: [GROUP_TARGET_FIELD],
                    params: [],
                    conditionTypes: [{
                        key: "requires_appliance",
                        scope: "slot",
                        field: {
                            key: "requires_appliance",
                            type: "string",
                            required: false,
                        },
                    }],
                    controllableKinds: ["climate", "generic"],
                    newDraft: { conditions: [{}] },
                }],
            },
            config: {
                ...CONFIG,
                energy_nodes: { inverter: { controls: {} } },
                devices: {
                    consumers: [
                        { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
                        { kind: "generic", schedulable: true, id: "filtration", name: "Filtration" },
                    ],
                },
                automation: {
                    enabled: true,
                    appliance_optimizers: [{
                        id: "heat",
                        kind: "appliance_runtime",
                        enabled: true,
                        target: { controllables: [{ controllable_id: "heatpump" }] },
                        conditions: [{ requires_appliance: "filtration" }],
                    }],
                    system_optimizers: [],
                },
            },
        });
        await openDialog(page);

        // The second select on the card: the first is the target picker.
        const picker = dialog(page).locator("helman-optimizer-editor select").nth(1);
        await expect(picker.locator("option")).toHaveText([
            "None",
            /Filtration \(filtration\)/,
        ]);
        await expect(picker).toHaveValue("filtration");
    });

    /** A two-member group with one dependency, for the group editor tests. */
    const mountGroupPanel = async (
        page: import("@playwright/test").Page,
        {
            members,
            devices,
            requires = null,
        }: { members: unknown[]; devices: unknown[]; requires?: string | null },
    ) =>
        mountPanel(page, {
            payload: {
                ...PAYLOAD,
                optimizers: [{
                    ...PAYLOAD.optimizers[0],
                    optimizerId: "acs",
                    kind: "appliance_runtime",
                    controllableId: "heatpump",
                }],
            },
            schema: {
                version: 2,
                applianceKinds: ["climate", "ev_charger", "generic"],
                kinds: [{
                    kind: "appliance_runtime",
                    target: [GROUP_TARGET_FIELD],
                    params: [],
                    conditionTypes: [{
                        key: "requires_appliance",
                        scope: "slot",
                        field: { key: "requires_appliance", type: "string", required: false },
                    }],
                    controllableKinds: ["climate", "generic"],
                    newDraft: { conditions: [{}] },
                }],
            },
            config: {
                ...CONFIG,
                devices: { consumers: devices },
                automation: {
                    enabled: true,
                    appliance_optimizers: [{
                        id: "acs",
                        kind: "appliance_runtime",
                        enabled: true,
                        target: { controllables: members },
                        conditions: [requires === null ? {} : { requires_appliance: requires }],
                    }],
                    system_optimizers: [],
                },
            },
        });

    const GROUP_CONTROLLABLES = [
        { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
        { kind: "generic", schedulable: true, id: "filtration", name: "Filtration" },
        { kind: "generic", schedulable: true, id: "sweeper", name: "Sweeper" },
    ];

    const memberRows = (page: import("@playwright/test").Page) =>
        dialog(page).locator(".controllable-target-row");

    test("a group is edited as a priority-ordered list of members", async ({ page }) => {
        // The list is the priority order -- the first member takes the surplus
        // first -- so the editor says so and reorders in place.
        await mountGroupPanel(page, {
            members: [{ controllable_id: "heatpump" }, { controllable_id: "filtration" }],
            devices: GROUP_CONTROLLABLES,
        });
        await openDialog(page);

        await expect(dialog(page).locator(".controllable-targets > .field-label-row label"))
            .toHaveText("Appliances, in priority order");
        const pickers = memberRows(page).locator("select.controllable-target-picker");
        await expect(pickers.nth(0)).toHaveValue("heatpump");
        await expect(pickers.nth(1)).toHaveValue("filtration");
        // Every row is dragged by its own handle -- there is no "the top one
        // cannot move" any more, which is half of why the buttons went.
        await expect(memberRows(page).locator(".sortable-handle")).toHaveCount(2);

        // `ha-sortable` is HA's own element and undefined in a bare page, so
        // the reorder is the event a finished drag would have fired.
        await dialog(page).locator("ha-sortable").first().evaluate((sortable) => {
            sortable.dispatchEvent(
                new CustomEvent("item-moved", {
                    detail: { oldIndex: 0, newIndex: 1 },
                    bubbles: true,
                    composed: true,
                }),
            );
        });
        await expect(pickers.nth(0)).toHaveValue("filtration");
        await expect(pickers.nth(1)).toHaveValue("heatpump");

        await dialog(page).locator(".add-controllable-target").click();
        await expect(memberRows(page)).toHaveCount(3);
        await pickers.nth(2).selectOption("sweeper");

        // Removing asks first now.
        page.on("dialog", (confirmation) => void confirmation.accept());
        await memberRows(page).nth(1).locator(".remove-controllable-target").click();
        await expect(memberRows(page)).toHaveCount(2);

        await dialog(page).getByText("Save and reload").click();
        const saved = (await calls(page)).filter((call) => call.type === "helman/save_config");
        expect(saved).toHaveLength(1);
        const sent = saved[0].config as {
            automation: { appliance_optimizers: { target: unknown }[] };
        };
        expect(sent.automation.appliance_optimizers[0].target).toEqual({
            controllables: [{ controllable_id: "filtration" }, { controllable_id: "sweeper" }],
        });
    });

    test("a member can be a schedulable child, never a passive device", async ({ page }) => {
        // The picker walks the whole `devices` tree and keeps what Helman may
        // schedule -- the same rule validation applies to a target.
        await mountGroupPanel(page, {
            members: [{ controllable_id: "heatpump" }],
            devices: [
                { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
                { kind: "generic", id: "fridge", name: "Fridge" },
                {
                    id: "breaker",
                    consumption: { energy_entity_id: "sensor.breaker_energy" },
                    children: [
                        { kind: "generic", schedulable: true, id: "sweeper", name: "Sweeper" },
                    ],
                },
            ],
        });
        await openDialog(page);

        const values = await memberRows(page)
            .first()
            .locator("select.controllable-target-picker option")
            .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
        expect(values).toEqual(expect.arrayContaining(["heatpump", "sweeper"]));
        expect(values).not.toContain("fridge");
        expect(values).not.toContain("breaker");
    });

    test("the last member cannot be removed", async ({ page }) => {
        // An empty group is unsavable, so the UI must not be able to reach it.
        await mountGroupPanel(page, {
            members: [{ controllable_id: "heatpump" }],
            devices: GROUP_CONTROLLABLES,
        });
        await openDialog(page);

        await expect(memberRows(page)).toHaveCount(1);
        await expect(memberRows(page).locator(".remove-controllable-target")).toBeDisabled();
    });

    test("each member carries its own climate mode", async ({ page }) => {
        await mountGroupPanel(page, {
            members: [
                { controllable_id: "heatpump" },
                { controllable_id: "living", climate_mode: "cool" },
            ],
            devices: [
                { kind: "generic", schedulable: true, id: "heatpump", name: "Heat pump" },
                { kind: "climate", schedulable: true, id: "living", name: "Living room" },
            ],
        });
        await openDialog(page);

        // A generic member has no mode; the climate member shows its own.
        await expect(memberRows(page).nth(0).locator("select")).toHaveCount(1);
        const livingSelects = memberRows(page).nth(1).locator("select");
        await expect(livingSelects).toHaveCount(2);
        await expect(livingSelects.nth(1)).toHaveValue("cool");
    });

    test("the requires_appliance picker excludes every member of the group", async ({
        page,
    }) => {
        // Every member's lane is stripped every run, so none of them can be a
        // provider -- not just the first.
        await mountGroupPanel(page, {
            members: [{ controllable_id: "heatpump" }, { controllable_id: "filtration" }],
            devices: GROUP_CONTROLLABLES,
            requires: "sweeper",
        });
        await openDialog(page);

        // The third select: the two before it are the members' pickers.
        const picker = dialog(page).locator("helman-optimizer-editor select").nth(2);
        await expect(picker.locator("option")).toHaveText(["None", "Sweeper (sweeper)"]);
        await expect(picker).toHaveValue("sweeper");
    });

    test("save sends the whole document, changed only in that optimizer", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);

        const card = dialog(page).locator(".optimizer-card");
        const threshold = card.locator(".appliance-body input[type=number]").first();
        await threshold.fill("2.5");
        await threshold.blur();

        await dialog(page).getByText("Save and reload").click();

        const saved = (await calls(page)).filter((call) => call.type === "helman/save_config");
        expect(saved).toHaveLength(1);
        const sent = saved[0].config as typeof CONFIG;
        // Everything outside the edited optimizer survives verbatim — a
        // whole-document save that dropped a sibling would be the worst
        // possible bug here, and it would be silent.
        expect(sent.energy_nodes).toEqual(CONFIG.energy_nodes);
        expect(sent.automation.system_optimizers[0]).toEqual(CONFIG.automation.system_optimizers[0]);
        expect(sent.automation.system_optimizers[1].conditions).toEqual([{ when_price_below: 2.5 }]);
    });

    test("a rejected save says so and keeps the dialog open", async ({ page }) => {
        await mountPanel(page, {
            saveResponse: {
                success: false,
                validation: { valid: false, errors: [{ section: "automation", path: "", code: "bad", message: "no" }], warnings: [] },
                reloadStarted: false,
            },
        });
        await openDialog(page);
        await dialog(page).getByText("Save and reload").click();

        await expect(dialog(page).locator(".message.error")).toHaveCount(1);
        await expect(dialog(page).locator("helman-optimizer-editor")).toHaveCount(1);
    });

    test("an optimizer the config no longer has is named, not blanked", async ({ page }) => {
        await mountPanel(page, {
            config: {
                ...CONFIG,
                automation: {
                    enabled: true,
                    appliance_optimizers: [],
                    system_optimizers: [CONFIG.automation.system_optimizers[0]],
                },
            },
        });
        await openDialog(page);

        await expect(dialog(page).locator(".placeholder.error")).toContainText("export_price");
        await expect(dialog(page).locator("helman-optimizer-editor")).toHaveCount(0);
    });

    test("closing the edit dialog leaves the explanation behind it alone", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);

        await dialog(page).getByText("Cancel").click();
        await expect(dialog(page)).toHaveCount(0);
        // The regression the condition-trace dialog already had to fix: `closed`
        // is the event name every ha-dialog uses, so an unstopped one shuts the
        // day editor hosting this too.
        await expect(page.locator("scheduling-explanation-panel .explanation-panel")).toHaveCount(1);
    });

    test("clicking outside closes a dialog that was only being read", async ({ page }) => {
        // The badge opens this to answer "what drives this lane?", and most
        // openings never edit anything. Trapping those behind a button is the
        // behaviour this replaces.
        await mountPanel(page);
        await openDialog(page);

        expect(await requestHide(page)).toBe(true);
        await expect(dialog(page)).toHaveCount(0);
        await expect(page.locator("scheduling-explanation-panel .explanation-panel")).toHaveCount(1);
    });

    test("clicking outside a draft asks the question Cancel asks", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);
        await editThreshold(page, "2.5");

        const asked: string[] = [];
        page.once("dialog", (confirmation) => {
            asked.push(confirmation.message());
            void confirmation.dismiss();
        });
        // Refused, so the draft stays on screen rather than being restored
        // after the dialog has already animated away.
        expect(await requestHide(page)).toBe(false);
        expect(asked).toEqual(["Discard unsaved changes?"]);
        await expect(dialog(page).locator("helman-optimizer-editor")).toHaveCount(1);
        await expect(dialog(page).locator(".optimizer-card .appliance-body input[type=number]").first())
            .toHaveValue("2.5");

        page.once("dialog", (confirmation) => void confirmation.accept());
        await requestHide(page);
        await expect(dialog(page)).toHaveCount(0);
    });

    test("a discard answered once is not asked again on the way out", async ({ page }) => {
        // Closing hides, and the hide comes back through the same guard -- the
        // second question would be asked after the answer had been given.
        await mountPanel(page);
        await openDialog(page);
        await editThreshold(page, "2.5");

        const asked: string[] = [];
        page.on("dialog", (confirmation) => {
            asked.push(confirmation.message());
            void confirmation.accept();
        });
        await dialog(page).getByText("Cancel").click();
        await expect(dialog(page)).toHaveCount(0);
        expect(asked).toEqual(["Discard unsaved changes?"]);
    });

    test("nothing is asked of the backend until the button is pressed", async ({ page }) => {
        await mountPanel(page);
        expect(await calls(page)).toEqual([]);
    });
});

/**
 * `helman/save_config` replaces the whole document, so a dialog that edits one
 * optimizer can silently revert whatever else was written while it was open.
 * The window is small; the loss is total and silent, which is what makes it
 * worth a guard rather than a note.
 */
test.describe("the dialog refuses to overwrite a config that moved under it", () => {
    /** The same document, plus an edit nobody in this dialog made. */
    const CHANGED_ELSEWHERE = {
        ...CONFIG,
        energy_nodes: { house: { base_load_w: 900 } },
    };

    /** What the stored document looks like once this dialog's own save landed. */
    const SAVED_CONFIG = { ...CONFIG, config_version: 5 };

    test("a config that changed between open and save blocks the save", async ({ page }) => {
        await mountPanel(page, { configSequence: [CONFIG, CHANGED_ELSEWHERE] });
        await openDialog(page);

        await dialog(page).getByText("Save and reload").click();

        await expect(dialog(page).locator(".message.stale")).toHaveCount(1);
        expect((await calls(page)).filter((call) => call.type === "helman/get_config")).toHaveLength(1);
        // The atomic compare-and-set refused the stale write.
        expect((await calls(page)).filter((call) => call.type === "helman/save_config"))
            .toHaveLength(1);
    });

    test("an unchanged config lets the save through, so the guard is not always-on", async ({ page }) => {
        await mountPanel(page, { configSequence: [CONFIG, CONFIG] });
        await openDialog(page);

        await dialog(page).getByText("Save and reload").click();

        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
        expect((await calls(page)).filter((call) => call.type === "helman/save_config"))
            .toHaveLength(1);
    });

    test("key order alone is not a change", async ({ page }) => {
        // Two reads of one stored document need not agree on insertion order;
        // a comparison that called that a collision would block every save.
        const REORDERED = {
            automation: CONFIG.automation,
            appliances: CONFIG.appliances,
            energy_nodes: CONFIG.energy_nodes,
            config_version: CONFIG.config_version,
        };
        await mountPanel(page, { configSequence: [CONFIG, REORDERED] });
        await openDialog(page);

        await dialog(page).getByText("Save and reload").click();

        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
        expect((await calls(page)).filter((call) => call.type === "helman/save_config"))
            .toHaveLength(1);
    });

    test("the notice arrives while the dialog is open, not only at save", async ({ page }) => {
        await mountPanel(page, { configSequence: [CONFIG, CHANGED_ELSEWHERE] });
        await openDialog(page);
        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);

        await fireDataChanged(page);

        // Learned before typing another twenty seconds of edits.
        await expect(dialog(page).locator(".message.stale")).toHaveCount(1);
        expect((await calls(page)).filter((call) => call.type === "helman/get_config")).toHaveLength(1);
    });

    test("an announcement that moved nothing raises no notice", async ({ page }) => {
        // `helman_data_changed` is fired for a re-plan and a retrained bias
        // profile too, neither of which touches the document this dialog is
        // editing. The event says something moved, never what.
        await mountPanel(page);
        await openDialog(page);

        await fireDataChanged(page, "plan");
        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
    });

    test("a save that lands closes the dialog, and says so on the way out", async ({ page }) => {
        // The reads in order: the open, the pre-save guard, the re-baseline.
        await mountPanel(page, { configSequence: [CONFIG, CONFIG, SAVED_CONFIG] });
        await openDialog(page);
        await dialog(page).getByText("Save and reload").click();

        // Saving is finishing. Leaving the dialog open on a green message made
        // Cancel the only way out of a save that had already succeeded.
        await expect(dialog(page)).toHaveCount(0);
        // The restart it started is worth knowing about, and the dialog is no
        // longer there to say it.
        await expect
            .poll(() => page.evaluate(
                () => (window as unknown as Record<string, string[]>).__notifications,
            ))
            .toHaveLength(1);
    });

    test("a save whose reload failed is not then accused of its own write", async ({ page }) => {
        // `save_config` stores the document *before* it attempts the reload, so
        // a failed reload still leaves the stored document ours. The dialog
        // stays open on the error -- and the announcements the half-done reload
        // fires must not turn into "somebody else wrote this".
        await mountPanel(page, {
            configSequence: [CONFIG, CONFIG, SAVED_CONFIG],
            saveResponse: {
                success: false,
                validation: { valid: true, errors: [], warnings: [] },
                reloadStarted: true,
                reloadSucceeded: false,
                reloadError: "Reload failed",
            },
        });
        await openDialog(page);
        await dialog(page).getByText("Save and reload").click();
        await expect(dialog(page).locator(".message.error")).toHaveCount(1);

        // One save fires several announcements -- the entry reload re-plans,
        // and those land well past the feed's collapse window closing on the
        // first. A dialog that took "the first is mine, the rest are somebody
        // else's" accused itself.
        await fireDataChanged(page, "config");
        await fireDataChanged(page, "plan");
        await fireDataChanged(page, "schedule");
        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
    });

    test("a retry is not blocked by the first attempt's own write", async ({ page }) => {
        // A save that succeeds closes the dialog, so the only way to save twice
        // from one dialog is a first attempt whose *reload* failed -- and that
        // attempt still wrote the document. Without adopting what it wrote as
        // the new baseline, the retry compares against the pre-save read, finds
        // our own write, and refuses: the user is locked out of fixing it.
        const SAVED = {
            ...CONFIG,
            automation: {
                ...CONFIG.automation,
                system_optimizers: [
                    CONFIG.automation.system_optimizers[0],
                    { ...CONFIG.automation.system_optimizers[1], conditions: [{ when_price_below: 2.5 }] },
                ],
            },
        };
        await mountPanel(page, {
            configSequence: [CONFIG, CONFIG, SAVED],
            saveResponse: {
                success: false,
                validation: { valid: true, errors: [], warnings: [] },
                reloadStarted: true,
                reloadSucceeded: false,
                reloadError: "Reload failed",
            },
        });
        await openDialog(page);

        await dialog(page).getByText("Save and reload").click();
        await expect(dialog(page).locator(".message.error")).toHaveCount(1);

        await dialog(page).getByText("Save and reload").click();

        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
        expect((await calls(page)).filter((call) => call.type === "helman/save_config"))
            .toHaveLength(2);
    });

    test("reloading after a collision reads the config that won", async ({ page }) => {
        await mountPanel(page, { configSequence: [CONFIG, CHANGED_ELSEWHERE] });
        await openDialog(page);
        await dialog(page).getByText("Save and reload").click();
        await expect(dialog(page).locator(".message.stale")).toHaveCount(1);

        await dialog(page).getByText("Reload stored config").click();

        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
        await expect(dialog(page).locator("helman-optimizer-editor")).toHaveCount(1);
    });
});

/**
 * The card's Visual / YAML switch, here in the dialog.
 *
 * The same element the config panel mounts, and the switch is its own — so
 * these pin that the dialog gets it without plumbing anything, and that an
 * edit made in YAML reaches the save like any other.
 */
test.describe("editing an optimizer as YAML from the dialog", () => {
    const card = (page: Page) => dialog(page).locator(".optimizer-card");

    const modeButton = (page: Page, name: "Visual" | "YAML") =>
        card(page).locator(".mode-toggle button", { hasText: name });

    /** What `ha-yaml-editor` reports as the reader types. */
    async function yamlEdit(
        page: Page,
        detail: { value?: unknown; isValid: boolean; errorMsg?: string },
    ): Promise<void> {
        await card(page).locator("ha-yaml-editor").evaluate((editor, payload) => {
            editor.dispatchEvent(
                new CustomEvent("value-changed", {
                    detail: payload,
                    bubbles: true,
                    composed: true,
                }),
            );
        }, detail);
    }

    test("the card switches to YAML and back", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);

        await modeButton(page, "YAML").click();
        await expect(card(page).locator(".yaml-surface")).toHaveCount(1);
        await expect(card(page).locator(".appliance-body > .field-grid")).toHaveCount(0);

        await modeButton(page, "Visual").click();
        await expect(card(page).locator(".yaml-surface")).toHaveCount(0);
        await expect(card(page).locator(".appliance-body > .field-grid")).toHaveCount(1);
    });

    test("a YAML edit is saved like any other", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);
        await modeButton(page, "YAML").click();

        await yamlEdit(page, {
            isValid: true,
            value: {
                id: "export_price",
                kind: "export_price",
                enabled: true,
                conditions: [{ when_price_below: 3.5 }],
            },
        });
        await modeButton(page, "Visual").click();
        // Back in the form, showing what the YAML said.
        await expect(card(page).locator(".appliance-body input[type=number]").first())
            .toHaveValue("3.5");

        await dialog(page).getByText("Save and reload").click();

        const saved = (await calls(page)).filter((call) => call.type === "helman/save_config");
        expect(saved).toHaveLength(1);
        const sent = saved[0].config as typeof CONFIG;
        expect(sent.automation.system_optimizers[1].conditions)
            .toEqual([{ when_price_below: 3.5 }]);
        // The rest of the document is untouched, as with a form edit.
        expect(sent.energy_nodes).toEqual(CONFIG.energy_nodes);
        expect(sent.automation.system_optimizers[0])
            .toEqual(CONFIG.automation.system_optimizers[0]);
    });

    test("broken YAML shows the error and blocks the way back", async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);
        await modeButton(page, "YAML").click();

        await yamlEdit(page, { isValid: false, errorMsg: "bad indentation" });

        await expect(card(page).locator(".yaml-surface .message.error"))
            .toHaveText("bad indentation");
        await modeButton(page, "Visual").click();
        await expect(card(page).locator(".yaml-surface")).toHaveCount(1);
    });
});

for (const external of [false, true]) {
    test(`a revision during a failed reload save ${external ? "shows a stale banner for another write" : "does not flag its own write"}`, async ({ page }) => {
        await mountPanel(page);
        await openDialog(page);
        await page.evaluate(() => {
            const host = document.querySelector("scheduling-explanation-panel")!.shadowRoot!.querySelector("helman-optimizer-edit-dialog") as any;
            const callWS = host.hass.callWS;
            host.hass = { ...host.hass, callWS: async (request: any) => {
                if (request.type !== "helman/save_config") return callWS(request);
                const config = { ...request.config, config_version: 33 };
                (window as any).__savedRevision = window.__configRevision(config);
                await new Promise<void>((resolve) => { (window as any).__releaseSave = resolve; });
                return { success: false, config, revision: window.__configRevision(config), validation: { valid: true, errors: [], warnings: [] } };
            } };
        });
        await dialog(page).getByText("Save and reload").click();
        await expect.poll(() => page.evaluate(() => !!(window as any).__savedRevision)).toBe(true);
        await page.evaluate((external) => window.__fireDataChanged("config", external ? "newer-revision" : (window as any).__savedRevision), external);
        // Past the feed's 400 ms collect window, so the announcement is delivered.
        await page.clock.runFor(600);
        await expect(dialog(page).locator(".message.stale")).toHaveCount(0);
        await page.evaluate(() => (window as any).__releaseSave());
        await expect(dialog(page).locator(".message.error:not(.stale)")).toHaveCount(1);
        await expect(dialog(page).locator(".message.stale")).toHaveCount(external ? 1 : 0);
        expect((await calls(page)).filter((call) => call.type === "helman/get_config")).toHaveLength(1);
    });
}

test("optimizer editing is frozen while a save is pending", async ({ page }) => {
    await mountPanel(page, { holdSave: true });
    await openDialog(page);
    await editThreshold(page, "0.5");
    await dialog(page).getByText("Save and reload").click();
    await expect(dialog(page).locator("helman-optimizer-editor")).toHaveAttribute("inert", "");
    expect(await page.evaluate(() => {
        const host = document.querySelector("scheduling-explanation-panel")!.shadowRoot!
            .querySelector("helman-optimizer-edit-dialog") as any;
        const editor = host.shadowRoot.querySelector("helman-optimizer-editor");
        const before = editor.config;
        editor.dispatchEvent(new CustomEvent("optimizer-config-changed", {
            detail: { config: { ...before, forecast_days: 99 } }, bubbles: true, composed: true,
        }));
        return host.updateComplete.then(() => editor.config === before);
    })).toBe(true);
    await page.evaluate(() => (window as any).__releaseSave());
    await expect(dialog(page)).toHaveCount(0);
});


const RESERVE_SCHEMA = { version: 2, kinds: [{ ...SCHEMA.kinds[0], kind: "battery_reserve",
    params: [
        { key: "charge_start_margin_slots", type: "integer", default: 2 },
        { key: "max_grid_charge_soc", type: "integer", minimum: 1, maximum: 100, required: false },
    ],
    conditionTypes: [
        { key: "reserve_floor_soc", scope: "run", field: { key: "reserve_floor_soc", type: "number" } },
        { key: "expensive_window_buffer_pct", scope: "run",
            field: { key: "expensive_window_buffer_pct", type: "number", minimum: 0, maximum: 100, required: false } },
        { key: "hold_reserve_in_expensive_windows", scope: "run",
            field: { key: "hold_reserve_in_expensive_windows", type: "boolean", required: false } },
        { key: "solar_dip_floor_soc", scope: "run", field: { key: "solar_dip_floor_soc", type: "number", required: false } },
        { key: "solar_dip_buffer_pct", scope: "run",
            field: { key: "solar_dip_buffer_pct", type: "number", minimum: 0, maximum: 100, required: false } },
    ],
    conditionSections: [
        { key: "outage_reserve",
            conditionTypes: ["reserve_floor_soc", "expensive_window_buffer_pct", "hold_reserve_in_expensive_windows"] },
        { key: "solar_dip", conditionTypes: ["solar_dip_floor_soc", "solar_dip_buffer_pct"] },
    ] }] };

function mountReserve(
    page: Page,
    group: Record<string, unknown>,
    schema: object = RESERVE_SCHEMA,
    params: Record<string, unknown> = { charge_start_margin_slots: 2 },
) {
    return mountPanel(page, {
        payload: { ...PAYLOAD, optimizers: [{ ...PAYLOAD.optimizers[0], kind: "battery_reserve" }] },
        schema,
        config: { ...CONFIG, automation: { ...CONFIG.automation,
            system_optimizers: [{ ...CONFIG.automation.system_optimizers[1], kind: "battery_reserve",
                params, conditions: [group] }] } },
    });
}

/** The lone group's open conditions. */
function reserveOpen(page: Page) {
    return dialog(page).locator(".appliance-body > .field-grid").first();
}

/** Open one of the card's folded rows and return it. */
async function openRow(page: Page, row: string) {
    const details = dialog(page).locator(`details.more-row[data-row="${row}"]`);
    await details.locator(":scope > summary").click();
    return details;
}

async function savedReserveGroup(page: Page) {
    await dialog(page).getByText("Save and reload").click();
    const saved = (await calls(page)).filter(call => call.type === "helman/save_config");
    const config = saved[0].config as { automation: { system_optimizers: {
        params: Record<string, unknown>; conditions: Record<string, unknown>[] }[] } };
    return config.automation.system_optimizers[0];
}

test("battery reserve keeps the reserve open and folds the solar dip and charging", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20 });
    await openDialog(page);
    const card = dialog(page).locator(".optimizer-card");
    await expect(card.locator(".optimizer-heading strong")).toHaveText(["Runs when", "Reserve"]);
    for (const label of ["Reserve floor SoC", "Expensive-window buffer", "Hold reserve in expensive windows"]) {
        await expect(reserveOpen(page).getByText(label, { exact: true }).first()).toBeVisible();
    }
    await expect(card.locator("details.more-row > summary .more-row-title"))
        .toHaveText(["Before solar recovery", "Charging", "Custom conditions"]);
    await expect(card.locator("details.more-row > summary .more-row-summary"))
        .toHaveText(["not set", "start 2 slots early · no grid SoC cap", "none"]);
    const dip = await openRow(page, "solar_dip");
    await expect(dip.locator("label")).toHaveText(["Solar dip floor SoC", "Solar dip buffer"]);
    // What the section is about moved behind its ?.
    await card.locator(".optimizer-heading", { hasText: "Reserve" }).locator(".help-btn").click();
    await expect(dialog(page).locator(".help-dialog-body"))
        .toHaveText("Kept for a grid outage; topped up with cheap energy ahead of expensive windows.");
});

test("an optimizer without condition sections renders its open conditions without subheadings", async ({ page }) => {
    const [kind] = RESERVE_SCHEMA.kinds;
    const { conditionSections: _sections, ...flat } = kind;
    await mountReserve(page, { reserve_floor_soc: 20 }, { ...RESERVE_SCHEMA, kinds: [flat] });
    await openDialog(page);
    await expect(dialog(page).locator(".optimizer-heading strong")).toHaveText(["Runs when"]);
    await expect(reserveOpen(page).locator('input[type="number"]')).toHaveCount(2);
    await expect(reserveOpen(page).locator("ha-switch")).toHaveCount(1);
});

test("battery reserve hold switch saves both true and false as a group key", async ({ page }) => {
    for (const on of [true, false]) {
        await mountReserve(page, { reserve_floor_soc: 20, hold_reserve_in_expensive_windows: !on });
        await openDialog(page);
        const toggle = reserveOpen(page).locator('ha-switch');
        await expect(toggle).toHaveCount(1);
        await toggle.evaluate((element, checked) => {
            (element as HTMLElement & { checked: boolean }).checked = checked;
            element.dispatchEvent(new Event("change", { bubbles: true }));
        }, on);
        const optimizer = await savedReserveGroup(page);
        expect(optimizer.conditions[0].hold_reserve_in_expensive_windows).toBe(on);
        expect(optimizer.conditions[0].params).toBeUndefined();
        expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });
    }
});

test("battery reserve dip floor saves from its folded row without inheritance controls", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20 });
    await openDialog(page);
    const reserve = reserveOpen(page);
    const dip = await openRow(page, "solar_dip");
    await expect(reserve.locator('input[type="number"]')).toHaveCount(2);
    await expect(dip.locator('input[type="number"]')).toHaveCount(2);
    await expect(reserve.locator('ha-switch')).toHaveJSProperty("checked", false);
    await expect(dialog(page).getByText("Use optimizer default")).toHaveCount(0);
    await expect(dialog(page).getByText("Inherited from optimizer settings")).toHaveCount(0);
    await dip.locator('input[type="number"]').nth(0).fill("10");
    await dip.locator('input[type="number"]').nth(0).blur();
    const optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions[0]).toEqual({ reserve_floor_soc: 20, solar_dip_floor_soc: 10 });
    expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });
});

test("battery reserve clearing the dip floor deletes the key", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20, solar_dip_floor_soc: 10 });
    await openDialog(page);
    const input = (await openRow(page, "solar_dip")).locator('input[type="number"]').nth(0);
    await input.fill("");
    await input.blur();
    const optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions[0]).toEqual({ reserve_floor_soc: 20 });
    expect("solar_dip_floor_soc" in optimizer.conditions[0]).toBe(false);
});

test("battery reserve solar dip buffer saves as a group key and clearing it deletes the key", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20, solar_dip_floor_soc: 10 });
    await openDialog(page);
    let input = (await openRow(page, "solar_dip")).locator('input[type="number"]').nth(1);
    await input.fill("5");
    await input.blur();
    let optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions[0]).toEqual({ reserve_floor_soc: 20, solar_dip_floor_soc: 10, solar_dip_buffer_pct: 5 });
    expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });

    await mountReserve(page, { reserve_floor_soc: 20, solar_dip_floor_soc: 10, solar_dip_buffer_pct: 5 });
    await openDialog(page);
    input = (await openRow(page, "solar_dip")).locator('input[type="number"]').nth(1);
    await input.fill("");
    await input.blur();
    optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions[0]).toEqual({ reserve_floor_soc: 20, solar_dip_floor_soc: 10 });
    expect("solar_dip_buffer_pct" in optimizer.conditions[0]).toBe(false);
});

test("battery reserve expensive-window buffer saves as a group key and clearing it deletes the key", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20 });
    await openDialog(page);
    let input = reserveOpen(page).locator('input[type="number"]').nth(1);
    await input.fill("10");
    await input.blur();
    let optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions[0]).toEqual({ reserve_floor_soc: 20, expensive_window_buffer_pct: 10 });
    expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });

    await mountReserve(page, { reserve_floor_soc: 20, expensive_window_buffer_pct: 10 });
    await openDialog(page);
    input = reserveOpen(page).locator('input[type="number"]').nth(1);
    await input.fill("");
    await input.blur();
    optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions[0]).toEqual({ reserve_floor_soc: 20 });
    expect("expensive_window_buffer_pct" in optimizer.conditions[0]).toBe(false);
});

/** The grid-charge cap's input in the optimizer's own settings, or in the group's overrides. */
async function gridChargeCap(page: Page, where: "charging" | "overrides") {
    const row = await openRow(page, where);
    return row.locator(".field").filter({ hasText: "Max grid charge SoC" }).locator('input[type="number"]');
}

test("battery reserve grid-charge cap is optional in the master settings: set saves it, clear deletes it", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20 });
    await openDialog(page);
    let input = await gridChargeCap(page, "charging");
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute("min", "1");
    await expect(input).toHaveAttribute("max", "100");
    await expect(input).toHaveAttribute("step", "1");
    await input.fill("90");
    await input.blur();
    let optimizer = await savedReserveGroup(page);
    expect(optimizer.params).toEqual({ charge_start_margin_slots: 2, max_grid_charge_soc: 90 });

    await mountReserve(page, { reserve_floor_soc: 20 }, RESERVE_SCHEMA,
        { charge_start_margin_slots: 2, max_grid_charge_soc: 90 });
    await openDialog(page);
    input = await gridChargeCap(page, "charging");
    await expect(input).toHaveValue("90");
    await input.fill("");
    await input.blur();
    optimizer = await savedReserveGroup(page);
    expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });
    expect("max_grid_charge_soc" in optimizer.params).toBe(false);
});

test("battery reserve grid-charge cap is overridable once there are two groups", async ({ page }) => {
    await mountReserve(page, { reserve_floor_soc: 20 });
    await openDialog(page);
    await expect(dialog(page).locator('details.more-row[data-row="overrides"]')).toHaveCount(0);
    await dialog(page).getByRole("button", { name: "+ Split into condition groups" }).click();
    await openRow(page, "group:0");
    const overrides = dialog(page).locator('[data-row="group:0"] details.more-row[data-row="overrides"]');
    await overrides.locator(":scope > summary").click();
    const input = overrides.locator(".field").filter({ hasText: "Max grid charge SoC" }).locator("input");
    await input.fill("90");
    await input.blur();
    const optimizer = await savedReserveGroup(page);
    expect(optimizer.conditions).toEqual([
        { reserve_floor_soc: 20, params: { max_grid_charge_soc: 90 } },
        { when_price_below: 0 },
    ]);
    expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });
});

test("a lone group's stored override is edited and cleared, then saved", async ({ page }) => {
    const stored = { reserve_floor_soc: 20, params: { max_grid_charge_soc: 90 } };
    for (const { value, group } of [
        { value: "80", group: { reserve_floor_soc: 20, params: { max_grid_charge_soc: 80 } } },
        { value: "", group: { reserve_floor_soc: 20 } },
    ]) {
        await mountReserve(page, stored);
        await openDialog(page);
        const input = await gridChargeCap(page, "overrides");
        await expect(input).toHaveValue("90");
        await input.fill(value);
        await input.blur();
        const optimizer = await savedReserveGroup(page);
        expect(optimizer.conditions[0]).toEqual(group);
        expect(optimizer.params).toEqual({ charge_start_margin_slots: 2 });
    }
});
