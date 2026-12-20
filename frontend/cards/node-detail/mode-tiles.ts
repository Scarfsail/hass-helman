import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { describeError } from "../shared/describe-error";
import { isReadableState } from "../shared/power-reading";

type HassState = HomeAssistant["states"][string];

export const COVER_FEATURE_OPEN = 1;
export const COVER_FEATURE_CLOSE = 2;
export const COVER_FEATURE_STOP = 8;

/**
 * The headline's tile look, for the on/off tile and the small mode tiles
 * under it alike: a rounded square, lit in its --tile-on colour while on.
 */
export const headlineTileStyles = css`
    .headline-tile { box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
        min-width: 64px; height: 64px; padding: 0 10px; border: 1.5px solid var(--divider-color); border-radius: 14px; background: var(--secondary-background-color);
        color: var(--secondary-text-color); font: inherit; font-size: 12px; font-weight: var(--ha-font-weight-medium, 500);
        cursor: pointer; touch-action: manipulation; user-select: none; transition: box-shadow 0.2s, background 0.2s; }
    .headline-tile:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
    .headline-tile.on { border: 2px solid var(--tile-on); color: var(--tile-on); box-shadow: 0 0 16px color-mix(in srgb, var(--tile-on) 55%, transparent);
        background: color-mix(in srgb, var(--tile-on) 12%, var(--card-background-color)); }
    .headline-tile:disabled { cursor: not-allowed; opacity: 0.5; }
`;

/** The HVAC modes Helman schedules a climate appliance in, as the backend's SUPPORTED_CLIMATE_MODES. */
const SCHEDULABLE_CLIMATE_MODES = ["heat", "cool"];

/** A climate entity's schedulable HVAC modes, in Helman's order. */
export function climateModes(state: HassState | undefined): string[] {
    const modes = state?.attributes?.hvac_modes;
    return Array.isArray(modes) ? SCHEDULABLE_CLIMATE_MODES.filter((mode) => modes.includes(mode)) : [];
}

/** The mode a climate entity stops in, as Helman stops it: `off` when it offers it. */
export function climateStopMode(state: HassState | undefined): string | null {
    const modes = state?.attributes?.hvac_modes;
    return Array.isArray(modes) && modes.includes("off") ? "off" : null;
}

/** The schedulable mode each climate entity was last seen in, while the page lives. */
const lastClimateModes = new Map<string, string>();

export function rememberClimateMode(state: HassState | undefined): void {
    if (state && climateModes(state).includes(state.state)) lastClimateModes.set(state.entity_id, state.state);
}

/** The mode switching a climate entity on puts it in: the last schedulable one seen, `null` when none was. */
export function lastClimateMode(state: HassState | undefined): string | null {
    return (state ? lastClimateModes.get(state.entity_id) : undefined) ?? null;
}

/**
 * One entity's modes as a row of small tiles in the headline's look, the
 * live one lit; they wrap when they don't fit. A pick sets the mode now
 * through the entity's own domain: a select's option, a climate entity's
 * HVAC mode. While the device's switch is off, a pick turns it on too. A
 * failed pick is said under the row. The row is disabled while the entity
 * is unreadable, or when the caller says so.
 */
@customElement("helman-mode-tiles")
export class HelmanModeTiles extends LitElement {
    static styles = [headlineTileStyles, css`
        :host { display: flex; flex-direction: column; gap: 6px; }
        .row { display: flex; align-items: center; gap: 10px; }
        .heading { flex: none; color: var(--secondary-text-color); font-size: 12px; }
        .tiles { display: flex; flex-wrap: wrap; gap: 10px; min-width: 0; }
        .headline-tile { --tile-on: var(--primary-color); min-width: 56px; max-width: 100%; overflow-wrap: anywhere; min-height: 52px; height: auto; border-radius: 12px; color: var(--primary-text-color); font-size: 13px; }
        .headline-tile.on { color: var(--tile-on); }
        .headline-tile:has(ha-icon) { min-width: 72px; min-height: 68px; }
        ha-icon { --mdc-icon-size: 22px; }
        .error { margin: 0; color: var(--error-color, #c62828); font-size: 12px; line-height: 1.4; }
    `];

    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public entityId = "";
    @property({ attribute: false }) public options: string[] = [];
    @property({ attribute: false }) public optionLabel: (option: string) => string = (option) => option;
    /** An icon above the label, and the colour a live option is lit in; plain tiles without. */
    @property({ attribute: false }) public optionIcon?: (option: string) => string;
    @property({ attribute: false }) public optionColor?: (option: string) => string;
    /** What the options set, named to assistive technology. */
    @property({ attribute: false }) public name = "";
    /** Shown before the tiles, for a row beside another. */
    @property({ attribute: false }) public heading: string | null = null;
    /** The device's on/off switch: a pick while it is off turns it on. */
    @property({ attribute: false }) public switchEntityId: string | null = null;
    @property({ attribute: false }) public disabled = false;
    @state() private _error: string | null = null;

    private async _pick(option: string): Promise<void> {
        const turnOn = this.switchEntityId !== null && this.hass.states[this.switchEntityId]?.state === "off";
        const changes = this.hass.states[this.entityId]?.state !== option;
        if (!changes && !turnOn) return;
        this._error = null;
        const climate = this.entityId.startsWith("climate.");
        try {
            if (changes) await this.hass.callWS({ type: "call_service", domain: this.entityId.split(".")[0],
                service: climate ? "set_hvac_mode" : "select_option",
                service_data: { entity_id: this.entityId, ...(climate ? { hvac_mode: option } : { option }) } });
            if (turnOn) await this.hass.callWS({ type: "call_service", domain: this.switchEntityId!.split(".")[0], service: "turn_on",
                service_data: { entity_id: this.switchEntityId } });
        } catch (error) {
            this._error = describeError(error);
        }
        // A refused pick shows the live mode again.
        this.requestUpdate();
    }

    render() {
        const current = this.hass.states[this.entityId]?.state;
        const disabled = this.disabled || !isReadableState(current);
        return html`
            <div class="row">
                ${this.heading === null ? nothing : html`<span class="heading">${this.heading}</span>`}
                <div class="tiles" role="group" aria-label=${this.name}>
                    ${this.options.map((option) => html`<button type="button" class=${`headline-tile ${option === current ? "on" : ""}`}
                        style=${this.optionColor ? `--tile-on: ${this.optionColor(option)}` : nothing}
                        data-option=${option} aria-pressed=${String(option === current)} ?disabled=${disabled}
                        @click=${() => this._pick(option)}>${this.optionIcon ? html`<ha-icon .icon=${this.optionIcon(option)}></ha-icon>` : nothing}${this.optionLabel(option)}</button>`)}
                </div>
            </div>
            ${this._error ? html`<p class="error" role="alert" data-error>${this._error}</p>` : nothing}
        `;
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-mode-tiles": HelmanModeTiles;
    }
}
