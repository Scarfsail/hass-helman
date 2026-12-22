import { expect, type Page } from "@playwright/test";

import type { HouseModesPayload } from "../../cards/helman-api";
import { FIXED_NOW_ISO, FIXED_TODAY, installFixedClock } from "./fixed-clock";
import { loadBundle } from "./card-page";
import { mountInspector } from "./inspector";

/**
 * The harness the day-view pan specs mount against: three days -- yesterday,
 * today and tomorrow -- each told apart by its numbers. Its solar hours, its
 * solar level, its prices and its totals all move with the day, so what is
 * drawn where says which day it came from.
 *
 * A support module rather than a spec export, for the reason
 * `inspector-aggregate-harness` gives: importing a spec re-runs its tests.
 */

export const DAY_MS = 86_400_000;

export function dayAt(offset: number): string {
    return new Date(Date.parse(`${FIXED_TODAY}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

export const YESTERDAY = dayAt(-1);
export const TODAY = FIXED_TODAY;
export const TOMORROW = dayAt(1);

/** Today's solar hours are 08-16, tomorrow's 06-18, yesterday's 10-14. */
export function solarHours(offset: number): { start: number; end: number } {
    return { start: 8 - 2 * offset, end: 16 + 2 * offset };
}

export async function mountThreeDays(
    page: Page,
    options: {
        /** Opens following the clock unless given. */
        openingWindow?: "sun" | "day";
        nowIso?: string;
        slotMinutes?: number;
        hourlyDates?: string[];
        /** The last day navigation reaches; tomorrow unless given. */
        lastDay?: string;
        /** Days whose read is not answered until {@link releaseDay} lets it. */
        heldDates?: string[];
        /** Days whose read fails. */
        failedDates?: string[];
        /** The trained model's explainability, shown with the forecast corrections; none unless given. */
        explainability?: { trainedAt: string; slots: Record<string, unknown> };
        /** The reader's language; English unless given. */
        language?: string;
        /** The house modes and their periods; the shared mock's, without a period, unless given. */
        houseModes?: HouseModesPayload;
    },
): Promise<void> {
    await page.setViewportSize({ width: 1200, height: 1000 });
    await installFixedClock(page);
    if (options.nowIso !== undefined) await page.clock.setFixedTime(new Date(options.nowIso));
    await loadBundle(page, "helman-solar-inspector");
    // With today's own read held there is no chart to wait for yet.
    const drawn = !options.heldDates?.includes(TODAY);
    const language = options.language ?? "en";
    await mountInspector(page, {
        replies: ({ hourlyDates, heldDates, failedDates, explainability, today, yesterday, lastDay, houseModes }) => {
            const dayMs = 86_400_000;
            const todayMs = Date.parse(`${today}T00:00:00Z`);
            const offsetOf = (date: string) => Math.round((Date.parse(`${date}T00:00:00Z`) - todayMs) / dayMs);
            const slotsOf = (minutes: number) => Array.from({ length: 1440 / minutes }, (_, index) =>
                `${String(Math.floor((index * minutes) / 60)).padStart(2, "0")}:${String((index * minutes) % 60).padStart(2, "0")}`);
            const payload = (date: string) => {
                const offset = offsetOf(date);
                // A day only the recorder's hourly statistics still hold: the same
                // power, in a quarter as many buckets of four times the energy.
                const granularity = hourlyDates.includes(date) ? 60 : 15;
                const perBucket = granularity / 15;
                const slots = slotsOf(granularity);
                const firstHour = 8 - 2 * offset;
                const lastHour = 16 + 2 * offset;
                const sunny = (slot: string) => {
                    const hour = Number(slot.slice(0, 2));
                    return hour >= firstHour && hour < lastHour;
                };
                return window.__inspectorDay({
                    date,
                    status: "ok",
                    range: {
                        minDate: yesterday,
                        maxDate: lastDay,
                        canGoPrevious: date > yesterday,
                        canGoNext: date < lastDay,
                        isToday: date === today,
                        isFuture: date > today,
                    },
                    series: {
                                                corrected: slots.map((slot) => ({ slot, valueWh: sunny(slot) ? 100 * (offset + 3) * perBucket : 0 })),
                        batterySocForecast: slots.map((slot) => ({ slot, pct: 50 + 10 * offset })),
                        importPrice: slots.map((slot) => ({ slot, value: 3 + offset })),
                        exportPrice: slots.map((slot) => ({ slot, value: 1 })),
                        moneyForecast: slots.map((slot) => ({ slot, cost: 0.2 * (offset + 2) * perBucket, gain: 0.1 * perBucket })),
                    },
                    totals: { correctedWh: 1000 * (offset + 5) },
                    availability: { hasProfile: true },
                    ...(granularity === 15 ? {} : { dataGranularityMinutes: granularity }),
                    priceUnit: "CZK/kWh",
                    trainedAt: explainability?.trainedAt ?? null,
                });
            };

            // Two days of schedule with the boiler on in the evening today and in
            // the small hours tomorrow, so the band has a run on each side of the
            // midnight a drag carries into view.
            const scheduleSlots = Array.from({ length: 2 * 96 }, (_, index) => {
                const at = todayMs + index * 900_000;
                const hour = Math.floor(index / 4);
                const on = hour === 20 || hour === 27;
                return { id: new Date(at).toISOString(), controllables: on ? { boiler: { on: true, setBy: "user" } } : {} };
            });

            const requestedDates: string[] = [];
            const releases = new Map<string, () => void>();
            Object.assign(window, { __requestedDates: requestedDates, __releaseDay: (date: string) => releases.get(date)!() });
            return {
                ...(houseModes ? { "helman/get_house_modes": houseModes } : {}),
                "helman/solar_bias/inspector": async (message: { date?: string }) => {
                    requestedDates.push(message.date ?? "");
                    if (failedDates.includes(message.date ?? "")) throw new Error("No such day");
                    if (heldDates.includes(message.date ?? "")) {
                        await new Promise<void>((resolve) => releases.set(message.date!, resolve));
                    }
                    return payload(message.date ?? "");
                },
                "helman/solar_bias/explainability": explainability,
                "helman/get_schedule": { executionEnabled: true, slotMinutes: 15, slots: scheduleSlots },
                "helman/get_appliances": { appliances: [{
                    id: "boiler", name: "Boiler", kind: "generic", primaryEntityId: "switch.boiler",
                    supportsAuthoring: true, normalState: "off",
                    metadata: { icon: "mdi:water-boiler", scheduleCapabilities: { onOffToggle: true } },
                    controls: { switch: { entityId: "switch.boiler" } },
                }] },
                "helman/get_entity_actual_history": { entities: {} },
                "helman/get_appliance_projections": { appliances: [] },
            };
        },
        arg: { hourlyDates: options.hourlyDates ?? [], heldDates: options.heldDates ?? [], failedDates: options.failedDates ?? [], explainability: options.explainability ?? null, today: TODAY, yesterday: YESTERDAY, lastDay: options.lastDay ?? TOMORROW, houseModes: options.houseModes },
        props: { openingWindow: options.openingWindow, slotMinutesDefault: options.slotMinutes ?? 30, biasRatioDefault: options.explainability !== undefined },
        hass: {
            language,
            locale: { language },
            states: {
                "switch.boiler": {
                    entity_id: "switch.boiler", state: "off",
                    attributes: { friendly_name: "Boiler" }, last_changed: options.nowIso ?? FIXED_NOW_ISO,
                },
            },
        },
        ready: drawn ? "helman-solar-day-chart .main-chart-wrap svg" : "helman-inspector-window-control .trigger",
    });
    if (!drawn) return;
    const inspector = page.locator("helman-solar-inspector");
    await expect(inspector.locator("helman-solar-day-ribbon .day.selected")).toBeAttached();
    await expect(inspector.locator("helman-solar-schedule-band-strip scheduling-entity-day-band")).toBeAttached();
}

/** Answer the read of a held day. */
export function releaseDay(page: Page, date: string): Promise<void> {
    return page.evaluate((date) => (window as unknown as { __releaseDay: (date: string) => void }).__releaseDay(date), date);
}

/** The days read so far, in order. */
export function requestedDates(page: Page): Promise<string[]> {
    return page.evaluate(() => [...(window as unknown as { __requestedDates: string[] }).__requestedDates]);
}

/** Move the page's clock and let the card's clock tick, as a return to the tab does. */
export async function setClock(page: Page, iso: string): Promise<void> {
    await page.clock.setFixedTime(new Date(iso));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

export type ViewState = {
    selected: string | null;
    start: number;
    end: number;
    overlayDate: string | null;
    overlayStart: number | null;
    selection: string[];
    loading: boolean;
    following: boolean;
};

/** What the day view is showing: the selected day, the window and the neighbour overlay. */
export function readView(page: Page): Promise<ViewState> {
    return page.evaluate(() => {
        const root = document.querySelector("helman-solar-inspector")!.shadowRoot!;
        const chart = root.querySelector("helman-solar-day-chart:not([overlay])") as any;
        const overlay = root.querySelector("helman-solar-day-chart[overlay]") as any;
        const days = root.querySelector("helman-solar-day-ribbon, helman-solar-day-pills") as HTMLElement & { selectedDate: string };
        return {
            selected: days.selectedDate || null,
            start: chart.layout.dayStartMinutes,
            end: chart.layout.dayEndMinutes,
            overlayDate: overlay?.date ?? null,
            overlayStart: overlay?.layout?.dayStartMinutes ?? null,
            selection: [...chart.selection.selectedSlots],
            loading: !!root.querySelector(".loading-overlay"),
            following: root.querySelector("helman-inspector-window-control")!.following,
        };
    });
}

/** The selected day's plot, in client pixels. */
export function plotBox(page: Page): Promise<{ left: number; width: number; top: number }> {
    return page.evaluate(() => {
        const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
            .querySelector("helman-solar-day-chart:not([overlay])") as any;
        const svg = chart.shadowRoot.querySelector(".main-chart-wrap svg") as SVGSVGElement;
        const rect = svg.getBoundingClientRect();
        const scale = rect.width / chart.layout.width;
        return {
            left: rect.left + chart.layout.margin.left * scale,
            width: chart.layout.plotWidth * scale,
            top: rect.top + chart.layout.margin.top * scale,
        };
    });
}

/**
 * A left-button drag across the chart by `fraction` of the plot's width:
 * negative drags leftwards, which moves the window later.
 */
export async function mouseDrag(page: Page, fraction: number): Promise<void> {
    const plot = await plotBox(page);
    const y = plot.top + 40;
    const startX = fraction < 0 ? plot.left + plot.width - 4 : plot.left + 4;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(startX + fraction * plot.width, y, { steps: 12 });
    await page.mouse.up();
}

/** A one-finger drag on the chart, as the pointer events a touch screen sends. */
export async function touchDrag(page: Page, dx: number, dy: number): Promise<void> {
    await page.evaluate(({ dx, dy }) => {
        const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
            .querySelector("helman-solar-day-chart:not([overlay])") as any;
        const svg = chart.shadowRoot.querySelector(".main-chart-wrap svg") as SVGSVGElement;
        const rect = svg.getBoundingClientRect();
        const x0 = rect.left + rect.width * 0.8;
        const y0 = rect.top + 60;
        const send = (type: string, x: number, y: number) => svg.dispatchEvent(new PointerEvent(type, {
            pointerId: 7, pointerType: "touch", isPrimary: true, button: 0,
            clientX: x, clientY: y, bubbles: true, composed: true, cancelable: true,
        }));
        send("pointerdown", x0, y0);
        for (let step = 1; step <= 10; step += 1) send("pointermove", x0 + (dx * step) / 10, y0 + (dy * step) / 10);
        send("pointerup", x0 + dx, y0 + dy);
    }, { dx, dy });
}

/** Choose a day without a spot to go to: in the open calendar, or on the ribbon as the keyboard does. */
export async function pressDay(page: Page, day: string): Promise<void> {
    await page.evaluate((day) => {
        const cell = document.querySelector("helman-solar-inspector")!.shadowRoot!
            .querySelector("helman-solar-day-ribbon, helman-solar-day-pills")!.shadowRoot!
            .querySelector(`[data-day="${day}"]`) as HTMLButtonElement;
        cell.click();
    }, day);
}

/** The two panels under the strips: the selected slot's detail, and the day's totals. */
export function readPanels(page: Page): Promise<string[]> {
    return page.evaluate(() => [...document.querySelector("helman-solar-inspector")!.shadowRoot!
        .querySelectorAll(".metrics-section")].map((section) => section.textContent?.replace(/\s+/g, " ").trim() ?? ""));
}

/** Remember whether the loading overlay ever appears from here on. */
export async function watchForLoading(page: Page): Promise<void> {
    await page.evaluate(() => {
        const root = document.querySelector("helman-solar-inspector")!.shadowRoot!;
        const w = window as unknown as Record<string, unknown>;
        w.__sawLoading = false;
        new MutationObserver(() => {
            if (root.querySelector(".loading-overlay")) w.__sawLoading = true;
        }).observe(root, { childList: true, subtree: true });
    });
}
