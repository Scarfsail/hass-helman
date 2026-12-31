import { LitElement, css, html } from "lit-element";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { helmanColorVars } from "../color-vars";
import type { EnergyNodeType } from "../helman-device/device-card-fields";
import { mainSourceColor } from "../helman-simple/flow-colors";
import { haloStyles, renderHalo } from "../helman-simple/node-halo";
import "../helman-simple/simple-card-house";
import { getLocalizeFunction } from "../localize/localize";
import "../node-detail/flow-gauge";
import { houseSources } from "../node-detail/live-flows";
import { detailFlows } from "../node-detail/node-detail-params-builder";
import { readEnergyReadings, resolveEnergyNodes, type EnergyNodes, type EnergyReadings } from "../node-detail/node-detail-readings";
import type { NodeDetailRequestDetail } from "../node-detail/node-detail-types";
import { DataChangedController } from "../shared/data/data-changed";
import { getSharedHelmanStore } from "../shared/data/store";
import { hydrateDeviceTree } from "../shared/data/tree-item-hydrator";
import { flowBeatStyles, flowRatio, syncFlowRates } from "../shared/flow-style";
import { hassContextChanged, watchedEntityChanged } from "../shared/hass-change";
import { memoOne } from "../shared/memo-one";

/**
 * The house's live status for another dashboard card: its icon, or the pills
 * of its sources, as the house detail shows them. A tap fires a bubbling,
 * composed `helman-open-node` naming the node; the element opens nothing
 * itself. Until the device tree has loaded it is invisible at its own height.
 */
@customElement("helman-house-status")
export class HelmanHouseStatus extends LitElement {
    // 2. Static styles
    static styles = [helmanColorVars, flowBeatStyles, haloStyles, css`
        :host { display: block; }
        .loading { visibility: hidden; }
        button { display: block; position: relative; isolation: isolate; padding: 0; border: 0; border-radius: 6px;
            color: inherit; background: none; cursor: pointer; }
        button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
        /* Centred on the compact house's 40 px illustration. */
        .halo-level { top: 0; width: 40px; height: 40px; }
    `];

    // 3. Public & private properties
    @property() public variant: "house" | "sources" = "house";

    /** The `hass` last drawn from: a newer one replaces it only when it changes what is shown. */
    @state() private _hass?: HomeAssistant;
    @state() private _nodes?: EnergyNodes;
    private _latestHass?: HomeAssistant;
    private _watchedEntityIds: readonly string[] = [];
    private _loadGeneration = 0;
    // What render draws, derived in willUpdate.
    private _readings: EnergyReadings | null = null;
    private _sources: ReturnType<typeof houseSources> = [];

    private readonly _localizeIn = memoOne((language: string | undefined) => getLocalizeFunction({ language }));

    constructor() {
        super();
        new DataChangedController(this, () => this._latestHass, { kinds: ["config"] }, () => void this._load(true));
    }

    // 7. HA-specific setters
    public set hass(hass: HomeAssistant) {
        const previous = this._latestHass;
        this._latestHass = hass;
        // Whatever was loaded through another connection is stale.
        if (previous?.connection !== hass.connection && this.isConnected) void this._load();
        if (hassContextChanged(previous, hass) || watchedEntityChanged(previous, hass, this._watchedEntityIds)) this._hass = hass;
    }

    // 9. Lifecycle methods
    connectedCallback(): void {
        super.connectedCallback();
        if (this._latestHass) void this._load();
    }

    disconnectedCallback(): void {
        super.disconnectedCallback();
        this._loadGeneration += 1;
    }

    willUpdate(): void {
        this._readings = this._hass && this._nodes ? readEnergyReadings(this._hass, this._nodes) : null;
        this._sources = this._readings ? houseSources(detailFlows(this._readings), this._readings.housePower) : [];
    }

    protected updated(): void {
        syncFlowRates(this.renderRoot);
    }

    // 10. Render method
    render() {
        const localize = this._localizeIn(this._hass?.locale?.language ?? this._hass?.language);
        return html`<div class=${this._readings ? "" : "loading"}>${this.variant === "sources" ? html`
            <helman-flow-gauge of="house" .compact=${true} .localize=${localize} .items=${this._sources}
                @helman-node-detail-request=${this._onPill}></helman-flow-gauge>`
            : this._renderHouse(localize("node_detail.title.house"))}</div>`;
    }

    private _renderHouse(name: string) {
        const { housePower, flowScaleW } = this._readings ?? { housePower: 0, flowScaleW: 0 };
        const color = mainSourceColor(this._sources);
        return html`
            <button type="button" aria-label=${name} @click=${() => this._openNode("house")}>
                ${renderHalo(color ? { r: flowRatio(housePower, flowScaleW), color } : null)}
                <simple-card-house .compact=${true} .power=${housePower} .sourceColor=${color}></simple-card-house>
            </button>`;
    }

    // 12. Private helper methods
    /** The device tree's energy nodes; a failed reload keeps the ones it has. */
    private async _load(fresh = false): Promise<void> {
        const generation = ++this._loadGeneration;
        try {
            const payload = await getSharedHelmanStore(this._latestHass!).getDeviceTree({ fresh });
            if (generation !== this._loadGeneration) return;
            const nodes = resolveEnergyNodes(hydrateDeviceTree(payload, (key) => key));
            // The grid's share is what the house's other sources leave, so its meter changes nothing here.
            this._watchedEntityIds = [nodes.solarNode?.powerSensorId, nodes.batteryProducerNode?.power?.entityId, nodes.houseNode?.powerSensorId]
                .filter((id): id is string => !!id);
            this._nodes = nodes;
            this._hass = this._latestHass;
        } catch (error) {
            console.error("Helman: failed to load the device tree", error);
        }
    }

    /** The gauge's own request stays inside: a consumer hears only `helman-open-node`. */
    private _onPill = (event: CustomEvent<NodeDetailRequestDetail>): void => {
        event.stopPropagation();
        this._openNode(event.detail.target as EnergyNodeType);
    };

    private _openNode(node: EnergyNodeType): void {
        this.dispatchEvent(new CustomEvent("helman-open-node", { detail: { node }, bubbles: true, composed: true }));
    }
}
