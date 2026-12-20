import type { HomeAssistant } from "../../types/ha";
import type { TreeItem } from "./data/tree-item";
import type { HouseModeOption } from "../helman-api";
import type { LocalizeFunction } from "../localize/localize";
import { HOUSE_COLOR, NEUTRAL_COLOR } from "../color-utils";

/** The built-in mode: every hour no period marks. */
export const NORMAL_HOUSE_MODE = "normal";
/** The mode there is until the list of modes is first edited. */
export const VACATION_HOUSE_MODE = "vacation";

/** The modes' colours by their place in the list, clear of the house's own purple. */
const HOUSE_MODE_PALETTE = ["#f97316", "#3b82f6", "#14b8a6", "#ec4899", "#84cc16", "#b91c1c"];

/** A mode's colour: the house's for Normal, else by its place in the list; neutral for a mode no longer in it. */
export function houseModeColor(modes: readonly { id: string }[], id: string): string {
    if (id === NORMAL_HOUSE_MODE) return `var(--helman-house, ${HOUSE_COLOR})`;
    const index = modes.filter((mode) => mode.id !== NORMAL_HOUSE_MODE).findIndex((mode) => mode.id === id);
    return index < 0 ? NEUTRAL_COLOR : HOUSE_MODE_PALETTE[index % HOUSE_MODE_PALETTE.length];
}

/** A mode's name: the user's, the translated one of a built-in mode, else the raw id of a missing one. */
export function houseModeName(modes: readonly Pick<HouseModeOption, "id" | "name">[], id: string, localize: LocalizeFunction): string {
    const mode = modes.find((candidate) => candidate.id === id);
    if (mode?.name) return mode.name;
    return mode && (id === NORMAL_HOUSE_MODE || id === VACATION_HOUSE_MODE) ? localize(`house_mode.names.${id}`) : id;
}

export function houseModeBadge(node: TreeItem | null | undefined, hass: HomeAssistant, localize: LocalizeFunction) {
    const option = node?.houseModeEntityId && hass.states[node.houseModeEntityId]?.state;
    const modes = node?.houseModes ?? [];
    const mode = modes.find((item) => item.option === option);
    if (!mode || mode.id === NORMAL_HOUSE_MODE) return null;
    return { name: houseModeName(modes, mode.id, localize), color: houseModeColor(modes, mode.id) };
}

/** Learned hours as days, "9.9". */
export function learnedDays(hours: number, locale: string): string {
    return (hours / 24).toLocaleString(locale, { maximumFractionDigits: 1 });
}
