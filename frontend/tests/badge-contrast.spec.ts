import { configDoc } from "./support/payload-builders";
import { test, expect, type Page } from "@playwright/test";
import { mountConfigEditor } from "./support/config-editor";

/**
 * Every fact on an entity group's status line is legible, on a light theme and
 * a dark one, and the four severities stay apart.
 *
 * Severity used to be the *text* colour -- a mid-tone that measured 2.2:1 for
 * a warning on a light theme and 2.8:1 for info on a dark one, against the
 * 4.5:1 that text this size needs. It is now a dot beside text in the theme's
 * text colour. This asserts the property rather than the fix, so any future
 * repaint of the status line has to keep it.
 *
 * The palettes set HA's own default card ground and text colours, and leave
 * the state colour variables unset, so the dots measured are the fallbacks
 * the element ships with -- the one case this bundle fully controls.
 */

const GRID_PATH = ["energy_nodes", "grid", "entities", "power"];
const GRID_KEY = GRID_PATH.join(".");

const CONFIG = configDoc({

    energy_nodes: { grid: { entities: { power: "sensor.grid_power" } } },
    devices: { consumers: [] },
});

/** One fact per severity, so every severity is on screen to be measured. */
const FACTS = ["neutral", "info", "ok", "warn"].map((severity, index) => ({
    id: index === 0 ? "value" : `probe_${severity}`,
    token: "value",
    params: { value: "206", unit: "d" },
    severity,
}));

/** What HA gives a page in each mode; nothing else is assumed. */
const PALETTES = {
    light: {
        "--card-background-color": "#ffffff",
        "--primary-text-color": "#141414",
        "--secondary-text-color": "#727272",
    },
    dark: {
        "--card-background-color": "#1c1c1c",
        "--primary-text-color": "#e1e1e1",
        "--secondary-text-color": "#9b9b9b",
    },
};

/** WCAG 2.x: text needs 4.5:1 below 18.66px bold, and these render at ~11.5px. */
const AA_NORMAL_TEXT = 4.5;

async function mountEditor(page: Page): Promise<void> {
    await mountConfigEditor(page, {
        config: CONFIG,
        arg: { gridKey: GRID_KEY, facts: FACTS },
        replies: ({ gridKey, facts }) => {
            /**
             * Each fact's text contrast against what is actually behind it,
             * and the colour of its dot ("none" for no dot).
             *
             * The group has no ground of its own any more, so the ground is
             * the first opaque background up the composed tree -- the card the
             * group sits on.
             */
            (window as any).measureFacts = function measureFacts(key: string) {
                const root = document.querySelector("helman-config-editor-panel")?.shadowRoot;
                const group = Array.from(
                    root?.querySelectorAll("helman-entity-group") ?? [],
                ).find((candidate: any) => candidate.key === key) as any;
                const facts = group?.shadowRoot?.querySelectorAll(".status .fact") ?? [];
                const groundOf = (element: Element): string => {
                    for (let node: Node | null = element; node; ) {
                        if (node instanceof Element) {
                            const colour = getComputedStyle(node).backgroundColor;
                            const alpha = colour.match(/[\d.]+/g)?.[3];
                            if (colour !== "transparent" && (alpha === undefined || Number(alpha) === 1)) {
                                return colour;
                            }
                        }
                        node = (node as Element).assignedSlot ?? node.parentNode ?? (node as ShadowRoot).host ?? null;
                    }
                    return "rgb(255, 255, 255)";
                };
                const channel = (value: number) => {
                    const v = value / 255;
                    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
                };
                const luminance = (colour: string) => {
                    const [r, g, b] = colour.match(/[\d.]+/g)!.slice(0, 3).map(Number);
                    return (
                        0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
                    );
                };
                const out: Record<string, { contrast: number; dot: string }> = {};
                for (const fact of facts) {
                    const a = luminance(getComputedStyle(fact).color);
                    const b = luminance(groundOf(fact));
                    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
                    const dot = getComputedStyle(fact, "::before");
                    const severity = Array.from(fact.classList).find((name) =>
                        String(name).startsWith("fact-"),
                    ) as string;
                    out[severity] = {
                        contrast: Math.round(ratio * 100) / 100,
                        dot: dot.display === "none" ? "none" : dot.backgroundColor,
                    };
                }
                return out;
            };

            (window as any).applyPalette = function applyPalette(
                palette: Record<string, string>,
            ) {
                const host = document.querySelector(
                    "helman-config-editor-panel",
                ) as HTMLElement;
                for (const [name, value] of Object.entries(palette)) {
                    host.style.setProperty(name, value);
                }
            };

            return {
                "helman/inspect_entities": async (request: any) => ({
                    results: (request.targets ?? []).map((target: any) => ({
                        key: target.key,
                        draft: target.key === gridKey
                            ? { entityId: "sensor.grid_power", status: "ok", facts }
                            : { entityId: null, status: "unset", facts: [] },
                        saved: null,
                    })),
                }),
            };
        },
        tab: "Energy nodes",
    });

    await expect
        .poll(
            () =>
                page.evaluate(
                    (key) => Object.keys((window as any).measureFacts(key)).length,
                    GRID_KEY,
                ),
            { timeout: 5000 },
        )
        .toBe(4);
}

for (const [mode, palette] of Object.entries(PALETTES)) {
    test(`every fact's text meets AA on a ${mode} theme`, async ({ page }) => {
        await mountEditor(page);
        await page.evaluate((values) => (window as any).applyPalette(values), palette);

        const measured = await page.evaluate(
            (key) => (window as any).measureFacts(key),
            GRID_KEY,
        );
        // All four, named, so a failure says which severity went under rather
        // than only that one did.
        expect(Object.keys(measured).sort()).toEqual([
            "fact-info",
            "fact-neutral",
            "fact-success",
            "fact-warning",
        ]);
        for (const [severity, result] of Object.entries(measured)) {
            expect(
                (result as { contrast: number }).contrast,
                `${severity} on ${mode}`,
            ).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
        }
    });

    test(`the severities keep four distinct dots on a ${mode} theme`, async ({
        page,
    }) => {
        await mountEditor(page);
        await page.evaluate((values) => (window as any).applyPalette(values), palette);

        const measured = await page.evaluate(
            (key) => (window as any).measureFacts(key),
            GRID_KEY,
        );
        // Legible is not enough: with the text in one colour, the dot is all
        // that tells a warning from a success -- and neutral has none.
        const dots = Object.values(measured).map((r: any) => r.dot);
        expect(new Set(dots).size).toBe(4);
        expect(measured["fact-neutral"].dot).toBe("none");
    });
}
