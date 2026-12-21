import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { live } from "lit/directives/live.js";
import type { HomeAssistant } from "../../types/ha";
import { fillTemplate, type LocalizeFunction } from "../localize/localize";
import { callHelman } from "../shared/data/helman-commands";
import type { TreeItem } from "../shared/data/tree-item";
import { describeError } from "../shared/describe-error";
import { houseModeDevicesStatus, type HouseModeDevicesStatus, type SwitchTarget } from "../shared/house-modes";
import { isReadableState } from "../shared/power-reading";
import { nodeDetailQuestionStyles, nodeDetailSharedStyles } from "./node-detail-shared-styles";

/** The devices under `house`, at any depth. */
function* devicesUnder(house: TreeItem): Iterable<TreeItem> {
    for (const child of house.children) {
        yield child;
        yield* devicesUnder(child);
    }
}

/**
 * What the house mode does with the devices, under the mode tiles: how far a
 * change is, else the devices that did not follow with *Try again*, and the
 * switch that pauses it all. Read from the control switch's state alone.
 * Nothing while no device is assigned to a mode.
 */
@customElement("helman-house-mode-devices")
export class HelmanHouseModeDevices extends LitElement {
    static styles = [nodeDetailSharedStyles, nodeDetailQuestionStyles, css`
        :host { display: flex; flex-direction: column; gap: 10px; }
        .line { margin: 0; color: var(--secondary-text-color); font-size: 14px; }
        .problem { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--warning-color, #ffa600);
            border-radius: var(--ha-border-radius-lg, 12px); font-size: 14px; line-height: 1.4; }
        .problem ha-icon { flex: none; color: var(--warning-color, #ffa600); --mdc-icon-size: 20px; }
        .problem-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
        .names { color: var(--secondary-text-color); }
        .problem button { flex: none; }
        .control { display: flex; align-items: center; gap: 10px; font-size: 14px; cursor: pointer; }
        .error { margin: 0; color: var(--error-color, #c62828); font-size: 12px; line-height: 1.4; }
    `];

    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    @property({ attribute: false }) public house: TreeItem | null = null;
    @state() private _error: string | null = null;

    render() {
        const house = this.house;
        const status = houseModeDevicesStatus(house, this.hass);
        if (!house || !status) return nothing;
        const pending = status.waiting.length + status.failed.length > 0;
        if (!status.progress && !pending && ![...devicesUnder(house)].some((item) => item.offInModes.length)) return nothing;
        const entityId = house.houseModeDevicesEntityId!;
        const control = this.hass.states[entityId].state;
        return html`
            ${status.progress ? this._renderProgress(status.progress) : pending ? this._renderProblem(house, status) : nothing}
            <label class="control">
                <ha-switch
                    .checked=${live(control === "on")}
                    .disabled=${!isReadableState(control)}
                    aria-label=${this._t("control")}
                    @change=${(event: Event) => this._try(() => this.hass.callWS({ type: "call_service", domain: "switch",
                        service: (event.target as HTMLInputElement).checked ? "turn_on" : "turn_off", service_data: { entity_id: entityId } }))}
                ></ha-switch>
                <span>${this._t("control")}</span>
            </label>
            ${this._error ? html`<p class="error" role="alert">${this._error}</p>` : nothing}
        `;
    }

    private _renderProgress({ target, done, total }: NonNullable<HouseModeDevicesStatus["progress"]>): TemplateResult {
        return html`<p class="line" role="status" data-progress>${fillTemplate(this._t(`progress_${target}`), {
            number: String(Math.min(done + 1, total)), total: String(total),
        })}</p>`;
    }

    private _renderProblem(house: TreeItem, status: HouseModeDevicesStatus): TemplateResult {
        const names = new Map([...devicesUnder(house)].map((item) => [item.deviceId, item.name]));
        const part = (target: SwitchTarget) => {
            const mine = (devices: HouseModeDevicesStatus["failed"]) => devices.filter((device) => device.target === target);
            const texts = (devices: HouseModeDevicesStatus["failed"], key: string) => mine(devices).map((device) =>
                fillTemplate(this._t(key), { name: names.get(device.device_id) ?? device.device_id }));
            const lines = [...texts(status.failed, `failed_${target}`), ...texts(status.waiting, "waiting")];
            if (!lines.length) return nothing;
            const total = Math.max(status.totals[target] ?? 0, lines.length);
            return html`
                <div><b>${fillTemplate(this._t(`pending_${target}${lines.length === 1 ? "_one" : ""}`), { count: String(lines.length), total: String(total) })}</b></div>
                <div class="names">${lines.join(" · ")}</div>
            `;
        };
        return html`
            <div class="problem" role="status" data-not-switched>
                <ha-icon icon="mdi:alert-outline"></ha-icon>
                <div class="problem-text">${part("turn_off")}${part("turn_on")}</div>
                ${status.failed.length ? html`<button type="button" class="outline-button"
                    @click=${() => this._try(() => callHelman(this.hass, "helman/retry_house_mode_devices", {}))}>${this._t("retry")}</button>` : nothing}
            </div>
        `;
    }

    private async _try(send: () => Promise<unknown>): Promise<void> {
        this._error = null;
        try {
            await send();
        } catch (error) {
            this._error = describeError(error);
        }
        // A refused switch shows its live state again.
        this.requestUpdate();
    }

    private _t(key: string): string {
        return this.localize(`house_mode.devices.${key}`);
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-house-mode-devices": HelmanHouseModeDevices;
    }
}
