import type { EnergyCard } from "./support/elements";
import { expect, test, type Page } from "@playwright/test";
import type { ForecastPayload, HouseModePeriodDTO, HouseModesPayload } from "../cards/helman-api";
import { mountSimpleCard, prepareNodeDetailPage } from "./support/node-detail-harness";
import { cardTree, forecastPayload } from "./support/payload-builders";
import { mockRequests } from "./support/mock-hass";

/**
 * The House detail's House mode section, against a fake backend that keeps the
 * periods it is sent. Home Assistant runs in Prague (UTC+2 at the fixed clock,
 * Wednesday 21 October 2026, 14:00 there), the browser does not.
 */

const MODES: HouseModesPayload["modes"] = [
    { id: "normal", option: "normal", name: null, icon: null, color: null, ownForecast: true, learnedHours: 1344, inUse: true },
    { id: "vacation", option: "vacation", name: null, icon: "mdi:beach", color: "#6366f1", ownForecast: true, learnedHours: 237, inUse: true },
    { id: "unknown", option: "helman_id_test", name: "Very long house mode name", icon: null, color: null, ownForecast: false, learnedHours: 0, inUse: false },
    { id: "guests", option: "guests", name: "Guests", icon: "mdi:account-group", color: "#14b8a6", ownForecast: false, learnedHours: 0, inUse: false },
];
const period = (id: string, mode: string, start: string, end: string | null): HouseModePeriodDTO =>
    ({ id, mode, start: `${start}:00+02:00`, end: end && `${end}:00+02:00` });

async function openHouse(page: Page, periods: HouseModePeriodDTO[], forecast: ForecastPayload | "error" = "error", timers = false): Promise<void> {
    await prepareNodeDetailPage(page, { timers });
    if (timers) await page.clock.pauseAt(new Date("2026-10-21T12:00:10Z"));
    await page.evaluate(({ modes, periods, forecast, tree }) => {
        const stored = { modes, periods };
        window.__configureNodeDetail({
            tree, forecast, timeZone: "Europe/Prague",
            states: { "select.trip": window.__nodeDetailState("normal"), "sensor.house": window.__nodeDetailState("400", "W") },
            overviews: { house: { node: "house", asOf: "2026-10-21T12:00:00+00:00", profile: null, entities: { house_mode: "select.trip", power: "sensor.house" }, sections: [], phasePowerPolarity: null, condition: null } },
            replies: {
                "helman/get_house_modes": () => structuredClone({ ...stored, forecastPeriods: stored.periods.map((p) => p.id === "rounded" ? { ...p, start: "2026-10-21T18:00:00+02:00" } : p) }),
                "helman/save_house_mode_period": (request: any) => {
                    const id = request.period_id ?? `new-${stored.periods.length + 1}`;
                    const old = stored.periods.find((p) => p.id === id);
                    stored.periods = [...stored.periods.filter((entry) => entry.id !== id),
                        { id, mode: request.mode, start: request.start === "keep" ? old!.start : `${request.start}:00+02:00`,
                            end: request.end === "keep" ? old!.end : request.end ? `${request.end}:00+02:00` : null }];
                    return { success: true };
                },
                "helman/delete_house_mode_period": (request: any) => {
                    stored.periods = stored.periods.filter((entry) => entry.id !== request.period_id);
                    return { success: true };
                },
            },
        });
    }, { modes: MODES, periods, forecast, tree: cardTree() });
    await mountSimpleCard(page);
    await page.locator(".node-cell:has(simple-card-house)").click();
}

const section = (page: Page) => page.locator("helman-house-mode-section");
const summary = (page: Page) => section(page).locator("[slot=summary]");
const toggle = (page: Page) => section(page).locator("helman-detail-section").getByRole("button", { name: "House mode" }).click();
const field = (page: Page, name: string) => section(page).locator(`[data-field="${name}"]`);
const press = (page: Page, name: string) => section(page).getByRole("button", { name, exact: true }).click();

async function sent(page: Page, command: string): Promise<Record<string, unknown>[]> {
    return (await mockRequests(page)).filter((request) => request.type === command).map(({ type: _type, ...request }) => request);
}

test("a period is added, edited to an open end and deleted, without a forecast", async ({ page }) => {
    await openHouse(page, []);
    await expect(summary(page)).toHaveText("Normal");
    await toggle(page);
    await press(page, "Add period");
    // A new period starts now, in Home Assistant's time zone.
    await expect(field(page, "start-date")).toHaveValue("2026-10-21");
    await expect(field(page, "start-time")).toHaveValue("14:00");
    await press(page, "Guests");
    await field(page, "start-time").fill("18:00");
    await field(page, "end-date").fill("2026-10-23");
    await field(page, "end-time").fill("15:45");
    await press(page, "Save");
    await expect(summary(page)).toHaveText("Next: Guests today 18:00");
    const row = section(page).locator("[data-period]");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("next");
    expect(await sent(page, "helman/save_house_mode_period")).toEqual([{ mode: "guests", start: "2026-10-21T18:00", end: "2026-10-23T15:45" }]);

    await row.click();
    await expect(field(page, "end-time")).toHaveValue("15:45");
    await press(page, "Vacation");
    await field(page, "start-time").fill("12:00");
    await field(page, "open-end").check();
    await expect(field(page, "end-date")).toHaveCount(0);
    await press(page, "Save");
    await expect(summary(page)).toHaveText("Vacation, end not known yet");
    expect((await sent(page, "helman/save_house_mode_period"))[1]).toEqual({ period_id: "new-1", mode: "vacation", start: "2026-10-21T12:00" });

    await row.click();
    await press(page, "Delete");
    await expect(row).toHaveCount(0);
    await expect(summary(page)).toHaveText("Normal");
});

test("the closed row and the list say what runs, what comes next and what is over", async ({ page }) => {
    await openHouse(page, [
        period("past", "vacation", "2025-05-01T08:00", "2025-05-03T19:30"),
        period("now", "vacation", "2026-10-21T10:00", "2026-10-22T09:00"),
        period("next", "guests", "2026-10-24T09:00", "2026-10-25T01:00"),
        period("later", "gone", "2026-10-30T09:00", null),
    ]);
    await expect(summary(page)).toHaveText("Vacation until tomorrow 09:00");
    await toggle(page);
    const rows = section(page).locator("[data-period]");
    await expect(rows.locator("b")).toHaveText(["gone", "Guests", "Vacation", "Vacation"]);
    await expect(rows.locator(".tag")).toHaveText(["planned", "next", "now", "past"]);
    await expect(rows.last()).toContainText("Thu, 1 May 2025 08:00 → Sat, 3 May 2025 19:30");
    await expect(rows.first()).toContainText("end not known yet");
});

test("the list keeps to the 10 latest past periods until asked for all", async ({ page }) => {
    const day = (value: number) => String(value).padStart(2, "0");
    await openHouse(page, [
        ...Array.from({ length: 12 }, (_, i) => period(`past-${i + 1}`, "vacation", `2026-09-${day(i + 1)}T08:00`, `2026-09-${day(i + 1)}T20:00`)),
        period("now", "guests", "2026-10-21T10:00", "2026-10-22T09:00"),
        period("later", "vacation", "2026-10-30T09:00", null),
    ]);
    await toggle(page);
    const rows = section(page).locator("[data-period]");
    await expect(rows).toHaveCount(12);
    await expect(rows.last()).toHaveAttribute("data-period", "past-3");
    await press(page, "Show all (14)");
    await expect(rows).toHaveCount(14);
    await expect(section(page).locator("[data-show-all]")).toHaveCount(0);
});

test("a refused save says why and keeps what was typed, also over a reload", async ({ page }) => {
    await openHouse(page, [period("trip", "vacation", "2026-10-24T09:00", "2026-10-24T20:00")]);
    await toggle(page);
    await press(page, "Add period");
    await field(page, "end-date").fill("2026-10-25");
    const refuse = (reply: unknown) => page.evaluate((reply) => window.__setMockReply(window.__NodeDetailHass, "helman/save_house_mode_period",
        () => { if ((reply as any).code) throw reply; return reply; }), reply);
    const alert = section(page).getByRole("alert");
    for (const { reply, message } of [
        { reply: { success: false, conflict: period("trip", "vacation", "2026-10-24T09:00", "2026-10-24T20:00") }, message: "Overlaps Vacation, Sat 24 Oct 09:00 → Sat 24 Oct 20:00." },
        { reply: { code: "end_before_start" }, message: "The end must be after the start." },
        { reply: { code: "skipped_time" }, message: "This time does not exist: the clock skips it when daylight saving time starts." },
        { reply: { code: "not_loaded" }, message: "Could not be saved. Try again." },
    ]) {
        await refuse(reply);
        await press(page, "Save");
        await expect(alert).toHaveText(message);
    }
    const reads = async () => (await sent(page, "helman/get_house_modes")).length;
    const before = await reads();
    await page.evaluate(() => window.__fireDataChanged("house_modes"));
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(field(page, "end-date")).toHaveValue("2026-10-25");
});

test("the forecast chart shades the hours of another mode, an open end to the chart's edge", async ({ page }) => {
    const start = Date.parse("2026-10-21T12:00:00Z");
    const slot = (i: number) => ({ timestamp: new Date(start + i * 900_000).toISOString(), nonDeferrable: { value: 0.1, lower: 0.1, upper: 0.1 }, deferrableConsumers: [] });
    const base = forecastPayload();
    await openHouse(page, [
        period("over", "guests", "2026-10-19T09:00", "2026-10-20T09:00"),
        period("rounded", "vacation", "2026-10-21T18:07", null),
    ], { ...base, house_consumption: {
        ...base.house_consumption, status: "available", trainingWindowDays: 56, historyDaysAvailable: 42,
        actualHistory: [], currentSlot: slot(0), series: Array.from({ length: 100 }, (_, i) => slot(i + 1)),
    } });
    const content = page.locator("node-detail-house-content");
    await page.evaluate(() => document.body.style.setProperty("--divider-color", "#d4d4d8"));
    await expect(section(page).locator("helman-detail-section")).toHaveCSS("border-bottom-width", "0px");
    await expect(content.locator("helman-detail-section[data-history]")).toHaveCSS("border-bottom-width", "1px");
    await content.locator("helman-detail-section[data-forecast]").getByRole("button").first().click();
    const chart = content.locator("helman-day-line-chart");
    await expect(chart.locator("[data-area]")).toHaveCount(1);
    await expect(chart.locator(".area-label")).toHaveText("Vacation");
    const share = await chart.evaluate((element) => {
        const root = element.shadowRoot!;
        const area = root.querySelector("[data-area]")!;
        const grid = root.querySelector(".grid")!;
        const [left, right] = ["x1", "x2"].map((name) => Number(grid.getAttribute(name)));
        const x = Number(area.getAttribute("x"));
        return { from: (x - left) / (right - left), to: (x + Number(area.getAttribute("width")) - left) / (right - left) };
    });
    // 18:00 of the 36 hours from midnight to tomorrow noon.
    expect(share.from).toBeCloseTo(0.5, 2);
    expect(share.to).toBeCloseTo(1, 2);
});

for (const [original, time, date, rounded] of [
    ["2026-10-20", "10:37:12", "2026-10-22", "10:30"],
    ["2026-10-20", "10:15:30", "2026-10-22", "10:15"],
    ["2026-10-20", "23:55:00", "2026-10-23", "00:00"],
    ["2026-10-23", "23:55:10", "2026-10-23", "00:00"],
]) {
    test(`changing the date suggests a quarter hour for ${time}`, async ({ page }) => {
        await openHouse(page, [{ id: "trip", mode: "vacation", start: `${original}T${time}.000123+02:00`, end: null }]);
        await toggle(page);
        await section(page).locator("[data-period]").click();
        await field(page, "start-date").fill("2026-10-22");
        await expect(field(page, "start-time")).toHaveValue(rounded);
        await expect(field(page, "start-date")).toHaveValue(date);
        await press(page, "Save");
        expect(await sent(page, "helman/save_house_mode_period")).toEqual([
            { period_id: "trip", mode: "vacation", start: `${date}T${rounded}`, end: "keep" },
        ]);
    });
}

test("clearing a date requires a replacement and preserves the quarter-hour suggestion", async ({ page }) => {
    await openHouse(page, [{ id: "trip", mode: "vacation", start: "2026-10-20T10:37:12+02:00", end: null }]);
    await toggle(page);
    await section(page).locator("[data-period]").click();
    await field(page, "start-date").fill("");
    await expect(section(page).getByRole("button", { name: "Save" })).toBeDisabled();
    await field(page, "start-date").fill("2026-10-22");
    await expect(field(page, "start-time")).toHaveValue("10:30");
    await press(page, "Save");
    expect((await sent(page, "helman/save_house_mode_period"))[0].start).toBe("2026-10-22T10:30");
});

test("cancelling an open end restores the exact switch time", async ({ page }) => {
    await openHouse(page, [{ id: "trip", mode: "vacation", start: "2026-10-20T10:00:00+02:00", end: "2026-10-21T14:02:13+02:00" }]);
    await toggle(page);
    await section(page).locator("[data-period]").click();
    await field(page, "open-end").check();
    await field(page, "open-end").uncheck();
    await expect(field(page, "end-date")).toHaveValue("2026-10-21");
    await expect(field(page, "end-time")).toHaveValue("14:02:13");
    await press(page, "Save");
    expect((await sent(page, "helman/save_house_mode_period"))[0].end).toBe("keep");
});

test("precise endpoints survive untouched and explicit time edits clear seconds", async ({ page }) => {
    await openHouse(page, [{ id: "trip", mode: "vacation", start: "2026-10-20T10:37:12+02:00", end: "2026-10-21T15:15:30+02:00" }]);
    await toggle(page);
    const row = section(page).locator("[data-period]");
    await expect(row).toContainText("10:37:12");
    await row.click();
    await field(page, "end-time").fill("16:00:30");
    await press(page, "Save");
    expect(await sent(page, "helman/save_house_mode_period")).toEqual([
        { period_id: "trip", mode: "vacation", start: "keep", end: "2026-10-21T16:00" },
    ]);
});

async function push(page: Page, option: string) {
    await page.evaluate((option) => {
        const hass = window.__NodeDetailHass;
        const pushed = { ...hass, states: { ...hass.states, "select.trip": window.__nodeDetailState(option) } };
        window.__NodeDetailHass = pushed;
        for (const card of document.querySelectorAll("helman-card, helman-simple-card, helman-device-card")) {
            (card as EnergyCard).hass = pushed;
        }
    }, option);
}

test("the select alone updates all three House badges without reading periods", async ({ page }) => {
    const tree = cardTree();
    Object.assign(tree.consumers[0], { sourceType: "house", compact: true, houseModeEntityId: "select.trip", houseModes: MODES });
    await page.setViewportSize({ width: 340, height: 900 });
    await mountSimpleCard(page, { tree, states: { "sensor.house": { state: "400", attributes: { unit_of_measurement: "W" } } } });
    await page.evaluate(async () => {
        for (const name of ["helman-card", "helman-device-card"]) {
            const card = document.createElement(name) as any;
            await card.setConfig({ type: `custom:${name}`, ...(name === "helman-device-card" ? { node: "house" } : {}) });
            card.hass = window.__NodeDetailHass;
            document.body.appendChild(card);
        }
    });
    const badge = page.locator("simple-card-house .badge");
    await expect(page.locator("simple-card-house")).toHaveCount(3);
    await push(page, "vacation");
    // The name is for a screen reader only; what shows is the icon on a disc in the mode's colour.
    const expectDiscs = async (name: string, icon: string, color: string) => {
        await expect(page.locator("simple-card-house").getByRole("img", { name, exact: true })).toHaveCount(3);
        await expect(badge).toHaveText(["", "", ""]);
        for (const disc of await badge.all()) {
            await expect(disc).toHaveCSS("background-color", color);
            await expect(disc.locator("ha-icon")).toHaveJSProperty("icon", icon);
        }
    };
    await expectDiscs("Vacation", "mdi:beach", "rgb(99, 102, 241)");
    await push(page, "helman_id_test");
    await expectDiscs("Very long house mode name", "mdi:home-clock-outline", "rgb(59, 130, 246)");
    for (const option of ["normal", "unknown", "unavailable"]) {
        await push(page, option);
        await expect(badge).toHaveCount(0);
    }
    expect(await sent(page, "helman/get_house_modes")).toEqual([]);
});

test("House tiles use mapped options, show failures and follow live switches", async ({ page }) => {
    await openHouse(page, []);
    const tiles = page.locator("node-detail-house-content helman-mode-tiles");
    await expect(tiles.getByText("Normal")).toHaveAttribute("aria-pressed", "true");
    const look = await tiles.locator("button").evaluateAll((buttons) => buttons.map((button) =>
        [(button.querySelector("ha-icon") as HTMLElement & { icon: string }).icon, (button as HTMLElement).style.getPropertyValue("--tile-on")]));
    expect(look).toEqual([
        ["mdi:home", expect.stringContaining("--helman-house")], ["mdi:beach", "#6366f1"],
        // Without its own look a mode gets the common icon and the colour of its place.
        ["mdi:home-clock-outline", "#3b82f6"], ["mdi:account-group", "#14b8a6"],
    ]);
    await page.evaluate(() => {
        window.__setMockReply(window.__NodeDetailHass, "call_service", () => { throw new Error("disk full"); });
    });
    await tiles.getByText("Very long house mode name").click();
    await expect(tiles.getByRole("alert")).toContainText("disk full");
    expect((await sent(page, "call_service"))[0]).toMatchObject({
        domain: "select", service: "select_option", service_data: { entity_id: "select.trip", option: "helman_id_test" },
    });
    await page.evaluate((modes) => {
        window.__setMockReply(window.__NodeDetailHass, "helman/get_house_modes", {
            modes, periods: [{ id: "trip", mode: "vacation", start: "2026-10-21T13:59:58+02:00", end: null }], forecastPeriods: [],
        });
    }, MODES);
    await push(page, "vacation");
    await expect(tiles.getByText("Vacation")).toHaveAttribute("aria-pressed", "true");
    await expect(summary(page)).toHaveText("Vacation, end not known yet");
    await push(page, "unavailable");
    await expect(tiles.getByText("Normal")).toBeDisabled();
});

test("a slightly slow clock catches the precise start on its next tick", async ({ page }) => {
    await openHouse(page, [{ id: "trip", mode: "vacation", start: "2026-10-21T14:00:11+02:00", end: null }], "error", true);
    await expect(summary(page)).toHaveText("Next: Vacation today 14:00:11");
    await page.clock.runFor(30_000);
    await expect(summary(page)).toHaveText("Vacation, end not known yet");
});
