import { pad2 } from "../shared/time/slot-time";
import { LitElement, css, html } from "lit-element";
import { customElement, property } from "lit/decorators.js";
import { TreeItem } from "../shared/data/tree-item";
import { nothing, TemplateResult } from "lit-html";
import type { HomeAssistant } from "../../types/ha";
import { sharedStyles } from "./shared-styles";
import { convertToKWh, getDisplayEnergyUnit } from "./energy-unit-converter";
import { CLOCK_TIME_LIMIT_MINUTES } from "../shared/format";
import { getLocalizeFunction } from "../localize/localize";
import { deviceModeBadges, houseModeWarning } from "../shared/house-modes";
import "../schedule-badge";

/** Helman's own bias-corrected "still to come today" sensor. Not configurable:
 *  it is the integration's own output, published under a fixed entity id. */
const SOLAR_REMAINING_TODAY_ENERGY_ENTITY_ID = "sensor.helman_solar_forecast_today_remaining";
/** Helman's own battery estimates, published under fixed entity ids too. */
export const BATTERY_TIME_TO_EMPTY_ENTITY_ID = "sensor.helman_battery_time_to_empty";
export const BATTERY_TIME_TO_FULL_ENTITY_ID = "sensor.helman_battery_time_to_full";

@customElement("helman-tree-item-info")
export class HelmanTreeItemInfo extends LitElement {
    @property({ attribute: false }) device!: TreeItem;
    @property({ attribute: false }) public hass!: HomeAssistant;

    static get styles() {
        return [sharedStyles, css`
            .container {
                display: flex;
                flex-direction: row;
                gap: 5px;
                justify-content: space-evenly;
                flex-wrap: wrap;
                min-height: 16px;
                margin-left:5px;
                margin-right:5px;
            }
            .info {
                display: flex;
                flex-direction: row;
                align-items: center;
                flex-basis: 100%;
                justify-content: space-evenly;   
                font-size: 0.7em;
                color: var(--secondary-text-color);
                white-space: nowrap;
            }

            .custom-labels {
                flex: 1 1 auto;
                white-space: normal;
                overflow-wrap: anywhere;
                font-style: italic;
                opacity: 0.8;
                justify-content: left;
            }

            .modes {
                display: flex;
                align-items: center;
                gap: 4px;
                flex-wrap: wrap;
                margin-right: auto;
                font-size: 0.7em;
            }
            .mode {
                box-sizing: border-box;
                display: flex;
                align-items: center;
                justify-content: center;
                width: 24px;
                height: 16px;
                border: 1px solid color-mix(in srgb, currentColor 50%, transparent);
                border-radius: 999px;
                color: var(--secondary-text-color);
            }
            .mode.active {
                border-color: var(--mode-color);
                background: var(--mode-color);
                color: #111;
            }
            .modes ha-icon {
                --mdc-icon-size: 12px;
                display: flex;
            }
            .modes .warning {
                display: flex;
                align-items: center;
                gap: 3px;
                color: var(--warning-color, #ffa600);
                overflow-wrap: anywhere;
            }

            /* Pinned right whatever else the row holds — the labels keep the
               left, and a box with nothing but a badge still puts it there. */
            helman-schedule-badge {
                margin-left: auto;
            }

        `];
    }
    private _showMoreInfo(entityId: string) {
        const event = new CustomEvent("show-more-info", {
            bubbles: true,
            composed: true,
            detail: { entityId },
        });
        this.dispatchEvent(event);
    }
    render() {
        if (!this.device) {
            return nothing;
        }

        const hasAdditionalInfo = this.device.show_additional_info;
        const customLabels = this.device.groupBadgeTexts ?? [];
        const hasCustomLabels = customLabels.length > 0;
        // What the box says about the schedule. Decided here — beside
        // helman-tree-item's tint, off the same `deferrable` flag — which is what
        // makes the power card and the solar inspector mark a load identically.
        // Gating on the flag rather than on the id alone matters: the forecast
        // breakdown names the controllable behind every scheduled appliance,
        // including one that opted out of being shiftable, and that one belongs
        // in the base-load group unbadged, exactly as it is on the power card.
        //
        // A group is not a controllable, so it stands for its shiftable
        // descendants and folds their states into one tint — the inspector's
        // "Deferrable consumption" row, not the house total and not every label
        // category that happens to contain a dishwasher.
        //
        // A meter shared by several controllables is one box naming all of them,
        // and folds their states the same way a group does. Only a box that is
        // exactly one controllable hands the badge a target to open the editor on.
        const deferrable = this.device.deferrable === true;
        const ownIds = deferrable ? this.device.controllableIds ?? [] : [];
        const controllableId = ownIds.length === 1 ? ownIds[0] : null;
        const controllableIds = !deferrable
            ? []
            : ownIds.length > 0 ? ownIds : _collectControllableIds(this.device);
        const hasBadge = controllableIds.length > 0;

        const modes = this._renderModes();

        if (!hasAdditionalInfo && !hasCustomLabels && !hasBadge && modes === nothing) {
            return nothing;
        }

        return html`
            <div class="container">
                ${hasAdditionalInfo ? html`
                    <div class="info">
                        ${this._renderDeviceInfo(this.device)}
                    </div>
                ` : nothing}
                ${modes}
                ${hasCustomLabels ? html`
                    <div class="info custom-labels">
                        ${customLabels.join(' • ')}
                    </div>
                ` : nothing}
                ${hasBadge ? html`
                    <helman-schedule-badge
                        .hass=${this.hass}
                        .controllableId=${controllableId}
                        .controllableIds=${controllableIds}
                    ></helman-schedule-badge>
                ` : nothing}
            </div>
        `;
    }

    /** An icon per house mode the device is off in, the current one filled, and what is wrong now. */
    private _renderModes(): TemplateResult | typeof nothing {
        if (!this.hass) return nothing;
        const localize = getLocalizeFunction(this.hass);
        const modes = deviceModeBadges(this.device, this.hass, localize);
        const warning = houseModeWarning(this.device, this.hass);
        if (!modes.length && !warning) return nothing;
        return html`
            <div class="modes">
                ${modes.map((mode) => {
                    const label = localize("house_mode.devices.off_in", { mode: mode.name });
                    return html`<span class="mode ${mode.active ? "active" : ""}" style="--mode-color: ${mode.color}"
                        role="img" aria-label=${label} title=${label}><ha-icon .icon=${mode.icon}></ha-icon></span>`;
                })}
                ${warning ? html`<span class="warning" data-warning=${warning}><ha-icon icon="mdi:alert-outline"></ha-icon>${localize(`house_mode.devices.${warning}`)}</span>` : nothing}
            </div>
        `;
    }

    private _renderDeviceInfo(device: TreeItem): TemplateResult | typeof nothing {
        if (device.socEntityId)
            return this._renderBatteryInfo(device)

        if (device.sourceType === "solar")
            return this._renderSolarInfo(device)

        if (device.todayExportEntityId || device.todayImportEntityId)
            return this._renderGridInfo(device)

        if (device.id === "house" && device.todayEnergyEntityId)
            return this._renderHouseInfo(device)

        return nothing;
    }

    private _renderGridInfo(device: TreeItem): TemplateResult | typeof nothing {
        const todayImportEntityId = device.todayImportEntityId;
        const todayExportEntityId = device.todayExportEntityId;
        if (!todayExportEntityId || !todayImportEntityId) {
            return nothing;
        }
        const todayImportState = this.hass.states[todayImportEntityId];
        const todayExportState = this.hass.states[todayExportEntityId];

        if (!todayImportState || !todayExportState) {
            return nothing;
        }
        const todayImportRaw = parseFloat(todayImportState.state);
        const todayExportRaw = parseFloat(todayExportState.state);

        if (isNaN(todayImportRaw) || isNaN(todayExportRaw)) {
            return nothing;
        }

        // Convert to kWh using unit detection
        const todayImportKWh = convertToKWh(todayImportRaw, todayImportState.attributes.unit_of_measurement);
        const todayExportKWh = convertToKWh(todayExportRaw, todayExportState.attributes.unit_of_measurement);

        if (device.isSource) {
            const importDisplay = getDisplayEnergyUnit(todayImportKWh);
            return html`
                <span class="clickable" @click=${() => this._showMoreInfo(todayImportEntityId)}>⚡ ${importDisplay.value.toFixed(1)} <span class="units">${importDisplay.unit}</span></span>
            `;
        } else {
            const exportDisplay = getDisplayEnergyUnit(todayExportKWh);
            return html`
                <span class="clickable" @click=${() => this._showMoreInfo(todayExportEntityId)}>⚡ ${exportDisplay.value.toFixed(1)} <span class="units">${exportDisplay.unit}</span></span>
            `;
        }
    }

    private _renderSolarInfo(device: TreeItem): TemplateResult | typeof nothing {
        const todayEnergyEntityId = device.todayEnergyEntityId;
        if (!todayEnergyEntityId) {
            return nothing;
        }
        const todayEnergyState = this.hass.states[todayEnergyEntityId];
        const forecastEnergyState = this.hass.states[SOLAR_REMAINING_TODAY_ENERGY_ENTITY_ID];

        if (!todayEnergyState || !forecastEnergyState) {
            return nothing;
        }
        const todayEnergyRaw = parseFloat(todayEnergyState.state);
        const forecastEnergyRaw = parseFloat(forecastEnergyState.state);

        if (isNaN(todayEnergyRaw) || isNaN(forecastEnergyRaw)) {
            return nothing;
        }

        // Convert to kWh using unit detection
        const todayEnergyKWh = convertToKWh(todayEnergyRaw, todayEnergyState.attributes.unit_of_measurement);
        const forecastEnergyKWh = convertToKWh(forecastEnergyRaw, forecastEnergyState.attributes.unit_of_measurement);

        // Get appropriate display units
        const todayDisplay = getDisplayEnergyUnit(todayEnergyKWh);
        const forecastDisplay = getDisplayEnergyUnit(forecastEnergyKWh);

        return html`
            <span class="clickable" @click=${() => this._showMoreInfo(todayEnergyEntityId)}>⚡${todayDisplay.value.toFixed(1)} <span class="units">${todayDisplay.unit}</span></span>
            <span class="clickable" @click=${() => this._showMoreInfo(SOLAR_REMAINING_TODAY_ENERGY_ENTITY_ID)}>✨${forecastDisplay.value.toFixed(1)} <span class="units">${forecastDisplay.unit}</span></span>
        `;
    }

    private _renderHouseInfo(device: TreeItem): TemplateResult | typeof nothing {
        const todayEnergyEntityId = device.todayEnergyEntityId;
        if (!todayEnergyEntityId) {
            return nothing;
        }

        const todayEnergyState = this.hass.states[todayEnergyEntityId];
        if (!todayEnergyState) {
            return nothing;
        }

        const todayEnergyRaw = parseFloat(todayEnergyState.state);
        if (isNaN(todayEnergyRaw)) {
            return nothing;
        }

        const todayEnergyKWh = convertToKWh(todayEnergyRaw, todayEnergyState.attributes.unit_of_measurement);
        const todayDisplay = getDisplayEnergyUnit(todayEnergyKWh);

        return html`
            <span class="clickable" @click=${() => this._showMoreInfo(todayEnergyEntityId)}>⚡ ${todayDisplay.value.toFixed(1)} <span class="units">${todayDisplay.unit}</span></span>
        `;
    }

    private _renderBatteryInfo(device: TreeItem): TemplateResult | typeof nothing {
        const targetSocEntityId = device.isSource ? device.minSocEntityId : device.maxSocEntityId;
        const targetSocState = targetSocEntityId ? this.hass?.states[targetSocEntityId] : null;
        const targetSoc = targetSocState ? parseFloat(targetSocState.state) : NaN;

        const etaEntityId = device.isSource
            ? BATTERY_TIME_TO_EMPTY_ENTITY_ID
            : BATTERY_TIME_TO_FULL_ENTITY_ID;
        const etaSensor = this.hass?.states[etaEntityId];
        const etaValid = etaSensor && etaSensor.state !== "unavailable" && etaSensor.state !== "unknown";
        const totalMinutes = etaValid ? parseFloat(etaSensor!.state) : NaN;
        const isActive = !isNaN(totalMinutes) && totalMinutes > 0;

        let targetTimeStr: string | null = null;
        let timeLeftStr: string | null = null;

        if (isActive) {
            // Rounded once, so 1439.9 reads 24:00, never 23:60.
            const minutesLeft = Math.round(totalMinutes);
            timeLeftStr = `${Math.floor(minutesLeft / 60)}:${pad2(minutesLeft % 60)}`;
            const targetTime = new Date(etaSensor!.attributes.target_time);
            if (minutesLeft < CLOCK_TIME_LIMIT_MINUTES && !isNaN(targetTime.getTime())) {
                targetTimeStr = targetTime.toLocaleTimeString(this.hass.locale?.language || navigator.language, {
                    hourCycle: 'h23',
                    hour: '2-digit',
                    minute: '2-digit',
                });
            }
        }

        if (isNaN(targetSoc) && !timeLeftStr) return nothing;

        return html`
            ${!isNaN(targetSoc) && targetSocEntityId ? html`
                <span class="clickable" @click=${() => this._showMoreInfo(targetSocEntityId)}>➜${targetSoc}%</span>
            ` : nothing}
            ${targetTimeStr ? html`
                <span class="clickable" @click=${() => this._showMoreInfo(etaEntityId)}>🕓${targetTimeStr}</span>
            ` : nothing}
            ${timeLeftStr ? html`
                <span class="clickable" @click=${() => this._showMoreInfo(etaEntityId)}>⏳${timeLeftStr}</span>
            ` : nothing}
        `;
    }

}

/** Every controllable under a group row, at whatever depth it sits. */
function _collectControllableIds(device: TreeItem): string[] {
    const ids: string[] = [];
    for (const child of device.children ?? []) {
        ids.push(...(child.controllableIds ?? []));
        ids.push(..._collectControllableIds(child));
    }
    return ids;
}
