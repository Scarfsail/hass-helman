import { resolve } from "node:path";
import { test, expect, type Page } from "@playwright/test";

import type { TreePayload } from "../cards/helman-api";
import { loadBundle, nextFrame } from "./support/card-page";
import type { HouseStatus } from "./support/elements";
import { HA_DIALOG_STUB } from "./support/ha-dialog-stub";
import { mockRequests, type MockRequest } from "./support/mock-hass";
import { cardTree } from "./support/payload-builders";

/**
 * `helman-house-status` puts the house's icon and the pills of its sources on
 * another dashboard's card, a separate element for each.
 *
 * What it shows is held against the real house detail, opened beside it on the
 * same states. It opens nothing itself: a tap leaves as `helman-open-node`.
 */

const PERF = resolve(__dirname, "../perf");

type Powers = Record<"solar" | "house" | "battery" | "grid", number | "unavailable">;

/** The battery positive charging, the grid positive importing. */
const SEVERAL: Powers = { solar: 1200, house: 2400, battery: -900, grid: 300 };

declare global {
    interface Window {
        __statusHass: any;
        __events: string[];
        /** A new `hass` with these powers, keeping every other state object. */
        __withPowers: (powers: Partial<Powers>) => any;
        /** Hand the latest `hass` to both elements. */
        __pushHass: (hass: any) => void;
    }
}

/** Load the bundle, with a hass at `powers` on `window.__statusHass` and every public and internal open request logged. */
async function setup(page: Page, powers: Powers = SEVERAL, { language = "en", tree = cardTree() }: { language?: string; tree?: TreePayload } = {}): Promise<void> {
    await loadBundle(page, "helman-house-status");
    await page.addScriptTag({ content: HA_DIALOG_STUB });
    await page.evaluate(({ powers, language, tree }) => {
        window.__events = [];
        document.addEventListener("helman-open-node", (event) => window.__events.push((event as CustomEvent).detail.node));
        document.addEventListener("helman-node-detail-request", () => window.__events.push("internal request"));
        const overview = { asOf: "2026-10-21T12:00:00+00:00", profile: null, entities: { power: "sensor.house" }, sections: [], phasePowerPolarity: null, condition: null };
        window.__statusHass = {
            language, locale: { language }, config: { time_zone: "UTC" }, states: {},
            ...window.__mockHass({
                "helman/get_device_tree": tree,
                "helman/get_node_detail": (request: MockRequest) => {
                    if (request.node !== "house" || request.section) throw new Error("not in this fixture");
                    return { node: "house", ...overview };
                },
            }),
        };
        window.__withPowers = (next) => {
            const states = { ...window.__statusHass.states };
            for (const [node, value] of Object.entries(next)) {
                states[`sensor.${node}`] = { state: String(value), attributes: { unit_of_measurement: "W" } };
            }
            return window.__statusHass = { ...window.__statusHass, states };
        };
        window.__pushHass = (hass) => {
            for (const element of document.querySelectorAll("helman-house-status")) (element as HouseStatus).hass = hass;
        };
        window.__withPowers(powers);
    }, { powers, language, tree });
}

/** Both variants, the pills `width` px wide, in a consumer's own box. */
async function mount(page: Page, width = 480): Promise<void> {
    await page.evaluate((width) => {
        for (const variant of ["house", "sources"] as const) {
            const box = document.createElement("div");
            box.style.cssText = `margin: 40px; width: ${width}px`;
            const element = document.createElement("helman-house-status") as HouseStatus;
            element.variant = variant;
            element.hass = window.__statusHass;
            box.appendChild(element);
            document.body.appendChild(box);
        }
    }, width);
}

const house = (page: Page) => page.locator("helman-house-status").first();
const sources = (page: Page) => page.locator("helman-house-status").last();
const pills = (page: Page) => sources(page).locator(".pill");

/** Everything a gauge's pills show: figures, order, fill, colour and glow. */
const drawn = (page: Page, root: string) => page.locator(`${root} helman-flow-gauge .pill`).evaluateAll((buttons) => buttons.map((button) => ({
    icon: button.querySelector("ha-icon")!.getAttribute("icon"),
    figure: button.querySelector(".figure")!.textContent,
    active: button.hasAttribute("data-active"),
    rate: button.getAttribute("data-rate"),
    style: button.getAttribute("style"),
})));

/** The house illustration's inputs. */
const illustration = (page: Page, root: string) => page.locator(`${root} simple-card-house`)
    .evaluate((icon: any) => ({ power: icon.power, sourceColor: icon.sourceColor ?? null, compact: icon.compact }));

for (const [name, powers, figures, main] of [
    ["several sources at once", SEVERAL, ["1.2 kW 50 %", "900 W 38 %", "300 W 13 %"], "solar"],
    ["the battery giving the most", { solar: 150, house: 463, battery: -283, grid: 30 }, ["150 W 32 %", "283 W 61 %", "30 W 6 %"], "battery"],
    ["solar charging the battery", { solar: 6500, house: 900, battery: 3200, grid: -2400 }, ["900 W 100 %", "0 W", "0 W"], "solar"],
    ["the grid supplying the house while the battery charges", { solar: 600, house: 1000, battery: 2000, grid: 2400 }, ["0 W", "0 W", "1.0 kW 100 %"], "grid"],
    ["solar exporting", { solar: 3000, house: 500, battery: 0, grid: -2500 }, ["500 W 100 %", "0 W", "0 W"], "solar"],
    ["the battery exporting", { solar: 0, house: 500, battery: -2000, grid: -1500 }, ["0 W", "500 W 100 %", "0 W"], "battery"],
    ["the house idle", { solar: 0, house: 50, battery: 0, grid: 50 }, ["0 W", "0 W", "0 W"], null],
    ["the house below 50 W", { solar: 0, house: 30, battery: 0, grid: 30 }, ["0 W", "0 W", "0 W"], null],
    ["no solar reading", { ...SEVERAL, solar: "unavailable" }, ["0 W", "0 W", "0 W"], null],
    ["no battery reading", { ...SEVERAL, battery: "unavailable" }, ["0 W", "0 W", "0 W"], null],
    ["no house reading", { ...SEVERAL, house: "unavailable" }, ["0 W", "0 W", "0 W"], null],
] satisfies [string, Powers, string[], string | null][]) {
    test(`it shows what the house detail shows: ${name}`, async ({ page }) => {
        await setup(page, powers);
        await mount(page);
        await page.evaluate(() => {
            const detail = document.createElement("helman-entity-detail") as any;
            detail.hass = window.__statusHass;
            detail.node = "house";
            document.body.appendChild(detail);
        });
        await expect(page.locator("node-detail-house-content helman-flow-gauge .pill")).toHaveCount(3);
        await expect(pills(page).first()).toBeVisible();

        const shown = await drawn(page, "helman-house-status");
        expect(shown.map(({ figure }) => figure)).toEqual(figures);
        expect(shown).toEqual(await drawn(page, "node-detail-house-content"));

        const color = main && `var(--helman-${main})`;
        const icon = await illustration(page, "helman-house-status");
        expect(icon.sourceColor).toBe(color);
        expect(icon).toEqual(await illustration(page, "node-detail-house-content"));
        const halos = await house(page).locator(".halo").evaluateAll((halos) => halos.map((halo) => halo.getAttribute("style")));
        expect(halos).toEqual(color ? [expect.stringContaining(color)] : []);
    });
}

test("a tap on the house or a pill fires helman-open-node once and opens nothing", async ({ page }) => {
    await setup(page);
    await mount(page);
    const targets = { house: house(page).locator("button"), solar: pills(page).nth(0), battery: pills(page).nth(1), grid: pills(page).nth(2) };
    for (const [node, target] of Object.entries(targets)) {
        for (const activate of [() => target.click(), () => target.press("Enter")]) {
            await activate();
            expect(await page.evaluate(() => window.__events.splice(0))).toEqual([node]);
        }
    }
    await expect(page.locator("node-detail-dialog")).toHaveCount(0);
});

for (const [language, names] of [
    ["en", ["House", "Solar · 1.2 kW · 50 %", "Battery · 900 W · 38 %", "Grid · 300 W · 13 %"]],
    ["cs", ["Dům", "Solární panely · 1.2 kW · 50 %", "Baterie · 900 W · 38 %", "Síť · 300 W · 13 %"]],
] as const) {
    test(`every button keeps its name where the percentage does not fit (${language})`, async ({ page }) => {
        await setup(page, SEVERAL, { language });
        await mount(page, 260);
        for (const name of names) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
        await expect(sources(page).locator(".percent").first()).toBeHidden();
        // The pills alone: no title line above them, no popup over them.
        await pills(page).first().hover();
        await expect(sources(page).locator(".gauge-title, .popup")).toHaveCount(0);
    });
}

test("the halo and the pills beat, and hold still with motion reduced", async ({ page }) => {
    await setup(page);
    await mount(page);
    await expect(pills(page).first()).toBeVisible();
    const beating = () => page.locator("helman-house-status").locator(".halo, .pill")
        .evaluateAll((elements) => elements.flatMap((element) => element.getAnimations({ subtree: true })).length);
    // The halo and the three pills.
    await expect.poll(beating).toBe(4);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(beating).toBe(0);
    await expect(house(page).locator(".halo")).toHaveCSS("opacity", "0.6");
});

test("it renders only when a state it shows changes", async ({ page }) => {
    await setup(page);
    await page.addScriptTag({ path: resolve(PERF, "perf-init.js") });
    await page.addScriptTag({ path: resolve(PERF, "perf-instrument.js") });
    await mount(page);
    await expect(pills(page).first()).toBeVisible();
    await nextFrame(page);

    /** Renders of both elements while each `hass` that `push` makes is handed over in a frame of its own. */
    const renders = (push: "replaced" | "other state" | "house") => page.evaluate(async (push) => {
        window.__perfReset();
        for (let i = 0; i < 5; i += 1) {
            const hass = push === "house" ? window.__withPowers({ house: 3000 + i })
                : push === "other state" ? { ...window.__statusHass, states: { ...window.__statusHass.states, "sensor.other": { state: String(i), attributes: {} } } }
                : { ...window.__statusHass };
            window.__pushHass(hass);
            await new Promise((frame) => requestAnimationFrame(frame));
        }
        return window.__perfSnapshot().el["helman-house-status"].renders;
    }, push);

    expect(await renders("replaced")).toBe(0);
    expect(await renders("other state")).toBe(0);
    expect(await renders("house")).toBe(10);
    // Neither the history nor the inverter is read, and the two elements share one tree request.
    expect((await mockRequests(page)).map(({ type }) => type)).toEqual(["helman/get_device_tree"]);
});

/** Each element's height, px. */
const heights = (page: Page) => page.locator("helman-house-status").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));

test("while loading it is invisible at its own height", async ({ page }) => {
    await setup(page);
    await page.evaluate((tree) => {
        window.__setMockReply(window.__statusHass, "helman/get_device_tree", () => new Promise((resolve) => {
            (window as any).__releaseTree = () => resolve(tree);
        }));
    }, cardTree());
    await mount(page);
    await expect(pills(page)).toHaveCount(3);
    await expect(pills(page).first()).toBeHidden();
    await expect(house(page).locator("button")).toBeHidden();
    const loading = await heights(page);

    await page.evaluate(() => (window as any).__releaseTree());
    await expect(pills(page).first()).toBeVisible();
    await expect(house(page).locator("button")).toBeVisible();
    expect(await heights(page)).toEqual(loading);
    expect(loading).toEqual([40, 30]);
});

test("a failed load stays invisible at the same height, until a config change loads it", async ({ page }) => {
    await setup(page);
    await page.evaluate(() => window.__setMockReply(window.__statusHass, "helman/get_device_tree", new Error("not ready")));
    const failed = page.waitForEvent("console", (message) => message.text().includes("failed to load the device tree"));
    await mount(page);
    await failed;
    await nextFrame(page);
    await expect(pills(page).first()).toBeHidden();
    await expect(house(page).locator("button")).toBeHidden();
    expect(await heights(page)).toEqual([40, 30]);

    await page.evaluate((tree) => {
        window.__setMockReply(window.__statusHass, "helman/get_device_tree", tree);
        window.__fireDataChanged("config");
    }, cardTree());
    await expect(pills(page).first()).toHaveText("1.2 kW 50 %");
    await expect(house(page).locator("button")).toBeVisible();
});

test("a config change reloads the tree, and the pills follow the new meter", async ({ page }) => {
    await setup(page);
    await mount(page);
    await expect(pills(page).first()).toHaveText("1.2 kW 50 %");

    const tree = cardTree();
    tree.sources.find((node) => node.sourceType === "solar")!.powerSensorId = "sensor.roof";
    await page.evaluate((tree) => {
        window.__pushHass({ ...window.__statusHass, states: { ...window.__statusHass.states, "sensor.roof": { state: "600", attributes: { unit_of_measurement: "W" } } } });
        window.__setMockReply(window.__statusHass, "helman/get_device_tree", tree);
        window.__fireDataChanged("config");
    }, tree);
    await expect(pills(page).first()).toHaveText("600 W 25 %");
});

test("a new connection loads its own tree, and a late answer of the old one is dropped", async ({ page }) => {
    await setup(page);
    await page.evaluate((tree) => {
        window.__setMockReply(window.__statusHass, "helman/get_device_tree", () => new Promise((resolve) => {
            (window as any).__releaseTree = () => resolve(tree);
        }));
    }, cardTree());
    await mount(page);
    await expect(pills(page).first()).toBeHidden();

    const tree = cardTree();
    tree.sources.find((node) => node.sourceType === "solar")!.powerSensorId = "sensor.roof";
    await page.evaluate((tree) => {
        const { states } = window.__statusHass;
        window.__statusHass = {
            ...window.__statusHass, ...window.__mockHass({ "helman/get_device_tree": tree }),
            states: { ...states, "sensor.roof": { state: "600", attributes: { unit_of_measurement: "W" } } },
        };
        window.__pushHass(window.__statusHass);
    }, tree);
    await expect(pills(page).first()).toHaveText("600 W 25 %");

    await page.evaluate(() => (window as any).__releaseTree());
    await nextFrame(page);
    await expect(pills(page).first()).toHaveText("600 W 25 %");
});

test("it takes hass after connecting, and shows the current states when it is put back", async ({ page }) => {
    await setup(page);
    await page.evaluate(() => {
        const element = document.createElement("helman-house-status") as HouseStatus;
        element.variant = "sources";
        document.body.appendChild(element);
    });
    await expect(pills(page).first()).toBeHidden();
    await page.evaluate(() => window.__pushHass(window.__statusHass));
    await expect(pills(page).first()).toHaveText("1.2 kW 50 %");

    await page.evaluate(() => {
        const element = document.querySelector("helman-house-status") as HouseStatus;
        element.remove();
        element.hass = window.__withPowers({ solar: 600 });
        document.body.appendChild(element);
    });
    await expect(pills(page).first()).toHaveText("600 W 25 %");
    // And it goes on following them.
    await page.evaluate(() => window.__pushHass(window.__withPowers({ solar: 1800 })));
    await expect(pills(page).first()).toHaveText("1.8 kW 75 %");
});
