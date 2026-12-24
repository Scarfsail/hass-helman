import { css, html, nothing } from "lit";
import type { HomeAssistant } from "../../types/ha";
import type { LocalizeFunction } from "../localize/localize";
import { areaName } from "../shared/areas";
import type { TreeItem } from "../shared/data/tree-item";

export const areaChipStyles = css`
    .areas { display: flex; flex-wrap: wrap; gap: 8px; }
    .area { max-width: 100%; box-sizing: border-box; padding: 5px 12px; border-radius: 999px;
        background: var(--secondary-background-color); font-size: 14px; overflow-wrap: anywhere; }
`;

/** The areas a device serves, under their own title; nothing when it serves none. */
export function renderAreaChips(hass: HomeAssistant, localize: LocalizeFunction, item: TreeItem) {
    if (item.areaIds.length === 0) return nothing;
    return html`
        <div class="section-title">${localize("node_detail.shared.areas")}</div>
        <div class="areas" data-areas>${item.areaIds.map((id) => html`<span class="area">${areaName(hass, id)}</span>`)}</div>
    `;
}
