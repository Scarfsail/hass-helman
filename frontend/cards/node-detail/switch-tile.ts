import { LitElement, css, html, unsafeCSS, type PropertyValues } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { LocalizeFunction } from "../localize/localize";
import { loadHaEntityToggle } from "../shared/load-ha-elements";
import { dispatchWatchedEntities } from "../shared/hass-change";
import { describeError } from "../shared/describe-error";
import { showToast } from "../shared/fire-event";
import { openMoreInfo } from "./node-detail-readings";
import { isSwitchOn } from "../shared/config/devices";
import { isReadableState } from "../shared/power-reading";
import { COVER_FEATURE_CLOSE, COVER_FEATURE_OPEN, COVER_FEATURE_STOP, climateStopMode, headlineTileStyles, lastClimateMode, rememberClimateMode } from "./mode-tiles";

/** The colour a switched-on device is shown in: HA's own switch-on colour. */
export const SWITCH_ON_COLOR = unsafeCSS("var(--state-switch-on-color, var(--amber-color, #ffc107))");

/**
 * The headline's on/off tile: a tap switches the device now, a hold opens
 * Home Assistant's details. A switch turns on or off; a climate entity
 * switches between its stop mode and the last schedulable mode seen; a cover
 * opens or closes, and stops while it moves. When the state doesn't tell
 * what a tap should do (a climate without a known mode to turn on in, a
 * cover in an unknown position), the tap opens Home Assistant's details.
 */
@customElement("helman-switch-tile")
export class HelmanSwitchTile extends LitElement {
    static styles = [headlineTileStyles, css`
        :host { display: block; }
        button { --tile-on: ${SWITCH_ON_COLOR}; width: 64px; padding: 0; }
        button.on ha-state-icon { --state-switch-active-color: var(--tile-on); color: var(--tile-on); }
        ha-icon, ha-state-icon { --mdc-icon-size: 24px; }
        .label { display: block; max-width: 60px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .label::first-letter { text-transform: uppercase; }
    `];
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property() public entityId = "";
    @property() public fallbackIcon = "mdi:power-plug";
    @property() public kind: "switch" | "climate" | "cover" = "switch";
    @property({ attribute: false }) public localize!: LocalizeFunction;
    /** While the plan sets the device: a tap would be undone at the next slot. */
    @property({ attribute: false }) public disabled = false;
    private _holdTimer?: ReturnType<typeof setTimeout>;
    private _held = false;
    connectedCallback(): void { super.connectedCallback(); void loadHaEntityToggle().then(() => this.requestUpdate()); }
    disconnectedCallback(): void { super.disconnectedCallback(); this._clearHold(); }
    protected updated(changed: PropertyValues<this>): void {
        if (changed.has("entityId")) dispatchWatchedEntities(this, "node-detail:switch-tile", [this.entityId]);
        if (this.kind === "climate") rememberClimateMode(this.hass?.states[this.entityId]);
    }
    private _clearHold(): void { if (this._holdTimer) clearTimeout(this._holdTimer); this._holdTimer = undefined; }
    private _down(): void { this._held = false; this._clearHold(); this._holdTimer = setTimeout(() => { this._held = true; openMoreInfo(this, this.entityId); }, 500); }
    private _up(): void { this._clearHold(); }

    /**
     * The service a tap calls now, `"more-info"` when the state doesn't tell
     * which way to go, `null` when the entity's state offers nothing.
     */
    private _tap(): { service: string; data?: Record<string, unknown> } | "more-info" | null {
        const state = this.hass.states[this.entityId];
        if (this.kind === "climate") {
            if (!state || state.state === "unavailable") return null;
            const stop = climateStopMode(state);
            if (stop === null || state.state === "unknown") return "more-info";
            if (state.state !== stop) return { service: "set_hvac_mode", data: { hvac_mode: stop } };
            const mode = lastClimateMode(state);
            return mode === null ? "more-info" : { service: "set_hvac_mode", data: { hvac_mode: mode } };
        }
        if (this.kind === "cover") {
            const features = (state?.attributes?.supported_features as number | undefined) ?? 0;
            const can = (feature: number) => (features & feature) !== 0;
            const moving = state?.state === "opening" || state?.state === "closing";
            if (!state || state.state === "unavailable") return null;
            if (moving && can(COVER_FEATURE_STOP)) return { service: "stop_cover" };
            if (state.state === "open" || state.state === "opening") return can(COVER_FEATURE_CLOSE) ? { service: "close_cover" } : null;
            if (state.state === "closed" || state.state === "closing") return can(COVER_FEATURE_OPEN) ? { service: "open_cover" } : null;
            return "more-info";
        }
        const on = isSwitchOn(state?.state);
        return on || state?.state === "off" ? { service: on ? "turn_off" : "turn_on" } : null;
    }

    private _activate(): void {
        if (this._held) { this._held = false; return; }
        const tap = this._tap();
        if (tap === null) return;
        if (tap === "more-info") { openMoreInfo(this, this.entityId); return; }
        this.hass.callWS({ type: "call_service", domain: this.entityId.split(".", 1)[0], service: tap.service, service_data: { entity_id: this.entityId, ...tap.data } })
            .catch((error: unknown) => showToast(this, describeError(error)));
    }

    private _label(state: HomeAssistant["states"][string] | undefined, on: boolean): string {
        if (this.kind === "switch") return this.localize(`node_detail.control.${on ? "on" : "off"}`);
        if (this.kind === "cover") return state ? this.localize(`node_detail.cover.state_${state.state}`) || state.state : "—";
        if (!state) return "—";
        return state.state === "off" ? this.localize("node_detail.control.off") : this.hass.formatEntityState(state);
    }

    render() {
        const state = this.hass?.states[this.entityId];
        const on = this.kind === "cover" ? state?.state === "open" || state?.state === "opening"
            : this.kind === "climate" ? isReadableState(state?.state) && state.state !== "off"
            : isSwitchOn(state?.state);
        return html`<button type="button" class=${`headline-tile ${on ? "on" : ""}`} aria-pressed=${String(on)} ?disabled=${this.disabled}
            @pointerdown=${this._down} @pointerup=${this._up} @pointercancel=${this._up}
            @contextmenu=${(event: Event) => event.preventDefault()} @click=${this._activate}>
            ${state && customElements.get("ha-state-icon") ? html`<ha-state-icon .hass=${this.hass} .stateObj=${state}></ha-state-icon>`
                : html`<ha-icon .icon=${this.fallbackIcon}></ha-icon>`}<span class="label">${this._label(state, on)}</span>
        </button>`;
    }
}
