import { LitElement, css, html, nothing, unsafeCSS } from "lit-element";
import { nodeAccentColor } from "../color-utils";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { TreeItem } from "../shared/data/tree-item";
import { HistoryEngine } from "../shared/data/history-engine";
import "./tree-item-list";
import type { DeviceGrouping, HelmanUiConfig } from "../helman-api";
import { fillTemplate, getLocalizeFunction, LocalizeFunction } from "../localize/localize";
import { areaName } from "../shared/areas";
import { formatPower } from "../shared/format";
import { deviceModes } from "../shared/house-modes";

/** The choice of the Modes chip. Not a string: a grouping may have any id, `modes` included. */
const BY_MODE = Symbol("modes");
/** The choice of the Areas chip, likewise. */
const BY_AREA = Symbol("areas");
/** What the devices can be grouped by: a grouping's id, the house modes or the areas. */
type Category = string | typeof BY_MODE | typeof BY_AREA;

/** What an item itself is filed under, if anything. */
type OwnGroup = (item: TreeItem) => string | undefined;

/** The devices a mode turns off, each with its whole subtree. */
function devicesOffIn(devices: TreeItem[], modeId: string): TreeItem[] {
    return devices.flatMap((device) => device.offInModes.includes(modeId) ? [device] : devicesOffIn(device.children, modeId));
}

/**
 * Where a device's own consumption counts. Never empty, so no child inherits its
 * parent's place; a shared one names its areas, so a shared child stays nested
 * only when it serves exactly its parent's.
 */
const areaPlace: OwnGroup = ({ areaIds, countedAreaId }) =>
    countedAreaId !== null ? `area:${countedAreaId}`
        : areaIds.length > 1 ? `shared:${[...areaIds].sort().join(",")}`
            : "none";

/** A copy of a shared item for a grouped view. It is rebuilt every tick; expanding it must stick to the shared item. */
function copyOf(item: TreeItem): TreeItem {
    const copy: TreeItem = Object.assign(Object.create(TreeItem.prototype), item);
    Object.defineProperty(copy, 'childrenCollapsed', {
        get: () => item.childrenCollapsed,
        set: (collapsed: boolean) => { item.childrenCollapsed = collapsed; },
    });
    return copy;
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
            (cat === BY_AREA && changedProperties.has('hass') && changedProperties.get('hass')?.areas !== this.hass.areas) ||
            this._groupedKey !== key;

        if (!inputsChanged) return;

        this._groupedDevices = cat === BY_MODE ? this._groupByMode(devices)
            : cat === BY_AREA ? this._groupByArea(devices)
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
            button.chip {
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
            button.chip:hover {
                border-color: var(--primary-color);
                color: var(--primary-text-color);
            }
            button.chip.show-toggle {
                /* Sits on the left of the row; the grouping chips stay right. */
                margin-right: auto;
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

    /** The Group by chips, in order. */
    private _categories(): { value: Category; name: string }[] {
        const categories: { value: Category; name: string }[] = this._getGroupings().map(({ id, name }) => ({ value: id, name }));
        if (this._hasModeDevices) categories.unshift({ value: BY_MODE, name: this._localize?.('house_section.modes') ?? 'Modes' });
        if (this._hasAreas) categories.push({ value: BY_AREA, name: this._localize?.('house_section.areas') ?? 'Areas' });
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
     * Files a device under the area its own consumption counts in, else under
     * Shared between areas or No area, so every watt counts once. In each other
     * area it serves it is listed as a reference: a muted copy the area's total
     * leaves out, saying where it counts instead. So is a parent that stayed in its
     * own parent elsewhere, when a device under it is listed in the area. Each
     * group then shows its rows as the tree they form.
     */
    private _groupByArea(devices: TreeItem[]): TreeItem[] {
        const t = this._localize!;
        const groups = new Map<string, TreeItem>();
        const areaGroup = (areaId: string): TreeItem => {
            let group = groups.get(areaId);
            if (!group) {
                group = this._groupItem(`area:${areaId}`, areaName(this.hass, areaId), 'group');
                group.icon = this.hass.areas?.[areaId]?.icon ?? undefined;
                groups.set(areaId, group);
            }
            return group;
        };
        // Those no device serves too, for the card's empty groups option.
        Object.keys(this.hass.areas ?? {}).forEach(areaGroup);
        const shared = this._groupItem('areas-shared', t('house_section.areas_shared'), 'group');
        const others = this._othersItem('areas-others', t('house_section.areas_none'));
        const names = (ids: string[]) => ids.map((id) => areaName(this.hass, id)).join(', ');
        const isShared = ({ areaIds, countedAreaId }: TreeItem) => countedAreaId === null && areaIds.length > 1;
        const addReference = (item: TreeItem, areaId: string): void => {
            const reference = copyOf(item);
            reference.isReference = true;
            reference.children = [];
            // Its history would be drawn on the scale of a total it is no part of.
            reference.powerHistory = [];
            reference.sourcePowerHistory = undefined;
            reference.note = isShared(item)
                ? fillTemplate(t('house_section.areas_shared_with'), { areas: names(item.areaIds.filter((id) => id !== areaId)) })
                : item.countedAreaId !== null
                    ? fillTemplate(t('house_section.areas_counted_in'), { area: names([item.countedAreaId]) })
                    : t('house_section.areas_not_counted');
            areaGroup(areaId).children.push(reference);
        };
        const filed = this._filed(devices, areaPlace).map(({ item }) => item);
        const filedIds = new Set(filed.map(({ id }) => id));
        // Every device less what was lifted out of it, whether filed or kept in its parent.
        const rests = new Map(HistoryEngine.walkTree(filed).map((item) => [item.id, item]));
        const parents = new Map<string, TreeItem>();
        for (const parent of HistoryEngine.walkTree(devices)) {
            for (const child of parent.children) parents.set(child.id, parent);
        }
        const keptReferences = new Set<string>();
        const sharedPower = new Map<string, number>();
        for (const item of filed) {
            const { areaIds, countedAreaId } = item;
            const member = copyOf(item);
            if (isShared(item)) member.note = names(areaIds);
            (isShared(item) ? shared : countedAreaId !== null ? areaGroup(countedAreaId) : others).children.push(member);
            for (const areaId of areaIds) {
                if (areaId !== countedAreaId) addReference(item, areaId);
                if (isShared(item)) sharedPower.set(areaId, (sharedPower.get(areaId) ?? 0) + (item.powerValue ?? 0));
                // The parents kept in their own, up to one with a row here. Their power is part
                // of the row they are kept in, so the shared sum leaves them out.
                for (let parent = parents.get(item.id); parent && !filedIds.has(parent.id) && parent.countedAreaId !== areaId; parent = parents.get(parent.id)) {
                    const key = `${areaId}|${parent.id}`;
                    if (keptReferences.has(key)) break;
                    keptReferences.add(key);
                    addReference(rests.get(parent.id)!, areaId);
                }
            }
        }
        for (const [areaId, watts] of sharedPower) {
            areaGroup(areaId).note = fillTemplate(t('house_section.areas_plus_shared'), { power: formatPower(watts).display });
        }
        // Not an area of the house, so listed only while it has a device.
        const listed = this._listedGroups([...groups.values(), ...(shared.children.length > 0 ? [shared] : [])], others);
        this._nestRows(listed, parents);
        return listed;
    }

    /**
     * Moves every row of a group under its nearest ancestor that has a row in the
     * group too; `parents` has each device's own parent by the device's id. The
     * group's totals are summed before, over the flat rows. Only copies are
     * changed: a filed row is one, and so is every ancestor a row was lifted out of.
     */
    private _nestRows(groups: TreeItem[], parents: Map<string, TreeItem>): void {
        for (const group of groups) {
            const rows = new Map(HistoryEngine.walkTree(group.children).map((row) => [row.id, row]));
            const shareOf = { power: group.powerValue ?? 0, maxPower: Math.max(0, ...group.powerHistory) };
            group.children = group.children.filter((row) => {
                let parent = parents.get(row.id);
                while (parent && !rows.has(parent.id)) parent = parents.get(parent.id);
                if (!parent) return true;
                const host = rows.get(parent.id)!;
                host.children.push(row);
                host.sortChildrenByPower = true;
                row.shareOf = shareOf;
                return false;
            });
        }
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

    /** The groups the card's options let through, with their members' total, references left out. */
    private _listedGroups(groups: TreeItem[], others: TreeItem): TreeItem[] {
        // Aggregate power for groups
        const aggregateGroup = (group: TreeItem) => {
            const children = group.children.filter((child) => !child.isReference);
            group.powerValue = children.reduce((sum, c) => sum + (c.powerValue || 0), 0);
            // History aggregation, over the longest member series. Every series
            // ends at the newest bucket, so a shorter one is aligned from the end.
            const len = Math.max(0, ...children.map((c) => c.powerHistory?.length ?? 0));
            if (len > 0) {
                group.powerHistory = Array(len).fill(0);
                group.sourcePowerHistory = Array.from({ length: len }, () => ({}));
                for (const c of children) {
                    const offset = len - (c.powerHistory?.length ?? 0);
                    c.powerHistory?.forEach((power, i) => {
                        group.powerHistory[i + offset] += power || 0;
                    });
                    const sourceOffset = len - (c.sourcePowerHistory?.length ?? 0);
                    c.sourcePowerHistory?.forEach((src, i) => {
                        const bucket = group.sourcePowerHistory![i + sourceOffset];
                        if (!src || !bucket) return;
                        for (const sName in src) {
                            if (!bucket[sName]) {
                                bucket[sName] = { power: 0, color: src[sName].color };
                            }
                            bucket[sName].power += src[sName].power;
                        }
                    });
                }
            } else {
                group.powerHistory = [];
            }
        };
        const listed = groups.filter((group) => group.children.length > 0 || this.showEmptyGroups);
        if (this.showOthersGroup && others.children.length > 0) listed.push(others);
        listed.forEach(aggregateGroup);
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
        // Summed once per copy. Histories are aligned from their newest end, as
        // history-engine does: a series that started later is shorter.
        const history = item.powerHistory ?? [];
        const sources = item.sourcePowerHistory;
        const takenPower = lifted.reduce((sum, { item: l }) => sum + (l.powerValue ?? 0), 0);
        const takenHistory = history.map(() => 0);
        const takenSources = (sources ?? []).map((): { [sourceName: string]: number } => ({}));
        for (const { item: l } of lifted) {
            const offset = (l.powerHistory?.length ?? 0) - history.length;
            history.forEach((_, i) => {
                takenHistory[i] += l.powerHistory?.[i + offset] ?? 0;
            });
            const sourceOffset = (l.sourcePowerHistory?.length ?? 0) - takenSources.length;
            takenSources.forEach((taken, i) => {
                const bucket = l.sourcePowerHistory?.[i + sourceOffset];
                for (const name in bucket) taken[name] = (taken[name] ?? 0) + bucket[name].power;
            });
        }
        const copy = copyOf(item);
        copy.children = children;
        copy.powerValue = Math.max(0, (item.powerValue ?? 0) - takenPower);
        copy.powerHistory = history.map((power, i) => Math.max(0, power - takenHistory[i]));
        copy.sourcePowerHistory = sources?.map((bucket, i) => {
            const rest: { [sourceName: string]: { power: number; color: string } } = {};
            for (const name in bucket) {
                rest[name] = {
                    power: Math.max(0, bucket[name].power - (takenSources[i][name] ?? 0)),
                    color: bucket[name].color,
                };
            }
            return rest;
        });
        return { item: copy, lifted };
    }

    render() {
    const filtered = this.devices || [];
        const chips = this._categories();
        const activeCat = this._activeCategory;
        const devicesToShow = activeCat ? (this._groupedDevices ?? filtered) : filtered;
    const showTop = activeCat ? 0 : (this._showAll ? 0 : this.initial_show_only_top_children);

        const canToggleShowAll = !activeCat
            && this.initial_show_only_top_children > 0
            && filtered.length > this.initial_show_only_top_children;

        return html`
            <div class="house-section">
                ${canToggleShowAll || chips.length > 0 ? html`
                    <div class="categories-row">
                        ${canToggleShowAll ? html`
                            <button class="chip show-toggle"
                                @click=${() => { this._showAll = !this._showAll; }}>
                                ${this._showAll
                                    ? (this._localize?.('house_section.show_less') ?? 'Méně')
                                    : (this._localize?.('house_section.show_more') ?? 'Více')}
                            </button>
                        ` : nothing}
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

                <helman-tree-item-list
                    .hass=${this.hass}
                    .devices=${devicesToShow}
                    .historyBuckets=${this.historyBuckets}
                    .historyRevision=${this.historyRevision}
                    .currentParentPower=${this.currentParentPower}
                    .parentPowerHistory=${this.parentPowerHistory}
                    .devices_full_width=${this.devices_full_width}
                    .sortChildrenByPower=${this.sortChildrenByPower}
                    .show_only_top_children=${showTop}
                ></helman-tree-item-list>
            </div>
        `;
    }
}
