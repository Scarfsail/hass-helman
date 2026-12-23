import type { Locator, Page } from "@playwright/test";

import type { DayAggregatesPayload } from "../../cards/shared/data/helman-commands";
import type { FramePart } from "../../cards/helman-solar-inspector/day-ribbon-geometry";
import type { SolarInspector } from "./elements";

/**
 * The inspector's days as the specs read, press and drag them. The ribbon and
 * the calendar draw them with the same lines and only one is on screen, so one
 * set of helpers serves both.
 */

export const line = (page: Page): Locator => page.locator("helman-solar-day-line");
export const cell = (page: Page, day: string): Locator => line(page).locator(`.day[data-day="${day}"]`);

/** The bands a day's preview draws anything of, from the baseline up. */
export function previewBands(page: Page, day: string): Promise<string[]> {
    return cell(page, day).locator(".lane path:not(.tick)").evaluateAll((paths) => paths
        .filter((path) => path.getAttribute("d") !== "")
        .map((path) => path.getAttribute("class")!));
}

/** A day's SoC bars by hour, as "measured charging". */
export function socBars(page: Page, day: string): Promise<Record<number, string>> {
    return cell(page, day).locator(".soc .bar").evaluateAll((bars) => Object.fromEntries(bars.map((bar) => [
        (bar as SVGElement).dataset.hour!,
        bar.getAttribute("class")!.split(" ").slice(1).reverse().join(" "),
    ])));
}

/** Where a time stands on the days, over the previews or another part of the day, in client pixels. */
export async function spotAt(page: Page, day: string, minutes: number, part = ".lane"): Promise<{ x: number; y: number }> {
    const [box, lane] = [(await cell(page, day).boundingBox())!, (await cell(page, day).locator(part).boundingBox())!];
    return { x: box.x + (minutes / 1440) * box.width, y: lane.y + lane.height / 2 };
}

/** Press a part of the frame and move `hours` along the days; the button stays down. */
export async function holdFrame(page: Page, part: FramePart, hours: number): Promise<void> {
    const dayWidth = (await line(page).locator(".day").first().boundingBox())!.width;
    const box = (await line(page).locator(part === "middle" ? ".frame" : `.grip.${part}`).boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (hours * dayWidth) / 24, y, { steps: 8 });
}

export async function dragFrame(page: Page, part: FramePart, hours: number): Promise<void> {
    await holdFrame(page, part, hours);
    await page.mouse.up();
}

export type AggregatesRequest = { start_date: string; end_date: string; source_hourly?: boolean; house_forecast?: boolean };

/** The day-aggregate reads so far, as `first..last`. */
export async function readRanges(page: Page): Promise<string[]> {
    return page.evaluate(() => [...(window as unknown as { __requestedRanges: string[] }).__requestedRanges]);
}

/** Hold every day-aggregate read from here on, until `answerHeld` or `failHeld`. */
export async function holdAggregates(page: Page): Promise<void> {
    await page.evaluate(() => {
        const page = window as unknown as {
            __held: Array<{ message: AggregatesRequest; resolve: (reply: unknown) => void; reject: (error: Error) => void }>;
        };
        page.__held = [];
        const inspector = document.querySelector("helman-solar-inspector") as SolarInspector;
        window.__setMockReply(inspector.hass, "helman/solar_bias/day_aggregates", (message: unknown) =>
            new Promise((resolve, reject) => page.__held.push({ message: message as AggregatesRequest, resolve, reject })));
    });
}

export function heldRanges(page: Page): Promise<string[]> {
    return page.evaluate(() => (window as unknown as { __held: Array<{ message: AggregatesRequest }> }).__held
        .map(({ message }) => `${message.start_date}..${message.end_date}`));
}

/** Answer the held read `index`, with `extra` over the usual reply; without days in `empty`. */
export async function answerHeld(page: Page, index: number, extra: Partial<DayAggregatesPayload> = {}, empty: string[] = []): Promise<void> {
    await page.evaluate(({ index, extra, empty }) => {
        const page = window as unknown as {
            __held: Array<{ message: AggregatesRequest; resolve: (reply: unknown) => void }>;
            __dayAggregates: (message: AggregatesRequest) => DayAggregatesPayload;
        };
        const { message, resolve } = page.__held[index];
        const reply = page.__dayAggregates(message);
        resolve({ ...reply, days: reply.days.filter((row) => !empty.includes(row.date)), ...extra });
    }, { index, extra, empty });
}

/** A one-finger drag from a point, as the browser itself sees it: native scrolling included. */
export async function touchDrag(page: Page, from: { x: number; y: number }, dx: number, dy = 0): Promise<void> {
    const session = await page.context().newCDPSession(page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", share?: number) => session.send("Input.dispatchTouchEvent", {
        type, touchPoints: share === undefined ? [] : [{ x: from.x + dx * share, y: from.y + dy * share }],
    });
    await send("touchStart", 0);
    for (let step = 1; step <= 10; step += 1) await send("touchMove", step / 10);
    await send("touchEnd");
    await session.detach();
}
