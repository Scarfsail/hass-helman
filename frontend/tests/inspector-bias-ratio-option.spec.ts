import { test, expect, type Page } from "@playwright/test";
import { installFakeHass } from "./support/mock-hass";
import { loadBundle } from "./support/card-page";

/**
 * `show_bias_ratio` on `helman-solar-inspector-card`.
 *
 * The bias-correction diagnostics — the forecast before each correction as
 * dashed lines, and the correction impact / per-slot factor / contribution
 * table that ride with them — are hidden when the card opens and revealed at
 * runtime by a click on the forecast-corrections tile.
 *
 * `show_bias_ratio: true` seeds the card so they start shown. It defaults to
 * false, so the opening state is unchanged for every card that does not set it.
 */

const PILL_DAYS = 4;

/** Mount the wrapper card against the fake backend with the given config. */
async function mountCard(page: Page, config: Record<string, unknown>): Promise<void> {
    await page.goto("about:blank");
    await loadBundle(page, "helman-solar-inspector-card");
    await installFakeHass(page, { pillDays: PILL_DAYS });

    await page.evaluate((cfg) => {
        (window as unknown as { __inspectorRoot: () => ShadowRoot | null | undefined })
            .__inspectorRoot = () =>
                document.querySelector("helman-solar-inspector-card")
                    ?.shadowRoot?.querySelector("helman-solar-inspector")?.shadowRoot;

        const card = document.createElement("helman-solar-inspector-card") as HTMLElement &
            { setConfig: (config: unknown) => void; hass: unknown };
        card.setConfig({ type: "custom:helman-solar-inspector-card", ...cfg });
        card.hass = (window as unknown as { __fakeHass: unknown }).__fakeHass;
        document.body.appendChild(card);
    }, config);

    await page.waitForFunction(() => (window as unknown as {
        __pendingInspector: () => number;
    }).__pendingInspector() === 1);
    await page.evaluate(() => (window as unknown as {
        __releaseInspector: () => void;
    }).__releaseInspector());
    await page.waitForFunction(() => !!(window as unknown as {
        __inspectorRoot: () => ShadowRoot | null | undefined;
    }).__inspectorRoot()?.querySelector(".metric-card"));
}

/** Whether the inspector has the forecast corrections shown. */
function correctionsShown(page: Page): Promise<boolean> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return (root?.host as unknown as { _correctionsShown: boolean })._correctionsShown;
    });
}

/** Whether the day chart draws the raw forecast's dashed line. */
function rawLineDrawn(page: Page): Promise<boolean> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return !!root?.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector("[data-correction-line=raw]");
    });
}

/** Whether the correction-impact strip is currently drawn under the chart. */
function impactStripShown(page: Page): Promise<boolean> {
    return page.evaluate(() => {
        const root = (window as unknown as {
            __inspectorRoot: () => ShadowRoot | null | undefined;
        }).__inspectorRoot();
        return !!root?.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".impact-strip-wrap");
    });
}

test("the corrections stay hidden when the option is unset", async ({ page }) => {
    await mountCard(page, {});

    expect(await correctionsShown(page)).toBe(false);
    expect(await impactStripShown(page)).toBe(false);
});

test("show_bias_ratio: true opens the card with the corrections shown", async ({ page }) => {
    await mountCard(page, { show_bias_ratio: true });

    expect(await correctionsShown(page)).toBe(true);
    expect(await rawLineDrawn(page)).toBe(true);
    expect(await impactStripShown(page)).toBe(true);
});
