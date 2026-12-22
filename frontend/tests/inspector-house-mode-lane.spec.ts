import { expect, test, type Locator, type Page } from "@playwright/test";
import type { HouseModePeriodDTO } from "../cards/helman-api";
import { loadBundle, nextFrame } from "./support/card-page";
import { installFixedClock } from "./support/fixed-clock";
import { HA_DIALOG_STUB } from "./support/ha-dialog-stub";
import { inspectorElement, mountInspector, pressStop } from "./support/inspector";
import { mockRequests, type MockReply } from "./support/mock-hass";
import { TOMORROW, mountThreeDays, mouseDrag, plotBox, pressPill, readView } from "./support/pan-inspector";
import { cardTree, daySeries, houseModesPayload } from "./support/payload-builders";

/**
 * The house mode lane above the inspector's energy chart: which periods it
 * draws and where, when it reads them, and the House detail a tap opens.
 */

const vacation = (start: string, end: string | null, id = "trip"): HouseModePeriodDTO => ({ id, mode: "vacation", start, end });
const lane = (page: Page) => page.locator("helman-solar-house-mode-lane");
const bars = (page: Page) => lane(page).getByRole("button");

/** Where a bar lies, in minutes of the drawn day, read off its box against the chart's plot. */
async function minutesOf(page: Page, bar: Locator): Promise<[from: number, to: number]> {
    const [box, plot, view] = [(await bar.boundingBox())!, await plotBox(page), await readView(page)];
    const minutes = (x: number) => Math.round(view.start + ((x - plot.left) / plot.width) * (view.end - view.start));
    return [minutes(box.x), minutes(box.x + box.width)];
}

async function expectMinutes(page: Page, bar: Locator, [from, to]: readonly [number, number]): Promise<void> {
    const drawn = await minutesOf(page, bar);
    // Within a pixel, which is a minute and a quarter at the width these mount.
    expect(Math.abs(drawn[0] - from)).toBeLessThanOrEqual(2);
    expect(Math.abs(drawn[1] - to)).toBeLessThanOrEqual(2);
}

const reads = async (page: Page) => (await mockRequests(page)).filter((request) => request.type === "helman/get_house_modes").length;

/** Answer `command` with plain data, or fail it, from now on. */
async function reply(page: Page, command: string, response: MockReply | "error"): Promise<void> {
    await inspectorElement(page).evaluate((inspector, { command, response }) =>
        window.__setMockReply(inspector.hass, command, response === "error" ? new Error("backend down") : response), { command, response });
}

async function announce(page: Page): Promise<void> {
    const before = await reads(page);
    await page.evaluate(() => window.__fireDataChanged("house_modes"));
    await expect.poll(() => reads(page)).toBe(before + 1);
}

const UNTIL = "Vacation until Sun 25 Oct 18:00";
const OPEN = "Vacation, end not known yet";

// Home Assistant runs in Prague, two hours ahead of the browser and one from Sunday 25 October on.
for (const { name, day = "2026-10-21", start, end, minutes, label, shows = "text" } of [
    { name: "over the whole window", start: "2026-10-19T08:00:00+02:00", end: "2026-10-25T18:00:00+01:00", minutes: [0, 1440], label: UNTIL },
    { name: "that starts inside it", start: "2026-10-21T11:00:00+02:00", end: "2026-10-25T18:00:00+01:00", minutes: [660, 1440], label: UNTIL },
    { name: "that ends inside it", start: "2026-10-19T08:00:00+02:00", end: "2026-10-21T18:15:00+02:00", minutes: [0, 1095], label: "Vacation until Wed 21 Oct 18:15" },
    { name: "with an open end", start: "2026-10-21T11:00:00+02:00", end: null, minutes: [660, 1440], label: OPEN },
    { name: "that ends in another year", start: "2026-10-21T11:00:00+02:00", end: "2027-01-02T18:00:00+01:00", minutes: [660, 1440], label: "Vacation until Sat, 2 Jan 2027 18:00" },
    { name: "that ends as the day starts", start: "2026-10-19T08:00:00+02:00", end: "2026-10-21T00:00:00+02:00", minutes: null },
    { name: "that starts as the day ends", start: "2026-10-22T00:00:00+02:00", end: null, minutes: null },
    { name: "too narrow for its text", start: "2026-10-21T12:00:00+02:00", end: "2026-10-21T14:00:00+02:00", minutes: [720, 840], label: "Vacation until Wed 21 Oct 14:00", shows: "icon" },
    { name: "too narrow for its icon", start: "2026-10-21T12:00:00+02:00", end: "2026-10-21T12:15:00+02:00", minutes: [720, 735], label: "Vacation until Wed 21 Oct 12:15", shows: "bar" },
    { name: "across the clock change", day: "2026-10-25", start: "2026-10-24T20:00:00+02:00", end: "2026-10-25T18:00:00+01:00", minutes: [0, 1080], label: UNTIL },
    { name: "after the clock change", day: "2026-10-25", start: "2026-10-25T12:00:00+01:00", end: "2026-10-25T18:00:00+01:00", minutes: [720, 1080], label: UNTIL },
] as const) {
    test(`a period ${name}`, async ({ page }) => {
        await page.setViewportSize({ width: 1200, height: 900 });
        await page.clock.setFixedTime(new Date(`${day}T10:00:00Z`));
        await loadBundle(page, "helman-solar-inspector");
        // The exact periods end elsewhere, and one is of a mode without its own forecast: the lane draws neither.
        const exact = [
            vacation(start, "2026-10-26T18:07:12+01:00"),
            { ...vacation("2026-10-01T08:00:00+02:00", null, "party"), mode: "guests" },
        ];
        await mountInspector(page, {
            day: { status: "ok", timezone: "Europe/Prague", series: daySeries({ corrected: () => ({ valueWh: 100 }) }) },
            replies: { "helman/get_house_modes": houseModesPayload([vacation(start, end)], exact) },
            props: { openingWindow: "day" },
            hass: { config: { time_zone: "Europe/Prague" }, locale: { language: "en-GB" } },
        });
        await expect.poll(() => reads(page)).toBe(1);
        await nextFrame(page);
        if (minutes === null) {
            await expect(bars(page)).toHaveCount(0);
            expect((await lane(page).boundingBox())!.height).toBe(0);
            return;
        }
        const bar = bars(page);
        await expect(bar).toHaveCount(1);
        await expect.poll(() => plotBox(page).then((plot) => plot.width)).toBeGreaterThan(1000);
        await expectMinutes(page, bar, minutes);
        await expect(bar).toHaveAccessibleName(label);
        expect((await bar.getAttribute("title"))!.replace(/\s/g, " ")).toBe(label);
        await expect(bar).toHaveText(shows === "text" ? label : "");
        await expect(bar.locator("ha-icon")).toHaveCount(shows === "bar" ? 0 : 1);
        if (shows !== "bar") await expect(bar.locator("ha-icon")).toHaveJSProperty("icon", "mdi:beach");
        await expect(bar).toHaveCSS("border-bottom-color", "rgb(249, 115, 22)");
        expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    });
}

const EVERYWHERE = houseModesPayload([vacation("2026-10-01T00:00:00+00:00", null)]);
const FROM_TOMORROW = houseModesPayload([vacation(`${TOMORROW}T02:00:00+00:00`, null)]);

test("a drag past midnight continues the lane into the next day", async ({ page }) => {
    await mountThreeDays(page, { openingWindow: "day", houseModes: FROM_TOMORROW });
    await expect.poll(() => reads(page)).toBe(1);
    await expect(bars(page)).toHaveCount(0);
    await mouseDrag(page, -1 / 3);
    await expect.poll(() => readView(page)).toMatchObject({ start: 480, end: 1920 });
    await expect(bars(page)).toHaveCount(1);
    await expectMinutes(page, bars(page), [1560, 1920]);
    // Past the middle the next day is the one the minutes count from.
    await mouseDrag(page, -1 / 3);
    await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: -480, end: 960 });
    await expectMinutes(page, bars(page), [120, 960]);
});

test("a drag that starts on the lane moves the chart and opens nothing", async ({ page }) => {
    await mountThreeDays(page, { openingWindow: "day", houseModes: EVERYWHERE });
    const box = (await bars(page).boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width - 20, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 20 - box.width / 3, y, { steps: 12 });
    await page.mouse.up();
    await expect.poll(() => readView(page)).toMatchObject({ start: 480, end: 1920 });
    await nextFrame(page);
    await expect(page.locator("node-detail-dialog")).toHaveCount(0);
    // The press after it is a tap again.
    await bars(page).click();
    await expect(page.locator("node-detail-dialog")).toHaveCount(1);
});

test("the modes are read once for every day, and again when a change is announced", async ({ page }) => {
    await mountThreeDays(page, { openingWindow: "day", houseModes: EVERYWHERE });
    await expectMinutes(page, bars(page), [0, 1440]);
    await pressPill(page, TOMORROW);
    await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, loading: false });
    // Nor does a card taken out and put back on the same connection read them.
    await inspectorElement(page).evaluate(async (inspector) => {
        inspector.remove();
        document.body.appendChild(inspector);
        await inspector.updateComplete;
    });
    expect(await reads(page)).toBe(1);

    await reply(page, "helman/get_house_modes", FROM_TOMORROW);
    await announce(page);
    await expect.poll(() => minutesOf(page, bars(page)).then(([from]) => Math.round(from / 10) * 10)).toBe(120);

    // A connection made anew reads them afresh.
    await inspectorElement(page).evaluate((inspector) => {
        inspector.hass = { ...inspector.hass, connection: { ...inspector.hass.connection } };
    });
    await expect.poll(() => reads(page)).toBe(3);
});

for (const stop of ["month", "year"] as const) {
    test(`a change announced in the ${stop} view is on the lane the day view comes back with`, async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day", houseModes: EVERYWHERE });
        await expect(bars(page)).toHaveCount(1);
        await pressStop(page, stop);
        await expect(lane(page)).toHaveCount(0);
        await reply(page, "helman/get_house_modes", houseModesPayload([vacation("2026-10-21T10:00:00+00:00", null)]));
        await announce(page);
        await pressStop(page, "30");
        await expect(bars(page)).toHaveCount(1);
        await expectMinutes(page, bars(page), [600, 1440]);
        expect(await reads(page)).toBe(2);
    });
}

test("a failed read keeps the lane and the inspector working", async ({ page }) => {
    await mountThreeDays(page, { openingWindow: "day", houseModes: EVERYWHERE });
    await reply(page, "helman/get_house_modes", "error");
    await announce(page);
    await nextFrame(page);
    // Checked before the day changes, which would clear a raised error.
    await expect(bars(page)).toHaveCount(1);
    await expect(page.locator("helman-solar-inspector .body > .note")).toHaveCount(0);
    await pressPill(page, TOMORROW);
    await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, loading: false });
    await expect(bars(page)).toHaveCount(1);
    await expect(page.locator("helman-solar-inspector .body > .note")).toHaveCount(0);
});

test("an older answer never replaces a newer one", async ({ page }) => {
    await mountThreeDays(page, { openingWindow: "day" });
    await inspectorElement(page).evaluate((inspector, older) => window.__setMockReply(inspector.hass, "helman/get_house_modes",
        () => new Promise((resolve) => { (window as any).__releaseOlder = () => resolve(older); })), EVERYWHERE);
    await announce(page);
    await reply(page, "helman/get_house_modes", houseModesPayload([vacation("2026-10-21T10:00:00+00:00", null)]));
    await announce(page);
    await expect(bars(page)).toHaveCount(1);
    await page.evaluate(() => (window as any).__releaseOlder());
    await nextFrame(page);
    await expectMinutes(page, bars(page), [600, 1440]);
});

// ── The tap ─────────────────────────────────────────────────────────────────

const OVERVIEW = { node: "house", asOf: "2026-10-21T12:00:00+00:00", profile: null, entities: { house_mode: "select.mode", power: "sensor.house" },
    sections: [], phasePowerPolarity: null, condition: null };
const section = (page: Page) => page.locator("node-detail-dialog helman-house-mode-section");
const header = (page: Page) => section(page).getByRole("button", { name: "House mode" });

/** The inspector at phone height, with everything the House detail reads. */
async function mountForTap(page: Page): Promise<void> {
    await page.setViewportSize({ width: 390, height: 640 });
    await installFixedClock(page);
    await loadBundle(page, "helman-solar-inspector");
    await page.addScriptTag({ content: HA_DIALOG_STUB });
    await mountInspector(page, {
        day: { status: "ok", series: daySeries({ corrected: () => ({ valueWh: 100 }) }) },
        replies: { "helman/get_house_modes": EVERYWHERE, "helman/get_device_tree": cardTree(), "helman/get_node_detail": OVERVIEW },
        props: { openingWindow: "day" },
        hass: { states: {
            "select.mode": { entity_id: "select.mode", state: "vacation", attributes: {} },
            "sensor.house": { entity_id: "sensor.house", state: "400", attributes: { unit_of_measurement: "W" } },
        } },
    });
    await expect(bars(page)).toHaveCount(1);
}

type Answer = "overview" | "modes";
const COMMAND: Record<Answer, string> = { overview: "helman/get_node_detail", modes: "helman/get_house_modes" };

/** Hold the overview and the modes the detail reads until `answer` lets each go. */
async function holdAnswers(page: Page): Promise<void> {
    await inspectorElement(page).evaluate((inspector, commands) => {
        (window as any).__held = {};
        for (const command of commands) {
            window.__setMockReply(inspector.hass, command, () => new Promise((resolve, reject) => {
                (window as any).__held[command] = { resolve, reject };
            }));
        }
    }, Object.values(COMMAND));
}

async function answer(page: Page, which: Answer, fails: boolean): Promise<void> {
    await page.evaluate(({ command, payload, fails }) => {
        const held = (window as any).__held[command];
        if (fails) held.reject(new Error("backend down"));
        else held.resolve(payload);
    }, { command: COMMAND[which], payload: which === "overview" ? OVERVIEW : EVERYWHERE, fails });
    await nextFrame(page);
}

for (const { name, order, fails } of [
    { name: "the overview answers first", order: ["overview", "modes"], fails: null },
    { name: "the modes answer first", order: ["modes", "overview"], fails: null },
    { name: "the overview fails", order: ["modes", "overview"], fails: "overview" },
    { name: "the modes fail", order: ["overview", "modes"], fails: "modes" },
] as const) {
    test(`a tap opens the House detail at House mode when ${name}`, async ({ page }) => {
        await mountForTap(page);
        await holdAnswers(page);
        await bars(page).click();
        await expect(page.locator("node-detail-dialog [slot=headerTitle]")).toHaveText("House");
        await expect(header(page)).toHaveAttribute("aria-expanded", "true");
        await answer(page, order[0], order[0] === fails);
        // What is above it is not all there yet: the section waits.
        await expect(header(page)).not.toBeFocused();
        await answer(page, order[1], order[1] === fails);
        await expect(header(page)).toBeFocused();
        await expect(header(page)).toBeInViewport({ ratio: 1 });
        await expect(header(page)).toHaveAttribute("aria-expanded", "true");
        await expect(section(page).locator("[data-period]")).toHaveCount(fails === "modes" ? 0 : 1);
    });
}

test("folding the section holds through a refresh, and a second tap unfolds it again", async ({ page }) => {
    await mountForTap(page);
    await bars(page).click();
    await expect(header(page)).toBeFocused();
    await header(page).click();
    await expect(header(page)).toHaveAttribute("aria-expanded", "false");
    // The inspector and the open detail each read them again.
    const before = await reads(page);
    await page.evaluate(() => window.__fireDataChanged("house_modes"));
    await expect.poll(() => reads(page)).toBe(before + 2);
    await nextFrame(page);
    await expect(header(page)).toHaveAttribute("aria-expanded", "false");

    await bars(page).click();
    await expect(header(page)).toHaveAttribute("aria-expanded", "true");
    await expect(header(page)).toBeFocused();
    await expect(header(page)).toBeInViewport({ ratio: 1 });
});

test("folding the section before everything has loaded leaves the reader where they are", async ({ page }) => {
    await mountForTap(page);
    await holdAnswers(page);
    await bars(page).click();
    await header(page).click();
    await header(page).blur();
    await answer(page, "modes", false);
    await answer(page, "overview", false);
    await expect(page.locator("node-detail-dialog helman-mode-tiles")).toBeAttached();
    await expect(header(page)).toHaveAttribute("aria-expanded", "false");
    await expect(header(page)).not.toBeFocused();
});
