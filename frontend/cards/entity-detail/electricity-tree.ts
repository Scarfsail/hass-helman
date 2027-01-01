import type { HomeAssistant } from "../../types/ha";
import type { DistributionBox, HouseModeOption, RoomCircuit, SignedPower } from "../helman-api";
import type { LocalizeFunction } from "../localize/localize";
import { deviceEntityIds } from "../shared/data/device-entities";
import { HistoryEngine } from "../shared/data/history-engine";
import type { TreeItem } from "../shared/data/tree-item";
import { distributionBoxName, inChainOrder } from "../shared/distribution-boxes";
import { houseModeColor, houseModeIcon, houseModeName } from "../shared/house-modes";

/** The way from the supply to every device: structure and entity ids, whose states the consumer reads. */
export interface ElectricityTree {
    /** Raw × sign is consumption; `null` without a house power sensor. */
    housePower: SignedPower | null;
    /** What the house reads beyond `devices`; `null` when Helman has no such sensor. */
    houseUnmeasuredPowerEntityId: string | null;
    houseModeEntityId: string | null;
    /** As Helman itself shows them; `color` is any CSS colour, `var()` included. */
    houseModes: (Pick<HouseModeOption, "id" | "option"> & { name: string; icon: string; color: string })[];
    /** In chain order: a box is followed by the ones it feeds. */
    boxes: (Pick<DistributionBox, "id" | "areaId" | "fedBy" | "backedUp"> & { displayName: string })[];
    devices: ElectricityDevice[];
}

export interface ElectricityDevice {
    id: string;
    name: string;
    icon: string | null;
    /** Everything that is this device, to match elements with. */
    entityIds: string[];
    /** The one to open this device's detail with. */
    detailEntityId: string;
    powerEntityId: string | null;
    /** What the device reads beyond `children`; `null` when Helman has no such sensor. */
    unmeasuredPowerEntityId: string | null;
    /** The power is Helman's estimate, not a reading. */
    isEstimated: boolean;
    switchEntityId: string | null;
    coverEntityId: string | null;
    climateEntityId: string | null;
    areaIds: string[];
    countedAreaId: string | null;
    /** The box of the top-level device, also for the devices under it. */
    boxId: string | null;
    isBreaker: boolean;
    roomCircuit: RoomCircuit[];
    offInModes: string[];
    /** Without the unmeasured rest, which is `unmeasuredPowerEntityId`. */
    children: ElectricityDevice[];
}

const unmeasuredPowerOf = (item: TreeItem | undefined): string | null =>
    item?.children.find((child) => child.isUnmeasured)?.powerSensorId ?? null;

export function buildElectricityTree(
    tree: TreeItem[],
    boxes: readonly DistributionBox[],
    hass: HomeAssistant,
    localize: LocalizeFunction,
): ElectricityTree {
    const items = HistoryEngine.walkTree(tree);
    const house = items.find((item) => item.id === "house");
    const modes = house?.houseModes ?? [];
    // Devices may share a switch, which then opens the first one's detail.
    const owners = new Map<string, number>();
    for (const id of items.flatMap((item) => [...new Set(deviceEntityIds(item))])) owners.set(id, (owners.get(id) ?? 0) + 1);

    const devicesOf = (parent: TreeItem | undefined, boxId?: string | null): ElectricityDevice[] =>
        (parent?.children ?? []).filter((item) => !item.isUnmeasured).map((item) => {
            const entityIds = [...new Set(deviceEntityIds(item))];
            const box = boxId === undefined ? item.distributionBoxId : boxId;
            return {
                id: item.id,
                name: item.name,
                icon: item.icon ?? null,
                entityIds,
                detailEntityId: entityIds.find((id) => owners.get(id) === 1)!,
                powerEntityId: item.powerSensorId,
                unmeasuredPowerEntityId: unmeasuredPowerOf(item),
                isEstimated: item.isEstimated === true,
                switchEntityId: item.switchEntityId,
                coverEntityId: item.coverEntityId,
                climateEntityId: item.climateEntityId,
                areaIds: item.areaIds,
                countedAreaId: item.countedAreaId,
                boxId: box,
                isBreaker: item.isBreaker,
                roomCircuit: item.roomCircuit,
                offInModes: item.offInModes,
                children: devicesOf(item, box),
            };
        });

    return {
        housePower: house?.powerSensorId ? { entityId: house.powerSensorId, sign: house.valueType === "negative" ? -1 : 1 } : null,
        houseUnmeasuredPowerEntityId: unmeasuredPowerOf(house),
        houseModeEntityId: house?.houseModeEntityId ?? null,
        houseModes: modes.map((mode) => ({
            id: mode.id,
            option: mode.option,
            name: houseModeName(modes, mode.id, localize),
            icon: houseModeIcon(mode),
            color: houseModeColor(modes, mode.id),
        })),
        boxes: inChainOrder(boxes).map(({ box }) => ({
            id: box.id,
            displayName: distributionBoxName(box, hass, localize),
            areaId: box.areaId,
            fedBy: box.fedBy,
            backedUp: box.backedUp,
        })),
        devices: devicesOf(house),
    };
}
