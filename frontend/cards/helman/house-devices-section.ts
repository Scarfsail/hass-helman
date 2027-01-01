import { LitElement, css, html, nothing, unsafeCSS } from "lit-element";
import { nodeAccentColor } from "../color-utils";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { TreeItem } from "../shared/data/tree-item";
import "./tree-item-list";
import type { DeviceGrouping, DistributionBox, HelmanUiConfig } from "../helman-api";
import { getLocalizeFunction, LocalizeFunction } from "../localize/localize";
import { areaName } from "../shared/areas";
import { searchDevices } from "../shared/device-search";
import { distributionBoxName, inChainOrder } from "../shared/distribution-boxes";
import { deviceModes } from "../shared/house-modes";

/** The choice of the Modes chip. Not a string: a grouping may have any id, `modes` included. */
const BY_MODE = Symbol("modes");
/** The choice of the Areas chip, likewise. */
const BY_AREA = Symbol("areas");
/** The choice of the Distribution boxes chip, likewise. */
const BY_BOX = Symbol("distribution boxes");
/** What the devices can be grouped by: a grouping's id, the house modes, the areas or the distribution boxes. */
type Category = string | typeof BY_MODE | typeof BY_AREA | typeof BY_BOX;

/** What an item itself is filed under, if anything. */
type OwnGroup = (item: TreeItem) => string | undefined;

/** The devices a mode turns off, each with its whole subtree. */
function devicesOffIn(devices: TreeItem[], modeId: string): TreeItem[] {
    return devices.flatMap((device) => device.offInModes.includes(modeId) ? [device] : devicesOffIn(device.children, modeId));
}

/** The groups of the Areas view that are not an area. */
const SHARED_AREAS = "areas-shared";
const NO_AREA = "areas-others";

/** The id of the group a device's own part counts in. */
const areaPlace = ({ areaIds, countedAreaId }: TreeItem): string =>
    countedAreaId !== null ? `area:${countedAreaId}` : areaIds.length > 1 ? SHARED_AREAS : NO_AREA;

/** What a row draws: its power now, and its history with the sources in it. */
type Readings = Pick<TreeItem, "powerValue" | "powerHistory" | "sourcePowerHistory">;

/**
 * The items' power and histories added up. Every series ends at the newest
 * bucket, so a shorter one is aligned from the end of the longest.
 */
function sumOf(items: Readings[]): Readings {
    const len = Math.max(0, ...items.map((item) => item.powerHistory?.length ?? 0));
    const powerHistory: number[] = Array(len).fill(0);
    const sourcePowerHistory: NonNullable<TreeItem["sourcePowerHistory"]> = Array.from({ length: len }, () => ({}));
    for (const item of items) {
        const offset = len - (item.powerHistory?.length ?? 0);
        item.powerHistory?.forEach((power, i) => {
            powerHistory[i + offset] += power || 0;
        });
        const sourceOffset = len - (item.sourcePowerHistory?.length ?? 0);
        item.sourcePowerHistory?.forEach((sources, i) => {
            const bucket = sourcePowerHistory[i + sourceOffset];
            if (!sources || !bucket) return;
            for (const name in sources) {
                if (!bucket[name]) {
                    bucket[name] = { power: 0, color: sources[name].color };
                }
                bucket[name].power += sources[name].power;
            }
        });
    }
    return { powerValue: items.reduce((sum, item) => sum + (item.powerValue || 0), 0), powerHistory, sourcePowerHistory };
}

/** What the item reads beyond `taken`, never below 0, over the item's own buckets. */
function restOf(item: Readings, taken: Readings[]): Readings {
    const less = sumOf(taken);
    const history = item.powerHistory ?? [];
    const offset = less.powerHistory.length - history.length;
    const sources = item.sourcePowerHistory;
    const sourceOffset = less.powerHistory.length - (sources?.length ?? 0);
    return {
        powerValue: Math.max(0, (item.powerValue ?? 0) - less.powerValue!),
        powerHistory: history.map((power, i) => Math.max(0, power - (less.powerHistory[i + offset] ?? 0))),
        sourcePowerHistory: sources?.map((bucket, i) => {
            const rest: typeof bucket = {};
            for (const name in bucket) {
                const taken = less.sourcePowerHistory![i + sourceOffset]?.[name]?.power ?? 0;
                rest[name] = { power: Math.max(0, bucket[name].power - taken), color: bucket[name].color };
            }
            return rest;
        }),
    };
}

/** A copy of a shared item for a grouped view. It is rebuilt every tick; expanding it must stick to the shared item. */
function copyOf(item: TreeItem): TreeItem {
    const copy: TreeItem = Object.assign(Object.create(TreeItem.prototype), item);
    Object.defineProperty(copy, 'childrenCollapsed', {
        get: () => item.childrenCollapsed,
        set: (collapsed: boolean) => { item.childrenCollapsed = collapsed; },
    });
    return copy;
}

/** The item, or without a power sensor of its own a copy with what the items under it read. */
function withReading(item: TreeItem): TreeItem {
    if (item.powerSensorId || item.children.length === 0) return item;
    const children = item.children.map(withReading);
    return Object.assign(copyOf(item), sumOf(children), { children });
}

@customElement("helman-house-devices-section")
export class HelmanHouseDevicesSection extends LitElement {
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public devices: TreeItem[] = [];
    @property({ type: Number }) public historyBuckets!: number;
    /** Bumped by the card once per history tick; see `helman-card._historyRevision`. */
    @property({ type: Number }) public historyRevision?: number;
    @property({ type: Number }) public currentParentPower?: number;
    @property({ attribute: false }) public parentPowerHistory?: number[];
    @property({ attribute: false }) public uiConfig?: HelmanUiConfig;
    /** The card's own group visibility options, resolved to their defaults. */
    @property({ attribute: false }) public showEmptyGroups = false;
    @property({ attribute: false }) public showOthersGroup = true;

    // Display options passthrough
    @property({ type: Boolean }) public devices_full_width: boolean = true;
    @property({ type: Boolean }) public sortChildrenByPower: boolean = true;
    @property({ type: Number }) public initial_show_only_top_children: number = 3;

    /** What the devices are grouped by, if anything. */
    @state() private _activeCategory?: Category;
    @state() private _showAll: boolean = false;
    @state() private _groupedDevices?: TreeItem[];
    /** The typed text; undefined while the search is closed. */
    @state() private _searchText?: string;
    /** What the search lists; undefined while there is no word to search for. */
    private _foundDevices?: TreeItem[];
    private _localize?: LocalizeFunction;
    private _groupedKey?: string;
    /** Some device is off in a listed mode, so the Modes chip has something to show. */
    private _hasModeDevices = false;
    /** Some device serves an area, so the Areas chip has something to show. */
    private _hasAreas = false;

    willUpdate(changedProperties: Map<string, any>): void {
        if (!this._localize && changedProperties.has('hass') && this.hass) {
            this._localize = getLocalizeFunction(this.hass);
        }

        if (changedProperties.has('devices')) {
            this._hasModeDevices = this._houseModes().some(({ id }) => devicesOffIn(this.devices, id).length > 0);
            // A parent serves its children's areas too.
            this._hasAreas = this.devices.some(({ areaIds }) => areaIds.length > 0);
        }
        const chosen = this._activeCategory;
        if (!this._categories().some(({ value }) => value === chosen)) {
            this._activeCategory = undefined;
        }

        this._updateGroupedDevices(changedProperties);
        // The found rows are copies too, so a tick rebuilds them like the groups.
        if (['devices', '_groupedDevices', '_searchText', 'historyRevision'].some((name) => changedProperties.has(name))) {
            this._foundDevices = searchDevices(this._listedDevices(), this._searchText ?? '');
        }
    }

    disconnectedCallback(): void {
        super.disconnectedCallback();
        // Home Assistant can put the same card back.
        this._searchText = undefined;
    }

    /** The devices as grouped, or as they are without a grouping. */
    private _listedDevices(): TreeItem[] {
        return this._groupedDevices ?? this.devices ?? [];
    }

    private _updateGroupedDevices(changedProperties: Map<string, any>): void {
        const cat = this._activeCategory;
        if (!cat) {
            if (this._groupedDevices !== undefined) {
                this._groupedDevices = undefined;
                this._groupedKey = undefined;
            }
            return;
        }

        const devices = this.devices || [];
        // The revision is part of the key because the group items hold *copies* of
        // their children's histories: a tick mutates the children in place and the
        // aggregate would otherwise keep painting the bucket it was built from.
        const key = `${devices.length}|${this.showOthersGroup}|${this.showEmptyGroups}|${this.historyRevision ?? 0}`;

        const inputsChanged =
            changedProperties.has('devices') ||
            changedProperties.has('_activeCategory') ||
            changedProperties.has('uiConfig') ||
            changedProperties.has('showEmptyGroups') ||
            changedProperties.has('showOthersGroup') ||
            ((cat === BY_AREA || cat === BY_BOX) && changedProperties.has('hass') && changedProperties.get('hass')?.areas !== this.hass.areas) ||
            this._groupedKey !== key;

        if (!inputsChanged) return;

        this._groupedDevices = cat === BY_MODE ? this._groupByMode(devices)
            : cat === BY_AREA ? this._groupByArea(devices)
            : cat === BY_BOX ? this._groupByBox(devices)
                : this._groupByGrouping(devices, cat);
        this._groupedKey = key;
    }

    static get styles() {
        return css`
            .house-section {
                /* Everything in this section is a breakdown of the house box, so
                   it carries the house tint. The rows are untyped items and set
                   no --device-tint of their own, so helman-tree-item's fallback
                   inherits this one — custom properties cross shadow boundaries.
                   Tint only: the glow stays on the top-level boxes. */
                --device-tint: ${unsafeCSS(nodeAccentColor('house'))};
                border: 1px solid var(--ha-card-border-color, var(--divider-color, #444));
                border-radius: 10px;
                padding-left: 6px;
                padding-right: 6px;
                padding-bottom: 6px;
                margin-top: 0px;
            }
            .categories-row {
                display: flex;
                align-items: center;
                flex-wrap: wrap;
                gap: 6px;
                padding-top: 6px;
                padding-bottom: 6px;
                margin: 0;
                justify-content: flex-end;
            }
            .categories-title {
                font-size: 0.8rem;
                color: var(--secondary-text-color);
                opacity: 0.9;
            }
            .chips {
                display: flex;
                flex-wrap: wrap;
                justify-content: flex-end;
                gap: 6px;
            }
            /* On the left of the row; the grouping chips stay right. */
            .list-tools {
                display: flex;
                align-items: center;
                gap: 6px;
                margin-right: auto;
            }
            .search-field {
                flex: 1 1 200px;
                min-width: 0;
                box-sizing: border-box;
                display: flex;
                align-items: center;
                gap: 8px;
                padding-left: 13px;
                border: 1px solid var(--primary-color);
                border-radius: 999px;
                background: var(--card-background-color, #1c1c1c);
                color: var(--secondary-text-color);
            }
            .search-field input {
                flex: 1;
                min-width: 0;
                padding: 5px 0;
                border: none;
                outline: none;
                background: none;
                color: var(--primary-text-color);
                font-family: inherit;
                /* iOS zooms in on a field with a smaller text. */
                font-size: 16px;
            }
            .search-close {
                appearance: none;
                border: none;
                background: none;
                color: inherit;
                padding: 5px 13px;
                cursor: pointer;
            }
            .search-close:hover {
                color: var(--primary-text-color);
            }
            .search-field ha-icon, .search-open ha-icon {
                --mdc-icon-size: 18px;
                display: flex;
            }
            .no-match {
                padding: 20px 6px;
                text-align: center;
                color: var(--secondary-text-color);
                overflow-wrap: anywhere;
            }
            button.chip, button.search-open {
                appearance: none;
                border: 1px solid var(--ha-card-border-color, var(--divider-color, #444));
                background: var(--card-background-color, #1c1c1c);
                color: var(--secondary-text-color);
                border-radius: 999px;
                padding: 4px 10px;
                font-size: 0.75rem;
                cursor: pointer;
                transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
            }
            button.search-open {
                padding: 1px 13px;
            }
            button.chip:hover, button.search-open:hover {
                border-color: var(--primary-color);
                color: var(--primary-text-color);
            }
            button.chip.active {
                background: var(--primary-color);
                color: var(--text-primary-color, #fff);
                border-color: var(--primary-color);
            }
        `;
    }

    private _getGroupings(): DeviceGrouping[] {
        return this.uiConfig?.device_groupings ?? [];
    }

    private _getBoxes(): DistributionBox[] {
        return this.uiConfig?.distribution_boxes ?? [];
    }

    /** The Group by chips, in order. */
    private _categories(): { value: Category; name: string }[] {
        const categories: { value: Category; name: string }[] = this._getGroupings().map(({ id, name }) => ({ value: id, name }));
        if (this._hasModeDevices) categories.unshift({ value: BY_MODE, name: this._localize?.('house_section.modes') ?? 'Modes' });
        if (this._hasAreas) categories.push({ value: BY_AREA, name: this._localize?.('house_section.areas') ?? 'Areas' });
        if (this._getBoxes().length > 0) {
            categories.push({ value: BY_BOX, name: this._localize?.('house_section.distribution_boxes') ?? 'Distribution boxes' });
        }
        return categories;
    }

    private _houseModes() {
        return this._localize ? deviceModes(this.devices[0]?.houseNode, this.hass, this._localize) : [];
    }

    private _groupByGrouping(devices: TreeItem[], groupingId: string): TreeItem[] {
        const grouping = this._getGroupings().find((g) => g.id === groupingId)!;
        const groups = new Map<string, TreeItem>();
        for (const { id, name, short_name } of grouping.groups) {
            const group = this._groupItem(`group:${groupingId}:${id}`, `${name} (${short_name})`, 'group');
            group.groupingId = groupingId;
            group.groupId = id;
            groups.set(id, group);
        }
        const others = this._othersItem(`others:${groupingId}`);
        others.groupingId = groupingId;
        for (const { item, group } of this._filed(devices, (item) => item.groups?.[groupingId])) {
            (groups.get(group ?? '') ?? others).children.push(item);
        }
        return this._listedGroups([...groups.values()], others);
    }

    /**
     * Every top-level device and every descendant lifted out of its parent, as
     * filed under the group named beside it.
     */
    private _filed(devices: TreeItem[], ownGroup: OwnGroup): { item: TreeItem; group: string | null }[] {
        // Members still to file, with the group each is filed under: its own,
        // else it stays nested with its parent. A lifted descendant joins the
        // queue and is filed, with its own subtree, like a top-level device.
        const queue = devices
            .filter((dev) => !dev.isUnmeasured)
            .map((dev) => ({ item: dev, group: ownGroup(dev) || null }));
        for (let index = 0; index < queue.length; index++) {
            const { item, group } = queue[index];
            const { item: filed, lifted } = this._withoutLifted(item, group, ownGroup);
            queue.push(...lifted);
            queue[index] = { item: filed, group };
        }
        return queue;
    }

    /**
     * The device tree cut down to each area, to the devices shared between areas
     * and to those in none. A device's own part counts in one of them, so every
     * watt counts once, and each row draws what it adds to the group it is in.
     */
    private _groupByArea(devices: TreeItem[]): TreeItem[] {
        const t = this._localize!;
        // As in the other groupings, without the house's own untracked row.
        const house = devices.filter((dev) => !dev.isUnmeasured);
        const ownParts = this._ownParts(house);
        // Those no device serves too, for the card's empty groups option.
        const areaIds = new Set([...Object.keys(this.hass.areas ?? {}), ...house.flatMap((dev) => dev.areaIds)]);
        const groups = [...areaIds].map((areaId) => {
            const group = this._groupItem(`area:${areaId}`, areaName(this.hass, areaId), 'group');
            group.icon = this.hass.areas?.[areaId]?.icon ?? undefined;
            group.children = this._cutToGroup(house, ownParts, group.id, areaId);
            return group;
        });
        const shared = this._groupItem(SHARED_AREAS, t('house_section.areas_shared'), 'group');
        shared.icon = 'mdi:share-variant-outline';
        shared.children = this._cutToGroup(house, ownParts, shared.id);
        // Not an area of the house, so listed only while it has a device.
        if (shared.children.length > 0) groups.push(shared);
        const others = this._othersItem(NO_AREA, t('house_section.areas_none'));
        others.children = this._cutToGroup(house, ownParts, others.id);
        return this._listedGroups(groups, others);
    }

    /**
     * The part of its reading no other device accounts for, by device: a childless
     * device itself, or a parent's reading less what its children account for. It
     * counts in the sums only, so they follow the meters at once; the parent's
     * untracked row shows what Helman publishes, which is rounded and smoothed. A
     * parent without a power sensor has no such row and no such part.
     */
    private _ownParts(devices: TreeItem[]): Map<TreeItem, Readings> {
        const ownParts = new Map<TreeItem, Readings>();
        const accountFor = (item: TreeItem): Readings => {
            const parts = item.children.filter((child) => !child.isUnmeasured).map(accountFor);
            if (parts.length === 0) {
                ownParts.set(item, item);
                return item;
            }
            if (item.children.some((child) => child.isUnmeasured)) {
                const rest = restOf(item, parts);
                ownParts.set(item, rest);
                parts.push(rest);
            }
            return sumOf(parts);
        };
        devices.forEach(accountFor);
        return ownParts;
    }

    /**
     * Copies of the devices listed in a group: those that serve its area, those
     * whose own part counts in it, and every parent above one. Each has the power
     * and history of its own part, if that counts here, and of the devices under
     * it. A parent's untracked row is listed where its own part counts, as it is in
     * the tree, so it can differ from that part.
     */
    private _cutToGroup(devices: TreeItem[], ownParts: Map<TreeItem, Readings>, groupId: string, areaId?: string): TreeItem[] {
        return devices.flatMap((device) => {
            // A parent serves its children's areas too, so nothing under it does either.
            if (areaId !== undefined && !device.areaIds.includes(areaId)) return [];
            const rows = this._cutToGroup(device.children.filter((child) => !child.isUnmeasured), ownParts, groupId, areaId);
            const ownPart = areaPlace(device) === groupId ? ownParts.get(device) : undefined;
            if (areaId === undefined && !ownPart && rows.length === 0) return [];
            const copy = copyOf(device);
            copy.children = rows;
            if (ownPart !== device) {
                Object.assign(copy, sumOf(ownPart ? [...rows, ownPart] : rows));
                if (ownPart) copy.children = [...rows, ...device.children.filter((child) => child.isUnmeasured)];
            }
            copy.sortChildrenByPower = true;
            copy.totalPower = device.powerValue ?? 0;
            copy.isShared = device.areaIds.length > 1;
            copy.note = this._areasNote(device.areaIds.filter((id) => id !== areaId), groupId);
            return [copy];
        });
    }

    /** The areas a row's device serves besides the group's own: by name up to two, else how many. */
    private _areasNote(areaIds: string[], groupId: string): string | undefined {
        if (areaIds.length === 0) return undefined;
        const t = this._localize!;
        const isShared = groupId === SHARED_AREAS;
        if (areaIds.length > 2) {
            return t(isShared ? 'house_section.areas_serves_count' : 'house_section.areas_also_in_count', { count: areaIds.length });
        }
        const areas = areaIds.map((id) => areaName(this.hass, id)).join(', ');
        return isShared ? areas : t('house_section.areas_also_in', { areas });
    }

    /**
     * Files a device under every mode that turns it off. Its children stay with
     * it whatever their own modes, so the items are the shared ones, with their
     * full power. Others has the top-level devices no mode turns off, without
     * the descendants one does.
     */
    private _groupByMode(devices: TreeItem[]): TreeItem[] {
        const modes = this._houseModes();
        const groups = modes.map(({ id, name, icon }) => {
            const group = this._groupItem(`mode:${id}`, name, 'group');
            group.houseModeId = id;
            group.houseNode = devices[0].houseNode;
            group.icon = icon;
            group.children = devicesOffIn(devices, id);
            return group;
        });
        const others = this._othersItem('mode-others');
        const ownMode: OwnGroup = (item) => modes.find(({ id }) => item.offInModes.includes(id))?.id;
        others.children = devices
            .filter((dev) => !dev.isUnmeasured && !ownMode(dev))
            .map((dev) => this._withoutLifted(dev, null, ownMode).item);
        return this._listedGroups(groups, others);
    }

    /**
     * Every top-level device, whole, under the box its breaker sits in, so each
     * watt counts once. A box is followed by the ones it feeds.
     */
    private _groupByBox(devices: TreeItem[]): TreeItem[] {
        const t = this._localize!;
        const groups = new Map(inChainOrder(this._getBoxes()).map(({ box }) =>
            [box.id, this._groupItem(`box:${box.id}`, distributionBoxName(box, this.hass, t), 'group')]));
        const others = this._othersItem('box-others', t('house_section.no_distribution_box'));
        for (const device of devices.filter((dev) => !dev.isUnmeasured)) {
            (groups.get(device.distributionBoxId ?? '') ?? others).children.push(withReading(device));
        }
        return this._listedGroups([...groups.values()], others);
    }

    private _groupItem(id: string, name: string, virtualType: 'group' | 'others'): TreeItem {
        const item = new TreeItem(id, name, null, null, this.historyBuckets);
        item.virtualType = virtualType;
        item.children_full_width = true;
        item.sortChildrenByPower = true;
        return item;
    }

    private _othersItem(id: string, name = this._localize?.('house_section.others') ?? 'Others'): TreeItem {
        return this._groupItem(id, name, 'others');
    }

    /** The groups the card's options let through, with their members' total. */
    private _listedGroups(groups: TreeItem[], others: TreeItem): TreeItem[] {
        const listed = groups.filter((group) => group.children.length > 0 || this.showEmptyGroups);
        if (this.showOthersGroup && others.children.length > 0) listed.push(others);
        for (const group of listed) Object.assign(group, sumOf(group.children));
        return listed;
    }

    /**
     * The item as filed under `group`, and the descendants lifted out of it.
     * A descendant is filed under its own group, else it stays nested with its
     * parent; one filed under a different group than its parent's is lifted,
     * with its subtree and that group; every ancestor up to `item` is then
     * a copy without it and without its power, so no watt is counted twice. The
     * shared items are never mutated: the plain view and the history engine hold
     * them. The unmeasured remainder is never lifted.
     */
    private _withoutLifted(
        item: TreeItem,
        group: string | null,
        ownGroup: OwnGroup,
    ): { item: TreeItem; lifted: { item: TreeItem; group: string | null }[] } {
        const lifted: { item: TreeItem; group: string | null }[] = [];
        const children: TreeItem[] = [];
        for (const child of item.children ?? []) {
            const childGroup = child.isUnmeasured ? group : ownGroup(child) || group;
            if (childGroup !== group) {
                lifted.push({ item: child, group: childGroup });
                continue;
            }
            const kept = this._withoutLifted(child, group, ownGroup);
            children.push(kept.item);
            lifted.push(...kept.lifted);
        }
        if (lifted.length === 0) return { item, lifted };
        const copy = Object.assign(copyOf(item), restOf(item, lifted.map(({ item: l }) => l)));
        copy.children = children;
        return { item: copy, lifted };
    }

    /** Rendered at once, because iOS opens the keyboard only for a focus made within the tap. */
    private _setSearch(text: string | undefined, focus: string): void {
        this._searchText = text;
        this.performUpdate();
        this.renderRoot.querySelector<HTMLElement>(focus)?.focus();
    }

    private _closeSearch(): void {
        this._setSearch(undefined, '.search-open');
    }

    private _onRowKeydown(event: KeyboardEvent): void {
        if (event.key !== 'Escape' || this._searchText === undefined) return;
        event.stopPropagation();
        this._closeSearch();
    }

    private _renderSearchField() {
        return html`
            <div class="search-field">
                <ha-icon icon="mdi:magnify"></ha-icon>
                <input type="text" autocomplete="off" spellcheck="false"
                    placeholder=${this._localize?.('house_section.search') ?? ''}
                    aria-label=${this._localize?.('house_section.search') ?? ''}
                    .value=${this._searchText}
                    @input=${(event: Event) => { this._searchText = (event.target as HTMLInputElement).value; }} />
                <button class="search-close" aria-label=${this._localize?.('house_section.search_close') ?? ''}
                    @click=${this._closeSearch}><ha-icon icon="mdi:close"></ha-icon></button>
            </div>
        `;
    }

    /** The normal list is hidden and not removed while searching: only its rows know which of them are open. */
    private _renderList(devices: TreeItem[], showTop: number, className: string, hidden = false) {
        return html`
            <helman-tree-item-list
                class=${className}
                ?hidden=${hidden}
                .hass=${this.hass}
                .devices=${devices}
                .historyBuckets=${this.historyBuckets}
                .historyRevision=${this.historyRevision}
                .currentParentPower=${this.currentParentPower}
                .parentPowerHistory=${this.parentPowerHistory}
                .devices_full_width=${this.devices_full_width}
                .sortChildrenByPower=${this.sortChildrenByPower && this._activeCategory !== BY_BOX}
                .show_only_top_children=${showTop}
            ></helman-tree-item-list>
        `;
    }

    render() {
        const filtered = this.devices || [];
        const chips = this._categories();
        const activeCat = this._activeCategory;
        const found = this._foundDevices;
        const showTop = activeCat ? 0 : (this._showAll ? 0 : this.initial_show_only_top_children);
        const hasDevices = filtered.some((device) => !device.isUnmeasured);

        const canToggleShowAll = !activeCat
            && this.initial_show_only_top_children > 0
            && filtered.length > this.initial_show_only_top_children;

        return html`
            <div class="house-section">
                ${hasDevices || chips.length > 0 || this._searchText !== undefined ? html`
                    <div class="categories-row" @keydown=${this._onRowKeydown}>
                        ${this._searchText !== undefined ? this._renderSearchField() : html`
                            <div class="list-tools">
                                ${hasDevices ? html`
                                    <button class="search-open" aria-label=${this._localize?.('house_section.search') ?? ''}
                                        @click=${() => this._setSearch('', 'input')}><ha-icon icon="mdi:magnify"></ha-icon></button>
                                ` : nothing}
                                ${canToggleShowAll ? html`
                                    <button class="chip show-toggle"
                                        @click=${() => { this._showAll = !this._showAll; }}>
                                        ${this._showAll
                                            ? (this._localize?.('house_section.show_less') ?? 'Méně')
                                            : (this._localize?.('house_section.show_more') ?? 'Více')}
                                    </button>
                                ` : nothing}
                            </div>
                        `}
                        ${chips.length > 0 ? html`
                            <div class="categories-title">${this._localize?.('house_section.group_by') ?? 'Group by'}</div>
                            <div class="chips">
                                ${chips.map(({ value, name }) => {
                                    const active = activeCat === value;
                                    return html`<button class="chip ${active ? 'active' : ''}"
                                        @click=${() => { this._activeCategory = active ? undefined : value; }}>${name}</button>`;
                                })}
                            </div>
                        ` : nothing}
                    </div>
                ` : nothing}

                ${this._renderList(this._listedDevices(), showTop, 'devices', found !== undefined)}
                ${found === undefined ? nothing : found.length > 0 ? this._renderList(found, 0, 'found') : html`
                    <div class="no-match">${this._localize?.('house_section.search_none', { text: this._searchText!.trim() })}</div>
                `}
            </div>
        `;
    }
}
