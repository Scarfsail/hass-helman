import type { HomeAssistant } from "../../types/ha";
import type { TreeItem } from "./data/tree-item";
import type { HouseModeOption } from "../helman-api";
import { asJsonArray, asJsonObject, getValueAtPath, stringItems } from "./config/config-document";
import type { JsonObject, PathSegment } from "./config/types";
import type { LocalizeFunction } from "../localize/localize";
import { HOUSE_COLOR, NEUTRAL_COLOR } from "../color-utils";
import { formatScheduleTime, getScheduleDayKey } from "./schedule/model/schedule-time";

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
const IMPLICIT_VACATION = { icon: "mdi:beach", color: HOUSE_MODE_PALETTE[0], own_forecast: true };

/** Where the modes besides Normal are in the config. */
export const HOUSE_MODES_PATH: PathSegment[] = ["energy_nodes", "house", "modes"];

/** A mode as a config draft has it; it may take the devices of others, see {@link modeLinks}. */
export type LinkedMode = JsonObject & { id: string };
/** One with its name and colour always filled in. */
export type DraftMode = LinkedMode & { name: string; color: string };

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** A draft's list of modes as it is written; `undefined` while it was never edited. */
export function storedHouseModes(config: JsonObject | null | undefined): LinkedMode[] | undefined {
    return asJsonArray(config ? getValueAtPath(config, HOUSE_MODES_PATH) : undefined)
        ?.map((value) => asJsonObject(value) ?? {})
        .map((mode) => ({ ...mode, id: text(mode.id) }));
}

/** A draft's modes besides Normal: Vacation alone while the list was never edited. */
export function draftHouseModes(config: JsonObject | null | undefined, localize: LocalizeFunction): DraftMode[] {
    const modes: LinkedMode[] = storedHouseModes(config)
        ?? [{ id: VACATION_HOUSE_MODE, name: localize(`house_mode.names.${VACATION_HOUSE_MODE}`), ...IMPLICIT_VACATION }];
    const shown = modes.map((mode) => ({ id: mode.id, color: text(mode.color) }));
    return modes.map((mode) => ({ ...mode, name: text(mode.name), color: houseModeColor(shown, mode.id) }));
}

/** The other modes whose devices a mode turns off too. */
export function modeLinks(mode: JsonObject): string[] {
    return stringItems(mode.also_off_from);
}

/** The mode with these links instead of its own; without any, the key goes. */
export function withModeLinks<T extends LinkedMode>(mode: T, links: string[]): T {
    const { also_off_from: _links, ...rest } = mode;
    return { ...rest, ...(links.length ? { also_off_from: links } : {}) } as T;
}

/**
 * The modes in `direct`, and every mode that takes from one of them, through
 * others included. Mirrors `expand_off_modes` in
 * `custom_components/helman/house_modes.py`: in the order of `modes`, then the
 * ids that are none of them.
 *
 * Each has the mode it comes through: `null` for a direct one, else the first
 * of its own links that gives it.
 */
export function expandOffModes(direct: readonly string[], modes: readonly LinkedMode[]): Map<string, string | null> {
    const reached = new Set(direct);
    // The set grows while it is read.
    for (const source of reached) {
        for (const mode of modes) if (modeLinks(mode).includes(source)) reached.add(mode.id);
    }
    const ids = new Set([...modes.map((mode) => mode.id).filter((id) => reached.has(id)), ...reached]);
    const through = (id: string) => {
        const links = modes.filter((mode) => mode.id === id).flatMap(modeLinks);
        return [...ids].find((source) => source !== id && links.includes(source))!;
    };
    return new Map([...ids].map((id) => [id, direct.includes(id) ? null : through(id)]));
}

/** Drops what the rest gives anyway, one at a time, so that a loop cannot drop everything. */
export function withoutRedundant(ids: readonly string[], givenBy: (id: string, rest: string[]) => boolean): string[] {
    return ids.reduce((kept, id) => {
        const rest = kept.filter((other) => other !== id);
        return givenBy(id, rest) ? rest : kept;
    }, [...ids]);
}

/** The modes without the links that their other links make redundant. */
export function withoutRedundantLinks<T extends LinkedMode>(modes: readonly T[]): T[] {
    return modes.reduce((current, mode, index) => {
        const relinked = (links: string[]) => current.map((other, at) => (at === index ? withModeLinks(other, links) : other));
        const links = modeLinks(mode);
        const kept = withoutRedundant(links, (id, rest) => expandOffModes([id], relinked(rest)).has(mode.id));
        return kept.length < links.length ? relinked(kept) : current;
    }, [...modes]);
}

/** A mode's name: the user's, the translated one of a built-in mode, else the raw id of a missing one. */
export function houseModeName(modes: readonly Pick<HouseModeOption, "id" | "name">[], id: string, localize: LocalizeFunction): string {
    const mode = modes.find((candidate) => candidate.id === id);
    if (mode?.name) return mode.name;
    return mode && (id === NORMAL_HOUSE_MODE || id === VACATION_HOUSE_MODE) ? localize(`house_mode.names.${id}`) : id;
}

/** A period's edge as a clock time: "18:00", with seconds when it is not on a whole minute. */
export function houseModeTime(ms: number, locale: string, timeZone: string): string {
    return ms % 60_000 ? new Intl.DateTimeFormat(locale, {
        timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).format(ms) : formatScheduleTime(ms, locale, timeZone);
}

/** A period's edge as a date: "Sat 11 Jul 18:00", with the year when it is not the one of `now`. */
export function houseModeDateTime(ms: number, now: number, locale: string, timeZone: string): string {
    const year = (at: number) => getScheduleDayKey(new Date(at), timeZone)?.slice(0, 4);
    const date = new Intl.DateTimeFormat(locale, {
        timeZone, weekday: "short", day: "numeric", month: "short",
        year: year(ms) === year(now) ? undefined : "numeric",
    }).format(ms);
    return `${date} ${houseModeTime(ms, locale, timeZone)}`.replace(/ /g, "\u00a0");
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

export type SwitchTarget = "turn_off" | "turn_on";

/** A device that does not have the state the house mode gives it. */
interface NotSwitched {
    device_id: string;
    target: SwitchTarget;
}

/** How far the devices are with the current mode, from the control switch. */
export interface HouseModeDevicesStatus {
    /** The run under way, its commands of one kind at a time. */
    progress: { target: SwitchTarget; done: number; total: number } | null;
    /** Report no usable state; switched once they do. */
    waiting: readonly NotSwitched[];
    /** Did not confirm any attempt. */
    failed: readonly NotSwitched[];
    /** How many devices the mode turns off and on. */
    totals: Partial<Record<SwitchTarget, number>>;
}

/** `null` without the control switch. */
export function houseModeDevicesStatus(house: TreeItem | null | undefined, hass: HomeAssistant): HouseModeDevicesStatus | null {
    const state = house?.houseModeDevicesEntityId ? hass.states[house.houseModeDevicesEntityId] : undefined;
    if (!state) return null;
    const { progress, waiting, failed, totals } = state.attributes as Partial<HouseModeDevicesStatus>;
    return { progress: progress ?? null, waiting: waiting ?? [], failed: failed ?? [], totals: totals ?? {} };
}

/** Why a device does not have the state the mode gives it, as a `house_mode.devices.*` key; `null` when it has. */
export function houseModeWarning(item: TreeItem, hass: HomeAssistant): "still_on" | "still_off" | "unavailable" | null {
    const status = item.deviceId ? houseModeDevicesStatus(item.houseNode, hass) : null;
    const own = (device: NotSwitched) => device.device_id === item.deviceId;
    const failed = status?.failed.find(own);
    if (failed) return failed.target === "turn_off" ? "still_on" : "still_off";
    return status?.waiting.some(own) ? "unavailable" : null;
}

/** A mode that can turn devices off: `active` while the house is in it. */
export type DeviceModeBadge = HouseModeBadge & { id: string; active: boolean };

/** Every mode of the house except Normal, in their order. */
export function deviceModes(house: TreeItem | undefined, hass: HomeAssistant, localize: LocalizeFunction): DeviceModeBadge[] {
    const all = house?.houseModes ?? [];
    const option = house?.houseModeEntityId ? hass.states[house.houseModeEntityId]?.state : undefined;
    return all.filter((mode) => mode.id !== NORMAL_HOUSE_MODE).map((mode) => ({
        id: mode.id,
        name: houseModeName(all, mode.id, localize),
        icon: houseModeIcon(mode),
        color: houseModeColor(all, mode.id),
        active: mode.option === option,
    }));
}

/** The modes a device is off in, for its row's badges. */
export function deviceModeBadges(item: TreeItem, hass: HomeAssistant, localize: LocalizeFunction): DeviceModeBadge[] {
    return deviceModes(item.houseNode, hass, localize).filter((mode) => item.offInModes.includes(mode.id));
}

/** Learned hours as days, "9.9". */
export function learnedDays(hours: number, locale: string): string {
    return (hours / 24).toLocaleString(locale, { maximumFractionDigits: 1 });
}
