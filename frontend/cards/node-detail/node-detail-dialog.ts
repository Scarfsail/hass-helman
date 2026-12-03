import { DialogHistoryController } from "../shared/dialog-history-controller";
import { LitElement, css, html } from "lit-element";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { nothing, TemplateResult } from "lit-html";
import type { HomeAssistant } from "../../types/ha";
import type { LocalizeFunction } from "../localize/localize";
import {
    HEADLINE_ENTITY_EVENT,
    LANE_HISTORY_EVENT,
    NO_LANE_HISTORY,
    NODE_DETAIL_REQUEST_EVENT,
    type LaneHistory,
    type NodeDetailParams,
    type NodeDetailSectionRequest,
    type NodeDetailTarget,
} from "./node-detail-types";
import { INVERTER_CONTROLLABLE_ID } from "../shared/schedule/schedule-types";
import { getSharedScheduleOwner } from "../shared/schedule/schedule-owner";
import type { SchedulePayload } from "../helman-api";
import { formatScheduleTime } from "../shared/schedule/model/schedule-time";
import { laneActionLabel, laneNowAndNext, laneRuns, nextLaneStart } from "./node-detail-schedule";
import { houseControlLanes } from "./node-control-rollup";
import { boldTemplate } from "./detail-section";
import "./detail-section";
import "./node-detail-battery-content";
import "./node-detail-solar-content";
import "./node-detail-grid-content";
import "./node-detail-house-content";
import "./node-detail-inverter-content";
import "./node-detail-ev-charger-content";
import "./node-detail-device-content";
import "./node-control";
import "./node-control-rollup";
import "./node-breadcrumb";
import type { HelmanDeviceEditDialog } from "../shared/devices/helman-device-edit-dialog";
import "../shared/devices/helman-device-edit-dialog";
import { deviceControllableIds, evChargerId } from "./node-detail-utils";
import { SHOW_HISTORY_EVENT } from "./node-detail-history";
import { openMoreInfo } from "./node-detail-readings";

/**
 * A node's detail in Home Assistant's dialog. A node with controls has a
 * collapsible Schedule section; requests can open that section immediately.
 * Jumping to another node steps through history with browser Back. The
 * header's button opens Home Assistant's more-info for the entity the
 * detail's headline reads.
 */
@customElement("node-detail-dialog")
export class NodeDetailDialog extends LitElement {
    static styles = css`
        /* The sections run edge to edge, so the detail pads its overview only. */
        ha-dialog { --dialog-content-padding: 0; }
        .header-title { display: inline-flex; align-items: center; }
        .settings-button {
            margin-inline-end: auto;
        }
        .more-info {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            box-sizing: border-box;
            width: 40px;
            height: 40px;
            margin-inline-end: 4px;
            padding: 0;
            border: 1px solid var(--divider-color);
            border-radius: 50%;
            background: none;
            color: var(--primary-text-color);
            cursor: pointer;
            --mdc-icon-size: 20px;
        }
        .more-info:hover {
            background: var(--secondary-background-color);
        }
        .more-info:focus-visible {
            outline: 2px solid var(--primary-color);
            outline-offset: 2px;
        }
    `;

    private readonly _history = new DialogHistoryController(this, "__helmanNodeDetailDialogId", {
        onBack: () => {
            if (!this._settingsOpen) return false;
            this.shadowRoot?.querySelector<HelmanDeviceEditDialog>("helman-device-edit-dialog")?.requestClose();
            return true;
        },
        onReturn: (i) => {
            this._trail.length = i + 1;
            this._returningFromKey = this.params ? this._targetKey() : null;
            this.dispatchEvent(new CustomEvent(NODE_DETAIL_REQUEST_EVENT, {
                detail: { target: this._trail[i] },
                bubbles: true,
                composed: true,
            }));
        },
        close: () => this._closeDialogElement(),
    });

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    @property({ attribute: false }) public params!: NodeDetailParams;
    @property({ type: Boolean }) public open = false;

    public releaseHistory(): Promise<void> {
        this._trail = [];
        this._returningFromKey = null;
        return this._history.release();
    }

    private _trail: NodeDetailTarget[] = [];
    private _returningFromKey: string | null = null;

    @state() private _settingsOpen = false;
    @state() private _scheduleExpanded = false;
    @state() private _schedule: SchedulePayload | null = null;
    /** What the node's lane did today, as its detail reports it for the Schedule strip. */
    @state() private _laneHistory: LaneHistory = NO_LANE_HISTORY;
    /** The entity the detail's headline reads, as it reports it; `null` while it names none. */
    @state() private _headlineEntityId: string | null = null;
    private _scheduleUnsubscribe?: () => void;
    private _sectionTarget: string | null = null;
    private _sectionRequest: NodeDetailSectionRequest | null = null;
    /** HA's history page a Show more link asked for, opened once the dialog has closed. */
    private _historyHref: string | null = null;

    connectedCallback(): void {
        super.connectedCallback();
        if (this.hass) this._watchSchedule();
    }

    /** The detail's lane history and Show more links bubble within this shadow root, not out of it. */
    protected firstUpdated(changed: Map<string, unknown>): void {
        super.firstUpdated(changed);
        this.renderRoot.addEventListener(LANE_HISTORY_EVENT, this._onLaneHistory as EventListener);
        this.renderRoot.addEventListener(SHOW_HISTORY_EVENT, this._onShowHistory as EventListener);
        this.renderRoot.addEventListener(HEADLINE_ENTITY_EVENT, this._onHeadlineEntity as EventListener);
    }

    disconnectedCallback(): void { super.disconnectedCallback(); this._scheduleUnsubscribe?.(); this._scheduleUnsubscribe = undefined; }

    private _watchSchedule(): void {
        if (this._scheduleUnsubscribe || !this.hass) return;
        this._scheduleUnsubscribe = getSharedScheduleOwner(this.hass).subscribe((snapshot) => { this._schedule = snapshot.schedule; });
    }

    // Lifecycle methods
    willUpdate(changedProperties: Map<string, unknown>): void {
        super.willUpdate(changedProperties);
        if (changedProperties.has("hass")) this._watchSchedule();
        if (!changedProperties.has("open") && !changedProperties.has("params")) return;
        const target = this.open && this.params ? this._targetKey() : null;
        const request = target !== null ? this.params.sectionRequest ?? null : null;
        if (target !== this._sectionTarget || request !== this._sectionRequest) {
            if (target !== this._sectionTarget) {
                this._settingsOpen = false;
                this._laneHistory = NO_LANE_HISTORY;
                this._headlineEntityId = null;
            }
            this._sectionTarget = target;
            this._sectionRequest = request;
            this._scheduleExpanded = request?.section === "schedule";
            void this.updateComplete.then(() => {
                const section = this.shadowRoot?.querySelector<HTMLElement>("helman-detail-section[data-schedule]");
                if (section && request?.section === "schedule") { section.scrollIntoView({ block: "nearest" }); section.shadowRoot?.querySelector<HTMLElement>("button")?.focus(); }
            });
        }
    }

    updated(changedProperties: Map<string, unknown>): void {
        super.updated(changedProperties);
        if (!this.open || !this.params) {
            return;
        }

        const target = this._target();
        const key = this._targetKey(target);

        if (!this._history.active) {
            if (changedProperties.has("open") || changedProperties.has("params")) {
                this._history.push();
                this._trail = [target];
                this._returningFromKey = null;
            }
            return;
        }

        const lastTarget = this._trail[this._trail.length - 1];
        const lastKey = lastTarget !== undefined ? this._targetKey(lastTarget) : null;

        if (this._returningFromKey !== null) {
            if (key === lastKey) {
                this._returningFromKey = null;
                return;
            }
            if (key === this._returningFromKey) {
                return;
            }
            this._returningFromKey = null;
        }

        if (key !== lastKey) {
            this._history.advance();
            this._trail.push(target);
        }
    }

    // Render method
    render() {
        if (!this.open || !this.params) return nothing;

        const title = this._title();
        return html`
            <ha-dialog
                .open=${this.open}
                @closed=${this._onClosed}
                .heading=${title}
                .ariaLabelledBy=${"node-detail-dialog-title"}
            >
                <span id="node-detail-dialog-title" slot="headerTitle" class="header-title">
                    ${title}
                </span>
                ${this._headlineEntityId ? html`
                    <button type="button" class="more-info" slot="headerActionItems" data-more-info
                        aria-label=${this.localize("node_detail.open_in_ha")} title=${this.localize("node_detail.open_in_ha")}
                        @click=${() => openMoreInfo(this, this._headlineEntityId!)}><ha-icon icon="mdi:open-in-new"></ha-icon></button>
                ` : nothing}
                ${this.params.nodeType === "device" ? html`
                    <helman-node-breadcrumb .hass=${this.hass} .localize=${this.localize} .ancestors=${this.params.ancestors}></helman-node-breadcrumb>
                ` : nothing}
                ${this._renderBody()}
                <ha-dialog-footer slot="footer">
                    ${this.params.nodeType === "device" && this.params.item.deviceKey && this.hass.user?.is_admin === true ? html`
                        <ha-button class="settings-button" slot="secondaryAction" appearance="plain" variant="neutral" data-settings @click=${() => { this._settingsOpen = true; }}>
                            <ha-icon slot="start" icon="mdi:cog"></ha-icon>
                            ${this.localize("node_detail.device.edit.button")}
                        </ha-button>
                    ` : nothing}
                    <ha-button slot="primaryAction" appearance="filled" variant="neutral" data-dialog="close">
                        ${this.localize("node_detail.close")}
                    </ha-button>
                </ha-dialog-footer>
            </ha-dialog>
            ${this._renderSettings()}
        `;
    }

    // Private helper methods
    private _title(): string {
        if (this.params.nodeType === "device") {
            return this.params.item.displayName || this.params.item.name;
        }
        return this.localize(`node_detail.title.${this.params.nodeType}`);
    }

    private _target(): NodeDetailTarget {
        return this.params.nodeType === "device" ? this.params.item : this.params.nodeType;
    }

    /** The params are rebuilt on every card render: the node is its type, and a device its item. */
    private _targetKey(target: NodeDetailTarget = this._target()): string {
        return typeof target === "string" ? target : `device:${target.id}`;
    }

    /**
     * The lanes a node's Schedule section drives, once each in tree order: the
     * battery is driven through the inverter's, a device through its own and
     * those its meter stands for, as a meter shared by several controllables.
     */
    private _controllableIds(): readonly string[] {
        if (this.params.nodeType === "inverter" || this.params.nodeType === "battery") return [INVERTER_CONTROLLABLE_ID];
        return this.params.nodeType === "device" ? deviceControllableIds(this.params.item) : [];
    }

    /** The node's detail, with the Schedule section slotted in after its Overview. */
    private _renderBody(): TemplateResult {
        const schedule = this._renderSchedule();
        return this._renderContent(schedule === null ? nothing : html`
            <helman-detail-section slot="schedule" data-schedule icon="mdi:calendar-month-outline" .title=${this.localize("node_detail.control.tab.schedule")}
                .expanded=${this._scheduleExpanded} @expanded-changed=${(event: CustomEvent<boolean>) => { this._scheduleExpanded = event.detail; }}>
                <span slot="summary">${this._scheduleSummary()}</span>
                ${schedule}
            </helman-detail-section>
        `);
    }

    /**
     * The Schedule header's summary, its values in bold: what the node's lanes
     * do now, and yours when you set it, then their next change, from the same
     * reading as the section's list.
     */
    private _scheduleSummary(): TemplateResult | string {
        const schedule = this._schedule;
        if (!schedule) return this.localize("node_detail.shared.schedule.none");
        const now = Date.now();
        const zone = this.hass.config.time_zone;
        const locale = this.hass.locale?.language ?? this.hass.language ?? "en";
        if (this.params.nodeType === "house") {
            const lanes = houseControlLanes(this.params.houseNode, true).filter((lane) => lane.controllableId !== INVERTER_CONTROLLABLE_ID);
            const changes = lanes.map((lane) => ({ lane, run: nextLaneStart(laneRuns(schedule, lane.controllableId, now), now, zone) }))
                .filter((entry) => entry.run !== null)
                .sort((a, b) => a.run!.startMs - b.run!.startMs);
            const first = changes[0];
            return first?.run ? boldTemplate(this.localize("node_detail.shared.schedule.house_next"), {
                device: typeof first.lane.target === "string" ? first.lane.target : first.lane.target.displayName || first.lane.target.name,
                time: formatScheduleTime(first.run.startMs, locale, zone),
            }) : this.localize("node_detail.shared.schedule.none");
        }
        const lanes = this._controllableIds().map((id) => laneNowAndNext(schedule, id, now, zone));
        const kind = this.params.nodeType === "device" ? this.params.item.applianceKind : null;
        const current = lanes.find((lane) => lane.now !== null)?.now;
        const next = lanes.map((lane) => lane.next).filter((run) => run !== null).sort((a, b) => a!.startMs - b!.startMs)[0];
        const parts = [
            ...(current ? [boldTemplate(this.localize(`node_detail.shared.schedule.${current.action.setBy === "user" ? "now_you" : "now"}`), {
                action: laneActionLabel(current.action, this.localize, kind),
            })] : []),
            ...(next ? [boldTemplate(this.localize("node_detail.shared.schedule.next"), {
                action: laneActionLabel(next.action, this.localize, kind), time: formatScheduleTime(next.startMs, locale, zone),
            })] : []),
        ];
        return parts.length === 0 ? this.localize("node_detail.shared.schedule.none")
            : html`${parts.map((part, index) => html`${index > 0 ? " · " : ""}${part}`)}`;
    }

    /**
     * The Schedule section's content; `null` for a node without one. The house
     * rolls up its lanes, and other schedulable nodes drive their own lanes.
     */
    private _renderSchedule(): TemplateResult | null {
        switch (this.params.nodeType) {
            case "house":
                return html`
                    <helman-house-control
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .houseNode=${this.params.houseNode}
                    ></helman-house-control>
                `;
            case "grid":
            case "solar":
                return null;
        }
        const controllableIds = this._controllableIds();
        if (controllableIds.length === 0) return null;
        return html`
            ${repeat(controllableIds, (controllableId) => controllableId, (controllableId) => html`
                <helman-node-control
                    .hass=${this.hass}
                    .localize=${this.localize}
                    .controllableId=${controllableId}
                    .titled=${controllableIds.length > 1}
                    .battery=${this.params.nodeType === "battery"}
                    .history=${this._laneHistory}
                ></helman-node-control>
            `)}
        `;
    }

    private _onHeadlineEntity = (event: CustomEvent<string | null>): void => {
        event.stopPropagation();
        this._headlineEntityId = event.detail;
    };

    private _onLaneHistory = (event: CustomEvent<LaneHistory>): void => {
        event.stopPropagation();
        this._laneHistory = event.detail;
    };

    /** A Show more link: close the detail, then open HA's history page. */
    private _onShowHistory = (event: CustomEvent<{ href: string }>): void => {
        event.stopPropagation();
        this._historyHref = event.detail.href;
        this._closeDialogElement();
    };

    private _renderSettings() {
        if (!this._settingsOpen || this.params.nodeType !== "device" || !this.params.item.deviceKey) return nothing;
        return html`
            <helman-device-edit-dialog
                .hass=${this.hass}
                .localize=${this.localize}
                .open=${true}
                .deviceKey=${this.params.item.deviceKey}
                @closed=${() => { this._settingsOpen = false; }}
            ></helman-device-edit-dialog>
        `;
    }

    private _renderContent(schedule: TemplateResult | typeof nothing): TemplateResult {
        switch (this.params.nodeType) {
            case "battery":
                return html`
                    <node-detail-battery-content
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .params=${this.params}
                    >${schedule}</node-detail-battery-content>
                `;
            case "solar":
                return html`
                    <node-detail-solar-content
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .params=${this.params}
                    >${schedule}</node-detail-solar-content>
                `;
            case "grid":
                return html`
                    <node-detail-grid-content
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .params=${this.params}
                    >${schedule}</node-detail-grid-content>
                `;
            case "house":
                return html`
                    <node-detail-house-content
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .params=${this.params}
                    >${schedule}</node-detail-house-content>
                `;
            case "inverter":
                return html`
                    <node-detail-inverter-content
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .params=${this.params}
                    >${schedule}</node-detail-inverter-content>
                `;
            case "device": {
                const chargerId = evChargerId(this.params.item);
                if (chargerId !== null) {
                    return html`
                        <node-detail-ev-charger-content
                            .hass=${this.hass}
                            .localize=${this.localize}
                            .deviceId=${chargerId}
                            .params=${this.params}
                        >${schedule}</node-detail-ev-charger-content>
                    `;
                }
                return html`
                    <node-detail-device-content
                        .hass=${this.hass}
                        .localize=${this.localize}
                        .params=${this.params}
                    >${schedule}</node-detail-device-content>
                `;
            }
        }
    }

    private _closeDialogElement(): void {
        this.shadowRoot?.querySelector<HTMLElement>("[data-dialog='close']")?.click();
    }

    private _onClosed(event?: Event): void {
        event?.stopPropagation();
        if (event && event.target !== event.currentTarget) return;
        if (!this.isConnected) return;
        this._trail = [];
        this._returningFromKey = null;
        const href = this._historyHref;
        this._historyHref = null;
        const steppingBack = this._history.closed();
        // The Back step off the dialog's entry lands asynchronously: navigating
        // before it would have that step undo the navigation. A step that never
        // lands must not leave a later, unrelated Back to navigate.
        if (href !== null) {
            if (steppingBack) {
                const go = () => {
                    window.removeEventListener("popstate", go);
                    window.clearTimeout(timer);
                    navigate(href);
                };
                const timer = window.setTimeout(go, BACK_STEP_TIMEOUT_MS);
                window.addEventListener("popstate", go);
            } else navigate(href);
        }

        this.dispatchEvent(new CustomEvent("closed", { bubbles: true, composed: true }));
    }
}

/** How long Show more waits for the dialog's Back step before navigating anyway. */
const BACK_STEP_TIMEOUT_MS = 500;

/** Open `href` in HA's frontend, as its own navigate does. */
function navigate(href: string): void {
    window.history.pushState(null, "", href);
    window.dispatchEvent(new CustomEvent("location-changed"));
}
