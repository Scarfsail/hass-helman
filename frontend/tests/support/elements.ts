import type { Locator, Page } from "@playwright/test";

import type { HelmanCard } from "../../cards/helman/helman-card";
import type { HelmanSimpleCard } from "../../cards/helman-simple/helman-simple-card";
import type { HelmanHouseStatus } from "../../cards/entity-detail/helman-house-status";
import type { HelmanConfigEditorPanel } from "../../config-editor/helman-config-editor";
import type { HelmanSolarInspector } from "../../cards/helman-solar-inspector/helman-solar-inspector";
import type { HelmanSolarDayChart } from "../../cards/helman-solar-inspector/helman-solar-day-chart";
import type { SchedulingEntityDayEditor } from "../../cards/shared/schedule/dialogs/scheduling-entity-day-editor";
import type { SchedulingEntityDayBand } from "../../cards/shared/schedule/components/scheduling-entity-day-band";
import type { SchedulingDayEditorHost } from "../../cards/shared/schedule/dialogs/scheduling-day-editor-host";

/**
 * The components as the specs read them: their real classes, so a spec sees
 * only their public API and a renamed getter fails the typecheck.
 *
 * Inside `page.evaluate` cast with `as EnergyCard` and the like (the
 * import is type-only, so nothing reaches the page); from Node use
 * {@link elementOf}, whose `evaluate` hands the callback the typed element.
 */

/** The specs' partial mock hass: a `callWS` and whatever else a spec gives it, untyped. */
export type MockHass = any;

/** A component's public API, with `hass` taking the specs' partial mock hass. */
export type Mocked<E> = Omit<E, "hass"> & { hass: MockHass };

/** Either energy card: both expose their data controller as `cardState`. */
export type EnergyCard = Mocked<HelmanCard> | Mocked<HelmanSimpleCard>;

/** The house's icon or source pills for another card. */
export type HouseStatus = Mocked<HelmanHouseStatus>;

/** The config editor panel; its draft is `draftConfig`. */
export type ConfigEditorPanel = Mocked<HelmanConfigEditorPanel>;

/** The solar inspector. */
export type SolarInspector = Mocked<HelmanSolarInspector>;

/** The inspector's day chart. */
export type DayChart = HelmanSolarDayChart;

/** The schedule's day editor, its band, and the host that owns both. */
export type DayEditor = Mocked<SchedulingEntityDayEditor>;
export type DayBand = Mocked<SchedulingEntityDayBand>;
export type DayEditorHost = Mocked<SchedulingDayEditorHost>;

/** A locator whose `evaluate` hands its callback the element as its class `E`. */
export interface ElementOf<E> {
    readonly locator: Locator;
    evaluate<R>(read: (element: E) => R | Promise<R>): Promise<R>;
    evaluate<R, A>(read: (element: E, arg: A) => R | Promise<R>, arg: A): Promise<R>;
}

/** The element matching `selector` in `scope`, typed as `E`. */
export function elementOf<E>(scope: Page | Locator, selector: string): ElementOf<E> {
    const locator = scope.locator(selector);
    return {
        locator,
        // Playwright sends the callback's source to the page, so it runs there as written.
        evaluate: ((read: (element: HTMLElement, arg: unknown) => unknown, arg?: unknown) =>
            locator.evaluate(read, arg)) as ElementOf<E>["evaluate"],
    };
}

/** The energy card `tag` (or the one matching a selector), typed. */
export function energyCard(page: Page, selector: string): ElementOf<EnergyCard> {
    return elementOf<EnergyCard>(page, selector);
}
