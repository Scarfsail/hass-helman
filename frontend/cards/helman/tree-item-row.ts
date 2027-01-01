import { LitElement, TemplateResult, css, html, nothing } from "lit-element";
import { styleMap } from 'lit/directives/style-map.js';
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { DEFERRABLE_HOUSE_COLOR, NEUTRAL_LIGHT_COLOR, canonicalSourceColor, computeDominantSourceColorCached, nodeAccentColor, opaqueColor, withAlpha } from "../color-utils";
import { flowGlowSize, flowRatio, flowRowGlow, flowRowGlowLevel } from "../shared/flow-style";
import { ARROW_IDLE_W } from "./power-flow-arrows";
import { TreeItem, isItemVisible } from "../shared/data/tree-item";
import { formatPower } from "../shared/format";
import { houseModeWarning } from "../shared/house-modes";
import { getLocalizeFunction } from "../localize/localize";
import "./tree-item-row";
import "./tree-item-list";
import "../shared/power-history-area";
import { showDeviceDetailEvent } from "./tree-item-icon";
import "./tree-item-power-display";
import "./tree-item-info";

/** The house's Untracked remainder: `{house id}_unmeasured`, as the backend names it. A breaker's remainder opens nothing. */
const HOUSE_UNMEASURED_ID = "house_unmeasured";

/** A row's glow: it emits in its own colour or receives in its dominant source's, its power against `maxPower`. */
export interface RowBeat {
    role: "emit" | "receive";
    maxPower: number;
}

/** A config device, or the house's Untracked remainder, opens a detail from its name. */
function opensDetail(item: TreeItem): boolean {
    return !!item.deviceKey || (item.isUnmeasured && item.id === HOUSE_UNMEASURED_ID);
}

@customElement("helman-tree-item")
export class HelmanTreeItem extends LitElement {
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public device!: TreeItem;
    @property({ type: Number }) public currentParentPower?: number;
    @property({ type: Number }) public historyBuckets!: number;
    /** Bumped by the card once per history tick; see `helman-card._historyRevision`. */
    @property({ type: Number }) public historyRevision?: number;
    @property({ attribute: false }) public parentPowerHistory?: number[];
    /**
     * The full-height value the bars scale against, when a container already
     * worked it out. Every sibling shares one parent, so the scan over
     * `parentPowerHistory` belongs once in the container rather than once per row;
     * `helman-tree-item-list` computes it per history revision and hands it
     * down. Callers that mount a single row on its own (the node-detail panels)
     * pass only the history and get the scan here.
     */
    @property({ type: Number }) public parentMaxPower?: number;
    @property({ type: Boolean }) public openNodeDetailOnIcon = false;
    /**
     * Drawn in the middle of the row, between its name and its reading: the
     * full card puts the inverter cell on its central distribution row.
     */
    @property({ attribute: false }) public centreContent?: TemplateResult;
    /** Set on the card's top-level rows only: the row glows while it has power. */
    @property({ attribute: false }) public beat?: RowBeat;

    @state() private _childrenCollapsed = true;

    willUpdate(changedProperties: Map<string, unknown>): void {
        if (!changedProperties.has('device')) return;
        const previous = changedProperties.get('device') as TreeItem | undefined;
        const { hasMatchUnder, childrenCollapsed } = this.device;
        if (hasMatchUnder !== undefined) {
            // A search result opens and closes with its matches, and otherwise stays as the user left it.
            if (hasMatchUnder !== previous?.hasMatchUnder) this._childrenCollapsed = !hasMatchUnder;
        } else if (!previous) {
            this._childrenCollapsed = childrenCollapsed ?? true; // Default to true if not set
        }
    }


    disconnectedCallback(): void {
        super.disconnectedCallback();

    }

    private _showMoreInfo(entityId: string) {
        const event = new CustomEvent("hass-more-info", {
            bubbles: true,
            composed: true,
            detail: { entityId },
        });
        this.dispatchEvent(event);
    }

    private _toggleChildren() {
        if (this.device.children.some(isItemVisible)) {
            this._childrenCollapsed = !this._childrenCollapsed;
            this.device.childrenCollapsed = this._childrenCollapsed; // Update the device state to reflect the visibility
        }
    }

    private _onChevronClick(e: Event) {
        e.stopPropagation();
        this._toggleChildren();
    }

    /** A config device or the house's Untracked remainder opens its detail; anything else keeps toggling its children. */
    private _onNameClick() {
        if (!opensDetail(this.device)) {
            this._toggleChildren();
            return;
        }
        this.dispatchEvent(showDeviceDetailEvent(this.device));
    }

    static get styles() {
        return css`
            .border{
                box-shadow: 0 0px 12px rgba(0,0,0,0.8);
                border-radius: var(--ha-card-border-radius, 12px);
                border-width: var(--ha-card-border-width, 1px);
                border-style: solid;
                border-color: var(--ha-card-border-color, var(--divider-color, #e0e0e0));
            }
            :host([is-expanded]) {
                flex-basis: 100%;
                width: 100%;
                height: 100%;
            }
            :host(:not([is-expanded])) {
                flex-basis: 0;
                flex-grow: 1;
                flex-shrink: 1;
            }
            .device {
                display: flex;
                align-items: center;
                flex-wrap: wrap;
                position: relative;
            }
            .deviceContent {
                /* The node color washed over the near-black surface, so a box
                   reads as solar/battery/grid/house at a glance. --device-tint
                   is already translucent (see nodeAccentColor), and color-mix
                   knocks it back further to keep the text legible. */
                background-color: color-mix(in srgb, var(--device-tint, transparent) 35%, #050505);
                display: flex;
                align-items: center;
                flex-basis: 100%;
                min-width: 0; /* Prevents text overflow issues */
                transition: box-shadow 0.2s ease-in-out, transform 0.2s ease-in-out, opacity 0.3s ease-in-out;
                position: relative;
                overflow: hidden; /* Prevents overflow if children are too wide */
            }
            :host([is-expanded]) .deviceContent {
                height: auto;
                border-bottom-left-radius: 0;
                border-bottom-right-radius: 0;
            }
            /* Increase specificity to override .border's border-radius when expanded */
            :host([is-expanded]) .border .deviceContent {
                border-bottom-left-radius: 0;
                border-bottom-right-radius: 0;
            }
            
            .deviceContent.is-off {
                opacity: 0.4;
            }

            .deviceContent:hover {
                box-shadow: 0 4px 14px rgba(0,0,0,0.8);
                transform: scale(1.01);
            }
            .deviceName {
                flex-grow: 1;
                overflow: hidden;
                text-overflow: ellipsis;
                margin-left: 0px;
                position: relative;
                z-index: 2;
                text-shadow: 0px 0px 4px rgba(0,0,0,1);
            }
            .deviceName mark {
                background: color-mix(in srgb, var(--primary-color) 55%, transparent);
                color: inherit;
                border-radius: 2px;
            }
            .deviceNote {
                font-size: 0.75em;
                color: var(--secondary-text-color);
            }
            /* Serves two or more areas. */
            .border.shared {
                border-style: dashed;
                border-color: var(--secondary-text-color);
                box-shadow: none;
            }
            .muted .deviceName {
                color: var(--secondary-text-color);
            }
            .muted helman-tree-item-icon {
                opacity: 0.6;
            }
            .deviceName.has-children, .deviceName.is-device {
                cursor: pointer;
            }
            .childrenToggle {
                cursor: pointer;
                flex-shrink: 0;
                padding: 0 4px;
                position: relative;
                z-index: 2;
                text-shadow: 0px 0px 4px rgba(0,0,0,1);
            }
            .childrenContainer{
                width:100%;
                padding: 6px 6px 6px 6px; /* extra left indent for children */
                margin-top: 0px;
            }
            :host([is-expanded]) .childrenContainer {
                border-top: none; /* seamless merge with parent */
                border-top-left-radius: 0;
                border-top-right-radius: 0;
            }
            .deviceInfo {
                min-width: 0;
                z-index: 2;
            }
            /* A row with centre content splits its width evenly either side of it:
               the name and the reading each take half of what is left, and the
               reading gives up the 40px the row icon takes in front of the name, so
               the centre stays centred however long either side is. */
            .has-centre .deviceName {
                flex: 1 1 0;
                min-width: 0;
            }
            .has-centre helman-tree-item-power-display {
                flex: 1 1 0;
                min-width: 0;
                margin-left: 40px;
            }
            .centre {
                flex: none;
                position: relative;
                z-index: 3;
            }
            /* The row's glow: over the row's own box, not its expanded children, and a
               sibling of .deviceContent, which clips its overflow. */
            .row {
                position: relative;
                flex-basis: 100%;
                min-width: 0;
            }
            .glow-level, .glow {
                position: absolute;
                inset: 0;
                pointer-events: none;
                border-radius: var(--ha-card-border-radius, 12px);
            }
            .glow-level {
                z-index: 3;
            }
            .glow {
                box-sizing: border-box;
                border-style: solid;
            }
        `;
    }

    /** The steady outline, as strong as the row's power, or nothing while the row has no beat or no power. */
    private _renderGlow(power: number) {
        const beat = this.beat;
        if (!beat || power <= ARROW_IDLE_W) {
            return nothing;
        }
        const emits = beat.role === "emit";
        const r = flowRatio(power, beat.maxPower);
        // The history stores each source in its translucent accent; the outline takes it at full strength, as the beams do.
        const dominant = computeDominantSourceColorCached(this.device);
        const color = emits ? canonicalSourceColor(this.device.sourceType) : dominant ? opaqueColor(dominant) : NEUTRAL_LIGHT_COLOR;
        // The distribution row carries the inverter cell: it glows by its outline only.
        const { borderWidth, boxShadow } = flowRowGlow(color, flowGlowSize(r), !this.centreContent);
        return html`
            <div class="glow-level" style="opacity: ${flowRowGlowLevel(r)}">
                <div class="glow"
                    style="border-width: ${borderWidth}; border-color: ${color}; box-shadow: ${boxShadow}"></div>
            </div>
        `;
    }

    /** The name, with the parts the search found highlighted. */
    private _renderName() {
        const name = this.device.displayName || this.device.name;
        const matches = this.device.nameMatches;
        if (!matches) return name;
        return [
            matches.map(([start, end], i) => html`${name.slice(matches[i - 1]?.[1] ?? 0, start)}<mark>${name.slice(start, end)}</mark>`),
            name.slice(matches[matches.length - 1][1]),
        ];
    }

    private _renderChildren(children: TreeItem[], currentPower: number, historyToRender: number[]): TemplateResult {
        const device = this.device;
        return html`
            <div class="border childrenContainer">
                <helman-tree-item-list
                    .hass=${this.hass}
                    .devices=${children}
                    .currentParentPower=${currentPower}
                    .parentPowerHistory=${historyToRender}
                    .historyBuckets=${this.historyBuckets}
                    .historyRevision=${this.historyRevision}
                    .devices_full_width=${device.children_full_width}
                    .sortChildrenByPower=${device.sortChildrenByPower}
                ></helman-tree-item-list>
            </div>
        `;
    }

    render() {
        const device = this.device;
        if (!isItemVisible(device)) {
            return nothing; // Containers filter these out too; this is the last guard.
        }

        const hasVisibleChildren = device.children.some(isItemVisible);
        const isExpanded = !this._childrenCollapsed && hasVisibleChildren;
        if (!this.device.hideChildren) {
            if (isExpanded) {
                this.setAttribute('is-expanded', '');
            } else {
                this.removeAttribute('is-expanded');
            }
        }

        const hasChildren = hasVisibleChildren && !device.hideChildrenIndicator;
        const indicator = hasChildren ? (this._childrenCollapsed ? '►' : '▼') : '';

        const currentPower = this.device.powerValue ?? 0;
        // A device that did not follow the house mode is not dimmed: its warning has to be read.
        const isOff = currentPower === 0 && !device.totalPower && !(this.hass && houseModeWarning(device, this.hass));

        // In the Areas view the row's power is what the device adds there, so the whole of it is told beside it.
        const shownPower = formatPower(currentPower);
        const total = formatPower(device.totalPower ?? 0).display;
        const hasTotal = (device.totalPower ?? 0) > currentPower && total !== shownPower.display;
        const isMuted = hasTotal && shownPower.value === "0" && !hasVisibleChildren;
        // There, a parent that cannot be read still has the power of its devices.
        const hasChildrenPower = device.totalPower !== undefined && device.children.length > 0 && currentPower !== 0;

        // Both buffers go to the history area by reference: `HistoryEngine._advanceTree`
        // mutates them in place (push / shift / index assignment), so a copy would
        // be a new object on every render while carrying the very same buckets —
        // "a pointer is not a data change", and the area would rebuild their paths
        // at the rate Home Assistant replaces `hass`. What tells them the buckets
        // actually moved is `historyRevision`, bumped once per tick by the card and
        // passed straight through. See `frontend/cards/README.md`, "Card rendering
        // discipline".
        const historyToRender = this.device.powerHistory;
        // A parent whose history is all zero is no scale (in Areas, a shared parent over an untracked row
        // Helman still has power for): the row falls back to its own, or its history would not be drawn.
        const maxHistoryPower = this.parentMaxPower
            || (this.parentPowerHistory && Math.max(...this.parentPowerHistory))
            || Math.max(...historyToRender);
        const childrenToRender = device.children;

        // Only the typed top-level nodes carry a domain color of their own.
        // Untyped items (house children, unmeasured, virtual groups) get no glow
        // and keep the accent bars, but leaving --device-tint unset lets them
        // inherit their section's tint — that's how the house breakdown picks up
        // the house color.
        const nodeColor = device.sourceType ? nodeAccentColor(device.sourceType) : undefined;
        // A shiftable consumer is still a house child, so it earns no glow of its
        // own — only the lighter house shade, so deferrable load reads as its own
        // quantity against the section tint it would otherwise inherit. This is the
        // single place that decision is made, for every card that draws these boxes.
        //
        // Carried at a heavier alpha than nodeAccentColor's '60', deliberately: the
        // .deviceContent mix below premultiplies alpha, so at '60' only ~13% of the
        // tint reaches the surface and the box lands within a few levels of
        // luminance of a plain house child — the whole point of the lighter shade,
        // erased. '90' puts it clearly above the section tint without shouting;
        // these boxes also fill the inspector's house-breakdown panel, which brings
        // a house wash and a border of its own, and a stack of them there reads as
        // highlighted rather than merely lighter if the tint goes much past this.
        const tintColor = nodeColor ?? (device.deferrable ? withAlpha(DEFERRABLE_HOUSE_COLOR, '90') : undefined);
        const historyBarColor = tintColor ?? 'rgba(var(--rgb-accent-color), 0.13)';
        const deviceContent = html`
                <div class="border deviceContent ${isOff ? 'is-off' : ''} ${this.centreContent ? 'has-centre' : ''} ${device.isShared ? 'shared' : ''} ${isMuted ? 'muted' : ''}" style=${styleMap({
                    ...(tintColor ? {'--device-tint': tintColor} : {}),
                })}>
                    <helman-power-history-area
                        .historyToRender=${historyToRender}
                        .maxHistoryPower=${maxHistoryPower}
                        .historyBarColor=${historyBarColor}
                        .historyRevision=${this.historyRevision}
                        .sourceHistory=${device.isSource ? undefined : device.sourcePowerHistory}>
                    </helman-power-history-area>
                    <div class="deviceInfo" style="display: flex; flex-direction: column;flex-basis: 100%;">
                        <div style="display: flex; flex-direction: row;flex-basis: 100%;align-items: center; ">
                            <helman-tree-item-icon 
                                .hass=${this.hass} 
                                .device=${this.device}
                                .openNodeDetailOnClick=${this.openNodeDetailOnIcon}
                                @toggle-children=${this._toggleChildren}
                                @show-more-info=${(e: CustomEvent) => this._showMoreInfo(e.detail.entityId)}
                            ></helman-tree-item-icon>
                            ${indicator ? html`<span class="childrenToggle" @click=${this._onChevronClick}>${indicator}</span>` : nothing}
                            <div class="deviceName ${hasChildren ? 'has-children' : ''} ${opensDetail(device) ? 'is-device' : ''}" @click=${this._onNameClick}>${this._renderName()}${device.note ? html`<div class="deviceNote">${device.note}</div>` : nothing}</div>
                            ${this.centreContent ? html`<div class="centre">${this.centreContent}</div>` : nothing}
                            <helman-tree-item-power-display
                                .powerValue=${this.device.powerValue ?? 0}
                                .powerSensorId=${this.device.powerSensorId ?? undefined}
                                .compact=${this.device.compact ?? false}
                                .valueKind=${this.device.valueKind ?? "power"}
                                .estimated=${this.device.isEstimated ?? false}
                                .total=${hasTotal ? getLocalizeFunction(this.hass)("house_section.areas_total", { power: (device.isEstimated ? "≈" : "") + total }) : undefined}
                                .muted=${isMuted}
                                .unavailable=${(this.device.valueKind ?? "power") === "power"
                                    && !!this.device.powerSensorId
                                    && !hasChildrenPower
                                    && !Number.isFinite(parseFloat(this.hass?.states[this.device.powerSensorId ?? ""]?.state ?? ""))}
                                .currentParentPower=${this.currentParentPower}
                                @show-more-info=${(e: CustomEvent) => this._showMoreInfo(e.detail.entityId)}
                            ></helman-tree-item-power-display>
                        </div>
                        <helman-tree-item-info
                            .device=${this.device} 
                            .hass=${this.hass}
                            @show-more-info=${(e: CustomEvent) => this._showMoreInfo(e.detail.entityId)}
                        ></helman-tree-item-info>

                    </div>
                </div>
                
        `
        return html`
            <div class="device">
                <div class="row">
                    ${deviceContent}
                    ${this._renderGlow(currentPower)}
                </div>
                ${isExpanded && !this.device.hideChildren ? this._renderChildren(childrenToRender, currentPower, historyToRender) : nothing}
            </div>
        `;
    }
}
