import { expect, type Locator, type Page } from "@playwright/test";

import type { HelmanSolarDayChart } from "../../cards/helman-solar-inspector/helman-solar-day-chart";
import type { HelmanSolarInspector } from "../../cards/helman-solar-inspector/helman-solar-inspector";
import type { SlotSelectionMode } from "../../cards/helman-solar-inspector/slot-selection";
import { elementOf, type ElementOf, type Mocked } from "./elements";
import { serializeReplies, type PageReplies } from "./mock-hass";
import { inspectorDay, type InspectorDayOverrides } from "./payload-builders";

/**
 * The solar inspector, mounted the one way the inspector specs mount it, into
 * a page that already has its bundle and the shared router.
 */

export interface InspectorOptions<A> {
    /** The day every `helman/solar_bias/inspector` read is answered with, under the date it asked for. */
    day?: InspectorDayOverrides;
    /** Replies by command, over the router's defaults; see {@link PageReplies}. */
    replies?: PageReplies<A>;
    arg?: A;
    /** Fields set on the element before it mounts: `slotMinutesDefault`, `daylightOnlyDefault`, ... */
    props?: Record<string, unknown>;
    /** Fields merged over the `hass`: `states`, `locale`. */
    hass?: Record<string, unknown>;
    /** What to wait for inside the inspector before returning; the day chart unless given. */
    ready?: string;
}

/** Mount the inspector as the page's only element: it clears `document.body` first. */
export async function mountInspector<A = undefined>(page: Page, options: InspectorOptions<A> = {}): Promise<Locator> {
    const { day, replies, arg, props = {}, hass = {}, ready = "helman-solar-day-chart .chart-wrap svg" } = options;
    await page.evaluate(({ payload, replies, arg, props, hass }) => {
        const built = window.__pageReplies(replies, arg);
        document.body.innerHTML = "";
        const element = Object.assign(document.createElement("helman-solar-inspector"), props) as HTMLElement & { hass: unknown };
        element.hass = {
            language: "en",
            locale: { language: "en" },
            config: { time_zone: "UTC" },
            states: {},
            ...window.__mockHass({
                ...(payload === null ? {} : {
                    "helman/solar_bias/inspector": (request: { date?: string }) => ({ ...payload, date: request.date ?? payload.date }),
                }),
                ...built,
            }),
            ...hass,
        };
        document.body.appendChild(element);
    }, { payload: day === undefined ? null : inspectorDay(day), replies: serializeReplies(replies), arg, props, hass });
    const mounted = page.locator("helman-solar-inspector");
    await expect(mounted.locator(ready).first()).toBeAttached();
    return mounted;
}

/** The inspector in `scope`, typed. */
export function inspectorElement(scope: Page | Locator): ElementOf<Mocked<HelmanSolarInspector>> {
    return elementOf<Mocked<HelmanSolarInspector>>(scope, "helman-solar-inspector");
}

/** The day chart the inspector draws, not a pan neighbour, typed: what it is handed is what the inspector shows. */
export function dayChart(scope: Page | Locator): ElementOf<HelmanSolarDayChart> {
    return elementOf<HelmanSolarDayChart>(scope, "helman-solar-day-chart:not([overlay])");
}

/**
 * Press the day chart at `minutes` of the day, as a click there does: the
 * chart's own `slot-pick`, which the inspector turns into its selection.
 */
export async function pickSlot(scope: Page | Locator, minutes: number, mode: SlotSelectionMode = "replace"): Promise<void> {
    await dayChart(scope).evaluate(async (chart, detail) => {
        chart.dispatchEvent(new CustomEvent("slot-pick", { detail, bubbles: true, composed: true }));
        const inspector = (chart.getRootNode() as ShadowRoot).host as HelmanSolarInspector;
        await inspector.updateComplete;
        await chart.updateComplete;
    }, { minutes, mode });
}

/** Press a stop of the slot-size toggle by its label: "15", "60", "D", "M". */
export async function pressStop(page: Page, label: string): Promise<void> {
    await page.locator("helman-solar-inspector .slot-size-toggle .slot-size-button").filter({ hasText: new RegExp(`^${label}$`) }).click();
}

/** Select these "HH:MM" slots, as a click on the first and a toggle-click on each other does. */
export async function selectSlots(scope: Page | Locator, slots: readonly string[]): Promise<void> {
    const minutes = (slot: string) => Number(slot.slice(0, 2)) * 60 + Number(slot.slice(3, 5));
    for (const [index, slot] of slots.entries()) await pickSlot(scope, minutes(slot), index === 0 ? "replace" : "toggle");
}

/** One row of the day chart's hover popup: its label and which of its two columns hold a value. */
export interface PopupRow {
    label: string;
    actual: boolean;
    forecast: boolean;
}

/**
 * Move the pointer over the day chart at `minutes` of the day, mapped through
 * the layout the chart is drawn at, and read the popup it raises.
 */
export async function hoverDayChart(scope: Page | Locator, minutes: number): Promise<PopupRow[]> {
    await dayChart(scope).evaluate(async (chart, at) => {
        const layout = chart.layout!;
        const svg = chart.shadowRoot!.querySelector(".chart-wrap svg") as SVGSVGElement;
        const rect = svg.getBoundingClientRect();
        const svgX = layout.margin.left + ((at - layout.dayStartMinutes) / (layout.dayEndMinutes - layout.dayStartMinutes)) * layout.plotWidth;
        svg.dispatchEvent(new MouseEvent("mousemove", {
            bubbles: true,
            clientX: rect.left + (svgX / layout.width) * rect.width,
            clientY: rect.top + rect.height / 2,
        }));
        const inspector = (chart.getRootNode() as ShadowRoot).host as HelmanSolarInspector;
        await inspector.updateComplete;
    }, minutes);
    return scope.locator(".hover-tooltip-table").first().evaluate((table) => {
        const hasActual = table.classList.contains("has-actual");
        const filled = (cell: Element | null) => !!cell && cell.textContent!.trim() !== "—";
        return [...table.querySelectorAll(".hover-tooltip-label")].map((label) => {
            const first = label.nextElementSibling;
            return {
                label: label.textContent!.trim(),
                actual: hasActual && filled(first),
                forecast: filled(hasActual ? first?.nextElementSibling ?? null : first),
            };
        });
    });
}
