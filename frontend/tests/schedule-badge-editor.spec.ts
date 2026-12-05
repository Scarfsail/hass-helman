import type { DayEditor, DayEditorHost } from "./support/elements";
import { test, expect, type Page } from "@playwright/test";
import { scheduleSlots } from "./support/payload-builders";
import { loadBundle } from "./support/card-page";
import { mockRequests } from "./support/mock-hass";
import { installFixedClock, pauseClock } from "./support/fixed-clock";

/**
 * Pressing a scheduling badge opens the shared day editor.
 *
 * The badge only asks — it dispatches `helman-open-schedule-editor` and lets
 * whoever hosts it decide — and the answer both cards give is the same one
 * element, `scheduling-day-editor-host`, which owns the schedule, the rosters,
 * the clock and the dialog. This mounts real house consumer boxes beside a real
 * host, wired the way the power card and the inspector wire them, and asserts
 * where the dialog lands: on the pressed controllable's lane for a device row,
 * and on no lane at all for a group row, which is the editor's "pick an entity"
 * state rather than a guess between the group's children.
 */

interface FakeNode {
    id: string;
    name: string;
    deferrable?: boolean;
    controllableIds?: string[];
    children?: FakeNode[];
}

/**
 * A house with two shiftable appliances, both scheduled in the slot running now.
 *
 * The lanes the editor offers are built from live entity states, so the states
 * matter as much as the schedule: an entity Home Assistant does not know is not
 * a lane, and a press on it would land nowhere.
 */
async function installFakeBackend(page: Page): Promise<void> {
    const nowMs = await page.evaluate(() => Date.now());
    const dayStartMs = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`);
    const schedule = scheduleSlots({ slotMinutes: 60, start: new Date(dayStartMs).toISOString(), count: 24 });
    const running = schedule.slots.find((slot) => Date.parse(slot.id) <= nowMs && nowMs < Date.parse(slot.id) + 3_600_000);
    if (running) running.controllables = {
        dishwasher: { on: true, setBy: "automation" },
        boiler: { on: true, setBy: "user" },
    };
    await page.evaluate((schedule) => {
        const nowMs = Date.now();
        const appliance = (id: string, name: string) => ({
            id,
            name,
            kind: "generic",
            primaryEntityId: `switch.${id}`,
            supportsAuthoring: true,
            normalState: "off",
            metadata: { icon: "mdi:flash", scheduleCapabilities: { onOffToggle: true } },
            controls: { switch: { entityId: `switch.${id}` } },
        });
        (window as any).__roster = [appliance("dishwasher", "Dishwasher"), appliance("boiler", "Boiler")];
        (window as any).__schedule = schedule;
        (window as any).__fireConfig = () => (window as any).__onHelmanUpdate?.({ kind: "config" });

        window.__fakeHass = {
            language: "en",
            locale: { language: "en" },
            config: { time_zone: "UTC" },
            connection: {
                subscribeMessage: async (callback: (message: { kind: string }) => void) => {
                    (window as any).__onHelmanUpdate = callback;
                    return () => { (window as any).__onHelmanUpdate = null; };
                },
                // The editor asks for the forecast when it opens. There is none
                // here: the dialog draws the day perfectly well without prices,
                // and the load's own failure path is what a house with no
                // forecast configured hits anyway.
                sendMessagePromise: async () => {
                    throw new Error("no forecast in this fixture");
                },
            },
            states: {
                "switch.dishwasher": {
                    entity_id: "switch.dishwasher",
                    state: "on",
                    attributes: { friendly_name: "Dishwasher" },
                    last_changed: new Date(nowMs).toISOString(),
                },
                "switch.boiler": {
                    entity_id: "switch.boiler",
                    state: "on",
                    attributes: { friendly_name: "Boiler" },
                    last_changed: new Date(nowMs).toISOString(),
                },
            },
            callWS: window.__mockHass({
                "helman/get_schedule": async (msg: {
                    type: string;
                }) => {
                    return schedule;
                },
                "helman/get_appliances": async (msg: {
                    type: string;
                }) => {
                    if ((window as any).__deferRoster) {
                        (window as any).__deferRoster = false;
                        const oldRoster = (window as any).__roster;
                        return new Promise((resolve) => {
                            (window as any).__releaseRoster = () => resolve({ appliances: oldRoster });
                        });
                    }
                    return { appliances: (window as any).__roster };
                },
                "helman/get_entity_actual_history": async (msg: {
                    type: string;
                }) => {
                    return { entities: {} };
                },
                "helman/get_appliance_projections": async (msg: {
                    type: string;
                }) => {
                    return { appliances: [] };
                }
            }).callWS,
        };
    }, schedule);
}

/**
 * Mount the boxes and the host side by side, with the card's own wiring between
 * them: the request bubbles to the wrapper, and the wrapper opens the host.
 */
async function mount(page: Page, nodes: FakeNode[], waitForRoster = true): Promise<void> {
    await page.evaluate(async (fakeNodes) => {
        const hydrate = (node: any): any => ({
            children: [],
            valueType: "default",
            isSource: false,
            isUnmeasured: false,
            powerValue: 100,
            powerHistory: [100],
            historyBuckets: 1,
            ...node,
            ...(node.children ? { children: node.children.map(hydrate) } : {}),
        });

        const wrapper = document.createElement("div");
        const host = document.createElement("scheduling-day-editor-host") as DayEditorHost;
        host.hass = window.__fakeHass;
        host.timeZone = "UTC";
        wrapper.addEventListener("helman-open-schedule-editor", (event: any) => {
            host.openFor(event.detail.target);
        });

        const boxes = document.createElement("helman-tree-item-list") as any;
        boxes.hass = window.__fakeHass;
        boxes.devices = fakeNodes.map(hydrate);
        boxes.historyBuckets = 1;
        boxes.historyBucketDuration = 1;
        boxes.devices_full_width = true;

        wrapper.append(host, boxes);
        document.body.appendChild(wrapper);
        await host.updateComplete;
        await boxes.updateComplete;
    }, nodes);

    // The host needs its schedule and the roster before it has lanes to open
    // on; until then a press is correctly a no-op.
    if (waitForRoster) await page.waitForFunction(() => {
        const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
        return (host?.lanes?.length ?? 0) >= 2;
    });
}

/** The badge on the row with this label, as the colour its authorship tints it. */
async function badgeColor(page: Page, label: string): Promise<string> {
    return page.evaluate(async (wanted) => {
        const boxes = document.querySelector("helman-tree-item-list") as any;
        for (const row of [...boxes.shadowRoot.querySelectorAll("helman-tree-item")] as any[]) {
            await row.updateComplete;
            const content = row.shadowRoot.querySelector(".deviceContent");
            const name = (content.querySelector(".deviceName")?.textContent ?? "").trim();
            if (!name.startsWith(wanted)) continue;
            const info = content.querySelector("helman-tree-item-info");
            await info.updateComplete;
            const badge = info.shadowRoot.querySelector("helman-schedule-badge") as any;
            await badge.updateComplete;
            return (badge.shadowRoot.querySelector("ha-icon") as HTMLElement).style.color;
        }
        throw new Error(`no row labelled "${wanted}"`);
    }, label);
}

/** Press the badge on the row with this label. */
async function pressBadge(page: Page, label: string): Promise<void> {
    await page.evaluate(async (wanted) => {
        const boxes = document.querySelector("helman-tree-item-list") as any;
        for (const row of [...boxes.shadowRoot.querySelectorAll("helman-tree-item")] as any[]) {
            await row.updateComplete;
            const content = row.shadowRoot.querySelector(".deviceContent");
            // A row with children appends an expand indicator to its name.
            const name = (content.querySelector(".deviceName")?.textContent ?? "").trim();
            if (!name.startsWith(wanted)) continue;
            const info = content.querySelector("helman-tree-item-info");
            await info.updateComplete;
            const badge = info.shadowRoot.querySelector("helman-schedule-badge") as any;
            await badge.updateComplete;
            (badge.shadowRoot.querySelector("ha-icon") as HTMLElement).click();
            return;
        }
        throw new Error(`no row labelled "${wanted}"`);
    }, label);
}

/**
 * The dialog's landing state.
 *
 * `selected` is what the dialog actually armed for editing, which is the part
 * worth pinning: a null `target` that quietly selects the first lane of the
 * roster would open an editor on the inverter, an appliance nobody pressed.
 */
async function editorState(page: Page): Promise<{
    open: boolean;
    target: string | null;
    selected: string | null;
    hasHint: boolean;
}> {
    return page.evaluate(async () => {
        const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
        await host.updateComplete;
        const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
        if (!editor) return { open: false, target: null, selected: null, hasHint: false };
        await editor.updateComplete;
        return {
            open: editor.open === true,
            target: editor.target ?? null,
            selected: editor.snapshotDraftState().selectedLaneKey ?? null,
            hasHint: !!editor.shadowRoot!.querySelector(".select-hint"),
        };
    });
}

/**
 * Select the boiler's first manual run on the band and delete it.
 *
 * By keyboard: the run is the one running now, so in a window that opens
 * at now it sits at the track's left edge, under the lane's own label.
 */
async function deleteFirstBoilerRun(page: Page): Promise<void> {
    await page.locator('scheduling-entity-day-band .lane[data-lane="boiler"] .segment.authorship-user')
        .first().press("Enter");
    await page.locator("scheduling-entity-day-editor .edit-panel [data-delete]").click();
}

/** Move the page's clock a minute past the schedule's last slot, and let the now clock tick. */
async function pastLastSlot(page: Page): Promise<void> {
    const lastEndMs = await page.evaluate(() => {
        const schedule = (window as any).__schedule as { slotMinutes: number; slots: Array<{ id: string }> };
        return Date.parse(schedule.slots[schedule.slots.length - 1].id) + schedule.slotMinutes * 60_000;
    });
    await page.clock.setFixedTime(new Date(lastEndMs + 60_000));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

test.describe("the badge's now clock", () => {
    test.beforeEach(async ({ page }) => {
        // The page's timers are the test's, from before the bundle starts any.
        await installFixedClock(page, { timers: true });
        await loadBundle(page, "scheduling-day-editor-host");
        await installFakeBackend(page);
    });

    test("the badge clock pauses while the page is hidden", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);
        await expect.poll(() => badgeColor(page, "Boiler")).toContain("--schedule-authorship-user-color");
        // From here on only the test moves time, so nothing but the now clock
        // can tick the badge while the page is hidden.
        await pauseClock(page);
        const initial = await page.evaluate(() => {
            // Each tick of the badges' clock re-renders them: count the renders.
            const proto = customElements.get("helman-schedule-badge")!.prototype as unknown as { updated: (...args: unknown[]) => void };
            const updated = proto.updated;
            (window as any).badgeTickCount = 0;
            proto.updated = function (this: unknown, ...args: unknown[]) {
                (window as any).badgeTickCount++;
                return updated.apply(this, args);
            };
            (window as any).stopBadgeTicks = () => { proto.updated = updated; };
            const initial = (window as any).badgeTickCount;
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
            return initial;
        });
        await page.clock.runFor(31_000);
        const hidden = await page.evaluate(() => (window as any).badgeTickCount as number);
        const resumed = await page.evaluate(async () => {
            Object.defineProperty(document, "hidden", { configurable: true, value: false });
            document.dispatchEvent(new Event("visibilitychange"));
            // The badges render once the tick has asked them to.
            const badges: Array<HTMLElement & { updateComplete: Promise<unknown> }> = [];
            const collect = (root: ParentNode) => {
                for (const element of root.querySelectorAll("*")) {
                    if (element.localName === "helman-schedule-badge") badges.push(element as HTMLElement & { updateComplete: Promise<unknown> });
                    if (element.shadowRoot) collect(element.shadowRoot);
                }
            };
            collect(document);
            await Promise.all(badges.map((badge) => badge.updateComplete));
            const resumed = (window as any).badgeTickCount as number;
            (window as any).stopBadgeTicks();
            return resumed;
        });
        expect(hidden).toBe(initial);
        expect(resumed).toBeGreaterThan(hidden);
    });
});

test.describe("opening the day editor from a scheduling badge", () => {
    test.beforeEach(async ({ page }) => {
        await loadBundle(page, "scheduling-day-editor-host");
        await installFakeBackend(page);
    });

    test("a device row opens the editor on that controllable's lane", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);

        await pressBadge(page, "Boiler");

        expect(await editorState(page)).toEqual({
            open: true,
            target: "boiler",
            selected: "boiler",
            hasHint: false,
        });
    });

    test("a group row opens the editor on no lane at all", async ({ page }) => {
        await mount(page, [
            {
                id: "group:deferrable",
                name: "Deferrable consumption",
                deferrable: true,
                children: [
                    { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
                    { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
                ],
            },
        ]);

        await pressBadge(page, "Deferrable consumption");

        // No lane armed, and the hint naming what to press instead.
        expect(await editorState(page)).toEqual({
            open: true,
            target: null,
            selected: null,
            hasHint: true,
        });
    });

    /**
     * The band strip lost its own copy of this pipeline in the same change, so
     * this pins the other half of the contract: the strip draws its day off the
     * host's getters, and a lane press opens the host's dialog rather than one
     * of its own.
     */
    test("a band lane press opens the same host's editor", async ({ page }) => {
        await mount(page, []);
        const opened = await page.evaluate(async () => {
            const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
            const strip = document.createElement("helman-solar-schedule-band-strip") as any;
            strip.hass = window.__fakeHass;
            strip.editorHost = host;
            strip.timeZone = "UTC";
            strip.date = new Date().toISOString().slice(0, 10);
            strip.geometry = {
                width: 800,
                marginLeft: 40,
                plotWidth: 720,
                startMinutes: 0,
                endMinutes: 1440,
            };
            document.body.appendChild(strip);
            await strip.updateComplete;

            const band = strip.shadowRoot.querySelector("scheduling-entity-day-band");
            if (!band) return { lanes: 0, target: null };
            await band.updateComplete;
            // The strip must be drawing the host's lanes, or there is nothing to
            // press and nothing this test would notice.
            const lanes = band.lanes.length;
            band.dispatchEvent(new CustomEvent("entity-day-band-lane-select", {
                detail: {
                    laneKey: host.lanes.find((lane: any) => lane.target === "boiler")!.key,
                },
                bubbles: true,
                composed: true,
            }));
            await host.updateComplete;
            const editor = host.shadowRoot!.querySelector("scheduling-entity-day-editor") as DayEditor;
            return { lanes, target: editor?.target ?? null };
        });

        expect(opened.lanes).toBeGreaterThan(0);
        expect(opened.target).toBe("boiler");
    });

    /**
     * A refused write keeps the day on screen -- correctly, since the draft is
     * the only copy of it. Without the reason on screen too that reads as a
     * dead Save: nothing closes, nothing is written, and why is in the console.
     */
    test("a refused save says why and keeps the draft on screen", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);
        await pressBadge(page, "Boiler");

        // The backend refuses the batch the way its slot validator does.
        await page.evaluate(() => {
            const hass = window.__fakeHass as any;
            window.__setMockReply(hass, "helman/set_schedule", () => {
                throw {
                        code: "invalid_slots",
                        message: "Schedule slot must be within the rolling 48-hour horizon",
                };
            });
        });

        // Delete the boiler's run, so there is a draft worth writing.
        await deleteFirstBoilerRun(page);
        await page.locator("ha-button[slot=primaryAction]").click();

        await expect(page.locator(".save-error")).toContainText(
            "Schedule slot must be within the rolling 48-hour horizon",
        );
        expect((await editorState(page)).open).toBe(true);
    });

    /**
     * A write answers with the schedule it produced, so the card commits that
     * answer instead of asking again -- a second read would only race it.
     */
    test("a save commits the write's answer without re-reading the schedule", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);
        await pressBadge(page, "Boiler");
        const before = (await mockRequests(page)).length;

        await deleteFirstBoilerRun(page);
        await page.locator("ha-button[slot=primaryAction]").click();
        await expect.poll(async () => (await editorState(page)).open).toBe(false);

        const types = (await mockRequests(page)).slice(before).map((request) => request.type);
        expect(types).toContain("helman/set_schedule");
        expect(types).not.toContain("helman/get_schedule");
    });

    /**
     * The roster carries each controllable's resting state, so the badges and
     * the editor need nothing but `helman/get_appliances` to tell a scheduled
     * run from a scheduled stop.
     */
    test("the badges and the editor draw from the appliance roster alone", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);

        await expect.poll(() => badgeColor(page, "Boiler")).toContain("--schedule-authorship-user-color");
        expect(await badgeColor(page, "Dishwasher")).toContain("--schedule-authorship-automation-color");

        const types = (await mockRequests(page)).map((request) => request.type);
        expect(types).not.toContain("helman/get_controllable_entities");
        // The host and the badge source ask together, and the shared store
        // answers both with one read.
        expect(types.filter((type) => type === "helman/get_appliances")).toHaveLength(1);
    });

    test("a config change refreshes mounted editor lanes and badge decisions", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);
        expect(await badgeColor(page, "Boiler")).toContain("--schedule-authorship-user-color");

        await page.evaluate(() => {
            const roster = (window as any).__roster;
            (window as any).__roster = [
                roster[0],
                { ...roster[1], normalState: "on" },
                { ...roster[1], id: "pump", name: "Pump", primaryEntityId: "switch.pump",
                    controls: { switch: { entityId: "switch.pump" } } },
            ];
            (window.__fakeHass as any).states["switch.pump"] = {
                entity_id: "switch.pump", state: "off", attributes: { friendly_name: "Pump" },
                last_changed: new Date().toISOString(),
            };
            (window as any).__fireConfig();
        });

        await expect.poll(async () => page.evaluate(() => {
            const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
            return host.lanes.map((lane: any) => lane.target);
        })).toContain("pump");
        await expect.poll(() => badgeColor(page, "Boiler")).not.toContain("--schedule-authorship-user-color");
        const types = (await mockRequests(page)).map((request) => request.type);
        expect(types.filter((type) => type === "helman/get_appliances")).toHaveLength(2);
    });

    test("a config change during the first roster request cannot restore the old roster", async ({ page }) => {
        await page.evaluate(() => { (window as any).__deferRoster = true; });
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ], false);
        await page.waitForFunction(() => typeof (window as any).__releaseRoster === "function");
        await page.evaluate(() => {
            const roster = (window as any).__roster;
            (window as any).__roster = [roster[0], { ...roster[1], normalState: "on" }];
            (window as any).__fireConfig();
        });
        await expect.poll(async () => (await mockRequests(page))
            .filter((request) => request.type === "helman/get_appliances").length).toBe(2);
        await expect.poll(() => badgeColor(page, "Boiler")).not.toContain("--schedule-authorship-user-color");
        await page.evaluate(async () => {
            (window as any).__releaseRoster();
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        await expect.poll(() => badgeColor(page, "Boiler")).not.toContain("--schedule-authorship-user-color");
        const types = (await mockRequests(page)).map((request) => request.type);
        expect(types.filter((type) => type === "helman/get_appliances")).toHaveLength(2);
    });

    test("nothing is open until a badge is pressed", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);

        expect(await editorState(page)).toEqual({
            open: false,
            target: null,
            selected: null,
            hasHint: false,
        });
    });

    test("a schedule with nothing left ahead opens nothing", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);

        // Every slot elapsed: the editor would have nothing to draw, and a
        // dialog that renders nothing never reports itself closed.
        await pastLastSlot(page);
        const opened = await page.evaluate(async () => {
            const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
            host.openFor("boiler");
            await host.updateComplete;
            return host.shadowRoot!.querySelector("scheduling-entity-day-editor") !== null;
        });
        expect(opened).toBe(false);
        expect((await editorState(page)).open).toBe(false);
    });

    test("an open editor closes and releases the host when its horizon expires", async ({ page }) => {
        await mount(page, [
            { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
            { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
        ]);

        const mounted = () => page.evaluate(async () => {
            const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
            await host.updateComplete;
            return host.shadowRoot!.querySelector("scheduling-entity-day-editor") !== null;
        });
        await page.evaluate(async () => {
            const host = document.querySelector("scheduling-day-editor-host") as DayEditorHost;
            host.openFor("boiler");
            await host.updateComplete;
        });
        expect(await mounted()).toBe(true);
        expect((await editorState(page)).open).toBe(true);
        await pastLastSlot(page);
        await expect.poll(mounted).toBe(false);
        expect((await editorState(page)).open).toBe(false);
    });
});

declare global {
    interface Window {
        __fakeHass: Record<string, unknown>;
    }
}

/**
 * A refresh asked for while the write is in flight -- a data-changed event
 * from some other writer -- is owed once the write's answer lands, since
 * that answer may predate whatever the event announced.
 */
test("a refresh during a save re-reads the schedule once the write commits", async ({ page }) => {
    // The feed collects events for 400 ms before it tells anyone, so the test owns the timers.
    await installFixedClock(page, { timers: true });
    await loadBundle(page, "scheduling-day-editor-host");
    await installFakeBackend(page);
    await mount(page, [
        { id: "s1", name: "Dishwasher", deferrable: true, controllableIds: ["dishwasher"] },
        { id: "s2", name: "Boiler", deferrable: true, controllableIds: ["boiler"] },
    ]);
    await pressBadge(page, "Boiler");
    await page.evaluate(() => {
        const hass = window.__fakeHass as any;
        window.__setMockReply(hass, "helman/set_schedule", () => new Promise((resolve) => {
            // The write answers with the day it produced: the boiler's run deleted.
            const written = structuredClone((window as any).__schedule);
            for (const slot of written.slots) delete slot.controllables.boiler;
            (window as any).__releaseWrite = () => resolve(written);
        }));
    });
    const before = (await mockRequests(page)).length;

    await deleteFirstBoilerRun(page);
    await page.locator("ha-button[slot=primaryAction]").click();
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseWrite)).toBe("function");
    await pauseClock(page);
    // Another writer announces a schedule change, and the feed passes it on.
    await page.evaluate(() => (window as any).__onHelmanUpdate({ kind: "schedule" }));
    await page.clock.runFor(500);
    const types = async () => (await mockRequests(page)).slice(before).map((request) => request.type)
        .filter((type) => type.endsWith("_schedule"));
    expect(await types()).toEqual(["helman/set_schedule"]);

    await page.evaluate(() => (window as any).__releaseWrite());
    await expect.poll(types).toEqual(["helman/set_schedule", "helman/get_schedule"]);
});
