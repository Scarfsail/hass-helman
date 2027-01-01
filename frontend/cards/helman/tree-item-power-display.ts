import { formatValue, type ValueKind } from "../shared/format";
import { LitElement, TemplateResult, css, html, nothing } from "lit-element";
import { customElement, property } from "lit/decorators.js";
import { sharedStyles } from "./shared-styles";

@customElement("helman-tree-item-power-display")
export class HelmanTreeItemPowerDisplay extends LitElement {
    @property({ type: Number }) public powerValue = 0;
    @property({ type: String }) public powerSensorId?: string;
    @property({ type: Boolean }) public compact = false;
    @property({ type: Number }) public currentParentPower?: number;
    /** Whether `powerValue` is watts or watt-hours. The share is a ratio either
     *  way, so only the formatting of the figure itself changes. */
    @property({ type: String }) public valueKind: ValueKind = "power";
    /** The figure is an estimate (a share of a parent's meter), so it reads `≈`. */
    @property({ type: Boolean }) public estimated = false;
    /** The power sensor reads no number -- for an estimate, an input to its
     *  parent's own power is unavailable: show that, not a misleading `0 W`. */
    @property({ type: Boolean }) public unavailable = false;

    /** The device's whole power as text, for a second line under a figure that is only a part of it. */
    @property({ type: String }) public total?: string;
    /** Only the total says something: the figure is muted, without a share. */
    @property({ type: Boolean }) public muted = false;

    private _showMoreInfo(entityId: string) {
        const event = new CustomEvent("show-more-info", {
            bubbles: true,
            composed: true,
            detail: { entityId },
        });
        this.dispatchEvent(event);
    }

    static get styles() {
        return [sharedStyles, css`
            .powerDisplay {
                margin-left: auto; /* Aligns to the right */
                padding-left: 8px; /* Adds space between name and power */
                padding-right: 8px; /* Adds space between power and right edge */
                position: relative;
                z-index: 2;
                text-shadow: 0px 0px 4px rgba(0,0,0,1);
            }
            .figure {
                display: flex;
                flex-wrap: nowrap;
                justify-content: flex-end;
                align-items: center;
                gap: 6px;
            }
            .total {
                font-size: 0.75em;
                color: var(--secondary-text-color);
                text-align: right;
                white-space: nowrap;
            }
            .powerDisplay.has-sensor{
                cursor: pointer;
            }
            .powerValue {
                white-space: nowrap;
            }
            .powerDisplay.muted {
                color: var(--secondary-text-color);
            }
            .powerPercentages{
                font-size: 0.7em;
                color: var(--secondary-text-color);                
            }
        `];
    }

    render(): TemplateResult {
        const currentPower = this.powerValue ?? 0;
        let parentPower = this.currentParentPower;

        if (!parentPower || parentPower === 0) {
            parentPower = currentPower; // If no parent power, use current power as reference
        }

        // A negative reading takes no share, and a smoothed value over a parent that already reads less
        // takes all of it; the shown watts stay as they are.
        const currentPercentage = (parentPower > 0) ? Math.min(1, Math.max(0, currentPower) / parentPower) * 100 : 0;
        const percentageDisplay = html`<span class=powerPercentages>${Math.round(currentPercentage).toFixed(0)}%</span>`;

        const classes = `powerDisplay ${this.powerSensorId ? 'has-sensor' : ''} ${this.muted ? 'muted' : ''}`;

        const onPowerClick = this.powerSensorId
            ? () => this._showMoreInfo(this.powerSensorId!)
            : () => { }; // No-op if no sensor

        if (this.unavailable) {
            return html`<div class=${classes} @click=${onPowerClick}>
                            <div class="figure"><div class="powerValue unavailable">${this.estimated ? "≈ " : ""}—</div></div>
                        </div>`;
        }

        const { value: powerValue, unit: powerUnit } = formatValue(currentPower, this.valueKind);

        // Nothing is estimated about a device adding nothing here; its total has the sign.
        const approximate = this.estimated && !(this.total && powerValue === "0");

        return html`<div class=${classes} @click=${onPowerClick}>
                        <div class="figure">
                            <div class="powerValue">${approximate ? "≈" : ""}${powerValue} <span class="units">${powerUnit}</span></div>
                            ${this.muted ? nothing : html`<div>${percentageDisplay}</div>`}
                        </div>
                        ${this.total ? html`<div class="total">${this.total}</div>` : nothing}
                    </div>`;
    }
}
