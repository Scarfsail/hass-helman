import type { DevicePhase, HouseModeOption, RoomCircuit, SignedPower, ValueType } from "../../helman-api";
import type { ValueKind } from "../format";

export class TreeItem {
    constructor(id: string, name: string, powerSensorId: string | null, switchEntityId: string | null, historyBuckets: number) {
        this.id = id;
        this.name = name;
        this.powerSensorId = powerSensorId;
        this.switchEntityId = switchEntityId;
        this.children = [];
        this.childrenCollapsed = true;
        this.historyBuckets = historyBuckets;
        this.powerHistory = [];
        this.valueType = 'default';
        this.isSource = false;
        this.icon = undefined;
    }

    public id: string;
    public name: string;
    public powerSensorId: string | null;
    public switchEntityId: string | null;
    public children: TreeItem[];
    public powerValue?: number;
    public childrenCollapsed?: boolean;
    public hideChildren?: boolean; // Indicates if children should be hidden in the UI
    public hideChildrenIndicator?: boolean; // Indicates if a button to show/hide children should be displayed
    public powerHistory: number[] = [];
    public historyBuckets: number;
    public isUnmeasured: boolean = false; // Indicates if this item represents unmeasured power
    public isEstimated?: boolean; // A meterless child's share of its parent's power, not a reading
    // A shiftable house consumer — a configured deferrable controllable. Paints the
    // box in the shared lighter house shade; a property of the device, not of when
    // it happened to run.
    public deferrable?: boolean;
    // The controllables this device is — the ids the schedule keys their
    // assignments by. It is what lets a box say what is planned for the
    // appliance right now; `id` is only its energy statistic.
    public controllableIds?: string[];
    public applianceKind?: string | null;
    // The climate entity the device configures, for its Control tab's more-info.
    public climateEntityId: string | null = null;
    // The cover entity the device configures, for its Control tab's cover control.
    public coverEntityId: string | null = null;
    // The device's own energy meter, for the detail dialog's energy tiles.
    public energyEntityId?: string;
    // What locates this box's device in the config: its energy entity (a
    // meterless child's share-energy sensor). Set only on config devices; its
    // presence is what makes a name click open the device detail.
    public deviceKey?: string;
    public valueType: ValueType;

    public sourcePowerHistory?: { [sourceName: string]: { power: number; color: string } }[];
    public isSource: boolean;
    public sourceType?: string | null;
    public ratioSensorId?: string;
    public icon?: string;
    public sortChildrenByPower?: boolean;
    // What the cards read off an energy node, resolved by the backend
    // (`EnergyNodeFields`); null on every item a field does not apply to.
    public power: SignedPower | null = null;
    public maxPowerW: number | null = null;
    public socEntityId: string | null = null;
    public minSocEntityId: string | null = null;
    public maxSocEntityId: string | null = null;
    public remainingEnergyEntityId: string | null = null;
    public todayEnergyEntityId: string | null = null;
    public todayImportEntityId: string | null = null;
    public todayExportEntityId: string | null = null;
    public houseModeEntityId: string | null = null;
    public houseModes: HouseModeOption[] | null = null;
    public houseModeDevicesEntityId: string | null = null;
    public snowCoverEntityId: string | null = null;
    // What powerValue/powerHistory carry. The power card reads live sensors and
    // leaves this at watts; the solar inspector builds items from a past slot's
    // energy and sets "energy" so the box is labelled in Wh.
    public valueKind?: ValueKind;
    public compact?: boolean; // Indicates if the device should be displayed in a compact mode
    public children_full_width?: boolean; // Indicates if the device should take full width in the UI
    public show_additional_info?: boolean; // Indicates if additional info should be shown in the UI
    public groupBadgeTexts?: string[]; // Short names of the device's groups, in grouping order
    public groups?: Record<string, string>; // The device's own group per grouping: grouping id -> group id
    public deviceId: string | null = null; // The device's config id
    public offInModes: string[] = []; // The house modes the device is off in; empty when no mode switches it
    public areaIds: string[] = []; // The areas the device serves: its own, the user's additions and its children's
    public derivedAreaIds: string[] = []; // Those it serves without the user's additions
    public countedAreaId: string | null = null; // The one area its own consumption counts in
    public houseNode?: TreeItem; // The house a device hangs under, for the modes and their state
    public phase?: DevicePhase | null; // The house phase the device is wired to, its own; null when unassigned
    public distributionBoxId: string | null = null; // The box a top-level device's breaker sits in
    public isBreaker: boolean = false; // Its switch cuts the power to everything behind it
    public roomCircuit: RoomCircuit[] = []; // What that breaker powers in the areas it serves
    // Virtual grouping metadata
    public displayName?: string; // Optional display name override (e.g., "Group (short name)")
    public virtualType?: 'group' | 'others';
    public groupingId?: string; // The grouping this group item belongs to
    public groupId?: string; // The group within that grouping
    public houseModeId?: string; // The house mode whose devices this group item lists
    public note?: string; // A second line under the name, set by the grouping that lists the item
    // Set only on a row of the Areas view, whose power is what the device adds to that group
    public totalPower?: number; // The device's own reading
    public isShared?: boolean; // The device serves two or more areas
    // Set only on a row the device search lists
    public nameMatches?: [start: number, end: number][]; // The parts of the shown name to highlight
    public hasMatchUnder?: boolean; // Something under the row matches, so it starts open

    // Derived-color caches; invalidated by reference comparison against the latest bucket
    public _cachedDominantBucketRef?: object;
    public _cachedDominantColor?: string;
}

/** Whether a item earns a row at all.
 *
 * An unmeasured item is a remainder, so below 1 W there is nothing left to
 * report and it is dropped. Callers that limit how many rows they show must ask
 * this BEFORE they take their top N — a hidden item that keeps its slot renders
 * as a hole where a real device could have gone.
 */
export function isItemVisible(item: TreeItem): boolean {
    if (!item.isUnmeasured) return true;
    return item.powerValue !== undefined && item.powerValue >= 1;
}
