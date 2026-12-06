import { LitElement, PropertyValues, TemplateResult, css, html, svg } from "lit-element";
import { customElement, property, state } from "lit/decorators.js";
import { opaqueColor } from "../color-utils";
import type { BucketSourceMix } from "./source-mix";

/**
 * A node row's last few minutes of power as a smooth stacked area: one band per
 * source (solar, battery, grid, ...) stacked from the baseline in mix order, each
 * with a lit top edge whose brightness follows that source's share of the bucket.
 *
 * Every band has the same fill strength wherever it sits in the stack, so solar
 * in a consumer row reads exactly like the Solar row. The edge is what carries
 * the make-up: 12 % + 88 % of the share, in five steps, so a 5 % grid blip stays
 * quiet while a source that feeds the whole bucket draws a full-strength line.
 *
 * Drawn as one `<svg>` with, per source, one fill path and at most one edge path
 * per brightness step: a handful of elements per row, as the bars before it
 * (#62). The viewBox is one unit per bucket by 100 tall with
 * `preserveAspectRatio="none"`; the edges keep their pixel width through
 * `vector-effect: non-scaling-stroke`.
 *
 * A live row (one that is handed `historyRevision`) fades its oldest minutes out
 * to the left and scrolls steadily: each new sample shifts the drawing one bucket
 * to the right and glides it back to rest over one sample interval, so the next
 * sample lands as the slide ends. Geometry is still rebuilt once per sample; the
 * glide only rewrites a transform, one pixel step at a time, from one timer
 * shared by every live row. Rows built from fixed past spans (the solar
 * inspector's house breakdown) get neither.
 */

/** How much of the row a full bucket fills, so a full-strength edge along the top is not clipped in half. */
const FULL_HEIGHT = 94;
/** Fill strength of every band, whatever its source or stack position. */
const FILL_OPACITY = 0.32;
/** The edge brightness steps: 12 % + 88 % x share, rounded to five levels. */
export const EDGE_LEVELS = [0.12, 0.34, 0.56, 0.78, 1] as const;
/** The band drawn for buckets that carry no source split; no source id starts with a space. */
const FALLBACK_ID = " fallback";

/** One source's band: its fill outline and its top edge split by brightness step. */
export type AreaBand = {
    id: string;
    color: string;
    fill: string;
    edges: { opacity: number; d: string }[];
};

/**
 * One piece of a drawn curve from (xa, ya) to (xb, yb): a line, or a cubic with
 * control points `c`. Kept as numbers so the same boundary can be written
 * forwards as one band's top and backwards as the next band's bottom.
 */
type Piece = { xa: number; ya: number; xb: number; yb: number; c?: [number, number, number, number]; fwd: string };

/** Path coordinates only ever need sub-pixel precision; keep `d` short. */
const round = (n: number): number => Math.round(n * 1000) / 1000;
const clamp01 = (n: number): number => (n > 0 ? (n < 1 ? n : 1) : 0);

/** A piece written from its end back to its start. */
const backwards = (p: Piece): string => p.c
    ? `C${round(p.c[2])} ${round(p.c[3])} ${round(p.c[0])} ${round(p.c[1])} ${round(p.xa)} ${round(p.ya)}`
    : `L${round(p.xa)} ${round(p.ya)}`;

/**
 * A clamped uniform cubic B-spline through the given control points (the shape
 * of d3's curveBasis). Its weights are non-negative and sum to one, so it never
 * leaves the range of its points and two stacked boundaries can never cross.
 */
function basis(xs: readonly number[], ys: readonly number[]): Piece[] {
    const pieces: Piece[] = [];
    let cx = xs[0];
    let cy = ys[0];
    const to = (x: number, y: number, c?: [number, number, number, number]): void => {
        const fwd = c
            ? `C${round(c[0])} ${round(c[1])} ${round(c[2])} ${round(c[3])} ${round(x)} ${round(y)}`
            : `L${round(x)} ${round(y)}`;
        pieces.push({ xa: cx, ya: cy, xb: x, yb: y, c, fwd });
        cx = x;
        cy = y;
    };
    const bezier = (i: number, j: number, k: number): void => to(
        (xs[i] + 4 * xs[j] + xs[k]) / 6,
        (ys[i] + 4 * ys[j] + ys[k]) / 6,
        [(2 * xs[i] + xs[j]) / 3, (2 * ys[i] + ys[j]) / 3, (xs[i] + 2 * xs[j]) / 3, (ys[i] + 2 * ys[j]) / 3],
    );
    const m = xs.length;
    to((5 * xs[0] + xs[1]) / 6, (5 * ys[0] + ys[1]) / 6);
    for (let k = 2; k < m; k++) bezier(k - 2, k - 1, k);
    bezier(m - 2, m - 1, m - 1);
    to(xs[m - 1], ys[m - 1]);
    return pieces;
}

/**
 * The bands of one row, bottom first. Pure, so the geometry can be checked
 * without a browser layout.
 *
 * Each bucket's height is its value against `max`; each source's share of it is
 * its power over the bucket's value, clamped to [0, 1], and its band is that
 * share of the height, stacked on the sources below it. A bucket with no split
 * at all is drawn whole in `fallbackColor`, edged at full strength. Control
 * points sit at the bucket centres, with the first and last held flat out to the
 * edges, so even a single bucket spans the row.
 */
export function buildAreaBands(
    values: readonly number[],
    max: number,
    sourceHistory: readonly (BucketSourceMix | undefined)[] | undefined,
    fallbackColor: string,
): AreaBand[] {
    const n = values.length;
    if (n === 0) return [];
    const heights = values.map((v) => (max > 0 ? clamp01(v / max) * FULL_HEIGHT : 0));

    // Sources stack in source-node order, which every mix follows on its own:
    // each source goes after those listed before it in any bucket (first
    // appearance only breaks ties), so the stack does not hang on which bucket a
    // source first shows up in, or which one just aged out, and every row agrees.
    // The fallback band goes on top.
    const seen: string[] = [];
    const colours = new Map<string, string>();
    const preceding = new Map<string, Set<string>>();
    for (let i = 0; i < n; i++) {
        const ids: string[] = [];
        for (const [id, c] of Object.entries(sourceHistory?.[i] ?? {})) {
            if (!colours.has(id)) {
                seen.push(id);
                colours.set(id, opaqueColor(c.color));
                preceding.set(id, new Set());
            }
            for (const p of ids) preceding.get(id)!.add(p);
            ids.push(id);
        }
    }
    const order: string[] = [];
    while (order.length < seen.length) {
        const open = seen.filter((id) => !order.includes(id));
        order.push(open.find((id) => [...preceding.get(id)!].every((p) => order.includes(p))) ?? open[0]);
    }
    const shares = new Map<string, { color: string; share: Float64Array }>(
        order.map((id) => [id, { color: colours.get(id)!, share: new Float64Array(n) }]));
    let fallback: Float64Array | undefined;
    for (let i = 0; i < n; i++) {
        const v = values[i];
        const entries = Object.entries(sourceHistory?.[i] ?? {});
        if (entries.length === 0) {
            (fallback ??= new Float64Array(n))[i] = v > 0 ? 1 : 0;
            continue;
        }
        for (const [id, c] of entries) {
            shares.get(id)!.share[i] = v > 0 ? clamp01(c.power / v) : 0;
        }
    }
    if (fallback) shares.set(FALLBACK_ID, { color: opaqueColor(fallbackColor), share: fallback });

    // Control point x: the left edge, every bucket centre, the right edge.
    const xs = [0];
    for (let i = 0; i < n; i++) xs.push(i + 0.5);
    xs.push(n);
    const ys: number[] = new Array(n + 2);

    const bands: AreaBand[] = [];
    let lower = new Float64Array(n);
    // The band below's top, which is this band's bottom; none on the baseline.
    let lowerPieces: Piece[] | undefined;
    for (const [id, { color, share }] of shares) {
        const upper = new Float64Array(n);
        let hasArea = false;
        for (let i = 0; i < n; i++) {
            upper[i] = Math.min(heights[i], lower[i] + share[i] * heights[i]);
            if (upper[i] > lower[i]) hasArea = true;
        }
        if (!hasArea) {
            continue;
        }

        // Closed outline: the upper boundary forward, the lower one back.
        ys[0] = 100 - upper[0];
        for (let i = 0; i < n; i++) ys[i + 1] = 100 - upper[i];
        ys[n + 1] = 100 - upper[n - 1];
        const top = basis(xs, ys);
        let fill = `M0 ${round(ys[0])}`;
        for (const p of top) fill += p.fwd;
        if (lowerPieces) {
            fill += `L${n} ${round(100 - lower[n - 1])}`;
            for (let k = lowerPieces.length - 1; k >= 0; k--) fill += backwards(lowerPieces[k]);
        } else {
            fill += `L${n} 100L0 100`;
        }
        fill += "Z";

        // The edge, in runs of one brightness step, one path per step. A piece of
        // curve takes the largest share among the buckets it spans, and where the
        // source is absent it draws no edge at all.
        const runs: string[][] = EDGE_LEVELS.map(() => []);
        let runLevel = -1;
        let run = "";
        for (const p of top) {
            const from = Math.max(0, Math.floor(p.xa));
            const to = Math.min(n - 1, Math.max(from, Math.ceil(p.xb) - 1));
            let best = 0;
            for (let i = from; i <= to; i++) best = Math.max(best, share[i]);
            const level = best > 0 ? Math.round(best * (EDGE_LEVELS.length - 1)) : -1;
            if (level !== runLevel) {
                if (runLevel >= 0) runs[runLevel].push(run);
                runLevel = level;
                run = `M${round(p.xa)} ${round(p.ya)}`;
            }
            run += p.fwd;
        }
        if (runLevel >= 0) runs[runLevel].push(run);

        bands.push({
            id,
            color,
            fill,
            edges: runs.flatMap((parts, level) =>
                parts.length ? [{ opacity: EDGE_LEVELS[level], d: parts.join("") }] : []),
        });
        lower = upper;
        lowerPieces = top;
    }
    return bands;
}

const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The slide moves in whole pixel steps, and a row repaints only when its step
 * changes: a 7 px bucket over 5 s is under 2 repaints a second, where a
 * compositor animation redraws at 60 fps (measured at 3-4x the CPU, #841).
 */
const SLIDE_STEP_PX = 1;
/**
 * At most 4 steps a second: with fast sampling (1 s buckets) the steps grow to
 * about 2 px, which still reads as a steady scroll at under half the cost of
 * 1 px steps at 10 a second.
 */
const SLIDE_TICK_MS = 250;

/** A slide in progress: when it started, how long it runs, the last step written. */
type Slide = { start: number; duration: number; written: number };

/** Every live row's slide in flight, stepped by one shared timer that runs only while there are any. */
const slides = new Map<SVGSVGElement, Slide>();
let slideTimer: number | undefined;

/** Each sliding drawing's width in px, reported by a shared observer so no step forces a layout. */
const widths = new WeakMap<Element, number>();
/** The drawings the observer watches: each from its first slide until its row disconnects. */
const observed = new WeakSet<SVGSVGElement>();
let sizer: ResizeObserver | undefined;

function stepSlides(): void {
    const now = performance.now();
    for (const [svgEl, s] of slides) {
        const left = 1 - (now - s.start) / s.duration;
        const width = widths.get(svgEl);
        if (left > 0 && width === undefined) continue;
        const bucketPx = width! / svgEl.viewBox.baseVal.width;
        const step = left > 0 ? Math.round((left * bucketPx) / SLIDE_STEP_PX) * SLIDE_STEP_PX : 0;
        if (step === 0) {
            svgEl.style.transform = "";
            slides.delete(svgEl);
        } else if (step !== s.written) {
            svgEl.style.transform = `translateX(${step}px)`;
            s.written = step;
        }
    }
    if (slides.size === 0) {
        clearInterval(slideTimer);
        slideTimer = undefined;
    }
}

/** Start (or restart) a row's slide one bucket to the right; a new sample replaces one still running. */
function startSlide(svgEl: SVGSVGElement, duration: number): void {
    slides.set(svgEl, { start: performance.now(), duration, written: -1 });
    sizer ??= new ResizeObserver((entries) => {
        for (const e of entries) widths.set(e.target, e.contentRect.width);
    });
    if (!observed.has(svgEl)) {
        sizer.observe(svgEl);
        observed.add(svgEl);
    }
    svgEl.style.transform = `translateX(${round(100 / svgEl.viewBox.baseVal.width)}%)`;
    slideTimer ??= window.setInterval(stepSlides, SLIDE_TICK_MS);
}

function stopSlide(svgEl: SVGSVGElement | null): void {
    if (!svgEl) return;
    slides.delete(svgEl);
    if (observed.delete(svgEl)) sizer?.unobserve(svgEl);
    widths.delete(svgEl);
    svgEl.style.transform = "";
}

@customElement("helman-power-history-area")
export class HelmanPowerHistoryArea extends LitElement {
    static get styles() {
        return css`
            .area {
                position: absolute;
                top: 0;
                left: 0;
                right: 0;
                bottom: 0;
                pointer-events: none;
                overflow: hidden;
                z-index: 1;
            }
            .area.live {
                -webkit-mask-image: linear-gradient(90deg, transparent, #000 60%);
                mask-image: linear-gradient(90deg, transparent, #000 60%);
            }
            /*
             * One pixel wider than the box, the overhang clipped by the area: Chrome
             * paints an svg at its box's left edge rounded to a whole pixel but at
             * its unrounded width, so on a box that does not sit on whole pixels the
             * drawing stopped up to a pixel short of the right edge. A sliding row
             * covered that strip; at rest, between two samples, it showed (#841).
             */
            svg {
                display: block;
                width: calc(100% + 1px);
                height: 100%;
            }
            .edge {
                fill: none;
                stroke-width: 1.7px;
                stroke-linejoin: round;
                stroke-linecap: round;
                vector-effect: non-scaling-stroke;
            }
        `;
    }

    /** One value per bucket, oldest first. */
    @property({ attribute: false }) public historyToRender!: number[];
    /** The value a full-height area represents; shared across sibling rows. */
    @property({ type: Number }) public maxHistoryPower!: number;
    /** Painted when a bucket has no source split to show. */
    @property({ type: String }) public historyBarColor!: string;
    /** Per-bucket source split, index-aligned with `historyToRender`. Omit for a single band. */
    @property({ attribute: false }) public sourceHistory?: (BucketSourceMix | undefined)[];
    /**
     * Bumped by the power card once per history tick; see
     * `helman-card._historyRevision`.
     *
     * `HistoryEngine` mutates the rolling buffers in place, so on a live card the
     * arrays above never change identity and cannot say that the buckets moved.
     * The counter can, and it is the only thing that moves on an idle house, which
     * is what lets the card hand the buffers down by reference and stop rebuilding
     * these paths on every `hass` replacement. Its presence is also what makes a
     * row live: a faded past and one slide per sample. Feeders that build their
     * buckets fresh (the solar inspector's per-slot rows) omit it.
     */
    @property({ type: Number }) public historyRevision?: number;
    /** Seconds between two samples of a live row: how long each slide runs. */
    @property({ type: Number }) public historyBucketDuration?: number;

    @state() private _bands: AreaBand[] = [];
    @state() private _bucketCount = 0;
    /** Whether the last rebuild kept the bucket count, i.e. the buckets shifted rather than the buffer grew. */
    private _shifted = false;

    willUpdate(changedProperties: PropertyValues<this>): void {
        if (!changedProperties.has("historyToRender")
            && !changedProperties.has("maxHistoryPower")
            && !changedProperties.has("sourceHistory")
            && !changedProperties.has("historyBarColor")
            && !changedProperties.has("historyRevision")) {
            return;
        }
        const hist = this.historyToRender ?? [];
        this._shifted = hist.length === this._bucketCount;
        this._bucketCount = hist.length;
        this._bands = buildAreaBands(hist, this.maxHistoryPower, this.sourceHistory, this.historyBarColor);
    }

    updated(changedProperties: PropertyValues<this>): void {
        // The buckets have just moved one to the left, so the drawing starts one
        // bucket to the right, exactly where the last one stood, and glides back
        // to rest over one sample interval. The next sample then picks up where
        // this one stops: a late one leaves a short pause, an early one a jump of
        // whatever was left of the slide. Not on the first value, which is a mount
        // rather than a sample, nor while the buffer is still filling (after a
        // restart), when nothing shifted, nor on a row that is not on the page.
        if (!changedProperties.has("historyRevision")
            || changedProperties.get("historyRevision") === undefined
            || this.historyRevision === undefined
            || this._bucketCount === 0
            || !this._shifted
            || !this.isConnected
            || !(this.historyBucketDuration! > 0)
            || reducedMotion()) {
            return;
        }
        const svgEl = this.renderRoot.querySelector("svg");
        if (svgEl) startSlide(svgEl, this.historyBucketDuration! * 1000);
    }

    disconnectedCallback(): void {
        super.disconnectedCallback();
        stopSlide(this.renderRoot.querySelector("svg"));
    }

    render(): TemplateResult {
        // A zero-width viewBox is degenerate, and there is nothing to draw anyway.
        const width = Math.max(1, this._bucketCount);
        return html`
            <div class="area ${this.historyRevision !== undefined ? "live" : ""}">
                <svg viewBox="0 0 ${width} 100" preserveAspectRatio="none">
                    ${this._bands.map((b) => svg`<path class="fill" d=${b.fill} fill-opacity=${FILL_OPACITY} style="fill: ${b.color};"></path>`)}
                    ${this._bands.map((b) => b.edges.map((e) =>
                        svg`<path class="edge" d=${e.d} stroke-opacity=${e.opacity} style="stroke: ${b.color};"></path>`))}
                </svg>
            </div>
        `;
    }
}
