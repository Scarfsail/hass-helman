import { LitElement, TemplateResult, css, html } from "lit-element";
import { customElement, property } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import type { HomeAssistant } from "../../types/ha";
import { TreeItem, isItemVisible } from "../shared/data/tree-item";

/**
 * The rows in the order they are drawn, ranked by history total then by name,
 * the references after the devices the group counts.
 *
 * Each history is summed once and the comparator reads the sum, rather than
 * re-reducing both operands at every comparison — the same ordering for
 * O(devices x history) instead of O(devices x log(devices) x history).
 */
function sortedIdsByHistoryAndName(devices: TreeItem[]): string[] {
    const totals = new Map<string, number>();
    for (const device of devices) {
        let total = 0;
        for (const value of device.powerHistory) total += value;
        totals.set(device.id, total);
    }
    return [...devices]
        .sort((a, b) => Number(!!a.isReference) - Number(!!b.isReference) || (totals.get(b.id)! - totals.get(a.id)!) || a.name.localeCompare(b.name))
        .map(device => device.id);
}
import "./tree-item-row";
import type { RowBeat } from "./tree-item-row";

@customElement("helman-tree-item-list")
export class HelmanTreeItemList extends LitElement {
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public devices!: TreeItem[];
    
    // Sorting cache: the sorted ORDER (ids), not the array itself.
    private _sortedIds?: string[];
    private _sortKey?: string;
    /** `Math.max` over `parentPowerHistory`, scanned once for all the rows below. */
    private _parentMaxPower?: number;
    @property({ type: Number }) public currentParentPower?: number;
    @property({ attribute: false }) public parentPowerHistory?: number[];
    @property({ type: Number }) public historyBuckets!: number;
    /** Bumped by the card once per history tick; see `helman-card._historyRevision`. */
    @property({ type: Number }) public historyRevision?: number;
    @property({ type: Boolean }) public devices_full_width?: boolean;
    @property({ type: Boolean }) public sortChildrenByPower?: boolean;
    @property({ type: Number }) public show_only_top_children?: number;
    @property({ type: Boolean }) public openNodeDetailOnIcon = false;
    /** Handed to every row as its centre content; the rows' own children never inherit it. */
    @property({ attribute: false }) public centreContent?: TemplateResult;
    /** Handed to every row: its part in the card's rhythm; the rows' own children never inherit it. */
    @property({ attribute: false }) public beat?: RowBeat;

    willUpdate(changedProperties: Map<string, unknown>): void {
        super.willUpdate(changedProperties);

        // The scale every row below shares. The buffer is mutated in place, so its
        // identity says which array to scan and `historyRevision` says the numbers
        // in it moved. A feeder that carries no revision at all gets no cache: it
        // may still be mutating in place, and a frozen scale is silent.
        if (this.historyRevision === undefined
            || changedProperties.has('parentPowerHistory') || changedProperties.has('historyRevision')) {
            this._parentMaxPower = this.parentPowerHistory ? Math.max(...this.parentPowerHistory) : undefined;
        }

        // Only recalculate sort order if sortChildrenByPower is enabled
        if (this.sortChildrenByPower && this.devices) {
            // The order is a function of the histories, so the key names the roster
            // and the revision that moved them — never the current power, which
            // churns without reordering anything and stands still while a rolling
            // bucket reverses the totals.
            // No revision, no cache -- for the same reason the maximum above has none.
            const key = this.historyRevision === undefined
                ? undefined
                : `${this.historyRevision}|${this.devices.map(d => `${d.id}:${d.name}`).join(',')}`;
            if (key === undefined || key !== this._sortKey || changedProperties.has('devices')) {
                this._sortedIds = sortedIdsByHistoryAndName(this.devices);
                this._sortKey = key;
            }
        } else {
            // Clear cache if sorting is disabled
            this._sortedIds = undefined;
            this._sortKey = undefined;
        }
    }

    static get styles() {
        return css`
            .container {
                flex-basis: 100%;
                gap: 5px; /* Optional: adds some space between children */
                display: flex;
                align-items: stretch
            }
            .container.full-width {
                display: flex;
                flex-wrap: wrap;
                flex-direction:column;
                gap: 5px;
            }
            .container.full-width > helman-tree-item {
                flex-grow: 1;
                flex-basis: 0;
                min-width: 150px; /* Optional: prevent children from becoming too small */
            }
        `;
    }

    render(): TemplateResult {
        let devicesToRender: TreeItem[];
        
        // Use cached sort order if available, but create FRESH array reference
        if (this.sortChildrenByPower && this._sortedIds) {
            // Create map for O(1) lookup
            const deviceMap = new Map(this.devices.map(d => [d.id, d]));
            // Return NEW array using cached order - Lit will detect the change
            devicesToRender = this._sortedIds.map(id => deviceMap.get(id)!).filter(d => d);
        } else {
            devicesToRender = this.devices;
        }
        
        // Drop the items that would render nothing before taking the top N, so the
        // cut spends its slots on rows the user actually sees. Sorting ranks by
        // history sum while visibility asks about the current value, so an item can
        // win a slot and then paint nothing — that is the gap this closes.
        devicesToRender = devicesToRender.filter(isItemVisible);
        if (this.show_only_top_children && this.show_only_top_children > 0) {
            devicesToRender = devicesToRender.slice(0, this.show_only_top_children);
        }
        return html`
            <div class="container ${this.devices_full_width ? 'full-width' : ''}">
                ${repeat(devicesToRender, (device) => device.id, (device) => html`
                    <helman-tree-item
                        .hass=${this.hass}
                        .device=${device}
                        .currentParentPower=${device.shareOf?.power ?? this.currentParentPower}
                        .parentMaxPower=${device.shareOf?.maxPower ?? this._parentMaxPower}
                        .historyBuckets=${this.historyBuckets}
                        .historyRevision=${this.historyRevision}
                        .openNodeDetailOnIcon=${this.openNodeDetailOnIcon}
                        .centreContent=${this.centreContent}
                        .beat=${this.beat}
                    ></helman-tree-item>
                `)}
            </div>
        `;
    }
}
