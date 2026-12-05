import type { EnergyCard, DayEditor, DayEditorHost } from "./support/elements";
import type { SchedulingEntityDayEditor } from "../cards/shared/schedule/dialogs/scheduling-entity-day-editor";
import { test, expect, type Page } from "@playwright/test";
import { prepareNodeDetailPage, mountSimpleCard, treeNode } from "./support/node-detail-harness";
import { treePayload, uiConfig } from "./support/payload-builders";
import type { SchedulePayload, TreeItemDTO } from "../cards/helman-api";

/**
 * The Schedule tab of a device's detail, opened from the device's name on the
 * power card, against a fake backend.
 *
 * What is pinned: a schedulable device gets one Schedule block per
 * controllable it is, each writing its own lane and keeping every other
 * lane's user action, and a summary of what runs now and next; a lane whose
 * actions cannot be authored is shown with why and offers no "+ Schedule…";
 * the headline tile switches the device (a switch, a climate entity's modes,
 * a cover), with a climate's modes as a row of tiles; and a passive meter has
 * no tabs at all.
 */

declare global {
    interface Window {
        __deepAll: (root: ParentNode, selector: string, out?: Element[]) => Element[];
        __serviceCalls: Array<[string, string, Record<string, unknown>]>;
        __moreInfo: string[];
    }
}

const DAY = "2026-10-21";
const auto = (action: object) => ({ ...action, setBy: "automation" });
const user = (action: object) => ({ ...action, setBy: "user" });

/** 15-minute slots from 12:00 for six hours, the inverter "normal" by the automation and `lanes` added from `from` to `to` (HH:MM, UTC). */
function plan(stretches: Array<[from: string, to: string, lanes: Record<string, object>]> = []): SchedulePayload {
    const slots = [];
    for (let ms = Date.parse(`${DAY}T12:00:00Z`); ms < Date.parse(`${DAY}T18:00:00Z`); ms += 900_000) {
        const id = new Date(ms).toISOString().replace(".000Z", "+00:00");
        const controllables: Record<string, object> = { inverter: auto({ kind: "normal" }) };
        for (const [from, to, lanes] of stretches) {
            if (ms >= Date.parse(`${DAY}T${from}:00Z`) && ms < Date.parse(`${DAY}T${to}:00Z`)) Object.assign(controllables, lanes);
        }
        slots.push({ id, controllables });
    }
    return { executionEnabled: true, slotMinutes: 15, slots } as unknown as SchedulePayload;
}

const device = (name: string, overrides: Partial<TreeItemDTO>) => {
    const meter = `sensor.${name.toLowerCase().replace(/ /g, "_")}_energy`;
    return treeNode({ id: meter, displayName: name, energyEntityId: meter, powerSensorId: `sensor.${name.toLowerCase().replace(/ /g, "_")}_power`, ...overrides });
};

/** A meterless child's row: its share of its parent's meter, as the tree builder emits it for a schedulable one. */
const share = (id: string, name: string) => treeNode({
    id: `sensor.helman_share_energy_${id.replace(/-/g, "_")}`, energyEntityId: `sensor.helman_share_energy_${id.replace(/-/g, "_")}`,
    displayName: name, isEstimated: true, powerSensorId: `sensor.helman_share_power_${id.replace(/-/g, "_")}`,
    switchEntityId: `switch.${id}`, controllableIds: [id], applianceKind: "generic", deferrable: true,
});

const TREE = treePayload({
    sources: [treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" })],
    consumers: [treeNode({
        id: "house", displayName: "House", powerSensorId: "sensor.house", childrenFullWidth: true,
        children: [
            device("Boiler", { icon: "mdi:water-boiler", controllableIds: ["boiler"], applianceKind: "generic", switchEntityId: "switch.boiler" }),
            device("Klima", { controllableIds: ["klima"], applianceKind: "climate", climateEntityId: "climate.klima" }),
            // A breaker Helman does not schedule, carved for its two schedulable
            // meterless pumps: the lanes are its meter's own, not its.
            device("Pumps", {
                deferrable: true, controllableIds: ["pump-a", "pump-b"], switchEntityId: "switch.pumps_breaker",
                children: [share("pump-a", "Pump A"), share("pump-b", "Pump B")],
            }),
            device("Legacy", { controllableIds: ["legacy"], applianceKind: "generic" }),
            device("Lamp", { switchEntityId: "switch.lamp" }),
            device("Living Light", { switchEntityId: "light.living_room" }),
            device("Living TV", { switchEntityId: "media_player.tv" }),
            device("Bath Fan", { switchEntityId: "fan.bathroom" }),
            device("Garage Gate", { coverEntityId: "cover.garage_gate" }),
            device("Awning", { coverEntityId: "cover.awning" }),
            device("Broken Cover", { coverEntityId: "cover.broken" }),
            device("Partial Cover", { coverEntityId: "cover.partial" }),
            device("Bedroom AC", { climateEntityId: "climate.bedroom" }),
            // Turned on in a mode Helman does not schedule.
            device("Kona AC", { climateEntityId: "climate.kona" }),
            device("Gate", { switchEntityId: "switch.gate_power", coverEntityId: "cover.gate" }),
            device("Heater", { switchEntityId: "switch.heater_breaker", climateEntityId: "climate.heater" }),
            // A meterless air conditioner: its running signal is its climate entity.
            treeNode({ id: "sensor.helman_share_energy_office_ac", energyEntityId: "sensor.helman_share_energy_office_ac", displayName: "Office AC", isEstimated: true, switchEntityId: "climate.office", climateEntityId: "climate.office" }),
            device("Meter", {}),
        ],
    })],
    uiConfig: uiConfig(),
});

const generic = (id: string, name: string, supportsAuthoring = true) => ({
    id, name, kind: "generic", primaryEntityId: `switch.${id}`, supportsAuthoring, normalState: "off",
    metadata: { icon: "mdi:power-plug", scheduleCapabilities: { onOffToggle: true } }, controls: { switch: { entityId: `switch.${id}` } },
});

const ROSTER = [
    { id: "inverter", name: "Inverter", kind: "inverter", primaryEntityId: "select.inverter_mode", supportsAuthoring: true, normalState: "normal", actionOptions: { normal: "normal" } },
    generic("boiler", "Boiler"),
    {
        id: "klima", name: "Klima", kind: "climate", primaryEntityId: "climate.klima", supportsAuthoring: true, normalState: "off",
        metadata: { icon: "mdi:air-conditioner", scheduleCapabilities: { modes: ["heat", "cool"] } }, controls: { climate: { entityId: "climate.klima" } },
    },
    generic("pump-a", "Pump A"),
    generic("pump-b", "Pump B"),
    generic("legacy", "Legacy", false),
];

async function mount(page: Page, schedule: SchedulePayload = plan()): Promise<void> {
    await prepareNodeDetailPage(page);
    await page.evaluate(({ tree, schedule, roster }) => {
        window.__deepAll = function deepAll(root: ParentNode, selector: string, out: Element[] = []) {
            for (const element of Array.from(root.querySelectorAll("*"))) {
                if (element.matches(selector)) out.push(element);
                if (element.shadowRoot) deepAll(element.shadowRoot, selector, out);
            }
            return out;
        };
        // HA's entity toggle: reflects the state handed to it, and a click asks for the other one.
        customElements.define("ha-entity-toggle", class extends HTMLElement {
            hass: any;
            private current: any;
            set stateObj(value: any) {
                this.current = value;
                this.setAttribute("data-state", value?.state ?? "");
                this.setAttribute("data-entity", value?.entity_id ?? "");
            }
            get stateObj() { return this.current; }
            connectedCallback() {
                this.textContent = "toggle";
                this.addEventListener("click", () => {
                    const on = this.current?.state === "on";
                    this.hass.callService("homeassistant", on ? "turn_off" : "turn_on", { entity_id: this.current.entity_id });
                });
            }
        });
        customElements.define("ha-state-icon", class extends HTMLElement {
            set stateObj(value: any) {
                this.setAttribute("data-entity", value?.entity_id ?? "");
                this.setAttribute("data-icon", value?.attributes?.icon ?? "");
                this.setAttribute("data-state", value?.state ?? "");
            }
        });
        window.__serviceCalls = [];
        window.__moreInfo = [];
        document.addEventListener("hass-more-info", (event) => window.__moreInfo.push((event as CustomEvent).detail.entityId));
        const s = window.__nodeDetailState;
        const states: Record<string, any> = {
            "sensor.solar": s("4200", "W"), "sensor.house": s("1200", "W"),
            "sensor.lamp_power": s("75", "W"), "sensor.boiler_power": s("100", "W"),
            "switch.boiler": s("off", undefined, { icon: "mdi:radiator" }), "climate.klima": s("off", undefined, { friendly_name: "Klima thermostat", hvac_modes: ["off", "heat", "cool"] }), "switch.pumps_breaker": s("on"), "switch.pump-a": s("off"), "switch.pump-b": s("off"),
            "switch.lamp": s("on", undefined, { friendly_name: "Lamp switch", icon: "mdi:lightbulb" }),
            "light.living_room": s("off", undefined, { friendly_name: "Living room light" }),
            "media_player.tv": s("playing", undefined, { friendly_name: "Living room TV" }),
            "fan.bathroom": s("off", undefined, { friendly_name: "Bathroom fan" }),
            "cover.garage_gate": s("closed", undefined, { friendly_name: "Garage gate", supported_features: 11 }),
            "cover.awning": s("unknown", undefined, { friendly_name: "Awning", supported_features: 11 }),
            "cover.broken": s("unavailable", undefined, { friendly_name: "Broken cover", supported_features: 11 }),
            "cover.partial": s("open", undefined, { friendly_name: "Partial cover", supported_features: 1 }),
            "climate.bedroom": s("cool", undefined, { friendly_name: "Bedroom thermostat", hvac_modes: ["off", "cool", "heat", "dry"] }),
            "switch.heater_breaker": s("off", undefined, { friendly_name: "Heater breaker" }),
            "climate.heater": s("heat", undefined, { friendly_name: "Heater thermostat", hvac_modes: ["off", "heat"] }),
            "climate.office": s("off", undefined, { friendly_name: "Office thermostat" }),
            "climate.kona": s("off", undefined, { friendly_name: "Kona thermostat", hvac_modes: ["off", "auto"] }),
            "switch.gate_power": s("on", undefined, { friendly_name: "Gate power" }),
            "cover.gate": s("closed", undefined, { friendly_name: "Gate", supported_features: 11 }),
        };
        for (const [id, state] of Object.entries(states)) state.entity_id = id;
        (window as any).__schedule = schedule;
        window.__configureNodeDetail({
            tree, states, schedule,
            hass: { user: { is_admin: false }, formatEntityState: (stateObj: any) => `HA ${stateObj.state}`, callService: async (domain: string, service: string, data: Record<string, unknown>) => {
                window.__serviceCalls.push([domain, service, data]);
            } },
            replies: {
                "helman/get_appliances": { appliances: roster },
                "helman/get_automation_coverage": { masterEnabled: true, controllables: { boiler: { state: "active", optimizerIds: ["surplus"] } } },
                "helman/set_schedule": () => (window as any).__schedule,
                "helman/get_device_stats": null,
                "recorder/statistic_during_period": { change: 1 },
            },
        });
    }, { tree: TREE, schedule, roster: ROSTER });
    await mountSimpleCard(page, undefined, "helman-card");
    // Every device's row, not only the top three.
    await page.locator("helman-house-devices-section button.show-toggle").click();
    await expect.poll(() => page.evaluate(() => window.__deepAll(document, "helman-tree-item").length)).toBeGreaterThan(9);
}

async function openDevice(page: Page, name: string): Promise<void> {
    await page.evaluate((name) => {
        const row = window.__deepAll(document, "helman-tree-item").find((candidate) =>
            (candidate.shadowRoot?.querySelector(".deviceName")?.textContent ?? "").trim() === name);
        if (!row) throw new Error(`no row named ${name}`);
        (row.shadowRoot!.querySelector(".deviceName") as HTMLElement).click();
    }, name);
    await expect(page.locator("node-detail-device-content")).toHaveCount(1);
}

const scheduleButton = (page: Page) => page.locator("node-detail-dialog helman-detail-section[data-schedule] button").first();
const controls = (page: Page) => page.locator("helman-node-control");
const summary = (page: Page) => page.locator("node-detail-dialog helman-detail-section[data-schedule] [slot=summary]");
/** Until when a tap at the top holds, under the headline. */
const hold = (page: Page) => page.locator("node-detail-device-content [data-hold]");
const serviceCalls = (page: Page) => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service"));
const switchTile = (page: Page) => page.locator("node-detail-device-content helman-switch-tile");
/** The card's day editor, as "+ Schedule…" opens it over the detail. */
const editor = (page: Page) => page.locator("scheduling-entity-day-editor");
/** Whether the card's day editor is open, the lane it selected, and whether on that lane alone. */
const dayEditor = (page: Page) => page.evaluate(async () => {
    const host = document.querySelector("helman-card")!.shadowRoot!.querySelector("scheduling-day-editor-host") as DayEditorHost;
    await host.updateComplete;
    const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
    return { open: editor?.open === true, selected: (editor as SchedulingEntityDayEditor | null)?.snapshotDraftState().selectedLaneKey ?? null, single: editor?.single === true };
});
const writes = (page: Page) => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "helman/set_schedule").map((r) => r.slots));

async function openControl(page: Page, name: string): Promise<void> {
    await openDevice(page, name);
    await scheduleButton(page).click();
}

/** From a lane's "+ Schedule…", a manual block from now for an hour with the editor option `mode`. */
async function override(page: Page, control: ReturnType<typeof controls>, mode: string): Promise<void> {
    await control.locator("[data-add]").click();
    await editor(page).locator('.edit-panel [data-start-pick="plus_1h"]').click();
    // The option's radio is visually hidden: a reader presses its chip.
    await editor(page).locator(`.edit-panel label:has(input[value="${mode}"])`).click();
    await editor(page).locator("ha-button[slot=primaryAction]").click();
    await expect.poll(() => dayEditor(page).then((state) => state.open)).toBe(false);
}

const hour = (lanes: Record<string, object>) => ["12:00", "12:15", "12:30", "12:45"].map((time) => ({ id: `${DAY}T${time}:00+00:00`, controllables: lanes }));

test.describe("a schedulable device", () => {
    test("an unmet candidate runs nothing; + Schedule… opens the editor on the device alone and Back returns to the detail", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { boiler: auto({ on: true, conditionMet: false }) }]]));
        await openControl(page, "Boiler");
        await expect(summary(page)).toHaveText("Nothing planned");
        // One lane: the section is not titled.
        await expect(controls(page).locator("[data-lane-name]")).toHaveCount(0);
        await controls(page).locator("[data-add]").click();
        await expect.poll(() => dayEditor(page)).toEqual({ open: true, selected: "boiler", single: true });
        await expect.poll(() => editor(page).locator("ha-dialog").evaluate((dialog: any) => dialog.heading)).toBe("Schedule · Boiler");
        await expect(editor(page).locator("scheduling-entity-day-band .lane")).toHaveCount(1);
        // The device is named by the title, not again over its options.
        await expect(editor(page).locator(".edit-panel .lane-name, .edit-panel .panel-title")).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => window.history.state?.__helmanEntityScheduleDialogId)).toBeTruthy();
        await page.evaluate(() => window.history.back());
        await expect.poll(() => dayEditor(page).then((state) => state.open)).toBe(false);
        await expect(page.locator("node-detail-device-content")).toBeVisible();
    });

    test("the summary says your run now and skips the boundary where only the author changes", async ({ page }) => {
        await mount(page, plan([
            ["12:00", "14:00", { boiler: user({ on: true }) }],
            ["14:00", "17:00", { boiler: auto({ on: true }) }],
            ["17:00", "18:00", { boiler: auto({ on: false }) }],
        ]));
        await openDevice(page, "Boiler");
        await expect(summary(page)).toHaveText("Now: on, you · Next: off at 17:00");
    });

    test("an Off block of yours is your run now, and a future one is its own row you can remove", async ({ page }) => {
        await mount(page, plan([
            ["12:00", "13:00", { boiler: user({ on: false }) }],
            ["13:00", "14:00", { boiler: auto({ on: true }) }],
            ["16:00", "17:00", { boiler: user({ on: false }) }],
        ]));
        await openControl(page, "Boiler");
        await expect(summary(page)).toHaveText("Now: off, you · Next: on at 13:00");
        await expect(controls(page).locator("[data-change-row]").filter({ hasText: "16:00" })).toHaveText(/16:00\s+off You\s+×/);
    });

    test("the summary says the automation's run now without you", async ({ page }) => {
        await mount(page, plan([["12:00", "14:00", { boiler: auto({ on: true, optimizer: "appliance_runtime" }) }]]));
        await openDevice(page, "Boiler");
        await expect(summary(page)).toHaveText("Now: on · Next: off at 14:00");
    });

    test("a future run of yours is the summary's next change, never nothing planned", async ({ page }) => {
        await mount(page, plan([["16:00", "18:00", { boiler: user({ on: true }) }]]));
        await openControl(page, "Boiler");
        await expect(summary(page)).toHaveText("Next: on at 16:00");
        await expect(controls(page).locator("[data-change-row]").first()).toHaveText(/16:00\s+on You\s+×/);
        await expect(page.locator("node-detail-device-content [data-overview]")).not.toContainText("Nothing planned");
    });

    test("a climate lane's changes name its modes in words", async ({ page }) => {
        await mount(page, plan([["13:00", "14:00", { klima: auto({ mode: "heat" }) }]]));
        await openControl(page, "Klima");
        expect(await controls(page).locator("[data-change-row]").allInnerTexts()).toEqual(["13:00 Heat\nHelman's schedule", "14:00 Off\ndefault"]);
    });

    test("the summary says nothing is planned in the house roll-up's words", async ({ page }) => {
        await mount(page, plan());
        await openDevice(page, "Boiler");
        await expect(summary(page)).toHaveText("Nothing planned");
    });

    test("no top tile says who decides, what is planned now or Override", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { boiler: user({ on: true }) }]]));
        await openDevice(page, "Boiler");
        const overview = page.locator("node-detail-device-content [data-overview]");
        await expect(overview).toBeVisible();
        for (const text of ["Who decides", "Planned now", "Override"]) await expect(overview).not.toContainText(text);
    });

    test("the hold caption names the next planned change, and the tile acts outside a run", async ({ page }) => {
        await mount(page, plan([["13:00", "14:00", { boiler: auto({ on: true }) }]]));
        await openDevice(page, "Boiler");
        await expect(hold(page)).toHaveText(/^A tap acts now and holds until the next planned change at \d{1,2}[:.]\d{2}\.$/);
        await switchTile(page).locator("button").click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "switch", service: "turn_on", service_data: { entity_id: "switch.boiler" } },
        ]);
    });

    test("a run of yours in progress locks the tile until it ends, pointing to the Schedule section", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { boiler: user({ on: true }) }]]));
        await openDevice(page, "Boiler");
        await expect(switchTile(page).locator("button")).toBeDisabled();
        await expect(hold(page)).toHaveText(/^Set by the plan until \d{1,2}[:.]\d{2}\. To change it, use the Schedule section below\.$/);
    });

    test("a planned climate run locks the tile and the mode tiles", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { klima: auto({ mode: "heat" }) }]]));
        await openDevice(page, "Klima");
        await expect(switchTile(page).locator("button")).toBeDisabled();
        const modes = page.locator("node-detail-device-content [data-climate-modes] button");
        await expect(modes).toHaveCount(2);
        for (const button of await modes.all()) await expect(button).toBeDisabled();
        await expect(hold(page)).toHaveAttribute("data-locked", "");
    });

    test("an unmet climate candidate in progress locks nothing", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { klima: auto({ mode: "heat", conditionMet: false }) }]]));
        await openDevice(page, "Klima");
        const modes = page.locator("node-detail-device-content [data-climate-modes] button");
        await expect(modes).toHaveCount(2);
        await expect(switchTile(page).locator("button")).toBeEnabled();
        for (const button of await modes.all()) await expect(button).toBeEnabled();
        await expect(hold(page)).not.toHaveAttribute("data-locked");
    });

    test("a breaker whose subdevices run by the plan stays switchable", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { "pump-a": auto({ on: true }) }]]));
        await openDevice(page, "Pumps");
        await expect(switchTile(page).locator("button")).toBeEnabled();
    });

    test("the hold caption omits the time when no change is planned", async ({ page }) => {
        await mount(page, plan());
        await openDevice(page, "Boiler");
        await expect(hold(page)).toHaveText("A tap acts now and holds until the next planned change.");
    });

    test("the header button opens the device's control entity in Home Assistant", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Boiler");
        await page.locator("node-detail-dialog [data-more-info]").click();
        expect(await page.evaluate(() => window.__moreInfo)).toEqual(["switch.boiler"]);
    });

    test("the dialog is named by its visible slotted title", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Boiler");
        const title = page.locator('node-detail-dialog [slot="headerTitle"]');
        await expect(title).toHaveAttribute("id", "node-detail-dialog-title");
        await expect(title).toContainText("Boiler");
        await expect.poll(() => page.locator("node-detail-dialog ha-dialog").evaluate((dialog: any) => dialog.ariaLabelledBy)).toBe("node-detail-dialog-title");
    });

    test("a generic device's override writes its own lane and keeps another lane's user action", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { klima: user({ mode: "cool" }) }]]));
        await openDevice(page, "Boiler");
        await expect(switchTile(page)).toHaveCount(1);
        await scheduleButton(page).click();
        await expect(controls(page)).toHaveCount(1);
        await expect(controls(page).locator("[data-control]")).toHaveAttribute("data-control", "boiler");

        await override(page, controls(page), "on");
        expect(await writes(page)).toEqual([hour({ boiler: { on: true }, klima: { mode: "cool" } })]);
    });

    test("a climate device's override writes the climate lane through the climate editor", async ({ page }) => {
        await mount(page, plan([["12:00", "12:30", { boiler: user({ on: true }) }]]));
        await openControl(page, "Klima");
        await expect(controls(page).locator("[data-control]")).toHaveAttribute("data-control", "klima");
        await override(page, controls(page), "heat");
        expect(await writes(page)).toEqual([[
            ...hour({ boiler: { on: true }, klima: { mode: "heat" } }).slice(0, 2),
            ...hour({ klima: { mode: "heat" } }).slice(2),
        ]]);
    });

    test("a schedulable climate device switches on into a mode from its tile, its modes as a row", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Klima");
        await expect(switchTile(page)).toHaveCount(1);
        await expect(switchTile(page).locator("button")).toContainText("off");
        const modes = page.locator("node-detail-device-content [data-climate-modes]");
        await expect(modes.locator("button")).toHaveText(["Heat", "Cool"]);
        // Never seen in a mode: a tap does not guess one, it opens Home Assistant's details.
        await switchTile(page).locator("button").click();
        expect(await page.evaluate(() => window.__moreInfo)).toEqual(["climate.klima"]);
        await modes.locator("button[data-option=cool]").click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "climate", service: "set_hvac_mode", service_data: { entity_id: "climate.klima", hvac_mode: "cool" } },
        ]);
        await page.locator("node-detail-dialog [data-more-info]").click();
        expect(await page.evaluate(() => window.__moreInfo)).toEqual(["climate.klima", "climate.klima"]);
    });

    test("a meter shared by two controllables has two independent controls in tree order", async ({ page }) => {
        await mount(page, plan([["12:00", "13:00", { "pump-a": user({ on: true }) }]]));
        await openControl(page, "Pumps");
        await expect(controls(page)).toHaveCount(2);
        // The breaker's switch is on Overview, separate from its lanes.
        await expect(controls(page).locator("[data-lane-name]")).toHaveText(["Pump A", "Pump B"]);
        await expect(controls(page).nth(0).locator("[data-manual-now] .when")).toHaveText("until 13:00");
        await expect(controls(page).nth(0).locator("[data-return]")).toBeVisible();
        await expect(controls(page).nth(1).locator("[data-return]")).toHaveCount(0);

        await override(page, controls(page).nth(1), "off");
        expect(await writes(page)).toEqual([hour({ "pump-a": { on: true }, "pump-b": { on: false } })]);
    });

    test("each lane's + Schedule… opens the day editor on its own lane", async ({ page }) => {
        await mount(page, plan());
        await openControl(page, "Pumps");
        for (const [index, lane] of [[0, "pump-a"], [1, "pump-b"]] as const) {
            await controls(page).nth(index).locator("[data-add]").click();
            await expect.poll(() => dayEditor(page)).toEqual({ open: true, selected: lane, single: true });
            await page.evaluate(() => window.history.back());
            await expect.poll(() => dayEditor(page).then((state) => state.open)).toBe(false);
        }
    });

    test("a lane whose actions cannot be authored is shown with why, and cannot be overridden", async ({ page }) => {
        await mount(page);
        await openControl(page, "Legacy");
        await expect(controls(page).locator("[data-control]")).toHaveAttribute("data-control", "legacy");
        await expect(controls(page).locator("[data-unsupported]")).toBeVisible();
        await expect(controls(page).locator("[data-add]")).toBeDisabled();
    });
});

test.describe("direct control tiles", () => {
    test("switch tile toggles and opens more-info on hold", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Lamp");
        const tile = switchTile(page).locator("button");
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service").length)).toBe(1);
        await tile.hover();
        await page.mouse.down();
        // Past the tile's 500 ms hold, on the page's clock.
        await page.clock.runFor(550);
        await page.mouse.up();
        expect(await page.evaluate(() => window.__moreInfo)).toContain("switch.lamp");
    });

    test("switch-only state updates reach the open tile and change its next toggle", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Lamp");
        const tile = switchTile(page).locator("button");
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await page.evaluate(() => {
            const card = document.querySelector("helman-card") as EnergyCard;
            card.hass = { ...window.__NodeDetailHass, states: {
                ...window.__NodeDetailHass.states,
                "switch.lamp": { ...window.__NodeDetailHass.states["switch.lamp"], state: "off" },
            } };
        });
        await expect(tile).toHaveAttribute("aria-pressed", "false");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.find((r) => r.type === "call_service")?.service)).toBe("turn_on");
    });

    test("light control uses the light domain for both toggle directions", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Living Light");
        const tile = switchTile(page).locator("button");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service"))).toEqual([
            { type: "call_service", domain: "light", service: "turn_on", service_data: { entity_id: "light.living_room" } },
        ]);
        await page.evaluate(() => {
            const card = document.querySelector("helman-card") as EnergyCard;
            card.hass = { ...window.__NodeDetailHass, states: {
                ...window.__NodeDetailHass.states,
                "light.living_room": { ...window.__NodeDetailHass.states["light.living_room"], state: "on" },
            } };
        });
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service").map((r) => [r.domain, r.service]))).toEqual([
            ["light", "turn_on"], ["light", "turn_off"],
        ]);
    });

    test("media_player control in playing state renders as on and clicking calls turn_off", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Living TV");
        const tile = switchTile(page).locator("button");
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service"))).toEqual([
            { type: "call_service", domain: "media_player", service: "turn_off", service_data: { entity_id: "media_player.tv" } },
        ]);
    });

    test("climate tile switches to its stop mode, opens more-info on hold, and a passive meter has no Schedule", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Bedroom AC");
        const tile = switchTile(page).locator("button");
        await tile.click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "climate", service: "set_hvac_mode", service_data: { entity_id: "climate.bedroom", hvac_mode: "off" } },
        ]);
        await tile.hover();
        await page.mouse.down();
        // Past the tile's 500 ms hold, on the page's clock.
        await page.clock.runFor(550);
        await page.mouse.up();
        expect(await page.evaluate(() => window.__moreInfo)).toContain("climate.bedroom");
        await openDevice(page, "Meter");
        await expect(scheduleButton(page)).toHaveCount(0);
    });

    test("climate-only state updates reach the tile", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Bedroom AC");
        const tile = switchTile(page).locator("button");
        await expect(tile).toContainText("HA cool");
        await page.evaluate(() => {
            const card = document.querySelector("helman-card") as EnergyCard;
            card.hass = { ...window.__NodeDetailHass, states: {
                ...window.__NodeDetailHass.states,
                "climate.bedroom": { ...window.__NodeDetailHass.states["climate.bedroom"], state: "heat" },
            } };
        });
        await expect(tile).toContainText("HA heat");
    });

    const setState = (page: Page, entityId: string, state: string) => page.evaluate(({ entityId, state }) => {
        const card = document.querySelector("helman-card") as EnergyCard;
        window.__NodeDetailHass = { ...window.__NodeDetailHass, states: {
            ...window.__NodeDetailHass.states,
            [entityId]: { ...window.__NodeDetailHass.states[entityId], state },
        } };
        card.hass = window.__NodeDetailHass;
    }, { entityId, state });

    test("a climate tile turned off turns on again in the mode it was last seen in, and reads off as a state", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Bedroom AC");
        const tile = switchTile(page).locator("button");
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await setState(page, "climate.bedroom", "off");
        await expect(tile).toHaveText("off");
        await expect(tile).toHaveAttribute("aria-pressed", "false");
        await tile.click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "climate", service: "set_hvac_mode", service_data: { entity_id: "climate.bedroom", hvac_mode: "cool" } },
        ]);
    });

    test("a climate in a mode Helman does not schedule is lit, named by Home Assistant, and a tap while off opens its details", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Kona AC");
        const tile = switchTile(page).locator("button");
        await expect(tile).toHaveAttribute("aria-pressed", "false");
        await tile.click();
        expect(await page.evaluate(() => window.__moreInfo)).toEqual(["climate.kona"]);
        await setState(page, "climate.kona", "auto");
        await expect(tile).toHaveText("HA auto");
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await tile.click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "climate", service: "set_hvac_mode", service_data: { entity_id: "climate.kona", hvac_mode: "off" } },
        ]);
    });

    test("the header button of a device with a switch and a thermostat opens the thermostat, where its temperature is", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Heater");
        await page.locator("node-detail-dialog [data-more-info]").click();
        expect(await page.evaluate(() => window.__moreInfo)).toEqual(["climate.heater"]);
    });

    test("a device with switch and climate controls has the switch as its tile and the modes as its row", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Heater");
        await expect(switchTile(page)).toHaveCount(1);
        expect(await switchTile(page).evaluate((tile: any) => tile.entityId)).toBe("switch.heater_breaker");
        await expect.poll(() => page.evaluate(() => {
            const watched = (document.querySelector("helman-card") as unknown as EnergyCard).cardState.watchedEntityIds;
            return watched.has("switch.heater_breaker") && watched.has("climate.heater");
        })).toBe(true);
        // The breaker is off: a mode pick sets the mode and turns the device on.
        await page.locator("node-detail-device-content [data-climate-modes] button[data-option=heat]").click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "switch", service: "turn_on", service_data: { entity_id: "switch.heater_breaker" } },
        ]);
    });

    test("fan control uses the fan domain for both toggle directions", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Bath Fan");
        const tile = switchTile(page).locator("button");
        await expect(tile).toHaveAttribute("aria-pressed", "false");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service"))).toEqual([
            { type: "call_service", domain: "fan", service: "turn_on", service_data: { entity_id: "fan.bathroom" } },
        ]);
        await page.evaluate(() => {
            const card = document.querySelector("helman-card") as EnergyCard;
            card.hass = { ...window.__NodeDetailHass, states: {
                ...window.__NodeDetailHass.states,
                "fan.bathroom": { ...window.__NodeDetailHass.states["fan.bathroom"], state: "on" },
            } };
        });
        await expect(tile).toHaveAttribute("aria-pressed", "true");
        await tile.click();
        await expect.poll(() => page.evaluate(() => window.__NodeDetailRequests.filter((r) => r.type === "call_service").map((r) => [r.domain, r.service]))).toEqual([
            ["fan", "turn_on"], ["fan", "turn_off"],
        ]);
    });

    const coverTile = (page: Page) => switchTile(page).locator("button");
    const setCover = (page: Page, entityId: string, state: string) => page.evaluate(({ entityId, state }) => {
        const card = document.querySelector("helman-card") as EnergyCard;
        card.hass = { ...window.__NodeDetailHass, states: {
            ...window.__NodeDetailHass.states,
            [entityId]: { ...window.__NodeDetailHass.states[entityId], state },
        } };
    }, { entityId, state });

    test("a cover's tile opens it, stops it while it moves and closes it when open", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Garage Gate");
        await expect(coverTile(page)).toContainText("closed");
        await expect(page.locator("node-detail-device-content [data-hold]")).toHaveCount(0);
        await coverTile(page).click();
        await setCover(page, "cover.garage_gate", "opening");
        await expect(coverTile(page)).toContainText("opening");
        await coverTile(page).click();
        await setCover(page, "cover.garage_gate", "open");
        await expect(coverTile(page)).toHaveAttribute("aria-pressed", "true");
        await coverTile(page).click();
        await expect.poll(() => serviceCalls(page).then((calls) => calls.map((call) => call.service))).toEqual(["open_cover", "stop_cover", "close_cover"]);
    });

    test("a cover's tile does only what its features support", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Partial Cover");
        // Open, and it cannot close.
        // A tap sends its call from the click itself, so none has gone out by now.
        await coverTile(page).click();
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("an unknown cover state opens Home Assistant's details rather than guess a direction", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Awning");
        await expect(coverTile(page)).toContainText("unknown");
        await coverTile(page).click();
        expect(await page.evaluate(() => window.__moreInfo)).toEqual(["cover.awning"]);
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("a device with a switch and a cover keeps a tile for each", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Gate");
        await expect(switchTile(page)).toHaveCount(2);
        const cover = page.locator("node-detail-device-content helman-switch-tile[data-cover-tile] button");
        await expect(cover).toContainText("closed");
        await cover.click();
        await expect.poll(() => serviceCalls(page)).toEqual([
            { type: "call_service", domain: "cover", service: "open_cover", service_data: { entity_id: "cover.gate" } },
        ]);
    });

    test("an unavailable cover cannot be commanded", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Broken Cover");
        // A tap sends its call from the click itself, so none has gone out by now.
        await coverTile(page).click();
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("a refused tap says why", async ({ page }) => {
        await mount(page);
        await openDevice(page, "Garage Gate");
        await page.evaluate(() => {
            (window as any).__notifications = [];
            window.addEventListener("hass-notification", (event) => (window as any).__notifications.push((event as CustomEvent).detail.message));
            const hass = window.__NodeDetailHass;
            const orig = hass.callWS;
            hass.callWS = (req: any) => req.type === "call_service" && req.domain === "cover" ? Promise.reject(new Error("Cover jammed")) : orig(req);
            (document.querySelector("helman-card") as EnergyCard).hass = { ...hass };
        });
        await coverTile(page).click();
        await expect.poll(() => page.evaluate(() => (window as any).__notifications)).toEqual(["Cover jammed"]);
    });
});
