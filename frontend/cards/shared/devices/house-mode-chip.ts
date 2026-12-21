import { html, nothing, type TemplateResult } from "lit";

import type { LocalizeFunction } from "../../localize/localize";
import { stringValue } from "../config/form-fields";
import type { JsonObject } from "../config/types";
import { houseModeIcon } from "../house-modes";

export interface HouseModeChipOptions {
    on: boolean;
    /** The name of the mode this one comes through; such a chip cannot be clicked. */
    through?: string | null;
    /** Why it cannot be clicked. */
    disabledReason?: string;
    onClick: () => void;
}

/** One house mode as a button that is on, off, or on through another mode. */
export function renderHouseModeChip(
    localize: LocalizeFunction,
    mode: JsonObject & { id: string; name: string; color: string },
    { on, through, disabledReason, onClick }: HouseModeChipOptions,
): TemplateResult {
    return html`
        <button
            type="button"
            class="mode-chip ${through ? "through" : ""}"
            data-mode=${mode.id}
            style="--mode-color: ${mode.color}"
            aria-pressed=${on ? "true" : "false"}
            title=${disabledReason ?? nothing}
            ?disabled=${!!through || !!disabledReason}
            @click=${onClick}
        >
            <ha-icon .icon=${houseModeIcon({ id: mode.id, icon: stringValue(mode.icon) })}></ha-icon>
            <span>${mode.name}${through
                ? html` <span class="mode-chip-through">${localize("editor.house_modes.through", { mode: through })}</span>`
                : nothing}</span>
            ${on ? html`<ha-icon icon="mdi:check"></ha-icon>` : nothing}
        </button>
    `;
}
