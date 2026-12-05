import { expect, type Locator, type Page } from "@playwright/test";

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
