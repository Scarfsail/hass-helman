import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { CorrectionLayersDTO } from "../helman-api";
import { CHART_COLORS, CORRECTION_LIGHT_INK } from "../helman-solar-inspector/chart-colors";
import type { LocalizeFunction } from "../localize/localize";
import { formatEnergyWh } from "./format";
import { chipFill, ledgerRowStyles } from "./ledger-row";

const KEY = "node_detail.shared.correction_layers";

/** The forecast after each correction layer, in Wh; null where it is not known. */
export type CorrectionLayerTotals = { [K in keyof CorrectionLayersDTO]: number | null };

/** Each layer after raw: the value it produced and the one before it. */
const LAYERS = [
    { layer: "slots", value: "profiledWh", before: "rawWh" },
    { layer: "snow", value: "snowAwareWh", before: "profiledWh" },
    { layer: "live", value: "finalWh", before: "snowAwareWh" },
] as const;

/** A magnitude with its sign, the minus a true one: "−4", "+12". */
const signed = (magnitude: string, negative: boolean): string => (negative ? "−" : "+") + magnitude.replace(/^[-+]/, "");

/**
 * The change from `before` to `after`: its signed energy, and its % of
 * `before`, or null where it has none. Null where either is unknown.
 */
function change(after: number | null, before: number | null): { energy: string; pct: string | null } | null {
    if (after == null || before == null) return null;
    // "No effect" is a change the energy figure rounds away, not one the %
    // does: 0.4 % of a big day is still hundreds of Wh.
    const shown = formatEnergyWh(after - before, { signed: true });
    if (Number(shown.value) === 0) return { energy: "±0", pct: null };
    const down = after < before;
    const energy = `${signed(shown.value, down)} ${shown.unit}`;
    // No % of a zero base: the change has no size relative to it.
    if (before <= 0) return { energy, pct: null };
    const rounded = Math.round(Math.abs((after / before - 1) * 100));
    return { energy, pct: rounded === 0 ? "<1 %" : `${signed(String(rounded), down)} %` };
}

/**
 * The solar forecast's corrections as ledger rows: the raw forecast, then
 * Slots, Snow and Live, each the forecast after it.
 *
 * Helman corrects the forecast in three layers, each scaling the one before
 * it. The raw row leads: its correction is all three together (final − raw,
 * and its % of raw), its forecast the raw one. Clicking it fires
 * `corrections-toggle`; the host flips `open`, which adds a row per layer,
 * its change against the layer before and the forecast after it, so the
 * forecast column reads down the chain to the corrected forecast. `result`
 * closes the rows with that corrected forecast, for a host with no
 * production row to end on.
 *
 * A change the energy shown rounds away reads "±0"; one under 1 % "<1 %";
 * one from a zero base has no %. A day whose layers were not recorded reads
 * "–" on the raw row and "not stored" on each layer's.
 *
 * Shared by the solar inspector's ledger and the solar dialog, so the same day
 * reads the same everywhere. The host draws the column titles; the columns
 * take their widths from `--cw` and `--correction-cw`, so the rows line up
 * with the host's own.
 */
@customElement("helman-correction-layers")
export class HelmanCorrectionLayers extends LitElement {
    static styles = [ledgerRowStyles, css`
        :host { display: block; min-width: 0; }
        .row { display: grid; grid-template-columns: minmax(0, 1fr) auto var(--cw, 92px); align-items: center; gap: 8px;
            box-sizing: border-box; width: 100%; margin: 0; padding: 5px 0; border: 0;
            border-top: 1px solid color-mix(in srgb, var(--divider-color) 70%, transparent);
            background: none; color: inherit; font: inherit; text-align: left; }
        .row:first-child { border-top-color: transparent; }
        button.row { cursor: pointer; }
        button.row:focus-visible { outline: 2px solid var(--primary-color, #2563eb); outline-offset: 1px; }
        .row.layer .metric-label { padding-left: 12px; }
        .chevron { flex: none; width: 0; height: 0; margin-right: -1px; border-left: 5px solid var(--secondary-text-color);
            border-top: 4px solid transparent; border-bottom: 4px solid transparent; transition: transform 0.15s; }
        [aria-expanded="true"] .chevron { transform: rotate(90deg); }
        .correction { box-sizing: border-box; min-width: var(--correction-cw, 118px); padding-right: 7px;
            display: flex; justify-content: flex-end; align-items: baseline; gap: 5px; white-space: nowrap; }
        .pct { font-size: 0.72rem; font-weight: 600; color: var(--ink, var(--secondary-text-color)); font-variant-numeric: tabular-nums; }
        .muted { font-size: 0.78rem; color: var(--secondary-text-color); }
    `];

    @property({ attribute: false }) public layers!: CorrectionLayerTotals;
    /** False for a day whose layers were not recorded: the rows say so instead of a number. */
    @property({ type: Boolean }) public stored = true;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    /** Whether the layer rows are shown; the host flips it on `corrections-toggle`. */
    @property({ type: Boolean }) public open = false;
    /** Whether a closing row gives the corrected forecast. */
    @property({ type: Boolean }) public result = false;
    /** What the sums are short by, marked on the raw row; null when they are whole. */
    @property({ attribute: false }) public incomplete: string | null = null;

    private _t(key: string): string {
        return this.localize(`${KEY}.${key}`);
    }

    protected render() {
        const { rawWh, finalWh } = this.layers;
        return html`
            <button class="row" data-layer="raw" type="button" aria-expanded=${this.open ? "true" : "false"}
                style="--rail: ${CHART_COLORS.raw}" @click=${() => this.dispatchEvent(new CustomEvent("corrections-toggle"))}>
                <span class="metric-label" title=${this._t("help_raw")}><span class="chevron" role="img"
                    aria-label=${this._t(this.open ? "collapse" : "expand")}></span>${this.localize("bias_correction.inspector.raw_forecast")}${this.incomplete
                    ? html`<sup class="incomplete-mark" title=${this.incomplete}>*</sup>` : nothing}</span>
                ${this._correction(this.stored ? change(finalWh, rawWh) : null)}
                ${this._chip(rawWh, CHART_COLORS.raw)}
            </button>
            ${this.open ? LAYERS.map((layer) => this._renderLayer(layer)) : nothing}
            ${this.result ? html`
                <div class="row" data-layer="result" style="--rail: ${CHART_COLORS.corrected}">
                    <span class="metric-label">${this.localize("bias_correction.inspector.corrected_forecast")}</span>
                    <span></span>
                    ${this._chip(finalWh, CHART_COLORS.corrected)}
                </div>` : nothing}
        `;
    }

    private _renderLayer({ layer, value, before }: typeof LAYERS[number]) {
        const after = this.layers[value];
        // The pale layers take a darker ink on a light theme (Home Assistant
        // sets the page's color-scheme), their own colour on a dark one.
        const style = `--rail: ${CHART_COLORS[layer]}; --ink: light-dark(${CORRECTION_LIGHT_INK[layer]}, ${CHART_COLORS[layer]})`;
        return html`
            <div class="row layer" data-layer=${layer} style=${style}>
                <span class="metric-label" title=${this._t(`help_${layer}`)}>${this._t(layer)}</span>
                ${this.stored
                    ? html`${this._correction(change(after, this.layers[before]))}${this._chip(after, CHART_COLORS[layer])}`
                    : html`<span class="correction muted">${this._t("not_stored")}</span><span></span>`}
            </div>
        `;
    }

    /** A change: its energy, then its % smaller; a dash where it is unknown. */
    private _correction(shown: ReturnType<typeof change>) {
        return html`<span class="correction">${shown
            ? html`<span class="metric-value">${shown.energy}</span>${shown.pct ? html`<span class="pct">${shown.pct}</span>` : nothing}`
            : html`<span class="muted">–</span>`}</span>`;
    }

    /** A forecast as a hatched chip in its colour; an empty cell where it is unknown. */
    private _chip(wh: number | null, color: string) {
        return wh == null
            ? html`<span></span>`
            : html`<span class="metric-value metric-chip" style="background: ${chipFill(color, true)}">${formatEnergyWh(wh).display}</span>`;
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-correction-layers": HelmanCorrectionLayers;
    }
}
