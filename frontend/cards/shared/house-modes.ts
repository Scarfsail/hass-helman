import type { HomeAssistant } from "../../types/ha";
import type { TreeItem } from "./data/tree-item";
import type { HouseModeOption } from "../helman-api";
import type { LocalizeFunction } from "../localize/localize";
import { HOUSE_COLOR, NEUTRAL_COLOR } from "../color-utils";

/** The built-in mode: every hour no period marks. */
export const NORMAL_HOUSE_MODE = "normal";
/** The mode there is until the list of modes is first edited. */
export const VACATION_HOUSE_MODE = "vacation";

/** The icon of a mode that names none. */
const HOUSE_MODE_ICON = "mdi:home-clock-outline";

/** The colours new modes get, clear of the house's own purple. */
const HOUSE_MODE_PALETTE = ["#f97316", "#3b82f6", "#14b8a6", "#ec4899", "#84cc16", "#b91c1c"];

/** A mode's colour: the house's for Normal, its own, else by its place in the list; neutral for a mode no longer in it. */
export function houseModeColor(modes: readonly { id: string; color?: string | null }[], id: string): string {
    if (id === NORMAL_HOUSE_MODE) return `var(--helman-house, ${HOUSE_COLOR})`;
    const others = modes.filter((mode) => mode.id !== NORMAL_HOUSE_MODE);
    const index = others.findIndex((mode) => mode.id === id);
    return index < 0 ? NEUTRAL_COLOR : others[index].color || HOUSE_MODE_PALETTE[index % HOUSE_MODE_PALETTE.length];
}

/** The colour a new mode starts with: the first no mode has, else the next in turn. */
export function nextHouseModeColor(taken: readonly string[]): string {
    const used = taken.map((color) => color.toLowerCase());
    return HOUSE_MODE_PALETTE.find((color) => !used.includes(color)) ?? HOUSE_MODE_PALETTE[taken.length % HOUSE_MODE_PALETTE.length];
}

export function houseModeIcon(mode: { id: string; icon?: string | null }): string {
    return mode.id === NORMAL_HOUSE_MODE ? "mdi:home" : mode.icon || HOUSE_MODE_ICON;
}

/** How Vacation is set until the list is first edited, which writes it out. */
export const IMPLICIT_VACATION = { icon: "mdi:beach", color: HOUSE_MODE_PALETTE[0], own_forecast: true };

/** A mode's name: the user's, the translated one of a built-in mode, else the raw id of a missing one. */
export function houseModeName(modes: readonly Pick<HouseModeOption, "id" | "name">[], id: string, localize: LocalizeFunction): string {
    const mode = modes.find((candidate) => candidate.id === id);
    if (mode?.name) return mode.name;
    return mode && (id === NORMAL_HOUSE_MODE || id === VACATION_HOUSE_MODE) ? localize(`house_mode.names.${id}`) : id;
}

export interface HouseModeBadge {
    name: string;
    icon: string;
    color: string;
}

export function houseModeBadge(node: TreeItem | null | undefined, hass: HomeAssistant, localize: LocalizeFunction): HouseModeBadge | null {
    const option = node?.houseModeEntityId && hass.states[node.houseModeEntityId]?.state;
    const modes = node?.houseModes ?? [];
    const mode = modes.find((item) => item.option === option);
    if (!mode || mode.id === NORMAL_HOUSE_MODE) return null;
    return { name: houseModeName(modes, mode.id, localize), icon: houseModeIcon(mode), color: houseModeColor(modes, mode.id) };
}

/** Learned hours as days, "9.9". */
export function learnedDays(hours: number, locale: string): string {
    return (hours / 24).toLocaleString(locale, { maximumFractionDigits: 1 });
}
