import { deviceModes, houseModeBadge } from "../shared/house-modes";
import { getLocalizeFunction } from "../localize/localize";
import { LitElement, TemplateResult, css, html, nothing } from "lit-element";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { TreeItem } from "../shared/data/tree-item";
import { sharedStyles } from "./shared-styles";
import { computeDominantSourceColorCached } from "../color-utils";
import type { NodeType } from "../node-detail/node-detail-types";
import "../appliance-switch-badge";
import "../helman-simple/simple-card-solar";
import "../helman-simple/simple-card-battery";
import "../helman-simple/simple-card-grid";
import "../helman-simple/simple-card-house";

export function showDeviceDetailEvent(item: TreeItem): CustomEvent<{ item: TreeItem }> {
    return new CustomEvent("show-device-detail", {
        bubbles: true,
        composed: true,
        detail: { item },
    });
}

@customElement("helman-tree-item-icon")
export class HelmanTreeItemIcon extends LitElement {
    // Static styles
    static get styles() {
        return [sharedStyles, css`
            .switchIconPlaceholder {
                width: 40px;
                height: 40px;
                flex-shrink: 0;
                display:flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                color: var(--secondary-text-color);
                font-size:0.7em;
            }
            /* A house mode's row: its icon in its colour, dark on a filled circle while it is the current mode. */
            .mode-icon {
                display: flex;
                align-items: center;
                justify-content: center;
                width: 32px;
                height: 32px;
                border-radius: 50%;
                color: var(--mode-color);
            }
            .mode-icon.active {
                background: var(--mode-color);
                color: #111;
            }
            .disabled-icon {
                color: var(--disabled-text-color);
            }
            .node-icon {
                position: relative;
                flex-shrink: 0;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            /* The snow cover on the sun, while snow takes part of the production. */
            .snow-badge {
                position: absolute;
                left: 50%;
                bottom: -4px;
                transform: translateX(-50%);
                padding: 0 4px;
                border: 1px solid var(--info-color, var(--primary-color));
                border-radius: 999px;
                background: var(--card-background-color, var(--ha-card-background, #fff));
                color: var(--primary-text-color);
                font-size: 0.6rem;
                font-weight: 600;
                line-height: 1.4;
                white-space: nowrap;
                pointer-events: none;
            }
        `];
    }

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public device!: TreeItem;
    @property({ type: Boolean }) public openNodeDetailOnClick = false;

    // Render method
    render(): TemplateResult | typeof nothing {
        const device = this.device;
        if (device.switchEntityId) {
            // A device with a deviceKey opens its detail dialog; otherwise
            // show-more-info bubbles to the row to open HA's more-info dialog.
            return html`
                <helman-appliance-switch-badge
                    .hass=${this.hass}
                    .entityId=${device.switchEntityId}
                    @show-more-info=${this._onSwitchBadgeMoreInfo}
                ></helman-appliance-switch-badge>
            `;
        }

        if (device.coverEntityId) {
            return html`
                <div class="switchIconPlaceholder node-icon" @click=${this._onCoverIconClick}>
                    <ha-icon .icon=${device.icon || "mdi:window-shutter"}></ha-icon>
                </div>
            `;
        }

        // Check for the 4 known animated node types
        const animated = this._renderAnimatedNode();
        if (animated !== nothing) return animated;

        if (device.icon) {
            return this._renderDeviceIcon();
        }
        return html`<div class="switchIconPlaceholder"><ha-icon class="disabled-icon" icon="mdi:border-none-variant"></ha-icon></div>`;
    }

    // Private helpers
    private _onSwitchBadgeMoreInfo(e: CustomEvent): void {
        if (!this.device.deviceKey) return;
        e.stopPropagation();
        this.dispatchEvent(showDeviceDetailEvent(this.device));
    }

    private _onCoverIconClick(e: Event): void {
        if (!this.device.deviceKey) {
            this._fireToggleChildren();
            return;
        }
        e.stopPropagation();
        this.dispatchEvent(showDeviceDetailEvent(this.device));
    }

    private _fireToggleChildren() {
        this.dispatchEvent(new CustomEvent('toggle-children', { bubbles: true, composed: true }));
    }

    private _fireShowMoreInfo(entityId: string) {
        this.dispatchEvent(new CustomEvent('show-more-info', {
            bubbles: true,
            composed: true,
            detail: { entityId }
        }));
    }

    private _fireShowNodeDetail(nodeType: NodeType) {
        this.dispatchEvent(new CustomEvent("show-node-detail", {
            bubbles: true,
            composed: true,
            detail: { nodeType },
        }));
    }

    private _renderAnimatedNode(): TemplateResult | typeof nothing {
        const device = this.device;
        const power = device.powerValue ?? 0;

        if (device.sourceType === 'solar') {
            const clickHandler = this.openNodeDetailOnClick
                ? () => this._fireShowNodeDetail("solar")
                : this._fireToggleChildren;
            return html`
                <div class="node-icon" @click=${clickHandler}>
                    <simple-card-solar
                        .power=${power}
                        ?compact=${true}
                    ></simple-card-solar>
                    ${this._renderSnowBadge()}
                </div>
            `;
        }

        if (device.sourceType === 'grid') {
            // isSource=true → importing (positive); isSource=false → exporting (negative)
            const signedPower = device.isSource ? power : -power;
            const sourceColor = device.isSource ? undefined : computeDominantSourceColorCached(this.device);
            const clickHandler = this.openNodeDetailOnClick
                ? () => this._fireShowNodeDetail("grid")
                : this._fireToggleChildren;
            return html`
                <div class="node-icon" @click=${clickHandler}>
                    <simple-card-grid
                        .power=${signedPower}
                        .sourceColor=${sourceColor}
                        ?compact=${true}
                    ></simple-card-grid>
                </div>
            `;
        }

        if (device.sourceType === 'battery') {
            // isSource=true → discharging (negative in simple-card convention); isSource=false → charging (positive)
            const signedPower = device.isSource ? -power : power;
            const sourceColor = device.isSource ? undefined : computeDominantSourceColorCached(this.device);
            const socEntityId = device.socEntityId;
            const soc = socEntityId
                ? parseFloat(this.hass.states[socEntityId]?.state ?? '0') || 0
                : 0;
            const minSoc = device.minSocEntityId
                ? parseFloat(this.hass.states[device.minSocEntityId]?.state ?? '10') || 10
                : 10;
            const clickHandler = this.openNodeDetailOnClick
                ? () => this._fireShowNodeDetail("battery")
                : socEntityId
                ? () => this._fireShowMoreInfo(socEntityId)
                : this._fireToggleChildren;
            return html`
                <div class="node-icon" @click=${clickHandler}>
                    <simple-card-battery
                        .power=${signedPower}
                        .soc=${soc}
                        .minSoc=${minSoc}
                        .sourceColor=${sourceColor}
                        ?compact=${true}
                    ></simple-card-battery>
                </div>
            `;
        }

        if (device.sourceType === 'house') {
            const sourceColor = computeDominantSourceColorCached(this.device);
            const clickHandler = this.openNodeDetailOnClick
                ? () => this._fireShowNodeDetail("house")
                : this._fireToggleChildren;
            return html`
                <div class="node-icon" @click=${clickHandler}>
                    <simple-card-house .badge=${houseModeBadge(device, this.hass, getLocalizeFunction(this.hass))}
                        .power=${power}
                        .sourceColor=${sourceColor}
                        ?compact=${true}
                    ></simple-card-house>
                </div>
            `;
        }

        return nothing;
    }

    /** "❄67%" on the sun while the snow cover is above 0. */
    private _renderSnowBadge(): TemplateResult | typeof nothing {
        const entityId = this.device.snowCoverEntityId;
        const cover = entityId ? Math.round(Number(this.hass.states[entityId]?.state)) : 0;
        return cover > 0 ? html`<span class="snow-badge" data-snow-badge>❄${cover}%</span>` : nothing;
    }

    private _renderDeviceIcon(): TemplateResult {
        const { icon, houseModeId, houseNode } = this.device;
        const mode = houseModeId
            ? deviceModes(houseNode, this.hass, getLocalizeFunction(this.hass)).find(({ id }) => id === houseModeId)
            : undefined;
        const glyph = html`<ha-icon .icon=${icon}></ha-icon>`;
        return html`
            <div class="switchIconPlaceholder" @click=${this._fireToggleChildren}>
                ${mode ? html`<span class="mode-icon ${mode.active ? "active" : ""}" style="--mode-color: ${mode.color}">${glyph}</span>` : glyph}
            </div>
        `;
    }
}
