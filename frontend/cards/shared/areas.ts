import type { HomeAssistant } from "../../types/ha";

/** An area's name in Home Assistant, or its id while the areas have not arrived or no longer have it. */
export function areaName(hass: HomeAssistant | undefined, areaId: string): string {
    return hass?.areas?.[areaId]?.name ?? areaId;
}
