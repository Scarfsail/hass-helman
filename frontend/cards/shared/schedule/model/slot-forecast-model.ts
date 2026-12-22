import type {
    BatteryCapacityForecastDTO,
    ForecastPointDTO,
    ForecastPayload,
    GridForecastDTO,
    SolarForecastDTO,
} from "../../../helman-api";
import { getEffectiveSolarForecastPoints } from "../../../helman-api";
import { SLOT_MS, slotTimeKey } from "../../time/slot-time";
import type { ScheduleDisplaySlot } from "../schedule-types";

export interface SlotForecastPoint {
    socPct: number | null;
    solarWh: number | null;
    batteryDischargeKwh: number | null;
    gridNetKwh: number | null;
    gridImportKwh: number | null;
    gridExportKwh: number | null;
    availableSurplusKwh: number | null;
    price: number | null;
}

export interface SlotForecastMap {
    points: ReadonlyMap<string, SlotForecastPoint>;
    solarMaxWh: number;
    gridMaxAbsKwh: number;
    priceMaxAbs: number;
    batteryAvailable: boolean;
    solarAvailable: boolean;
    gridAvailable: boolean;
    priceAvailable: boolean;
    priceDisplayUnit: string | null;
}

export interface SlotForecastProjection {
    points: ReadonlyMap<string, SlotForecastPoint>;
    solarMaxWh: number;
    gridMaxAbsKwh: number;
    priceMaxAbs: number;
    batteryAvailable: boolean;
    solarAvailable: boolean;
    gridAvailable: boolean;
    priceAvailable: boolean;
    priceDisplayUnit: string | null;
    currentBatterySoc: number | null;
    currentPrice: number | null;
}

export const EMPTY_SLOT_FORECAST_MAP: SlotForecastMap = {
    points: new Map(),
    solarMaxWh: 0,
    gridMaxAbsKwh: 0,
    priceMaxAbs: 0,
    batteryAvailable: false,
    solarAvailable: false,
    gridAvailable: false,
    priceAvailable: false,
    priceDisplayUnit: null,
};

export const EMPTY_SLOT_FORECAST_PROJECTION: SlotForecastProjection = {
    points: new Map(),
    solarMaxWh: 0,
    gridMaxAbsKwh: 0,
    priceMaxAbs: 0,
    batteryAvailable: false,
    solarAvailable: false,
    gridAvailable: false,
    priceAvailable: false,
    priceDisplayUnit: null,
    currentBatterySoc: null,
    currentPrice: null,
};

const FORECAST_AVAILABLE_STATUSES = new Set(["available", "partial"]);

export function buildSlotForecastMap(
    forecast: ForecastPayload | null,
    slots: readonly ScheduleDisplaySlot[],
): SlotForecastMap {
    return materializeSlotForecastMap(buildSlotForecastProjection(forecast, slots), slots);
}

export function buildSlotForecastProjection(
    forecast: ForecastPayload | null,
    slots: readonly ScheduleDisplaySlot[],
): SlotForecastProjection {
    if (forecast === null || slots.length === 0) {
        return EMPTY_SLOT_FORECAST_PROJECTION;
    }

    const batteryAvailable = FORECAST_AVAILABLE_STATUSES.has(forecast.battery_capacity.status);
    const solarAvailable = FORECAST_AVAILABLE_STATUSES.has(forecast.solar.status);
    const gridAvailable = FORECAST_AVAILABLE_STATUSES.has(forecast.grid.status);
    const batteryBySlot = batteryAvailable
        ? _buildBatteryLookup(forecast.battery_capacity)
        : new Map<number, number>();
    const dischargeBySlot = batteryAvailable
        ? _buildDischargeProjection(forecast.battery_capacity, slots)
        : new Map<string, number>();
    const solarBySlot = solarAvailable
        ? _buildSolarLookup(forecast.solar)
        : new Map<number, number>();
    const priceProjection = _buildPriceProjection(forecast.grid, slots);
    if (!batteryAvailable && !solarAvailable && !gridAvailable && !priceProjection.available) {
        return EMPTY_SLOT_FORECAST_PROJECTION;
    }
    const gridProjection = gridAvailable
        ? _buildGridProjection(forecast.grid, slots)
        : {
            points: new Map<string, Pick<SlotForecastPoint, "gridNetKwh" | "gridImportKwh" | "gridExportKwh" | "availableSurplusKwh">>(),
            maxAbsKwh: 0,
        };

    let solarMaxWh = 0;
    const points = new Map<string, SlotForecastPoint>();

    for (const slot of slots) {
        const key = slotTimeKey(slot.startMs);
        const socPct = key === null ? null : batteryBySlot.get(key) ?? null;
        const solarWh = key === null ? null : solarBySlot.get(key) ?? null;
        const gridPoint = gridProjection.points.get(slot.id);
        const pricePoint = priceProjection.points.get(slot.id);

        if (solarWh !== null && solarWh > solarMaxWh) {
            solarMaxWh = solarWh;
        }

        points.set(slot.id, {
            socPct,
            solarWh,
            batteryDischargeKwh: dischargeBySlot.get(slot.id) ?? null,
            gridNetKwh: gridPoint?.gridNetKwh ?? null,
            gridImportKwh: gridPoint?.gridImportKwh ?? null,
            gridExportKwh: gridPoint?.gridExportKwh ?? null,
            availableSurplusKwh: gridPoint?.availableSurplusKwh ?? null,
            price: pricePoint?.price ?? null,
        });
    }

    return {
        points,
        solarMaxWh,
        gridMaxAbsKwh: gridProjection.maxAbsKwh,
        priceMaxAbs: priceProjection.maxAbs,
        batteryAvailable,
        solarAvailable,
        gridAvailable,
        priceAvailable: priceProjection.available,
        priceDisplayUnit: priceProjection.displayUnit,
        currentBatterySoc: batteryAvailable ? forecast.battery_capacity.currentSoc : null,
        currentPrice: forecast.grid.currentExportPrice ?? null,
    };
}

export function materializeSlotForecastMap(
    projection: SlotForecastProjection,
    slots: readonly ScheduleDisplaySlot[],
): SlotForecastMap {
    if (projection === EMPTY_SLOT_FORECAST_PROJECTION || slots.length === 0) {
        return EMPTY_SLOT_FORECAST_MAP;
    }

    const points = new Map<string, SlotForecastPoint>();
    for (const slot of slots) {
        const point = projection.points.get(slot.id);
        const socPct = point?.socPct
            ?? (slot.isCurrent ? projection.currentBatterySoc ?? null : null);
        const price = point?.price
            ?? (slot.isCurrent ? projection.currentPrice ?? null : null);

        points.set(slot.id, {
            socPct,
            solarWh: point?.solarWh ?? null,
            batteryDischargeKwh: point?.batteryDischargeKwh ?? null,
            gridNetKwh: point?.gridNetKwh ?? null,
            gridImportKwh: point?.gridImportKwh ?? null,
            gridExportKwh: point?.gridExportKwh ?? null,
            availableSurplusKwh: point?.availableSurplusKwh ?? null,
            price,
        });
    }

    return {
        points,
        solarMaxWh: projection.solarMaxWh,
        gridMaxAbsKwh: projection.gridMaxAbsKwh,
        priceMaxAbs: projection.priceMaxAbs,
        batteryAvailable: projection.batteryAvailable,
        solarAvailable: projection.solarAvailable,
        gridAvailable: projection.gridAvailable,
        priceAvailable: projection.priceAvailable,
        priceDisplayUnit: projection.priceDisplayUnit,
    };
}

function _buildBatteryLookup(battery: BatteryCapacityForecastDTO): Map<number, number> {
    const points = new Map<number, number>();

    for (const entry of battery.actualHistory) {
        const key = slotTimeKey(entry.timestamp);
        if (key !== null) {
            points.set(key, entry.socPct);
        }
    }

    for (const entry of battery.series) {
        const key = slotTimeKey(entry.timestamp);
        if (key !== null) {
            points.set(key, entry.socPct);
        }
    }

    return points;
}

function _buildSolarLookup(solar: SolarForecastDTO): Map<number, number> {
    const points = new Map<number, number>();

    for (const entry of solar.actualHistory) {
        const key = slotTimeKey(entry.timestamp);
        if (key !== null) {
            points.set(key, entry.value);
        }
    }

    for (const entry of getEffectiveSolarForecastPoints(solar)) {
        const key = slotTimeKey(entry.timestamp);
        if (key !== null) {
            points.set(key, entry.value);
        }
    }

    return points;
}

/**
 * What of a feed's entries falls into each slot: the entries that overlap it,
 * each with the share of its duration that does. A slot no entry overlaps is
 * not in the map.
 */
function _overlapsBySlot<T extends { timestamp: string; durationHours: number }>(
    series: readonly T[],
    slots: readonly ScheduleDisplaySlot[],
): Map<string, { entry: T; ratio: number }[]> {
    // A feed entry can cover several schedule slots. Index it under each
    // quarter it touches, then count it once per slot before applying overlap.
    const entriesBySlot = new Map<number, T[]>();
    for (const entry of series) {
        const entryStartMs = Date.parse(entry.timestamp);
        const entryDurationMs = entry.durationHours * 3_600_000;
        if (!Number.isFinite(entryStartMs) || !(entryDurationMs > 0)) continue;
        const firstKey = Math.floor(entryStartMs / SLOT_MS);
        const lastKey = Math.ceil((entryStartMs + entryDurationMs) / SLOT_MS) - 1;
        for (let key = firstKey; key <= lastKey; key += 1) {
            const entries = entriesBySlot.get(key) ?? [];
            entries.push(entry);
            entriesBySlot.set(key, entries);
        }
    }

    const overlaps = new Map<string, { entry: T; ratio: number }[]>();
    for (const slot of slots) {
        const candidates = new Set<T>();
        for (let key = Math.floor(slot.startMs / SLOT_MS);
            key < Math.ceil(slot.endMs / SLOT_MS); key += 1) {
            for (const entry of entriesBySlot.get(key) ?? []) candidates.add(entry);
        }
        const parts: { entry: T; ratio: number }[] = [];
        for (const entry of candidates) {
            const entryStartMs = Date.parse(entry.timestamp);
            const entryDurationMs = entry.durationHours * 3_600_000;
            const overlapMs = Math.min(slot.endMs, entryStartMs + entryDurationMs) - Math.max(slot.startMs, entryStartMs);
            if (overlapMs > 0) parts.push({ entry, ratio: overlapMs / entryDurationMs });
        }
        if (parts.length > 0) overlaps.set(slot.id, parts);
    }
    return overlaps;
}

/** The energy the battery gives up in each slot. By overlap: the feed's first entry can be short and off the slot grid. */
function _buildDischargeProjection(
    battery: BatteryCapacityForecastDTO,
    slots: readonly ScheduleDisplaySlot[],
): Map<string, number> {
    return new Map([..._overlapsBySlot(battery.series, slots)].map(([slotId, parts]) => [
        slotId, parts.reduce((sum, { entry, ratio }) => sum + entry.dischargedKwh * ratio, 0),
    ]));
}

function _buildGridProjection(
    grid: GridForecastDTO,
    slots: readonly ScheduleDisplaySlot[],
): {
    points: Map<string, Pick<SlotForecastPoint, "gridNetKwh" | "gridImportKwh" | "gridExportKwh" | "availableSurplusKwh">>;
    maxAbsKwh: number;
} {
    const points = new Map<string, Pick<SlotForecastPoint, "gridNetKwh" | "gridImportKwh" | "gridExportKwh" | "availableSurplusKwh">>();
    let maxAbsKwh = 0;
    for (const [slotId, parts] of _overlapsBySlot(grid.series, slots)) {
        let importedKwh = 0;
        let exportedKwh = 0;
        let availableSurplusKwh = 0;
        let hasAvailableSurplus = false;

        for (const { entry, ratio } of parts) {
            importedKwh += entry.importedFromGridKwh * ratio;
            exportedKwh += entry.exportedToGridKwh * ratio;
            if (
                entry.availableSurplusKwh !== undefined
                && Number.isFinite(entry.availableSurplusKwh)
                && entry.availableSurplusKwh >= 0
            ) {
                availableSurplusKwh += entry.availableSurplusKwh * ratio;
                hasAvailableSurplus = true;
            }
        }

        const netKwh = exportedKwh - importedKwh;
        maxAbsKwh = Math.max(
            maxAbsKwh,
            Math.abs(netKwh),
            importedKwh,
            exportedKwh,
            hasAvailableSurplus ? availableSurplusKwh : 0,
        );
        points.set(slotId, {
            gridNetKwh: netKwh,
            gridImportKwh: importedKwh,
            gridExportKwh: exportedKwh,
            availableSurplusKwh: hasAvailableSurplus ? availableSurplusKwh : null,
        });
    }

    return { points, maxAbsKwh };
}

function _buildPriceProjection(
    grid: GridForecastDTO,
    slots: readonly ScheduleDisplaySlot[],
): {
    points: Map<string, Pick<SlotForecastPoint, "price">>;
    maxAbs: number;
    available: boolean;
    displayUnit: string | null;
} {
    const exportPriceBySlot = _buildForecastPointLookup(grid.exportPricePoints ?? []);
    const points = new Map<string, Pick<SlotForecastPoint, "price">>();
    let maxAbs = Math.max(
        ...Array.from(exportPriceBySlot.values()).map((value) => Math.abs(value)),
        Math.abs(grid.currentExportPrice ?? 0),
        0,
    );

    for (const slot of slots) {
        const key = slotTimeKey(slot.startMs);
        const price = key === null ? null : exportPriceBySlot.get(key) ?? null;

        if (price === null) {
            continue;
        }

        maxAbs = Math.max(maxAbs, Math.abs(price));
        points.set(slot.id, {
            price,
        });
    }

    return {
        points,
        maxAbs,
        available: points.size > 0
            || (grid.currentExportPrice ?? null) !== null,
        displayUnit: grid.exportPriceUnit ?? null,
    };
}

function _buildForecastPointLookup(points: readonly ForecastPointDTO[]): Map<number, number> {
    const lookup = new Map<number, number>();

    for (const point of points) {
        const key = slotTimeKey(point.timestamp);
        if (key !== null) {
            lookup.set(key, point.value);
        }
    }

    return lookup;
}
