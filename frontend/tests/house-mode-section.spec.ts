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
    { id: "normal", name: null, learnedHours: 1344, inUse: true },
    { id: "vacation", name: null, learnedHours: 237, inUse: true },
    { id: "guests", name: "Guests", learnedHours: 0, inUse: false },
];
const period = (id: string, mode: string, start: string, end: string | null): HouseModePeriodDTO =>
    ({ id, mode, start: `${start}:00+02:00`, end: end && `${end}:00+02:00` });

async function openHouse(page: Page, periods: HouseModePeriodDTO[], forecast: ForecastPayload | "error" = "error"): Promise<void> {
    await prepareNodeDetailPage(page);
    await page.evaluate(({ modes, periods, forecast, tree }) => {
        const stored = { modes, periods };
        window.__configureNodeDetail({
            tree, forecast, timeZone: "Europe/Prague",
            states: { "sensor.house": window.__nodeDetailState("400", "W") },
            overviews: { house: { node: "house", asOf: "2026-10-21T12:00:00+00:00", profile: null, entities: { power: "sensor.house" }, sections: [], phasePowerPolarity: null, condition: null } },
            replies: {
                "helman/get_house_modes": () => structuredClone(stored),
                "helman/save_house_mode_period": (request: any) => {
                    const id = request.period_id ?? `new-${stored.periods.length + 1}`;
                    stored.periods = [...stored.periods.filter((entry) => entry.id !== id),
                        { id, mode: request.mode, start: `${request.start}:00+02:00`, end: request.end ? `${request.end}:00+02:00` : null }];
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
        period("trip", "vacation", "2026-10-21T18:00", null),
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
