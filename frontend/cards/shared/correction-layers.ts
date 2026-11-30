import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { CorrectionLayersDTO } from "../helman-api";
import { CHART_COLORS, CORRECTION_LIGHT_INK } from "../helman-solar-inspector/chart-colors";
import type { LocalizeFunction } from "../localize/localize";
import { formatEnergyWh } from "./format";

const KEY = "node_detail.shared.correction_layers";

/** The forecast after each correction layer, in Wh; null where it is not known. */
export type CorrectionLayerTotals = { [K in keyof CorrectionLayersDTO]: number | null };

/** The change past which a cell reads at full strength: the bar's end and the deepest tint. */
const FULL_SCALE_PCT = 50;

/** Each layer after raw: the value it produced, the one before it, and its colour. */
const CHANGES = [
    { layer: "slots", value: "profiledWh", before: "rawWh" },
    { layer: "snow", value: "snowAwareWh", before: "profiledWh" },
    { layer: "live", value: "finalWh", before: "snowAwareWh" },
] as const;

/** A magnitude with its sign, the minus a true one: "−4", "+12". */
const signed = (magnitude: string, negative: boolean): string => (negative ? "−" : "+") + magnitude.replace(/^[-+]/, "");

/**
 * The solar forecast's corrections, Raw › Slots › Snow › Live.
 *
 * Helman corrects the forecast in three layers, each scaling the one before it.
 * Raw is the forecast before any of them, its energy large. Each later cell is
 * what that layer did to the one before it: the change in % large, with ▼ or ▲
 * in the layer's colour, the signed energy small beneath it, and a split bar
 * (left of centre a cut, right a raise) as long as the change, full at 50 %.
 * The cell's tint deepens with the change; one under 1 % reads "<1 %", and one
 * from a zero base a dash for its %. A layer whose change rounds to nothing in
 * the energy shown reads "±0 · no effect" and stays unshaded; a day whose layers were not recorded
 * reads "– · not stored".
 *
 * Shared by the solar inspector's tiles and the solar dialog, so the same day
 * reads the same everywhere. Under 400 px of its own width the cells wrap two
 * by two, wherever it sits.
 */
@customElement("helman-correction-layers")
export class HelmanCorrectionLayers extends LitElement {
    static styles = css`
        :host { display: block; min-width: 0; container-type: inline-size; }
        .cells { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr);
            align-items: stretch; gap: 4px; }
        .chevron { align-self: center; color: var(--secondary-text-color); font-size: 0.85rem; }
        .cell { min-width: 0; padding: 5px 7px; border-radius: 6px; border: 1px solid var(--divider-color);
            background: color-mix(in srgb, var(--tone) var(--depth, 0%), transparent); display: grid; gap: 1px; }
        .cell[data-direction="down"], .cell[data-direction="up"] { border-color: color-mix(in srgb, var(--tone) 45%, var(--divider-color)); }
        .name { display: flex; align-items: center; gap: 5px; font-size: 0.72rem; color: var(--secondary-text-color); white-space: nowrap; }
        .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tone); flex: none; }
        .figure { display: flex; align-items: baseline; gap: 2px; white-space: nowrap; color: var(--primary-text-color); }
        .num { font-size: 1.3rem; font-weight: 700; line-height: 1.15; font-variant-numeric: tabular-nums; }
        .unit { font-size: 0.72rem; color: var(--secondary-text-color); }
        .arrow { color: var(--ink); font-size: 0.8rem; margin-right: 1px; }
        .sub { min-height: 1.2em; font-size: 0.72rem; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .bar { position: relative; height: 4px; margin-top: 4px; border-radius: 2px;
            background: color-mix(in srgb, var(--secondary-text-color) 22%, transparent); }
        .bar::after { content: ""; position: absolute; left: 50%; top: -2px; bottom: -2px; width: 1px; background: var(--secondary-text-color); }
        .fill { position: absolute; top: 0; bottom: 0; background: var(--ink); }
        .fill.down { right: 50%; border-radius: 2px 0 0 2px; }
        .fill.up { left: 50%; border-radius: 0 2px 2px 0; }
        /* Compact, for a tile two rows tall among one-row tiles: the signed energy
           beside the %, a smaller figure and a thinner bar. */
        :host([compact]) .cell { padding: 2px 5px; gap: 0 4px; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; }
        :host([compact]) .name, :host([compact]) .bar { grid-column: 1 / -1; }
        :host([compact]) .name { font-size: 0.68rem; }
        :host([compact]) .num { font-size: 1rem; }
        :host([compact]) .sub { min-height: 0; font-size: 0.68rem; }
        :host([compact]) .bar { height: 3px; margin-top: 1px; }
        /* Two by two wherever four cells in a row get too narrow for their figures. */
        @container (max-width: 399px) {
            .cells { grid-template-columns: repeat(2, minmax(0, 1fr)); }
            .chevron { display: none; }
        }
    `;

    @property({ attribute: false }) public layers!: CorrectionLayerTotals;
    /** False for a day whose layers were not recorded: the change cells say so instead of a number. */
    @property({ type: Boolean }) public stored = true;
    /** Compact cells, for the inspector's tiles; the dialog keeps the full size. */
    @property({ type: Boolean, reflect: true }) public compact = false;
    @property({ attribute: false }) public localize!: LocalizeFunction;

    private _t(key: string): string {
        return this.localize(`${KEY}.${key}`);
    }

    protected render() {
        const raw = this.layers.rawWh;
        const rawFigure = raw == null ? null : formatEnergyWh(raw);
        return html`<div class="cells">
            <div class="cell" data-layer="raw" style="--tone: ${CHART_COLORS.raw}" title=${this._t("help_raw")}>
                <div class="name"><span class="dot"></span>${this._t("raw")}</div>
                <div class="figure">${rawFigure
                    ? html`<span class="num">${rawFigure.value}</span><span class="unit">${rawFigure.unit}</span>`
                    : html`<span class="num">–</span>`}</div>
                <div class="sub">${this._t("forecast")}</div>
            </div>
            ${CHANGES.map((change) => html`<span class="chevron" aria-hidden="true">›</span>${this._renderChange(change)}`)}
        </div>`;
    }

    private _renderChange({ layer, value, before }: typeof CHANGES[number]) {
        const after = this.layers[value];
        const previous = this.layers[before];
        const known = this.stored && after != null && previous != null;
        // "No effect" is a change the energy figure rounds away, not one the %
        // does: 0.4 % of a big day is still hundreds of Wh.
        const shown = known ? formatEnergyWh(after - previous, { signed: true }) : null;
        const changed = shown !== null && Number(shown.value) !== 0;
        const delta = changed ? shown : null;
        const down = changed && after! < previous!;
        const direction = !known ? "unknown" : !changed ? "none" : down ? "down" : "up";
        // No % of a zero base: the change has no size relative to it, so it reads
        // at full strength and its figure is a dash.
        const pct = changed && previous! > 0 ? (after! / previous! - 1) * 100 : null;
        const strength = pct === null ? 1 : Math.min(Math.abs(pct), FULL_SCALE_PCT) / FULL_SCALE_PCT;
        const rounded = pct === null ? null : Math.round(Math.abs(pct));
        // The arrow and bar take the darker ink on a light theme (Home Assistant
        // sets the page's color-scheme), the layer's own colour on a dark one.
        const style = `--tone: ${CHART_COLORS[layer]}; --ink: light-dark(${CORRECTION_LIGHT_INK[layer]}, ${CHART_COLORS[layer]})${changed ? `; --depth: ${(6 + strength * 30).toFixed(0)}%` : ""}`;
        return html`<div class="cell" data-layer=${layer} data-direction=${direction} style=${style} title=${this._t(`help_${layer}`)}>
            <div class="name"><span class="dot"></span>${this._t(layer)}</div>
            <div class="figure">${changed
                ? html`<span class="arrow">${down ? "▼" : "▲"}</span>${rounded === null
                    ? html`<span class="num">–</span>`
                    : html`<span class="num">${rounded === 0 ? "<1" : signed(String(rounded), down)}</span><span class="unit">%</span>`}`
                : html`<span class="num">${known ? "±0" : "–"}</span>`}</div>
            <div class="sub">${delta
                ? `${signed(delta.value, down)} ${delta.unit}`
                : known ? this._t("no_effect") : this.stored ? "" : this._t("not_stored")}</div>
            <div class="bar">${changed
                ? html`<span class="fill ${direction}" style="width: ${(strength * 50).toFixed(1)}%"></span>`
                : ""}</div>
        </div>`;
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-correction-layers": HelmanCorrectionLayers;
    }
}
