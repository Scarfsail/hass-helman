import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountSimpleCard, prepareNodeDetailPage, treeNode } from "./support/node-detail-harness";
import { treePayload, uiConfig } from "./support/payload-builders";

/**
 * The house section grouped by Home Assistant areas (#922, #924).
 *
 * Each group is the device tree cut down to an area, to the devices shared
 * between areas or to those in none, and every row shows what it adds there. The
 * rows of a group add up to the group, and the groups to the top-level devices
 * without the house's own untracked row. A parent's untracked row shows Helman's
 * own value, so the rows under a parent add up to it while that value fits the
 * readings.
 * A row that shows less than its device draws names the device's total.
 */

const AREAS = {
    attic: { area_id: "attic", name: "Attic", icon: null },
    bedroom: { area_id: "bedroom", name: "Bedroom", icon: "mdi:bed" },
    living: { area_id: "living", name: "Living room", icon: null },
};

interface NodeOptions {
    /** The one area its own consumption counts in. */
    counted?: string;
    children?: unknown[];
    unmeasured?: boolean;
    /** Its watts per bucket, the last one now. */
    history?: number[];
    estimated?: boolean;
    sensor?: string;
}

function node(id: string, powerValue: number | undefined, areaIds: string[], {
    counted, children = [], unmeasured = false, history = powerValue === undefined ? [] : [powerValue, powerValue], estimated = false, sensor,
}: NodeOptions = {}) {
    return {
        id, name: id, groups: {}, offInModes: [], areaIds, countedAreaId: counted ?? null, children,
        valueType: "default", isSource: false, isUnmeasured: unmeasured, isEstimated: estimated, powerSensorId: sensor ?? null, powerValue,
        childrenCollapsed: true, historyBuckets: 3, powerHistory: history,
        // Half from solar now and half of that in each older bucket, so the mix changes and the halves stay exact.
        sourcePowerHistory: history.map((power, i) => {
            const solar = power / 2 ** (history.length - i);
            return { solar: { power: solar, color: "#ffaa00" }, grid: { power: power - solar, color: "#4488ff" } };
        }),
    };
}

/** A parent's untracked row as published. */
const remainder = (watts: number, history?: number[]) => node("Not measured", watts, [], { unmeasured: true, sensor: "sensor.remainder", history });

async function mountSection(page: Page, { areas = AREAS as object | null, devices, states = {}, ...flags }: { areas?: object | null; devices: unknown[]; states?: object; [flag: string]: unknown }): Promise<void> {
    await loadBundle(page, "helman-house-devices-section");
    await page.evaluate(async ({ areas, devices, states, flags }) => {
        const el = document.createElement("helman-house-devices-section") as any;
        // The rows draw the devices' own values; the sensor only has to be readable.
        el.hass = { states: { "sensor.remainder": { state: "0", attributes: { unit_of_measurement: "W" } }, ...states }, language: "en", locale: { language: "en" }, areas };
        el.devices = devices;
        el.historyBuckets = 3;
        el.uiConfig = { device_groupings: [{ id: "floors", name: "Floors", groups: [] }] };
        Object.assign(el, flags);
        document.body.appendChild(el);
        await el.updateComplete;
    }, { areas, devices, states, flags });
}

/** A listed group's own row. */
const groupRow = (page: Page, name: string) => page.locator(".house-section > helman-tree-item-list > .container > helman-tree-item")
    .filter({ has: page.locator(":scope > .device > .row .deviceName", { hasText: name }) });
const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** The names of the listed groups. */
const groupNames = (page: Page) => page.evaluate(() =>
    (document.querySelector("helman-house-devices-section") as any).shadowRoot.querySelector("helman-tree-item-list").devices.map(({ name }: any) => name));

/** A listed group's member row, at any depth. */
const member = (page: Page, group: string, name: string) => groupRow(page, group).locator("helman-tree-item")
    .filter({ has: page.locator(":scope > .device > .row .deviceName", { hasText: name }) });

/** Every place where the rows do not add up: under a parent, in a group, and the groups to the top-level devices. */
const sumsOff = (page: Page) => page.evaluate(() => {
    const el = document.querySelector("helman-house-devices-section") as any;
    const off: string[] = [];
    const sum = (rows: any[], read: (row: any) => number) => rows.reduce((total, row) => total + read(row), 0);
    // Newest first, as every series ends now.
    const at = (series: any[] | undefined, age: number) => series?.[series.length - 1 - age];
    const readings: [string, (item: any) => number][] = [["power", (item) => item.powerValue ?? 0]];
    for (let age = 0; age < 5; age++) {
        readings.push([`history ${age} back`, (item) => at(item.powerHistory, age) ?? 0]);
        for (const source of ["solar", "grid"]) readings.push([`${source} ${age} back`, (item) => at(item.sourcePowerHistory, age)?.[source]?.power ?? 0]);
    }
    const check = (name: string, whole: any, parts: any[]) => {
        for (const [reading, read] of readings) {
            if (read(whole) !== sum(parts, read)) off.push(`${name}: ${reading}`);
        }
    };
    const visit = (path: string, row: any) => {
        if (row.children.length > 0) check(path, row, row.children);
        for (const child of row.children) visit(`${path} > ${child.name}`, child);
    };
    const groups = el.shadowRoot.querySelector("helman-tree-item-list").devices;
    for (const group of groups) visit(group.name, group);
    // What a device accounts for: its reading, or its devices' when they read more.
    const accountedFor = (device: any, read: (item: any) => number): number =>
        Math.max(read(device), sum(device.children.filter((child: any) => !child.isUnmeasured), (child) => accountedFor(child, read)));
    const house = el.devices.filter((device: any) => !device.isUnmeasured);
    for (const [reading, read] of readings) {
        const listed = sum(groups, read);
        const drawn = sum(house, (device) => accountedFor(device, read));
        if (listed !== drawn) off.push(`house: ${listed} W of ${drawn} W, ${reading}`);
    }
    return off;
});

/** A group's drawn rows once it is opened, indented by their depth: name, power and share, then the total and the note. A dashed row is in brackets. */
async function drawnTree(page: Page, name: string): Promise<string[]> {
    const group = groupRow(page, name);
    // The outermost first: opening a row draws the arrows of the ones in it.
    const closed = group.locator(".childrenToggle", { hasText: "►" });
    while (await closed.count() > 0) await closed.first().click();
    return group.evaluate((el) => {
        const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent?.replace(/\s+/g, " ").trim() ?? "";
        const lines = (row: Element, indent: string): string[] => {
            const list = row.shadowRoot!.querySelector(".childrenContainer > helman-tree-item-list");
            return [...list?.shadowRoot!.querySelectorAll("helman-tree-item") ?? []].flatMap((child) => {
                const root = child.shadowRoot!;
                const reading = root.querySelector("helman-tree-item-power-display")!.shadowRoot!;
                const note = text(root, ".deviceNote");
                const label = text(root, ".deviceName").replace(note, "");
                const line = `${label} ${text(reading, ".powerValue")} ${text(reading, ".powerPercentages")}`.trim();
                const drawn = [root.querySelector(".deviceContent.shared") ? `[${line}]` : line, text(reading, ".total"), note];
                return [indent + drawn.filter(Boolean).join(" | "), ...lines(child, indent + "  ")];
            });
        };
        return lines(el, "");
    });
}

const CASES: { title: string; devices: unknown[]; trees: Record<string, string[]> }[] = [
    {
        title: "a shared breaker shows its part in every group, over a device without an area too",
        devices: [
            node("Sockets", 210, ["living", "bedroom"], { children: [
                node("TV", 120, ["living"], { counted: "living" }),
                node("Bedside", 22, ["bedroom"], { counted: "bedroom" }),
                node("Router", 18, []),
                remainder(50),
            ] }),
            node("Air conditioning", 300, ["living", "bedroom"]),
            node("Pump", 40, []),
            node("Untracked", 25, [], { unmeasured: true }),
        ],
        trees: {
            "Living room": ["[Sockets 120 W 100%] | of 210 W | Also in Bedroom", "  TV 120 W 100%", "[Air conditioning 0 W] | of 300 W | Also in Bedroom"],
            "Bedroom": ["[Sockets 22 W 100%] | of 210 W | Also in Living room", "  Bedside 22 W 100%", "[Air conditioning 0 W] | of 300 W | Also in Living room"],
            "Shared between areas": ["[Air conditioning 300 W 86%] | Living room, Bedroom", "[Sockets 50 W 14%] | of 210 W | Living room, Bedroom", "  Not measured 50 W 100%"],
            "No area": ["Pump 40 W 69%", "[Sockets 18 W 31%] | of 210 W | Also in Living room, Bedroom", "  Router 18 W 100%"],
        },
    },
    {
        title: "a breaker, a strip and a lamp of one area count there whole",
        devices: [node("Breaker", 100, ["living"], { counted: "living", children: [
            node("Strip", 70, ["living"], { counted: "living", children: [node("Lamp", 40, ["living"], { counted: "living" }), node("Radio", 20, ["living"], { counted: "living" }), remainder(10)] }),
            remainder(30),
        ] })],
        trees: {
            "Living room": ["Breaker 100 W 100%", "  Strip 70 W 70%", "    Lamp 40 W 57%", "    Radio 20 W 29%", "    Not measured 10 W 14%", "  Not measured 30 W 30%"],
        },
    },
    {
        title: "a breaker over a device without an area counts its rest in no area",
        devices: [node("Breaker", 100, ["living"], { children: [
            node("Strip", 70, ["living"], { counted: "living", children: [node("Lamp", 40, ["living"], { counted: "living" }), remainder(30)] }),
            node("Clock", 5, []),
            remainder(25),
        ] })],
        trees: {
            "Living room": ["Breaker 70 W 100% | of 100 W", "  Strip 70 W 100%", "    Lamp 40 W 57%", "    Not measured 30 W 43%"],
            "No area": ["Breaker 30 W 100% | of 100 W | Also in Living room", "  Not measured 25 W 83%", "  Clock 5 W 17%"],
        },
    },
    {
        title: "a shared child is listed under its shared parent in every group",
        devices: [node("Lights", 600, ["living", "bedroom", "attic", "yard"], { children: [node("Strip", 150, ["living", "bedroom"]), remainder(450)] })],
        trees: {
            "Living room": ["[Lights 0 W 0%] | of 600 W | Also in 3 other areas", "  [Strip 0 W] | of 150 W | Also in Bedroom"],
            "Bedroom": ["[Lights 0 W 0%] | of 600 W | Also in 3 other areas", "  [Strip 0 W] | of 150 W | Also in Living room"],
            "Attic": ["[Lights 0 W] | of 600 W | Also in 3 other areas"],
            "yard": ["[Lights 0 W] | of 600 W | Also in 3 other areas"],
            "Shared between areas": ["[Lights 600 W 100%] | Serves 4 areas", "  Not measured 450 W 75%", "  [Strip 150 W 25%] | Living room, Bedroom"],
        },
    },
    {
        title: "a parent whose rest counts in one of its areas is not listed as shared",
        devices: [node("Heating", 300, ["living", "bedroom"], { counted: "living", children: [node("Valve", 50, ["bedroom"], { counted: "bedroom" }), remainder(250)] })],
        trees: {
            "Living room": ["[Heating 250 W 100%] | of 300 W | Also in Bedroom", "  Not measured 250 W 100%"],
            "Bedroom": ["[Heating 50 W 100%] | of 300 W | Also in Living room", "  Valve 50 W 100%"],
        },
    },
    {
        title: "a level without a power sensor has no rest of its own",
        devices: [node("Breaker", 100, ["living", "bedroom"], { children: [
            node("Hub", undefined, ["living", "bedroom"], { children: [node("Lamp", 40, ["living"], { counted: "living" }), node("Radio", 20, ["bedroom"], { counted: "bedroom" })] }),
            remainder(40),
        ] })],
        trees: {
            "Living room": ["[Breaker 40 W 100%] | of 100 W | Also in Bedroom", "  [Hub 40 W 100%] | Also in Bedroom", "    Lamp 40 W 100%"],
            "Bedroom": ["[Breaker 20 W 100%] | of 100 W | Also in Living room", "  [Hub 20 W 100%] | Also in Living room", "    Radio 20 W 100%"],
            "Shared between areas": ["[Breaker 40 W 100%] | of 100 W | Living room, Bedroom", "  Not measured 40 W 100%"],
        },
    },
    {
        title: "the sum of the devices wins over a parent that reads less",
        devices: [node("Breaker", 50, ["living", "bedroom"], { children: [node("Lamp", 40, ["living"], { counted: "living" }), node("Radio", 20, ["bedroom"], { counted: "bedroom" }), remainder(0)] })],
        trees: {
            "Living room": ["[Breaker 40 W 100%] | of 50 W | Also in Bedroom", "  Lamp 40 W 100%"],
            "Bedroom": ["[Breaker 20 W 100%] | of 50 W | Also in Living room", "  Radio 20 W 100%"],
            "Shared between areas": ["[Breaker 0 W] | of 50 W | Living room, Bedroom"],
        },
    },
];
for (const { title, devices, trees } of CASES) {
    test(title, async ({ page }) => {
        await mountSection(page, { devices });
        // After the user's own groupings.
        await expect(page.locator("button.chip:not(.show-toggle)")).toHaveText(["Floors", "Areas"]);
        const shared = () => page.evaluate(() => JSON.stringify((document.querySelector("helman-house-devices-section") as any).devices));
        const before = await shared();
        await chip(page, "Areas").click();
        expect(await shared()).toBe(before);

        expect(await sumsOff(page)).toEqual([]);
        expect((await groupNames(page)).sort()).toEqual(Object.keys(trees).sort());
        for (const [name, tree] of Object.entries(trees)) expect(await drawnTree(page, name), name).toEqual(tree);
    });
}

/** Helman's untracked value while it does not fit the readings: the row follows it, the breaker and its group the meters. */
const MISFITS: { title: string; breaker: unknown; group: string; watts: string; tree: string[]; histories?: Record<string, number[]> }[] = [
    {
        title: "a rest Helman does not have is no untracked row",
        breaker: node("Breaker", 17, ["living"], { counted: "living", children: [
            node("Door", 8, ["living"], { counted: "living" }), node("Gate", 8, ["living"], { counted: "living" }), remainder(0),
        ] }),
        group: "Living room",
        watts: "17 W",
        tree: ["Breaker 17 W 100%", "  Door 8 W 47%", "  Gate 8 W 47%"],
    },
    {
        title: "a rest Helman does not have leaves a shared breaker with nothing under it",
        breaker: node("Breaker", 17, ["living", "bedroom"], { children: [
            node("Door", 8, ["living"], { counted: "living" }), node("Gate", 8, ["bedroom"], { counted: "bedroom" }), remainder(0),
        ] }),
        group: "Shared between areas",
        watts: "1 W",
        tree: ["[Breaker 1 W 100%] | of 17 W | Living room, Bedroom"],
    },
    {
        title: "the untracked row shows Helman's value and history after a load switched on",
        breaker: node("Breaker", 2150, ["living"], { counted: "living", children: [
            node("Lamp", 100, ["living"], { counted: "living" }), remainder(50, [20, 50]),
        ] }),
        group: "Living room",
        watts: "2.1 kW",
        tree: ["Breaker 2.1 kW 100%", "  Lamp 100 W 5%", "  Not measured 50 W 2%"],
        histories: { Breaker: [2150, 2150], "Not measured": [20, 50] },
    },
    {
        title: "an untracked row above its breaker's reading has a share of 100 %",
        breaker: node("Breaker", 50, ["living"], { counted: "living", children: [
            node("Lamp", 5, ["living"], { counted: "living" }), remainder(2050),
        ] }),
        group: "Living room",
        watts: "50 W",
        tree: ["Breaker 50 W 100%", "  Not measured 2.0 kW 100%", "  Lamp 5 W 10%"],
    },
    {
        title: "the untracked row is drawn under a shared breaker whose history is all zero",
        breaker: node("Breaker", 100, ["living", "bedroom"], { children: [
            node("Strip", 59, ["living"], { counted: "living", children: [
                node("Lamp", 30, ["living"], { counted: "living" }), node("Radio", 30, ["living"], { counted: "living" }),
            ] }),
            node("Fan", 40, ["bedroom"], { counted: "bedroom" }),
            remainder(1),
        ] }),
        group: "Shared between areas",
        watts: "0 W",
        tree: ["[Breaker 0 W 0%] | of 100 W | Living room, Bedroom", "  Not measured 1 W 100%"],
        histories: { Breaker: [0, 0], "Not measured": [1, 1] },
    },
];
for (const { title, breaker, group, watts, tree, histories = {} } of MISFITS) {
    test(title, async ({ page }) => {
        await mountSection(page, { devices: [breaker] });
        await chip(page, "Areas").click();
        expect(await drawnTree(page, group)).toEqual(tree);
        await expect(groupRow(page, group).locator("> .device > .row .powerValue")).toHaveText(watts);
        await expect(member(page, group, "Breaker").locator(".childrenToggle")).toHaveCount(tree.length > 1 ? 1 : 0);
        for (const [name, history] of Object.entries(histories)) {
            const area = member(page, group, name).locator("> .device > .row helman-power-history-area");
            expect(await area.evaluate((area: any) => area.historyToRender), name).toEqual(history);
            // A band per source, unless there is nothing to draw.
            await expect(area.locator("path.fill"), name).toHaveCount(history.some((watts) => watts > 0) ? 2 : 0);
        }
    });
}

test("histories of different lengths add up bucket by bucket", async ({ page }) => {
    await mountSection(page, { devices: [
        node("Breaker", 100, ["living", "bedroom"], { history: [90, 180, 100], children: [
            node("Lamp", 40, ["living"], { counted: "living", history: [30, 40] }),
            // Longer than its parent's, and once above it.
            node("Radio", 20, ["bedroom"], { counted: "bedroom", history: [15, 95, 25, 20] }),
            remainder(40, [0, 125, 40]),
        ] }),
        node("Heater", 5, ["living"], { counted: "living", history: [5] }),
    ] });
    await chip(page, "Areas").click();
    expect(await sumsOff(page)).toEqual([]);
    for (const name of ["Living room", "Bedroom", "Shared between areas"]) await drawnTree(page, name);
    const history = (group: string, name: string) => member(page, group, name).first()
        .locator("> .device > .row helman-power-history-area").evaluate((area: any) => [area.historyToRender, area.maxHistoryPower]);
    // Each on the scale of the row it is under.
    expect(await history("Living room", "Breaker")).toEqual([[30, 40], 45]);
    expect(await history("Living room", "Lamp")).toEqual([[30, 40], 40]);
    expect(await history("Bedroom", "Breaker")).toEqual([[15, 95, 25, 20], 95]);
    expect(await history("Shared between areas", "Not measured")).toEqual([[0, 125, 40], 125]);
});

test("a shared device without children adds nothing in an area and everything between them", async ({ page }) => {
    await mountSection(page, { devices: [
        node("Fan", 300, ["living", "bedroom"], { estimated: true }),
        node("Heater", 0, ["living"], { counted: "living" }),
    ] });
    await chip(page, "Areas").click();
    expect(await drawnTree(page, "Living room")).toEqual(["[Fan 0 W] | of ≈300 W | Also in Bedroom", "Heater 0 W 0%"]);
    expect(await drawnTree(page, "Shared between areas")).toEqual(["[Fan ≈300 W 100%] | Living room, Bedroom"]);

    const drawn = (group: string, name: string) => member(page, group, name).evaluate((row) => {
        const { classList } = row.shadowRoot!.querySelector(".deviceContent")!;
        return { muted: classList.contains("muted"), dimmed: classList.contains("is-off"), history: (row.shadowRoot!.querySelector("helman-power-history-area") as any).historyToRender };
    });
    expect(await drawn("Living room", "Fan")).toEqual({ muted: true, dimmed: false, history: [] });
    // Off, and it counts here: its history stays.
    expect(await drawn("Living room", "Heater")).toEqual({ muted: false, dimmed: true, history: [0, 0] });
    expect(await drawn("Shared between areas", "Fan")).toEqual({ muted: false, dimmed: false, history: [300, 300] });
});

test("the arrow goes when the untracked rest drops below 1 W, and the row opens again with it", async ({ page }) => {
    await mountSection(page, { devices: [
        node("Breaker", 90, ["living", "bedroom"], { children: [node("Lamp", 40, ["living"], { counted: "living" }), node("Radio", 20, ["bedroom"], { counted: "bedroom" }), remainder(30)] }),
    ] });
    await chip(page, "Areas").click();
    await drawnTree(page, "Shared between areas");
    const breaker = member(page, "Shared between areas", "Breaker");
    const read = (watts: number) => page.evaluate((watts) => {
        const el = document.querySelector("helman-house-devices-section") as any;
        const [breaker] = el.devices;
        breaker.powerValue = watts;
        breaker.children.find((child: any) => child.isUnmeasured).powerValue = watts - 60;
        el.historyRevision = (el.historyRevision ?? 0) + 1;
    }, watts);
    await expect(breaker.locator(".childrenToggle")).toHaveText("▼");
    await expect(breaker.locator(".childrenContainer")).toHaveCount(1);

    await read(60.4);
    await expect(breaker.locator(".childrenToggle")).toHaveCount(0);
    await expect(breaker.locator(".childrenContainer")).toHaveCount(0);
    // Still counted.
    expect(await sumsOff(page)).toEqual([]);

    await read(90);
    await expect(breaker.locator(".childrenToggle")).toHaveText("▼");
    await expect(breaker.locator(".childrenContainer")).toHaveCount(1);
});

test("an unreadable device adds nothing, and the parent keeps the rest or its devices' power", async ({ page }) => {
    const watts = (state: string) => ({ state, attributes: { unit_of_measurement: "W" } });
    const lamp = (id: string) => node(id, 20, ["bedroom"], { counted: "bedroom", sensor: "sensor.lamp" });
    await mountSection(page, {
        states: { "sensor.breaker": watts("61"), "sensor.lamp": watts("20"), "sensor.off": watts("unavailable") },
        devices: [
            node("Breaker", 61, ["living", "bedroom"], { sensor: "sensor.breaker", children: [
                node("Socket", 0, ["living"], { counted: "living", sensor: "sensor.off" }), lamp("Lamp"), remainder(41),
            ] }),
            node("Lights", 0, ["living", "bedroom"], { sensor: "sensor.off", children: [lamp("Bulb"), remainder(0)] }),
        ],
    });
    await chip(page, "Areas").click();
    expect(await sumsOff(page)).toEqual([]);
    expect(await drawnTree(page, "Bedroom")).toEqual([
        "[Breaker 20 W 50%] | of 61 W | Also in Living room", "  Lamp 20 W 100%",
        "[Lights 20 W 50%] | Also in Living room", "  Bulb 20 W 100%",
    ]);
    expect(await drawnTree(page, "Living room")).toEqual(["[Breaker 0 W 0%] | of 61 W | Also in Bedroom", "  Socket —", "[Lights —] | Also in Bedroom"]);
    expect(await drawnTree(page, "Shared between areas")).toEqual(["[Breaker 41 W 100%] | of 61 W | Living room, Bedroom", "  Not measured 41 W 100%", "[Lights —] | Living room, Bedroom"]);
});

test("empty areas and No area follow their settings", async ({ page }) => {
    const devices = [node("Heater", 300, ["living"], { counted: "living" }), node("Pump", 40, [])];
    await mountSection(page, { devices });
    await chip(page, "Areas").click();
    expect(await groupNames(page)).toEqual(["Living room", "No area"]);

    await page.evaluate(() => Object.assign(document.querySelector("helman-house-devices-section") as any, { showEmptyGroups: true, showOthersGroup: false }));
    await expect.poll(() => groupNames(page)).toEqual(["Attic", "Bedroom", "Living room"]);
});

test("there is no Areas chip while no device serves an area", async ({ page }) => {
    await mountSection(page, { devices: [node("Pump", 40, [])] });
    await expect(page.locator("button.chip:not(.show-toggle)")).toHaveText(["Floors"]);
});

test("the areas' names arrive after the first draw", async ({ page }) => {
    await mountSection(page, { areas: null, devices: [node("Heater", 300, ["living"], { counted: "living" })] });
    await chip(page, "Areas").click();
    expect(await groupNames(page)).toEqual(["living"]);

    await page.evaluate((areas) => {
        const el = document.querySelector("helman-house-devices-section") as any;
        el.hass = { ...el.hass, areas };
    }, AREAS);
    await expect.poll(() => groupNames(page)).toEqual(["Living room"]);
});

test("a detail opened from any group lists every subdevice", async ({ page }) => {
    const device = (id: string, name: string, overrides = {}) =>
        treeNode({ id, displayName: name, powerSensorId: `sensor.${id}`, energyEntityId: `sensor.${id}_energy`, ...overrides });
    const tree = treePayload({
        sources: [treeNode({ id: "solar", displayName: "Solar", powerSensorId: "sensor.solar", isSource: true, sourceType: "solar" })],
        consumers: [treeNode({
            id: "house", displayName: "House", powerSensorId: "sensor.house",
            children: [device("sockets", "Sockets", {
                areaIds: ["living", "bedroom"],
                children: [
                    device("lamp", "Lamp", { areaIds: ["living"], countedAreaId: "living" }),
                    device("radio", "Radio", { areaIds: ["bedroom"], countedAreaId: "bedroom" }),
                    treeNode({ id: "sockets_unmeasured", displayName: "", powerSensorId: "sensor.sockets_rest", isUnmeasured: true }),
                ],
            })],
        })],
        uiConfig: uiConfig(),
    });
    await prepareNodeDetailPage(page);
    await page.evaluate(({ tree, areas }) => {
        const watts = (value: string) => window.__nodeDetailState(value, "W");
        window.__configureNodeDetail({
            tree,
            states: { "sensor.solar": watts("0"), "sensor.house": watts("900"), "sensor.sockets": watts("300"), "sensor.lamp": watts("100"), "sensor.radio": watts("50"), "sensor.sockets_rest": watts("150") },
            hass: { user: { is_admin: false }, areas },
            replies: { "helman/get_device_stats": null, "recorder/statistic_during_period": { change: 1 } },
        });
    }, { tree, areas: AREAS });
    await mountSimpleCard(page, undefined, "helman-card");
    await chip(page, "Areas").click();

    for (const group of ["Bedroom", "Shared between areas"]) {
        const row = groupRow(page, group);
        await row.locator(".childrenToggle").first().click();
        await row.locator("helman-tree-item .deviceName", { hasText: "Sockets" }).click();
        await expect(page.locator("node-detail-dialog [slot=headerTitle]")).toHaveText("Sockets");
        await expect(page.locator("helman-subdevice-list .user-row .user-name")).toHaveText(["Lamp", "Radio", "Not measured"]);
        await page.locator("node-detail-dialog ha-dialog").evaluate((dialog: any) => dialog.close());
        await expect(page.locator("node-detail-dialog")).toHaveCount(0);
    }
});
