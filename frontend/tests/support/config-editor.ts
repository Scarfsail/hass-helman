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

/** A device's card, in the config panel's Devices tab or in the device edit dialog. */
export function deviceCard(root: Locator, id: string): Locator {
    return root.locator(`details.device-card[data-device-id="${id}"]`);
}

/** Open a device's card and one of its "More settings" rows, by the row's `data-row` key. */
export async function openDeviceRow(card: Locator, row: string): Promise<Locator> {
    await card.evaluate((details) => ((details as HTMLDetailsElement).open = true));
    const details = card.locator(`details.more-row[data-row="${row}"]`);
    await details.evaluate((element) => ((element as HTMLDetailsElement).open = true));
    return details;
}

/** Edit the whole document in the header's YAML mode, as typing there does: `patch` is merged over its top level. The editor ends in the mode it started in. */
export async function editDocumentYaml(page: Page, patch: Record<string, unknown>): Promise<void> {
    const panel = page.locator("helman-config-editor-panel");
    const toggle = panel.locator(".header .actions .mode-toggle");
    const yaml = toggle.locator("button", { hasText: "YAML" });
    const wasVisual = await yaml.getAttribute("aria-pressed") !== "true";
    // The editor waits for Home Assistant's own YAML editor; a bare element stands in for it.
    await page.evaluate(() => {
        if (!customElements.get("ha-yaml-editor")) customElements.define("ha-yaml-editor", class extends HTMLElement {});
    });
    if (wasVisual) await yaml.click();
    await panel.locator(".list-card ha-yaml-editor").evaluate((editor, patch) => {
        const value = { ...(editor as HTMLElement & { defaultValue: Record<string, unknown> }).defaultValue, ...patch };
        editor.dispatchEvent(new CustomEvent("value-changed", { detail: { value, isValid: true }, bubbles: true, composed: true }));
    }, patch);
    // Back to the mode it was in, so the tabs are on screen again.
    if (wasVisual) await toggle.locator("button", { hasText: "Visual" }).click();
}

/** Drop a chip into another list, as SortableJS and `ha-sortable` play it. */
export async function dropMember(board: Locator, deviceId: string, groupId: string, source?: string): Promise<void> {
    await board.evaluate(
        (card, { deviceId: id, groupId: target, source }) => {
            const from = source === undefined ? card : card.querySelector(`.group-members[data-group-id="${source}"]`)!;
            const dragged = from.querySelector(`.member-chip[data-device-id="${id}"]`) as HTMLElement & {
                sortableData?: unknown;
            };
            const list = card.querySelector(`.group-members[data-group-id="${target}"]`) as HTMLElement;
            const placeholder = document.createComment("sort-placeholder");
            dragged.after(placeholder);
            list.append(dragged);
            list.parentElement!.dispatchEvent(
                new CustomEvent("item-added", {
                    detail: { index: list.children.length - 1, data: dragged.sortableData, item: dragged },
                    bubbles: true,
                    composed: true,
                }),
            );
            // The source's rollback, still inside the same drop.
            placeholder.replaceWith(dragged);
        },
        { deviceId, groupId, source },
    );
}
