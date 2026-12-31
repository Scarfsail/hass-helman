import { LitElement, html } from "lit-element";
import { customElement, property } from "lit/decorators.js";
import { nothing } from "lit-html";
import type { HomeAssistant } from "../../types/ha";
import { EnergyCardHost } from "../shared/energy-card-host";
import { getSharedHelmanStore } from "../shared/data/store";
import type { TreeItem } from "../shared/data/tree-item";
import { hydrateDeviceTree } from "../shared/data/tree-item-hydrator";
import { HistoryEngine } from "../shared/data/history-engine";
import { deviceEntityIds, findDeviceForEntity } from "../shared/data/device-entities";
import { getLocalizeFunction } from "../localize/localize";
import { resolveTarget, type EnergyNodeType } from "../helman-device/device-card-fields";
import { buildElectricityTree, type ElectricityTree } from "./electricity-tree";
import "../node-detail/node-detail-dialog";
import "../shared/schedule/dialogs/scheduling-day-editor-host";

/** Every item of the current config's device tree, parents before their children. */
async function readItems(hass: HomeAssistant): Promise<TreeItem[]> {
    const payload = await getSharedHelmanStore(hass).getDeviceTree();
    return HistoryEngine.walkTree(hydrateDeviceTree(payload, (key) => key));
}

/**
 * The public way for another dashboard card to open a Helman device's detail
 * by entity id, or an energy node's by `node`. Rendered into the consumer's
 * tree, it opens the detail of the device `entityId` belongs to; when the detail
 * closes it fires a non-bubbling `closed` and the consumer removes it. An entity
 * that no longer maps to a device, or a failed load, gets HA's more-info instead,
 * then `closed`; a node the config does not have gets `closed` alone.
 */
@customElement("helman-entity-detail")
export class HelmanEntityDetail extends LitElement {
    // 1. Static lookup
    /** Every entity id that opens a device detail; a one-shot read of the current config. */
    public static async entityIds(hass: HomeAssistant): Promise<ReadonlySet<string>> {
        return new Set((await readItems(hass)).flatMap(deviceEntityIds));
    }

    /**
     * For each area, one entity per device that serves it, in tree order: its
     * switch, else its cover, else the first of its other entities. A one-shot
     * read like `entityIds`.
     */
    public static async entityIdsByArea(hass: HomeAssistant): Promise<ReadonlyMap<string, readonly string[]>> {
        const byArea = new Map<string, string[]>();
        for (const item of await readItems(hass)) {
            for (const areaId of item.areaIds) {
                byArea.set(areaId, [...byArea.get(areaId) ?? [], deviceEntityIds(item)[0]]);
            }
        }
        return byArea;
    }

    /**
     * The way from the supply to every device: the distribution boxes, and the
     * device tree with its entities, named in the user's language. A one-shot
     * read like `entityIds`.
     */
    public static async electricityTree(hass: HomeAssistant): Promise<ElectricityTree> {
        const payload = await getSharedHelmanStore(hass).getDeviceTree();
        const localize = getLocalizeFunction(hass);
        return buildElectricityTree(hydrateDeviceTree(payload, localize), payload.uiConfig.distribution_boxes, hass, localize);
    }

    // 3. Public & private properties & Host controller
    @property({ attribute: false }) public entityId?: string;
    /** The energy node to open, used instead of `entityId`. */
    @property() public node?: EnergyNodeType;

    private readonly _host = new EnergyCardHost(this, {
        whichNodesToWalk: (tree) => tree,
    });
    /** The entity or node whose detail was opened, so a closed detail does not reopen. */
    private _openedFor?: string;
    /** Whether the detail this element opened is still up, so a refresh that drops it still fires `closed`. */
    private _detailOpen = false;
    /** The device tree the last update saw: only a refresh assigns a new one. */
    private _seenTree?: readonly unknown[];

    // 7. HA-specific setters
    public set hass(hass: HomeAssistant) {
        this._host.setHass(hass);
    }

    // 9. Lifecycle methods
    willUpdate(changedProperties: Map<string, any>): void {
        super.willUpdate(changedProperties);
        // A refresh that drops the open device closes the detail. The detail
        // briefly has no request while it hops to a schedule lane's device too,
        // but that keeps the tree, so it is not a close.
        const treeChanged = this._host.deviceTree !== this._seenTree;
        this._seenTree = this._host.deviceTree;
        if (this._detailOpen && !this._host.dialogRequest && treeChanged) {
            this._detailOpen = false;
            this.dispatchEvent(new CustomEvent("closed"));
        }
        const settled = this._host.loaded || this._host.loadFailed;
        const requested = this.node ?? this.entityId;
        if (!settled || !requested || requested === this._openedFor) return;
        this._openedFor = requested;
        const { deviceTree, energyNodes } = this._host;
        // The host opens any node it is asked for, so whether the config has it is checked here.
        const target = this.node ? resolveTarget({ node: this.node }, deviceTree, energyNodes) && this.node
            : findDeviceForEntity(deviceTree, requested);
        if (target) {
            this._host.openNode(target);
            this._detailOpen = true;
            return;
        }
        if (!this.node) {
            this.dispatchEvent(new CustomEvent("hass-more-info", {
                bubbles: true,
                composed: true,
                detail: { entityId: requested },
            }));
        }
        this.dispatchEvent(new CustomEvent("closed"));
    }

    // 10. Render method
    render() {
        const hass = this._host.hass;
        if (!hass) return nothing;
        const dialogParams = this._host.dialogParams;
        return html`
            <scheduling-day-editor-host
                .hass=${hass}
                .timeZone=${hass.config?.time_zone || "UTC"}
            ></scheduling-day-editor-host>
            ${dialogParams ? html`
                <node-detail-dialog
                    .hass=${hass}
                    .localize=${this._host.localize!}
                    .open=${true}
                    .params=${dialogParams}
                    @closed=${this._onClosed}
                ></node-detail-dialog>
            ` : nothing}
        `;
    }

    /** The detail's own `closed` bubbles and is composed; the consumer hears only this one. */
    private _onClosed = (event: Event): void => {
        event.stopPropagation();
        this._detailOpen = false;
        this._host.closeDialog();
        this.dispatchEvent(new CustomEvent("closed"));
    };
}
