import type { DayEditor, DayBand } from "./support/elements";
import type { SchedulingEntityDayBand as EntityDayBand } from "../cards/shared/schedule/components/scheduling-entity-day-band";
import type { SchedulingEntityDayEditor as EntityDayEditor } from "../cards/shared/schedule/dialogs/scheduling-entity-day-editor";
import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { expectTimeEnd, hourTile, minuteButton, openTimeEnd, pickTime, readPickedRange, timeEnd } from "./support/time-picker";

/**
 * The single-entity day editor, end to end through its own DOM.
 *
 * The contract worth pinning is the translation between the two vocabularies:
 * the user edits *blocks* ("run the boiler 17:00-21:00") while the schedule
 * stores *slots*. These tests drive the dialog the way a person does -- pick a
 * block, move its edge, save -- and assert on the slot patches that come out,
 * which is the only place a mistranslation would be visible.
 */

const DAY_ONE = "2026-07-24";
const DAY_TWO = "2026-07-25";
/** Mid-morning on day one: 05:00-07:00 is behind it, 17:00-19:00 ahead. */
const NOW_MS = Date.parse(`${DAY_ONE}T10:30:00Z`);

async function loadCardBundle(page: Page): Promise<void> {
    // Save reads the wall clock, not the injected `nowMs`, because that is the
    // clock the backend validates the patch against. Pin it to the same
    // fictional morning the fixture is built around, or every drafted slot is
    // long elapsed by the time the press lands.
    await page.clock.setFixedTime(NOW_MS);
    await loadBundle(page, "scheduling-entity-day-editor");
}

/**
 * Two days of hourly slots with the boiler already scheduled twice: a past run
 * the automation owns and an evening run the user owns.
 */
type DeviceKind = "boiler" | "charger" | "heater" | "inverter";
interface FixtureRun { fromMs: number; toMs: number; action: object; setBy: "user" | "automation" }

async function mountEditor(
    page: Page,
    options: {
        neighbour?: boolean;
        /** A run at 20:00-22:00 as well, leaving a single free slot at 19:00. */
        oneSlotGap?: boolean;
        /** A manual "off" at 21:00-22:00: a neighbour with a different action. */
        offNeighbour?: boolean;
        /** Half-hour slots and a single 16:00-17:00 run, so a default-length
         *  block spans a slot boundary rather than sitting on one. */
        halfHourSlots?: boolean;
        /** A run on day one's last hour, so day two opens against a neighbour
         *  that ends exactly at its midnight. */
        acrossMidnight?: boolean;
        /** A manual run from 22:00 on day one to 02:00 on day two. */
        overMidnight?: boolean;
        straddling?: boolean;
        futureAutomation?: boolean;
        multiLane?: boolean;
        /** Hand the editor a backend that answers the explanation query. */
        explainable?: boolean;
        /** Today as the backend serves it: elapsed slots pruned, then padded
         *  back to midnight by the card, with forecast for those hours. */
        pruned?: boolean;
        /** The forecast horizon stops at 13:00 on day two. */
        shortHorizon?: boolean;
        /** No day two at all: the horizon ends at day one's midnight. */
        oneDay?: boolean;
        /** Runs laid over the fixture's own, on the edited lane. */
        runs?: FixtureRun[];
        /** Edit this kind of device's lane instead of the boiler's. */
        device?: DeviceKind;
    } = {},
): Promise<void> {
    await page.evaluate(({ dayOne, dayTwo, nowMs, neighbour, offNeighbour, oneSlotGap, halfHourSlots, acrossMidnight, overMidnight, straddling, futureAutomation, multiLane, pruned, explainable, shortHorizon, oneDay, runs, device }) => {
        const stepMs = halfHourSlots ? 1_800_000 : 3_600_000;
        const buildSlot = (dayKey: string, index: number) => {
            const startMs = Date.parse(`${dayKey}T00:00:00Z`) + index * stepMs;
            const endMs = startMs + stepMs;
            const label = (ms: number) => new Date(ms).toISOString().slice(11, 16);
            return {
                id: new Date(startMs).toISOString(),
                index,
                startMs,
                endMs,
                dayKey,
                timeLabel: label(startMs),
                endLabel: label(endMs),
                rangeLabel: `${label(startMs)}–${label(endMs)}`,
                assignments: {} as Record<string, unknown>,
                runtime: null,
                isCurrent: startMs <= nowMs && endMs > nowMs,
            };
        };

        const perDay = halfHourSlots ? 48 : 24;
        const slots = [
            ...Array.from({ length: perDay }, (_unused, index) => buildSlot(dayOne, index)),
            ...Array.from({ length: oneDay ? 0 : shortHorizon ? 13 : perDay }, (_unused, index) => buildSlot(dayTwo, index)),
        ];
        for (const slot of slots) {
            if (overMidnight && (slot.dayKey === dayOne ? slot.index >= 22 : slot.index < 2)) {
                slot.assignments.boiler = { action: { on: true }, setBy: "user" };
            }
            if (slot.dayKey !== dayOne) {
                continue;
            }

            // Half-hour days carry one run and nothing else: they are there for
            // the block that spans a boundary, not for the fixture's cast.
            if (halfHourSlots) {
                if (slot.startMs >= Date.parse(`${dayOne}T16:00:00Z`)
                    && slot.startMs < Date.parse(`${dayOne}T17:00:00Z`)) {
                    slot.assignments.boiler = { action: { on: true }, setBy: "user" };
                }

                continue;
            }

            const hour = slot.index;
            if (hour === 5 || hour === 6) {
                slot.assignments.boiler = { action: { on: true }, setBy: "automation" };
            }
            if (hour === 17 || hour === 18) {
                slot.assignments.boiler = { action: { on: true }, setBy: "user" };
            }
            if (futureAutomation && hour === 13) {
                slot.assignments.boiler = { action: { on: true }, setBy: "automation" };
            }
            if (straddling && hour >= 8 && hour <= 11) {
                slot.assignments.boiler = { action: { on: true }, setBy: "user" };
            }
            if (multiLane && hour === 20) {
                slot.assignments.inverter = { action: { kind: "stop_charging" }, setBy: "automation" };
            }
            if (multiLane && hour === 21) {
                // Same tone as the run before it, different action: only the
                // icon says they are not one run.
                slot.assignments.inverter = { action: { kind: "stop_export" }, setBy: "automation" };
            }
            if (neighbour && hour === 21) {
                slot.assignments.boiler = { action: { on: true }, setBy: "user" };
            }
            if (offNeighbour && hour === 21) {
                slot.assignments.boiler = { action: { on: false }, setBy: "user" };
            }
            if (oneSlotGap && (hour === 20 || hour === 21)) {
                slot.assignments.boiler = { action: { on: true }, setBy: "user" };
            }
            if (acrossMidnight && hour === 23) {
                slot.assignments.boiler = { action: { on: true }, setBy: "user" };
            }
        }

        for (const { fromMs, toMs, action, setBy } of runs) {
            for (const slot of slots.filter(({ startMs }) => startMs >= fromMs && startMs < toMs)) {
                slot.assignments[device] = { action, setBy };
            }
        }

        const saved: unknown[] = [];
        (window as unknown as { savedPatches: unknown[] }).savedPatches = saved;
        document.addEventListener("entity-schedule-save", (event) => {
            saved.push((event as CustomEvent).detail.patches);
        });

        const boiler = {
            id: "boiler",
            name: "Boiler",
            kind: "generic",
            primaryEntityId: "switch.boiler",
            supportsAuthoring: true,
            normalState: "off",
            metadata: { icon: "mdi:water-boiler", scheduleCapabilities: { onOffToggle: true } },
            controls: { switch: { entityId: "switch.boiler" } },
        };
        const pump = {
            ...boiler,
            id: "pump",
            name: "Pump",
            primaryEntityId: "switch.pump",
            metadata: { ...boiler.metadata, icon: "mdi:pump" },
            controls: { switch: { entityId: "switch.pump" } },
        };

        const charger = {
            ...boiler,
            id: "charger",
            name: "Charger",
            kind: "ev_charger",
            metadata: { icon: "mdi:ev-station", scheduleCapabilities: {
                requiresVehicleSelection: true, useModes: ["ECO", "Fast"], ecoGears: ["green", "solar"],
            } },
            vehicles: ["a", "b"].map((car) => ({
                id: `car-${car}`, name: `Car ${car.toUpperCase()}`, metadata: { batteryCapacityKwh: 60 },
            })),
        };
        const heater = {
            ...boiler,
            id: "heater",
            name: "Heater",
            kind: "climate",
            metadata: { icon: "mdi:radiator", scheduleCapabilities: { modes: ["heat", "cool"] } },
        };
        const edited = { boiler, charger, heater, inverter: null }[device];

        // The fixture's appliances, lanes and slots are loose literals, not the DTOs.
        const el = document.createElement("scheduling-entity-day-editor") as any;
        el.localize = (key: string) => key;
        el.target = device;
        el.appliance = edited;
        el.lanes = [{
            key: device, target: device, name: edited?.name ?? "Inverter", icon: edited?.metadata.icon ?? "mdi:solar-power",
            appliance: edited, isAvailable: true, actualSlots: [],
        }];
        if (multiLane) {
            el.lanes = [
                {
                    key: "inverter",
                    target: "inverter",
                    name: "Inverter",
                    icon: "mdi:solar-power",
                    appliance: null,
                    isAvailable: true,
                    actualSlots: [],
                },
                {
                    key: "boiler",
                    target: "boiler",
                    name: "Boiler",
                    icon: "mdi:water-boiler",
                    appliance: boiler,
                    isAvailable: true,
                    actualSlots: [],
                },
                {
                    key: "pump",
                    target: "pump",
                    name: "Pump",
                    icon: "mdi:pump",
                    appliance: pump,
                    isAvailable: false,
                    actualSlots: [],
                },
            ];
            // The boiler really ran 07:00-09:00, and the inverter charged for
            // half of 09:00 before stopping.
            el.lanes[1].actualSlots = [7, 8].map((hour) => ({
                startMs: Date.parse(`${dayOne}T0${hour}:00:00Z`),
                endMs: Date.parse(`${dayOne}T0${hour + 1}:00:00Z`),
                action: { on: true },
                ratio: 1,
            }));
            el.lanes[0].actualSlots = [{
                startMs: Date.parse(`${dayOne}T09:00:00Z`),
                endMs: Date.parse(`${dayOne}T10:00:00Z`),
                action: { kind: "charge_to_target_soc" },
                ratio: 0.5,
            }];
        }
        if (pruned) {
            const elapsed = slots.filter((slot) => slot.dayKey === dayOne && slot.endMs <= nowMs);
            for (const slot of elapsed) {
                slot.id = `elapsed:${new Date(slot.startMs).toISOString()}`;
                slot.assignments = {};
            }
            el.forecastPoints = new Map(slots.map((slot) => [
                slot.id,
                { socPct: 40 + (slot.index % 12) * 4, solarWh: slot.index * 90, price: 2.45 },
            ]));
            el.priceUnit = "CZK/kWh";
        }

        if (explainable) {
            // One condition record per lane, over the day's own slot ids --
            // which is what the band presses hand back. The pump has none at
            // all, which is what drops it out of Explain mode.
            const slotIds = slots
                .filter((slot) => slot.dayKey === dayOne)
                .map((slot) => slot.id);
            const optimizer = (id: string, kind: string, verdict: string, state: string) => ({
                optimizerId: id,
                kind,
                phase: 2,
                status: "ok",
                conditions: [{ key: "max_run_price", operator: "≤" }],
                slots: slotIds.map((slotId) => ({
                    slotId,
                    runAt: `${dayOne}T20:15:00Z`,
                    verdict,
                    ...(state === "true" ? { matchedGroupIndex: 0 } : {}),
                    groups: [{
                        index: 0,
                        label: "",
                        paramsSource: "slot_matched",
                        params: { max_price: 2 },
                        customResults: [],
                        conditions: [{
                            key: "max_run_price",
                            scope: "slot",
                            state,
                            value: 2,
                        }],
                    }],
                    gates: [],
                })),
            });
            const payloads: Record<string, unknown> = {
                "boiler": {
                    controllableId: "boiler",
                    date: dayOne,
                    slotIds,
                    optimizers: [
                        optimizer("appliance_runtime:boiler", "appliance_runtime", "execute", "true"),
                        optimizer("charge_hold", "charge_hold", "skip", "false"),
                    ],
                },
                inverter: {
                    controllableId: "inverter",
                    date: dayOne,
                    slotIds,
                    optimizers: [optimizer("export_price", "export_price", "execute", "true")],
                },
                // Nothing recorded: no automation ever touched this lane.
                "pump": null,
            };
            el.hass = {
                config: { time_zone: "UTC" },
                connection: {},
                states: {},
                callWS: window.__mockHass({
                    // Recorded for day one only; the window reaches into day
                    // two, which has nothing recorded yet.
                    "helman/get_schedule_explanation": async ({ controllable_id, date }: {
                        controllable_id: string;
                        date: string;
                    }) => {
                        return date === dayOne ? payloads[controllable_id] ?? null : null;
                    }
                }).callWS,
            };
        }

        el.slots = slots;
        el.slotMinutes = stepMs / 60_000;
        el.locale = "cs";
        el.timeZone = "UTC";
        el.nowMs = nowMs;
        el.open = true;
        document.body.appendChild(el);
    }, {
        dayOne: DAY_ONE,
        dayTwo: DAY_TWO,
        nowMs: NOW_MS,
        neighbour: options.neighbour ?? false,
        offNeighbour: options.offNeighbour ?? false,
        oneSlotGap: options.oneSlotGap ?? false,
        halfHourSlots: options.halfHourSlots ?? false,
        acrossMidnight: options.acrossMidnight ?? false,
        overMidnight: options.overMidnight ?? false,
        straddling: options.straddling ?? false,
        futureAutomation: options.futureAutomation ?? false,
        multiLane: options.multiLane ?? false,
        pruned: options.pruned ?? false,
        explainable: options.explainable ?? false,
        shortHorizon: options.shortHorizon ?? false,
        oneDay: options.oneDay ?? false,
        runs: options.runs ?? [],
        device: options.device ?? "boiler",
    });

    await page.waitForFunction(() => {
        const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
        return !!el?.shadowRoot?.querySelector("[data-add-block]");
    });
}

/** The one button a block is added with, above the lanes. */
function addButton(page: Page) {
    return page.locator("scheduling-entity-day-editor [data-add-block]");
}

/** A lane's runs on the band as `range | authorship | past | dirty`, in order. */
async function readBlocks(page: Page, laneKey = "boiler") {
    return page.evaluate((lane) => {
        const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
        const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
        return [...band.shadowRoot!.querySelectorAll(`.lane[data-lane="${lane}"] .segment:not(.actual)`)]
            .map((segment: Element) => ({
                range: /\d\d:\d\d–\d\d:\d\d/.exec(segment.getAttribute("aria-label") ?? "")?.[0] ?? "",
                authorship: /authorship-(user|automation)\b/.exec(segment.className)?.[1] ?? null,
                past: segment.classList.contains("past"),
                dirty: segment.classList.contains("dirty"),
            }));
    }, laneKey);
}

/** The block ranges alone, which is what most edits are about. */
async function readRanges(page: Page, laneKey = "boiler"): Promise<string[]> {
    return (await readBlocks(page, laneKey)).map((block) => block.range);
}

/** Whether Save is offered; `ha-button` carries the attribute the binding sets. */
async function saveDisabled(page: Page): Promise<boolean> {
    return page.evaluate(() => {
        const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
        return el.shadowRoot!.querySelector("ha-button[slot=primaryAction]")!.hasAttribute("disabled");
    });
}

/** Page x for a moment on a lane's track, defaulting to the first lane. */
async function trackPoint(
    page: Page,
    atMs: number,
    laneKey?: string,
): Promise<{ x: number; y: number }> {
    return page.evaluate(({ ms, lane }) => {
        const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
        const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
        const selector = lane === undefined ? ".track" : `.lane[data-lane="${lane}"] .track`;
        const track = band.shadowRoot!.querySelector(selector) as HTMLElement;
        const rect = track.getBoundingClientRect();
        // The band draws its window, not the whole horizon it is handed.
        const ratio = (ms - band.windowStartMs!) / (band.windowEndMs! - band.windowStartMs!);
        return { x: rect.left + ratio * rect.width, y: rect.top + rect.height / 2 };
    }, { ms: atMs, lane: laneKey });
}

/** Press a lane at a moment without moving: a tap on a block or on free track. */
async function tapAt(page: Page, atMs: number, laneKey?: string): Promise<void> {
    const point = await trackPoint(page, atMs, laneKey);
    await page.mouse.click(point.x, point.y);
}

/** Click the band's free stretch at a moment, the way "add a block here" is done. */
async function clickGapAt(page: Page, atMs: number): Promise<void> {
    await tapAt(page, atMs);
}

/** Press a lane at one moment and let go at another. */
async function dragAcross(page: Page, fromMs: number, toMs: number, laneKey?: string, offsetX = 0): Promise<void> {
    const from = await trackPoint(page, fromMs, laneKey);
    const to = await trackPoint(page, toMs, laneKey);
    await page.mouse.move(from.x + offsetX, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
}

/** A moment on day one. */
function at(hhmm: string, day = DAY_ONE): number {
    return Date.parse(`${day}T${hhmm}:00Z`);
}

/** A slot id on day one, as a patch names it. */
function slotId(hhmm: string, day = DAY_ONE): string {
    return `${day}T${hhmm}:00.000Z`;
}

async function savedPatches(page: Page) {
    return page.evaluate(() => (window as unknown as { savedPatches: any[] }).savedPatches);
}

test.describe("entity day editor", () => {
    test("generic, climate and EV action choices keep their editor labels and icons", async ({ page }) => {
        await loadCardBundle(page);
        const options = await page.evaluate(async () => {
            const generic = {
                id: "boiler", name: "Boiler", kind: "generic", supportsAuthoring: true,
                metadata: { icon: "mdi:water-boiler", scheduleCapabilities: { onOffToggle: true } },
            };
            const climate = {
                id: "heater", name: "Heater", kind: "climate", supportsAuthoring: true,
                metadata: { icon: "mdi:radiator", scheduleCapabilities: { modes: ["heat", "cool"] } },
            };
            const ev = {
                id: "charger", name: "Charger", kind: "ev_charger", supportsAuthoring: true,
                metadata: { icon: "mdi:ev-station", scheduleCapabilities: {
                    requiresVehicleSelection: false, useModes: ["Fast", "ECO"], ecoGears: ["green"],
                } },
                vehicles: [],
            };
            const result = [];
            for (const appliance of [generic, climate, ev]) {
                const editor = document.createElement("scheduling-entity-action-editor") as any;
                editor.localize = (key: string) => key;
                editor.target = appliance.id;
                editor.appliance = appliance;
                document.body.append(editor);
                await editor.updateComplete;
                const child = editor.shadowRoot.querySelector("scheduling-appliance-action-editor") as any;
                await child.updateComplete;
                result.push({
                    kind: appliance.kind,
                    options: [...child.shadowRoot.querySelectorAll(".compact-action-option")].map((option: Element) => ({
                        value: option.querySelector("input")?.getAttribute("value"),
                        label: option.querySelector("input")?.getAttribute("aria-label"),
                        icon: (option.querySelector("ha-icon") as any)?.icon,
                    })),
                });
                editor.remove();
            }
            return result;
        });
        expect(options).toEqual([
            { kind: "generic", options: [
                { value: "none", label: "scheduling.dialog.appliance.no_action", icon: "mdi:circle-outline" },
                { value: "off", label: "scheduling.dialog.appliance.turn_off", icon: "mdi:power-plug-off" },
                { value: "on", label: "scheduling.dialog.appliance.turn_on", icon: "mdi:power-plug" },
            ] },
            { kind: "climate", options: [
                { value: "none", label: "scheduling.dialog.appliance.no_action", icon: "mdi:radiator" },
                { value: "__off__", label: "scheduling.appliance.climate.mode.off", icon: "mdi:radiator" },
                { value: "heat", label: "scheduling.appliance.climate.mode.heat", icon: "mdi:radiator" },
                { value: "cool", label: "scheduling.appliance.climate.mode.cool", icon: "mdi:radiator" },
            ] },
            { kind: "ev_charger", options: [
                { value: "none", label: "scheduling.dialog.appliance.no_action", icon: "mdi:circle-outline" },
                { value: "off", label: "scheduling.dialog.appliance.no_charge", icon: "mdi:car-electric" },
                { value: "charge", label: "scheduling.dialog.appliance.charge", icon: "mdi:car-electric" },
            ] },
        ]);
    });

    test("generic, climate and EV choices emit their scheduled actions and can clear them", async ({ page }) => {
        await loadCardBundle(page);
        const actions = await page.evaluate(async () => {
            const appliances = [
                { id: "boiler", name: "Boiler", kind: "generic", supportsAuthoring: true,
                    metadata: { icon: "mdi:water-boiler", scheduleCapabilities: { onOffToggle: true } } },
                { id: "heater", name: "Heater", kind: "climate", supportsAuthoring: true,
                    metadata: { icon: "mdi:radiator", scheduleCapabilities: { modes: ["heat"] } } },
                { id: "charger", name: "Charger", kind: "ev_charger", supportsAuthoring: true,
                    metadata: { icon: "mdi:ev-station", scheduleCapabilities: {
                        requiresVehicleSelection: true, useModes: ["Fast", "ECO"], ecoGears: ["green"],
                    } }, vehicles: [{ id: "car", name: "Car" }] },
            ];
            const values = [];
            for (const appliance of appliances) {
                const editor = document.createElement("scheduling-entity-action-editor") as any;
                editor.localize = (key: string) => key;
                editor.target = appliance.id;
                editor.appliance = appliance;
                const emitted: unknown[] = [];
                editor.addEventListener("entity-action-change", (event: Event) => emitted.push((event as CustomEvent).detail));
                document.body.append(editor);
                await editor.updateComplete;
                const child = editor.shadowRoot.querySelector("scheduling-appliance-action-editor") as any;
                await child.updateComplete;
                const mode = appliance.kind === "generic" ? "on" : appliance.kind === "climate" ? "heat" : "charge";
                for (const value of [mode, "none"]) {
                    const input = child.shadowRoot.querySelector(`input[value="${value}"]`) as HTMLInputElement;
                    input.checked = true;
                    input.dispatchEvent(new Event("change", { bubbles: true }));
                    await child.updateComplete;
                }
                values.push({ kind: appliance.kind, emitted });
                editor.remove();
            }
            return values;
        });
        expect(actions).toEqual([
            { kind: "generic", emitted: [{ action: { on: true }, valid: true }, { action: null, valid: true }] },
            { kind: "climate", emitted: [{ action: { mode: "heat" }, valid: true }, { action: null, valid: true }] },
            { kind: "ev_charger", emitted: [{ action: {
                charge: true, vehicleId: "car", useMode: "Fast", ecoGear: undefined,
            }, valid: true }, { action: null, valid: true }] },
        ]);
    });

    test("EV charge details follow vehicle, mode and ECO gear selections", async ({ page }) => {
        await loadCardBundle(page);
        const actions = await page.evaluate(async () => {
            const editor = document.createElement("scheduling-entity-action-editor") as any;
            editor.localize = (key: string) => key;
            editor.target = "charger";
            editor.appliance = {
                id: "charger", name: "Charger", kind: "ev_charger", supportsAuthoring: true,
                metadata: { icon: "mdi:ev-station", scheduleCapabilities: {
                    requiresVehicleSelection: true, useModes: ["Fast", "ECO"], ecoGears: ["green", "solar"],
                } },
                vehicles: [{ id: "car-a", name: "Car A" }, { id: "car-b", name: "Car B" }],
            };
            const emitted: unknown[] = [];
            editor.addEventListener("entity-action-change", (event: Event) => emitted.push((event as CustomEvent).detail));
            document.body.append(editor);
            await editor.updateComplete;
            const child = editor.shadowRoot.querySelector("scheduling-appliance-action-editor") as any;
            await child.updateComplete;
            const charge = child.shadowRoot.querySelector('input[value="charge"]') as HTMLInputElement;
            charge.checked = true;
            charge.dispatchEvent(new Event("change", { bubbles: true }));
            await child.updateComplete;
            const selects = () => [...child.shadowRoot.querySelectorAll(".action-detail-fields select")] as HTMLSelectElement[];
            selects()[0].value = "ECO";
            selects()[0].dispatchEvent(new Event("change", { bubbles: true }));
            await child.updateComplete;
            selects()[1].value = "solar";
            selects()[1].dispatchEvent(new Event("change", { bubbles: true }));
            selects()[2].value = "car-b";
            selects()[2].dispatchEvent(new Event("change", { bubbles: true }));
            editor.remove();
            return emitted;
        });
        expect(actions).toEqual([
            { action: { charge: true, vehicleId: "car-a", useMode: "Fast", ecoGear: undefined }, valid: true },
            { action: { charge: true, vehicleId: "car-a", useMode: "ECO", ecoGear: "green" }, valid: true },
            { action: { charge: true, vehicleId: "car-a", useMode: "ECO", ecoGear: "solar" }, valid: true },
            { action: { charge: true, vehicleId: "car-b", useMode: "ECO", ecoGear: "solar" }, valid: true },
        ]);
    });
    test("takes the whole screen, and the content takes the whole dialog", async ({ page }) => {
        // A whole day on one time axis, with a decision diagram under it: both
        // are read across rather than down, and an hour has to be wide enough
        // to point at. Nothing here gains from a margin.
        await loadCardBundle(page);
        await mountEditor(page);

        const layout = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const dialog = el.shadowRoot!.querySelector("ha-dialog") as HTMLElement;
            const content = el.shadowRoot!.querySelector(".dialog-content") as HTMLElement;
            return {
                width: dialog.getAttribute("width"),
                contentWidth: getComputedStyle(content).width,
            };
        });
        expect(layout.width).toBe("full");
        // Not a width of its own: whatever the dialog hands it.
        expect(layout.contentWidth).not.toMatch(/^9\d\dpx$/);
    });

    test("merges adjacent slots into blocks, and draws nothing elapsed", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        expect(await readBlocks(page)).toEqual([
            { range: "17:00–19:00", authorship: "user", past: false, dirty: false },
        ]);
    });

    test("extending a block patches only the slots it gained", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        // Select the evening block and move its end from 19:00 to 21:00.
        await tapAt(page, at("18:00"));
        await pickTime(page, "to", at("21:00"));

        expect(await readBlocks(page)).toContainEqual(
            { range: "17:00–21:00", authorship: "user", past: false, dirty: true },
        );

        await page.locator("ha-button[slot=primaryAction]").click();

        const [patches] = await savedPatches(page);
        expect(patches.map((patch: { id: string }) => patch.id)).toEqual([slotId("19:00"), slotId("20:00")]);
        expect(patches[0].controllables.boiler).toEqual({ on: true });
    });

    /**
     * A saved manual block that is deleted is freed rather than handed to
     * anything: the slots are drafted empty, the band draws the stretch
     * dashed, and the automation re-plans it after Save.
     */
    test("deleting a saved manual block drafts its slots empty", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await tapAt(page, at("18:00"));
        await page.locator(".edit-panel [data-delete]").click();
        expect(await readRanges(page)).toEqual([]);
        await expect(page.locator("scheduling-entity-day-band .freed")).toHaveCount(1);

        await page.locator("ha-button[slot=primaryAction]").click();

        const [patches] = await savedPatches(page);
        expect(patches).toEqual([
            { id: slotId("17:00"), controllables: {} },
            { id: slotId("18:00"), controllables: {} },
        ]);
    });

    /**
     * Manual always wins: a paint across the automation's run replaces it,
     * and the slot whose action the paint repeats is still claimed -- holding
     * "on" over the automation's "on" is the user saying "this is mine".
     */
    test("painting across an automation block makes it manual and claims its slots", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { futureAutomation: true });

        await dragAcross(page, at("12:30"), at("14:30"));

        expect(await readBlocks(page)).toContainEqual(
            { range: "12:00–15:00", authorship: "user", past: false, dirty: true },
        );
        expect(await readPickedRange(page)).toBe(`${at("12:00")}|${at("15:00")}`);

        await page.locator("ha-button[slot=primaryAction]").click();
        const [patches] = await savedPatches(page);
        expect(patches).toEqual([
            { id: slotId("12:00"), controllables: { boiler: { on: true } } },
            { id: slotId("13:00"), controllables: { boiler: { on: true } } },
            { id: slotId("14:00"), controllables: { boiler: { on: true } } },
        ]);
    });

    test("deleting a block painted over the automation brings its run back", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { futureAutomation: true });

        await dragAcross(page, at("12:30"), at("14:30"));
        await page.locator(".edit-panel [data-delete]").click();

        expect(await readBlocks(page)).toContainEqual(
            { range: "13:00–14:00", authorship: "automation", past: false, dirty: false },
        );
        await expect(page.locator("scheduling-entity-day-band .freed")).toHaveCount(0);
        expect(await saveDisabled(page)).toBe(true);
    });

    /**
     * An automation run is read-only: all it offers is to be overridden, and
     * the override is a manual block over the run with the run's own action --
     * a change Save has to send even though no action changed.
     */
    test("overriding an automation run claims it even with its action unchanged", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { futureAutomation: true });

        await tapAt(page, at("13:30"));
        const panel = page.locator("scheduling-entity-day-editor .edit-panel");
        await expect(panel.locator(".authorship-badge.automation")).toHaveCount(1);
        await expect(panel.locator("scheduling-entity-action-editor")).toHaveCount(0);
        expect(await saveDisabled(page)).toBe(true);

        await panel.locator("[data-override]").click();
        await expect(panel.locator(".authorship-badge.user")).toHaveCount(1);
        expect(await readPickedRange(page)).toBe(`${at("13:00")}|${at("14:00")}`);
        expect(await saveDisabled(page)).toBe(false);

        await page.locator("ha-button[slot=primaryAction]").click();
        const [patches] = await savedPatches(page);
        expect(patches).toEqual([{ id: slotId("13:00"), controllables: { boiler: { on: true } } }]);
    });

    test("automation blocks cannot be dragged, only painted over", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { futureAutomation: true });

        // From the middle of the 13:00 run three hours right: the run stays
        // where it is and a manual range is painted from it instead.
        await dragAcross(page, at("13:30"), at("16:30"));

        expect(await readBlocks(page)).toEqual([
            { range: "13:00–17:00", authorship: "user", past: false, dirty: true },
            { range: "17:00–19:00", authorship: "user", past: false, dirty: false },
        ]);
        await expect(page.locator("scheduling-entity-day-band .segment.authorship-automation .handle"))
            .toHaveCount(0);
    });

    test("tapping the selected block again deselects it", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await tapAt(page, at("18:00"));
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("19:00")}`);

        await tapAt(page, at("18:00"));
        expect(await readPickedRange(page)).toBeNull();
        await expect(page.locator("scheduling-entity-day-editor .edit-panel")).toHaveCount(0);
    });

    test("moving a manual block onto another replaces what it lands on", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { offNeighbour: true });

        // 17:00-19:00 "on" three hours right, over the 21:00 "off".
        await dragAcross(page, at("18:00"), at("21:00"));
        expect(await readRanges(page)).toEqual(["20:00–22:00"]);

        await page.locator("ha-button[slot=primaryAction]").click();
        const [patches] = await savedPatches(page);
        expect(patches).toEqual([
            { id: slotId("17:00"), controllables: {} },
            { id: slotId("18:00"), controllables: {} },
            { id: slotId("20:00"), controllables: { boiler: { on: true } } },
            { id: slotId("21:00"), controllables: { boiler: { on: true } } },
        ]);
    });

    test("the From picker carries a block over its neighbour and replaces it", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { offNeighbour: true });

        await tapAt(page, at("18:00"));
        await pickTime(page, "from", at("20:00"));

        // 20:00 + the block's two hours reaches 22:00, through the "off".
        expect(await readPickedRange(page)).toBe(`${at("20:00")}|${at("22:00")}`);
        expect(await readRanges(page)).toEqual(["20:00–22:00"]);
    });

    test("Replaces lists what End of day takes over", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { offNeighbour: true });

        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "to");
        await page.locator('.edit-panel [data-pick="end_of_day"]').click();
        await expect(page.locator(".edit-panel .replaced-run")).toHaveCount(1);
    });

    /** Hourly import prices over both days: 3 inside the hours given, counted from day one's midnight, 1 outside. */
    async function setImportPrices(page: Page, fromHour: number, toHour: number): Promise<void> {
        await page.evaluate(({ dayOne, fromHour, toHour }) => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const start = Date.parse(dayOne + "T00:00:00Z");
            el.importPricePoints = Array.from({ length: 48 }, (_unused, hour) => ({
                timestamp: new Date(start + hour * 3_600_000).toISOString(),
                value: hour >= fromHour && hour < toHour ? 3 : 1,
            }));
        }, { dayOne: DAY_ONE, fromHour, toHour });
    }

    test("each end offers its own shortcuts and choosing one sets the time and advances or closes the picker", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        // 3 from 13:00 to 06:00 next morning: the same price repeated at every hour is no change.
        await setImportPrices(page, 13, 30);
        await tapAt(page, at("18:00"));

        for (const { end, picks } of [
            { end: "from", picks: [
                { key: "now", time: "", range: [at("10:00"), at("19:00")] },
                { key: "price_change", time: " pá 13:00", range: [at("13:00"), at("19:00")] },
            ] },
            { end: "to", picks: [
                { key: "end_of_day", time: "", range: [at("13:00"), at("00:00", DAY_TWO)] },
                { key: "price_change", time: " so 06:00", range: [at("13:00"), at("06:00", DAY_TWO)] },
                { key: "next_change", time: " pá 17:00", range: [at("13:00"), at("17:00")] },
            ] },
        ] as const) {
            await openTimeEnd(page, end);
            await expect(page.locator(".edit-panel [data-pick]"))
                .toHaveText(picks.map(({ key, time }) => `scheduling.entity_editor.pick.${key}${time}`));
            for (const { key, range } of picks) {
                const pick = page.locator(`.edit-panel [data-pick="${key}"]`);
                await pick.click();
                await expectTimeEnd(page, end === "from" ? "to" : null);
                expect(await readPickedRange(page)).toBe(range.join("|"));
                await timeEnd(page, end).click();
                await expect(pick).toHaveAttribute("aria-pressed", "true");
            }
        }
    });

    test("a price change is no shortcut of its own when another is at the same time", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        // The price changes at 19:00, where the saved plan does too.
        await setImportPrices(page, 19, 48);

        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "to");
        await expect(page.locator('.edit-panel [data-pick="next_change"]')).toHaveCount(1);
        await expect(page.locator('.edit-panel [data-pick="price_change"]')).toHaveCount(0);
    });

    test("Add opens on From and every From hour advances to Until for new and existing blocks", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await addButton(page).click();
        await expectTimeEnd(page, "from");
        // Now names the start the new block already has and still advances.
        await page.locator('.edit-panel [data-pick="now"]').click();
        await expectTimeEnd(page, "to");

        for (const { existing, hours } of [
            { existing: false, hours: ["13:00", "12:00"] },
            { existing: true, hours: ["15:00", "16:00"] },
        ]) {
            if (existing) {
                await tapAt(page, at("18:00"));
                await expectTimeEnd(page, null);
            }
            for (const hour of hours) {
                await timeEnd(page, "from").click();
                await expectTimeEnd(page, "from");
                await hourTile(page, at(hour)).click();
                await expectTimeEnd(page, "to");
            }
        }
    });

    test("keyboard hour choices focus Until when its picker opens and closes", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { halfHourSlots: true });
        await tapAt(page, at("16:30"));

        const until = timeEnd(page, "to");
        await timeEnd(page, "from").press("Enter");
        await expectTimeEnd(page, "from");
        await page.keyboard.press("Tab");
        await expect(until).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(hourTile(page, at("10:00"))).toBeFocused();
        await page.keyboard.press("Enter");
        await expectTimeEnd(page, "to");
        await expect(until).toBeFocused();

        const untilHour = hourTile(page, at("11:00"));
        await page.keyboard.press("Tab");
        await expect(untilHour).toBeFocused();
        await page.keyboard.press("Enter");
        await expectTimeEnd(page, null);
        await expect(untilHour).toHaveCount(0);
        await expect(until).toBeFocused();
    });

    test("Add pressed with the picker open waits for the click and opens the new block on From", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await addButton(page).click();
        await openTimeEnd(page, "to");

        await addButton(page).hover();
        await page.mouse.down();
        await expectTimeEnd(page, "to");
        await page.mouse.up();
        expect(await readPickedRange(page)).toBe(`${at("11:00")}|${at("12:00")}`);
        await expectTimeEnd(page, "from");
    });

    test("an hour takes its first allowed time, From minutes stay open, and Until hours and minutes close", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { halfHourSlots: true });
        await tapAt(page, at("16:30"));
        await openTimeEnd(page, "from");

        // It is 10:30: the slot running now starts then, so 10:00 is not on offer.
        await hourTile(page, at("10:00")).click();
        expect(await readPickedRange(page)).toBe(`${at("10:30")}|${at("17:00")}`);
        // Nothing in the start's own hour lies after it.
        await expect(hourTile(page, at("10:00"))).toBeDisabled();

        await timeEnd(page, "from").click();
        await expect(minuteButton(page, 0)).toBeDisabled();
        await hourTile(page, at("12:00")).click();
        await timeEnd(page, "from").click();
        await minuteButton(page, 30).click();
        await expectTimeEnd(page, "from");
        expect(await readPickedRange(page)).toBe(`${at("12:30")}|${at("17:00")}`);

        for (const { choice, time } of [
            { choice: hourTile(page, at("14:00")), time: "14:00" },
            { choice: minuteButton(page, 30), time: "14:30" },
        ]) {
            await timeEnd(page, "to").click();
            await choice.click();
            await expectTimeEnd(page, null);
            expect(await readPickedRange(page)).toBe(`${at("12:30")}|${at(time)}`);
        }
    });

    test("tapping the other time switches the picker and tapping the open time closes it", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "to");

        await timeEnd(page, "from").click();
        await expectTimeEnd(page, "from");
        await timeEnd(page, "from").click();
        await expectTimeEnd(page, null);
    });

    test("a press in What takes effect and leaves the time picker open", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "from");
        await page.locator('.edit-panel label:has(input[value="off"])').click();
        await expect(page.locator('.edit-panel input[value="off"]')).toBeChecked();
        await expectTimeEnd(page, "from");
    });

    test("the press starting a block drag closes the time picker", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "from");

        const from = await trackPoint(page, at("18:00"));
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await expectTimeEnd(page, null);
        const to = await trackPoint(page, at("21:00"));
        await page.mouse.move(to.x, to.y, { steps: 8 });
        await page.mouse.up();
        expect(await readPickedRange(page)).toBe(`${at("20:00")}|${at("22:00")}`);
    });

    test("Replaces lists only runs the draft changes inside the block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        // Shortening 17:00-19:00 to 17:00-18:00 frees 18:00, outside the
        // block: nothing the block now covers was changed.
        await tapAt(page, at("18:00"));
        await pickTime(page, "to", at("18:00"));
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("18:00")}`);
        await expect(page.locator(".edit-panel .replaced-run")).toHaveCount(0);
    });

    test("End of day uses the horizon's end when it stops before the start's midnight", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { shortHorizon: true });

        await addButton(page).click();
        await pickTime(page, "from", at("02:00", DAY_TWO));
        await page.locator('.edit-panel [data-pick="end_of_day"]').click();
        expect(await readPickedRange(page)).toBe(`${at("02:00", DAY_TWO)}|${at("13:00", DAY_TWO)}`);
    });

    test("selecting a block does not change what the next paint starts with", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { offNeighbour: true });

        // Select the saved "off" run, let go, then paint a new block.
        await tapAt(page, at("21:30"));
        await tapAt(page, at("21:30"));
        await dragAcross(page, at("13:30"), at("14:30"));

        await page.locator("ha-button[slot=primaryAction]").click();
        const [patches] = await savedPatches(page);
        expect(patches).toEqual([
            { id: slotId("13:00"), controllables: { boiler: { on: true } } },
            { id: slotId("14:00"), controllables: { boiler: { on: true } } },
        ]);
    });

    /**
     * A new block whose action is not one yet places nothing, so the saved
     * block still drawn under it is its own block: a tap selects it.
     */
    test("a block under a session that places nothing can be selected", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { offNeighbour: true });

        await dragAcross(page, at("20:30"), at("21:30"));
        expect(await readPickedRange(page)).toBe(`${at("20:00")}|${at("22:00")}`);
        await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            el.shadowRoot!.querySelector("scheduling-entity-action-editor")!.dispatchEvent(new CustomEvent(
                "entity-action-change",
                { bubbles: true, composed: true, detail: { action: { on: true }, valid: false } },
            ));
        });
        expect(await readRanges(page)).toContain("21:00–22:00");

        await tapAt(page, at("21:30"));
        expect(await readPickedRange(page)).toBe(`${at("21:00")}|${at("22:00")}`);
    });

    test("adding a block on the next day writes that day's slots", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await page.locator('[data-jump="tomorrow"]').click();
        expect(await readRanges(page)).toEqual([]);

        await addButton(page).click();
        await pickTime(page, "from", at("09:00", DAY_TWO));
        await pickTime(page, "to", at("11:00", DAY_TWO));

        expect(await readRanges(page)).toEqual(["09:00–11:00"]);

        await page.locator("ha-button[slot=primaryAction]").click();

        const [patches] = await savedPatches(page);
        expect(patches.map((patch: { id: string }) => patch.id)).toEqual([
            slotId("09:00", DAY_TWO),
            slotId("10:00", DAY_TWO),
        ]);
        expect(patches[0].controllables.boiler).toEqual({ on: true });
    });

    for (const { title, options, presses = 1, range } of [
        {
            title: "where the last one ends, when pressed again",
            presses: 2, range: ["11:00", "12:00"],
        },
        {
            title: "after several manual blocks in a row",
            options: { runs: [
                { fromMs: at("10:00"), toMs: at("12:00"), action: { on: true }, setBy: "user" },
                { fromMs: at("12:00"), toMs: at("13:00"), action: { on: false }, setBy: "user" },
            ] },
            range: ["13:00", "14:00"],
        },
        {
            title: "and stops short at the next manual block",
            options: { halfHourSlots: true, runs: [{ fromMs: at("11:00"), toMs: at("12:00"), action: { on: true }, setBy: "user" }] },
            range: ["10:30", "11:00"],
        },
        {
            title: "over an automation block",
            options: { runs: [{ fromMs: at("10:00"), toMs: at("12:00"), action: { on: true }, setBy: "automation" }] },
            range: ["10:00", "11:00"],
        },
    ] as { title: string; options?: Parameters<typeof mountEditor>[1]; presses?: number; range: [string, string] }[]) {
        test(`Add puts a block ${title}`, async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, options);

            for (let press = 0; press < presses; press += 1) await addButton(page).click();

            expect(await readPickedRange(page)).toBe(`${at(range[0])}|${at(range[1])}`);
            if (presses > 1) expect(await readRanges(page)).toEqual(["10:00–11:00", "11:00–12:00", "17:00–19:00"]);
        });
    }

    test("Add moves the window to a block that starts off screen", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { runs: [{ fromMs: at("10:00"), toMs: at("12:00", DAY_TWO), action: { on: true }, setBy: "user" }] });

        await addButton(page).click();
        expect(await readPickedRange(page)).toBe(`${at("12:00", DAY_TWO)}|${at("13:00", DAY_TWO)}`);
        await expect(page.locator("scheduling-entity-day-band .segment.editing")).toBeInViewport();
    });

    test("Add is disabled with no lane selected and with no free slot left", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, pruned: true, runs: [
            { fromMs: at("10:00"), toMs: at("00:00", DAY_TWO) + 24 * 3_600_000, action: { on: true }, setBy: "user" },
        ] });
        await expect(addButton(page)).toBeDisabled();

        // Another lane has room; letting go of it leaves no lane to add to.
        await tapAt(page, at("13:00"), "pump");
        await expect(addButton(page)).toBeEnabled();
        await page.locator("scheduling-entity-day-band .context-row").first().click();
        await expect(page.locator(".lane-title")).toHaveText("scheduling.entity_editor.select_device");
        await expect(addButton(page)).toBeDisabled();
    });

    test("Add waits for a cleared target SoC, and the saved block survives", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { device: "inverter", runs: [
            { fromMs: at("13:00"), toMs: at("15:00"), action: { kind: "charge_to_target_soc", targetSoc: 80 }, setBy: "user" },
        ] });

        await tapAt(page, at("14:00"));
        const target = page.locator("scheduling-entity-action-editor .target-field input");
        await target.fill("");
        await expect(addButton(page)).toBeDisabled();

        await target.fill("80");
        await addButton(page).click();
        expect(await readBlocks(page, "inverter")).toEqual([
            { range: "10:00–11:00", authorship: "user", past: false, dirty: true },
            { range: "13:00–15:00", authorship: "user", past: false, dirty: false },
        ]);
    });

    test("Add stays where it is whatever is selected", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { futureAutomation: true });
        const box = await addButton(page).boundingBox();

        for (const [select, badge] of [["13:30", "automation"], ["18:00", "user"]]) {
            await tapAt(page, at(select));
            await expect(page.locator(`.edit-panel .authorship-badge.${badge}`)).toHaveCount(1);
            expect(await addButton(page).boundingBox()).toEqual(box);
        }
    });

    test("Add after deleting a saved manual off starts with the default, not with off", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { runs: [{ fromMs: at("10:00"), toMs: at("12:00"), action: { on: false }, setBy: "user" }] });

        await tapAt(page, at("11:30"));
        await page.locator(".edit-panel [data-delete]").click();
        await addButton(page).click();
        await page.locator("ha-button[slot=primaryAction]").click();

        const [patches] = await savedPatches(page);
        expect(patches).toEqual([
            { id: slotId("10:00"), controllables: { boiler: { on: true } } },
            { id: slotId("11:00"), controllables: {} },
        ]);
    });

    test("Add on an idle charger saves a complete action with What untouched", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { device: "charger" });

        await addButton(page).click();
        await page.locator("ha-button[slot=primaryAction]").click();

        const [patches] = await savedPatches(page);
        expect(patches[0].controllables.charger).toEqual({ charge: true, vehicleId: "car-a", useMode: "ECO", ecoGear: "green" });
    });

    test("the free track says it can be tapped, and a tap on the words places a block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        const hint = page.locator("scheduling-entity-day-band .gap-hint");
        // In the widest gap on screen: after the evening run, not before it.
        const [box, evening] = [await hint.boundingBox(), await trackPoint(page, at("19:00"))];
        expect(box!.x).toBeGreaterThan(evening.x);
        await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);

        expect(await readPickedRange(page)).not.toBeNull();
        await expect(hint).toHaveCount(0);
    });

    for (const { device, on, off } of [
        { device: "boiler", on: { on: true }, off: { on: false } },
        { device: "charger", on: { charge: true, vehicleId: "car-b", useMode: "Fast" }, off: { charge: false } },
        { device: "heater", on: { mode: "heat" }, off: { mode: "off" } },
    ] as const) {
        test(`Keep off saves the ${device}'s off action over the automation block`, async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { device, runs: [{ fromMs: at("12:00"), toMs: at("14:00"), action: on, setBy: "automation" }] });

            await tapAt(page, at("13:00"));
            await page.locator("[data-keep-off]").click();
            await page.locator("ha-button[slot=primaryAction]").click();

            const [patches] = await savedPatches(page);
            expect(patches).toEqual(["12:00", "13:00"].map((time) => ({ id: slotId(time), controllables: { [device]: off } })));
        });
    }

    for (const { title, device, action } of [
        { title: "the inverter", device: "inverter", action: { kind: "stop_export" } },
        { title: "a block that is already off", device: "boiler", action: { on: false } },
    ] as const) {
        test(`Keep off is not offered for ${title}`, async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { device, runs: [{ fromMs: at("12:00"), toMs: at("14:00"), action, setBy: "automation" }] });

            await tapAt(page, at("13:00"));
            await expect(page.locator("[data-override]")).toHaveCount(1);
            await expect(page.locator("[data-keep-off]")).toHaveCount(0);
        });
    }

    test("clicking another block switches the edit session straight over", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { neighbour: true });

        await tapAt(page, at("18:00"));
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("19:00")}`);

        // No "done" step: picking the next block is the whole gesture.
        await tapAt(page, at("21:30"));
        expect(await readPickedRange(page)).toBe(`${at("21:00")}|${at("22:00")}`);
    });

    /**
     * A block is derived from the slots, so one authored right against a run
     * carrying the same action used to fold into it. The edges the user
     * authors here hold the two apart for as long as the dialog is open, which
     * is long enough to give the new block its own parameters.
     */
    test("a block authored right after a run stays its own block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await clickGapAt(page, at("19:00"));
        expect(await readPickedRange(page)).toBe(`${at("19:00")}|${at("20:00")}`);
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00"]);

        // Changing the new block reaches the new block alone: the run it was
        // born against keeps its range and stays clean.
        await pickTime(page, "to", at("21:00"));
        const changed = await readBlocks(page);
        expect(changed.map((block) => block.range)).toEqual(["17:00–19:00", "19:00–21:00"]);
        expect(changed[0].dirty).toBe(false);
        expect(changed[1].dirty).toBe(true);
    });

    test("a block authored right before a run stays its own block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        // 16:00-17:00 ends exactly where the evening run begins.
        await clickGapAt(page, at("16:00"));

        expect(await readRanges(page)).toEqual(["16:00–17:00", "17:00–19:00"]);
    });

    /**
     * The one-slot gap is the same defect reached from both sides at once: the
     * gap click clamps the new block to the gap's end, so it touches a run at
     * each edge and used to swallow both.
     */
    test("a one-slot gap between two runs becomes a third block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { oneSlotGap: true });

        await clickGapAt(page, at("19:00"));

        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00", "20:00–22:00"]);
    });

    /**
     * Edges outlive their session, but they must not outlive their block: the
     * two left behind by a deleted block used to cut the next block authored
     * across that stretch in two.
     */
    test("deleting a block takes its edges with it", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { halfHourSlots: true });

        await clickGapAt(page, at("17:30"));
        expect(await readRanges(page)).toHaveLength(2);
        await page.locator(".edit-panel [data-delete]").click();
        expect(await readRanges(page)).toHaveLength(1);

        // Straight after the run, across where the deleted block was: one
        // block, not one per ghost. Pressed just inside the free track, since
        // the run's own edge sits on 17:00 and a tap there selects the run.
        await clickGapAt(page, at("17:10"));

        expect(await readRanges(page)).toEqual(["16:00–17:00", "17:00–18:00"]);
    });

    /**
     * Only a start raised to the slot running now is "the now-line". A block
     * started at a midnight against a run ending there is a decision like any
     * other, so it stays its own block.
     */
    test("a block authored at a later day's midnight stays off its neighbour", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { acrossMidnight: true });

        await page.locator('[data-jump="tomorrow"]').click();
        await clickGapAt(page, at("00:00", DAY_TWO));

        expect(await readRanges(page)).toEqual(["00:00–01:00"]);
    });

    test("saving a block authored against a run writes only that block's slots", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await clickGapAt(page, at("19:00"));
        await page.locator("ha-button[slot=primaryAction]").click();

        // The neighbour's 17:00 and 18:00 slots already say what they should
        // say, and the new block never claimed them.
        const [patches] = await savedPatches(page);
        expect(patches.map((patch: { id: string }) => patch.id)).toEqual([slotId("19:00")]);
        expect(patches[0].controllables.boiler).toEqual({ on: true });
    });

    /**
     * The edge outlives the session that authored it: the split has to survive
     * the user moving on to something else, or the block they just placed would
     * rejoin its neighbour the moment they clicked away.
     */
    test("an authored edge outlives the edit session that made it", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { neighbour: true });

        // The 17:00-19:00 block's end, pulled up to the 21:00 neighbour.
        await dragAcross(page, at("19:00"), at("21:00"), undefined, -2);

        // Close the session by pressing outside it, then reopen the earlier
        // block: both are still there, and editing one is still about one.
        await page.locator(".window-span").click();
        expect(await readPickedRange(page)).toBeNull();
        expect(await readRanges(page)).toEqual(["17:00–21:00", "21:00–22:00"]);

        await tapAt(page, at("18:00"));
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("21:00")}`);
    });

    /**
     * A block passing over an authored edge must not wear it away: every move
     * replays from the state before the session, edges included, so the two
     * blocks it held apart are still two once the block has moved on.
     */
    test("a block passing over an authored edge leaves it in place", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { offNeighbour: true });

        await clickGapAt(page, at("19:00"));
        await page.locator(".window-span").click();
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00", "21:00–22:00"]);

        // The "off" pulled back over the new block, then let go of it again.
        await tapAt(page, at("21:30"));
        await pickTime(page, "from", at("19:00"));
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–22:00"]);
        await pickTime(page, "from", at("21:00"));

        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00", "21:00–22:00"]);
    });

    /**
     * A block placed across an authored edge replaces it along with the
     * blocks it held apart: the paint is one block, and Delete takes all of it.
     */
    test("painting across an authored edge makes one block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await clickGapAt(page, at("19:00"));
        await page.locator(".window-span").click();
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00"]);

        // Pressed just inside 16:00, so the slot edge cannot round to 15:00.
        await dragAcross(page, at("16:10"), at("20:30"));
        await page.locator(".window-span").click();
        expect(await readRanges(page)).toEqual(["16:00–21:00"]);

        await tapAt(page, at("18:30"));
        await page.locator(".edit-panel [data-delete]").click();
        expect(await readRanges(page)).toEqual([]);
    });

    /**
     * A paint whose action is not one yet places nothing, so it authors no
     * edges either: the saved block it lay across is still one block once the
     * session ends, and Delete takes all of it.
     */
    test("a session that places nothing leaves no edges behind", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await dragAcross(page, at("20:30"), at("18:30"));
        expect(await readPickedRange(page)).toBe(`${at("18:00")}|${at("21:00")}`);
        await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            el.shadowRoot!.querySelector("scheduling-entity-action-editor")!.dispatchEvent(new CustomEvent(
                "entity-action-change",
                { bubbles: true, composed: true, detail: { action: { on: true }, valid: false } },
            ));
        });
        expect(await readRanges(page)).toEqual(["17:00–19:00"]);

        await page.locator(".window-span").click();
        expect(await readRanges(page)).toEqual(["17:00–19:00"]);

        await tapAt(page, at("17:30"));
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("19:00")}`);
        await page.locator(".edit-panel [data-delete]").click();
        expect(await readRanges(page)).toEqual([]);
    });

    test("the first empty-space press closes the picker and the second deselects while keeping the draft", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await tapAt(page, at("18:00"));
        await pickTime(page, "to", at("21:00"));
        await openTimeEnd(page, "to");

        await page.locator(".window-span").click();
        await expectTimeEnd(page, null);
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("21:00")}`);
        await page.locator(".window-span").click();
        expect(await readPickedRange(page)).toBeNull();

        // The block keeps its new end, and Save still has something to write.
        expect(await readRanges(page)).toContain("17:00–21:00");
        await page.locator("ha-button[slot=primaryAction]").click();
        const [patches] = await savedPatches(page);
        expect(patches.map((patch: { id: string }) => patch.id)).toEqual([slotId("19:00"), slotId("20:00")]);
    });

    test("editing a block that is already running keeps its running part", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { straddling: true });

        // 08:00-12:00 spans "now" (10:30), so 08:00-10:00 has already elapsed
        // and is not drawn: the band starts at the slot running now.
        expect(await readRanges(page)).toEqual(["10:00–12:00", "17:00–19:00"]);

        await tapAt(page, at("11:00"));

        // The session starts at the running slot, and the block is not cut at
        // the start of the session.
        expect(await readPickedRange(page)).toBe(`${at("10:00")}|${at("12:00")}`);
        expect(await readRanges(page)).toEqual(["10:00–12:00", "17:00–19:00"]);
    });

    test("a new block can start in the slot that is running now", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await addButton(page).click();

        // 10:30 sits inside the 10:00 slot, and "start it now" means 10:00 --
        // the backend's write horizon begins at the same floored boundary.
        expect(await readPickedRange(page)).toBe(`${at("10:00")}|${at("11:00")}`);

        await page.locator("ha-button[slot=primaryAction]").click();
        const [patches] = await savedPatches(page);
        expect(patches.map((patch: { id: string }) => patch.id)).toEqual([slotId("10:00")]);
    });

    /**
     * The render clock lags the wall clock by up to 30s, and the backend
     * agrees with neither: it floors its *own* clock to the slot and refuses
     * anything starting before that. A press just after a boundary therefore
     * used to carry the slot that had just elapsed, and because the request is
     * validated as a whole, the day's entire edit was refused over one slot
     * that was never savable -- silently, with the dialog left open.
     */
    test("a slot that elapsed since the last clock tick is dropped, not sent", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        // A block from the slot running now (10:00) through 13:00.
        await addButton(page).click();
        await pickTime(page, "to", at("13:00"));

        // The wall clock crosses into the next slot. `nowMs` is untouched --
        // that is exactly the window this guards: the card has not ticked yet.
        await page.clock.setFixedTime(at("11:30"));

        await page.locator("ha-button[slot=primaryAction]").click();

        const [patches] = await savedPatches(page);
        expect(patches.map((patch: { id: string }) => patch.id)).toEqual([slotId("11:00"), slotId("12:00")]);
    });

    /** Nothing writable left is still an answer, not a dead button. */
    test("a draft that elapsed entirely says so rather than doing nothing", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await addButton(page).click();
        await page.clock.setFixedTime(at("11:30"));

        await page.locator("ha-button[slot=primaryAction]").click();

        expect(await savedPatches(page)).toEqual([]);
        await expect(page.locator(".save-error")).toContainText("scheduling.entity_editor.save_elapsed");
    });

    test("clicking a block on the band opens the panel and keeps it open", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        // The press re-renders the segment, so the release retargets its click
        // to the dialog body. That click must not read as "clicked outside".
        await page.locator("scheduling-entity-day-band .segment").first().click();

        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("19:00")}`);
    });

    test("dragging the middle of a block moves it whole", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await dragAcross(page, at("18:00"), at("21:00"));

        expect(await readRanges(page)).toEqual(["20:00–22:00"]);

        // The click that ends a drag retargets to the dialog body once the
        // segment has re-rendered; it must not read as "clicked outside" and
        // close the editor the drag just opened.
        expect(await readPickedRange(page)).toBe(`${at("20:00")}|${at("22:00")}`);
    });

    /**
     * A drag is the one edit made with the pointer instead of with the fields,
     * and a bar sliding along a track cannot say more than "about eight" -- so
     * it says both ends of what it is setting, from the moment it is grabbed.
     */
    test("a drag says which hours it is setting, at both ends", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        const readout = page.locator("scheduling-entity-day-band .drag-readout");
        await expect(readout).toHaveCount(0);

        const from = await trackPoint(page, Date.parse(`${DAY_ONE}T18:00:00Z`));
        const to = await trackPoint(page, Date.parse(`${DAY_ONE}T21:00:00Z`));
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        // Grabbed and not yet moved: it already says where the run stands, so
        // the drag has something to be read against.
        // The band runs past midnight, so each end names its day.
        await expect(readout.locator(".drag-readout-range")).toHaveText("pá 17:00–pá 19:00");

        await page.mouse.move(to.x, to.y, { steps: 8 });
        await expect(readout.locator(".drag-readout-range")).toHaveText("pá 20:00–pá 22:00");
        await expect(readout.locator(".drag-readout-duration")).toHaveText(/2/);

        // It belongs to the drag, and goes with it.
        await page.mouse.up();
        await expect(readout).toHaveCount(0);
    });

    /**
     * A running block starts in the past but the session only owns the part
     * still ahead, so a drag has to move that part -- carrying the elapsed hours
     * along would stretch the block by however much of it had already happened.
     */
    test("dragging a running block moves only the part still ahead", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { straddling: true });

        // The block runs 08:00-12:00 and it is 10:30, so the session is
        // 10:00-12:00. One hour to the right must land on 11:00-13:00.
        const from = await trackPoint(page, Date.parse(`${DAY_ONE}T11:00:00Z`));
        const to = await trackPoint(page, Date.parse(`${DAY_ONE}T12:00:00Z`));
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 6 });
        await page.mouse.up();

        expect(await readPickedRange(page)).toBe(
            `${Date.parse(`${DAY_ONE}T11:00:00Z`)}|${Date.parse(`${DAY_ONE}T13:00:00Z`)}`,
        );
    });

    /**
     * Save must not offer to write a draft that has since elapsed: the patch
     * builder would drop every slot, and the dialog would close over an empty
     * batch as if the day had been saved.
     */
    test("a draft whose slots elapse stops being savable", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        const point = await trackPoint(page, Date.parse(`${DAY_ONE}T11:00:00Z`));
        await page.mouse.click(point.x, point.y);
        // `ha-button` is not a native control here, so ask for the attribute
        // the disabled binding actually sets.
        const saveDisabled = () => page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            return el.shadowRoot!.querySelector("ha-button[slot=primaryAction]")!.hasAttribute("disabled");
        });
        expect(await saveDisabled()).toBe(false);

        // Time moves past the drafted block, as the card's clock tick would.
        await page.evaluate((nowMs) => {
            (document.querySelector("scheduling-entity-day-editor") as DayEditor).nowMs = nowMs;
        }, Date.parse(`${DAY_ONE}T12:30:00Z`));

        expect(await saveDisabled()).toBe(true);
    });

    test("each run on the strip carries who put it there", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { futureAutomation: true });

        // 13:00-14:00 is the optimizer's, 17:00-19:00 the user's.
        expect((await readBlocks(page)).map((block) => block.authorship)).toEqual(["automation", "user"]);
    });

    /**
     * The card pads today back to midnight, but the editor starts at now:
     * nothing elapsed is drawn -- no washed-out past, no forecast for hours
     * that have gone -- and nothing behind the editable boundary is on offer.
     */
    test("nothing elapsed is drawn, and nothing behind the boundary is offered", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { pruned: true });

        const band = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const bandEl = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return {
                contextRows: bandEl.shadowRoot!.querySelectorAll(".context-row").length,
                pastOverlays: bandEl.shadowRoot!.querySelectorAll(".past-overlay").length,
                // The forecast is drawn for the window's slots alone.
                slotHits: bandEl.shadowRoot!.querySelectorAll(".context-row.price .slot-hit").length,
            };
        });

        expect(band.contextRows).toBe(3);
        expect(band.pastOverlays).toBe(0);
        // 10:00 on day one through 10:00 on day two: the window's 25 slots.
        expect(band.slotHits).toBe(25);

        expect(await readRanges(page)).toEqual(["17:00–19:00"]);
        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "from");
        await expect(page.locator(".edit-panel [data-hour]").first()).toHaveAttribute("data-hour", String(at("10:00")));
    });

    /**
     * The charts are the reason the day is drawn at all, so every hour of them
     * has to be able to say what it is showing -- including the hours with no
     * bar to hang a tooltip on.
     */
    test("every hour of every chart names itself", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { pruned: true });

        const titles = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            const rowTitle = (selector: string, index: number) =>
                band.shadowRoot!.querySelectorAll(`${selector} .slot-hit`)[index]?.getAttribute("title");
            // The charts stack solar, battery, price.
            const chartRows = band.shadowRoot!.querySelectorAll(".context-row:not(.price)");
            // The window's slots, from the one running now (10:00).
            return {
                battery: chartRows[1]?.querySelectorAll(".slot-hit")[1]?.getAttribute("title"),
                price: rowTitle(".context-row.price", 1),
                // Midnight has no sun and so no bar, and still answers.
                solarAtMidnight: chartRows[0]
                    ?.querySelectorAll(".slot-hit")[14]?.getAttribute("title"),
                hitsPerRow: band.shadowRoot!.querySelectorAll(".context-row.price .slot-hit").length,
            };
        });

        expect(titles.battery).toBe("scheduling.forecast.battery_label · 84 % · 11:00–12:00");
        expect(titles.price).toBe("scheduling.forecast.price_label · 2.5 CZK/kWh · 11:00–12:00");
        expect(titles.solarAtMidnight).toBe("scheduling.forecast.solar_label · 0.0 kWh/h · 00:00–01:00");
        expect(titles.hitsPerRow).toBe(25);
    });

    /**
     * A chart of bars answers "which hour is best" and nothing else; the number
     * over each slot is what makes it answer "and by how much", which is the
     * question that decides whether moving a run is worth doing.
     */
    test("every hour of every chart says what it is worth", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { pruned: true });

        // Keyed by the slot's own position rather than by index: an hour whose
        // reading repeats its neighbour's carries no number, so a row's cells
        // are not one-per-hour and counting along them would find the wrong one.
        const values = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            // The window opens at 10:30, so a cell's hour is 10.5 plus its
            // offset, floored: the running slot is clipped to the left edge.
            const read = (row: Element) => Object.fromEntries(
                [...row.querySelectorAll(".slot-value")].map((cell) => [
                    Math.floor(10.5 + Number.parseFloat((cell as HTMLElement).style.left) / 100 * 24 + 1e-6) % 24,
                    cell.textContent?.trim(),
                ]),
            );
            const chartRows = band.shadowRoot!.querySelectorAll(".context-row:not(.price)");
            return {
                solar: read(chartRows[0]),
                battery: read(chartRows[1]),
                price: read(band.shadowRoot!.querySelector(".context-row.price")!),
            };
        });

        // Solar is kWh, the battery is whole percent, the price is its own unit
        // to one decimal -- the units belong to the row, not to the cell.
        // 12:00: 1.08 kWh; 10:00, the slot running now: 80 %.
        expect(values.solar[12]).toBe("1.1");
        expect(values.battery[10]).toBe("80");
        // This fixture prices the whole day at one rate, so the price row says
        // it once, at the window's first slot, and then leaves the bars to say
        // it stayed there.
        expect(values.price).toEqual({ 10: "2.5" });
    });

    /**
     * Hovering an hour is a question about the whole house at that hour, so the
     * mark lands in every lane and in every chart -- while the row the pointer
     * is actually in is marked harder, because that is the one being pointed at.
     */
    test("hovering an hour marks it down the whole stack, charts included", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, pruned: true });

        const point = await trackPoint(page, Date.parse(`${DAY_ONE}T13:30:00Z`), "boiler");
        await page.mouse.move(point.x, point.y);

        const marked = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            const slots = (selector: string) =>
                [...band.shadowRoot!.querySelectorAll(selector)]
                    .map((cell: Element) => cell.getAttribute("data-slot"));
            return {
                pointed: slots(".slot-pick.hovered"),
                alongside: slots(".slot-pick.co-hovered").length,
                charts: band.shadowRoot!.querySelectorAll(".context-row .slot-hit.co-hovered").length,
            };
        });

        expect(marked.pointed).toEqual([`${DAY_ONE}T13:00:00.000Z`]);
        expect(marked.alongside).toBeGreaterThan(0);
        // Solar, battery and price all light the same hour.
        expect(marked.charts).toBe(3);

        // The row above the lanes is no hour, though it lies over the tracks.
        await addButton(page).hover();
        await expect(page.locator("scheduling-entity-day-band").locator(".hovered, .co-hovered")).toHaveCount(0);
    });

    /**
     * The grid is drawn while a day is being authored too -- a run's edge means
     * nothing until you can see which slot it landed on -- but it must not take
     * the presses and drags the blocks are drawn to invite.
     */
    test("the slot grid is drawn while editing, and does not take the presses", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { pruned: true });

        const band = () => page.locator("scheduling-entity-day-band");
        await expect(band().locator(".slot-pick")).not.toHaveCount(0);
        await expect(band().locator(".slot-pick.pickable")).toHaveCount(0);
        await expect(band().locator(".context-row .time-grid-line")).not.toHaveCount(0);

        // The block underneath still opens for editing, through the grid.
        await band().locator(".segment").first().click();
        expect(await readPickedRange(page)).not.toBeNull();
    });

    /**
     * With every controllable entity stacked on one axis, the thing that can
     * quietly go wrong is ownership: which lane an edit lands in, and whether
     * two lanes that touched the same slot both survive the save.
     */
    test.describe("with every entity stacked", () => {
        const laneState = (page: Page) => page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return {
                lanes: [...band.shadowRoot!.querySelectorAll(".lane")].map((lane: Element) => ({
                    key: lane.getAttribute("data-lane"),
                    selected: lane.classList.contains("selected"),
                })),
                title: el.shadowRoot!.querySelector(".lane-title")
                    ?.textContent?.trim() ?? null,
            };
        });

        test("opens on the entity that was clicked, with the others as context", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            const state = await laneState(page);
            expect(state.lanes).toEqual([
                { key: "inverter", selected: false },
                { key: "boiler", selected: true },
                { key: "pump", selected: false },
            ]);
            expect(state.title).toBe("Boiler");
        });

        /** The selected lane is the control surface, the others shrink to context. */
        test("the selected lane is taller than the muted ones", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            const heights = await page.evaluate(() => {
                const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
                const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
                const height = (lane: string) => band.shadowRoot!
                    .querySelector(`.lane[data-lane="${lane}"] .track`)!.getBoundingClientRect().height;
                return { selected: height("boiler"), muted: height("inverter") };
            });
            expect(heights.selected).toBe(44);
            expect(heights.muted).toBe(26);
        });

        test("pressing a muted lane selects it and nothing else", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            // The inverter's afternoon is free, but on a muted lane a press only
            // says which lane: no block is added.
            await tapAt(page, at("13:00"), "inverter");

            const state = await laneState(page);
            expect(state.lanes.find((lane) => lane.selected)?.key).toBe("inverter");
            expect(state.title).toBe("Inverter");
            expect(await readPickedRange(page)).toBeNull();
            expect(await readRanges(page, "inverter")).toEqual(["20:00–21:00", "21:00–22:00"]);
        });

        /**
         * Two lanes writing one slot must arrive as one patch. A patch carries
         * the slot's whole set of user domains, so sending one per lane would
         * make the last one win and drop the other entity's edit.
         */
        test("edits on two entities leave in a single patch per slot", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            // The first press selects the lane, the second adds the block.
            await tapAt(page, at("13:00"), "inverter");
            await tapAt(page, at("13:00"), "inverter");
            await tapAt(page, at("13:00"), "boiler");
            await tapAt(page, at("13:00"), "boiler");

            await page.locator("ha-button[slot=primaryAction]").click();
            const [patches] = await savedPatches(page);
            // Both blocks start where the pointer landed, so both land on the
            // 13:00 slot -- and it is patched once, carrying both lanes.
            expect(patches).toHaveLength(1);
            expect(patches[0].id).toBe(slotId("13:00"));
            expect(patches[0].controllables.inverter.kind).toBe("charge_to_target_soc");
            expect(patches[0].controllables.boiler).toEqual({ on: true });
        });

        test("a paint starts with the lane's last placed action", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            await tapAt(page, at("13:00"), "inverter");
            await tapAt(page, at("13:00"), "inverter");
            const pickStopExport = () => page.evaluate(async () => {
                const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
                const editor = el.shadowRoot!.querySelector("scheduling-entity-action-editor") as any;
                const card = [...editor.shadowRoot.querySelectorAll("scheduling-action-option-card")]
                    .find((option: any) => option.action.kind === "stop_export") as any;
                card.dispatchEvent(new CustomEvent("schedule-action-option-select", {
                    detail: { actionKind: "stop_export" },
                    bubbles: true,
                    composed: true,
                }));
                await el.updateComplete;
            });
            await pickStopExport();

            await dragAcross(page, at("15:30"), at("16:30"), "inverter");
            await page.locator("ha-button[slot=primaryAction]").click();
            const [patches] = await savedPatches(page);
            expect(patches.map((patch: any) => [patch.id, patch.controllables.inverter.kind])).toEqual([
                [slotId("13:00"), "stop_export"],
                [slotId("15:00"), "stop_export"],
                [slotId("16:00"), "stop_export"],
            ]);
        });

        /**
         * The parent echoes a rebuilt action back after every keystroke, so the
         * SoC field must not re-seed itself from it: it would refill an emptied
         * field with the 0 that "" parses to, and rewrite 05 to 5 mid-entry.
         */
        test("typing a target SoC is not undone by the action echoing back", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            await tapAt(page, at("13:00"), "inverter");
            await tapAt(page, at("13:00"), "inverter");

            // A plain element with a value property would pass the typing checks
            // even if it rendered nothing, so assert the field has a real box.
            const fieldHeight = await page.evaluate(() => {
                const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
                const editor = el.shadowRoot!.querySelector("scheduling-entity-action-editor") as any;
                return editor.shadowRoot.querySelector(".target-field input")?.getBoundingClientRect().height ?? 0;
            });
            expect(fieldHeight).toBeGreaterThan(0);

            const typeSoc = (value: string) => page.evaluate((next) => {
                const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
                const editor = el.shadowRoot!.querySelector("scheduling-entity-action-editor") as any;
                const field = editor.shadowRoot.querySelector(".target-field input") as any;
                field.value = next;
                field.dispatchEvent(new Event("input", { bubbles: true }));
                return el.updateComplete.then(() => editor.updateComplete).then(() => field.value);
            }, value);

            expect(await typeSoc("8")).toBe("8");
            expect(await typeSoc("")).toBe("");
            expect(await typeSoc("05")).toBe("05");
        });

        /**
         * What really ran is the node detail's and the inspector's to show: the
         * editor starts at now, so the lanes carry the plan and nothing else,
         * and a lane's total is what it still has planned.
         */
        test("what really ran is not drawn, and does not count", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            const lanes = await page.evaluate(() => {
                const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
                const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
                return Object.fromEntries([...band.shadowRoot!.querySelectorAll(".lane")].map((lane: Element) => [
                    lane.getAttribute("data-lane"),
                    {
                        actual: lane.querySelectorAll(".segment.actual").length,
                        total: lane.querySelector(".lane-total")?.textContent?.trim() ?? null,
                    },
                ]));
            });

            expect(lanes.boiler).toEqual({ actual: 0, total: "2 h" });
            expect(lanes.inverter).toEqual({ actual: 0, total: "2 h" });
        });

        /**
         * Runs of the same kind share a colour, so where one becomes another
         * with no gap the change is invisible -- and when it happened is the
         * one thing a strip of time exists to say.
         */
        test("a run becoming a different one is cut where it changes", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            const marked = await page.evaluate(() => {
                const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
                const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
                const read = (laneKey: string) => [...band.shadowRoot!
                    .querySelectorAll(`.lane[data-lane="${laneKey}"] .segment`)]
                    .map((segment: Element) => ({
                        left: Math.round(parseFloat((segment as HTMLElement).style.left)),
                        changed: segment.classList.contains("changed"),
                    }));
                return { inverter: read("inverter"), boiler: read("boiler") };
            });

            // The 20:00 block follows a gap; 21:00 follows a run it differs from.
            // The window opens at 10:30, so 20:00 is 9.5 of its 24 hours in.
            expect(marked.inverter).toEqual([
                { left: 40, changed: false },
                { left: 44, changed: true },
            ]);
            expect(marked.boiler.every((segment) => !segment.changed)).toBe(true);
        });

        test("an entity that cannot be reached is still a lane", async ({ page }) => {
            await loadCardBundle(page);
            await mountEditor(page, { multiLane: true });

            await tapAt(page, at("13:00"), "pump");

            const state = await laneState(page);
            expect(state.lanes.find((lane) => lane.selected)?.key).toBe("pump");
            expect(state.title).toBe("Pump");
        });
    });
});

/**
 * The window: 24 hours from now, slid along the horizon rather than switched
 * between days. The band only reports where it was asked to go; the editor
 * owns the window, snaps it to slots and holds it inside the horizon.
 */
test.describe("entity day editor, window", () => {
    const HOUR_MS = 3_600_000;

    const readWindow = (page: Page) => page.evaluate(() => {
        const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
        const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
        return { startMs: band.windowStartMs as number, endMs: band.windowEndMs as number };
    });

    /** The axis strip's box, which is the handle the window is moved by. */
    const axisBox = (page: Page) => page.evaluate(() => {
        const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
        const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
        const rect = band.shadowRoot!.querySelector(".axis")!.getBoundingClientRect();
        return { left: rect.left, width: rect.width, y: rect.top + rect.height / 2 };
    });

    async function dragAxis(page: Page, dx: number): Promise<void> {
        const box = await axisBox(page);
        const x = box.left + box.width / 2;
        await page.mouse.move(x, box.y);
        await page.mouse.down();
        await page.mouse.move(x + dx, box.y, { steps: 6 });
        await page.mouse.up();
    }

    test("opens with the window starting at now and spanning 24 hours", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        expect(await readWindow(page)).toEqual({ startMs: NOW_MS, endMs: NOW_MS + 24 * HOUR_MS });
        await expect(page.locator('[data-jump="now"]')).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator('[data-jump="tomorrow"]')).toHaveAttribute("aria-pressed", "false");
        // 2026-07-25 is a Saturday.
        await expect(page.locator(".window-span")).toHaveText("scheduling.window.now_mark → so 10:30");
    });

    test("dragging the axis slides the window by whole slots and stops at both clamps", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        // Dragging the axis left pulls later hours into view.
        const box = await axisBox(page);
        await dragAxis(page, -box.width * (3.2 / 24));
        const moved = await readWindow(page);
        expect(moved.startMs).toBe(at("14:00"));
        expect(moved.endMs - moved.startMs).toBe(24 * HOUR_MS);

        // Far right: back to now exactly, the one start that is not a slot edge.
        await dragAxis(page, box.width);
        expect((await readWindow(page)).startMs).toBe(NOW_MS);
        await expect(page.locator('[data-jump="now"]')).toHaveAttribute("aria-pressed", "true");

        // Far left: the last start that still shows 24 hours of the horizon,
        // which ends at day two's midnight.
        await dragAxis(page, -box.width);
        await dragAxis(page, -box.width);
        expect(await readWindow(page)).toEqual({ startMs: at("00:00", DAY_TWO), endMs: at("00:00", DAY_TWO) + 24 * HOUR_MS });
    });

    test("panning the axis closes the time picker and keeps the block", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "from");

        await dragAxis(page, -(await axisBox(page)).width * (3.2 / 24));
        expect((await readWindow(page)).startMs).toBe(at("14:00"));
        await expect(page.locator(".edit-panel [data-hour]")).toHaveCount(0);
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("19:00")}`);
    });

    test("a right-button drag on a track pans and does not paint", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        const from = await trackPoint(page, at("14:00"));
        const box = await axisBox(page);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down({ button: "right" });
        await page.mouse.move(from.x - box.width * (2.4 / 24), from.y, { steps: 6 });
        await page.mouse.up({ button: "right" });

        // 10:30 plus 2.4 hours, snapped to the nearest slot.
        expect((await readWindow(page)).startMs).toBe(at("13:00"));
        expect(await readPickedRange(page)).toBeNull();
        expect(await saveDisabled(page)).toBe(true);
    });

    test("a sideways wheel slides the window too", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        const from = await trackPoint(page, at("14:00"));
        const box = await axisBox(page);
        await page.mouse.move(from.x, from.y);
        await page.mouse.wheel(box.width * (4 / 24), 0);

        await expect.poll(async () => (await readWindow(page)).startMs).toBe(at("15:00"));
    });

    test("Now and Tomorrow jump the window", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await page.locator('[data-jump="tomorrow"]').click();
        expect((await readWindow(page)).startMs).toBe(at("00:00", DAY_TWO));
        await expect(page.locator('[data-jump="tomorrow"]')).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator('[data-jump="now"]')).toHaveAttribute("aria-pressed", "false");
        await expect(page.locator(".window-span")).toHaveText("so 00:00 → ne 00:00");

        await page.locator('[data-jump="now"]').click();
        expect((await readWindow(page)).startMs).toBe(NOW_MS);
        await expect(page.locator('[data-jump="now"]')).toHaveAttribute("aria-pressed", "true");
    });

    test("Add starts at the window's left edge", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await page.locator('[data-jump="tomorrow"]').click();
        await addButton(page).click();
        await pickTime(page, "to", at("03:00", DAY_TWO));
        expect(await readPickedRange(page)).toBe(`${at("00:00", DAY_TWO)}|${at("03:00", DAY_TWO)}`);
    });

    test("a block crossing midnight is one block with one selection", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { overMidnight: true });

        expect(await readRanges(page)).toEqual(["17:00–19:00", "22:00–02:00"]);

        await tapAt(page, at("01:00", DAY_TWO));
        expect(await readPickedRange(page)).toBe(`${at("22:00")}|${at("02:00", DAY_TWO)}`);
        await expect(page.locator("scheduling-entity-day-band .segment.editing")).toHaveCount(1);
        // Its ends name their days, since the same hour occurs twice.
        await expect(timeEnd(page, "from")).toContainText("pá 22:00");
        await expect(timeEnd(page, "to")).toContainText("so 02:00");
    });

    test("the midnight is named and ruled, and the now label clears the hours", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true });
        // The label as it reads, rather than its key: its room is sized for "now".
        await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            el.localize = (key: string) => key === "scheduling.window.now_mark" ? "now" : key;
            await el.updateComplete;
        });

        const axis = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            const root = band.shadowRoot;
            const now = root!.querySelector(".axis-now") as HTMLElement;
            const nowRect = now.getBoundingClientRect();
            const hours = [...root!.querySelectorAll(".axis-tick:not(.axis-now)")] as HTMLElement[];
            return {
                now: now.textContent?.replace(/\s+/g, " ").trim(),
                midnights: [...root!.querySelectorAll(".axis-tick.midnight")].map((tick: Element) => tick.textContent?.trim()),
                // One dashed line per row: three lanes, no forecast rows here.
                midnightLines: root!.querySelectorAll(".lane .time-grid-line.midnight").length,
                overlapping: hours.filter((tick) => tick.getBoundingClientRect().left < nowRect.right).length,
                hourCount: hours.length,
            };
        });

        expect(axis.now).toBe("now 10:30");
        expect(axis.midnights).toEqual(["so"]);
        expect(axis.midnightLines).toBe(3);
        expect(axis.hourCount).toBeGreaterThan(3);
        expect(axis.overlapping).toBe(0);
    });

    /** Park the window at a later start, as a pan that landed there would. */
    async function viewFrom(page: Page, startMs: number): Promise<void> {
        await page.evaluate(async (ms) => {
            const el = document.querySelector("scheduling-entity-day-editor") as EntityDayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as EntityDayBand;
            band.dispatchEvent(new CustomEvent("entity-day-band-window-change", { detail: { startMs: ms }, bubbles: true, composed: true }));
            await el.updateComplete;
            await band.updateComplete;
        }, startMs);
    }

    test("the midnight closing the horizon reads as 24:00, with its day when there are two", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { oneDay: true });
        await tapAt(page, at("18:00"));
        const last = page.locator(".edit-panel [data-hour]").last();
        // An end only: no slot starts there.
        await openTimeEnd(page, "from");
        await expect(last).toHaveText("24");
        await expect(last).toBeDisabled();
        await openTimeEnd(page, "to");
        await last.click();
        await expect(timeEnd(page, "to").locator(".end-time")).toHaveText("24:00");

        await page.evaluate(() => document.querySelector("scheduling-entity-day-editor")!.remove());
        await mountEditor(page);
        await tapAt(page, at("18:00"));
        // Day two, 2026-07-25, is a Saturday: its own end, not Sunday's 00:00.
        await openTimeEnd(page, "to");
        await expect(last).toHaveText("24");
        await last.click();
        await expect(timeEnd(page, "to").locator(".end-time")).toHaveText("so 24:00");
    });

    test("an edge the window crops has no handle, so a drag cannot cut off what is hidden", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { overMidnight: true });
        await viewFrom(page, at("23:00"));
        await tapAt(page, at("01:00", DAY_TWO));
        expect(await readPickedRange(page)).toBe(`${at("22:00")}|${at("02:00", DAY_TWO)}`);

        const handles = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            const segment = band.shadowRoot!.querySelector(".segment.editing");
            return { start: segment!.querySelectorAll(".handle.start").length, end: segment!.querySelectorAll(".handle.end").length };
        });
        expect(handles).toEqual({ start: 0, end: 1 });
        // The picker still reaches the hidden start.
        await expect(timeEnd(page, "from")).toContainText("pá 22:00");
    });

    test("a lane's total counts only the hours the window shows", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { overMidnight: true });
        const total = () => page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return band.shadowRoot!.querySelector('.lane[data-lane="boiler"] .lane-total')?.textContent?.trim();
        });

        // 17:00-19:00 and 22:00-02:00, both in a window opening at now.
        expect(await total()).toBe("6 h");
        // From 23:00 the first is gone and an hour of the second with it.
        await viewFrom(page, at("23:00"));
        expect(await total()).toBe("3 h");
    });

    test("a free stretch scrolled off is no button to tab to", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await page.locator('[data-jump="tomorrow"]').click();

        const gaps = await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            await band.updateComplete;
            return [...band.shadowRoot!.querySelectorAll('.lane[data-lane="boiler"] .gap')]
                .map((gap: Element) => parseFloat((gap as HTMLElement).style.width));
        });
        // 10:00-17:00 on day one is off screen; only 19:00 onwards reaches in.
        expect(gaps).toHaveLength(1);
        expect(gaps[0]).toBeGreaterThan(0);
    });

    test("a paint dragged past the window's edge stops at it", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await dragAcross(page, at("08:30", DAY_TWO), at("11:30", DAY_TWO));
        // The window ends at 10:30 on day two: the paint ends with its slot.
        expect(await readPickedRange(page)).toBe(`${at("08:00", DAY_TWO)}|${at("11:00", DAY_TWO)}`);
    });

    test("a wheel flicked past now builds no overshoot to scroll back through", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        const from = await trackPoint(page, at("14:00"));
        const box = await axisBox(page);
        await page.mouse.move(from.x, from.y);
        await page.mouse.wheel(-box.width * (6 / 24), 0);
        await page.mouse.wheel(box.width * (4 / 24), 0);

        await expect.poll(async () => (await readWindow(page)).startMs).toBe(at("15:00"));
    });

    /** One finger paints from 13:30 to 15:30, then a second turns it into a pan of 2.4 hours. */
    async function paintThenPan(page: Page): Promise<void> {
        const from = await trackPoint(page, at("13:30"));
        const to = await trackPoint(page, at("15:30"));
        const box = await axisBox(page);
        await page.evaluate(async ({ from, to, slotPx }) => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            const target = band.shadowRoot!.elementFromPoint(from.x, from.y) as Element;
            const touch = (type: string, pointerId: number, x: number, on: EventTarget) => on.dispatchEvent(
                new PointerEvent(type, {
                    pointerId, pointerType: "touch", isPrimary: pointerId === 1, button: 0,
                    clientX: x, clientY: from.y, bubbles: true, composed: true, cancelable: true,
                }),
            );
            touch("pointerdown", 1, from.x, target);
            touch("pointermove", 1, to.x, window);
            await el.updateComplete;
            await band.updateComplete;
            (window as any).paintedBeforePan = band.shadowRoot!.querySelector(".segment.editing") !== null;
            touch("pointerdown", 2, to.x + 40, target);
            // Both fingers move 2.4 hours to the left: the window follows.
            touch("pointermove", 1, to.x - 2.4 * slotPx, window);
            touch("pointermove", 2, to.x + 40 - 2.4 * slotPx, window);
            touch("pointerup", 2, to.x + 40 - 2.4 * slotPx, window);
            // The finger left behind starts nothing.
            touch("pointermove", 1, to.x - 6 * slotPx, window);
            touch("pointerup", 1, to.x - 6 * slotPx, window);
        }, { from, to, slotPx: box.width / 24 });
        expect(await page.evaluate(() => (window as any).paintedBeforePan)).toBe(true);
    }

    /**
     * A second finger turns the press into a pan, and whatever the first
     * finger had started is rolled back to the draft at the press.
     */
    test("a second finger rolls back the first finger's paint and pans", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await paintThenPan(page);

        expect(await readPickedRange(page)).toBeNull();
        expect(await saveDisabled(page)).toBe(true);
        // 10:30 plus 2.4 hours, snapped to the nearest slot.
        expect((await readWindow(page)).startMs).toBe(at("13:00"));
    });

    test("a two-finger pan started with the time picker open keeps the block and leaves the picker closed", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await tapAt(page, at("18:00"));
        await openTimeEnd(page, "to");

        await paintThenPan(page);
        expect(await readPickedRange(page)).toBe(`${at("17:00")}|${at("19:00")}`);
        await expect(page.locator(".edit-panel [data-hour]")).toHaveCount(0);
    });

    const windowHoursButton = (page: Page, hours: 12 | 24) => page.locator(`[data-window-hours="${hours}"]`);

    test("a wide screen opens on 24 hours, a narrow one on 12", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await expect(windowHoursButton(page, 24)).toHaveAttribute("aria-pressed", "true");
        await expect(windowHoursButton(page, 12)).toHaveAttribute("aria-pressed", "false");

        await page.evaluate(() => document.querySelector("scheduling-entity-day-editor")!.remove());
        await page.setViewportSize({ width: 400, height: 800 });
        await mountEditor(page);
        expect(await readWindow(page)).toEqual({ startMs: NOW_MS, endMs: NOW_MS + 12 * HOUR_MS });
        await expect(windowHoursButton(page, 12)).toHaveAttribute("aria-pressed", "true");
        await expect(windowHoursButton(page, 24)).toHaveAttribute("aria-pressed", "false");
    });

    test("the toggle sets how many hours the band is handed", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);

        await windowHoursButton(page, 12).click();
        expect(await readWindow(page)).toEqual({ startMs: NOW_MS, endMs: NOW_MS + 12 * HOUR_MS });
        await expect(windowHoursButton(page, 12)).toHaveAttribute("aria-pressed", "true");

        await windowHoursButton(page, 24).click();
        expect(await readWindow(page)).toEqual({ startMs: NOW_MS, endMs: NOW_MS + 24 * HOUR_MS });
    });

    test("every opening starts on the screen's default again", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await windowHoursButton(page, 12).click();

        await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            el.open = false;
            await el.updateComplete;
            el.open = true;
            await el.updateComplete;
        });

        expect(await readWindow(page)).toEqual({ startMs: NOW_MS, endMs: NOW_MS + 24 * HOUR_MS });
        await expect(windowHoursButton(page, 24)).toHaveAttribute("aria-pressed", "true");
    });

    test("lengthening a window parked near the horizon's end pulls its start back", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page);
        await windowHoursButton(page, 12).click();
        // The last start that still shows 12 hours: the horizon ends at day two's midnight.
        await viewFrom(page, at("12:00", DAY_TWO));
        expect(await readWindow(page)).toEqual({ startMs: at("12:00", DAY_TWO), endMs: at("00:00", DAY_TWO) + 24 * HOUR_MS });

        await windowHoursButton(page, 24).click();
        expect(await readWindow(page)).toEqual({ startMs: at("00:00", DAY_TWO), endMs: at("00:00", DAY_TWO) + 24 * HOUR_MS });
    });

    test("the stacked editor names its lanes in a column, a single-device one not at all", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true });
        const labelColumn = () => page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            return (el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand).labelColumn;
        });
        expect(await labelColumn()).toBe(true);

        await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            el.single = true;
            await el.updateComplete;
        });
        expect(await labelColumn()).toBe(false);
    });
});

/**
 * Explain mode: the same day, asked "why" instead of "what".
 *
 * The two modes share the band and nothing else. What has to hold is that the
 * mode is a *view* of the day, not a second dialog: the editing surface goes
 * away entirely, the lanes narrow to the ones an automation actually touched,
 * and a press anywhere on the stack names one slot of one appliance -- there is
 * no "first select a lane" step, because the slot already says which lane it is
 * in.
 */
test.describe("entity day editor, explain mode", () => {
    /** Wait for the day's records to land, which is what settles the lanes. */
    async function enterExplain(page: Page): Promise<void> {
        await page.locator("scheduling-entity-day-editor")
            .locator('.mode-button[data-mode="explain"]')
            .click();
        await expect(page.locator("scheduling-entity-day-editor").locator(".explain-hint"))
            .toHaveCount(1);
        await page.waitForFunction(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return band?.shadowRoot?.querySelectorAll(".lane").length === 2;
        });
    }

    /** Press the slot covering `atMs` in one lane, as a reader does. */
    async function pressSlot(page: Page, atMs: number, laneKey: string): Promise<void> {
        const point = await trackPoint(page, atMs, laneKey);
        await page.mouse.click(point.x, point.y);
    }

    function editor(page: Page) {
        return page.locator("scheduling-entity-day-editor");
    }

    test("opens in edit mode, with the editing surface intact", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });

        await expect(editor(page).locator('.mode-button[data-mode="edit"]')).toHaveClass(/selected/);
        await expect(editor(page).locator(".edit-hint")).toHaveCount(1);
        await expect(editor(page).locator("scheduling-explanation-panel")).toHaveCount(0);
    });

    test("explaining hides the editing controls and the lanes with no automation", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });
        await enterExplain(page);

        // Nothing to author here: the editing surface goes, Add and legend and all.
        await expect(editor(page).locator(".edit-hint, .edit-panel")).toHaveCount(0);
        await expect(addButton(page)).toHaveCount(0);
        await expect(editor(page).locator(".legend")).toHaveCount(0);

        // The pump's record is null: no optimizer ever touched it, so there is
        // nothing to press it for.
        const lanes = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return [...band.shadowRoot!.querySelectorAll(".lane")]
                .map((lane: Element) => lane.getAttribute("data-lane"));
        });
        expect(lanes).toEqual(["inverter", "boiler"]);
    });

    test("reopening the editor reuses one explanation for the same lane and date", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });
        await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const original = el.hass.callWS;
            (window as any).explanationCalls = 0;
            el.hass.callWS = (message: any) => {
                if (message.type === "helman/get_schedule_explanation" && message.controllable_id === "boiler") {
                    (window as any).explanationCalls++;
                }
                return original(message);
            };
        });
        await enterExplain(page);
        // One per local day the window shows: the rest of day one, and day two.
        await page.waitForFunction(() => (window as any).explanationCalls === 2);
        await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            el.open = false;
            await el.updateComplete;
            el.open = true;
            await el.updateComplete;
        });
        await enterExplain(page);
        expect(await page.evaluate(() => (window as any).explanationCalls)).toBe(2);
    });

    test("typing in the editor keeps the derived horizon", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true });
        await tapAt(page, at("13:00"), "inverter");
        await tapAt(page, at("13:00"), "inverter");
        const sameDays = await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as EntityDayEditor;
            // The horizon as the editor hands it to its band.
            const band = () => el.shadowRoot!.querySelector("scheduling-entity-day-band") as EntityDayBand;
            const before = band().day;
            const actionEditor = el.shadowRoot!.querySelector("scheduling-entity-action-editor")!;
            const field = actionEditor.shadowRoot!.querySelector(".target-field input") as HTMLInputElement;
            field.value = "75";
            field.dispatchEvent(new Event("input", { bubbles: true }));
            await el.updateComplete;
            return band().day === before;
        });
        expect(sameDays).toBe(true);
    });

    test("the lanes are split into the window's slots, and nothing is preselected", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });
        await enterExplain(page);

        const picks = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return band.shadowRoot!.querySelectorAll('.lane[data-lane="inverter"] .slot-pick').length;
        });
        expect(picks).toBe(25);

        // A diagram nobody asked for would be about a slot nobody pressed.
        await expect(editor(page).locator(".explain-hint")).toHaveCount(1);
        await expect(editor(page).locator("scheduling-explanation-panel")).toHaveCount(0);
    });

    test("pressing a slot in any lane explains that lane's slot", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });
        await enterExplain(page);

        // The dialog was opened on the boiler; the inverter is a lane the user
        // never selected, and one press is still all it takes.
        await pressSlot(page, Date.parse(`${DAY_ONE}T13:00:00Z`), "inverter");

        const panel = editor(page).locator("scheduling-explanation-panel");
        await expect(panel).toHaveCount(1);
        await expect(panel.locator("scheduling-logic-diagram")).toHaveCount(1);
        // One optimizer on this lane, so no strip: a lone chip would restate
        // what the diagram under it is already about.
        await expect(panel.locator(".tab-strip")).toHaveCount(0);
        await expect(editor(page).locator(".explain-hint")).toHaveCount(0);
    });

    test("a lane two automations write gets a tab each, named and resulted", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });
        await enterExplain(page);

        await pressSlot(page, Date.parse(`${DAY_ONE}T13:00:00Z`), "boiler");

        const tabs = editor(page).locator("scheduling-explanation-panel").locator(".tab");
        await expect(tabs).toHaveCount(2);
        await expect(tabs.nth(0)).toHaveAttribute("data-outcome", "wrote");
        await expect(tabs.nth(1)).toHaveAttribute("data-outcome", "not_eligible");
        // The name of the automation, and what it did with the slot.
        await expect(tabs.nth(0)).toContainText("appliance_runtime");
        await expect(tabs.nth(1)).toContainText("charge_hold");
    });

    test("the answered slot stays marked, and switching back restores the editor", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true, explainable: true });
        await enterExplain(page);
        await pressSlot(page, Date.parse(`${DAY_ONE}T13:00:00Z`), "boiler");

        const marked = await page.evaluate(() => {
            const el = document.querySelector("scheduling-entity-day-editor") as DayEditor;
            const band = el.shadowRoot!.querySelector("scheduling-entity-day-band") as DayBand;
            return [...band.shadowRoot!.querySelectorAll(".slot-pick.selected")]
                .map((pick: Element) => [
                    pick.closest(".lane")?.getAttribute("data-lane"),
                    pick.getAttribute("data-slot"),
                ]);
        });
        // The lane that was pressed, and no other: the diagram below is about
        // one appliance at one hour.
        expect(marked).toEqual([["boiler", `${DAY_ONE}T13:00:00.000Z`]]);

        await editor(page).locator('.mode-button[data-mode="edit"]').click();
        await expect(editor(page).locator(".edit-hint")).toHaveCount(1);
        await expect(editor(page).locator("scheduling-explanation-panel")).toHaveCount(0);
        // The lane that was being edited is still the lane being edited.
        await expect(editor(page).locator(".lane-title")).toHaveText("Boiler");
    });

    test("snapshotDraftState captures and restoreDraftState restores unsaved drafts, block splits and lane selection", async ({ page }) => {
        await loadCardBundle(page);
        await mountEditor(page, { multiLane: true });

        // An unsaved block right after the boiler's run, held apart from it by
        // its edge; selecting the run commits that edge.
        await tapAt(page, at("19:00"), "boiler");
        await tapAt(page, at("18:00"), "boiler");
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00"]);

        const taken = await page.evaluate(async () => {
            const el = document.querySelector("scheduling-entity-day-editor") as EntityDayEditor;
            const snapshot = el.snapshotDraftState();
            (window as unknown as { __draftSnapshot: typeof snapshot }).__draftSnapshot = snapshot;

            // Reopened, so the editor re-seeds from the slots and the draft is gone.
            el.open = false;
            await el.updateComplete;
            el.open = true;
            await el.updateComplete;
            return {
                drafts: Object.keys(snapshot.drafts),
                splits: Object.fromEntries(Object.entries(snapshot.blockSplits).map(([lane, edges]) => [lane, [...edges]])),
                selected: snapshot.selectedLaneKey,
                reseeded: el.snapshotDraftState().drafts,
            };
        });
        expect(taken).toEqual({ drafts: ["boiler"], splits: { boiler: [at("19:00")] }, selected: "boiler", reseeded: {} });
        expect(await readRanges(page)).toEqual(["17:00–19:00"]);

        const restore = (target: string) => page.evaluate(async (target) => {
            const el = document.querySelector("scheduling-entity-day-editor") as EntityDayEditor;
            el.restoreDraftState((window as unknown as { __draftSnapshot: ReturnType<EntityDayEditor["snapshotDraftState"]> }).__draftSnapshot, target);
            await el.updateComplete;
            return { drafts: Object.keys(el.snapshotDraftState().drafts), selected: el.snapshotDraftState().selectedLaneKey };
        }, target);

        // Restored for another lane, the boiler's block comes back still apart from its run.
        expect(await restore("inverter")).toEqual({ drafts: ["boiler"], selected: "inverter" });
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00"]);

        expect(await restore("boiler")).toEqual({ drafts: ["boiler"], selected: "boiler" });
        expect(await readRanges(page)).toEqual(["17:00–19:00", "19:00–20:00"]);
    });
});
