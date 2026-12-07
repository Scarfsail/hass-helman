import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";

/**
 * `helman-power-history-area` draws a node row's recent power as one stacked
 * band per source, from the baseline up in mix order, each with a top edge whose
 * brightness is 12 % + 88 % of that source's share, in five steps.
 *
 * Every band is painted in the opaque palette colour at one fill opacity, so a
 * source reads the same in every row and at every stack position. A bucket with
 * no source split falls back to the node's own `historyBarColor` (the source
 * rows, or attribution missing after a refresh, the bug behind the original
 * spec), edged at full strength.
 */

const SOLAR = "#facc1560"; // nodeAccentColor("solar"), as the mixes carry it
const GRID = "#38bdf860";
const BATTERY = "#22c55e60";
const SOLAR_RGB = "rgb(250, 204, 21)";
const GRID_RGB = "rgb(56, 189, 248)";
const BATTERY_RGB = "rgb(34, 197, 94)";
const FALLBACK = "#7a3b3b60"; // the node's own fallback colour
const FALLBACK_RGB = "rgb(122, 59, 59)";
/** What a row with no tint of its own falls back to: the theme accent, translucent. */
const ACCENT_FALLBACK = "rgba(var(--rgb-accent-color), 0.13)";

/** A full bucket fills 94 % of the row, leaving headroom for its top edge. */
const top = (filled: number): number => 100 - 0.94 * filled;

type Mix = Record<string, { power: number; color: string }>;
type Props = {
    historyToRender: number[];
    maxHistoryPower: number;
    historyBarColor: string;
    sourceHistory?: Mix[];
    historyRevision?: number;
};

/** Mount the element and read back its svgs, fill bands (bottom first) and edges. */
async function mount(page: Page, props: Props) {
    return page.evaluate(async (p) => {
        const el = document.createElement("helman-power-history-area") as any;
        Object.assign(el, p);
        document.body.appendChild(el);
        await el.updateComplete;
        (window as any).__area = el;
        const root = el.shadowRoot!;
        return {
            svgs: root.querySelectorAll("svg").length,
            paths: root.querySelectorAll("path").length,
            fills: Array.from(root.querySelectorAll("path.fill"), (path: any) => {
                const box = path.getBBox();
                return {
                    colour: getComputedStyle(path).fill,
                    opacity: getComputedStyle(path).fillOpacity,
                    top: box.y,
                    bottom: box.y + box.height,
                };
            }),
            edges: Array.from(root.querySelectorAll("path.edge"), (path: any) => ({
                colour: getComputedStyle(path).stroke,
                opacity: Number(getComputedStyle(path).strokeOpacity),
            })),
        };
    }, props);
}

/** A step the drawing runs: its keyframes' transforms and its timing. */
type Step = { transforms: string[]; duration: number; easing: string };

/** The steps the mounted element's drawing is running now. */
async function steps(page: Page): Promise<Step[]> {
    return page.evaluate(() =>
        ((window as any).__area.shadowRoot.querySelector("svg") as SVGSVGElement).getAnimations().map((a) => {
            const effect = a.effect as KeyframeEffect;
            const timing = effect.getTiming();
            return {
                transforms: effect.getKeyframes().map((k) => String(k.transform)),
                duration: Number(timing.duration),
                easing: String(timing.easing),
            };
        }));
}

/**
 * Bump the mounted element's revision and read the steps its drawing runs then.
 * `grow` appends a bucket, as the buffer does while it fills.
 */
async function bumpRevision(page: Page, revision: number | undefined, grow = false): Promise<Step[]> {
    await page.evaluate(async ([r, g]) => {
        const el = (window as any).__area;
        el.historyToRender = g ? [...el.historyToRender, 500] : [...el.historyToRender];
        el.historyRevision = r;
        await el.updateComplete;
    }, [revision, grow] as const);
    return steps(page);
}

const flat = (mix: Mix, n = 3): Mix[] => Array.from({ length: n }, () => mix);

test.describe("helman-power-history-area", () => {
    test.beforeEach(async ({ page }) => {
        await loadBundle(page, "helman-power-history-area");
        // The theme accent the untinted rows' fallback is made of, as Home Assistant sets it.
        await page.evaluate(() => document.body.style.setProperty("--rgb-accent-color", "122, 59, 59"));
    });

    const cases: Array<{
        title: string;
        sourceHistory?: Mix[];
        historyBarColor?: string;
        fills: Array<{ colour: string; top: number; bottom: number }>;
        edges: Array<{ colour: string; opacity: number }>;
    }> = [
        {
            title: "a fully solar bucket is one solar band with a full-strength edge",
            sourceHistory: flat({ solar: { power: 1000, color: SOLAR } }),
            fills: [{ colour: SOLAR_RGB, top: top(100), bottom: 100 }],
            edges: [{ colour: SOLAR_RGB, opacity: 1 }],
        },
        {
            title: "bands stack bottom-up in mix order and a 5 % blip gets the quiet edge",
            sourceHistory: flat({ solar: { power: 950, color: SOLAR }, grid: { power: 50, color: GRID } }),
            fills: [{ colour: SOLAR_RGB, top: top(95), bottom: 100 }, { colour: GRID_RGB, top: top(100), bottom: top(95) }],
            edges: [{ colour: SOLAR_RGB, opacity: 1 }, { colour: GRID_RGB, opacity: 0.12 }],
        },
        {
            title: "an even split takes the middle step",
            sourceHistory: flat({ battery: { power: 500, color: BATTERY }, grid: { power: 500, color: GRID } }),
            fills: [{ colour: BATTERY_RGB, top: top(50), bottom: 100 }, { colour: GRID_RGB, top: top(100), bottom: top(50) }],
            edges: [{ colour: BATTERY_RGB, opacity: 0.56 }, { colour: GRID_RGB, opacity: 0.56 }],
        },
        {
            title: "empty buckets fall back to the node colour, edged at full strength",
            sourceHistory: flat({}),
            fills: [{ colour: FALLBACK_RGB, top: top(100), bottom: 100 }],
            edges: [{ colour: FALLBACK_RGB, opacity: 1 }],
        },
        {
            title: "the stack follows source order, not which source a bucket that aged out showed first",
            sourceHistory: [
                { grid: { power: 1000, color: GRID } },
                ...flat({ solar: { power: 500, color: SOLAR }, grid: { power: 500, color: GRID } }, 2),
            ],
            fills: [{ colour: SOLAR_RGB, top: top(50), bottom: 100 }, { colour: GRID_RGB, top: top(100), bottom: 100 }],
            edges: [{ colour: SOLAR_RGB, opacity: 0.56 }, { colour: GRID_RGB, opacity: 0.56 }, { colour: GRID_RGB, opacity: 1 }],
        },
        {
            title: "the translucent theme-accent fallback is drawn as strong as any source",
            sourceHistory: flat({}),
            historyBarColor: ACCENT_FALLBACK,
            fills: [{ colour: FALLBACK_RGB, top: top(100), bottom: 100 }],
            edges: [{ colour: FALLBACK_RGB, opacity: 1 }],
        },
        {
            title: "a row with no split at all is one band in the node colour",
            fills: [{ colour: FALLBACK_RGB, top: top(100), bottom: 100 }],
            edges: [{ colour: FALLBACK_RGB, opacity: 1 }],
        },
    ];
    for (const c of cases) {
        test(c.title, async ({ page }) => {
            const out = await mount(page, {
                historyToRender: [1000, 1000, 1000],
                maxHistoryPower: 1000,
                historyBarColor: c.historyBarColor ?? FALLBACK,
                sourceHistory: c.sourceHistory,
            });
            expect(out.fills.map((f) => f.colour)).toEqual(c.fills.map((f) => f.colour));
            out.fills.forEach((f, i) => {
                expect(f.top).toBeCloseTo(c.fills[i].top, 1);
                expect(f.bottom).toBeCloseTo(c.fills[i].bottom, 1);
            });
            // One strength for every band, whatever its source or stack position.
            expect(new Set(out.fills.map((f) => f.opacity))).toEqual(new Set(["0.32"]));
            expect(out.edges).toEqual(c.edges);
        });
    }

    test("stays within the DOM budget: one svg, at most one fill and five edges per source", async ({ page }) => {
        // Five minutes of buckets whose make-up sweeps through every share step,
        // the worst case for the number of edge runs.
        const n = 60;
        const values = Array.from({ length: n }, (_, i) => 400 + 300 * Math.sin(i / 4));
        const sourceHistory = values.map((v, i) => {
            const solar = ((i % 10) / 9) * v;
            const battery = (v - solar) * ((i % 3) / 2);
            return {
                solar: { power: solar, color: SOLAR },
                battery: { power: battery, color: BATTERY },
                grid: { power: v - solar - battery, color: GRID },
            };
        });
        const out = await mount(page, { historyToRender: values, maxHistoryPower: 800, historyBarColor: FALLBACK, sourceHistory });

        expect(out.svgs).toBe(1);
        expect(out.fills).toHaveLength(3);
        for (const colour of [SOLAR_RGB, BATTERY_RGB, GRID_RGB]) {
            const edges = out.edges.filter((e) => e.colour === colour);
            expect(edges.length).toBeGreaterThan(0);
            expect(edges.length).toBeLessThanOrEqual(5);
        }
        expect(out.paths).toBeLessThanOrEqual(3 * 6);
    });

});

test.describe("helman-power-history-area motion", () => {
    // A live row moves only when a sample arrives: the drawing starts one bucket
    // to the right (a quarter of four buckets) and steps back to rest in one
    // short eased glide, then holds still.
    const STEP = { transforms: ["translateX(25%)", "none"], duration: 400, easing: "cubic-bezier(0.33, 0, 0.2, 1)" };
    const motion: Array<{ title: string; revision?: number; reducedMotion?: "reduce"; grow?: boolean; faded: boolean; steps: Step[] }> = [
        { title: "a live row fades its past and steps one bucket per sample", revision: 0, faded: true, steps: [STEP] },
        { title: "a live row under reduced motion jumps", revision: 0, reducedMotion: "reduce", faded: true, steps: [] },
        { title: "a live row whose buffer is still filling jumps", revision: 0, grow: true, faded: true, steps: [] },
        { title: "a fixed-span row (no revision) neither fades nor steps", faded: false, steps: [] },
    ];
    for (const m of motion) {
        test(m.title, async ({ page }) => {
            await loadBundle(page, "helman-power-history-area");
            if (m.reducedMotion) await page.emulateMedia({ reducedMotion: m.reducedMotion });
            await mount(page, {
                historyToRender: [400, 800, 600, 500],
                maxHistoryPower: 1000,
                historyBarColor: FALLBACK,
                sourceHistory: flat({ solar: { power: 400, color: SOLAR } }, 4),
                historyRevision: m.revision,
            });
            const mask = await page.evaluate(() =>
                getComputedStyle((window as any).__area.shadowRoot.querySelector(".area")).maskImage);
            expect(mask !== "none").toBe(m.faded);
            // Mounting is not a sample: nothing moves until the first revision does.
            expect(await steps(page)).toEqual([]);
            expect(await bumpRevision(page, m.revision === undefined ? undefined : m.revision + 1, m.grow)).toEqual(m.steps);
        });
    }

    // Each step is paused the moment its revision starts it, so no step can end
    // before the next revision is checked against it.
    const midStep: Array<{ title: string; reducedMotion?: "reduce"; steps: Step[] }> = [
        { title: "a sample mid-step replaces the step still running, which then comes to rest", steps: [STEP] },
        { title: "a sample mid-step under reduced motion cancels the step still running and jumps", reducedMotion: "reduce", steps: [] },
    ];
    for (const c of midStep) {
        test(c.title, async ({ page }) => {
            await loadBundle(page, "helman-power-history-area");
            await mount(page, { historyToRender: [400, 800, 600, 500], maxHistoryPower: 1000, historyBarColor: FALLBACK, historyRevision: 0 });
            await page.evaluate(async () => {
                const el = (window as any).__area;
                el.historyToRender = [...el.historyToRender];
                el.historyRevision = 1;
                await el.updateComplete;
                const [first] = (el.shadowRoot.querySelector("svg") as SVGSVGElement).getAnimations();
                first.pause();
                (window as any).__first = first;
            });
            if (c.reducedMotion) await page.emulateMedia({ reducedMotion: c.reducedMotion });
            const second = await page.evaluate(async () => {
                const el = (window as any).__area;
                el.historyToRender = [...el.historyToRender];
                el.historyRevision = 2;
                await el.updateComplete;
                const animations = (el.shadowRoot.querySelector("svg") as SVGSVGElement).getAnimations();
                animations.forEach((a) => a.pause());
                return { first: (window as any).__first.playState, running: animations.length };
            });
            expect(second).toEqual({ first: "idle", running: c.steps.length });
            expect(await steps(page)).toEqual(c.steps);
            const rest = await page.evaluate(async () => {
                const svg = (window as any).__area.shadowRoot.querySelector("svg") as SVGSVGElement;
                await Promise.all(svg.getAnimations().map((a) => { a.play(); return a.finished; }));
                return { running: svg.getAnimations().length, transform: getComputedStyle(svg).transform };
            });
            expect(rest).toEqual({ running: 0, transform: "none" });
        });
    }
});

test.describe("helman-power-history-area edges", () => {
    /** One screen row of red channel values from x = 0 to `width`, at height `y`. */
    async function pixelRow(page: Page, y: number, width: number): Promise<number[]> {
        const png = await page.screenshot({ clip: { x: 0, y, width, height: 1 } });
        return page.evaluate(async (src) => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const canvas = document.createElement("canvas");
            canvas.width = img.width;
            canvas.height = 1;
            const ctx = canvas.getContext("2d")!;
            ctx.drawImage(img, 0, 0);
            return Array.from(ctx.getImageData(0, 0, img.width, 1).data.filter((_, i) => i % 4 === 0));
        }, `data:image/png;base64,${png.toString("base64")}`);
    }

    // A row box rarely sits on whole pixels. Chrome paints an svg at its box's
    // rounded left edge but at its unrounded width, so the drawing could stop up
    // to a pixel short of the box's right edge, a column of empty row that shows
    // whenever a live row is at rest between two samples (#841).
    for (const [left, width] of [[10.3, 157.5], [7.37, 163.41], [3.9, 171.7]]) {
        test(`a full band covers its box to the right edge at x ${left}, width ${width}`, async ({ page }) => {
            await loadBundle(page, "helman-power-history-area");
            await page.evaluate(async ([l, w]) => {
                document.body.style.cssText = "margin: 0; background: #000";
                // The box, and a plain block of the band's own colour at the same place below it.
                const box = document.createElement("div");
                box.style.cssText = `position: absolute; top: 0; height: 20px; left: ${l}px; width: ${w}px`;
                const el = document.createElement("helman-power-history-area") as any;
                Object.assign(el, { historyToRender: [1000, 1000, 1000], maxHistoryPower: 1000, historyBarColor: "#ffffff" });
                box.appendChild(el);
                const reference = document.createElement("div");
                reference.style.cssText = `position: absolute; top: 30px; height: 20px; left: ${l}px; width: ${w}px; background: rgba(255, 255, 255, 0.32)`;
                document.body.append(box, reference);
                await el.updateComplete;
            }, [left, width]);
            const right = Math.ceil(left + width) + 2;
            // Below the band's top edge, where the band is its plain fill.
            expect(await pixelRow(page, 15, right)).toEqual(await pixelRow(page, 45, right));
        });
    }
});
