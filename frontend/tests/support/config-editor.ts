import { expect, type Locator, type Page } from "@playwright/test";

import { EDITOR_BUNDLE, loadBundle } from "./card-page";
import { serializeReplies, type PageReplies } from "./mock-hass";

/**
 * The config editor panel, mounted the one way every editor spec mounts it.
 *
 * An admin's `hass` answers through the shared router in `mock-hass`, so a
 * spec states only the replies it cares about.
 */

const PANEL = "helman-config-editor-panel";

export interface ConfigEditorOptions<A> {
    /** The stored document `helman/get_config` serves, a fresh copy per read. */
    config?: unknown;
    /** Replies by command, over the router's defaults; see {@link PageReplies}. */
    replies?: PageReplies<A>;
    arg?: A;
    language?: string;
    /** Fields merged over the admin `hass`: `states`, `entities`, `devices`. */
    hass?: Record<string, unknown>;
    /** The panel config Home Assistant passes through from `panel_custom`. */
    panel?: unknown;
    /** Open this tab once mounted and expand every section on it. */
    tab?: string;
}

/** Load the editor bundle and mount the panel; see {@link appendConfigEditor}. */
export async function mountConfigEditor<A = undefined>(page: Page, options: ConfigEditorOptions<A> = {}): Promise<Locator> {
    await loadBundle(page, PANEL, EDITOR_BUNDLE);
    return appendConfigEditor(page, options);
}

/**
 * Mount the panel into a page that already has the editor bundle, and wait
 * until it has loaded the stored config, or failed to.
 */
export async function appendConfigEditor<A = undefined>(page: Page, options: ConfigEditorOptions<A> = {}): Promise<Locator> {
    const { config, replies, arg, language = "en", hass = {}, panel, tab } = options;
    await page.evaluate(({ config, replies, arg, language, hass, panel }) => {
        const built = window.__pageReplies(replies, arg);
        const element = document.createElement("helman-config-editor-panel") as HTMLElement & { hass: unknown; panel?: unknown };
        if (panel !== undefined) element.panel = panel;
        element.hass = {
            ...window.__adminHass({
                ...(config === undefined ? {} : { "helman/get_config": () => structuredClone(config) }),
                ...built,
            }, language),
            ...hass,
        };
        document.body.appendChild(element);
    }, {
        config,
        replies: serializeReplies(replies),
        arg,
        language,
        hass,
        panel,
    });
    const mounted = page.locator(PANEL);
    await expect(mounted.locator(".tabs button, .message.error").first()).toBeVisible();
    if (tab !== undefined) {
        await openEditorTab(page, tab);
        await expandSections(page);
    }
    return mounted;
}

/**
 * Wait until the panel has rendered what the last input changed, and the
 * events that render queued (a `details` toggle) have run in turn.
 */
export async function editorSettled(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const panel = document.querySelector("helman-config-editor-panel") as HTMLElement & { updateComplete: Promise<unknown> };
        await panel.updateComplete;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        await panel.updateComplete;
    });
}

/** Press one of the editor's top-level tabs, by its label without the badge after it. */
export async function openEditorTab(page: Page, label: string): Promise<void> {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await page.locator(PANEL).locator(".tabs")
        .getByRole("button", { name: new RegExp(`^${escaped}(?:\\s|$)`) })
        .click();
}

/**
 * Open every collapsed `details` on the current tab, including the ones that
 * only render once their parent opens. A collapsed one renders nothing to query.
 */
export async function expandSections(page: Page): Promise<void> {
    await expect.poll(() => page.evaluate(() => {
        const closed = [...document.querySelector("helman-config-editor-panel")?.shadowRoot
            ?.querySelectorAll("details:not([open])") ?? []];
        closed.forEach((section) => section.setAttribute("open", ""));
        return closed.length;
    })).toBe(0);
}

/** Open one section card on the current tab, by its summary label. */
export async function openSectionCard(page: Page, label: string): Promise<void> {
    await page.locator(PANEL)
        .locator("details.section-card", {
            has: page.locator(":scope > summary .section-summary-label", { hasText: label }),
        })
        .evaluate((details) => ((details as HTMLDetailsElement).open = true));
}
