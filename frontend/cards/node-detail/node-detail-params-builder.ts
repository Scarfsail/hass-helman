import type { TreeItem } from "../shared/data/tree-item";
import { deviceAncestors } from "./node-detail-utils";
import { liveFlows, type LiveFlows } from "./live-flows";
import type { NodeDetailParams, NodeDetailSectionRequest, NodeDetailTarget } from "./node-detail-types";
import type { EnergyReadings } from "./node-detail-readings";

export interface NodeDetailContext {
    /** The live split the details draw, W; `null` without the readings it needs. */
    flows: LiveFlows | null;
    batteryPower: number;
    /** The battery meter, positive charging; `null` without a reading. */
    batteryPowerReading: number | null;
    /** Solar production as its node carries it, W; `null` without a reading. */
    solarPowerReading: number | null;
    /** Grid power: positive imports, negative exports, W. */
    gridPower: number | null;
    /** The same as the card's grid node shows it: a reading of ≈ 0 while solar or the battery clearly exports reads as that export. */
    gridPowerShown: number | null;
    gridPowerEntityId: string | null;
    housePower: number;
    solarPower: number;
    houseNode: TreeItem | null;
    historyBuckets: number;
    historyBucketDuration: number;
}

/** The live split, W, every flow kept however small; a missing meter reads as 0. */
function splitOf(readings: EnergyReadings): LiveFlows {
    return liveFlows({
        solarPower: readings.solarPowerReading ?? 0,
        housePower: readings.housePower,
        batteryPower: readings.batteryPowerReading ?? 0,
        gridPower: readings.gridPowerSigned ?? 0,
    }, { threshold: false });
}

/**
 * The live split as every detail draws it. Each edge is a residual of the
 * others: without the solar, battery or house reading it is not known,
 * `null`, never a zero.
 */
export function detailFlows(readings: EnergyReadings): LiveFlows | null {
    const known = readings.solarPowerReading !== null && readings.batteryPowerReading !== null && readings.houseReadable;
    return known ? splitOf(readings) : null;
}

/** Build node detail context from energy readings (the only input to readings fields) and options. */
export function buildNodeDetailContext(
    readings: EnergyReadings,
    options: {
        houseNode: TreeItem | null | undefined;
        gridPowerEntityId: string | null;
        historyBuckets: number;
        historyBucketDuration: number;
    },
): NodeDetailContext {
    return {
        flows: detailFlows(readings),
        batteryPower: readings.batteryPower,
        batteryPowerReading: readings.batteryPowerReading,
        solarPowerReading: readings.solarPowerReading,
        gridPower: readings.gridPowerSigned,
        gridPowerShown: readings.gridPowerSigned === null ? null : splitOf(readings).gridPower,
        gridPowerEntityId: options.gridPowerEntityId,
        housePower: readings.housePower,
        solarPower: readings.solarPower,
        houseNode: options.houseNode ?? null,
        historyBuckets: options.historyBuckets,
        historyBucketDuration: options.historyBucketDuration,
    };
}

/** The params of an energy node's detail, or of a device opened from its name, opening on the tab requested. */
export function buildNodeDetailParams(
    context: NodeDetailContext,
    request: NodeDetailTarget,
    sectionRequest?: NodeDetailSectionRequest,
): NodeDetailParams {
    const flow = { flows: context.flows, sectionRequest };
    if (typeof request !== "string") {
        return { ...flow, nodeType: "device", item: request, ancestors: deviceAncestors(context.houseNode, request) };
    }
    switch (request) {
        case "battery":
            return {
                ...flow,
                nodeType: "battery",
                power: context.batteryPowerReading,
                historyBuckets: context.historyBuckets,
                historyBucketDuration: context.historyBucketDuration,
            };
        case "solar":
            return {
                ...flow,
                nodeType: "solar",
                power: context.solarPowerReading,
                batteryPower: context.batteryPowerReading,
                gridPower: context.gridPower,
            };
        case "grid":
            return {
                ...flow,
                nodeType: "grid",
                gridPower: context.gridPowerShown,
                powerEntityId: context.gridPowerEntityId,
            };
        case "house":
            return {
                ...flow,
                nodeType: "house",
                power: context.housePower,
                houseNode: context.houseNode,
            };
        case "inverter":
            return {
                ...flow,
                nodeType: "inverter",
                solarPower: context.solarPower,
                batteryPower: context.batteryPower,
            };
    }
}
